import { isRecord } from './guards'

/** Work days (0 = Sunday to 6 = Saturday), one daily start and end time as "HH:MM", and the IANA timezone they are in. */
export interface WorkSchedule {
  days: number[]
  start: string
  end: string
  timeZone: string
}

/** The setting key the schedule is stored under, as JSON. */
export const SCHEDULE_KEY = 'schedule'

const MINUTE_MS = 60_000
const DAY_MS = 86_400_000

/** Monday to Friday, 09:00 to 17:00, in the given timezone or else the system's. */
export function defaultSchedule(timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone): WorkSchedule {
  return { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', timeZone }
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/

/** Whether a value is a 24-hour "HH:MM" time. */
export const isTime = (v: unknown): v is string => typeof v === 'string' && TIME.test(v)

/** Minutes past midnight of an "HH:MM" time. */
export const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))

function isTimeZone(v: unknown): v is string {
  if (typeof v !== 'string' || v === '') return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: v })
    return true
  } catch {
    return false
  }
}

/** Short day names, 0 = Sunday. */
export const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

/** Days as 0 (Sunday) to 6 (Saturday). */
export function isDays(v: unknown): v is number[] {
  return Array.isArray(v) && v.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)
}

function scheduleFields(raw: string | null) {
  try {
    const value: unknown = raw === null ? null : JSON.parse(raw)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

const WEEK_LIMIT = 40 * 60

/** Treat up to one hour beyond an eight-hour workday as lunch, after four working hours. */
export function workMinutes({ start, end, days }: WorkSchedule) {
  const span = minutesOf(end) - minutesOf(start)
  const lunch = Math.min(60, Math.max(0, span - 8 * 60))
  const week = (span - lunch) * new Set(days).size
  return { lunch, week, overLimit: week > WEEK_LIMIT }
}

function explicitSchedule(raw: string | null): WorkSchedule | null {
  const v = scheduleFields(raw)
  if (!v || !isDays(v.days) || !isTime(v.start) || !isTime(v.end) || !isTimeZone(v.timeZone)) return null
  if (minutesOf(v.end) <= minutesOf(v.start)) return null
  return { days: [...new Set(v.days)], start: v.start, end: v.end, timeZone: v.timeZone }
}

/** An empty week still turns off scheduled hours for Night shift. */
export function canSaveSchedule(raw: string): boolean {
  const schedule = explicitSchedule(raw)
  return !!schedule && !workMinutes(schedule).overLimit
}

/** Only explicit hours count toward the ratio. Older long schedules are capped by scheduledHours. */
export function configuredSchedule(raw: string | null): WorkSchedule | null {
  const schedule = explicitSchedule(raw)
  return schedule?.days.length ? schedule : null
}

/**
 * The stored schedule, read field by field: a missing or unparseable value gives the default in `systemTz` (the
 * system's timezone unless given), and each invalid field (days outside 0 to 6, a time that is not "HH:MM", an unknown
 * timezone) falls back to its default while the valid ones are kept. An end that is not after the start resets both
 * times. Days come back sorted and deduped.
 */
export function parseSchedule(raw: string | null, systemTz?: string): WorkSchedule {
  const fallback = defaultSchedule(systemTz)
  const v = scheduleFields(raw)
  if (!v) return fallback
  const days = isDays(v.days) ? [...new Set(v.days)].sort((a, b) => a - b) : fallback.days
  let start = isTime(v.start) ? v.start : fallback.start
  let end = isTime(v.end) ? v.end : fallback.end
  if (minutesOf(end) <= minutesOf(start)) [start, end] = [fallback.start, fallback.end]
  return { days, start, end, timeZone: isTimeZone(v.timeZone) ? v.timeZone : fallback.timeZone }
}

const formatters = new Map<string, Intl.DateTimeFormat>()

/** One cached formatter per timezone that spells out the local date and 24-hour time. */
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hourCycle: 'h23',
    })
    formatters.set(timeZone, f)
  }
  return f
}

/** The local wall-clock reading of instant `ms` in `timeZone`, written as if it were a UTC instant. */
function wallAsUtc(ms: number, timeZone: string): number {
  const parts: Record<string, number> = {}
  for (const p of formatterFor(timeZone).formatToParts(ms)) if (p.type !== 'literal') parts[p.type] = Number(p.value)
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour! % 24, parts.minute!, parts.second!)
}

/**
 * A one-time wall clock request must name exactly one instant. Try the offsets on both
 * sides of a possible transition and round-trip each candidate (including the calendar date).
 */
export function uniqueInstant(date: unknown, time: unknown, timeZone: unknown): number {
  if (!isTimeZone(timeZone)) throw new Error('Use a valid time zone, such as America/New_York')
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !isTime(time))
    throw new Error('Use YYYY-MM-DD and 24-hour HH:MM')
  const wall = Date.parse(`${date}T${time}:00Z`)
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 10) !== date) throw new Error('Invalid calendar date')
  const matches = new Set<number>()
  for (const sample of [wall - DAY_MS, wall + DAY_MS]) {
    const instant = wall - (wallAsUtc(sample, timeZone) - sample)
    if (wallAsUtc(instant, timeZone) === wall) matches.add(instant)
  }
  if (!matches.size) throw new Error('That time does not exist in this zone. Choose another time')
  if (matches.size > 1) throw new Error('That time occurs twice. Specify the intended instant in UTC')
  return [...matches][0]!
}

export function localMinute(ms: number, timeZone: string): string {
  return new Date(wallAsUtc(ms, timeZone)).toISOString().slice(0, 16)
}

