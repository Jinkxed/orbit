/**
 * Shifts: a bounded handoff of one or more outcomes to a contained worker, checked by Orbit and handed back for review
 * (docs/superpowers/specs/2026-12-10-shifts.md). The types every surface reads (Shifts list and detail, Home cards,
 * Agents, the thread strip), one projection from stored state, and the labels and counts they share.
 */
import { plural } from './text'

/** Night Shift hands back at the next scheduled workday start; While I'm away takes a finish time today. */
export type ShiftPreset = 'night' | 'away'

/**
 * Where one item's execution is, apart from its readiness, its decisions and the engineer's review:
 * - queued: confirmed, waiting for its start time or a worker slot
 * - running: its worker has a turn (or is being started)
 * - checking: Orbit runs its confirmed check on the worker's result
 * - ready: the check passed on the recorded content; awaiting review
 * - needs_decision: the worker asked a reserved decision and yielded
 * - check_failed: the check failed after the repair attempt
 * - partial: reviewable work with no check run (none confirmed, or it could not run)
 * - interrupted: the worker's turn failed or was cut off (a quit, a lost process, the cutoff)
 * - stopped: stopped by the engineer
 * - taken_over: the engineer took the worker over; Orbit no longer dispatches it
 */
export type ShiftItemPhase =
  | 'queued'
  | 'running'
  | 'checking'
  | 'ready'
  | 'needs_decision'
  | 'check_failed'
  | 'partial'
  | 'interrupted'
  | 'stopped'
  | 'taken_over'

/** Phases a worker or a check is active in: they hold a worker slot and keep the Mac awake when asked. */
export const ACTIVE_PHASES: ReadonlySet<ShiftItemPhase> = new Set(['running', 'checking'])
/** Phases that end an item's dispatch: nothing more starts for it without the engineer. */
export const SETTLED_PHASES: ReadonlySet<ShiftItemPhase> = new Set(['ready', 'needs_decision', 'check_failed', 'partial', 'interrupted', 'stopped', 'taken_over'])
/** Settled phases that hand a result back (verified or not) for the engineer to review. */
export const HANDED_BACK_PHASES: ReadonlySet<ShiftItemPhase> = new Set(['ready', 'check_failed', 'partial', 'interrupted'])

/** The confirmed handoff a worker receives, one revision of it. */
export interface ShiftBrief {
  /** What done looks like. */
  outcome: string
  /** The context the engineer confirmed: decisions already made, constraints, where to look. */
  context: string
  /** Decisions held for the engineer: the worker asks rather than choosing. */
  reserved: string[]
  /** The check Orbit runs on the result, as one shell command line; empty for none (the result is then partial). */
  check: string
  /** Paths (tests, fixtures, expected output) the worker must not change; a result that changes one is not verified. */
  pinned: string[]
}

export interface ShiftDecision {
  id: string
  itemId: string
  question: string
  recommended: string
  consequence: string
  /** The engineer's answer; null while outstanding. */
  answer: string | null
  answeredAt: string | null
  createdAt: string
}

/**
 * What one run of the check found:
 * - passed / failed: the command ran on the recorded content and exited 0 / not 0
 * - unavailable: it could not run (no check, the runner failed to start)
 * - modified: it ran, but the content changed while it ran, so its result is bound to nothing
 * - pinned_changed: the result changes a pinned path; the check is not run
 */
export type ShiftCheckResult = 'passed' | 'failed' | 'unavailable' | 'modified' | 'pinned_changed'

export interface ShiftVerification {
  id: string
  command: string
  result: ShiftCheckResult
  exitCode: number | null
  /** The git tree of the complete result the check ran on (tracked and untracked files, ignored ones left out). */
  inputTree: string | null
  baseCommit: string | null
  /** The commit Orbit made of that tree on the worker's local branch once it passed; null otherwise. */
  snapshotCommit: string | null
  /** The bounded log of the check's output, kept under Orbit's data root (evidence outlives the workspace). */
  logPath: string | null
  detail: string | null
  ranAt: string
}

