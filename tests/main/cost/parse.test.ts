import { afterEach, describe, expect, it, vi } from 'vitest'
import { bucketize, type ReaderState, UsageLineReader } from '../../../src/main/cost/parse'
import { NO_TOKENS, type UsageEntry } from '../../../src/main/cost/types'
import { UNKNOWN_MODEL } from '../../../src/shared/outside'
import type { CliProvider } from '../../../src/shared/types'

/** Synthetic record lines in each provider's shape; every id is made up. */
const read = (provider: CliProvider, lines: unknown[], state?: ReaderState, nativeRef?: string): UsageLineReader => {
  const reader = new UsageLineReader(provider, state, nativeRef)
  for (const line of lines) reader.feed(typeof line === 'string' ? line : JSON.stringify(line))
  return reader
}

const claudeLine = (id: string, usage: Record<string, unknown>, model = 'claude-opus-5-5'): unknown => ({
  type: 'assistant',
  requestId: `req_${id}`,
  message: { id: `msg_${id}`, model, usage },
})

const claudeUsage = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  input_tokens: 2,
  cache_creation_input_tokens: 900,
  cache_read_input_tokens: 300,
  output_tokens: 40,
  cache_creation: { ephemeral_1h_input_tokens: 700, ephemeral_5m_input_tokens: 200 },
  server_tool_use: { web_search_requests: 0 },
  service_tier: 'standard',
  inference_geo: 'global',
  ...extra,
})

describe('Claude records', () => {
  it('counts a message once across its content-block lines and splits cache writes by duration', () => {
    const line = claudeLine('a1', claudeUsage())
    const entries = read('claude', [line, line, line]).entries()
    expect(entries).toEqual<UsageEntry[]>([
      {
        key: 'msg_a1',
        model: 'claude-opus-5-5',
        variants: [],
        tokens: { input: 2, cacheWrite5m: 200, cacheWrite1h: 700, cacheRead: 300, output: 40, webSearches: 0 },
      },
    ])
  })

  it('does not count a message again when its repeats straddle two reads', () => {
    const first = read('claude', [claudeLine('a1', claudeUsage())])
    expect(first.entries()).toHaveLength(1)
    expect(first.state().lastKey).toBe('msg_a1')
    const second = read('claude', [claudeLine('a1', claudeUsage()), claudeLine('b2', claudeUsage())], first.state())
    expect(second.entries().map((e) => e.key)).toEqual(['msg_b2'])
  })

  it('treats cache writes as 5-minute ones when the breakdown is absent', () => {
    const usage = claudeUsage()
    delete usage.cache_creation
    const [entry] = read('claude', [claudeLine('a1', usage)]).entries()
    expect(entry.tokens).toMatchObject({ cacheWrite5m: 900, cacheWrite1h: 0 })
  })

  it('tags fast mode and US inference, and counts web searches', () => {
    const usage = claudeUsage({ speed: 'fast', inference_geo: 'us', server_tool_use: { web_search_requests: 3 } })
    const [entry] = read('claude', [claudeLine('a1', usage)]).entries()
    expect(entry.variants).toEqual(['fast', 'us'])
    expect(entry.tokens.webSearches).toBe(3)
  })

  it('skips synthetic messages, all-zero usage, other line types and garbage without throwing', () => {
    const zero = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 }
    const reader = read('claude', [
      claudeLine('s1', claudeUsage(), '<synthetic>'),
      claudeLine('z1', zero),
      { type: 'user', message: { id: 'msg_u1', model: 'claude-opus-5-5', usage: claudeUsage() } },
      { type: 'assistant', message: { model: 'claude-opus-5-5', usage: claudeUsage() } },
      '',
      'not json {',
      '[1,2,3]',
      'null',
      '{"type":"assistant","message":{"id":"msg_x","model":"claude-opus-5-5","usage":"oops"}}',
      claudeLine('ok', claudeUsage()),
    ])
    expect(reader.entries().map((e) => e.key)).toEqual(['msg_ok'])
  })

  it("passes over a fork's inherited lines (another session's id) and counts its own, and a subagent's (its session's id)", () => {
    const under = (sessionId: string | undefined, id: string): unknown => ({ ...(claudeLine(id, claudeUsage()) as object), ...(sessionId ? { sessionId } : {}) })
    const fork = read('claude', [under('sess-parent', 'p1'), under('sess-parent', 'p2'), under('sess-fork', 'f1'), under(undefined, 'n1')], undefined, 'sess-fork')
    expect(fork.entries().map((e) => e.key)).toEqual(['msg_f1', 'msg_n1'])
    // A subagent's transcript carries its parent session's id on every line: all of it is that session's.
    const subagent = read('claude', [under('sess-parent', 's1'), under('sess-parent', 's2')], undefined, 'sess-parent')
    expect(subagent.entries().map((e) => e.key)).toEqual(['msg_s1', 'msg_s2'])
    // No session named: every line counts.
    expect(read('claude', [under('sess-parent', 'p1'), under('sess-fork', 'f1')]).entries()).toHaveLength(2)
  })

  it('falls back to the request id when a message has no id', () => {
    const [entry] = read('claude', [{ type: 'assistant', requestId: 'req_r9', message: { model: 'claude-opus-5-5', usage: claudeUsage() } }]).entries()
    expect(entry.key).toBe('req_r9')
  })

  it('tags any request over 100,000 prompt tokens as long, whatever the model, priced or not', () => {
    // Prompt = input + cache reads + cache writes.
    const at = (input: number) => ({ input_tokens: input, cache_creation_input_tokens: 30_000, cache_read_input_tokens: 20_000, output_tokens: 10 })
    const entries = read('claude', [
      claudeLine('h1', at(50_000), 'claude-haiku-5-5'),
      claudeLine('h2', at(50_001), 'claude-haiku-5-5'),
      claudeLine('o1', at(500_000), 'claude-opus-5-5'),
      claudeLine('m1', at(50_001), 'claude-mystery-9'),
    ]).entries()
    expect(entries.map((e) => [e.key, e.variants])).toEqual([
      ['msg_h1', []],
      ['msg_h2', ['long']],
      ['msg_o1', ['long']],
      ['msg_m1', ['long']],
    ])
  })

  describe('prefilter', () => {
    afterEach(() => vi.restoreAllMocks())

    it('passes over a line without a usage key unparsed, a quoted "usage" inside a string included, and still reads a usage line', () => {
      const parse = vi.spyOn(JSON, 'parse')
      const reader = read('claude', [
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'grep "usage" src' }] } },
        { type: 'system', subtype: 'turn_duration', durationMs: 12 },
        claudeLine('a1', claudeUsage()),
      ])
      expect(parse).toHaveBeenCalledTimes(1)
      expect(reader.entries().map((e) => e.key)).toEqual(['msg_a1'])
    })

    it('does not filter Codex or agy lines', () => {
      const parse = vi.spyOn(JSON, 'parse')
      read('codex', [turnContext('gpt-6.1-sol')])
      read('gemini', [agyStep(1, 'gemini-4-hydrogen', 1, 0, 1)])
      expect(parse).toHaveBeenCalledTimes(2)
    })
  })
})

