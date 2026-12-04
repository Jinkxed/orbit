import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { STANDING_RUNS_MAX, type AgentRun, type AgentRunResult, type StandingAgent } from '../../shared/standing'
import { codexThreadLink } from '../outside/sources/codex'
import { codexHome } from '../providers/codex/lockdown'
import { scheduledState } from './state'
import type { StandingReader } from './types'

/** The Codex app's own database ($CODEX_HOME/sqlite/codex.db), where it keeps its automations and their runs. */
export const codexAppDbPath = (env: NodeJS.ProcessEnv = process.env): string => join(codexHome(env), 'sqlite', 'codex.db')

/** The files whose writes change what this source reads: the database and its write-ahead log (for the tab's watch). */
export const codexAppDbFiles = (env: NodeJS.ProcessEnv = process.env): string[] => {
  const db = codexAppDbPath(env)
  return [db, `${db}-wal`]
}

/** Where the Codex app lists its automations, for an automation that has no run to open. */
export const CODEX_AUTOMATIONS_LINK = 'codex://automations'

/** The columns read, per table: never `prompt`, nor anything else past what a row shows. */
const NEEDED = {
  automations: ['id', 'name', 'status', 'rrule', 'next_run_at', 'last_run_at'],
  automation_runs: ['thread_id', 'automation_id', 'status', 'created_at'],
} as const

interface AutomationRow {
  id: string
  name: string
  status: string
  rrule: string | null
  next_run_at: number | null
  last_run_at: number | null
}

interface RunRow {
  thread_id: string
  automation_id: string
  status: string
  created_at: number
}

/**
 * An automation's switch, from its `status` as the Codex app writes it (read from the app's own code, 2026-12-04):
 * ACTIVE is on; PAUSED is off, and so is DISABLED, the word its automation.toml files use for it. DELETED rows are
 * kept by the app for their runs' sake and are never listed. Any other word is a shape Orbit does not know, and throws.
 */
function enabledOf(status: string): boolean {
  if (status === 'ACTIVE') return true
  if (status === 'PAUSED' || status === 'DISABLED') return false
  throw new Error(`Codex's automations have a status Orbit does not know (${JSON.stringify(status)}).`)
}

/**
 * How a run ended, from its `status`. The app writes four (read from its own code, 2026-12-04): IN_PROGRESS while it
 * runs, then PENDING_REVIEW (finished, its result waits in the app's inbox), ACCEPTED or ARCHIVED (Chad dealt with it).
 * None says a run failed. A word the app may add later is placed by its shape: fail, error or cancel is failed; running,
 * progress, queued or pending (other than pending review) is running; complete, done, success, accept, archive or
 * review is ok. A word that fits none throws, since a guess would show a result the app never gave.
 */
function resultOf(status: string): AgentRunResult {
  const s = status.toUpperCase()
  if (s === 'IN_PROGRESS') return 'running'
  if (s === 'PENDING_REVIEW' || s === 'ACCEPTED' || s === 'ARCHIVED') return 'ok'
  if (/FAIL|ERROR|CANCEL/.test(s)) return 'failed'
  if (/RUNNING|PROGRESS|QUEUED|PENDING/.test(s) && !/REVIEW/.test(s)) return 'running'
  if (/COMPLET|DONE|SUCCE|ACCEPT|ARCHIV|REVIEW/.test(s)) return 'ok'
  throw new Error(`A Codex automation run has a status Orbit does not know (${JSON.stringify(status)}).`)
}

/** A time the app stored (epoch milliseconds, Date.now() in its code) as ISO; null when none. */
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString())

/** A run as the tab shows it: it opens in the Codex app when its thread id is safe to put in a link. */
const runOf = (r: RunRow): AgentRun => ({ id: r.thread_id, at: iso(r.created_at)!, result: resultOf(r.status), opens: codexThreadLink(r.thread_id) !== null })

/**
 * Opens the database read-only, or returns null when it does not exist (the Codex app is not installed, or never
 * ran). Read-only means Orbit never writes Codex's data; SQLite may still create the empty -wal and -shm files beside
 * it, as any reader of a WAL database does, which is how it reads while the app writes. Throws, with the reason, when
 * the file exists but cannot be opened.
 */
function openDb(path: string): DatabaseSync | null {
  if (!existsSync(path)) return null
  try {
    return new DatabaseSync(path, { readOnly: true })
  } catch (err) {
    throw new Error(`Orbit could not open the Codex app's database: ${errorMessage(err)}`)
  }
}

