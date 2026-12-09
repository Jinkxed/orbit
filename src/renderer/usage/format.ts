import type { TextTone } from '@orbit/design-system'
import { formatHours, type WeekHours } from '../../shared/schedule'
import { formatAgo, formatTime } from '../../shared/status'
import type { UsageSeverity, UsageWindow } from '../../shared/usage'

const DAY_MS = 86_400_000

/** The tone a used percent takes at each severity: as the text around it, then warning from 75%, critical from 90%. */
export const SEVERITY_TONE: Record<UsageSeverity, TextTone> = {
  normal: 'secondary',
  warning: 'system-warning',
  critical: 'system-destructive',
}

/**
 * A moment within the week either side of `now` by its weekday and time ("Tue 4:00 PM"); one further off by its date
 * and time ("Dec 31, 4:00 PM"). For usage resets and the start of the hours week.
 */
export function formatMoment(at: number, now: number): string {
  const d = new Date(at)
  const day =
    Math.abs(at - now) < 6 * DAY_MS
      ? d.toLocaleDateString('en-US', { weekday: 'short' })
      : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })},`
  return `${day} ${formatTime(d)}`
}

/**
 * A usage window's words: its label ("Weekly"), how much is used ("64% used"), and when it resets ("resets Tue 4:00
 * PM"), null when no reset is known or the one given does not parse.
 */
export function windowParts(w: UsageWindow, now: number): { label: string; used: string; reset: string | null } {
  const reset = w.resetsAt ? Date.parse(w.resetsAt) : NaN
  return {
    label: w.label,
    used: `${Math.round(w.percentUsed)}% used`,
    reset: Number.isNaN(reset) ? null : `resets ${formatMoment(reset, now)}`,
  }
}

/** A usage window as one line: "Weekly · 64% used · resets Tue 4:00 PM", without the reset when none is known. */
export function windowLine(w: UsageWindow, now: number): string {
  const { label, used, reset } = windowParts(w, now)
  return [label, used, ...(reset ? [reset] : [])].join(' · ')
}

/** Why the last usage check failed, said under the windows an earlier check read. */
export const failedLine = (error: string): string => `Last check failed: ${error}`

/** When usage was last read: "Checked 2m ago", "Checked just now". */
export function checkedLine(checkedAt: string, now: number): string {
  const ago = formatAgo(checkedAt, now)
  return `Checked ${ago === 'Just now' || ago === 'Yesterday' ? ago.toLowerCase() : ago}`
}

/** The week's agents-to-you ratio to one decimal ("2.5x"), or "n/a" before any scheduled time has passed. */
export const formatRatio = (ratio: number | null): string => (ratio === null ? 'n/a' : `${ratio.toFixed(1)}x`)

/** The week's agent and human hours: "Agents 61h · You 24h". */
export const hoursSummary = (h: WeekHours): string => `Agents ${formatHours(h.agentMs)} · You ${formatHours(h.humanMs)}`
