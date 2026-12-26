/**
 * Reads billed requests out of a session's record, one JSONL line at a time, per provider: a Claude transcript (and
 * each of its subagents' transcripts, the same shape), a Codex rollout, or an agy step log. Each request comes out once
 * with its model, its variants and its tokens normalized so no count includes another (types.ts). The scan reads a
 * record forward from a byte offset over several passes; ReaderState carries what a pass needs from the ones before.
 *
 * Shapes, as each CLI wrote them on 2026-12-04:
 * - Claude: an `assistant` line per content block, every block of a message repeating its `message.id` and the same
 *   `message.usage`. Repeats are adjacent, possibly split across two passes, so the last key read is carried. Most of
 *   a transcript's bytes are lines with no usage at all (tool results, user turns), skipped before parsing. A forked
 *   transcript starts with its parent's lines, under the parent's `sessionId`; a subagent's transcript carries its
 *   parent session's `sessionId` throughout. So a line is the session's own when its `sessionId` is the session's
 *   native ref (or it has none): a fork is not charged for its parent's conversation, and a subagent's work is its
 *   parent's.
 * - Codex: a `token_usage_record` line per model response, keyed by `response_id` and naming its `thread_id`, without
 *   the model: that comes from the latest line before it naming one (`turn_context`, `thread_settings_applied`,
 *   `world_state`). Each response is written once, so no key is carried across passes. A rollout's first
 *   `session_meta` names its own thread; a forked or spawned rollout may go on with its parent's `session_meta` and
 *   items, so only records of its own thread count. Rollouts from Codex builds that did not write those records
 *   (builds from before September 2026, and some since) carry usage only in `token_count` events; see the reader's
 *   codex method.
 * - agy: one line per model step with its tokens, keyed by `step_index`.
 */
import { isRecord } from '../../shared/guards'
import { UNKNOWN_MODEL } from '../../shared/outside'
import type { CliProvider } from '../../shared/types'
import { parseJsonObject } from '../jsonl'
import { SYNTHETIC_MODEL } from '../providers/claude/history'
import { THOUGHT_LEVEL_SUFFIX } from '../providers/gemini/transcript'
import { hasTokens, LONG_PROMPT_ABOVE, NO_TOKENS, type Tokens, type UsageBucket, type UsageEntry, type Variant, variantKey } from './types'

/**
 * What one pass over a record hands the next, persisted as JSON beside the record's offset. A read from the start of
 * the file begins with none.
 */
export interface ReaderState {
  copilot?: import('./copilot').CopilotReaderState
  /**
   * Claude and agy: the last request key read (a message id, a step index), so a repeat of it just past the pass boundary
   * is not counted again.
   */
  lastKey?: string
  /** Codex, read from `token_count` events: the last running total seen, so a repeat that adds nothing is skipped;
   *  absent until the rollout's first event. */
  lastTotal?: number
  /** Codex: the model the latest line naming one named, for the requests after it. A request with none before it is
   *  filed under UNKNOWN_MODEL: listed as unpriced, never dropped. */
  model?: string
  /** Codex: the thread runs in fast mode (service tier `priority` or `fast`), billed as variant `fast`. */
  fast?: boolean
  /** Codex: a `token_usage_record` (of any thread) has been read in this rollout; its `token_count` events are no longer
   *  counted. */
  records?: boolean
  /** Codex: the rollout's own thread, named by its first `session_meta`; a record naming another thread is not counted. */
  thread?: string
  /** Codex: that first `session_meta` names a parent thread (a subagent or fork), the rollouts that open on a carried total. */
  spawned?: boolean
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const obj = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {})

/** A request's prompt size: every input category. For Codex that is its raw `input_tokens` again (the reader split
 *  the cached reads and writes out of it). */
const promptTokens = (t: Tokens): number => t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h

/** Inside a JSON string the quotes are escaped, so only a real `usage` key matches. */
const USAGE_KEY = '"usage"'

/**
 * Turns a record's lines into billed requests. Lines that are not JSON, or carry no usage, are skipped. A request seen
 * twice in one pass, or repeated across the boundary from the pass before, is returned once. One reader serves one
 * pass: its entries and state are read once at the end and the reader is dropped.
 */
export class UsageLineReader {
  private readonly read: (line: Record<string, unknown>) => void
  private readonly found: UsageEntry[] = []
  private readonly keys = new Set<string>()
  private readonly current: ReaderState