export interface ShiftCheckpoint {
  note: string
  at: string
}

export interface ShiftItemView {
  id: string
  outcome: string
  phase: ShiftItemPhase
  /** Why it is in that phase, when there is more to say (an error, what was missing). */
  phaseDetail: string | null
  /** The worker's run; null until it starts. */
  runId: string | null
  /** The worker's session as provider:native_ref, once it has one: the key Home and the thread use. */
  sessionKey: string | null
  sourceFolder: string
  workspace: string | null
  branch: string | null
  baseCommit: string | null
  decisions: ShiftDecision[]
  /** The newest check run, or null when none ran. */
  verification: ShiftVerification | null
  checkpoints: ShiftCheckpoint[]
  /** The worker's own summary of what changed, from its latest submission; null when it submitted none. */
  summary: string | null
  /** Repairs used after a failed check (one by default). */
  repairs: number
  review: 'accepted' | 'rework' | null
}

/** Upcoming until it starts, active while it may still start or advance work, past once finished or cancelled. */
export type ShiftState = 'upcoming' | 'active' | 'past'

export interface ShiftView {
  id: string
  title: string
  preset: ShiftPreset
  timezone: string
  startsAt: string
  /** The dispatch cutoff ("Stop starting work at"): no work starts after it, and active workers are asked to stop. */
  stopStartingAt: string
  keepAwake: boolean
  /** The thread it was handed off from, as provider:native_ref; null when none. */
  sourceKey: string | null
  sourceRunId: string | null
  brief: ShiftBrief
  briefRevision: number
  createdAt: string
  cancelledAt: string | null
  finishedAt: string | null
  state: ShiftState
  items: ShiftItemView[]
}

/** The compact shift fact a Home card, an Agents row or a thread strip shows for one session. */
export interface ShiftLink {
  shiftId: string
  itemId: string
  /** 'worker' on the worker's own card, 'source' on the thread it was handed off from. */
  role: 'worker' | 'source'
  label: string
  /** An outstanding decision or a deliverable awaiting review: it raises the card to Needs you. */
  needsYou: boolean
}

/** Outstanding decisions of an item. */
export const openDecisions = (item: Pick<ShiftItemView, 'decisions'>): ShiftDecision[] => item.decisions.filter((d) => d.answer === null)

/**
 * An item as its label and its needs-you read it: its phase, its review, and its decisions, either the list (a
 * ShiftItemView) or only how many are open (all main reads for the board's links on every refresh: shiftLinks in
 * store/shifts.ts).
 */
export type ShiftItemFacts = Pick<ShiftItemView, 'phase' | 'review'> & ({ decisions: readonly Pick<ShiftDecision, 'answer'>[] } | { openDecisions: number })

/** Phases that leave the worker to the engineer: taken over (they drive its session now) or stopped (they ended it). */
export const ENDED_PHASES: ReadonlySet<ShiftItemPhase> = new Set(['taken_over', 'stopped'])

/**
 * How many of an item's decisions wait on the engineer: its outstanding ones, and none once it is taken over or stopped,
 * since Orbit resumes that worker no more and main refuses an answer (answerProblem).
 */
export function waitingDecisions(item: ShiftItemFacts): number {
  if (ENDED_PHASES.has(item.phase)) return 0
  return 'openDecisions' in item ? item.openDecisions : item.decisions.filter((d) => d.answer === null).length
}

/**
 * Whether an item waits on the engineer: a decision waiting on them, or a result handed back and not yet reviewed. One
 * taken over or stopped waits on nothing: the engineer drives its session now, or ended it.
 */
export const itemNeedsYou = (item: ShiftItemFacts): boolean => waitingDecisions(item) > 0 || canReview(item)

