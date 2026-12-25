/**
 * Standing agents: what runs for Chad without him, across providers (the Agents tab). A scheduled task, a routine or
 * an automation, each with its runs, or a cloud run with no schedule. Each source in main (src/main/standing/) is the
 * only place that knows its store; the tab renders these records and never branches on provider.
 */

import { DAY_SHORT } from './schedule'
import type { SessionRef } from './thread'
import type { Provider } from './types'

/** Where a standing agent was read from: a provider's store, or (`dot`) the ChatGPT dot Orbit keeps connected. */
export type StandingSourceId = 'claude-desktop' | 'claude-cloud' | 'codex-app' | 'codex-cloud' | 'dot'

/**
 * Each source: what it is called where it could not be read, and whether its rows and its problem show In the cloud (a
 * source of cloud runs) rather than under Scheduled. By source, not by schedule: a one-time scheduled task has none.
 */
export const STANDING_SOURCES: Record<StandingSourceId, { name: string; cloud: boolean }> = {
  'claude-desktop': { name: 'Claude scheduled tasks', cloud: false },
  'claude-cloud': { name: 'Claude routines', cloud: false },
  'codex-app': { name: 'Codex automations', cloud: false },
  'codex-cloud': { name: 'Codex Cloud', cloud: true },
  // Always on in ChatGPT's cloud, with no schedule.
  dot: { name: 'your ChatGPT dot', cloud: true },
}

/** How one run of a standing agent ended, or that it still runs or waits on Chad. */
export type AgentRunResult = 'running' | 'needs-you' | 'ok' | 'failed' | 'skipped'

/** One run of a standing agent. */
export interface AgentRun {
  /** Its id within the agent (a session or thread id, a run id, or the time it was due): what `standing.open` takes. */
  id: string
  /** ISO time it started, fired or was due. */
  at: string
  result: AgentRunResult
  /** It can be opened (its session in the provider's app, or its page on the web). */
  opens: boolean
}

/** Where a standing agent stands now, as a row says it. `idle`: always on, with nothing under way (the dot). */
export type StandingState = 'scheduled' | 'paused' | 'running' | 'needs-you' | 'failed' | 'done' | 'idle'

/** How fresh Orbit's knowledge of a standing agent is. */
export type Freshness =
  /** Read from a local store Orbit watches: as current as the provider's own app. */
  | { kind: 'live' }
  /** Known only from what something last saw (a session's tool call, a fetch): `at` is when (ISO). */
  | { kind: 'as-of'; at: string }

export interface StandingAgent {
  /** `${source}:${id}`, stable across reads. */
  key: string
  provider: Provider
  source: StandingSourceId
  name: string
  /** The schedule as recorded (a cron expression or an RRULE); null for a cloud run, which has none. */
  schedule: string | null
  /** On or paused; null for a cloud run, which has no such switch. */
  enabled: boolean | null
  state: StandingState
  /** The latest run; null when it has not run (or no run is known). */
  lastRun: AgentRun | null
  /** ISO time of its next run; null when unknown or none. */
  nextRunAt: string | null
  /** Its recent runs, newest first, at most STANDING_RUNS_MAX; empty when the source keeps no history. */
  runs: AgentRun[]
  /** It can be opened (its page or latest run in the provider's app, or on the web, or `session` in Orbit). */
  opens: boolean
  /** Its session in Orbit, when it is one (the dot's run): Open goes there rather than to an app or the web. */
  session?: SessionRef
  freshness: Freshness
}

/** Arriving on the Agents tab fetches the cloud sources again only when their last fetch is older than this. */
export const STANDING_REFRESH_AFTER_MS = 5 * 60_000

/** The most runs a standing agent carries. */
export const STANDING_RUNS_MAX = 10

/** A source that could not be read (its store's shape changed, or it failed): the tab says so instead of going quiet. */
export interface StandingProblem {
  source: StandingSourceId
  message: string
}

/** What `standing.list` answers. Sources with nothing to show (not installed, nothing scheduled) add nothing. */
export interface StandingList {
  agents: StandingAgent[]
  problems: StandingProblem[]
}

/** Day names as a schedule says them, Sunday first (cron's 0, and its 7). */
const DAYS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays']
/** RRULE's BYDAY codes and cron's day names, each to its day number. */
const DAY_CODES: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 }
const CRON_DAY_NAMES: Record<string, number> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 }

const isWhole = (s: string): boolean => /^\d+$/.test(s)

/** A time of day as "6:30" or "18:05". */
const clock = (hour: number, minute: number): string => `${hour}:${String(minute).padStart(2, '0')}`