  /**
   * `nativeRef`: the session whose record (or subagent record) this is. A Claude line carrying another `sessionId` (a
   * fork's inherited parent lines) is not counted; absent, every line is.
   */
  constructor(
    private readonly provider: CliProvider,
    state: ReaderState = {},
    private readonly nativeRef?: string,
  ) {
    // The reader mutates its state as it reads; the caller's copy stays as it was.
    this.current = { ...state }
    const readers: Record<CliProvider, (line: Record<string, unknown>) => void> = {
      claude: (l) => this.claude(l),
      codex: (l) => this.codex(l),
      copilot: () => {}, // Context size does not measure billed usage.
      gemini: (l) => this.gemini(l),
    }
    this.read = readers[provider]
  }

  /** One complete JSONL line. A Claude line without a `usage` key is passed over unparsed. */
  feed(text: string): void {
    if (this.provider === 'claude' && !text.includes(USAGE_KEY)) return
    const line = parseJsonObject<unknown>(text)
    if (isRecord(line)) this.read(line)
  }

  entries(): readonly UsageEntry[] {
    return this.found
  }

  state(): ReaderState {
    return this.current
  }

  /** Keeps a request unless its key was already read in this pass or is the last one the pass before read, tagged
   *  `long` when its prompt is past the provider's LONG_PROMPT_ABOVE. */
  private add(key: string, model: string, variants: Variant[], tokens: Tokens): void {
    if (!hasTokens(tokens) || this.keys.has(key) || key === this.current.lastKey) return
    this.keys.add(key)
    const above = LONG_PROMPT_ABOVE[this.provider]
    if (above !== null && promptTokens(tokens) > above) variants.push('long')
    this.found.push({ key, model, variants, tokens })
  }

  /**
   * An `assistant` line's `message.usage`, keyed by `message.id` (its `requestId` when it has none). `<synthetic>` is
   * Claude Code's own placeholder message, not a request. Without the `cache_creation` breakdown every cache write is
   * a 5-minute one, the API's default. `speed: "fast"` is fast mode; `inference_geo: "us"` is US-only inference. A
   * line under another session's `sessionId` is that session's (a fork's inherited history) and is passed over whole.
   */
  private claude(line: Record<string, unknown>): void {
    if (this.nativeRef !== undefined && typeof line.sessionId === 'string' && line.sessionId !== this.nativeRef) return
    const message = obj(line.message)
    const usage = message.usage
    const model = str(message.model)
    const key = str(message.id) ?? str(line.requestId)
    if (line.type !== 'assistant' || !isRecord(usage) || !model || model === SYNTHETIC_MODEL || !key) return
    const breakdown = isRecord(usage.cache_creation) ? usage.cache_creation : null
    const tokens: Tokens = {
      input: num(usage.input_tokens),
      cacheWrite5m: breakdown ? num(breakdown.ephemeral_5m_input_tokens) : num(usage.cache_creation_input_tokens),
      cacheWrite1h: breakdown ? num(breakdown.ephemeral_1h_input_tokens) : 0,
      cacheRead: num(usage.cache_read_input_tokens),
      output: num(usage.output_tokens),
      webSearches: num(obj(usage.server_tool_use).web_search_requests),
    }
    const variants: Variant[] = []
    if (usage.speed === 'fast') variants.push('fast')
    if (usage.inference_geo === 'us') variants.push('us')
    this.add(key, model, variants, tokens)
    this.current.lastKey = key
  }

