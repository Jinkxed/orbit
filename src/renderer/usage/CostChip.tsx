import { HoverTooltip, Text } from '@orbit/design-system'
import { addCosts, billedLine, costLines, formatUsd } from '../../shared/cost'
import type { SessionCost } from '../../shared/cost'

/** A session's own cost and its side sessions', as costLines takes them. */
export interface CostChipProps {
  own: SessionCost | undefined
  sides?: readonly (SessionCost | undefined)[]
  className?: string
}

/**
 * What the open session's work has cost at API list prices, its side sessions' included, as quiet words in a reply
 * composer's picker row just before the week's ratio, in its type and tone: "$4.12", or "Cost n/a" when no model it
 * used has a price; work a host bills itself with nothing else unpriced says so instead ("Billed by OpenRouter"). Hovering
 * it gives the card's cost lines (costLines), "so far" and the unpriced models included. Nothing while there is nothing
 * to say (no cost read yet, or nothing spent).
 */
export function CostChip({ own, sides = [], className }: CostChipProps) {
  const cost = addCosts([own, ...sides])
  const lines = costLines(own, sides)
  if (!cost || lines.length === 0) return null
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
        {cost.usd > 0 ? formatUsd(cost.usd) : (cost.unpriced.length === 0 && billedLine(cost)) || 'Cost n/a'}
      </Text>
    </HoverTooltip>
  )
}
