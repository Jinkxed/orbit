import { describe, expect, it } from 'vitest'
import { bucketize, UsageLineReader } from '../../../src/main/cost/parse'
import { normalizeModel, priceBucket, sessionCost } from '../../../src/main/cost/prices'
import { NO_TOKENS, type Tokens, type UsageBucket } from '../../../src/main/cost/types'

const M = 1_000_000
const bucket = (model: string, tokens: Partial<Tokens>, variant = ''): UsageBucket => ({ model, variant, tokens: { ...NO_TOKENS, ...tokens } })

/** Dollars to the hundredth of a cent: the table's rates are exact, floating point is not. */
const usd = (value: number | null): number | null => (value === null ? null : Math.round(value * 10_000) / 10_000)

describe('Anthropic prices', () => {
  it.each([
    ['claude-opus-5-6', 0.024, 0.054],
    ['claude-sonnet-5-6', 0.012, 0.027],
  ] as const)('includes %s in session estimates and prices both cache durations and reads', (model, standard, cached) => {
    const usage = bucket(model, { input: 1_000, output: 1_000 })
    const cost = sessionCost([{ provider: 'claude', bucket: usage }])
    expect(cost.unpriced).toEqual([])
    expect(usd(cost.usd)).toBe(standard)
    const cache = bucket(model, { cacheWrite5m: 2_000, cacheWrite1h: 3_000, cacheRead: 100_000 })
    expect(usd(priceBucket('claude', cache))).toBe(cached)
  })

  it('prices fast mode for Opus 5.6 and leaves unsupported Sonnet 5.6 fast usage unpriced', () => {
    expect(usd(priceBucket('claude', bucket('claude-opus-5.6[1m]', { input: M, output: M }, 'fast')))).toBe(48)
    expect(priceBucket('claude', bucket('claude-sonnet-5-6', { input: M }, 'fast'))).toBeNull()
  })

  it('prices each token category of Claude Opus 5.5 at its own rate', () => {
    expect(usd(priceBucket('claude', bucket('claude-opus-5-5', { cacheWrite1h: M })))).toBe(8)
    expect(usd(priceBucket('claude', bucket('claude-opus-5-5', { cacheWrite5m: M })))).toBe(5)
    // 1,000 x $4 + 2,000 x $5 + 3,000 x $8 + 100,000 x $0.20 + 5,000 x $20, per million.
    const mixed = { input: 1_000, cacheWrite5m: 2_000, cacheWrite1h: 3_000, cacheRead: 100_000, output: 5_000 }
    expect(usd(priceBucket('claude', bucket('claude-opus-5-5', mixed)))).toBe(0.158)
  })

  it('prices fast mode at twice every token rate, cache writes and reads included', () => {
    expect(usd(priceBucket('claude', bucket('claude-opus-5-5', { input: M, output: M }, 'fast')))).toBe(48)
    expect(usd(priceBucket('claude', bucket('claude-opus-5-5', { cacheRead: M, cacheWrite1h: M }, 'fast')))).toBe(16.4)
    expect(usd(priceBucket('claude', bucket('claude-fable-5-2', { cacheRead: M, output: M }, 'fast')))).toBe(80.4)
    expect(usd(priceBucket('claude', bucket('claude-opus-5', { cacheRead: M }, 'fast')))).toBe(1)
  })

  it('adds 10% for US inference to every token category, stacking with fast and long, but not to web searches', () => {
    expect(usd(priceBucket('claude', bucket('claude-opus-5-5', { output: M }, 'us')))).toBe(22)
    expect(usd(priceBucket('claude', bucket('claude-opus-5-5', { output: M }, 'fast,us')))).toBe(44)
    expect(usd(priceBucket('claude', bucket('claude-haiku-5-5', { output: M }, 'long,us')))).toBe(2.75)
    expect(usd(priceBucket('claude', bucket('claude-opus-5-5', { output: M, webSearches: 3 }, 'us')))).toBe(22.03)
    expect(usd(priceBucket('claude', bucket('claude-opus-5-5', { webSearches: 100 }, 'fast,us')))).toBe(1)
  })

  it('charges $10 per 1,000 web searches', () => {
    expect(usd(priceBucket('claude', bucket('claude-sonnet-5-5', { webSearches: 250 })))).toBe(2.5)
  })

  it('prices Claude Haiku 5.5 past 100K prompt tokens at its long rates', () => {
    expect(usd(priceBucket('claude', bucket('claude-haiku-5-5', { input: M, cacheRead: M })))).toBe(0.11)
    expect(usd(priceBucket('claude', bucket('claude-haiku-5-5', { input: M, cacheRead: M }, 'long')))).toBe(0.55)
  })

  it('prices a long bucket at base on a model with no long-context tier', () => {
    expect(usd(priceBucket('claude', bucket('claude-opus-5-5', { output: M }, 'long')))).toBe(20)
    expect(usd(priceBucket('claude', bucket('claude-opus-5-5', { output: M }, 'fast,long')))).toBe(40)
  })

  it('tags long by prompt size alone, so a model the table learns later prices at its long rates', () => {
    const line = (model: string) => ({
      type: 'assistant',
      message: { id: `msg_${model}`, model, usage: { input_tokens: 150_000, output_tokens: 1_000 } },
    })
    const reader = new UsageLineReader('claude')
    for (const model of ['claude-mystery-9', 'claude-haiku-5-5', 'claude-opus-5-5']) reader.feed(JSON.stringify(line(model)))
    const [unknown, haiku, opus] = bucketize(reader.entries())
    expect([unknown.variant, haiku.variant, opus.variant]).toEqual(['long', 'long', 'long'])
    // Unpriced until the table names the model; once it does, the stored bucket prices at that model's long rates.
    expect(priceBucket('claude', unknown)).toBeNull()
    expect(usd(priceBucket('claude', { ...unknown, model: 'claude-haiku-5-5' }))).toBe(0.0775)
    // 150,000 x $0.50 + 1,000 x $2.50 at Haiku 5.5's long rates; 150,000 x $4 + 1,000 x $20 at Opus 5.5's base.
    expect(usd(priceBucket('claude', haiku))).toBe(0.0775)
    expect(usd(priceBucket('claude', opus))).toBe(0.62)
  })

  it('cannot price a variant the model does not have', () => {
    expect(priceBucket('claude', bucket('claude-sonnet-5-5', { output: M }, 'fast'))).toBeNull()
    expect(priceBucket('claude', bucket('claude-haiku-5-5', { output: M }, 'fast,long'))).toBeNull()
    expect(priceBucket('claude', bucket('claude-opus-5-5', { output: M }, 'warp'))).toBeNull()
  })
})