const turnContext = (model: string): unknown => ({ type: 'turn_context', payload: { model } })
const settings = (model: string, serviceTier?: string | null): unknown => ({
  type: 'event_msg',
  payload: { type: 'thread_settings_applied', thread_settings: { model, ...(serviceTier !== undefined ? { service_tier: serviceTier } : {}) } },
})
const sessionMeta = (id: string, parent?: string): unknown => ({
  type: 'session_meta',
  payload: { id, cwd: '/tmp/fixture', ...(parent ? { parent_thread_id: parent } : {}) },
})
const worldState = (model: string): unknown => ({ type: 'world_state', payload: { state: { collaboration_mode: { model } } } })
const codexUsage = (input: number, cached: number, output: number, writes = 0) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  cache_write_input_tokens: writes,
  output_tokens: output,
  reasoning_output_tokens: Math.floor(output / 2),
  total_tokens: input + output,
})
const usageRecord = (id: string, usage: ReturnType<typeof codexUsage>, thread?: string): unknown => ({
  type: 'token_usage_record',
  payload: { response_id: `resp_${id}`, turn_id: 'turn_1', ...(thread ? { thread_id: thread } : {}), usage },
})
const tokenCount = (ordinal: number, last: ReturnType<typeof codexUsage>, total: number): unknown => ({
  type: 'event_msg',
  ordinal,
  timestamp: '2026-07-01T00:00:00.000Z',
  payload: { type: 'token_count', info: { last_token_usage: last, total_token_usage: { ...last, total_tokens: total }, model_context_window: 400_000 } },
})

