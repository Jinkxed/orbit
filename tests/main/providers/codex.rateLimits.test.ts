import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CodexAdapter } from '../../../src/main/providers/codex/adapter'
import { mergeRateLimits } from '../../../src/main/providers/codex/rateLimits'
import type { GetAccountRateLimitsResponse } from '../../../src/main/providers/codex/protocol/v2/GetAccountRateLimitsResponse'
import type { RateLimitSnapshot } from '../../../src/main/providers/codex/protocol/v2/RateLimitSnapshot'
import { FakeAppServer, HOLD, Reject, loadFixture, noSkills } from './fakeAppServer'

const read = (): GetAccountRateLimitsResponse =>
  JSON.parse(readFileSync(join(__dirname, '../../fixtures/usage/codex.json'), 'utf8')) as GetAccountRateLimitsResponse
const snapshot = (): RateLimitSnapshot => read().rateLimits

const sparse = (over: Partial<RateLimitSnapshot>): RateLimitSnapshot => ({
  limitId: null,
  limitName: null,
  normalModelSlug: null,
  primary: null,
  secondary: null,
  credits: null,
  individualLimit: null,
  spendControlReached: null,
  planType: null,
  rateLimitReachedType: null,
  ...over,
})

describe('mergeRateLimits', () => {
  it('takes the values an update carries and keeps the rest of the last snapshot', () => {
    const merged = mergeRateLimits(snapshot(), sparse({ limitId: 'codex', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1796335200 } }))
    expect(merged.primary).toEqual({ usedPercent: 25, windowDurationMins: 300, resetsAt: 1796335200 })
    expect(merged.secondary).toEqual({ usedPercent: 64, windowDurationMins: 10080, resetsAt: 1796745600 })
    expect(merged.planType).toBe('pro')
  })

  it('never clears a value with a null one', () => {
    expect(mergeRateLimits(snapshot(), sparse({}))).toEqual(snapshot())
  })

  it('leaves the snapshot as it is for an update of another limit', () => {
    const last = snapshot()
    expect(last.limitId).toBe('codex')
    expect(mergeRateLimits(last, sparse({ limitId: 'codex_mini', secondary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: 1 } }))).toBe(last)
    const same = mergeRateLimits(last, sparse({ limitId: 'codex', secondary: { usedPercent: 70, windowDurationMins: 10080, resetsAt: 1796745600 } }))
    expect(same.secondary!.usedPercent).toBe(70)
  })

  it('takes the update itself when nothing was held before', () => {
    const update = sparse({ limitId: 'codex', secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 5 } })
    expect(mergeRateLimits(null, update)).toBe(update)
  })
})

