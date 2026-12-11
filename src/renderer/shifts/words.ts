import { nightWords, runSummary, type ShiftRun, type ShiftSettings } from '../../shared/shifts'
import { formatWhen } from '../../shared/status'

/** The day a run started, in local time: "Dec 10". */
export const runDay = (run: Pick<ShiftRun, 'startedAt'>): string => new Date(run.startedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })

/** A running run's line: "Night shift · started 1:00 AM · 2 of 5 done" (an older start says its day too). */
export const runningLine = (run: ShiftRun, now: number): string => `${run.name} · started ${formatWhen(run.startedAt, now)} · ${runSummary(run)}`

/** A past run's line: "Dec 10 · Night shift · 4 of 5 done · 1 needs you", with "Stopped" when the user stopped it. */
export const pastLine = (run: ShiftRun): string => [runDay(run), run.name, runSummary(run), run.stopped && 'Stopped'].filter(Boolean).join(' · ')

/** A brief's header: "Night shift · Dec 10 · 4 of 5 done · 1 needs you". */
export const briefTitle = (run: ShiftRun): string => `${run.name} · ${runDay(run)} · ${runSummary(run)}`

/** The page header's line: "Night shift · 1:00 AM, every day", or "Night shift is off" with no day on. */
export const nightLine = (s: Pick<ShiftSettings, 'nightTime' | 'nightDays'>): string => (s.nightDays.length === 0 ? 'Night shift is off' : `Night shift · ${nightWords(s)}`)