  /**
   * A rollout's lines. The model and service tier come from the settings lines; a `token_usage_record` is one model
   * response. Codex counts cached reads and cache writes inside `input_tokens` (total_tokens = input + output), so the
   * uncached input is what is left after both; reasoning is inside `output_tokens` and is not added again.
   *
   * The service tier a `thread_settings_applied` names sets fast mode; `service_tier: null` clears it (fast off), and
   * an absent tier leaves it as it was. A record naming a `thread_id` other than the rollout's own (its first
   * `session_meta`'s `id`, carried in ReaderState.thread) is a parent's replayed into a fork and is not counted; with
   * no `session_meta` read, or no `thread_id` on the record, the record counts.
   *
   * Rollouts from before Codex wrote `token_usage_record` have only `token_count` events, each with the last response's
   * usage (`info.last_token_usage`, the same fields) and the thread's running total. Codex sometimes emits one again
   * with nothing new, so an event counts only when the running total moved. A thread that began before the change and
   * went on after it has both: the events before a rollout's first record are responses no record covers, and the
   * events after it repeat the records beside them. So the events count until the first record and never after; the
   * switch is carried in ReaderState.records, and set by any record, one naming another thread included: a record
   * replayed from a parent shows this Codex writes them, so the events beside it repeat records too. A rollout can open
   * on an event repeating the previous thread's last response, its running total carried over (some subagent rollouts
   * do): so the first event a fresh rollout reads (no ReaderState.lastTotal yet) counts only when its running total is
   * its own response's total, the thread's first; otherwise it only sets lastTotal, and the events after it count.
   */
  private codex(line: Record<string, unknown>): void {
    const payload = obj(line.payload)
    if (line.type === 'session_meta') {
      if (this.current.thread === undefined) this.current.spawned = str(payload.parent_thread_id) !== undefined
      this.current.thread ??= str(payload.id)
    } else if (line.type === 'turn_context') {
      this.current.model = str(payload.model) ?? this.current.model
    } else if (line.type === 'world_state') {
      this.current.model = str(obj(obj(payload.state).collaboration_mode).model) ?? this.current.model
    } else if (line.type === 'event_msg' && payload.type === 'thread_settings_applied') {
      const settings = obj(payload.thread_settings)
      this.current.model = str(settings.model) ?? this.current.model
      const tier = settings.service_tier
      if (tier === null) this.current.fast = false
      else if (typeof tier === 'string') this.current.fast = tier === 'priority' || tier === 'fast'
    } else if (line.type === 'token_usage_record') {
      // Any record, a replayed parent's too, says this Codex writes them: no token_count event counts from here on.
      this.current.records = true
      const thread = str(payload.thread_id)
      if (thread && this.current.thread && thread !== this.current.thread) return
      const key = str(payload.response_id)
      if (key) this.codexEntry(key, obj(payload.usage))
    } else if (line.type === 'event_msg' && payload.type === 'token_count' && !this.current.records) {
      const info = obj(payload.info)
      const total = obj(info.total_token_usage).total_tokens
      const last = info.last_token_usage
      if (!isRecord(last) || typeof total !== 'number') return
      if (total === this.current.lastTotal) return
      const first = this.current.lastTotal === undefined
      this.current.lastTotal = total
      // A spawned rollout's first event counts only when it is its thread's first response: one whose total runs past its
      // own usage carries the thread before it over. A top-level rollout's first event always counts.
      if (first && this.current.spawned && total !== last.total_tokens) return
      // The running total only grows, so it names the event uniquely (two events at one timestamp stay two).
      this.codexEntry(`count:${total}`, last)
    }
  }

  private codexEntry(key: string, usage: Record<string, unknown>): void {
    const cached = num(usage.cached_input_tokens)
    const writes = num(usage.cache_write_input_tokens)
    const tokens: Tokens = {
      ...NO_TOKENS,
      input: Math.max(0, num(usage.input_tokens) - cached - writes),
      cacheWrite5m: writes,
      cacheRead: cached,
      output: num(usage.output_tokens),
    }
    this.add(key, this.current.model ?? UNKNOWN_MODEL, this.current.fast ? ['fast'] : [], tokens)
  }

  /** A model step with its tokens; `input_tokens` already excludes the cache reads beside it. */
  private gemini(line: Record<string, unknown>): void {
    const model = str(line.model)
    if (!model || typeof line.step_index !== 'number') return
    const tokens: Tokens = { ...NO_TOKENS, input: num(line.input_tokens), cacheRead: num(line.cache_read_tokens), output: num(line.output_tokens) }
    const key = `step:${line.step_index}`
    this.add(key, model.replace(THOUGHT_LEVEL_SUFFIX, ''), [], tokens)
    this.current.lastKey = key
  }
}

/** Entries summed by model and variant set, in first-seen order. */
export function bucketize(entries: readonly UsageEntry[]): UsageBucket[] {
  const buckets = new Map<string, UsageBucket>()
  for (const { model, variants, tokens } of entries) {
    const variant = variantKey(variants)
    const id = `${model}\u0000${variant}`
    const bucket = buckets.get(id) ?? buckets.set(id, { model, variant, tokens: { ...NO_TOKENS } }).get(id)!
    for (const k of Object.keys(tokens) as (keyof Tokens)[]) bucket.tokens[k] += tokens[k]
  }
  return [...buckets.values()]
}
