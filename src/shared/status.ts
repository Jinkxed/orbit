import type { BackgroundJob, GoalStatus, NeedsYouReason, RunOutside, RunStatus } from './types'
import { knownNames } from './jobs'

/** A run Orbit drives not heard from this long has gone quiet (its CLI wedged): a side session's card no longer counts it. */
export const STALE_AFTER_MS = 5 * 60_000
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
 * hover, tabs, goals, thread view, the watcher's refresh) goes through it.
 */
export function liveBackgroundJobs(jobs: readonly BackgroundJob[] | undefined, recordActivityAt: string | null, now: number): BackgroundJob[] {
  if (!jobs?.length) return []
  const at = jobsActiveAt(jobs, recordActivityAt)
  const fresh = at !== null && now - at < BACKGROUND_STALE_AFTER_MS
  return jobs.filter((j) => (j.kind === 'loop' ? j.until === undefined || now < Date.parse(j.until) : fresh))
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

export interface StatusInput {
  doneAt: string | null
  runs: Array<{
    id: string
    title: string
    status: RunStatus
    endedAt: string | null
    hasOutput: boolean
    outputSeenAt: string | null
    /** For a run Orbit only observes: whether its process runs (null when unknown) and its record's last write. */
    liveness?: Pick<RunOutside, 'processRunning' | 'recordActivityAt'>
    /** Its session's record as last read (observed, or driven between Orbit's turns): background jobs it showed, and its newest write. */
    outside?: Pick<RunOutside, 'jobs' | 'recordActivityAt'> | null
    /** Its latest turn ended on a question written as text (Run.waitsOnYou). */
    waitsOnYou: boolean
    /** Chad's Stop is under way (Run.stopping). */
    stopping?: boolean
  }>
  pending: Array<{
    runId: string
    kind: 'approval' | 'question'
    state: 'open' | 'answered' | 'expired'
  }>
}

/** A run with a live turn: its CLI is (or should be) working. */
export const ACTIVE_STATUSES = ['starting', 'running'] as const satisfies readonly RunStatus[]
/** A run that ended; only an explicit resume (continue) moves it again. */
export const TERMINAL_STATUSES = ['failed', 'completed', 'interrupted'] as const satisfies readonly RunStatus[]

export const isActive = (s: RunStatus): boolean => (ACTIVE_STATUSES as readonly RunStatus[]).includes(s)
export const isTerminal = (s: RunStatus): boolean => (TERMINAL_STATUSES as readonly RunStatus[]).includes(s)

/**
 * A run waits on Chad through a question written as text: its latest turn was judged to end on one, no turn runs now
 * (a running run is Working), and it did not fail (a reply that never reached the session must not read as still
 * waiting). An open request is the other way a run waits on him.
 */
export const waitsOnYou = (r: { status: RunStatus; waitsOnYou: boolean }): boolean =>
  r.waitsOnYou && !isActive(r.status) && r.status !== 'failed'

/** NeedsYouReason from most to least explicit: an approval, then a question card, then a question asked in text. */
const NEEDS_YOU_REASONS = ['approval', 'question', 'text'] as const satisfies readonly NeedsYouReason[]

/** The one precedence rule: of the reasons that apply (falsy entries are none), the most explicit; undefined when none does. */
export const needsYouReason = (...reasons: (NeedsYouReason | false | null | undefined)[]): NeedsYouReason | undefined =>
  NEEDS_YOU_REASONS.find((r) => reasons.includes(r))

type PendingKind = StatusInput['pending'][number]['kind']

/**
 * The one rule for whether, and why, a run needs Chad: the kinds of its open requests (approval, question), or a
 * question written as text (waitsOnYou); undefined when it does not. The goal status, the board's loose runs and a
 * comparison's status line all go through it.
 */
export const runWaitingReason = (r: { status: RunStatus; waitsOnYou: boolean }, openKinds: readonly PendingKind[]): NeedsYouReason | undefined =>
  needsYouReason(...openKinds, waitsOnYou(r) && 'text')

/** runWaitingReason as a yes or no, for a caller that knows only whether the run has an open request. */
export const runNeedsYou = (r: { status: RunStatus; waitsOnYou: boolean }, hasOpenPending: boolean): boolean =>
  hasOpenPending || runWaitingReason(r, []) !== undefined

/** Not heard from in `after` (STALE_AFTER_MS by default); never without a time. `lastEventAt` is ISO text or epoch ms. */
export function isStale(lastEventAt: string | number | null, now: Date | number, after = STALE_AFTER_MS): boolean {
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

/** How long ago, briefly: "Just now", "5m ago", "3h ago", "Yesterday", else the date ("Nov 20"). */
export function formatAgo(iso: string, now: Date | number): string {
  const then = new Date(iso)
  const at = new Date(now)
  const mins = Math.floor((at.getTime() - then.getTime()) / 60_000)
  if (mins < 1) return 'Just now'
  if (mins < 60) return `${mins}m ago`
  if (sameDay(then, at)) return `${Math.floor(mins / 60)}h ago`
  const yesterday = new Date(at)
  yesterday.setDate(at.getDate() - 1)
  if (sameDay(then, yesterday)) return 'Yesterday'
  return then.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

/** A time for today ("3:05 PM"), else with its date ("Nov 20, 9:05 AM"). */
export function formatWhen(iso: string, now: Date | number): string {
  const d = new Date(iso)
  const today = sameDay(d, new Date(now))
  return today ? formatTime(d) : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${formatTime(d)}`
}

/** Jobs a run's session still runs in background after its turn ended (liveBackgroundJobs); none for a live turn. */
const runBackground = (r: StatusInput['runs'][number], now: Date): BackgroundJob[] =>
  !isActive(r.status) && r.outside ? liveBackgroundJobs(r.outside.jobs, r.outside.recordActivityAt, now.getTime()) : []

/**
 * A run whose turn works now: active, and for one Orbit only observes (`liveness`), its turn live (turnLive). One rule
 * for the board, the fork gate and the side session cap: an observed session whose process died mid-turn stays
 * 'running', yet never works.
 */
export const turnWorking = (r: Pick<StatusInput['runs'][number], 'status' | 'liveness'>, now: number): boolean =>
  isActive(r.status) && (!r.liveness || turnLive(r.liveness.processRunning, r.liveness.recordActivityAt, now))

/** Per-run phrase and sort rank (active first). Null when the run has nothing to say. `needsYou`: it has a runWaitingReason. */
function describeRun(
  r: StatusInput['runs'][number],
  needsYou: boolean,
  now: Date,
): { rank: number; text: string } | null {
  if (needsYou) return { rank: 2, text: `${r.title} needs you` }
  if (r.stopping) return { rank: 0, text: `${r.title} stopping` }
  if (turnWorking(r, now.getTime())) return { rank: 0, text: `${r.title} running` }
  // An observed turn that is not live stopped where it ran: said so, never left out as if nothing happened.
  if (isActive(r.status)) return { rank: 1, text: `${r.title} stopped` }
  if (runBackground(r, now).length) return { rank: 0, text: `${r.title} working in background` }
  // Failure never reads as ready, even when the run left unseen output.
  if (r.status === 'failed') return { rank: 3, text: `${r.title} failed` }
  if (r.hasOutput && !r.outputSeenAt) return { rank: 4, text: `${r.title} ready` }
  return null
}

/**
 * A goal's status and summary from its runs. A run whose session works in background (its turn ended, jobs it started
 * still run) keeps the goal working; `background` is their jobs together when every working run is in background, 0
 * otherwise; `jobs` names them. While it needs Chad, `waitingReason` is the most explicit of its waiting runs' reasons.
 */
export function deriveGoalStatus(
  input: StatusInput,
  now: Date,
): { status: GoalStatus; summary: string; background: number; jobs?: string[]; waitingReason?: NeedsYouReason } {
  const at = now.getTime()
  const openKinds = new Map<string, PendingKind[]>()
  for (const p of input.pending) {
    if (p.state !== 'open') continue
    const kinds = openKinds.get(p.runId)
    if (kinds) kinds.push(p.kind)
    else openKinds.set(p.runId, [p.kind])
  }
  const reasons = new Map(input.runs.map((r) => [r.id, runWaitingReason(r, openKinds.get(r.id) ?? [])]))
  const waitingReason = needsYouReason(...reasons.values())

  const phrases = input.runs
    .map((r) => describeRun(r, reasons.get(r.id) !== undefined, now))
    .filter((p): p is { rank: number; text: string } => p !== null)
    .sort((a, b) => a.rank - b.rank)
  const summary = phrases.map((p) => p.text).join(' · ')

  let status: GoalStatus
  if (input.doneAt) status = 'done'
  else if (waitingReason) status = 'needs_you'
  else if (input.runs.some((r) => turnWorking(r, at) || runBackground(r, now).length)) status = 'working'
  else if (input.runs.some((r) => r.hasOutput && !r.outputSeenAt)) status = 'ready_to_review'
  else status = 'ready'

  const working = status === 'working' && !input.runs.some((r) => turnWorking(r, at))
  const jobs = working ? input.runs.flatMap((r) => runBackground(r, now)) : []
  const names = knownNames(jobs)
  return {
    status,
    summary,
    background: jobs.length,
    ...(names.length ? { jobs: names } : {}),
    ...(status === 'needs_you' ? { waitingReason } : {}),
  }
}
