import { jobLabel } from '../../shared/jobs'
import { rowTitle } from '../../shared/outside'
import type { StandingList } from '../../shared/standing'
import { liveBackgroundJobs } from '../../shared/status'
import type { SessionRef } from '../../shared/thread'
import type { BackgroundJob, OutsideRow, Provider } from '../../shared/types'

/** One background job running now, as the Agents tab's Running now lists it: the job, and the session it runs in. */
export interface RunningJob {
  /** `<row kind>:<row id>:<job id>`. */
  key: string
  provider: Provider
  kind: BackgroundJob['kind']
  /** The job's name as a card says it (jobLabel). */
  label: string
  /** ISO time it started; null when unknown. */
  startedAt: string | null
  /** The session's title, as its card shows it. */
  session: string
  /** The session, for Go to session. */
  ref: SessionRef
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