/** A set of days in words: Daily, Weekdays, Weekends, "Fridays", or "Mon, Wed, Fri". */
function daysInWords(days: ReadonlySet<number>): string {
  const sorted = [...days].sort((a, b) => a - b)
  const key = sorted.join(',')
  if (sorted.length === 7) return 'Daily'
  if (key === '1,2,3,4,5') return 'Weekdays'
  if (key === '0,6') return 'Weekends'
  if (sorted.length === 1) return DAYS[sorted[0]!]!
  return sorted.map((d) => DAY_SHORT[d]).join(', ')
}

/** A standard 5-field cron expression, each field as the values it fires on. */
export interface Cron {
  minutes: ReadonlySet<number>
  hours: ReadonlySet<number>
  days: ReadonlySet<number>
  months: ReadonlySet<number>
  /** Day numbers, Sunday 0 (cron's 7 reads as 0). */
  weekdays: ReadonlySet<number>
  /** Both the day of month and the day of week are restricted: a day matching either fires, as cron has it. */
  dayOrWeekday: boolean
}

/** Each field's allowed values: minute, hour, day of month, month, day of week (0 and 7 both Sunday). */
const CRON_RANGES: readonly (readonly [number, number])[] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
]
const CRON_PART = /^(\*|\w+(?:-\w+)?)(?:\/(\d+))?$/

/**
 * One cron field's values, or null when it is not `*`, a value, a range, a step of one of those, or a list of them.
 * The day of week takes day names (MON, fri) beside numbers, and its 7 is Sunday.
 */
function cronField(field: string, index: number): Set<number> | null {
  const [min, max] = CRON_RANGES[index]!
  const weekday = index === 4
  const value = (s: string): number => (isWhole(s) ? Number(s) : weekday ? (CRON_DAY_NAMES[s.toUpperCase()] ?? NaN) : NaN)
  const values = new Set<number>()
  for (const part of field.split(',')) {
    const m = CRON_PART.exec(part)
    if (!m) return null
    let [lo, hi] = [min, max]
    if (m[1] !== '*') {
      // `a-b`, or `a` alone: a single value, or with a step, every step from `a` to the field's end.
      const [a, b] = m[1]!.split('-').map(value) as [number, number | undefined]
      ;[lo, hi] = [a, b ?? (m[2] ? max : a)]
    }
    const step = m[2] ? Number(m[2]) : 1
    // NaN (a name the field does not take) fails every comparison.
    if (!(lo >= min && hi <= max && lo <= hi && step >= 1)) return null
    for (let v = lo; v <= hi; v += step) values.add(weekday ? v % 7 : v)
  }
  return values
}

/**
 * A standard 5-field cron expression read: numbers, ranges, steps and lists in every field, and day names in the day of
 * week. Null for anything else (a macro such as @daily, six fields, `?`, a value out of range).
 */
export function parseCron(expr: string): Cron | null {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) return null
  const sets = fields.map(cronField)
  if (sets.some((s) => s === null)) return null
  const [minutes, hours, days, months, weekdays] = sets as Set<number>[]
  const dayOrWeekday = !fields[2]!.startsWith('*') && !fields[4]!.startsWith('*')
  return { minutes: minutes!, hours: hours!, days: days!, months: months!, weekdays: weekdays!, dayOrWeekday }
}

export function matchesCronDay(cron: Cron, date: number, weekday: number): boolean {
  const byDate = cron.days.has(date)
  const byWeekday = cron.weekdays.has(weekday)
  return cron.dayOrWeekday ? byDate || byWeekday : byDate && byWeekday
}

function cronDay(cron: Cron, d: Date): boolean {
  return cron.months.has(d.getMonth() + 1) && matchesCronDay(cron, d.getDate(), d.getDay())
}

/** One occurrence per wall minute. Skip missing spring minutes and take the first occurrence in a fall fold. */
function occurrence(day: Date, hour: number, minute: number): Date | null {
  const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute)
  return at.getHours() === hour && at.getMinutes() === minute ? at : null
}

/** First local match strictly after the supplied instant. Eight years covers leap days across a skipped century. */
export function nextCronFire(expression: string, after: Date): Date | null {
  const cron = parseCron(expression)
  if (!cron) return null
  const hours = [...cron.hours].sort((a, b) => a - b)
  const minutes = [...cron.minutes].sort((a, b) => a - b)
  for (let i = 0; i <= 8 * 366; i++) {
    const day = new Date(after.getFullYear(), after.getMonth(), after.getDate() + i)
    if (!cronDay(cron, day)) continue
    for (const h of hours) {
      if (!i && h < after.getHours()) continue
      for (const m of minutes) {
        if (!i && h === after.getHours() && m <= after.getMinutes()) continue
        const at = occurrence(day, h, m)
        if (at && at > after) return at
      }
    }
  }
  return null
}

