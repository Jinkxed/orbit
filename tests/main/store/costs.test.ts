import { mkdtempSync, rmSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { priceBucket } from '../../../src/main/cost/prices'
import { NO_TOKENS, type Tokens, type UsageBucket } from '../../../src/main/cost/types'
import { addRecordUsage, costOfSession, costsBySession, resetRecordUsage, rowCost } from '../../../src/main/store/costs'
import { openDb, transaction } from '../../../src/main/store/db'
import { upsertExternalSession } from '../../../src/main/store/external'
import { forgetScans, keepScans, pruneScans, scanCandidates, scansOf, setScan } from '../../../src/main/store/scans'
import type { Provider } from '../../../src/shared/types'

const NOW = Date.parse('2026-12-04T12:00:00.000Z')
let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-costs-'))
  db = openDb(join(root, 'orbit.db'))
})
afterEach(() => {
  db.close()
  rmSync(root, { recursive: true, force: true })
})

const REF = '00000000-0000-4000-8000-000000000001'
const OWN = '/records/own.jsonl'
const AGENT = '/records/own/subagents/agent-a1.jsonl'
/** A model the price table prices, and one it never will. */
const PRICED = 'claude-sonnet-4-5'
const UNPRICED = 'made-up-model-9'

const tokens = (over: Partial<Tokens>): Tokens => ({ ...NO_TOKENS, ...over })
const bucket = (model: string, over: Partial<Tokens>, variant = ''): UsageBucket => ({ model, variant, tokens: tokens(over) })
const stored = () =>
  db.prepare('SELECT path, model, variant, input, cache_read, output FROM record_usage ORDER BY path, model, variant').all() as {
    path: string
    model: string
    variant: string
    input: number
    cache_read: number
    output: number
  }[]

/** Usage added as the usage scan adds it: beside the record's scan, which record_usage rows reference. */
const used = (provider: Provider, path: string, buckets: UsageBucket[], at = NOW): boolean => {
  setScan(db, 'usage_scans', provider, REF, path, 10, at)
  return addRecordUsage(db, provider, REF, path, buckets)
}

describe('record usage', () => {
  it('adds each read to what the record used, per model and variant, and skips a bucket of no tokens', () => {
    expect(used('claude', OWN, [bucket(PRICED, { input: 100, output: 10 }), bucket(PRICED, {}, 'fast')])).toBe(true)
    expect(used('claude', OWN, [bucket(PRICED, { input: 50, cacheRead: 7 }), bucket(PRICED, { output: 1 }, 'fast')])).toBe(true)
    expect(used('claude', OWN, [bucket(UNPRICED, {})])).toBe(false)
    expect(stored()).toEqual([
      { path: OWN, model: PRICED, variant: '', input: 150, cache_read: 7, output: 10 },
      { path: OWN, model: PRICED, variant: 'fast', input: 0, cache_read: 0, output: 1 },
    ])
  })

  it('refuses usage with no scan of its record beside it', () => {
    expect(() => addRecordUsage(db, 'claude', REF, OWN, [bucket(PRICED, { input: 1 })])).toThrow(/FOREIGN KEY/)
    expect(stored()).toEqual([])
  })

  it("resets one record's usage alone, and says whether it had any", () => {
    used('claude', OWN, [bucket(PRICED, { input: 1 })])
    used('claude', AGENT, [bucket(PRICED, { input: 2 })])
    expect(resetRecordUsage(db, 'claude', REF, OWN)).toBe(true)
    expect(resetRecordUsage(db, 'claude', REF, OWN)).toBe(false)
    expect(stored().map((r) => r.path)).toEqual([AGENT])
  })

  it('forgets the scans of records no longer listed with their usage, and says how many scans went', () => {
    for (const path of [OWN, AGENT]) used('claude', path, [bucket(PRICED, { input: 1 })])
    expect(forgetScans(db, 'usage_scans', 'claude', REF, [OWN, AGENT])).toBe(0)
    expect(forgetScans(db, 'usage_scans', 'claude', REF, [OWN])).toBe(1)
    expect(scansOf(db, 'usage_scans', 'claude', REF).map((s) => s.path)).toEqual([OWN])
    expect(stored().map((r) => r.path)).toEqual([OWN])
  })

  it("keeps the reader's state beside the offset, and none for a fresh reader", () => {
    setScan(db, 'usage_scans', 'codex', REF, OWN, 42, NOW, { lastKey: 'turn-0001', model: 'gpt-made-up' })
    setScan(db, 'usage_scans', 'codex', REF, AGENT, 0, 0)
    expect(scansOf(db, 'usage_scans', 'codex', REF)).toStrictEqual([
      { path: OWN, scannedTo: 42, scannedAt: NOW, state: { lastKey: 'turn-0001', model: 'gpt-made-up' } },
      { path: AGENT, scannedTo: 0, scannedAt: 0 },
    ])
  })
})

