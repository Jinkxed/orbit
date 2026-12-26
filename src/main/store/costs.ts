import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import type { CopilotUsage, SessionCost } from '../../shared/cost'
import type { CliProvider, Provider, Run } from '../../shared/types'
import { sessionCost } from '../cost/prices'
import { hasTokens, type Tokens, type UsageBucket } from '../cost/types'
import { groupBy, onRollback, stmt } from './sqlite'
import type { SessionRef } from './scans'

/** A board read publishes a snapshot. One scan usually changes only a few sessions between reads. */
const priced = new WeakMap<DatabaseSync, { costs: ReadonlyMap<string, SessionCost>; changed: Map<string, SessionRef> }>()

/** Bulk changes and rollbacks discard the snapshot. Never keep a price read inside a transaction that rolled back. */
export function usageChanged(db: DatabaseSync, session?: SessionRef): void {
  const cached = priced.get(db)
  if (cached && session) {
    cached.changed.set(sessionRefKey(session.provider, session.nativeRef), session)
    // Fall back to the grouped read if a backlog builds up while the board is closed.
    if (cached.changed.size > 32) priced.delete(db)
  } else {
    priced.delete(db)
  }
  onRollback(db, () => priced.delete(db))
}

/**
 * Drops what one record was read to use, before it is read again from its start (replaced, or seen first), so a record
 * read twice from 0 never counts twice. True when it had any.
 */
export function resetRecordUsage(db: DatabaseSync, provider: Provider, nativeRef: string, path: string): boolean {
  const { changes } = stmt(db, 'DELETE FROM record_usage WHERE provider = ? AND native_ref = ? AND path = ?').run(provider, nativeRef, path)
  if (Number(changes) === 0) return false
  usageChanged(db, { provider, nativeRef })
  return true
}

/**
 * Adds a read's buckets to what the record used so far, beside the record's usage scan (which must exist); a bucket of
 * no tokens adds nothing. True when any was added.
 */
export function addRecordUsage(db: DatabaseSync, provider: Provider, nativeRef: string, path: string, buckets: UsageBucket[]): boolean {
  let added = false
  for (const { model, variant, tokens: t } of buckets) {
    if (!hasTokens(t)) continue
    stmt(
      db,
      `INSERT INTO record_usage (provider, native_ref, path, model, variant, input, cache_write_5m, cache_write_1h, cache_read, output, web_searches)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider, native_ref, path, model, variant) DO UPDATE SET input = input + excluded.input,
         cache_write_5m = cache_write_5m + excluded.cache_write_5m, cache_write_1h = cache_write_1h + excluded.cache_write_1h,
         cache_read = cache_read + excluded.cache_read, output = output + excluded.output, web_searches = web_searches + excluded.web_searches`,
    ).run(provider, nativeRef, path, model, variant, t.input, t.cacheWrite5m, t.cacheWrite1h, t.cacheRead, t.output, t.webSearches)
    added = true
  }
  if (added) usageChanged(db, { provider, nativeRef })
  return added
}

/** Usage summed per model and variant, before its filter and grouping (SESSION_USAGE for every session, costOfSession for one). */
const SESSION_USAGE_OF = `SELECT provider, native_ref, model, variant, sum(input) AS input, sum(cache_write_5m) AS cacheWrite5m,
    sum(cache_write_1h) AS cacheWrite1h, sum(cache_read) AS cacheRead, sum(output) AS output, sum(web_searches) AS webSearches
  FROM record_usage`
const SESSION_USAGE = `${SESSION_USAGE_OF} GROUP BY provider, native_ref, model, variant`

/** A record_usage row: only the usage scan writes them, and it reads only the agent CLIs' records (CLI_PROVIDERS). */
type UsageRow = Tokens & { provider: CliProvider; native_ref: string; model: string; variant: string }

interface UsageScan { partial: number; nativeUsage: string | null }

function priceUsage(rows: UsageRow[], { partial, nativeUsage }: UsageScan): SessionCost {
  if (nativeUsage) return { usd: 0, unpriced: [], partial: partial === 1, copilot: JSON.parse(nativeUsage) as CopilotUsage }
  const buckets = rows.map(({ provider, native_ref: _ref, model, variant, ...tokens }) => ({ provider, bucket: { model, variant, tokens } }))
  return { ...sessionCost(buckets), partial: partial === 1 }
}

