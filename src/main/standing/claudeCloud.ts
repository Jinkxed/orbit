import type { DatabaseSync } from 'node:sqlite'
import { STANDING_RUNS_MAX, type AgentRun, type AgentRunResult, type StandingAgent, type StandingState } from '../../shared/standing'
import { recordRoutines, storedRoutines, type StoredRoutine, type StoredRoutineRun } from '../store/routines'
import { fetchClaudeRoutines, routineList } from './claudeRoutines'
import type { StandingReader } from './types'

/** The routines page on claude.ai: where a routine, or a run with no page of its own, opens. */
export const CLAUDE_ROUTINES_URL = 'https://claude.ai/code/routines'

const SOURCE = 'claude-cloud'

/**
 * How a run ended, from the status words the API gives (a last run's ROUTINE_RUN_STATUS_*, a session's status and its
 * worker's): failed only when a word says so, running while one says it runs, and otherwise ok.
 */
function runResult(...statuses: (string | null)[]): AgentRunResult {
  const words = statuses.join(' ').toLowerCase()
  if (/fail|error/.test(words)) return 'failed'
  if (/running|working|busy|pending|queued|starting/.test(words)) return 'running'
  if (/skip|cancel/.test(words)) return 'skipped'
  return 'ok'
}

const toRun = (run: StoredRoutineRun, at: string): AgentRun => ({
  id: run.id,
  at,
  result: runResult(run.status, run.workerStatus),
  opens: run.url !== null,
})

/** The runs a row shows: the stored ones with a time, newest first, at most STANDING_RUNS_MAX. */
const shownRuns = (r: StoredRoutine): AgentRun[] =>
  r.runs.flatMap((run) => (run.createdAt ? [toRun(run, run.createdAt)] : [])).slice(0, STANDING_RUNS_MAX)

/**
 * The routine's last run: the newer of the run its trigger named and the newest run list_runs showed, since either
 * result may be the later one. When both name the same run, its result is the fresher sighting's: the trigger's last
 * run (seen at lastRunSeenAt), or the listed run (seen at its seenAt), so a trigger that said running and a list seen
 * later that says it ended shows it ended. A listed run with no status words says nothing of how it went, so the
 * trigger's result stands, fresher or not (its page still opens it). Null when no run is known.
 */
function lastRunOf(r: StoredRoutine, runs: AgentRun[]): AgentRun | null {
  const listed = runs[0] ?? null
  const last = r.lastRun
  const at = last?.firedAt ?? last?.finishedAt
  if (!last || !at) return listed
  const id = last.sessionId ?? at
  if (listed && listed.id !== id && Date.parse(listed.at) > Date.parse(at)) return listed
  const same = r.runs.find((run) => run.id === id)
  const listedSays = same && (same.status !== null || same.workerStatus !== null) && same.seenAt > (r.lastRunSeenAt ?? r.seenAt)
  const result = listedSays ? runResult(same.status, same.workerStatus) : runResult(last.status)
  return { id, at, result, opens: same?.url != null }
}

/**
 * Where it stands as of its result: running or failed by its last run, done when a routine that runs once has run and
 * is off or has no run ahead, paused when off (disabled, ended or suspended), and otherwise scheduled.
 */
function stateOf(r: StoredRoutine, lastRun: AgentRun | null, ahead: boolean): StandingState {
  if (lastRun?.result === 'running') return 'running'
  if (lastRun?.result === 'failed') return 'failed'
  const off = r.enabled === false || r.endedReason !== null || r.suspensionReason !== null
  if (r.cron === null && lastRun && (off || !ahead)) return 'done'
  return off ? 'paused' : 'scheduled'
}

function toAgent(r: StoredRoutine, now: number): StandingAgent {
  const listed = shownRuns(r)
  const lastRun = lastRunOf(r, listed)
  // The history says of the last run what the row says (the trigger's result, when it was kept over the listing's),
  // with the listing's own time and page.
  const runs = listed.map((run) => (run.id === lastRun?.id ? { ...run, result: lastRun.result } : run))
  // As of the freshest result behind what the row shows: the routine's, or a list_runs seen since.
  const shownIds = new Set(runs.map((run) => run.id))
  const asOf = Math.max(r.seenAt, ...r.runs.filter((run) => shownIds.has(run.id)).map((run) => run.seenAt))
  const ahead = r.nextRunAt !== null && Date.parse(r.nextRunAt) > now
  const state = stateOf(r, lastRun, ahead)
  // A next run the result named is kept only while it is ahead and the routine still runs.
  const next = ahead && (state === 'scheduled' || state === 'failed') ? r.nextRunAt : null
  return {
    key: `${SOURCE}:${r.id}`,
    provider: 'claude',
    source: SOURCE,
    name: r.name,
    schedule: r.cron,
    enabled: r.enabled,
    state,
    lastRun,
    nextRunAt: next,
    runs,
    opens: true,
    freshness: { kind: 'as-of', at: new Date(asOf).toISOString() },
  }
}

/**
 * Claude cloud routines, as a manual refresh or a session's RemoteTrigger results last showed them (store/routines): each as of the
 * freshest result behind its row. A run opens on its own page when list_runs gave one, and a routine on its latest
 * run's page when that run has one, else on the routines page: only https claude.ai pages, the only run pages the parse
 * keeps (routineUrl).
 */
export function claudeCloudStanding(db: DatabaseSync, now: () => number = Date.now, fetch = fetchClaudeRoutines): StandingReader {
  return {
    id: SOURCE,
    async manualRefresh(signal) {
      // Never log the MCP response or a transport error that could contain routine prompts.
      const reply = await fetch(signal, now).catch(() => undefined)
      if (signal.aborted) return
      if (reply === null && !storedRoutines(db).length) return
      if (!reply) throw new Error('Could not reach Claude Code. Check that it is installed and signed in.')
      recordRoutines(db, routineList(reply.result, reply.at))
    },
    read: async () => storedRoutines(db).map((r) => toAgent(r, now())),
    link: async (id, runId) => {
      const routine = storedRoutines(db).find((r) => r.id === id)
      if (!routine) return null
      const run = runId ?? lastRunOf(routine, shownRuns(routine))?.id
      return routine.runs.find((r) => r.id === run)?.url ?? CLAUDE_ROUTINES_URL
    },
  }
}
