import { HoverTooltip, Text } from '@orbit/design-system'
import { addCosts, billedLine, copilotUsageSummary, costLines, formatUsd } from '../../shared/cost'
import type { SessionCost } from '../../shared/cost'

/** A session's own cost and its side sessions', as costLines takes them. */
export interface CostChipProps {
  own: SessionCost | undefined
  sides?: readonly (SessionCost | undefined)[]
  className?: string
}

/**
 * What the open session's work has cost at API list prices, its side sessions' included, as quiet words in a reply
 * composer's picker row with the send controls. It also shows a short summary of any native Copilot usage. The tooltip
 * gives the card's cost lines (costLines), including partial totals, unpriced models and all reported Copilot fields.
 */
export function CostChip({ own, sides = [], className }: CostChipProps) {
  const cost = addCosts([own, ...sides])
  const lines = costLines(own, sides)
  if (!cost || lines.length === 0) return null
  const copilot = cost.copilot && copilotUsageSummary(cost.copilot)
  const label = cost.usd > 0
    ? [formatUsd(cost.usd), copilot].filter(Boolean).join(' · ')
    : copilot || (cost.unpriced.length === 0 && billedLine(cost)) || 'Cost n/a'
  return (
    <HoverTooltip
      inline
      className={className}
      aria-label={`Session cost: ${lines.join('. ')}`}
      content={lines.map((line) => (
        <div key={line}>{line}</div>
      ))}
    >
      <Text as="span" variant="body-sm" tone="tertiary" aria-hidden>
        {label}
      </Text>
    </HoverTooltip>
  )
}