/** Whether the engineer can review an item: it handed a result back, and it is not reviewed yet. */
export const canReview = (item: Pick<ShiftItemView, 'phase' | 'review'>): boolean => HANDED_BACK_PHASES.has(item.phase) && item.review === null

/**
 * Whether Take over is offered: a worker that has a session, still live (queued, working, verifying) or settled and not
 * accepted. A result sent back for rework is taken over to do the rework (its workspace stays held until then). One
 * already taken over or stopped has no worker left to take, and an accepted one is finished with.
 */
export function canTakeOver(item: Pick<ShiftItemView, 'phase' | 'review' | 'runId'>): boolean {
  if (item.runId === null || ENDED_PHASES.has(item.phase)) return false
  if (item.phase === 'queued' || ACTIVE_PHASES.has(item.phase)) return true
  return SETTLED_PHASES.has(item.phase) && item.review !== 'accepted'
}

/**
 * Why an item's open decision takes no answer now, as the Shifts page shows it and main refuses with it; null when it
 * does: only an item waiting on it (needs_decision). A worker that asked is still finishing its turn until that turn
 * ends; one stopped, taken over or handed back is no longer resumed by Orbit.
 */
export function answerProblem(phase: ShiftItemPhase): string | null {
  if (phase === 'needs_decision') return null
  if (ACTIVE_PHASES.has(phase)) return 'The worker is still finishing its turn: answer once it is waiting on you'
  if (phase === 'stopped') return 'The shift was stopped, so Orbit does not resume its worker'
  return 'Orbit no longer resumes this worker: reply in its session instead'
}

/**
 * The one most relevant fact about an item, in a few words ("Verifying", "1 decision", "Ready for review"). One taken
 * over or stopped reads as that, whatever it had asked.
 */
export function itemLabel(item: ShiftItemFacts): string {
  const open = waitingDecisions(item)
  if (open > 0) return plural(open, 'decision', 'decisions')
  if (item.review === 'accepted') return 'Accepted'
  if (item.review === 'rework') return 'Rework requested'
  switch (item.phase) {
    case 'queued':
      return 'Queued'
    case 'running':
      return 'Working'
    case 'checking':
      return 'Verifying'
    case 'ready':
      return 'Ready for review'
    // Held with every decision answered: the answer that left none open moves it on in the same step (dispatcher.ts
    // answer), so this is not expected; if read, it says what is true, never that it waits on the engineer.
    case 'needs_decision':
      return 'Answered'
    case 'check_failed':
      return 'Check failed'
    case 'partial':
      return 'Partial, not verified'
    case 'interrupted':
      return 'Interrupted'
    case 'stopped':
      return 'Stopped'
    case 'taken_over':
      return 'Taken over'
  }
}

/** Counts across a shift's items, derived from them (never stored): what the list row and the brief header show. */
export function shiftCounts(shift: Pick<ShiftView, 'items'>): { needsYou: number; ready: number; active: number; total: number } {
  let needsYou = 0
  let ready = 0
  let active = 0
  for (const item of shift.items) {
    if (itemNeedsYou(item)) needsYou++
    if (item.phase === 'ready') ready++
    if (ACTIVE_PHASES.has(item.phase)) active++
  }
  return { needsYou, ready, active, total: shift.items.length }
}

/**
 * The return brief's order: decisions waiting on the engineer first, then ready deliverables, then partial, failed or
 * stopped work, then the rest (still working or queued), each keeping its position.
 */
export function briefOrder(items: readonly ShiftItemView[]): ShiftItemView[] {
  const rank = (item: ShiftItemView): number => {
    if (waitingDecisions(item) > 0) return 0
    if (item.phase === 'ready') return 1
    if (SETTLED_PHASES.has(item.phase)) return 2
    return 3
  }
  return items.map((item, i) => ({ item, i })).sort((a, b) => rank(a.item) - rank(b.item) || a.i - b.i).map((x) => x.item)
}

