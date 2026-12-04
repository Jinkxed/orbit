import { jobLabel } from '../../shared/jobs'
import { rowTitle } from '../../shared/outside'
import { liveBackgroundJobs } from '../../shared/status'
import type { SessionRef } from '../../shared/thread'
import type { GoalRunJobs } from '../../shared/standing'
import type { BackgroundJob, OutsideRow, Provider } from '../../shared/types'

/** One background job running now, as the Agents tab's Running now lists it: the job, and the session it runs in. */
export interface RunningJob {
  /** `<row kind>:<row id>:<job id>` for a board session, `goal:<run id>:<job id>` for a goal's; unique across both. */
  key: string
  provider: Provider
  kind: BackgroundJob['kind']
  /** The job's name as a card says it (jobLabel). */
  label: string
  /** ISO time it started; null when unknown. */
  startedAt: string | null
  /** The session's title, as its card (or its goal's run) shows it. */
  session: string
  /** The session, for Go to session. */
  ref: SessionRef
  /** The goal the session is filed under, whose page Go to session opens at the run; null for a board session. */
  goalId: string | null
}

/** A goal run's board key, as its card would have it (OutsideRow.cardKey): `provider:nativeRef`, else `run:<id>`. */
const runCardKey = (run: GoalRunJobs): string => (run.nativeRef ? `${run.provider}:${run.nativeRef}` : `run:${run.runId}`)

/**
 * Every background job still running (liveBackgroundJobs, the same rule the cards use): agents, shells, loops and
 * workflows, each with its session. On the board's rows, and on the sessions filed under goals (`goalJobs`); a
 * session on both (filed while the board still lists it) counts once, as its board row. Newest first; a job whose start
 * is unknown goes last.
 */
export function runningNow(rows: readonly OutsideRow[], goalJobs: readonly GoalRunJobs[], now: number): RunningJob[] {
  const onBoard = new Set(rows.map((row) => row.cardKey))
  const jobs = [
    ...rows.flatMap((row) =>
      liveBackgroundJobs(row.jobs, row.recordActivityAt, now).map(
        (job): RunningJob => ({
          key: `${row.kind}:${row.id}:${job.id}`,
          provider: row.provider,
          kind: job.kind,
          label: jobLabel(job),
          startedAt: job.startedAt,
          session: rowTitle(row),
          ref: { type: row.kind, id: row.id },
          goalId: null,
        }),
      ),
    ),
    ...goalJobs.flatMap((run) =>
      onBoard.has(runCardKey(run))
        ? []
        : liveBackgroundJobs(run.jobs, run.recordActivityAt, now).map(
            (job): RunningJob => ({
              key: `goal:${run.runId}:${job.id}`,
              provider: run.provider,
              kind: job.kind,
              label: jobLabel(job),
              startedAt: job.startedAt,
              session: run.title,
              ref: { type: 'run', id: run.runId },
              goalId: run.goalId,
            }),
          ),
    ),
  ]
  const started = (j: RunningJob) => (j.startedAt ? Date.parse(j.startedAt) || 0 : 0)
  return jobs.sort((a, b) => started(b) - started(a))
}
