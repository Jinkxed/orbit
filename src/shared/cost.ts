/**
 * What a session's work cost: the API list price of the tokens its records show it used (its own record and its
 * subagents'), priced per model from Orbit's price table (main/cost/prices.ts). It is what the same work would cost on
 * each provider's API, which is not what a subscription bills.
 */
export interface SessionCost {
  /** US dollars, over every model the table prices. */
  usd: number
  /** Models the session used that the table has no price for, sorted; their tokens are not in `usd`. */
  unpriced: string[]
  /**
   * Its records are not all read yet (a long record read over several passes, or one the pass's budget did not reach),
   * so `usd` is a sum so far, not the total.
   */
  partial: boolean
  /**
   * The hosts that bill the session's work themselves at a price the table cannot know (OpenRouter, whose router models
   * charge whichever model each request went to), sorted; their tokens are in neither `usd` nor `unpriced`. Absent when
   * none did.
   */
  billedBy?: string[]
}

/** The cost of several sessions together (a card and its side sessions), partial when any is; undefined when none has one. */
export function addCosts(costs: readonly (SessionCost | undefined)[]): SessionCost | undefined {
  const known = costs.filter((c): c is SessionCost => c !== undefined)
  if (known.length === 0) return undefined
  const billedBy = [...new Set(known.flatMap((c) => c.billedBy ?? []))].sort()
  return {
    usd: known.reduce((sum, c) => sum + c.usd, 0),
    unpriced: [...new Set(known.flatMap((c) => c.unpriced))].sort(),
    partial: known.some((c) => c.partial),
    ...(billedBy.length ? { billedBy } : {}),
  }
}

const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** Dollars as a card shows them: "$4.12", "$1,204.50", "<$0.01" for any positive amount under a cent, "$0.00" for none. */
export function formatUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) return '<$0.01'
  return USD.format(usd)
}

/**
 * What a session's work cost, as a card's host tooltip says it under "Hosted by ..." and a thread's composer on hover:
 * what the work (`own`, and its `sides` sessions') would cost at API list prices ("$4.12 at API prices", "so far" after
 * it while any of their costs is partial: not read through, or not read yet; then ", side sessions included" when a side
 * session added dollars or an unpriced model), then the models left out of that sum for want of a price. When nothing
 * was priced at all, one line names the models instead. Work a host bills itself (SessionCost.billedBy) ends the lines
 * with "Billed by OpenRouter". None when nothing was priced, no model is unpriced and no host bills, so far or not. A
 * session with no cost has no record to read (main's rowCost) and adds nothing.
 */
export function costLines(own: SessionCost | undefined, sides: readonly (SessionCost | undefined)[] = []): string[] {
  const cost = addCosts([own, ...sides])
  if (!cost) return []
  const billed = billedLine(cost)
  const billedLines = billed ? [billed] : []
  const models = cost.unpriced.join(', ')
  if (cost.usd === 0) return [...(models ? [`Cost not known for ${models}`] : []), ...billedLines]
  const sidesAdd = sides.some((s) => s && (s.usd > 0 || s.unpriced.length > 0))
  const total = `${formatUsd(cost.usd)} at API prices${cost.partial ? ' so far' : ''}${sidesAdd ? ', side sessions included' : ''}`
  return [total, ...(models ? [`Not counted, no price yet: ${models}`] : []), ...billedLines]
}

/** "Billed by OpenRouter" when a host bills some of the work itself (SessionCost.billedBy), else null. */
export const billedLine = (cost: Pick<SessionCost, 'billedBy'>): string | null => (cost.billedBy?.length ? `Billed by ${cost.billedBy.join(', ')}` : null)
