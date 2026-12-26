import type { BackgroundJob, NeedsYouReason, RunOutside, RunStatus } from './types'

/**
 * An open turn in a session Orbit only observes, where no process signal says whether it still runs (Codex), counts as
 * working only within this long of its record's last write; after that it reads as stopped.
 */
export const OUTSIDE_STALE_AFTER_MS = 30 * 60_000
/**
 * A Claude session whose turn ended with background jobs still running reads "working in background" until its record
 * has not been written for this long: by then the process that ran the jobs is presumably gone.
 */
export const BACKGROUND_STALE_AFTER_MS = 6 * 3_600_000

/**
 * Whether background work last seen alive at `at` (epoch ms) still counts at `now`: within BACKGROUND_STALE_AFTER_MS. The
 * board (liveBackgroundJobs) asks it of the present; the agent hours ask it of each sign of life after the one before.
 */
const backgroundExpiry = (at: number): number => at + BACKGROUND_STALE_AFTER_MS
export const backgroundFresh = (at: number, now: number): boolean => now < backgroundExpiry(at)

/**
 * The newest sign of life of a session's background work (epoch ms): its record's newest write or any running agent's
 * latest step, whichever is later; null when neither is known.
 */
export function jobsActiveAt(jobs: readonly BackgroundJob[], recordActivityAt: string | null): number | null {
  let at = recordActivityAt === null ? null : Date.parse(recordActivityAt)
  for (const j of jobs) if (j.activity) at = Math.max(at ?? 0, Date.parse(j.activity.at))
  return at === null || Number.isNaN(at) ? null : at
}

/**
 * The one rule for whether a session's background jobs still count: those its record showed running, while it or one
 * of its agents was written within BACKGROUND_STALE_AFTER_MS of `now` (a long subagent that keeps writing keeps them
 * live). Its loops never go stale that way (a loop may fire hours apart, and ends with its process, which the callers
 * that know it rule on: liveJobs, observeOwnRuns); one counts until its `until`, when it has one. Every reader (board,
 * hover, tabs, thread view, the watcher's refresh) goes through it.
 */
export function liveBackgroundJobs(jobs: readonly BackgroundJob[] | undefined, recordActivityAt: string | null, now: number): BackgroundJob[] {
  return jobs?.length ? backgroundSnapshot(jobs, recordActivityAt, now).jobs : []
}

/** The next expiry lets the renderer revisit only sessions whose live jobs may have changed. */
export function backgroundSnapshot(recorded: readonly BackgroundJob[] | undefined, recordActivityAt: string | null, now: number) {
  const jobs: BackgroundJob[] = []
  let expiresAt = Infinity
  if (recorded?.length) {
    const at = jobsActiveAt(recorded, recordActivityAt)
    const staleAt = at === null ? -Infinity : backgroundExpiry(at)
    for (const job of recorded) {
      const until = job.kind !== 'loop' ? staleAt : job.until === undefined ? Infinity : Date.parse(job.until)
      if (now < until) {
        jobs.push(job)
        expiresAt = Math.min(expiresAt, until)
      }
    }
  }
  return { jobs, expiresAt }
}

/** A run still at work: its turn running, or work it started going on after it (a loop, background jobs). */
export const runWorking = (r: { status: RunStatus; outside?: Pick<RunOutside, 'jobs' | 'recordActivityAt'> | null }, now: number): boolean =>
  isActive(r.status) || (!!r.outside && liveBackgroundJobs(r.outside.jobs, r.outside.recordActivityAt, now).length > 0)

/** Whether a run's session has a loop scheduled that still counts (liveBackgroundJobs): Stop is offered for it. */
export const runLooping = (r: { outside?: Pick<RunOutside, 'jobs' | 'recordActivityAt'> | null }, now: number): boolean =>
  !!r.outside && liveBackgroundJobs(r.outside.jobs, r.outside.recordActivityAt, now).some((j) => j.kind === 'loop')

/**
 * Whether Stop is owed between turns: a loop scheduled (runLooping), or what the run's last Stop could not stop
 * (Run.stopUnfinished), offered to try again.
 */
export const stopOwed = (r: { outside?: Pick<RunOutside, 'jobs' | 'recordActivityAt'> | null; stopUnfinished?: true }, now: number): boolean =>
  runLooping(r, now) || r.stopUnfinished === true

/** A run with a live turn: its CLI is (or should be) working. */
export const ACTIVE_STATUSES = ['starting', 'running'] as const satisfies readonly RunStatus[]
/** A run that ended; only an explicit resume (continue) moves it again. */
export const TERMINAL_STATUSES = ['failed', 'completed', 'interrupted'] as const satisfies readonly RunStatus[]

export const isActive = (s: RunStatus): boolean => (ACTIVE_STATUSES as readonly RunStatus[]).includes(s)
export const isTerminal = (s: RunStatus): boolean => (TERMINAL_STATUSES as readonly RunStatus[]).includes(s)

