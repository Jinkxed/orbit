import type { CliProvider } from '../../shared/types'

/**
 * Token counts in the units each provider bills, normalized so no count includes another: `input` is uncached input
 * only (Codex reports input with its cached part inside; the reader takes that part out), `output` includes reasoning
 * or thinking tokens (every provider bills them as output).
 */
export interface Tokens {
  input: number
  /** Written to a 5-minute prompt cache (Anthropic), or to the provider's only cache write tier. */
  cacheWrite5m: number
  /** Written to a 1-hour prompt cache (Anthropic only). */
  cacheWrite1h: number
  cacheRead: number
  output: number
  /** Server-side web searches billed per search (Anthropic's web search tool). */
  webSearches: number
}

/**
 * How a request was billed beyond its model, as far as the record says. `fast`: fast mode (Anthropic usage.speed
 * "fast", Codex service tier "priority" or "fast"); `us`: US-only inference (Anthropic inference_geo "us"); `long`: a
 * prompt past the provider's LONG_PROMPT_ABOVE. The record says only which; what each costs is the price table's.
 */
export type Variant = 'fast' | 'us' | 'long'

/**
 * The prompt size past which a request is tagged `long`, per provider and not per model, so a request is tagged by the
 * record alone and a stored bucket can be priced again by a later table: a model with no long-context tier prices its
 * `long` buckets at base. Claude: input, cache reads and cache writes over 100,000 (Claude Haiku 5.5's tier). Codex:
 * raw `input_tokens` (cached included) over 272,000 (OpenAI's tier). agy: none.
 */
export const LONG_PROMPT_ABOVE: Record<CliProvider, number | null> = { claude: 100_000, codex: 272_000, gemini: null, copilot: null }

/** One billed request read from a record. */
export interface UsageEntry {
  /** What makes the request unique within its record (a message, response or step id), to count it once. */
  key: string
  /** The model as the record names it, without a thinking-level suffix (agy's `-high`/`-low`). */
  model: string
  variants: Variant[]
  tokens: Tokens
}

/** A record's requests summed by model and variant set: what the store keeps and the price table prices. */
export interface UsageBucket {
  model: string
  /** The variants sorted and joined with commas ('' when none): the bucket's key beside the model. */
  variant: string
  tokens: Tokens
}

export const NO_TOKENS: Tokens = { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, webSearches: 0 }

/** Any count above zero: a request or bucket with none billed nothing. */
export const hasTokens = (t: Tokens): boolean => Object.values(t).some((n) => n > 0)

/** The key a set of variants is stored under: deduplicated and sorted, so the order they were read in never matters. */
export const variantKey = (variants: readonly Variant[]): string => [...new Set(variants)].sort().join(',')
