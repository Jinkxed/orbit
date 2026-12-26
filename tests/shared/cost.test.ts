import { describe, expect, it } from 'vitest'
import { addCosts, costLines, type SessionCost } from '../../src/shared/cost'

const cost = (over: Partial<SessionCost> = {}): SessionCost => ({ usd: 0, unpriced: [], partial: false, ...over })

describe('Copilot session usage', () => {
  it('shows the reported input, output and cache counts independently of native billing units', () => {
    const own = cost({ copilot: {
      inputTokens: 1_234, outputTokens: 17, cacheReadTokens: 895, cacheWriteTokens: 9, credits: 0.003, premiumRequests: 1.25,
    } })
    expect(costLines(own)).toEqual([
      'Copilot tokens: 1,234 input, 17 output, 895 cache read, 9 cache write',
      'Copilot usage: 0.003 credits, 1.25 premium requests',
    ])
  })

  it('keeps reported zeros, omits unknown fields and distinguishes tiny credits from zero', () => {
    const copilot = { inputTokens: 0, contextTokens: 30_000, credits: 0.000_000_01 }
    const own = cost({ copilot, partial: true })
    expect(addCosts([own])?.copilot).toEqual({ inputTokens: 0, credits: 0.000_000_01 })
    expect(costLines(own)).toEqual(['Copilot tokens so far: 0 input', 'Copilot usage so far: <0.000001 credits'])
    expect(costLines(cost({ copilot: { credits: 0 } }))).toEqual(['Copilot usage: 0 credits'])
    expect(addCosts([cost({ copilot: {} })])?.copilot).toBeUndefined()
    expect(costLines(cost({ copilot: {}, partial: true }))).toEqual([])
  })

  it('adds reported fields independently in mixed families and keeps native usage separate from API prices', () => {
    const own = cost({ copilot: { inputTokens: 300, cacheReadTokens: 50, credits: 0.1 } })
    const sides = [
      cost({ usd: 2.5, unpriced: ['unlisted-model'] }), undefined,
      cost({ copilot: { inputTokens: 700, outputTokens: 23, credits: 0.2, premiumRequests: 1 }, partial: true }),
      cost({ billedBy: ['OpenRouter'] }),
    ]
    expect(addCosts([own, ...sides])?.copilot).toMatchObject({ inputTokens: 1_000, outputTokens: 23, cacheReadTokens: 50, premiumRequests: 1 })
    expect(addCosts([own, ...sides])?.copilot).not.toHaveProperty('cacheWriteTokens')
    expect(costLines(own, sides)).toEqual([
      '$2.50 at API prices so far, side sessions included',
      'Not counted, no price yet: unlisted-model',
      'Billed by OpenRouter',
      'Copilot tokens so far, side sessions included: 1,000 input, 23 output, 50 cache read',
      'Copilot usage so far, side sessions included: 0.3 credits, 1 premium request',
    ])
  })

  it('marks side sessions only on the lines they contribute to', () => {
    expect(costLines(cost({ usd: 2, copilot: { outputTokens: 3 } }), [cost({ copilot: { premiumRequests: 0 } })])).toEqual([
      '$2.00 at API prices',
      'Copilot tokens: 3 output',
      'Copilot usage, side sessions included: 0 premium requests',
    ])
  })
})