describe('session costs', () => {
  it("prices a session's buckets summed over its records, and lists the models the table has no price for", () => {
    const own = bucket(PRICED, { input: 1_000_000, cacheRead: 2_000_000, output: 100_000 })
    const agent = bucket(PRICED, { input: 500_000, output: 50_000 })
    used('claude', OWN, [own, bucket(UNPRICED, { input: 9 })])
    used('claude', AGENT, [agent])
    const summed = bucket(PRICED, { input: 1_500_000, cacheRead: 2_000_000, output: 150_000 })
    const usd = priceBucket('claude', summed)
    expect(usd).toBeGreaterThan(0)
    // Its own record and its subagent's, priced as one bucket.
    expect(usd).toBeCloseTo(priceBucket('claude', own)! + priceBucket('claude', agent)!, 9)
    expect(priceBucket('claude', bucket(UNPRICED, { input: 9 }))).toBeNull()
    expect(costsBySession(db)).toEqual(new Map([[`claude:${REF}`, { usd, unpriced: [UNPRICED], partial: false }]]))
  })

  it('keeps sessions apart, the same id and model under another provider included', () => {
    // The same model under both: summed together, the two would read as one session.
    const claudeUse = bucket(PRICED, { output: 1_000 })
    const codexUse = bucket(PRICED, { output: 3_000 })
    used('claude', OWN, [claudeUse])
    used('codex', OWN, [codexUse])
    // The Claude model has no Codex price.
    expect(priceBucket('codex', codexUse)).toBeNull()
    const costs = costsBySession(db)
    expect([...costs.keys()].sort()).toEqual([`claude:${REF}`, `codex:${REF}`])
    expect(costs.get(`claude:${REF}`)).toEqual({ usd: priceBucket('claude', claudeUse), unpriced: [], partial: false })
    expect(costs.get(`codex:${REF}`)).toEqual({ usd: 0, unpriced: [PRICED], partial: false })
  })

  it('gives a session the usage scan read a cost even when it used nothing yet, and none to a session not read', () => {
    setScan(db, 'usage_scans', 'claude', REF, OWN, 10, NOW)
    // No record found yet: the scan's empty-path mark.
    keepScans(db, 'usage_scans', 'codex', REF, NOW)
    const costs = costsBySession(db)
    expect(costs.get(`claude:${REF}`)).toEqual({ usd: 0, unpriced: [], partial: false })
    expect(costs.get(`codex:${REF}`)).toEqual({ usd: 0, unpriced: [], partial: false })
    expect(costs.get(`gemini:${REF}`)).toBeUndefined()
  })

  it("is partial while any of the session's records is to be read again, and not once all are read", () => {
    used('claude', OWN, [bucket(PRICED, { output: 1_000 })])
    // Its subagent's record, cut short (or not reached by the pass's budget): read again next pass.
    setScan(db, 'usage_scans', 'claude', REF, AGENT, 0, 0)
    expect(costsBySession(db).get(`claude:${REF}`)?.partial).toBe(true)
    // Read through with nothing more used: no usage changed, but the cost is final now.
    setScan(db, 'usage_scans', 'claude', REF, AGENT, 20, NOW)
    expect(costsBySession(db).get(`claude:${REF}`)?.partial).toBe(false)
    // Read again from where it was, then marked read there (a commit that failed): final as it stands.
    setScan(db, 'usage_scans', 'claude', REF, AGENT, 20, 0)
    expect(costsBySession(db).get(`claude:${REF}`)?.partial).toBe(true)
    keepScans(db, 'usage_scans', 'claude', REF, NOW)
    expect(costsBySession(db).get(`claude:${REF}`)?.partial).toBe(false)
  })
})

describe('costOfSession', () => {
  it("gives one session's cost as costsBySession does, without pricing every session while none is priced", () => {
    used('claude', OWN, [bucket(PRICED, { output: 1_000 }), bucket(UNPRICED, { input: 9 })])
    used('codex', OWN, [bucket(PRICED, { output: 3_000 })])
    // Read alone: only this session, with the same entry the whole map gives it.
    const alone = costOfSession(db, 'claude', REF)
    expect([...alone.keys()]).toEqual([`claude:${REF}`])
    expect(alone.get(`claude:${REF}`)).toEqual(costsBySession(db).get(`claude:${REF}`))
    // Once the whole map is priced, it is that map.
    expect(costOfSession(db, 'claude', REF)).toBe(costsBySession(db))
  })

  it('is empty for a session not read yet, and partial while one of its records is to be read again', () => {
    expect(costOfSession(db, 'gemini', REF).size).toBe(0)
    setScan(db, 'usage_scans', 'claude', REF, OWN, 10, 0)
    expect(costOfSession(db, 'claude', REF).get(`claude:${REF}`)).toEqual({ usd: 0, unpriced: [], partial: true })
  })
})

