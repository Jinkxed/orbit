import { jobLabel } from '../../shared/jobs'
import { rowTitle } from '../../shared/outside'
import { ACTIVE_PHASES, itemLabel, type ShiftView } from '../../shared/shifts'
import type { StandingList } from '../../shared/standing'
import { liveBackgroundJobs } from '../../shared/status'
import type { SessionRef } from '../../shared/thread'
import type { BackgroundJob, OutsideRow, Provider } from '../../shared/types'

/**
 * One job running now, as the Agents tab's Running now lists it: a background job, or a shift's worker at work, and the
 * session it runs in.
 */
export interface RunningJob {
  /** `<row kind>:<row id>:<job id>`, or `shift:<item id>` for a shift's worker. */
  key: string
  provider: Provider
  kind: BackgroundJob['kind'] | 'shift'
  /** The job's name as a card says it (jobLabel); a worker's is "Shift work". */
  label: string
  /** ISO time it started; null when unknown. */
  startedAt: string | null
  /** The session's title, as its card shows it. */
  session: string
  /** The session, for Go to session. */
  ref: SessionRef
  /** A worker's shift and what its item is doing ("Working", "Verifying"), for View shift. */
  shift?: { shiftId: string; state: string }
}

/**
 * Shift workers at work (their item running or being checked), each on its board row, as Running now lists them. Agents
 * manages nothing: View shift and Go to session reach the shift and the worker's thread.
 */
export function shiftWorkers(rows: readonly OutsideRow[], shifts: readonly ShiftView[]): RunningJob[] {
  const byRun = new Map(rows.flatMap((row) => (row.kind === 'run' ? [[row.id, row] as const] : [])))
  return shifts.flatMap((shift) =>
    shift.items.flatMap((item): RunningJob[] => {
      const row = item.runId ? byRun.get(item.runId) : undefined
      if (!row || !ACTIVE_PHASES.has(item.phase)) return []
      return [
        {
          key: `shift:${item.id}`,
          provider: row.provider,
          kind: 'shift',
          label: 'Shift work',
          startedAt: null,
          session: rowTitle(row),
          ref: { type: 'run', id: row.id },
          shift: { shiftId: shift.id, state: itemLabel(item) },
        },
      ]
    }),
  )
}

/**
 * Every background job still running (liveBackgroundJobs, the same rule the cards use): agents, shells, loops and
 * workflows, each with its session on the board's rows. Newest first; a job whose start is unknown goes last.
 */
export function runningNow(rows: readonly OutsideRow[], now: number): RunningJob[] {
  const jobs = rows.flatMap((row) =>
    liveBackgroundJobs(row.jobs, row.recordActivityAt, now).map(
      (job): RunningJob => ({
        key: `${row.kind}:${row.id}:${job.id}`,
        provider: row.provider,
        kind: job.kind,
        label: jobLabel(job),
        startedAt: job.startedAt,
        session: rowTitle(row),
        ref: { type: row.kind, id: row.id },
      }),
    ),
  )
  const started = (j: RunningJob) => (j.startedAt ? Date.parse(j.startedAt) || 0 : 0)
  return jobs.sort((a, b) => started(b) - started(a))
}

/**
 * The standing agents mid-run that the Agents tab's count holds beside Running now's jobs (`running`): those whose
 * source Orbit reads live (a local store it watches). A run known only as of a fetch (a cloud run) is left out: its
 * state holds until the tab opens and fetches again, so counting it could show a run that ended long ago. An agent that
 * is a session in Orbit (the dot) is left out while that session has a job in Running now: its jobs are what runs.
 */
export function liveRunningAgents(standing: StandingList | null, running: readonly RunningJob[]): number {
  const withJobs = new Set(running.map((j) => `${j.ref.type}:${j.ref.id}`))
  return (
    standing?.agents.filter(
      (a) => a.state === 'running' && a.freshness.kind === 'live' && !(a.session && withJobs.has(`${a.session.type}:${a.session.id}`)),
    ).length ?? 0
  )
}
