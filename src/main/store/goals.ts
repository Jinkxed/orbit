import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { slugify, uniqueSlug } from '../../shared/slug'
import { ACTIVE_STATUSES, deriveGoalStatus, OUTSIDE_STALE_AFTER_MS } from '../../shared/status'
import type { StatusInput } from '../../shared/status'
import type { Goal, GoalPatch, NewGoal, Provider, RunStatus } from '../../shared/types'
import { goalHome } from '../paths'
import { groupBy, iso, sqlList, stmt, transaction } from './db'
import { liveJobs, recordReadSql, RUN_SESSION_JOIN } from './external'
import { observedSessionSql, RUN_WAITS_ON_YOU_SQL } from './runs'

interface GoalRow {
  id: string
  title: string
  slug: string
  icon: string | null
  color: string | null
  tab_position: number | null
  tab_open: number
  home_folder: string | null
  done_at: number | null
  created_at: number
}

type StatusRun = StatusInput['runs'][number]
type StatusPending = StatusInput['pending'][number]

function toGoal(
  row: GoalRow,
  runs: StatusRun[],
  pending: StatusPending[],
  updateLine: string | null = null,
  activity?: RunActivity,
): Goal {
  const doneAt = iso(row.done_at)
  return {
    id: row.id,
    title: row.title,
    slug: row.slug,
    icon: row.icon ?? '',
    color: row.color ?? '',
    tabPosition: row.tab_position ?? 0,
    tabOpen: row.tab_open === 1,
    homeFolder: row.home_folder ?? '',
    doneAt,
    updateLine,
    lastActivityAt: new Date(Math.max(row.created_at, activity?.at ?? 0)).toISOString(),
    providers: activity?.providers ?? [],
    ...deriveGoalStatus({ doneAt, runs, pending }, new Date()),
  }
}

/**
 * Only the runs that can change a goal's status or summary: active, failed, holding unseen output, or waiting on
 * an open request or a question written as text. Every other run (idle, completed or interrupted, with its output
 * seen) adds nothing. The summary uses the plain title: a generated title only ever appears beside its Generated tag.
 */
const STATUS_RUNS_SELECT = `
  SELECT r.id, r.goal_id, r.title, r.status, r.last_event_at, r.ended_at, r.has_output, r.output_seen_at, r.stopping_at,
    ${RUN_WAITS_ON_YOU_SQL} AS waits_on_you,
    ${observedSessionSql('es')} AS observed, CASE WHEN ${recordReadSql('es', 'r')} THEN es.background_job_list END AS background_job_list,
    es.desktop_running, es.record_activity_at, es.driven_at
  FROM runs r
  LEFT JOIN external_sessions es ON ${RUN_SESSION_JOIN} AND es.state = 'filed'`

const STATUS_RUNS_SQL = `${STATUS_RUNS_SELECT}
  WHERE r.status IN (${sqlList([...ACTIVE_STATUSES, 'failed'])})
     OR (r.has_output = 1 AND r.output_seen_at IS NULL)
     OR r.id IN (SELECT run_id FROM pending_requests WHERE state = 'open')
     OR r.stopping_at IS NOT NULL
     OR ${RUN_WAITS_ON_YOU_SQL}
     OR (es.background_job_list IS NOT NULL AND ${recordReadSql('es', 'r')})
  ORDER BY r.started_at, r.rowid`

/**
 * Per goal, the update line of its most recently started run that has one. SQLite takes the bare update_line
 * from the row that holds MAX(started_at), so one grouped pass replaces a per-row subquery.
 */
const LATEST_UPDATE_SQL = `
  SELECT goal_id, update_line, MAX(started_at) FROM runs WHERE update_line IS NOT NULL GROUP BY goal_id`

/** Per goal, its newest run activity (a run's last event, else its start) and the providers its runs used. */
const RUN_ACTIVITY_SQL = `
  SELECT goal_id, MAX(coalesce(last_event_at, started_at)) AS at, group_concat(DISTINCT provider) AS providers
  FROM runs GROUP BY goal_id`

type RunActivity = { at: number; providers: Provider[] }

const OPEN_PENDING_SQL = `
  SELECT p.run_id, p.kind, r.goal_id FROM pending_requests p JOIN runs r ON r.id = p.run_id
  WHERE p.state = 'open' ORDER BY p.created_at, p.rowid`

/**
 * Every goal with its derived status. `waitingSessions`: the provider sessions with a tool approval open in Orbit; a
 * goal whose filed run is one of them waits on Chad like a run with an open request.
 */
