import { addDays, dueLabel, todayLocal } from '../../shared/dates'
import { formatAgo, formatTime, formatWhen } from '../../shared/status'

/** How long ago, to sit mid-sentence: "2h ago", "just now", "yesterday", "Dec 1". */
export function agoWords(iso: string, now: number): string {
  const ago = formatAgo(iso, now)
  return ago === 'Just now' || ago === 'Yesterday' ? ago.toLowerCase() : ago
}

/**
 * When a run is next due, briefly, to follow "Next": "6:30 AM" today, "tomorrow 6:30 AM", a weekday within the week
 * ("Mon 6:30 AM"), else the date ("Dec 14, 6:30 AM"). A time already past reads as its date and time too.
 */
export function nextWords(iso: string, now: number): string {
  const day = todayLocal(Date.parse(iso))
  const today = todayLocal(now)
  if (day <= today || day >= addDays(today, 7)) return formatWhen(iso, now)
  const label = dueLabel(day, today)
  return `${label === 'Tomorrow' ? 'tomorrow' : label} ${formatTime(new Date(iso))}`
}
