/**
 * Shifts: work queued during the day and run later as ordinary sessions, each in its own git worktree, then read back
 * in one morning brief (docs/superpowers/specs/2026-12-10-shifts-simplify-design.md). Items sit in groups (the built-in
 * Night shift, or custom ones) or in no group (Queued); starting a group turns it into a run. The types every surface
 * reads (the Shifts page, the brief, Home cards, Agents, the thread), the settings, and the words they share.
 */
import type { DelegationStrategy } from './delegation'
import { isRecord } from './guards'
import { findModel, modelLabel, storedChoice } from './models'
import { DAY_SHORT, isDays, isTime, nextWorkdayStart, type WorkSchedule } from './schedule'
import { formatTime } from './status'
import { plural } from './text'
import { isAutomationProvider, type AgentChoice, type AutomationProvider, type Provider } from './types'

/** The built-in Night shift (one, always there, the only one run on a schedule) or a group the user made. */
export type ShiftGroupKind = 'night' | 'custom'

/** Night shift's id: the one built-in group, never removed or renamed. */
export const NIGHT_GROUP_ID = 'night'

export interface ShiftGroup {
  id: string
  name: string
  kind: ShiftGroupKind
}

/** A piece of work waiting to run: in a group, or Queued (in none). */
export interface ShiftItem {
  id: string
  /** What to do, as the user wrote it. */
  task: string
  /** Where it runs: absolute. A worktree of its repository is made for it when it is in one. */
  folder: string
  /** Its model and effort; null for the shift model from Settings > Shifts. */
  model: string | null
  effort: string | null
  /** The check Orbit runs when its turn ends, one shell command line; empty for none. */
  check: string
  /** Its group; null while Queued. */
  groupId: string | null
}

/**
 * Where an item of a run is:
 * - waiting: not started yet (a slot, or its turn in the run's order)
 * - working: its session has a turn (or is being started)
 * - needs_you: its session waits on the user (an approval or a question); the run goes on without it
 * - checking: Orbit runs its check on the session's work
 * - done: its turn ended and the check passed, or it has none
 * - check_failed: the check failed again after one repair turn
 * - failed: it could not start, or its session's turn failed
 * - stopped: the user stopped the run
 * - not_started: the run reached its cutoff before it started
 */
export type ShiftItemPhase = 'waiting' | 'working' | 'needs_you' | 'checking' | 'done' | 'check_failed' | 'failed' | 'stopped' | 'not_started'

/** Phases that hold a slot and keep the Mac awake when asked. */
export const ACTIVE_PHASES: ReadonlySet<ShiftItemPhase> = new Set(['working', 'checking'])
/** Phases nothing more happens in without the user: the run is finished once every item is in one. */
export const SETTLED_PHASES: ReadonlySet<ShiftItemPhase> = new Set(['needs_you', 'done', 'check_failed', 'failed', 'stopped', 'not_started'])

/** What a run of the check found: it exited 0, it did not, or it could not run. */
export type ShiftCheckResult = 'passed' | 'failed' | 'unavailable'

export interface ShiftCheck {
  command: string
  result: ShiftCheckResult
  /** Why it could not run, or the tail of a failure, when there is more to say. */
  detail: string | null
}

/** What an item's session changed in its worktree against where it started (committed or not). */
export interface ShiftChanges {
  files: number
  added: number
  removed: number
}

/** An item as a run holds it: its check is the newest check run (its command is in it), not the command alone. */
export interface ShiftRunItem extends Omit<ShiftItem, 'groupId' | 'check'> {
  phase: ShiftItemPhase
  /** Why it is in that phase, when there is more to say (an error, what was missing). */
  phaseDetail: string | null
  /** Its session's run, once started: what Open session opens. */
  runId: string | null
  /** The newest check run; null when none ran. */
  check: ShiftCheck | null
  changes: ShiftChanges | null
  /** The session's last message, its first SHIFT_SUMMARY_LINES lines, once a turn ended; null before. */
  summary: string | null
}

/** A started group: its items, run as sessions, and how they ended. */
export interface ShiftRun {
  id: string
  /** The group's name when it started. */
  name: string
  startedAt: string
  stopped: boolean
  items: ShiftRunItem[]
}

/** Everything the Shifts page shows, in one read. */
export interface ShiftsState {
  /** Night shift first, then custom groups in the order made, each with its items in order. */
  groups: (ShiftGroup & { items: ShiftItem[] })[]
  /** Items in no group, in order. */
  queued: ShiftItem[]
  /** Runs still going, newest first. */
  active: ShiftRun[]
  /** Finished runs, newest first (the most recent ones). */
  past: ShiftRun[]
}

