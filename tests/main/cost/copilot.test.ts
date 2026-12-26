import { describe, expect, it } from 'vitest'
import { CopilotUsageReader, type CopilotReaderState } from '../../../src/main/cost/copilot'

const REF = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const event = (type: string, data: Record<string, unknown>) => JSON.stringify({ type, data })
const header = (sessionId = REF, version: unknown = 1) => event('session.start', { sessionId, version })
const receipt = (sequence: unknown, fields: Record<string, unknown>, sourceSessionId = REF) =>
  event('session.usage_record', { usage: { accounting: { sourceSessionId, sequence, usageId: 'repeat' }, ...fields } })
const saved = (reader: CopilotUsageReader): CopilotReaderState => JSON.parse(JSON.stringify(reader.state()))
const read = (lines: string[], prior?: CopilotReaderState) => {
  const reader = new CopilotUsageReader(REF, prior)
  for (const line of lines) reader.feed(line)
  return reader
}

describe('CopilotUsageReader', () => {
  it.each([header(OTHER), header(REF, 2), header(REF, '1'), 'not JSON', '{}'])(
    'requires the first line to be an owned version 1 header (%s)', first => {
      const initial = read([first, header(), receipt(1, { inputTokens: 10 })])
      expect(initial.state()).toEqual({})
      expect(read([header(), receipt(2, { inputTokens: 20 })], saved(initial)).state()).toEqual({})
    },
  )

  it('rejects state from a different owner and keeps saved states independent of subsequent reads', () => {
    const reader = read([header(), receipt(1, { inputTokens: 10 })])
    const state = reader.state()
    const other = new CopilotUsageReader(OTHER, state)
    other.feed(receipt(2, { inputTokens: 500 }, OTHER))
    expect(other.state()).toEqual({})
    reader.feed(receipt(2, { inputTokens: 5 }))
    expect(state.usage).toEqual({ inputTokens: 10 })
    expect(reader.state().usage).toEqual({ inputTokens: 15 })
  })

  it('counts owned sequences once, even if provider usage IDs repeat and a prior sequence reappears on a later page', () => {
    const first = read([
      header(),
      receipt(1, { inputTokens: 30, outputTokens: 0, cacheReadTokens: 7, cacheWriteTokens: 3 }),
      receipt(1, { inputTokens: 500 }),
      receipt(2, { inputTokens: 500 }, OTHER),
      receipt(2, { inputTokens: 4, outputTokens: 1, cacheWriteTokens: 0 }),
    ])
    const second = read([receipt(1, { inputTokens: 500 }), receipt(3, { inputTokens: 2 })], saved(first))
    expect(second.state()).toEqual({
      owner: REF, sequence: 3, nanoAiu: null,
      usage: { inputTokens: 36, outputTokens: 1, cacheReadTokens: 7, cacheWriteTokens: 3 },
    })
  })

  it('ignores invalid lines, identities and counters, and persists only accounting fields', () => {
    const result = read([
      header(),
      '{"type":"session.usage_record"',
      event('session.usage_record', { usage: { inputTokens: 500 } }),
      receipt(0, { inputTokens: 500 }),
      receipt('99', { inputTokens: 500 }),
      receipt(2.5, { inputTokens: 500 }),
      receipt(9, { inputTokens: 500 }, 'foreign source'),
      receipt(99, { inputTokens: -100, aiCreditsStatus: 'complete', copilotUsage: [] }),
      receipt(1, {
        inputTokens: '100', outputTokens: -1, cacheReadTokens: 0.5, cacheWriteTokens: 4,
        context: 'private', currentTokens: 50, cost: 3, model: 'example',
      }),
      receipt(2, { inputTokens: Number.MAX_SAFE_INTEGER + 1, outputTokens: 2 }),
      event('assistant.usage', { inputTokens: 500 }),
    ])
    expect(result.state()).toEqual({ owner: REF, sequence: 2, nanoAiu: null, usage: { outputTokens: 2, cacheWriteTokens: 4 } })
  })

  it('replaces a covered prefix with a shutdown snapshot, then adds only new receipts after resuming', () => {
    const shutdown = event('session.shutdown', {
      usageAccountingWatermarks: { [REF]: 3 },
      totalNanoAiu: 1_200_000_000,
      accountingSnapshot: {
        aiCreditsStatus: 'complete', totalNanoAiu: 1_200_000_000, totalPremiumRequestCost: 1.5,
        modelMetrics: {
          a: { usage: { inputTokens: 40, outputTokens: 2, cacheReadTokens: 10 } },
          b: { usage: { inputTokens: 60, outputTokens: 3, cacheReadTokens: 15 } },
        },
      },
      modelMetrics: { a: { usage: { inputTokens: 40 } }, b: { usage: { inputTokens: 60 } } },
      agentMetrics: { main: { modelMetrics: { a: { usage: { inputTokens: 100 } } } } },
      currentTokens: 9_000,
    })
    const lines = [
      header(),
      receipt(1, { inputTokens: 40 }),
      shutdown,
      receipt(2, { inputTokens: 20 }),
      shutdown,
      event('session.resume', {}),
      receipt(4, { inputTokens: 8, outputTokens: 1, aiCreditsStatus: 'complete', copilotUsage: { totalNanoAiu: 50_000_000 } }),
      shutdown,
    ]
    const whole = read(lines).state()
    expect(whole.usage).toEqual({ inputTokens: 108, outputTokens: 6, cacheReadTokens: 25, credits: 1.25, premiumRequests: 1.5 })
    for (let offset = 1; offset <= lines.length; offset++) {
      expect(read(lines.slice(offset), saved(read(lines.slice(0, offset)))).state()).toEqual(whole)
    }
  })

  it('uses legacy snapshot baselines without adding successive cumulative totals or guessing later overlap', () => {
    const shutdown = (inputTokens: number, totalPremiumRequests: number) => event('session.shutdown', {
      totalPremiumRequests, modelMetrics: { fixture: { usage: { inputTokens } } },
    })
    const prior = saved(read([header(), shutdown(10, 1), shutdown(30, 2.5)]))
    expect(prior.usage).toEqual({ inputTokens: 30, premiumRequests: 2.5 })
    const result = read([receipt(1, { inputTokens: 20 }), shutdown(100, 5)], prior)
    expect(result.state().usage).toEqual({ inputTokens: 50, premiumRequests: 2.5 })
  })

  it('rejects foreign, mixed and malformed snapshot watermarks', () => {
    const result = read([
      header(), receipt(1, { inputTokens: 5 }),
      ...[{ [OTHER]: 3 }, { [REF]: 1, [OTHER]: 3 }, { [REF]: '3' }, { [REF]: 1.5 }, []].map(marks =>
        event('session.shutdown', {
          usageAccountingWatermarks: marks,
          modelMetrics: { fixture: { usage: { inputTokens: 1_000 } } },
        })),
      event('session.shutdown', { usageAccountingWatermarks: { [REF]: 99 }, accountingSnapshot: {} }),
      receipt(2, { inputTokens: 10 }),
    ])
    expect(result.state().usage).toEqual({ inputTokens: 15 })
  })

  it('omits unavailable offline counters and ignores context fields, checkpoints and per-call legacy multipliers', () => {
    const result = read([
      header(),
      receipt(1, { aiCreditsStatus: 'unavailable', cost: 0, cacheWriteTokens: 0, maxPromptTokens: 1000 }),
      event('session.usage_checkpoint', { totalNanoAiu: 1_000_000_000, totalPremiumRequests: 10 }),
      event('session.shutdown', {
        totalNanoAiu: 0, totalPremiumRequests: 0, currentTokens: 50,
        usageAccountingWatermarks: { [REF]: 1 },
        accountingSnapshot: {
          aiCreditsStatus: 'unavailable', totalNanoAiu: 0, totalPremiumRequestCost: 0,
          modelMetrics: { fixture: { usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
        },
      }),
    ])
    expect(result.state().usage).toBeUndefined()
  })

  it('preserves measured receipt counts when shutdown supplies a smaller subtotal', () => {
    const result = read([
      header(), receipt(1, { inputTokens: 30, outputTokens: 4, cacheReadTokens: 20 }),
      event('session.shutdown', {
        usageAccountingWatermarks: { [REF]: 1 },
        modelMetrics: { fixture: { usage: { inputTokens: 5, outputTokens: 4, cacheReadTokens: 0 } } },
      }),
    ])
    expect(result.state().usage).toEqual({ inputTokens: 30, outputTokens: 4, cacheReadTokens: 20 })
  })

  it('accepts explicitly accounted zero credits and withholds incomplete credit sums after a restart', () => {
    const charge = (sequence: number, totalNanoAiu: number) =>
      receipt(sequence, { aiCreditsStatus: 'complete', copilotUsage: { totalNanoAiu } })
    const initial = read([header(), charge(1, 0)])
    expect(initial.state().usage).toEqual({ credits: 0 })
    const second = read([charge(2, 125_000_000), charge(3, 375_000_000)], saved(initial))
    expect(second.state().usage).toEqual({ credits: 0.5 })
    const third = read([receipt(4, { inputTokens: 10, copilotUsage: { totalNanoAiu: 0 } }), charge(5, 1_000_000_000)], saved(second))
    expect(third.state().usage).toEqual({ inputTokens: 10 })
    expect(read([charge(3, 1_000_000_000)], saved(initial)).state().usage).toBeUndefined()
  })

  it.each([
    { aiCreditsStatus: 'partial', totalNanoAiu: 1_000_000_000 },
    { aiCreditsStatus: 'complete', totalNanoAiu: 2_000_000_000 },
    { aiCreditsStatus: 'complete', totalNanoAiu: '1000000000' },
    { totalNanoAiu: 1_000_000_000 },
  ])('omits partial, contradictory, unconfirmed or malformed shutdown credits (%j)', accountingSnapshot => {
    const result = read([header(), event('session.shutdown', {
      totalNanoAiu: 1_000_000_000, usageAccountingWatermarks: { [REF]: 1 }, accountingSnapshot,
    })])
    expect(result.state().usage).toBeUndefined()
  })
})
