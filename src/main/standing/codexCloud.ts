import { errorMessage } from '../../shared/errors'
import { isRecord, trimmedText } from '../../shared/guards'
import type { AgentRun, AgentRunResult, StandingAgent } from '../../shared/standing'
import { firstLine } from '../../shared/text'
import { safeLine } from '../../shared/untrusted'
import { httpUrl } from '../../shared/urls'
import { scratchFolder } from '../housekeeping/types'
import { latestFetch } from '../latestFetch'
import { runCli, type RunError, type Runner } from '../usage/fetch'
import type { StandingReader } from './types'

/** The list Orbit asks Codex for: the newest tasks, as JSON (20 is the most the CLI returns in one page). */
export const CODEX_CLOUD_LIST_ARGS = ['cloud', 'list', '--json', '--limit', '20']

/** The longest reason a failed list gives the tab, from the CLI's stderr. */
const REASON_MAX = 200

export interface CodexCloudDeps {
  /** The Codex binary Orbit uses (the ChatGPT app's), or null when it is not installed. */
  codexBinary: () => Promise<string | null>
  /** Runs the list (runCli, given no timeout: it waits on the process, stopped only by the quit). */
  run?: Runner
  now?: () => Date
}

/** One task as `codex cloud list --json` prints it: only what a row shows is kept. */
interface CloudTask {
  id: string
  url: string | null
  title: string
  status: string
  updatedAt: string
}

/** What the last fetch found, at its time (ISO): the tasks, or why there are none to show. */
type Fetched = { at: string; tasks: CloudTask[] } | { at: string; error: string }

/** How a task's one run went: a cloud task has no schedule, so this is also where it stands. */
type CloudResult = Extract<AgentRunResult, 'failed' | 'running' | 'ok'>

/**
 * How a task's run went, from its status. The CLI's words (its TaskStatus, read from the binary, 2026-12-04) are pending
 * (still running), ready (finished, its diff ready to apply), applied, and error. Only a clearly active word reads as
 * running and only a failing one as failed; anything else is a task that ended.
 */
function resultOf(status: string): CloudResult {
  const s = status.toLowerCase()
  if (/error|fail/.test(s)) return 'failed'
  if (/pending|running|progress|queued/.test(s)) return 'running'
  return 'ok'
}

/** A task's page, when it is one Orbit opens: https on chatgpt.com only. Null for anything else. */
export function taskLink(url: string | null): string | null {
  const u = httpUrl(url)
  return u?.protocol === 'https:' && u.hostname === 'chatgpt.com' ? u.href : null
}

/** The tasks in the CLI's JSON; throws a sentence when it is not the shape Orbit reads. */
function parseTasks(stdout: string): CloudTask[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error('Codex Cloud answered with something other than JSON.')
  }
  if (!isRecord(parsed) || !Array.isArray(parsed['tasks'])) throw new Error("Codex Cloud's task list has no tasks array.")
  return parsed['tasks'].map((t: unknown) => {
    if (!isRecord(t) || typeof t['id'] !== 'string' || !t['id'] || typeof t['status'] !== 'string') {
      throw new Error('A Codex Cloud task has no id or status.')
    }
    const updated = typeof t['updated_at'] === 'string' ? Date.parse(t['updated_at']) : NaN
    if (Number.isNaN(updated)) throw new Error(`Codex Cloud task ${t['id']} has no time it was updated.`)
    return {
      id: t['id'],
      url: typeof t['url'] === 'string' ? t['url'] : null,
      title: trimmedText(t['title']) ?? 'Untitled task',
      status: t['status'],
      updatedAt: new Date(updated).toISOString(),
    }
  })
}

/**
 * How a Codex without `codex cloud` refuses the list: openai/codex PR #65173 (2026-12-02) retired the command, and the
 * CLI rejects it as clap's InvalidSubcommand, "error: unrecognized subcommand 'cloud'". Such a Codex has no Codex Cloud
 * list to show, which is not a failure.
 */
