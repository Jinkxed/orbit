import type { RateLimitSnapshot } from './protocol/v2/RateLimitSnapshot'

/**
 * The last rate-limit snapshot with a sparse `account/rateLimits/updated` snapshot merged in, as the protocol asks: a
 * null in the update is a value it did not send, so it clears nothing. An update for another limit than the one held
 * (both name theirs, and the names differ) leaves it as it is. With nothing held yet, the update alone is the snapshot.
 */
export function mergeRateLimits(last: RateLimitSnapshot | null, update: RateLimitSnapshot): RateLimitSnapshot {
  if (!last) return update
  if (update.limitId !== null && last.limitId !== null && update.limitId !== last.limitId) return last
  const out: Record<string, unknown> = { ...last }
  for (const [key, value] of Object.entries(update)) if (value !== null) out[key] = value
  return out as RateLimitSnapshot
}
