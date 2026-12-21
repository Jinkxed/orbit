import { addCosts, formatUsd, type SessionCost } from '../../shared/cost'

/** Only aggregate dollars and coverage leave Orbit. Provider, model, conversation and local identifiers stay local. */
export function ticketEstimate(own: SessionCost, sides: readonly SessionCost[]): string {
  const cost = addCosts([own, ...sides])!
  const partial = cost.partial || cost.unpriced.length > 0 || !!cost.billedBy?.length || !Number.isFinite(cost.usd) || cost.usd < 0
  const quantity = partial && !(Number.isFinite(cost.usd) && cost.usd > 0) ? 'Unavailable' : formatUsd(cost.usd)
  const coverage = sides.length ? `Session and ${sides.length} included side session${sides.length === 1 ? '' : 's'}` : 'Session only'
  return `**Orbit estimate at API list prices**\n\n${quantity} · ${coverage}\n\nUsage recorded at completion. ` +
    (partial ? 'Partial coverage. Some usage could not be included or priced. ' : '') + 'This estimate is separate from your bill.'
}
