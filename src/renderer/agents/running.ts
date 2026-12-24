import { jobLabel } from '../../shared/jobs'
import { isLive, rowTitle, type SessionFamily } from '../../shared/outside'
import { ACTIVE_PHASES, PHASE_WORDS, type ShiftRun } from '../../shared/shifts'
import type { StandingList } from '../../shared/standing'
import { backgroundSnapshot, liveBackgroundJobs } from '../../shared/status'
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

export function activeManagedFamily({ row, placement }: SessionFamily): boolean {
  return Boolean(row.startedByManagedAgent && (placement.column === 'needs_you' || placement.column === 'working'))
}

export function liveManagedFamily(family: SessionFamily): boolean {
  // An archived parent can keep working while a child holds the family's attention.
  return isLive(family.placement) || Boolean(family.waitingOn && isLive(family.ownPlacement))
}

/** Reuse Home's family placement, including work and requests in side sessions. */
export function managedActivity(families: Iterable<SessionFamily>) {
  const active = new Map<string, SessionFamily>()
  const running: RunningJob[] = []
  for (const family of families) {
    if (!activeManagedFamily(family)) continue
    const { row } = family
    active.set(row.id, family)
    if (liveManagedFamily(family)) running.push({
      key: 'managed:' + row.id, kind: 'agent', provider: row.provider, label: 'Orbit session',
      session: rowTitle(row), ref: { type: 'run', id: row.id }, startedAt: null,
    })
  }
  return { active, running }
}

/** Shift workers contribute to the badge even before their Running now descriptions are needed. */
export function activeShiftWorkers(byRun: ReadonlyMap<string, OutsideRow>, runs: readonly ShiftRun[]) {
  return runs.flatMap(run => run.items.flatMap(item => {
    const row = item.runId ? byRun.get(item.runId) : undefined
    return row && ACTIVE_PHASES.has(item.phase) ? [{ row, run, item }] : []
  }))
}

export function shiftWorkers(workers: ReturnType<typeof activeShiftWorkers>): RunningJob[] {
  return workers.map(({ row, run, item }) => ({
    key: `shift:${item.id}`,
    provider: row.provider,
    kind: 'shift',
    label: run.name,
    // The item's own start is not kept.
    startedAt: null,
    session: rowTitle(row),
    ref: { type: 'run', id: row.id },
    shift: { shiftRunId: run.id, state: PHASE_WORDS[item.phase] },
  }))
}

function jobsForSession(row: OutsideRow, jobs: readonly BackgroundJob[]): RunningJob[] {
  const session = rowTitle(row)
  return jobs.map(job => ({
    key: `${row.kind}:${row.id}:${job.id}`,
    provider: row.provider,
    kind: job.kind,
    label: jobLabel(job),
    startedAt: job.startedAt,
    session,
    ref: { type: row.kind, id: row.id },
  }))
}

function newestFirst(jobs: RunningJob[]) {
  const started = (job: RunningJob) => (job.startedAt ? Date.parse(job.startedAt) || 0 : 0)
  return jobs.sort((a, b) => started(b) - started(a))
}

/** Every live background job, newest first, with unknown starts last. */
export function runningNow(rows: readonly OutsideRow[], now: number): RunningJob[] {
  return newestFirst(rows.flatMap(row => {
    const jobs = liveBackgroundJobs(row.jobs, row.recordActivityAt, now)
    return jobs.length ? jobsForSession(row, jobs) : []
  }))
}

export function backgroundActivity(row: OutsideRow, now: number) {
  return { row, ...backgroundSnapshot(row.jobs, row.recordActivityAt, now) }
}

/** The count and occupied session keys are available without formatting or sorting descriptions. */
export function backgroundWork() {
  const active = new Map<string, ReturnType<typeof backgroundActivity>>()
  const descriptions = new WeakMap<ReturnType<typeof backgroundActivity>, RunningJob[]>()
  let count = 0
  let revision = 0
  return {
    get count() { return count },
    get revision() { return revision },
    has: (ref: SessionRef) => active.get(ref.id)?.row.kind === ref.type,
    update(id: string, work?: ReturnType<typeof backgroundActivity>) {
      const previous = active.get(id)
      if (!previous && !work?.jobs.length) return
      if (previous && previous.row === work?.row && previous.jobs.length === work.jobs.length &&
        previous.jobs.every((job, i) => job === work.jobs[i])) return
      revision++
      count -= previous?.jobs.length ?? 0
      if (work?.jobs.length) {
        count += work.jobs.length
        active.set(id, work)
      } else active.delete(id)
    },
    details(compare: (a: OutsideRow, b: OutsideRow) => number) {
      // Match the board's tie order for jobs with identical or unknown starts.
      const ordered = [...active.values()].sort((a, b) => compare(a.row, b.row))
      return newestFirst(ordered.flatMap(work => {
        const cached = descriptions.get(work)
        if (cached) return cached
        const jobs = jobsForSession(work.row, work.jobs)
        descriptions.set(work, jobs)
        return jobs
      }))
    },
  }
}

/**
 * The standing agents mid-run that the Agents tab's count holds beside Running now's jobs (`running`): those whose
 * source Orbit reads live (a local store it watches). A run known only as of a fetch (a cloud run) is left out: its
 * state holds until the tab opens and fetches again, so counting it could show a run that ended long ago. An agent that
 * is a session in Orbit (the dot) is left out while that session has a job in Running now: its jobs are what runs.
 */
export function countStandingWork(standing: StandingList | null, hasWork: (ref: SessionRef) => boolean): number {
  return (
    standing?.agents.filter(
      (a) => a.state === 'running' && a.freshness.kind === 'live' && !(a.session && hasWork(a.session)),
    ).length ?? 0
  )
}

export function liveRunningAgents(standing: StandingList | null, running: readonly RunningJob[]): number {
  const withJobs = new Set(running.map((job) => `${job.ref.type}:${job.ref.id}`))
  return countStandingWork(standing, ref => withJobs.has(`${ref.type}:${ref.id}`))
}