/** The longest brief field Orbit takes; a handoff is short. */
export const BRIEF_TEXT_CHARS = 8000
/** The longest note, question or answer a worker or the engineer records. */
export const SHIFT_NOTE_CHARS = 2000
/** The longest pinned path Orbit takes. */
export const PINNED_PATH_CHARS = 1024

/** What the handoff sheet confirms. */
export interface ShiftDraft {
  title: string
  preset: ShiftPreset
  timezone: string
  /** Epoch ms; now or earlier starts at once. */
  startsAt: number
  stopStartingAt: number
  keepAwake: boolean
  /** The thread it is handed off from; null for none. */
  sourceRunId: string | null
  folder: string
  model: string
  effort: string | null
  brief: ShiftBrief
}

/** What the sheet shows before confirming: whether the folder can hold an isolated workspace, and what it leaves out. */
export interface ShiftReadiness {
  /** Why the folder cannot hold one, as the next step to take; null when it can (it is ready). */
  reason: string | null
  /** Files with uncommitted changes: the workspace starts from the last commit and does not carry them. */
  uncommitted: string[]
}

const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max
const isTexts = (v: unknown, max: number, count: number): v is string[] => Array.isArray(v) && v.length <= count && v.every((s) => isText(s, max))
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/**
 * A draft as it arrives from the window, checked for shape only and copied field by field (the dispatcher checks what
 * it says). Throws when anything is missing, mistyped or far too long.
 */
export function parseShiftDraft(input: unknown): ShiftDraft {
  const d = (input ?? {}) as Record<string, unknown>
  const b = (d['brief'] ?? {}) as Record<string, unknown>
  const { title, preset, timezone, startsAt, stopStartingAt, keepAwake, sourceRunId, folder, model, effort } = d
  const { outcome, context, reserved, check, pinned } = b
  if (
    !isText(title, 200) ||
    (preset !== 'night' && preset !== 'away') ||
    !isText(timezone, 100) ||
    !isTime(startsAt) ||
    !isTime(stopStartingAt) ||
    typeof keepAwake !== 'boolean' ||
    !(sourceRunId === null || isText(sourceRunId, 100)) ||
    !isText(folder, 4096) ||
    !isText(model, 200) ||
    !(effort === null || isText(effort, 50)) ||
    !isText(outcome, BRIEF_TEXT_CHARS) ||
    !isText(context, BRIEF_TEXT_CHARS) ||
    !isText(check, SHIFT_NOTE_CHARS) ||
    !isTexts(reserved, SHIFT_NOTE_CHARS, 20) ||
    !isTexts(pinned, PINNED_PATH_CHARS, 50)
  ) {
    throw new Error('Invalid shift')
  }
  return { title, preset, timezone, startsAt, stopStartingAt, keepAwake, sourceRunId, folder, model, effort, brief: { outcome, context, reserved: [...reserved], check, pinned: [...pinned] } }
}

/** A shift as its board links read it: a ShiftView, or only the columns main reads for them (store/shifts.ts shiftLinks). */
export interface ShiftLinkFacts {
  id: string
  sourceRunId: string | null
  /** In position order. */
  items: readonly (ShiftItemFacts & Pick<ShiftItemView, 'id' | 'runId'>)[]
}

/**
 * Each run's shift link, as main puts it on board rows (store/shifts.ts shiftLinks, through this same projection): a
 * worker's run its own item, the thread a shift was handed off from that shift (its item needing the engineer first,
 * else a working one, else the first), the newest shift first when a run has several. A source never raises its card:
 * the worker's card does.
 */