/** What adding an item takes. `groupId` null adds it to Queued; 'night' to Night shift. */
export interface NewShiftItem {
  /** Explicit composer choice. Otherwise use the default at launch. */
  delegation?: DelegationStrategy
  task: string
  folder: string
  model: string | null
  effort: string | null
  check: string
  /** The thread it is added from; null for none. */
  sourceRunId: string | null
  groupId: string | null
}

/** What editing an item can change. */
export type ShiftItemPatch = Partial<Pick<ShiftItem, 'task' | 'folder' | 'model' | 'effort' | 'check'>>

/** The compact shift fact a Home card, an Agents row or a thread shows for one session. */
export interface ShiftLink {
  /** When a finished shift stops linking this card, in epoch milliseconds. */
  expiresAt?: number
  shiftRunId: string
  /** 'worker' on the item's own session, 'source' on the thread it was added from. */
  role: 'worker' | 'source'
  /** "Night shift: Working", say. */
  label: string
}

/** The longest task Orbit takes. */
export const SHIFT_TASK_CHARS = 8000
/** Why a longer one is refused (a prompt box's Add to a shift sends whatever it holds). */
export const SHIFT_TASK_TOO_LONG = `A shift item takes at most ${SHIFT_TASK_CHARS.toLocaleString('en-US')} characters`
/** The longest check command line Orbit takes. */
export const SHIFT_CHECK_CHARS = 2000
/** The longest group name Orbit takes. */
export const SHIFT_GROUP_NAME_CHARS = 80
/** Shift items that work at once, across every run going; the rest wait their turn. */
export const SHIFT_SLOTS = 3
/** An item's summary: the first lines of its session's last message, at most this many lines and characters. */
export const SHIFT_SUMMARY_LINES = 6
export const SHIFT_SUMMARY_CHARS = 1_200

/** An item's state in a few words ("Working", "Check failed"). */
export const PHASE_WORDS: Record<ShiftItemPhase, string> = {
  waiting: 'Waiting',
  working: 'Working',
  needs_you: 'Needs you',
  checking: 'Checking',
  done: 'Done',
  check_failed: 'Check failed',
  failed: 'Failed',
  stopped: 'Stopped',
  not_started: 'Not started',
}

/** What a check run found, in words: never success unless it passed. */
export const CHECK_WORDS: Record<ShiftCheckResult, string> = {
  passed: 'Check passed',
  failed: 'Check failed',
  unavailable: 'Check did not run',
}

/** Counts across a run's items, derived (never stored): what its line and its brief's header show. */
export function runCounts(run: Pick<ShiftRun, 'items'>): { done: number; needsYou: number; total: number } {
  let done = 0
  let needsYou = 0
  for (const item of run.items) {
    if (item.phase === 'done') done++
    else if (item.phase === 'needs_you' || item.phase === 'check_failed' || item.phase === 'failed') needsYou++
  }
  return { done, needsYou, total: run.items.length }
}

/** A run's result in one line: "4 of 5 done · 1 needs you". */
export function runSummary(run: Pick<ShiftRun, 'items'>): string {
  const { done, needsYou, total } = runCounts(run)
  const head = `${done} of ${total} done`
  return needsYou > 0 ? `${head} · ${needsYou} need${needsYou === 1 ? 's' : ''} you` : head
}

/**
 * The brief's order: what needs the user (waiting on them, a failed check, a failure), then not started or stopped,
 * then done, then what is still running or waiting, each keeping its position.
 */
export function briefOrder(items: readonly ShiftRunItem[]): ShiftRunItem[] {
  const rank: Record<ShiftItemPhase, number> = { needs_you: 0, check_failed: 0, failed: 0, not_started: 1, stopped: 1, done: 2, working: 3, checking: 3, waiting: 3 }
  return items.map((item, i) => ({ item, i })).sort((a, b) => rank[a.item.phase] - rank[b.item.phase] || a.i - b.i).map((x) => x.item)
}

/** Changes in words: "3 files, +40 −12"; "No changes" for none. */
export function changesWords(c: ShiftChanges): string {
  if (c.files === 0) return 'No changes'
  return `${plural(c.files, 'file', 'files')}, +${c.added} −${c.removed}`
}

/** Settings > Shifts, stored as JSON under SHIFT_SETTINGS_KEY. */
export interface ShiftSettings {
  /** When Night shift starts, "HH:MM", in the work schedule's timezone (Settings > Shifts & schedule). */
  nightTime: string
  /** The days it starts on (0 = Sunday to 6 = Saturday); none turns Night shift off. */
  nightDays: number[]
  /** The model shifts use; null for the default model (Settings > Providers). */
  model: string | null
  effort: string | null
  /** Hold the Mac awake while a shift has work running. */
  keepAwake: boolean
}

export const SHIFT_SETTINGS_KEY = 'shifts'