const RETIRED_RE = /unrecognized subcommand '?cloud'?/i

/** Why a list failed, for the tab: stderr's first line, made one safe line and cut short, else the exit. */
function failure(err: RunError): string {
  const line = firstLine(err.stderr)
  return `Codex Cloud could not list tasks: ${line ? safeLine(line, REASON_MAX) : errorMessage(err)}`
}

function agentOf(task: CloudTask, at: string): StandingAgent {
  const result = resultOf(task.status)
  const opens = taskLink(task.url) !== null
  const run: AgentRun = { id: task.id, at: task.updatedAt, result, opens }
  return {
    key: `codex-cloud:${task.id}`,
    provider: 'codex',
    source: 'codex-cloud',
    name: task.title,
    schedule: null,
    enabled: null,
    state: result === 'ok' ? 'done' : result,
    lastRun: run,
    nextRunAt: null,
    runs: [run],
    opens,
    freshness: { kind: 'as-of', at },
  }
}

/**
 * Codex Cloud tasks, from `codex cloud list --json` run by refresh() only (when the tab opens, or on a manual refresh),
 * in a fresh scratch folder removed after it. read() answers from the last fetch, kept in memory with its time: none
 * before the first fetch, none when Codex is not installed or its CLI no longer has `codex cloud`, and it throws when the last fetch failed (not signed in,
 * a list Orbit cannot read), saying why. A refresh while one runs joins it; a forced one (Chad's Refresh) stops it and
 * starts another, so a list stuck on the network never holds the tab. dispose() stops every fetch and settles once
 * each one's process has exited and its scratch folder is gone, so the quit can wait for it.
 */
export function codexCloudStanding(deps: CodexCloudDeps): StandingReader {
  const run = deps.run ?? runCli
  const now = deps.now ?? (() => new Date())
  let last: Fetched | null = null

  async function fetchOnce(signal: AbortSignal): Promise<void> {
    const bin = await deps.codexBinary()
    if (signal.aborted) return
    if (!bin) {
      last = { at: now().toISOString(), tasks: [] }
      return
    }
    const folder = scratchFolder()
    try {
      const stdout = await run(bin, CODEX_CLOUD_LIST_ARGS, { cwd: folder.path, env: process.env, signal })
      // Stopped as it answered: the fetch that replaced it, if any, is the one that counts.
      if (signal.aborted) return
      try {
        last = { at: now().toISOString(), tasks: parseTasks(stdout) }
      } catch (err) {
        last = { at: now().toISOString(), error: errorMessage(err) }
      }
    } catch (err) {
      const { code } = err as Partial<RunError>
      // Stopped by the quit or a forced refresh: what it printed is not a list, and a newer fetch, if any, answers.
      if (code === 'ABORTED') return
      // A binary gone since it was found is Codex not installed, not a failure.
      if (code === 'ENOENT') last = { at: now().toISOString(), tasks: [] }
      // A Codex whose CLI retired `codex cloud` has no list: no rows, as when Codex is not installed.
      else if (code === 'EXIT' && RETIRED_RE.test((err as RunError).stderr)) last = { at: now().toISOString(), tasks: [] }
      else if (code === 'EXIT') last = { at: now().toISOString(), error: failure(err as RunError) }
      else last = { at: now().toISOString(), error: `Codex Cloud could not list tasks: ${errorMessage(err)}` }
    } finally {
      folder.remove()
    }
  }

  const fetches = latestFetch(fetchOnce, undefined)
  const tasks = (): CloudTask[] => (last && 'tasks' in last ? last.tasks : [])

  return {
    id: 'codex-cloud',
    async read() {
      if (!last) return []
      if ('error' in last) throw new Error(last.error)
      const at = last.at
      return last.tasks.map((t) => agentOf(t, at))
    },
    async link(id) {
      return taskLink(tasks().find((t) => t.id === id)?.url ?? null)
    },
    refresh: (force) => fetches.refresh(force),
    dispose: () => fetches.dispose(),
  }
}