describe('Codex rollouts', () => {
  it('takes the cached input out of input and leaves reasoning inside output', () => {
    const entries = read('codex', [turnContext('gpt-6.2-astra'), usageRecord('r1', codexUsage(15_000, 5_000, 70))]).entries()
    expect(entries).toEqual<UsageEntry[]>([
      { key: 'resp_r1', model: 'gpt-6.2-astra', variants: [], tokens: { ...NO_TOKENS, input: 10_000, cacheRead: 5_000, output: 70 } },
    ])
  })

  it('takes cache writes out of input too, filed as the one write tier', () => {
    const [entry] = read('codex', [turnContext('gpt-6.1-sol'), usageRecord('r1', codexUsage(20_000, 5_000, 10, 3_000))]).entries()
    expect(entry.tokens).toEqual({ ...NO_TOKENS, input: 12_000, cacheRead: 5_000, cacheWrite5m: 3_000, output: 10 })
  })

  it('names each response with the latest model named before it, from any of the three settings lines', () => {
    const entries = read('codex', [
      turnContext('gpt-6.2-astra'),
      usageRecord('r1', codexUsage(100, 0, 1)),
      settings('gpt-6.1-sol', 'default'),
      usageRecord('r2', codexUsage(100, 0, 1)),
      worldState('gpt-6.1-terra'),
      usageRecord('r3', codexUsage(100, 0, 1)),
    ]).entries()
    expect(entries.map((e) => e.model)).toEqual(['gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6.1-terra'])
  })

  it('carries the model into a read that resumes mid-file', () => {
    const first = read('codex', [turnContext('gpt-6.1-sol')])
    expect(first.state().model).toBe('gpt-6.1-sol')
    const [entry] = read('codex', [usageRecord('r1', codexUsage(100, 0, 1))], first.state()).entries()
    expect(entry.model).toBe('gpt-6.1-sol')
  })

  it('files a response with no model named before it as unknown, not dropped', () => {
    const [entry] = read('codex', [usageRecord('r1', codexUsage(100, 0, 1))]).entries()
    expect(entry.model).toBe(UNKNOWN_MODEL)
  })

  it('tags responses in a fast-mode thread (service tier priority or fast) as fast until the tier changes back, across reads', () => {
    const first = read('codex', [settings('gpt-6.2-astra', 'priority'), usageRecord('r1', codexUsage(100, 0, 1))])
    expect(first.entries()[0].variants).toEqual(['fast'])
    const second = read('codex', [usageRecord('r2', codexUsage(100, 0, 1)), settings('gpt-6.2-astra', 'default'), usageRecord('r3', codexUsage(100, 0, 1))], first.state())
    expect(second.entries().map((e) => e.variants)).toEqual([['fast'], []])
    expect(read('codex', [settings('gpt-6.2-astra', 'fast'), usageRecord('r4', codexUsage(100, 0, 1))]).entries()[0].variants).toEqual(['fast'])
  })

  it('turns fast mode off when the service tier is cleared (null), and leaves it on when the tier is absent', () => {
    const entries = read('codex', [
      settings('gpt-6.2-astra', 'priority'),
      settings('gpt-6.2-astra'),
      usageRecord('r1', codexUsage(100, 0, 1)),
      settings('gpt-6.2-astra', null),
      usageRecord('r2', codexUsage(100, 0, 1)),
    ]).entries()
    expect(entries.map((e) => e.variants)).toEqual([['fast'], []])
  })

  it("counts only the records of the rollout's own thread, named by its first session_meta, across reads", () => {
    const first = read('codex', [
      sessionMeta('thr_own'),
      // A forked rollout goes on with its parent's session_meta and replayed records.
      sessionMeta('thr_parent'),
      turnContext('gpt-6.1-sol'),
      usageRecord('p1', codexUsage(100, 0, 1), 'thr_parent'),
      // A replayed record is not this rollout's, but it shows this Codex writes records: the event beside it repeats one.
      tokenCount(1, codexUsage(200, 0, 2), 202),
      usageRecord('o1', codexUsage(300, 0, 3), 'thr_own'),
      usageRecord('n1', codexUsage(400, 0, 4)),
    ])
    expect(first.entries().map((e) => e.key)).toEqual(['resp_o1', 'resp_n1'])
    expect(first.state().thread).toBe('thr_own')
    const second = read('codex', [usageRecord('p2', codexUsage(100, 0, 1), 'thr_parent'), usageRecord('o2', codexUsage(500, 0, 5), 'thr_own')], first.state())
    expect(second.entries().map((e) => e.key)).toEqual(['resp_o2'])
  })

  it("counts nothing of a replayed parent's record and its token_count event when the two land in different reads", () => {
    const first = read('codex', [sessionMeta('thr_own'), sessionMeta('thr_parent'), turnContext('gpt-6.1-sol'), usageRecord('p1', codexUsage(100, 0, 1), 'thr_parent')])
    expect(first.entries()).toEqual([])
    expect(first.state().records).toBe(true)
    // The event repeating that record, its thread's first response (total equal to its own), opens the next read.
    const second = read('codex', [tokenCount(1, codexUsage(100, 0, 1), 101)], first.state())
    expect(second.entries()).toEqual([])
  })

  it('counts every record when no session_meta was read', () => {
    const entries = read('codex', [usageRecord('a1', codexUsage(100, 0, 1), 'thr_a'), usageRecord('b1', codexUsage(100, 0, 1), 'thr_b')]).entries()
    expect(entries.map((e) => e.key)).toEqual(['resp_a1', 'resp_b1'])
  })

  it('tags a response over 272,000 input tokens (cached and writes included) as long, whatever the model', () => {
    const entries = read('codex', [
      turnContext('gpt-6.1-sol'),
      usageRecord('r1', codexUsage(272_000, 200_000, 1, 2_000)),
      usageRecord('r2', codexUsage(272_001, 200_000, 1, 2_000)),
      turnContext('codex-auto-review'),
      usageRecord('r3', codexUsage(900_000, 0, 1)),
    ]).entries()
    expect(entries.map((e) => e.variants)).toEqual([[], ['long'], ['long']])
  })

  it('counts a response id once within a read, carrying no key into the next', () => {
    const first = read('codex', [turnContext('gpt-6.1-sol'), usageRecord('r1', codexUsage(100, 0, 1)), usageRecord('r1', codexUsage(100, 0, 1))])
    expect(first.entries().map((e) => e.key)).toEqual(['resp_r1'])
    expect(first.state()).toEqual({ model: 'gpt-6.1-sol', records: true })
  })

  it('reads token_count events when the rollout has no usage records, skipping repeats with an unchanged total', () => {
    const first = read('codex', [
      turnContext('gpt-5.6-sol'),
      tokenCount(4, codexUsage(1_000, 400, 50), 1_050),
      tokenCount(5, codexUsage(1_000, 400, 50), 1_050),
      { type: 'event_msg', ordinal: 6, payload: { type: 'token_count', info: null } },
      tokenCount(9, codexUsage(2_000, 1_000, 30), 3_080),
    ])
    expect(first.entries()).toEqual<UsageEntry[]>([
      { key: 'count:1050', model: 'gpt-5.6-sol', variants: [], tokens: { ...NO_TOKENS, input: 600, cacheRead: 400, output: 50 } },
      { key: 'count:3080', model: 'gpt-5.6-sol', variants: [], tokens: { ...NO_TOKENS, input: 1_000, cacheRead: 1_000, output: 30 } },
    ])
    expect(first.state().lastTotal).toBe(3_080)
    // The repeat of the last event lands in the next read.
    const second = read('codex', [tokenCount(10, codexUsage(2_000, 1_000, 30), 3_080), tokenCount(12, codexUsage(500, 0, 5), 3_585)], first.state())
    expect(second.entries().map((e) => e.key)).toEqual(['count:3585'])
  })

  it('keeps two token_count events that share a timestamp and an ordinal apart by their running totals', () => {
    const at = (last: ReturnType<typeof codexUsage>, total: number): unknown => ({
      type: 'event_msg',
      timestamp: '2026-09-01T00:00:00.000Z',
      payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total }, last_token_usage: last } },
    })
    const entries = read('codex', [turnContext('gpt-5.6-sol'), at(codexUsage(1_000, 0, 50), 1_050), at(codexUsage(2_000, 0, 30), 3_080)]).entries()
    expect(entries.map((e) => [e.key, e.tokens.output])).toEqual([['count:1050', 50], ['count:3080', 30]])
  })

  it("skips a spawned rollout's first token_count when its running total carries the thread before it over, and counts the next", () => {
    const first = read('codex', [
      sessionMeta('thr_guardian', 'thr_parent'),
      turnContext('gpt-6.1-sol'),
      // The previous thread's last response, its running total past its own 2,020: not this rollout's.
      tokenCount(1, codexUsage(2_000, 0, 20), 50_000),
    ])
    expect(first.entries()).toEqual([])
    expect(first.state().lastTotal).toBe(50_000)
    const second = read('codex', [tokenCount(2, codexUsage(1_000, 0, 10), 51_010)], first.state())
    expect(second.entries().map((e) => [e.key, e.tokens.input, e.tokens.output])).toEqual([['count:51010', 1_000, 10]])
  })

  it("counts a top-level rollout's first token_count even when its running total is past its own response", () => {
    // An earlier event that did not parse leaves the first readable one with a total past its own usage: still its own.
    const entries = read('codex', [sessionMeta('thr_top'), turnContext('gpt-5.6-sol'), tokenCount(2, codexUsage(2_000, 0, 30), 3_080)]).entries()
    expect(entries.map((e) => e.key)).toEqual(['count:3080'])
  })

  it("counts a legacy rollout's first token_count, whose running total is its own response's", () => {
    const entries = read('codex', [turnContext('gpt-5.6-sol'), tokenCount(1, codexUsage(1_000, 0, 50), 1_050), tokenCount(2, codexUsage(2_000, 0, 30), 3_080)]).entries()
    expect(entries.map((e) => e.key)).toEqual(['count:1050', 'count:3080'])
  })

  it('counts token_count events before the first usage record and none after it, across reads', () => {
    const first = read('codex', [
      turnContext('gpt-6.1-sol'),
      tokenCount(1, codexUsage(1_000, 0, 10), 1_010),
      usageRecord('r1', codexUsage(2_000, 0, 20)),
      tokenCount(3, codexUsage(2_000, 0, 20), 3_030),
    ])
    expect(first.entries().map((e) => e.key)).toEqual(['count:1010', 'resp_r1'])
    expect(first.state().records).toBe(true)
    const second = read('codex', [tokenCount(5, codexUsage(3_000, 0, 30), 6_060), usageRecord('r2', codexUsage(3_000, 0, 30))], first.state())
    expect(second.entries().map((e) => e.key)).toEqual(['resp_r2'])
  })
})