/** 1:00 AM every day, the default model, the Mac kept awake. */
export const DEFAULT_SHIFT_SETTINGS: ShiftSettings = { nightTime: '01:00', nightDays: [0, 1, 2, 3, 4, 5, 6], model: null, effort: null, keepAwake: true }

/** The stored settings, read field by field: each missing or invalid field takes its default. Days come back sorted. */
export function parseShiftSettings(raw: string | null): ShiftSettings {
  let v: unknown
  try {
    v = raw === null ? null : JSON.parse(raw)
  } catch {
    v = null
  }
  const d = DEFAULT_SHIFT_SETTINGS
  if (!isRecord(v)) return { ...d, nightDays: [...d.nightDays] }
  const days = isDays(v['nightDays']) ? [...new Set(v['nightDays'])].sort() : [...d.nightDays]
  const text = (k: string, max: number): string | null => (typeof v[k] === 'string' && v[k] !== '' && (v[k] as string).length <= max ? (v[k] as string) : null)
  return {
    nightTime: isTime(v['nightTime']) ? v['nightTime'] : d.nightTime,
    nightDays: days,
    model: text('model', 200),
    effort: text('effort', 50),
    keepAwake: typeof v['keepAwake'] === 'boolean' ? v['keepAwake'] : d.keepAwake,
  }
}

/** Night shift's starts as a schedule of one-moment days, so the work schedule's day math places them. */
export const nightSchedule = (s: Pick<ShiftSettings, 'nightTime' | 'nightDays'>, timeZone: string): WorkSchedule => ({
  days: s.nightDays,
  start: s.nightTime,
  end: '23:59',
  timeZone,
})

/** When Night shift next starts after `from` (epoch ms), in `timeZone`; null when no day is on. */
export const nextNightStart = (s: Pick<ShiftSettings, 'nightTime' | 'nightDays'>, timeZone: string, from: number): number | null =>
  nextWorkdayStart(nightSchedule(s, timeZone), from)

/**
 * The stored model and effort an item starts on: its own, else the shift model from Settings > Shifts; null for the
 * default model. Main starts on it and the add box and the item editor show it.
 */
export function shiftModel(item: Pick<ShiftItem, 'model' | 'effort'>, s: Pick<ShiftSettings, 'model' | 'effort'>): { model: string; effort: string | null } | null {
  if (item.model !== null) return { model: item.model, effort: item.effort }
  return s.model !== null ? { model: s.model, effort: s.effort } : null
}

/** A shift can start only on a provider that supports automation. */
export function assertShiftProvider(provider: Provider): asserts provider is AutomationProvider {
  if (!isAutomationProvider(provider)) throw new Error('Choose a provider that supports Shifts.')
}

/**
 * What an item starts on (shiftModel), else `fallback()`, the default model. Its own model no longer offered fails it,
 * saying so; a shift model from Settings > Shifts no longer offered stands in for the default, as a retired Settings
 * default does and as Settings shows it.
 */
export function shiftStartingChoice(item: Pick<ShiftItem, 'model' | 'effort'>, s: Pick<ShiftSettings, 'model' | 'effort'>, fallback: () => AgentChoice): AgentChoice {
  const m = shiftModel(item, s)
  const c = m ? storedChoice(m.model, m.effort) : undefined
  if (!c && m) {
    const model = findModel(m.model)
    if (model) assertShiftProvider(model.provider)
    if (item.model !== null) throw new Error(`${modelLabel(m.model)} is no longer offered`)
  }
  const choice = c ?? fallback()
  assertShiftProvider(choice.provider)
  return choice
}

/** "1:00 AM, every day", "1:00 AM, Mon–Fri", "1:00 AM, Sun, Tue"; "Off" with no day on. */
export function nightWords(s: Pick<ShiftSettings, 'nightTime' | 'nightDays'>): string {
  if (s.nightDays.length === 0) return 'Off'
  const [h, m] = s.nightTime.split(':').map(Number) as [number, number]
  const time = formatTime(new Date(2000, 0, 1, h, m))
  const names = DAY_SHORT
  const days = s.nightDays
  if (days.length === 7) return `${time}, every day`
  const run = days.length > 2 && days.every((d, i) => i === 0 || d === days[i - 1]! + 1)
  return `${time}, ${run ? `${names[days[0]!]}–${names[days[days.length - 1]!]}` : days.map((d) => names[d]).join(', ')}`
}

/** Store the entire pair before notifying readers. Retrying the same setup must not re-arm Night shift. */
export function scheduleChanges(schedule: string, shifts: string, get: (key: 'schedule' | 'shifts') => string | null | undefined) {
  const pair = [['schedule', schedule], ['shifts', shifts]] as const
  return pair.filter(([key, value]) => get(key) !== value)
}
