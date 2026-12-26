/** Usage reported by Copilot for a session. An absent field was not reported. */
export interface CopilotUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  credits?: number
  premiumRequests?: number
}

/**
 * A session's API list price from Orbit's model price table (main/cost/prices.ts), and any native usage Copilot reports.
 * The API list price describes equivalent work on each provider's API.
 */
export interface SessionCost {
  /** US dollars, over every model the table prices. */
  usd: number
  /** Models the session used that the table has no price for, sorted; their tokens are not in `usd`. */
  unpriced: string[]
  /**
   * Its records are not all read yet (a long record read over several passes, or one the pass's budget did not reach),
   * so the reported totals cover only the records read so far.
   */
  partial: boolean
  /**
   * The hosts that bill the session's work themselves at a price the table cannot know (OpenRouter, whose router models
   * charge whichever model each request went to), sorted; their tokens are in neither `usd` nor `unpriced`. Absent when
   * none did.
   */
  billedBy?: string[]
  copilot?: CopilotUsage
}

const COPILOT_TOKEN_FIELDS = [
  ['inputTokens', 'input', 'in'],
  ['outputTokens', 'output', 'out'],
  ['cacheReadTokens', 'cache read', 'cache read'],
  ['cacheWriteTokens', 'cache write', 'cache write'],
] as const
const COPILOT_BILLING_FIELDS = [
  ['credits', 'credit'],
  ['premiumRequests', 'premium request'],
] as const
const COPILOT_FIELDS = [...COPILOT_TOKEN_FIELDS, ...COPILOT_BILLING_FIELDS].map(([field]) => field)

function isUsageCount(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0
}

function addCopilotUsage(costs: readonly SessionCost[]): CopilotUsage | undefined {
  let total: CopilotUsage | undefined
  for (const { copilot } of costs) {
    if (!copilot) continue
    for (const field of COPILOT_FIELDS) {
      const value = copilot[field]
      if (!isUsageCount(value)) continue
      total ??= {}
      total[field] = (total[field] ?? 0) + value
    }
  }
  return total
}

/** The cost of several sessions together (a card and its side sessions), partial when any is; undefined when none has one. */
export function addCosts(costs: readonly (SessionCost | undefined)[]): SessionCost | undefined {
  const known = costs.filter((c): c is SessionCost => c !== undefined)
  if (known.length === 0) return undefined
  const billedBy = [...new Set(known.flatMap((c) => c.billedBy ?? []))].sort()
  const copilot = addCopilotUsage(known)
  return {
    usd: known.reduce((sum, c) => sum + c.usd, 0),
    unpriced: [...new Set(known.flatMap((c) => c.unpriced))].sort(),
    partial: known.some((c) => c.partial),
    ...(billedBy.length ? { billedBy } : {}),
    ...(copilot ? { copilot } : {}),
  }
}

const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** Dollars as a card shows them: "$4.12", "$1,204.50", "<$0.01" for any positive amount under a cent, "$0.00" for none. */
export function formatUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) return '<$0.01'
  return USD.format(usd)
}

const USAGE_COUNT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 })

function formatUsageCount(value: number): string {
  return value > 0 && value < 0.000_001 ? '<0.000001' : USAGE_COUNT.format(value)
}

function copilotTokenParts(usage: CopilotUsage, compact = false): string[] {
  return COPILOT_TOKEN_FIELDS.flatMap(([field, label, short]) => {
    const value = usage[field]
    return isUsageCount(value) ? [`${formatUsageCount(value)} ${compact ? short : label}`] : []
  })
}

function copilotBillingParts(usage: CopilotUsage): string[] {
  return COPILOT_BILLING_FIELDS.flatMap(([field, unit]) => {
    const value = usage[field]
    if (!isUsageCount(value)) return []
    const count = formatUsageCount(value)
    return [`${count} ${unit}${count === '1' ? '' : 's'}`]
  })
}

/** The composer chip shows a reported billing unit or up to two token counts. The tooltip shows every reported field. */
export function copilotUsageSummary(usage: CopilotUsage): string {
  return copilotBillingParts(usage)[0] ?? copilotTokenParts(usage, true).slice(0, 2).join(' · ')
}

function copilotScope(partial: boolean, sides: readonly (SessionCost | undefined)[], fields: readonly (keyof CopilotUsage)[]): string {
  const sidesReport = sides.some((side) => fields.some((field) => isUsageCount(side?.copilot?.[field])))
  return `${partial ? ' so far' : ''}${sidesReport ? ', side sessions included' : ''}`
}

/**
 * What a session's work cost, as a card's host tooltip says it under "Hosted by ..." and a thread's composer on hover:
 * what the work (`own`, and its `sides` sessions') would cost at API list prices ("$4.12 at API prices", "so far" after
 * it while any of their costs is partial: not read through, or not read yet; then ", side sessions included" when a side
 * session added dollars or an unpriced model), then the models left out of that sum for want of a price. When nothing
 * was priced at all, one line names the models instead. Work a host bills itself (SessionCost.billedBy) gets a line
 * such as "Billed by OpenRouter". Copilot's reported token counts and billing units have their own lines. A session with
 * no cost has no record to read (main's rowCost) and adds nothing.
 */
export function costLines(own: SessionCost | undefined, sides: readonly (SessionCost | undefined)[] = []): string[] {
  const cost = addCosts([own, ...sides])
  if (!cost) return []
  const billed = billedLine(cost)
  const providerLines = billed ? [billed] : []
  if (cost.copilot) {
    const tokens = copilotTokenParts(cost.copilot)
    const billing = copilotBillingParts(cost.copilot)
    if (tokens.length) {
      const scope = copilotScope(cost.partial, sides, COPILOT_TOKEN_FIELDS.map(([field]) => field))
      providerLines.push(`Copilot tokens${scope}: ${tokens.join(', ')}`)
    }
    if (billing.length) {
      const scope = copilotScope(cost.partial, sides, COPILOT_BILLING_FIELDS.map(([field]) => field))
      providerLines.push(`Copilot usage${scope}: ${billing.join(', ')}`)
    }
  }
  const models = cost.unpriced.join(', ')
  if (cost.usd === 0) return [...(models ? [`Cost not known for ${models}`] : []), ...providerLines]
  const sidesAdd = sides.some((s) => s && (s.usd > 0 || s.unpriced.length > 0))
  const total = `${formatUsd(cost.usd)} at API prices${cost.partial ? ' so far' : ''}${sidesAdd ? ', side sessions included' : ''}`
  return [total, ...(models ? [`Not counted, no price yet: ${models}`] : []), ...providerLines]
}

/** "Billed by OpenRouter" when a host bills some of the work itself (SessionCost.billedBy), else null. */
export const billedLine = (cost: Pick<SessionCost, 'billedBy'>): string | null => (cost.billedBy?.length ? `Billed by ${cost.billedBy.join(', ')}` : null)