/** Only today's newest due slot can catch up. Do not walk missed minutes or previous dates on a timer. */
export function latestCronToday(expression: string, now: Date): Date | null {
  const cron = parseCron(expression)
  if (!cron || !cronDay(cron, now)) return null
  for (let h = now.getHours(); h >= 0; h--) {
    if (!cron.hours.has(h)) continue
    for (let m = h === now.getHours() ? now.getMinutes() : 59; m >= 0; m--) {
      if (!cron.minutes.has(m)) continue
      const at = occurrence(now, h, m)
      if (at && at <= now) return at
    }
  }
  return null
}

/** A 5-field cron in words, or null when it is not one of the shapes said in words. */
function cronInWords(expr: string): string | null {
  const cron = parseCron(expr)
  if (!cron) return null
  const [minute, hour, dom, month, dow] = expr.trim().split(/\s+/) as [string, string, string, string, string]
  if (dom !== '*' || month !== '*') return null
  const every = (field: string) => /^\*\/(\d+)$/.exec(field)?.[1]
  if (hour === '*' && dow === '*') {
    const n = every(minute)
    if (n && 60 % Number(n) === 0) return Number(n) === 1 ? 'Every minute' : `Every ${Number(n)} minutes`
    if (minute === '*') return 'Every minute'
    if (minute === '0') return 'Hourly'
    return null
  }
  if (minute === '0' && dow === '*' && every(hour)) {
    const n = Number(every(hour))
    if (24 % n) return null
    return n === 1 ? 'Hourly' : `Every ${n} hours`
  }
  if (!isWhole(minute) || !isWhole(hour)) return null
  return `${daysInWords(cron.weekdays)} ${clock(Number(hour), Number(minute))}`
}

/** A simple RRULE (one FREQ, one time at most) in words, or null when it is not one of the shapes said in words. */
function rruleInWords(expr: string): string | null {
  const line = expr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /^(RRULE:)?FREQ=/i.test(l))
  if (!line) return null
  const parts = new Map<string, string>()
  for (const pair of line.replace(/^RRULE:/i, '').split(';')) {
    const [k, v] = pair.split('=')
    if (!k || v === undefined) return null
    parts.set(k.toUpperCase(), v.toUpperCase())
  }
  const freq = parts.get('FREQ')
  const interval = Number(parts.get('INTERVAL') ?? '1')
  if (!Number.isInteger(interval) || interval < 1) return null
  const known = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'BYHOUR', 'BYMINUTE', 'BYSECOND', 'WKST'])
  if ([...parts.keys()].some((k) => !known.has(k))) return null
  // A BY* part restricts when a minutely or hourly rule fires, so "Every 15 minutes" or "Hourly" alone would say more
  // than it does: only an hourly rule on one set minute is said in words (in full); any other restriction is as written.
  const restrictions = [...parts.keys()].filter((k) => k.startsWith('BY'))
  if (freq === 'MINUTELY') return restrictions.length ? null : interval === 1 ? 'Every minute' : `Every ${interval} minutes`
  if (freq === 'HOURLY') {
    const every = interval === 1 ? 'Hourly' : `Every ${interval} hours`
    if (!restrictions.length) return every
    const minute = parts.get('BYMINUTE')
    const onMinute = restrictions.length === 1 && minute !== undefined && isWhole(minute) && Number(minute) < 60
    return onMinute ? `${every} at :${minute.padStart(2, '0')}` : null
  }
  if ((freq !== 'DAILY' && freq !== 'WEEKLY') || interval !== 1) return null
  const hour = parts.get('BYHOUR')
  const minute = parts.get('BYMINUTE') ?? '0'
  if ((hour !== undefined && !isWhole(hour)) || !isWhole(minute)) return null
  const time = hour !== undefined ? ` ${clock(Number(hour), Number(minute))}` : ''
  const byDay = parts.get('BYDAY')
  if (!byDay) return freq === 'DAILY' ? `Daily${time}` : null
  const days = new Set<number>()
  for (const code of byDay.split(',')) {
    const d = DAY_CODES[code]
    if (d === undefined) return null
    days.add(d)
  }
  return `${daysInWords(days)}${time}`
}

/**
 * A standing agent's schedule in words, as its row shows it: "Weekdays 6:30", "Daily 9:00", "Fridays 8:00", "Every 15
 * minutes". Reads a 5-field cron or a simple RRULE; anything else comes back as written.
 */
export function scheduleInWords(expr: string): string {
  return cronInWords(expr) ?? rruleInWords(expr) ?? expr
}
