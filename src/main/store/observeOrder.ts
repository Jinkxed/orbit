/**
 * Records to read first: those whose listed activity differs from the signature last read (moved, or never read), then
 * the rest, each most recently active first. listedSignature's text, in SQL.
 */
export const OBSERVE_ORDER = "coalesce(record_sig = 'listed:' || last_activity_at, 0), max(coalesce(record_activity_at, 0), last_activity_at) DESC, id"