/** The local calendar day of instant `ms` in `timeZone`, as whole days since the epoch (UTC midnight of that date). */
const localDay = (ms: number, timeZone: string) => Math.floor(wallAsUtc(ms, timeZone) / DAY_MS)

/**
 * The instant at which the clock in `timeZone` reads `minutes` past midnight on local day `day`. The offset is taken
 * twice so a reading on the far side of a DST change uses the offset in force there. A reading the clock never shows
 * (it falls in a spring-forward gap, such as 02:30 when 02:00 jumps to 03:00) resolves forward to the first instant
 * after the gap, the change itself (03:00 under the new offset).
 */
function zonedInstant(day: number, minutes: number, timeZone: string, repeated?: 'earlier'): number {
  const wall = day * DAY_MS + minutes * MINUTE_MS
  const offsetAt = (ms: number) => wallAsUtc(ms, timeZone) - ms
  // For reporting, seed with the pre-transition offset so a repeated clock reading resolves
  // to its first occurrence on either side of UTC. Keep existing shift placement unchanged.
  const first = offsetAt(repeated === 'earlier' ? wall - DAY_MS : wall)
  const second = offsetAt(wall - first)
  const instant = wall - second
  if (wallAsUtc(instant, timeZone) === wall || first === second) return instant
  // In the gap: the change lies between the instants the two offsets give. The clock reads past `wall` from the change
  // on and before the gap until it, so the change is the first second whose reading is not before `wall`.
  let before = (wall - Math.max(first, second)) / 1000
  let after = (wall - Math.min(first, second)) / 1000
  while (after - before > 1) {
    const mid = Math.floor((before + after) / 2)
    if (wallAsUtc(mid * 1000, timeZone) >= wall) after = mid
    else before = mid
  }
  return after * 1000
}

/**
 * The next scheduled workday start after `from`: the start time on the soonest work day, in the schedule's timezone,
 * that is later than `from` (today's when it has not come yet). Null when the schedule has no work days, so the caller
 * asks for a time instead. Placed by local wall-clock time, so it holds across DST changes.
 */
export function nextWorkdayStart(schedule: WorkSchedule, from: number): number | null {
  if (schedule.days.length === 0) return null
  const today = localDay(from, schedule.timeZone)
  for (let offset = 0; offset <= 7; offset++) {
    const day = today + offset
    if (!schedule.days.includes(new Date(day * DAY_MS).getUTCDay())) continue
    const start = zonedInstant(day, minutesOf(schedule.start), schedule.timeZone)
    if (start > from) return start
  }
  return null
}

/**
 * The latest scheduled start at or before `at`: the start time on the latest work day whose start has come, in the
 * schedule's timezone (today's once it has). Null when the schedule has no work days. Placed by local wall-clock time
 * like nextWorkdayStart, so it holds across DST changes. Night shift reads its slot with it (the start that is due).
 */
export function previousWorkdayStart(schedule: WorkSchedule, at: number): number | null {
  if (schedule.days.length === 0) return null
  const today = localDay(at, schedule.timeZone)
  for (let offset = 0; offset <= 7; offset++) {
    const day = today - offset
    if (!schedule.days.includes(new Date(day * DAY_MS).getUTCDay())) continue
    const start = zonedInstant(day, minutesOf(schedule.start), schedule.timeZone)
    if (start <= at) return start
  }
  return null
}

function localMonday(now: number, timeZone: string): number {
  const today = localDay(now, timeZone)
  return today - (new Date(today * DAY_MS).getUTCDay() + 6) % 7
}

/** Monday midnights in the work timezone can be 167 or 169 hours apart across a clock change. */
export function weekBounds(now: number, timeZone: string) {
  const monday = localMonday(now, timeZone)
  return { start: zonedInstant(monday, 0, timeZone, 'earlier'), previousStart: zonedInstant(monday - 7, 0, timeZone, 'earlier') }
}

/** Scheduled time elapsed so far this week and across the full prior week, using the same schedule. */
export function scheduledHours(schedule: WorkSchedule, now: number) {
  const { days, start, end, timeZone } = schedule
  const monday = localMonday(now, timeZone)
  const { lunch } = workMinutes(schedule)
  const elapsed = (day: number) => {
    const from = zonedInstant(day, minutesOf(start), timeZone, 'earlier')
    const to = zonedInstant(day, minutesOf(end), timeZone, 'earlier')
    const elapsedMs = Math.max(0, Math.min(now, to) - from)
    const lunchMs = Math.min(lunch * MINUTE_MS, Math.max(0, elapsedMs - 4 * 60 * MINUTE_MS))
    return elapsedMs - lunchMs
  }
  let humanMs = 0
  let previousHumanMs = 0
  for (const weekday of days) {
    const day = monday + (weekday + 6) % 7
    humanMs += elapsed(day)
    previousHumanMs += elapsed(day - 7)
  }
  // Also bound legacy schedules and weeks with a repeated hour.
  const limit = WEEK_LIMIT * MINUTE_MS
  return { humanMs: Math.min(humanMs, limit), previousHumanMs: Math.min(previousHumanMs, limit) }
}

/** Execution from Monday to asOf and for the entire preceding week in the work time zone. */
export interface WeekHours {
  asOf: number
  timeZone: string
  agentMs: number
  previousAgentMs: number
  partial?: boolean
  previousPartial?: boolean
}

/** A duration to the nearest minute. */
export function formatHours(ms: number): string {
  const minutes = Math.round(Math.max(0, ms) / MINUTE_MS)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h` + (minutes % 60 ? ` ${minutes % 60}m` : '')
}