export function listGoals(db: DatabaseSync, { waitingSessions = [] }: { waitingSessions?: { provider: Provider; sessionId: string }[] } = {}): Goal[] {
  const rows = stmt(db, 'SELECT * FROM goals ORDER BY tab_position, created_at').all() as unknown as GoalRow[]
  let runRows = stmt(db, STATUS_RUNS_SQL).all() as {
    id: string
    goal_id: string
    title: string | null
    status: string
    last_event_at: number | null
    ended_at: number | null
    has_output: number
    output_seen_at: number | null
    stopping_at: number | null
    waits_on_you: number
    observed: number | null
    background_job_list: string | null
    desktop_running: number | null
    record_activity_at: number | null
    driven_at: number | null
  }[]
  const pendingRows = stmt(db, OPEN_PENDING_SQL).all() as { run_id: string; kind: string; goal_id: string }[]
  if (waitingSessions.length > 0) {
    // Goal runs a tool approval waits on: read in full (they may be none of the status runs) and counted as open.
    const byRef = stmt(db, `${STATUS_RUNS_SELECT} WHERE r.goal_id IS NOT NULL AND r.provider = ? AND r.native_ref = ?`)
    const asking = waitingSessions.flatMap(({ provider, sessionId }) => byRef.all(provider, sessionId) as typeof runRows)
    const shown = new Set(runRows.map((r) => r.id))
    runRows = [...runRows, ...asking.filter((r) => !shown.has(r.id))]
    for (const r of asking) pendingRows.push({ run_id: r.id, kind: 'approval', goal_id: r.goal_id })
  }
  const updates = new Map(
    (stmt(db, LATEST_UPDATE_SQL).all() as { goal_id: string; update_line: string }[]).map((r) => [r.goal_id, r.update_line]),
  )
  const activity = new Map(
    (stmt(db, RUN_ACTIVITY_SQL).all() as { goal_id: string; at: number; providers: string }[]).map((r) => [
      r.goal_id,
      { at: r.at, providers: r.providers.split(',') as Provider[] },
    ]),
  )
  const runs = groupBy(runRows, (r) => r.goal_id)
  const pending = groupBy(pendingRows, (p) => p.goal_id)
  return rows.map((row) =>
    toGoal(
      row,
      (runs.get(row.id) ?? []).map((r) => ({
        id: r.id,
        title: r.title ?? '',
        status: r.status as RunStatus,
        lastEventAt: iso(r.last_event_at),
        endedAt: iso(r.ended_at),
        hasOutput: r.has_output === 1,
        outputSeenAt: iso(r.output_seen_at),
        waitsOnYou: r.waits_on_you === 1,
        ...(r.stopping_at !== null ? { stopping: true } : {}),
        ...(r.observed ? { staleAfterMs: OUTSIDE_STALE_AFTER_MS } : {}),
        // Its record as last read while it is read (recordReadSql): the jobs it showed still running.
        ...(r.background_job_list !== null
          ? { outside: { jobs: liveJobs(r.background_job_list, r.desktop_running, r.driven_at !== null), recordActivityAt: iso(r.record_activity_at) } }
          : {}),
      })),
      (pending.get(row.id) ?? []).map((p) => ({ runId: p.run_id, kind: p.kind as StatusPending['kind'], state: 'open' })),
      updates.get(row.id) ?? null,
      activity.get(row.id),
    ),
  )
}

export function createGoal(db: DatabaseSync, input: NewGoal): Goal {
  const taken = new Set((db.prepare('SELECT slug FROM goals').all() as { slug: string }[]).map((r) => r.slug))
  const base = slugify(input.title)
  let slug = uniqueSlug(base, taken)
  // A folder already on disk (leftover or hand-made) is never adopted by a new goal.
  while (existsSync(goalHome(slug))) {
    taken.add(slug)
    slug = uniqueSlug(base, taken)
  }
  const home = goalHome(slug)
  const next = (db.prepare('SELECT COALESCE(MAX(tab_position), -1) + 1 AS n FROM goals').get() as { n: number }).n
  const id = randomUUID()
  const now = Date.now()
  db.prepare(
    'INSERT INTO goals(id, title, slug, icon, color, tab_position, tab_open, home_folder, created_at, updated_at) VALUES(?,?,?,?,?,?,1,?,?,?)',
  ).run(id, input.title, slug, input.icon, input.color, next, home, now, now)
  try {
    mkdirSync(dirname(home), { recursive: true })
    mkdirSync(home) // non-recursive: fails if the folder appeared meanwhile
  } catch (err) {
    db.prepare('DELETE FROM goals WHERE id = ?').run(id)
    throw err
  }
  const created = db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as unknown as GoalRow
  return toGoal(created, [], [])
}

/** Updates title, icon or color. The slug and home folder never change after creation. */
export function updateGoal(db: DatabaseSync, id: string, patch: GoalPatch): void {
  const sets: string[] = []
  const values: string[] = []
  for (const key of ['title', 'icon', 'color'] as const) {
    const v = patch[key]
    if (v !== undefined) {
      sets.push(`${key} = ?`)
      values.push(v)
    }
  }
  if (sets.length === 0) return
  db.prepare(`UPDATE goals SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...values, Date.now(), id)
}

export function reorderTabs(db: DatabaseSync, orderedIds: string[]): void {
  const stmt = db.prepare('UPDATE goals SET tab_position = ?, updated_at = ? WHERE id = ?')
  const now = Date.now()
  transaction(db, () => orderedIds.forEach((id, i) => stmt.run(i, now, id)))
}

export function setTabOpen(db: DatabaseSync, id: string, open: boolean): void {
  db.prepare('UPDATE goals SET tab_open = ?, updated_at = ? WHERE id = ?').run(open ? 1 : 0, Date.now(), id)
}

export function markDone(db: DatabaseSync, id: string): void {
  const now = Date.now()
  db.prepare('UPDATE goals SET done_at = ?, updated_at = ? WHERE id = ?').run(now, now, id)
}

export function reopen(db: DatabaseSync, id: string): void {
  db.prepare('UPDATE goals SET done_at = NULL, updated_at = ? WHERE id = ?').run(Date.now(), id)
}

/** The goal's title and home folder (null when it has none), or null for an unknown goal. */
/** Whether a goal with this id exists. */
export const goalExists = (db: DatabaseSync, id: string): boolean => stmt(db, 'SELECT 1 FROM goals WHERE id = ?').get(id) !== undefined

export function getGoalMeta(db: DatabaseSync, id: string): { title: string; homeFolder: string | null } | null {
  const row = stmt(db, 'SELECT title, home_folder FROM goals WHERE id = ?').get(id) as
    | { title: string; home_folder: string | null }
    | undefined
  return row ? { title: row.title, homeFolder: row.home_folder } : null
}