/** Throws a sentence when a table this source reads is missing or lacks a column it reads. */
function checkShape(db: DatabaseSync): void {
  for (const [table, columns] of Object.entries(NEEDED)) {
    const present = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name))
    if (present.size === 0) throw new Error(`The Codex app's database has no ${table} table.`)
    const missing = columns.filter((c) => !present.has(c))
    if (missing.length) throw new Error(`The Codex app's ${table} table has no ${missing.join(', ')} column${missing.length > 1 ? 's' : ''}.`)
  }
}

/** The automations not deleted, each with its newest runs (at most STANDING_RUNS_MAX), newest first. */
function readAgents(db: DatabaseSync): StandingAgent[] {
  checkShape(db)
  const automations = db
    .prepare(`SELECT id, name, status, rrule, next_run_at, last_run_at FROM automations WHERE status != 'DELETED' ORDER BY rowid`)
    .all() as unknown as AutomationRow[]
  if (!automations.length) return []
  const rows = db
    .prepare(
      `SELECT thread_id, automation_id, status, created_at FROM (
         SELECT thread_id, automation_id, status, created_at,
                ROW_NUMBER() OVER (PARTITION BY automation_id ORDER BY created_at DESC, thread_id DESC) AS n
         FROM automation_runs)
       WHERE n <= ${STANDING_RUNS_MAX} ORDER BY automation_id, n`,
    )
    .all() as unknown as RunRow[]
  const runsOf = new Map<string, AgentRun[]>()
  for (const row of rows) {
    const list = runsOf.get(row.automation_id) ?? []
    list.push(runOf(row))
    runsOf.set(row.automation_id, list)
  }
  return automations.map((a) => {
    const enabled = enabledOf(a.status)
    const runs = runsOf.get(a.id) ?? []
    const lastRun = runs[0] ?? null
    return {
      key: `codex-app:${a.id}`,
      provider: 'codex',
      source: 'codex-app',
      name: a.name,
      schedule: a.rrule || null,
      enabled,
      state: scheduledState(enabled, lastRun),
      lastRun,
      // An automation that is off runs next at no time, whatever time the app last planned for it.
      nextRunAt: enabled ? iso(a.next_run_at) : null,
      runs,
      opens: true,
      freshness: { kind: 'live' },
    }
  })
}

/**
 * The link for an automation (`id`) or one of its runs (`runId`), checked against the store now: a run opens its thread
 * in the Codex app (codexThreadLink: only a thread id of plain characters); an automation its latest run's thread when
 * that one opens, else the app's automations page. Null when the automation or run is not there (deleted since the tab
 * read it) or the id is unsafe.
 */
function linkFor(db: DatabaseSync, id: string, runId?: string): string | null {
  checkShape(db)
  if (runId === undefined) {
    if (!db.prepare(`SELECT 1 FROM automations WHERE id = ? AND status != 'DELETED'`).get(id)) return null
    // The latest run, ordered as the row's runs are (readAgents).
    const latest = db
      .prepare('SELECT thread_id FROM automation_runs WHERE automation_id = ? ORDER BY created_at DESC, thread_id DESC LIMIT 1')
      .get(id) as { thread_id: string } | undefined
    return (latest && codexThreadLink(latest.thread_id)) ?? CODEX_AUTOMATIONS_LINK
  }
  const link = codexThreadLink(runId)
  if (!link) return null
  const run = db.prepare('SELECT 1 FROM automation_runs WHERE thread_id = ? AND automation_id = ?').get(runId, id)
  return run ? link : null
}

/** Runs `use` on the database opened read-only, closing it after: Orbit never holds Codex's file open. */
function withDb<T>(path: string, none: T, use: (db: DatabaseSync) => T): T {
  const db = openDb(path)
  if (!db) return none
  try {
    return use(db)
  } finally {
    db.close()
  }
}

/**
 * The Codex app's automations, live from its own database ($CODEX_HOME/sqlite/codex.db), opened read-only for each
 * read and closed after it. No database: no agents. A database without the tables or columns read, or with a status
 * Orbit does not know, throws a sentence saying which.
 */
export function codexAppStanding(env: NodeJS.ProcessEnv = process.env): StandingReader {
  return {
    id: 'codex-app',
    read: async () => withDb(codexAppDbPath(env), [], readAgents),
    link: async (id, runId) => withDb(codexAppDbPath(env), null, (db) => linkFor(db, id, runId)),
  }
}