const agyStep = (step: number, model: string, input: number, cacheRead: number, output: number): unknown => ({
  step_index: step,
  source: 'MODEL',
  type: 'PLANNER_RESPONSE',
  status: 'DONE',
  model,
  input_tokens: input,
  cache_read_tokens: cacheRead,
  output_tokens: output,
})

describe('agy records', () => {
  it('reads each model step once, with the thinking level taken off the model', () => {
    const entries = read('gemini', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'hello' },
      agyStep(1, 'gemini-4-hydrogen-low', 2_000, 12_000, 70),
      agyStep(1, 'gemini-4-hydrogen-low', 2_000, 12_000, 70),
      agyStep(2, 'gemini-4-hydrogen-high', 10_000, 0, 10),
      'garbage',
    ]).entries()
    expect(entries).toEqual<UsageEntry[]>([
      { key: 'step:1', model: 'gemini-4-hydrogen', variants: [], tokens: { ...NO_TOKENS, input: 2_000, cacheRead: 12_000, output: 70 } },
      { key: 'step:2', model: 'gemini-4-hydrogen', variants: [], tokens: { ...NO_TOKENS, input: 10_000, output: 10 } },
    ])
  })

  it('does not count a step again when its repeat lands in the next read', () => {
    const first = read('gemini', [agyStep(1, 'gemini-4-hydrogen-low', 2_000, 12_000, 70)])
    expect(first.state().lastKey).toBe('step:1')
    const next = read('gemini', [agyStep(1, 'gemini-4-hydrogen-low', 2_000, 12_000, 70), agyStep(2, 'gemini-4-hydrogen-high', 10, 0, 1)], first.state())
    expect(next.entries().map((e) => e.key)).toEqual(['step:2'])
  })
})