export function shiftLinksOf(shifts: readonly ShiftLinkFacts[]): Map<string, ShiftLink> {
  const links = new Map<string, ShiftLink>()
  for (const shift of shifts) {
    for (const item of shift.items) {
      if (item.runId && !links.has(item.runId)) {
        links.set(item.runId, { shiftId: shift.id, itemId: item.id, role: 'worker', label: itemLabel(item), needsYou: itemNeedsYou(item) })
      }
    }
    if (shift.sourceRunId && !links.has(shift.sourceRunId) && shift.items.length > 0) {
      const top = shift.items.find(itemNeedsYou) ?? shift.items.find((i) => ACTIVE_PHASES.has(i.phase)) ?? shift.items[0]!
      links.set(shift.sourceRunId, { shiftId: shift.id, itemId: top.id, role: 'source', label: itemLabel(top), needsYou: false })
    }
  }
  return links
}

/** What a check run found, in words: never success unless it passed. */
export const CHECK_WORDS: Record<ShiftCheckResult, string> = {
  passed: 'Check passed',
  failed: 'Check failed',
  unavailable: 'Check did not run',
  modified: 'Not verified: the result changed while the check ran',
  pinned_changed: 'Not verified: a pinned path changed',
}

/** Whether the item's window to resume is open: an answer then resumes its worker. */
export const shiftOpen = (shift: Pick<ShiftView, 'stopStartingAt' | 'cancelledAt'>, now: number): boolean =>
  shift.cancelledAt === null && now < Date.parse(shift.stopStartingAt)

/** Lines of a one-per-line field, trimmed, blanks left out. */
export const fieldLines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)

/**
 * Whether a pinned path, as written, stays inside the project: relative, not the home folder's shorthand (`~`, `~/x`,
 * `~user/x`), and no `..` climbing above where it starts (`a/../../x` does; a name like `..notes` is just a name). Read
 * as text, with no filesystem or node path module, so the sheet in the window refuses exactly what main refuses.
 */
function insideProject(path: string): boolean {
  if (path.startsWith('/') || path.startsWith('~')) return false
  let depth = 0
  for (const part of path.split('/')) {
    if (part === '..') depth--
    else if (part !== '' && part !== '.') depth++
    if (depth < 0) return false
  }
  return true
}

/**
 * Why a draft cannot be confirmed yet, as the sheet says it, or null when it can. Every rule that reads only the draft
 * is here, once: the sheet keeps Start shift off with it, and main refuses a confirm with the same words
 * (ShiftDispatcher's checkDraft, which adds only what needs the Mac: an absolute folder).
 */
export function shiftDraftProblem(d: ShiftDraft, now: number): string | null {
  const long = (s: string, max = BRIEF_TEXT_CHARS) => s.length > max
  if (!d.title.trim()) return 'Add a title'
  if (long(d.title, 200)) return 'The title is too long'
  if (!d.brief.outcome.trim()) return 'Add the outcome: what done looks like'
  if (long(d.brief.outcome) || long(d.brief.context)) return 'The brief is longer than Orbit takes'
  if (/[\r\n]/.test(d.brief.check) || long(d.brief.check, SHIFT_NOTE_CHARS)) return 'The check is one command line'
  if (d.brief.reserved.length > 20 || d.brief.reserved.some((r) => !r.trim() || long(r, SHIFT_NOTE_CHARS))) return 'Hold at most 20 decisions, one per line'
  if (d.brief.pinned.length > 50 || d.brief.pinned.some((p) => !p.trim())) return 'Pin at most 50 paths, one per line'
  if (d.brief.pinned.some((p) => long(p, PINNED_PATH_CHARS))) return 'A pinned path is longer than Orbit takes'
  // Read as main keeps them, trimmed: a leading space must not hide an absolute path.
  const outside = d.brief.pinned.map((p) => p.trim()).find((p) => !insideProject(p))
  if (outside) return `A pinned path must be inside the project: ${outside}`
  if (!d.folder) return 'Choose a folder'
  if (!d.model) return 'Choose a model'
  if (!Number.isFinite(d.stopStartingAt)) return 'Choose when to stop starting work'
  if (!(d.stopStartingAt > Math.max(d.startsAt, now))) return '"Stop starting work at" must be later than now'
  return null
}