/**
 * A run waits on Chad through a follow-up in text: its latest turn was judged to leave one, no turn runs now
 * (a running run is Working), and it did not fail (a reply that never reached the session must not read as still
 * waiting). An open request is the other way a run waits on him.
 */
export const waitsOnYou = (r: { status: RunStatus; waitsOnYou: boolean }): boolean =>
  r.waitsOnYou && !isActive(r.status) && r.status !== 'failed'

/** NeedsYouReason from most to least explicit: an approval, then a question card, then a follow-up in text. */
const NEEDS_YOU_REASONS = ['approval', 'question', 'failed', 'text'] as const satisfies readonly NeedsYouReason[]

/** Why a session in Needs you waits, in words: the board's reason chip and the menu bar's list say it alike. */
export const NEEDS_YOU_LABEL: Record<NeedsYouReason, string> = { approval: 'Approval', question: 'Question', text: 'Follow-up', failed: 'Run failed' }

/** The one precedence rule: of the reasons that apply (falsy entries are none), the most explicit; undefined when none does. */
export const needsYouReason = (...reasons: (NeedsYouReason | false | null | undefined)[]): NeedsYouReason | undefined =>
  NEEDS_YOU_REASONS.find((r) => reasons.includes(r))

export type PendingKind = 'approval' | 'question'

/**
 * The one rule for whether, and why, a run needs Chad: the kinds of its open requests (approval, question), or a
 * follow-up in text (waitsOnYou); undefined when it does not. The board's runs and a side session's standing
 * (list_side_sessions) both go through it.
 */
export const runWaitingReason = (r: { status: RunStatus; waitsOnYou: boolean }, openKinds: readonly PendingKind[]): NeedsYouReason | undefined =>
  needsYouReason(...openKinds, waitsOnYou(r) && 'text')

/**
 * The kinds of request a run waits on: its `pending` open ones, and an approval when the permission hook holds `held`
 * for its session (a session Orbit does not drive), so the thread view and the orbit tools read it alike.
 */
export const openKinds = (pending: readonly PendingKind[], held: number): readonly PendingKind[] =>
  held > 0 ? [...pending, 'approval'] : pending

/** Not heard from in `after` ms; never without a time. `lastEventAt` is ISO text or epoch ms. */
export function isStale(lastEventAt: string | number | null, now: Date | number, after: number): boolean {
  if (!lastEventAt) return false
  return new Date(now).getTime() - new Date(lastEventAt).getTime() >= after
}

/**
 * Whether an open turn is still working: its process runs, by the process registry (Claude); where that is unknown
 * (Codex), its record was written within OUTSIDE_STALE_AFTER_MS. A turn that is not live has stopped: Working is never
 * shown for a silent session.
 */
export function turnLive(processRunning: boolean | null, at: string | null, now: number): boolean {
  return processRunning ?? (at !== null && !isStale(at, now, OUTSIDE_STALE_AFTER_MS))
}

/** "3:05 PM", with a plain space whatever the locale data uses. */
export function formatTime(d: Date): string {
  return d
    .toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })
    .replace(/\s/g, ' ')
}

const sameDay = (a: Date, b: Date): boolean => a.toDateString() === b.toDateString()

/** The changing part of an age label. Once it shows the calendar date, only the timestamp matters. */
function relativeAge(then: Date, at: Date): string | null {
  const mins = Math.floor((at.getTime() - then.getTime()) / 60_000)
  if (mins < 1) return 'Just now'
  if (mins < 60) return `${mins}m ago`
  if (sameDay(then, at)) return `${Math.floor(mins / 60)}h ago`
  const yesterday = new Date(at)
  yesterday.setDate(at.getDate() - 1)
  if (sameDay(then, yesterday)) return 'Yesterday'
  return null
}

/** Whether an unchanged timestamp still has the same label, without formatting a fixed date twice. */
export function sameAge(iso: string, before: number, after: number): boolean {
  const then = new Date(iso)
  return relativeAge(then, new Date(before)) === relativeAge(then, new Date(after))
}

/** How long ago, briefly: "Just now", "5m ago", "3h ago", "Yesterday", else the date ("Nov 20"). */
export function formatAgo(iso: string, now: Date | number): string {
  const then = new Date(iso)
  return relativeAge(then, new Date(now)) ?? then.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

/** A time for today ("3:05 PM"), else with its date ("Nov 20, 9:05 AM"). */
export function formatWhen(iso: string, now: Date | number): string {
  const d = new Date(iso)
  const today = sameDay(d, new Date(now))
  return today ? formatTime(d) : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${formatTime(d)}`
}

/**
 * A run whose turn works now: active, and for one Orbit only observes (`liveness`), its turn live (turnLive). One rule
 * for the board, the fork gate and the side session cap: an observed session whose process died mid-turn stays
 * 'running', yet never works.
 */
export const turnWorking = (r: { status: RunStatus; liveness?: Pick<RunOutside, 'processRunning' | 'recordActivityAt'> }, now: number): boolean =>
  isActive(r.status) && (!r.liveness || turnLive(r.liveness.processRunning, r.liveness.recordActivityAt, now))
