import { HoverTooltip, Text } from '@orbit/design-system'
import { memo } from 'react'
import { formatMoment, formatRatio, hoursSummary } from './format'
import { useWeekHours } from './useWeekHours'

/**
 * The composer's live ratio, with this week's hours and last week's final ratio on hover. Memoized: it sits in the
 * composer's row, which renders on every key, and it changes only with the hours (its context), never with the text.
 */
export const RatioChip = memo(function RatioChip({ className }: { className?: string }) {
  const hours = useWeekHours()
  if (hours === undefined) return null
  if (hours === null) {
    return (
      <Text as="span" variant="body-sm" tone="tertiary" className={className} style={{ visibility: 'hidden' }} aria-hidden>
        n/a
      </Text>
    )
  }
  const ratio = formatRatio(hours.ratio)
  return (
    <HoverTooltip
      inline
      className={className}
      aria-label={hours.ratio === null ? 'Agents and your hours this week: no ratio yet' : `Agents worked ${ratio} your hours this week`}
      content={
        <>
          <div>{`This week ${ratio} · Last week ${formatRatio(hours.previousRatio)}`}</div>
          <div>
            {hoursSummary(hours)} since <span style={{ whiteSpace: 'nowrap' }}>{formatMoment(hours.weekStart, Date.now())}</span>
          </div>
          {hours.ratio === null && <div>None of your scheduled work time has passed yet this week.</div>}
        </>
      }
    >
      <Text as="span" variant="body-sm" tone="tertiary" aria-hidden>
        {ratio}
      </Text>
    </HoverTooltip>
  )
})