describe('CodexAdapter rate limits', () => {
  function setup(handler: (params: Record<string, unknown>, id: unknown) => unknown = () => read(), callTimeoutMs?: number) {
    const servers: FakeAppServer[] = []
    const adapter = new CodexAdapter({
      injectSkills: noSkills,
      binPath: '/fake/codex',
      env: {},
      callTimeoutMs,
      spawn: () => {
        const s = new FakeAppServer(loadFixture('simple'))
        s.handlers.set('account/rateLimits/read', handler)
        servers.push(s)
        return s
      },
    })
    return { adapter, server: () => servers[0]! }
  }

  const updated = (rateLimits: RateLimitSnapshot) => ({ jsonrpc: '2.0', method: 'account/rateLimits/updated', params: { rateLimits } })

  it('rejects with the app-server error when the read fails', async () => {
    const { adapter } = setup(() => new Reject('codex is not signed in.'))
    await expect(adapter.readRateLimits()).rejects.toThrow('codex is not signed in.')
  })

  it('rejects when the read gets no answer within the call timeout', async () => {
    const { adapter } = setup(() => HOLD, 100)
    await expect(adapter.readRateLimits()).rejects.toThrow(/account\/rateLimits\/read/)
  })

  it('rejects with the reason its signal aborts with, long before the call timeout', async () => {
    const { adapter, server } = setup(() => HOLD, 60_000)
    const controller = new AbortController()
    const reading = adapter.readRateLimits(controller.signal)
    await vi.waitFor(() => expect(server().sent('account/rateLimits/read')).toHaveLength(1))
    controller.abort(new Error('stopped by the caller'))
    await expect(reading).rejects.toThrow('stopped by the caller')
  })

  it('still passes an update after a failed read, as the snapshot on its own', async () => {
    const { adapter, server } = setup(() => new Reject('codex is not signed in.'))
    await expect(adapter.readRateLimits()).rejects.toThrow()
    const seen: RateLimitSnapshot[] = []
    adapter.onRateLimits((r) => seen.push(r))
    const update = sparse({ limitId: 'codex', secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 5 } })
    server().emitLine(updated(update))
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    expect(seen[0]).toEqual(update)
  })

  it('keeps an update pushed while a read was in flight over the older values that read answers with', async () => {
    const { adapter, server } = setup(() => HOLD)
    const reading = adapter.readRateLimits()
    await vi.waitFor(() => expect(server().sent('account/rateLimits/read')).toHaveLength(1))
    // Pushed after the read was sent, and newer than what the read answers with (secondary 64).
    server().emitLine(updated(sparse({ limitId: 'codex', secondary: { usedPercent: 70, windowDurationMins: 10080, resetsAt: 1796745600 } })))
    await new Promise((r) => setTimeout(r, 20))
    server().emitLine({ id: server().sent('account/rateLimits/read')[0]!['id'], result: read() })
    const limits = await reading
    expect(limits.secondary!.usedPercent).toBe(70)
    expect(limits.primary!.usedPercent).toBe(18)
    expect(limits.planType).toBe('pro')

    // And the next update merges into that, not into the read's older values.
    const seen: RateLimitSnapshot[] = []
    adapter.onRateLimits((r) => seen.push(r))
    server().emitLine(updated(sparse({ primary: { usedPercent: 19, windowDurationMins: 300, resetsAt: 1 } })))
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    expect(seen[0]!.secondary!.usedPercent).toBe(70)
  })

  it("reads the rate-limit snapshot on its app-server connection, for background polls", async () => {
    const { adapter, server } = setup()
    expect(await adapter.readRateLimits()).toEqual(snapshot())
    expect(server().sent('account/rateLimits/read')[0]!['params']).toEqual({ excludeResetCreditDetails: true })
  })

  it('passes each rate-limit update to listeners merged into the last read, until they unsubscribe', async () => {
    const { adapter, server } = setup()
    await adapter.readRateLimits()
    const seen: RateLimitSnapshot[] = []
    const off = adapter.onRateLimits((r) => seen.push(r))
    const update = sparse({ limitId: 'codex', secondary: { usedPercent: 71, windowDurationMins: 10080, resetsAt: 1796745600 } })
    server().emitLine({ jsonrpc: '2.0', method: 'account/rateLimits/updated', params: { rateLimits: update } })
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    expect(seen[0]!.secondary!.usedPercent).toBe(71)
    expect(seen[0]!.primary!.usedPercent).toBe(18)
    expect(seen[0]!.planType).toBe('pro')

    // The next update merges into the merged one, not the original read.
    server().emitLine({ jsonrpc: '2.0', method: 'account/rateLimits/updated', params: { rateLimits: sparse({ primary: { usedPercent: 19, windowDurationMins: 300, resetsAt: 1 } }) } })
    await vi.waitFor(() => expect(seen).toHaveLength(2))
    expect(seen[1]!.secondary!.usedPercent).toBe(71)
    expect(seen[1]!.primary!.usedPercent).toBe(19)

    off()
    server().emitLine({ jsonrpc: '2.0', method: 'account/rateLimits/updated', params: { rateLimits: update } })
    await new Promise((r) => setTimeout(r, 20))
    expect(seen).toHaveLength(2)
  })
})
