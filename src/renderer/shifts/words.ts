import { shiftCounts, type ShiftView } from '../../shared/shifts'
import { formatWhen } from '../../shared/status'
import { plural } from '../../shared/text'
import { nextWords } from '../agents/words'

/** A shift's time in local time: one still to come as Agents says a next run ("tomorrow 8:00 AM"), one past as a card's. */
export const shiftTime = (iso: string, now: number): string => (Date.parse(iso) > now ? nextWords(iso, now) : formatWhen(iso, now))

/**
 * When a shift runs, in one line: an upcoming one when it starts and when it stops starting work, an active one when it
 * started and that cutoff, a past one when it started and when it finished (or was stopped).
 */
export function shiftTimeLine(shift: Pick<ShiftView, 'state' | 'startsAt' | 'stopStartingAt' | 'finishedAt' | 'cancelledAt'>, now: number): string {
  const cutoff = `Stop starting work at ${shiftTime(shift.stopStartingAt, now)}`
  if (shift.state === 'upcoming') return `Starts ${shiftTime(shift.startsAt, now)} · ${cutoff}`
  if (shift.state === 'active') return `Started ${shiftTime(shift.startsAt, now)} · ${cutoff}`
  const end = shift.cancelledAt ? `Stopped ${shiftTime(shift.cancelledAt, now)}` : shift.finishedAt ? `Finished ${shiftTime(shift.finishedAt, now)}` : cutoff
  return `Started ${shiftTime(shift.startsAt, now)} · ${end}`
}

/** How many items wait on Chad, in words: "1 needs you", "3 need you". */
export const needsYouWords = (count: number): string => plural(count, 'needs you', 'need you')

/**
 * A shift's counts in words (shiftCounts), the ones above zero: "3 items · 2 need you · 1 ready". The item count shows
 * only beside others: a shift of one item says nothing by it.
 */
export function countsLine(shift: Pick<ShiftView, 'items'>): string {
  const { needsYou, ready, active, total } = shiftCounts(shift)
  return [
    total > 1 && plural(total, 'item', 'items'),
    needsYou > 0 && needsYouWords(needsYou),
    ready > 0 && `${ready} ready`,
    active > 0 && `${active} working`,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** A shift list row's short line: when (its cutoff while it can still start work, else when it ended or starts). */
export function listWhen(shift: Pick<ShiftView, 'state' | 'startsAt' | 'stopStartingAt' | 'finishedAt' | 'cancelledAt'>, now: number): string {
  if (shift.state === 'upcoming') return `Starts ${shiftTime(shift.startsAt, now)}`
  if (shift.state === 'active') return `Until ${shiftTime(shift.stopStartingAt, now)}`
  return shiftTime(shift.cancelledAt ?? shift.finishedAt ?? shift.stopStartingAt, now)
}
