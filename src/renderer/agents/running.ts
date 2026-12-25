import { jobLabel } from '../../shared/jobs'
import { isLive, rowTitle, type SessionFamily } from '../../shared/outside'
import { ACTIVE_PHASES, PHASE_WORDS, type ShiftRun } from '../../shared/shifts'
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

function liveManagedFamily(family: SessionFamily): boolean {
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

export function activeShiftWorkers(runs: readonly ShiftRun[]) {
  return runs.flatMap(run => run.items.flatMap(item =>
    item.runId && ACTIVE_PHASES.has(item.phase)
      ? [{ runId: item.runId, shiftRunId: run.id, name: run.name, id: item.id, phase: item.phase }]
      : []))
}

export function linkedShiftWorkers(workers: ReturnType<typeof activeShiftWorkers>, byRun: ReadonlyMap<string, OutsideRow>) {
  return workers.flatMap(worker => {
    const row = byRun.get(worker.runId)
    return row ? [{ ...worker, row }] : []
  })
}

export function shiftWorkers(workers: ReturnType<typeof linkedShiftWorkers>): RunningJob[] {
  return workers.map(({ row, shiftRunId, name, id, phase }) => ({
    key: `shift:${id}`,
    provider: row.provider,
    kind: 'shift',
    label: name,
    // The item's own start is not kept.
    startedAt: null,
    session: rowTitle(row),
    ref: { type: 'run', id: row.id },
    shift: { shiftRunId, state: PHASE_WORDS[phase] },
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

/** Track changes without formatting or sorting descriptions until Overview opens. */
export function backgroundWork() {
  const active = new Map<string, ReturnType<typeof backgroundActivity>>()
  const descriptions = new WeakMap<ReturnType<typeof backgroundActivity>, RunningJob[]>()
  let revision = 0
  return {
    get revision() { return revision },
    update(id: string, work?: ReturnType<typeof backgroundActivity>) {
      const previous = active.get(id)
      if (!previous && !work?.jobs.length) return
      if (previous && previous.row === work?.row && previous.jobs.length === work.jobs.length &&
        previous.jobs.every((job, i) => job === work.jobs[i])) return
      revision++
      if (work?.jobs.length) active.set(id, work)
      else active.delete(id)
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
