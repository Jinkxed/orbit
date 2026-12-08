import { jobLabel } from '../../shared/jobs'
import { rowTitle } from '../../shared/outside'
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
