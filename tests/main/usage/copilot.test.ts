import { existsSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchCopilotUsage, parseCopilotQuota } from '../../../src/main/usage/copilot'
import { framedBody } from '../../../src/main/usage/fetch'

const reset = '2099-03-01T00:00:00.000Z'
const meter = { id: 'premium_interactions', percentRemaining: 20, unlimited: false, resetsAt: reset }
const snapshot = { isUnlimitedEntitlement: false, entitlementRequests: 40, remainingPercentage: 25, resetDate: reset }

afterEach(() => vi.unstubAllEnvs())

describe('Copilot account usage', () => {
  it('selects the most pressing limit and never adds a snapshot to its meter', () => {
    const result = parseCopilotQuota({ meters: [meter,
      { ...meter, percentRemaining: 0, resetsAt: '2020-01-01T00:00:00Z', windowDuration: 'P1W' },
      { id: 'short', percentRemaining: 92.5, unlimited: false, windowDisplayName: 'Session' }],
      quotaSnapshots: { premium_interactions: snapshot } })
    expect(result.windows.map(w => [w.kind, w.percentUsed])).toEqual([['monthly', 80], ['weekly', 100], ['session', 7.5]])
    expect(result.headline).toMatchObject({ label: 'Weekly', percentUsed: 100, showRemaining: true, resetsAt: null })
    expect(result.windows[0]?.resetsAt).toBe(reset)
  })

  it('keeps distinct weekly meters under safe labels and headlines the most depleted in either order', () => {
    const first = { ...meter, id: 'example-meter-a', windowDuration: 'P1W', percentRemaining: 70 }
    const second = { ...meter, id: 'example-meter-b', windowDisplayName: 'Weekly', percentRemaining: 5 }
    for (const meters of [[first, second], [second, first]]) {
      const result = parseCopilotQuota({ meters })
      expect(result.windows).toEqual(meters.map((entry, index) => ({
        label: index === 0 ? 'Weekly' : 'Weekly 2', kind: 'weekly', percentUsed: 100 - entry.percentRemaining,
        showRemaining: true, resetsAt: reset,
      })))
      expect(result.headline).toBe(result.windows[meters.indexOf(second)])
    }
  })

  it('deduplicates by ID and kind and keeps labels unique across kinds', () => {
    const chat = { ...meter, id: 'chat', percentRemaining: 60 }
    const depleted = { ...chat, percentRemaining: 10, resetsAt: null }
    const monthlyChat = { ...chat, windowDuration: 'P1M', percentRemaining: 30 }
    const result = parseCopilotQuota({ meters: [chat, depleted, chat, monthlyChat] })
    expect(result.windows.map(w => [w.label, w.kind, w.percentUsed, w.resetsAt])).toEqual([
      ['Chat', 'other', 90, null],
      ['Chat 2', 'monthly', 70, reset],
    ])
    expect(result.headline).toBe(result.windows[0])
  })

  it('supports both legacy and current plan snapshots, including a full remaining balance', () => {
    const legacy = parseCopilotQuota({ quotaSnapshots: { premium_interactions: snapshot } })
    expect(legacy.headline).toMatchObject({ label: 'Plan', showRemaining: true, percentUsed: 75, resetsAt: reset })
    const current = parseCopilotQuota({ details: { provider: 'copilot', snapshots: { chat: {
      ...snapshot, remainingPercentage: 100, resetDate: undefined, resetDateEpochMs: Date.parse(reset),
    } } } })
    expect(current.headline).toMatchObject({ percentUsed: 0, resetsAt: reset })
  })

  it('does not fabricate balances for uncapped, invalid, unknown, or context-only readings', () => {
    for (const data of [{ used: 300, size: 1000 }, { quotaSnapshots: { unknown: snapshot } },
      { details: { provider: 'another' }, quotaSnapshots: { chat: snapshot } },
      { meters: [null, { ...meter, unlimited: true }, ...[null, '70', -1, 101, NaN].map(percentRemaining => ({ ...meter, percentRemaining }))] },
      { quotaSnapshots: { chat: { ...snapshot, isUnlimitedEntitlement: true }, completions: { ...snapshot, entitlementRequests: -1 } } }])
      expect(parseCopilotQuota(data)).toMatchObject({ headline: null, windows: [] })
  })

  it('performs one quota request in a disposable directory using the existing CLI profile', async () => {
    vi.stubEnv('ORBIT_COPILOT_BIN', process.execPath)
    let directory = ''
    const signal = new AbortController().signal
    const run = vi.fn(async (bin, args, opts) => {
      directory = opts.cwd
      return JSON.stringify({ jsonrpc: '2.0', id: 1, result: { meters: [meter], note: 'é' } })
    })
    const usage = await fetchCopilotUsage(signal, undefined, run)
    expect(run).toHaveBeenCalledTimes(1)
    const [file, args, opts] = run.mock.calls[0]!
    expect(file).toBe(process.execPath)
    expect(args).toEqual(['--headless', '--stdio', '--no-auto-update', '--disable-client-telemetry', '--sync-session=off', '--disable-builtin-mcps'])
    expect(JSON.parse(framedBody(opts.request)!)).toEqual({ jsonrpc: '2.0', id: 1, method: 'account.getQuota', params: {} })
    expect(framedBody(opts.request.slice(0, -1))).toBeNull()
    expect(opts.signal).toBe(signal)
    expect(directory).not.toBe('')
    expect(existsSync(directory)).toBe(false)
    expect(usage.headline?.percentUsed).toBe(80)
  })

  it('shows only CLI sign-in guidance for an unauthenticated account', async () => {
    vi.stubEnv('ORBIT_COPILOT_BIN', process.execPath)
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'Not authenticated, private details' } })
    const usage = await fetchCopilotUsage(new AbortController().signal, undefined, async () => body)
    expect(usage).toMatchObject({ state: 'unavailable', reason: 'Run copilot login in Terminal to check usage.', headline: null })
    expect(JSON.stringify(usage)).not.toContain('private details')
  })

  it('drops replies across profile changes and never returns diagnostics', async () => {
    vi.stubEnv('ORBIT_COPILOT_BIN', process.execPath)
    const signal = new AbortController().signal
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { meters: [meter] } })
    const result = await fetchCopilotUsage(signal, undefined, async () => {
      vi.stubEnv('COPILOT_HOME', '/example/changed')
      return body
    })
    expect(result.headline).toBeNull()
    const failed = await fetchCopilotUsage(signal, undefined, async () => { throw new Error('private text') })
    expect(JSON.stringify(failed)).not.toContain('private text')
  })
})
