import { HoverTooltip, Text } from '@orbit/design-system'
import { useAgents } from '../state/useAgents'
import { formatMoment, formatRatio, hoursSummary } from './format'
import { useWeekHours } from './useWeekHours'

/**
 * This week's agent hours per hour of Chad's scheduled time, as quiet words at the end of a composer's picker row:
 * "2.5x", or "n/a" before any scheduled time has passed. Hovering it gives both totals and when the week began, and
 * says Gemini's sessions outside Orbit are not counted while Gemini shows (the hours read only Claude's and Codex's
 * transcripts). Holds its place, unseen, until the first read answers, so nothing in the row moves when it arrives;
 * nothing outside a WeekHoursProvider. The composer places it (`className`).
 */
export function RatioChip({ className }: { className?: string }) {
  const hours = useWeekHours()
  const { detected } = useAgents()
  if (hours === undefined) return null
  if (hours === null) {
    return (
      <Text as="span" variant="body-sm" tone="tertiary" className={className} style={{ visibility: 'hidden' }} aria-hidden>
        n/a
      </Text>
    )
  }
  const ratio = formatRatio(hours)
  const geminiShown = detected !== null && detected.gemini !== 'missing'
  return (
    <HoverTooltip
      inline
      className={className}
      aria-label={hours.ratio === null ? 'Agents and your hours this week: no ratio yet' : `Agents worked ${ratio} your hours this week`}
      content={
        <>
          <div>{`${hoursSummary(hours)} this week, since ${formatMoment(hours.weekStart, Date.now())}`}</div>
          {hours.ratio === null && <div>None of your scheduled work time has passed yet this week.</div>}
          {geminiShown && <div>Gemini sessions outside Orbit are not counted.</div>}
        </>
      }
    >
      <Text as="span" variant="body-sm" tone="tertiary" aria-hidden>
        {ratio}
      </Text>
    </HoverTooltip>
  )
}
