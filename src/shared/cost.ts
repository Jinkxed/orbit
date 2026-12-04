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
}

/** The cost of several sessions together (a card and its side sessions), partial when any is; undefined when none has one. */
export function addCosts(costs: readonly (SessionCost | undefined)[]): SessionCost | undefined {
  const known = costs.filter((c): c is SessionCost => c !== undefined)
  if (known.length === 0) return undefined
  return {
    usd: known.reduce((sum, c) => sum + c.usd, 0),
    unpriced: [...new Set(known.flatMap((c) => c.unpriced))].sort(),
    partial: known.some((c) => c.partial),
  }
}

const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** Dollars as a card shows them: "$4.12", "$1,204.50", "<$0.01" for any positive amount under a cent, "$0.00" for none. */
export function formatUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) return '<$0.01'
  return USD.format(usd)
}
