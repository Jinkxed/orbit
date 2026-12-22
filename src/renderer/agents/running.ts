import { jobLabel } from '../../shared/jobs'
import { isLive, rowTitle, type SessionFamily } from '../../shared/outside'
import { ACTIVE_PHASES, PHASE_WORDS, type ShiftRun } from '../../shared/shifts'
import type { StandingList } from '../../shared/standing'
import { liveBackgroundJobs } from '../../shared/status'
import type { SessionRef } from '../../shared/thread'
import type { BackgroundJob, OutsideRow, Provider } from '../../shared/types'

/**
 * One job running now, as the Agents tab's Running now lists it: a background job, or a shift's worker at work, and the
 * session it runs in.
 */
export interface RunningJob {
  /** `<row kind>:<row id>:<job id>`, or `shift:<item id>` for a shift item's session. */
  key: string
  provider: Provider
  kind: BackgroundJob['kind'] | 'shift'
  /** The job's name as a card says it (jobLabel); a shift item's is its run's name ("Night shift"). */
  label: string
  /** ISO time it started; null when unknown. */
  startedAt: string | null
  /** The session's title, as its card shows it. */
  session: string
  /** The session, for Go to session. */
  ref: SessionRef
  /** A shift item's run and what the item is doing ("Working", "Checking"), for View shift. */
  shift?: { shiftRunId: string; state: string }
}

/** Reuse Home's family placement, including work and requests in side sessions. */
export function managedActivity(families: readonly SessionFamily[]) {
  const active = new Map<string, SessionFamily>()
  const running: RunningJob[] = []
  for (const family of families) {
    const { row, placement } = family
    if (!row.startedByManagedAgent || (placement.column !== 'needs_you' && placement.column !== 'working')) continue
    active.set(row.id, family)
    // An archived parent can keep working while a child holds the family's attention.
    if (isLive(placement) || (family.waitingOn && isLive(family.ownPlacement))) running.push({
      key: 'managed:' + row.id, kind: 'agent', provider: row.provider, label: 'Orbit session',
      session: rowTitle(row), ref: { type: 'run', id: row.id }, startedAt: null,
    })
  }
  return { active, running }
}

/**
 * Shift items at work (their session working, or their check running), each on its session's board row, as Running now
 * lists them. Agents manages nothing: View shift and Go to session reach the run's brief and the session's thread.
 */
export function shiftWorkers(byRun: ReadonlyMap<string, OutsideRow>, runs: readonly ShiftRun[]): RunningJob[] {
  return runs.flatMap((run) =>
    run.items.flatMap((item): RunningJob[] => {
      const row = item.runId ? byRun.get(item.runId) : undefined
      if (!row || !ACTIVE_PHASES.has(item.phase)) return []
      return [
        {
          key: `shift:${item.id}`,
          provider: row.provider,
          kind: 'shift',
          label: run.name,
          // The item's own start is not kept: "Running", never a time since the run began, which may be long before.
          startedAt: null,
          session: rowTitle(row),
          ref: { type: 'run', id: row.id },
          shift: { shiftRunId: run.id, state: PHASE_WORDS[item.phase] },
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
