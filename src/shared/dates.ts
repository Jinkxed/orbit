const pad = (n: number) => String(n).padStart(2, '0')

/** Epoch seconds (as Codex's app-server gives times) as ISO text; null stays null. */
export function isoFromSeconds(s: number): string
export function isoFromSeconds(s: number | null): string | null
export function isoFromSeconds(s: number | null): string | null {
  return s === null ? null : new Date(s * 1000).toISOString()
}

/** An ISO time as epoch ms; null when absent or not a time. */
export function msFromIso(iso: string | null | undefined): number | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? null : ms
}

/** Today's date in the machine's local time as YYYY-MM-DD; a todo is due by the day on the wall, not in UTC. */
export function todayLocal(now: number = Date.now()): string {
  const d = new Date(now)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Whether a todo with this due day is due or overdue on `today`. A todo with no due day is never due. */
export function isDue(dueOn: string | null, today: string): boolean {
  return dueOn !== null && dueOn <= today
}

/** A YYYY-MM-DD day as UTC midnight, so day arithmetic never meets a daylight-saving shift. */
const dayMs = (day: string) => {
  const [y, m, d] = day.split('-').map(Number)
  return Date.UTC(y!, m! - 1, d!)
}

const DAY_MS = 86_400_000

/** The calendar day `n` days after `day` (before it when negative), as YYYY-MM-DD. */
export function addDays(day: string, n: number): string {
  return new Date(dayMs(day) + n * DAY_MS).toISOString().slice(0, 10)
}

const MONTH_DAY = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
const MONTH_DAY_YEAR = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

/**
 * A YYYY-MM-DD day as its month and day ("Dec 10"), with the year ("Jan 8, 2027") when it is not `today`'s year, or
 * always with `withYear`.
 */
export function dayLabel(day: string, today: string, withYear = false): string {
  return (withYear || day.slice(0, 4) !== today.slice(0, 4) ? MONTH_DAY_YEAR : MONTH_DAY).format(dayMs(day))
}

/**
 * A due day as a person says it, relative to `today`: Today, Tomorrow, Yesterday, the weekday within the coming week,
 * else its dayLabel.
 */
export function dueLabel(dueOn: string, today: string): string {
  const diff = Math.round((dayMs(dueOn) - dayMs(today)) / DAY_MS)
  if (diff === 0) return 'Today'
  if (diff === 1) return 'Tomorrow'
  if (diff === -1) return 'Yesterday'
  if (diff > 1 && diff < 7) return new Date(dayMs(dueOn)).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })
  return dayLabel(dueOn, today)
}