/** Every session a usage scan read, and whether any of its records is to be read again (scanned_at 0). */
const SESSION_SCANS_OF = `SELECT provider, native_ref, max(scanned_at = 0) AS partial,
  max(CASE WHEN provider = 'copilot' AND json_valid(reader_state)
    THEN json_extract(reader_state, '$.copilot.usage') END) AS nativeUsage FROM usage_scans`
const SESSION_SCANS = `${SESSION_SCANS_OF} GROUP BY provider, native_ref`

/**
 * Every session's cost at API list prices, keyed by sessionRefKey(provider, nativeRef): one for each session the usage
 * scan read (usd 0 when it used nothing yet), partial while any of its records is to be read again; none for a session
 * not read yet. Priced once per change to the usage or its scans (usageChanged), not per call.
 */
export function costsBySession(db: DatabaseSync): ReadonlyMap<string, SessionCost> {
  const cached = priced.get(db)
  if (cached) {
    if (!cached.changed.size) return cached.costs
    const costs = new Map(cached.costs)
    for (const [key, { provider, nativeRef }] of cached.changed) {
      const cost = readCost(db, provider, nativeRef)
      if (cost) costs.set(key, cost)
      else costs.delete(key)
    }
    cached.costs = costs
    cached.changed.clear()
    return costs
  }
  const rows = stmt(db, SESSION_USAGE).all() as unknown as UsageRow[]
  const bySession = groupBy(rows, (r) => sessionRefKey(r.provider, r.native_ref))
  const scanned = stmt(db, SESSION_SCANS).all() as unknown as (UsageScan & { provider: Provider; native_ref: string })[]
  const costs = new Map(
    scanned.map(scan => {
      const key = sessionRefKey(scan.provider, scan.native_ref)
      return [key, priceUsage(bySession.get(key) ?? [], scan)]
    }),
  )
  priced.set(db, { costs, changed: new Map() })
  return costs
}

/**
 * Session `nativeRef`'s entry as costsBySession has it, read from that map once priced, else for this session alone, so
 * a thread read between two scan commits never prices every session for one. A stale map never leaves the store.
 */
export function costOfSession(db: DatabaseSync, provider: Provider, nativeRef: string): ReadonlyMap<string, SessionCost> {
  const cached = priced.get(db)
  const key = sessionRefKey(provider, nativeRef)
  if (cached && !cached.changed.size) return cached.costs
  const cost = cached && !cached.changed.has(key) ? cached.costs.get(key) : readCost(db, provider, nativeRef)
  return cost ? new Map([[key, cost]]) : new Map()
}

function readCost(db: DatabaseSync, provider: Provider, nativeRef: string): SessionCost | undefined {
  // An aggregate over no rows still answers one row, its partial NULL: a session not read yet.
  const scanned = stmt(db, `${SESSION_SCANS_OF} WHERE provider = ? AND native_ref = ?`).get(provider, nativeRef) as UsageScan | undefined
  if (!scanned || scanned.partial === null) return undefined
  if (provider === 'copilot') return priceUsage([], scanned)
  const rows = stmt(db, `${SESSION_USAGE_OF} WHERE provider = ? AND native_ref = ? GROUP BY model, variant`).all(provider, nativeRef) as unknown as UsageRow[]
  return priceUsage(rows, scanned)
}

/**
 * A run's cost (rowCost): on its card and in its thread. A run with no native ref yet may still be starting (its provider has not answered), so
 * it waits on it.
 */
export const runCost = (costs: ReadonlyMap<string, SessionCost>, run: Pick<Run, 'provider' | 'nativeRef' | 'status'>): SessionCost | undefined =>
  rowCost(costs, run.provider, run.nativeRef, run.status === 'starting' || run.status === 'running')

/**
 * The cost a board row shows for session `nativeRef` (costsBySession's `costs`): its cost once read; nothing so far
 * (usd 0, partial) while it waits for its first usage scan, or while a run still `starting` has no native ref yet; none
 * for a run that ended with no native ref (its start failed), as nothing will ever be read for it and no card should
 * wait on it.
 */
export function rowCost(
  costs: ReadonlyMap<string, SessionCost>,
  provider: Provider,
  nativeRef: string | null | undefined,
  starting = false,
): SessionCost | undefined {
  if (!nativeRef) return starting ? NOTHING_YET : undefined
  return costs.get(sessionRefKey(provider, nativeRef)) ?? NOTHING_YET
}

const NOTHING_YET: SessionCost = { usd: 0, unpriced: [], partial: true }