describe('OpenAI prices', () => {
  it('prices GPT-6.1 Sol at its standard rates, a cache write at 1.25x input', () => {
    const all = { input: M, cacheRead: M, cacheWrite5m: M, output: M }
    expect(usd(priceBucket('codex', bucket('gpt-6.1-sol', all)))).toBe(14.6)
    expect(usd(priceBucket('codex', bucket('gpt-6.3-astra', { input: M, output: M, cacheRead: M })))).toBe(48.4)
    expect(usd(priceBucket('codex', bucket('gpt-6.2-astra', { output: M })))).toBe(40)
  })

  it('prices long context at its long rates and fast mode at twice every rate', () => {
    const all = { input: M, cacheRead: M, cacheWrite5m: M, output: M }
    expect(usd(priceBucket('codex', bucket('gpt-6.1-sol', all, 'long')))).toBe(24.2)
    expect(usd(priceBucket('codex', bucket('gpt-6.1-sol', all, 'fast')))).toBe(29.2)
    // Fast and long compose: the long rates, doubled.
    expect(usd(priceBucket('codex', bucket('gpt-6.1-sol', all, 'fast,long')))).toBe(48.4)
    expect(usd(priceBucket('codex', bucket('gpt-6.3-astra', { input: M, output: M, cacheRead: M }, 'fast,long')))).toBe(153.6)
    expect(usd(priceBucket('codex', bucket('gpt-6.2-astra', { output: M }, 'fast,long')))).toBe(120)
  })

  it('has no US-only inference to price', () => {
    expect(priceBucket('codex', bucket('gpt-6.1-sol', { output: M }, 'us'))).toBeNull()
  })

  it('prices a priority-tier thread as fast, twice the standard rates', () => {
    const reader = new UsageLineReader('codex')
    reader.feed(JSON.stringify({ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-6.2-astra', service_tier: 'priority' } } }))
    const usage = { input_tokens: 10_000, cached_input_tokens: 0, output_tokens: 1_000, total_tokens: 11_000 }
    reader.feed(JSON.stringify({ type: 'token_usage_record', payload: { response_id: 'resp_fast', usage } }))
    const [only] = bucketize(reader.entries())
    expect(only.variant).toBe('fast')
    // (10,000 x $8 + 1,000 x $40) x 2, per million.
    expect(usd(priceBucket('codex', only))).toBe(0.24)
  })

  it('prices a rollout response end to end, its cached reads and writes out of input', () => {
    const reader = new UsageLineReader('codex')
    reader.feed(JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.1-sol' } }))
    const usage = { input_tokens: 100_000, cached_input_tokens: 20_000, cache_write_input_tokens: 10_000, output_tokens: 10_000, reasoning_output_tokens: 4_000, total_tokens: 110_000 }
    reader.feed(JSON.stringify({ type: 'token_usage_record', payload: { response_id: 'resp_e2e', usage } }))
    const [only] = bucketize(reader.entries())
    // 70,000 x $2 + 20,000 x $0.10 + 10,000 x $2.50 + 10,000 x $10 (reasoning inside), per million.
    expect(usd(priceBucket('codex', only))).toBe(0.267)
  })

  it('leaves codex-auto-review unpriced', () => {
    expect(priceBucket('codex', bucket('codex-auto-review', { input: M }))).toBeNull()
  })
})

describe('Google prices', () => {
  it('prices gemini-4-hydrogen with no cache write tier', () => {
    expect(usd(priceBucket('gemini', bucket('gemini-4-hydrogen', { input: M, cacheRead: M, output: M })))).toBe(9.075)
    expect(priceBucket('gemini', bucket('gemini-4-hydrogen', { cacheWrite5m: 10 }))).toBeNull()
    expect(priceBucket('gemini', bucket('gemini-4-hydrogen', { output: M }, 'fast'))).toBeNull()
  })
})

describe('model ids', () => {
  it('normalizes prefixes, context suffixes, dates and dotted Claude versions', () => {
    expect(normalizeModel('anthropic/claude-opus-5.5')).toBe('claude-opus-5-5')
    expect(normalizeModel('claude-opus-5-5[1m]')).toBe('claude-opus-5-5')
    expect(normalizeModel('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5')
    expect(normalizeModel('claude-sonnet-4-5@20250929')).toBe('claude-sonnet-4-5')
    expect(normalizeModel('CLAUDE-OPUS-5-5')).toBe('claude-opus-5-5')
    expect(normalizeModel('openai/gpt-6.1-sol')).toBe('gpt-6.1-sol')
  })

  it("leaves an id naming an inherited property of the table unpriced, never throwing", () => {
    for (const model of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(priceBucket('claude', bucket(model, { input: M }))).toBeNull()
      expect(priceBucket('codex', bucket(model, { output: M }, 'fast'))).toBeNull()
    }
    const cost = sessionCost([
      { provider: 'claude', bucket: bucket('constructor', { input: M }) },
      { provider: 'claude', bucket: bucket('claude-opus-5-5', { output: M }) },
    ])
    expect(usd(cost.usd)).toBe(20)
    expect(cost.unpriced).toEqual(['constructor'])
  })

  it('prices a suffixed id as its model, and keeps each provider to its own table', () => {
    expect(usd(priceBucket('claude', bucket('anthropic/claude-opus-5.5[1m]', { cacheWrite1h: M })))).toBe(8)
    expect(usd(priceBucket('codex', bucket('openai/gpt-6.1-sol', { output: M })))).toBe(10)
    expect(priceBucket('codex', bucket('claude-opus-5-5', { output: M }))).toBeNull()
  })
})

describe('sessionCost', () => {
  it('sums priced buckets and lists the models it cannot price, sorted, once', () => {
    const cost = sessionCost([
      { provider: 'claude', bucket: bucket('claude-opus-5-5', { cacheWrite1h: M }) },
      { provider: 'codex', bucket: bucket('gpt-6.1-sol', { output: M }) },
      { provider: 'codex', bucket: bucket('codex-auto-review', { input: 5 }) },
      { provider: 'codex', bucket: bucket('codex-auto-review', { output: 5 }, 'fast') },
      { provider: 'claude', bucket: bucket('claude-mystery-9', { input: 1 }) },
      { provider: 'claude', bucket: bucket('claude-nothing-used', {}) },
    ])
    expect(usd(cost.usd)).toBe(18)
    expect(cost.unpriced).toEqual(['claude-mystery-9', 'codex-auto-review'])
  })

  it('names the mode, not the whole model, when only one of its modes has no price', () => {
    const cost = sessionCost([
      { provider: 'claude', bucket: bucket('claude-opus-4-6', { output: M }) },
      { provider: 'claude', bucket: bucket('claude-opus-4-6', { output: 5 }, 'fast') },
      { provider: 'claude', bucket: bucket('claude-sonnet-5-5', { output: 5 }, 'fast,long') },
    ])
    // Opus 4.6's standard work is counted; only its fast-mode request is not.
    expect(usd(cost.usd)).toBe(25)
    expect(cost.unpriced).toEqual(['claude-opus-4-6 (fast mode)', 'claude-sonnet-5-5 (fast mode)'])
  })

  it('is zero with nothing unpriced for no rows', () => {
    expect(sessionCost([])).toEqual({ usd: 0, unpriced: [] })
  })

  it("files OpenRouter's router models as billed by OpenRouter: neither priced nor unpriced", () => {
    const cost = sessionCost([
      { provider: 'codex', bucket: bucket('gpt-6.1-sol', { output: M }) },
      { provider: 'codex', bucket: bucket('openrouter/auto-code', { input: M, output: M }) },
      { provider: 'codex', bucket: bucket('openrouter/auto', { input: 5 }, 'fast') },
    ])
    expect(usd(cost.usd)).toBe(10)
    expect(cost.unpriced).toEqual([])
    expect(cost.billedBy).toEqual(['OpenRouter'])
    // A routed model that used nothing bills nothing.
    expect(sessionCost([{ provider: 'codex', bucket: bucket('openrouter/auto-code', {}) }])).toEqual({ usd: 0, unpriced: [] })
  })
})