describe('bucketize', () => {
  const entry = (key: string, model: string, variants: UsageEntry['variants'], input: number, output: number): UsageEntry => ({
    key,
    model,
    variants,
    tokens: { ...NO_TOKENS, input, output, webSearches: 1 },
  })

  it('sums tokens by model and variant set, whatever order the variants came in', () => {
    const buckets = bucketize([
      entry('a', 'claude-opus-5-5', [], 10, 1),
      entry('b', 'claude-opus-5-5', ['us', 'fast'], 20, 2),
      entry('c', 'claude-opus-5-5', [], 30, 3),
      entry('d', 'claude-opus-5-5', ['fast', 'us'], 40, 4),
      entry('e', 'claude-haiku-5-5', [], 50, 5),
    ])
    expect(buckets).toEqual([
      { model: 'claude-opus-5-5', variant: '', tokens: { ...NO_TOKENS, input: 40, output: 4, webSearches: 2 } },
      { model: 'claude-opus-5-5', variant: 'fast,us', tokens: { ...NO_TOKENS, input: 60, output: 6, webSearches: 2 } },
      { model: 'claude-haiku-5-5', variant: '', tokens: { ...NO_TOKENS, input: 50, output: 5, webSearches: 1 } },
    ])
  })

  it('does not change the shared empty token set', () => {
    bucketize([entry('a', 'm', [], 10, 1)])
    expect(NO_TOKENS).toEqual({ input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, webSearches: 0 })
  })
})