describe('the priced costs kept between reads', () => {
  const usdOf = () => costsBySession(db).get(`claude:${REF}`)?.usd ?? 0

  it('are priced once while the usage stays, and again after each change to it', () => {
    used('claude', OWN, [bucket(PRICED, { output: 1_000 })])
    const first = costsBySession(db)
    expect(costsBySession(db)).toBe(first)
    const before = usdOf()

    used('claude', OWN, [bucket(PRICED, { output: 1_000 })])
    expect(costsBySession(db)).not.toBe(first)
    expect(usdOf()).toBeCloseTo(2 * before, 9)

    resetRecordUsage(db, 'claude', REF, OWN)
    expect(usdOf()).toBe(0)

    used('claude', AGENT, [bucket(PRICED, { output: 1_000 })])
    expect(usdOf()).toBeCloseTo(before, 9)
    // The scan forgotten takes its usage with it, through the cascade.
    forgetScans(db, 'usage_scans', 'claude', REF, [OWN])
    expect(usdOf()).toBe(0)
  })

  it('are kept when a pass stamps a scan again with nothing new, and priced again when the scan moves', () => {
    const scan = (path: string, scannedTo: number, at: number, lastKey: string) => setScan(db, 'usage_scans', 'claude', REF, path, scannedTo, at, { lastKey })
    used('claude', OWN, [bucket(PRICED, { output: 1_000 })])
    scan(OWN, 10, NOW, 'msg_placeholder_1')
    const kept = costsBySession(db)
    // Read again to where it was: a new stamp only.
    scan(OWN, 10, NOW + 1_000, 'msg_placeholder_1')
    expect(costsBySession(db)).toBe(kept)
    const moves: [string, () => void][] = [
      ['its offset', () => scan(OWN, 20, NOW + 2_000, 'msg_placeholder_1')],
      ["its reader's state", () => scan(OWN, 20, NOW + 3_000, 'msg_placeholder_2')],
      ['to be read again', () => scan(OWN, 20, 0, 'msg_placeholder_2')],
      ['read through', () => scan(OWN, 20, NOW + 4_000, 'msg_placeholder_2')],
      ['a new record', () => scan(AGENT, 0, NOW + 5_000, 'msg_placeholder_1')],
    ]
    for (const [what, move] of moves) {
      const before = costsBySession(db)
      move()
      expect(costsBySession(db), what).not.toBe(before)
    }
    // Still to be read again, stamped again: nothing a cost reads moved.
    scan(OWN, 20, 0, 'msg_placeholder_2')
    const again = costsBySession(db)
    scan(OWN, 20, 0, 'msg_placeholder_2')
    expect(costsBySession(db)).toBe(again)
  })

  it("are priced again after a prune took a session's usage", () => {
    used('claude', OWN, [bucket(PRICED, { output: 1_000 })], NOW - 1_000)
    expect(usdOf()).toBeGreaterThan(0)
    // No outside row and no run: a gone session, read before the cutoff.
    expect(pruneScans(db, 'usage_scans', NOW)).toBe(1)
    expect(costsBySession(db).size).toBe(0)
  })

  it('never keep what a rolled-back transaction wrote', () => {
    used('claude', OWN, [bucket(PRICED, { output: 1_000 })])
    const before = usdOf()
    expect(() =>
      transaction(db, () => {
        used('claude', OWN, [bucket(PRICED, { output: 1_000 })])
        // Read inside the transaction: priced with the write that is about to be undone.
        expect(usdOf()).toBeCloseTo(2 * before, 9)
        throw new Error('placeholder rollback')
      }),
    ).toThrow('placeholder rollback')
    expect(usdOf()).toBeCloseTo(before, 9)
  })

  it('are kept apart per database', () => {
    used('claude', OWN, [bucket(PRICED, { output: 1_000 })])
    expect(usdOf()).toBeGreaterThan(0)
    const other = openDb(join(root, 'other.db'))
    try {
      expect(costsBySession(other).size).toBe(0)
      expect(usdOf()).toBeGreaterThan(0)
    } finally {
      other.close()
    }
  })
})

describe('usage scan candidates', () => {
  it("are judged by the usage scan's own reads, apart from the ticket scan's", () => {
    upsertExternalSession(db, { provider: 'claude', nativeRef: REF, folder: null, title: 'A session', firstMessage: 'Do it', lastActivityAt: NOW - 1_000 })
    setScan(db, 'ticket_scans', 'claude', REF, OWN, 10, NOW)
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([])
    expect(scanCandidates(db, 'usage_scans', 10, ['claude'], NOW)).toEqual([{ provider: 'claude', nativeRef: REF }])
    setScan(db, 'usage_scans', 'claude', REF, OWN, 10, NOW)
    expect(scanCandidates(db, 'usage_scans', 10, ['claude'], NOW)).toEqual([])
  })
})

describe('rowCost', () => {
  const read = new Map([['claude:read-ref', { usd: 2, unpriced: [], partial: false }]])
  const nothingYet = { usd: 0, unpriced: [], partial: true }

  it('is the cost once read, and nothing so far before the first usage scan', () => {
    expect(rowCost(read, 'claude', 'read-ref')).toEqual({ usd: 2, unpriced: [], partial: false })
    expect(rowCost(read, 'claude', 'unread-ref')).toEqual(nothingYet)
  })

  it('waits on a run still starting with no native ref yet, and not on one that ended without one', () => {
    expect(rowCost(read, 'codex', null, true)).toEqual(nothingYet)
    expect(rowCost(read, 'codex', null, false)).toBeUndefined()
    expect(rowCost(read, 'codex', undefined)).toBeUndefined()
  })
})
