/**
 * Orbit's bundled API price table, in US dollars per million tokens, and what a record's usage costs at it. These are
 * list prices for each provider's API, standard tier: what the same work would have cost there, not what a
 * subscription billed.
 *
 * Sources read on 2026-12-04. Opus and Sonnet 5.6 rates checked on 2026-12-26.
 * - Anthropic: https://platform.claude.com/docs/en/about-claude/pricing (base, cache writes and reads; fast mode at 2x
 *   every token rate, cache writes and reads included, on the models that have it; US-only inference at 1.1x of every
 *   token category; web search at $10 per 1,000 searches).
 * - OpenAI: https://developers.openai.com/api/docs/pricing (input, cached input, cache write at the 30-minute rate of
 *   1.25x input since records do not say the retention, output; long-context rates past 272,000 input tokens; fast mode,
 *   formerly priority processing, at 2x every rate).
 * - Google: https://ai.google.dev/gemini-api/docs/pricing (agy's `-high`/`-low` are thinking levels at one price; output
 *   includes thinking; no cache write and no long-context tier).
 *
 * A model the table does not name has no price: its tokens are left out of the dollars and the model is listed as
 * unpriced, never guessed (`codex-auto-review` has no published price, so it stays out).
 */
import type { SessionCost } from '../../shared/cost'
import { modelRoute } from '../../shared/models'
import { OPENROUTER_NAME } from '../../shared/openrouter'
import type { CliProvider } from '../../shared/types'
import { hasTokens, type Tokens, type UsageBucket, type Variant } from './types'

/** USD per million tokens by category. null: the model has no such category (nothing is billed for it by that name). */
interface Rates {
  input: number
  cacheWrite5m: number | null
  cacheWrite1h: number | null
  cacheRead: number
  output: number
}

interface ModelPrice {
  base: Rates
  /** The rates of a request tagged `long` (its prompt past LONG_PROMPT_ABOVE). Without them the model has no
   *  long-context tier and a `long` bucket prices at base. */
  long?: Rates
  /** Fast mode's multiplier on every token rate (variant `fast`); without it a `fast` bucket cannot be priced. */
  fast?: number
  /** US-only inference's multiplier on every token rate (variant `us`); without it a `us` bucket cannot be priced. */
  us?: number
  /** USD per server-side web search (Anthropic's web search tool), outside every multiplier. */
  webSearch?: number
}

const rates = (input: number, cacheWrite5m: number | null, cacheWrite1h: number | null, cacheRead: number, output: number): Rates => ({
  input,
  cacheWrite5m,
  cacheWrite1h,
  cacheRead,
  output,
})

/** $10 per 1,000 searches. */
const ANTHROPIC_WEB_SEARCH = 10 / 1000
/** Fast mode, Anthropic's and OpenAI's alike: twice every token rate. */
const FAST = 2
/** Anthropic's US-only inference. */
const US = 1.1

/** An Anthropic row as the pricing page's table lays it out: input, 5m write, 1h write, cache read, output, then fast
 *  mode (FAST) on the models that have it and long-context rates on the one that does. */
const anthropic = (input: number, write5m: number, write1h: number, read: number, output: number, extra: Pick<ModelPrice, 'fast' | 'long'> = {}): ModelPrice => ({
  base: rates(input, write5m, write1h, read, output),
  us: US,
  webSearch: ANTHROPIC_WEB_SEARCH,
  ...extra,
})

/** An OpenAI row: input, cached input (a cache read), output, then the long-context input, cached input and output.
 *  A cache write is 1.25x the input rate in either tier; OpenAI has one write tier, so the reader files writes as 5m.
 *  Every OpenAI model has fast mode. */
const openai = (input: number, read: number, output: number, longInput: number, longRead: number, longOutput: number): ModelPrice => ({
  base: rates(input, input * 1.25, null, read, output),
  long: rates(longInput, longInput * 1.25, null, longRead, longOutput),
  fast: FAST,
})

/** A Google row: input, cached input (a cache read), output; no cache write tier. */
const google = (input: number, read: number, output: number): ModelPrice => ({ base: rates(input, null, null, read, output) })

const OPUS_5_5_AND_5_6 = anthropic(4, 5, 8, 0.2, 20, { fast: FAST })
const SONNET_5_5_AND_5_6 = anthropic(2, 2.5, 4, 0.1, 10)
const OPUS_4 = anthropic(5, 6.25, 10, 0.5, 25)
const SONNET_4 = anthropic(3, 3.75, 6, 0.3, 15)

/** Each provider's models by normalized id (normalizeModel). Adding a model is one line. */
const PRICES: Record<CliProvider, Record<string, ModelPrice>> = {
  claude: {
    'claude-fable-5-2': anthropic(8, 10, 16, 0.2, 40, { fast: FAST }),
    'claude-fable-5-1': anthropic(10, 12.5, 20, 0.25, 50),
    'claude-fable-5': anthropic(10, 12.5, 20, 1, 50),
    'claude-opus-5-6': OPUS_5_5_AND_5_6,
    'claude-opus-5-5': OPUS_5_5_AND_5_6,
    'claude-opus-5': anthropic(5, 6.25, 10, 0.5, 25, { fast: FAST }),
    'claude-opus-4-8': OPUS_4,
    'claude-opus-4-7': OPUS_4,
    'claude-opus-4-6': OPUS_4,
    'claude-opus-4-5': OPUS_4,
    'claude-sonnet-5-6': SONNET_5_5_AND_5_6,
    'claude-sonnet-5-5': SONNET_5_5_AND_5_6,
    'claude-sonnet-5': anthropic(2, 2.5, 4, 0.2, 10),
    'claude-sonnet-4-6': SONNET_4,
    'claude-sonnet-4-5': SONNET_4,
    'claude-haiku-5-5': anthropic(0.1, 0.125, 0.2, 0.01, 0.5, { long: rates(0.5, 0.625, 1, 0.05, 2.5) }),
    'claude-haiku-4-5': anthropic(1, 1.25, 2, 0.1, 5),
  },
  codex: {
    // https://developers.openai.com/api/docs/models/gpt-6.3-astra (2026-12-14).
    'gpt-6.3-astra': openai(8, 0.4, 40, 16, 0.8, 60),
    'gpt-6.2-astra': openai(8, 0.4, 40, 16, 0.8, 60),
    'gpt-6.2-sol': openai(2, 0.1, 10, 4, 0.2, 15),
    'gpt-6.1-sol': openai(2, 0.1, 10, 4, 0.2, 15),
    'gpt-6.1-terra': openai(1, 0.05, 5, 2, 0.1, 7.5),
    'gpt-6-astra': openai(10, 1, 50, 20, 2, 75),
    'gpt-5.6-sol': openai(5, 0.5, 30, 10, 1, 45),
  },
  copilot: {},
  gemini: {
    'gemini-4-hydrogen': google(1.5, 0.075, 7.5),
  },
}

/**
 * A model id as the table keys it: lowercased, without a provider prefix (`anthropic/`, `openai/`), a bracketed suffix
 * (`[1m]`), or a date (`-20261101`, `@20261101`); a Claude id with dots in its version (`claude-opus-5.5`) takes
 * dashes, as Anthropic's own ids do. OpenAI ids keep their dots (`gpt-6.1-sol`).
 */
export function normalizeModel(model: string): string {
  let id = model.trim().toLowerCase()
  id = id.slice(id.lastIndexOf('/') + 1)
  id = id.replace(/\[[^\]]*\]$/, '').replace(/[-@]\d{8}$/, '')
  return id.startsWith('claude-') ? id.replace(/\./g, '-') : id
}

/** The table's own entry for a model, never an inherited property: an id like `constructor` is unpriced, not a crash. */
const priceOf = (provider: CliProvider, model: string): ModelPrice | undefined => {
  const table = PRICES[provider]
  const id = normalizeModel(model)
  return Object.hasOwn(table, id) ? table[id] : undefined
}

/** The base input/output rates for the lead's worker choices, when known. */
export const standardRates = (provider: CliProvider, model: string) => priceOf(provider, model)?.base

const TOKEN_RATES: readonly (keyof Rates)[] = ['input', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead', 'output']

/** USD for one rate set's tokens; null when tokens fall in a category the rates do not have. */
function tokenCost(tokens: Tokens, r: Rates): number | null {
  let usd = 0
  for (const category of TOKEN_RATES) {
    const count = tokens[category]
    if (!count) continue
    const rate = r[category]
    if (rate === null) return null
    usd += (count * rate) / 1_000_000
  }
  return usd
}

/**
 * What a bucket cost in US dollars, or null when the table cannot price it: the model is not in the table, or the
 * bucket carries a variant or a token category the model has no rate for (fast mode on a model without it, a cache
 * write on a model without a write tier). `long` picks the long-context rates (base on a model without them); `fast`
 * and `us` multiply every token category on top, so fast and long together are the long rates doubled. Web searches
 * are a per-search fee outside every multiplier.
 */
export function priceBucket(provider: CliProvider, bucket: UsageBucket): number | null {
  const price = priceOf(provider, bucket.model)
  if (!price) return null
  let r = price.base
  let multiplier = 1
  for (const variant of bucket.variant ? bucket.variant.split(',') : []) {
    if (variant === 'long') {
      r = price.long ?? price.base
      continue
    }
    const m = variant === 'fast' || variant === 'us' ? price[variant] : undefined
    if (m === undefined) return null
    multiplier *= m
  }
  const tokens = tokenCost(bucket.tokens, r)
  if (tokens === null) return null
  const searches = bucket.tokens.webSearches
  if (searches && price.webSearch === undefined) return null
  return tokens * multiplier + searches * (price.webSearch ?? 0)
}

const MODE_NAME: Record<Variant, string> = { fast: 'fast mode', us: 'US inference', long: 'long context' }

/** The model alone when the table has no price for it, else the model with the modes of this bucket it cannot price. */
function unpricedName(provider: CliProvider, bucket: UsageBucket): string {
  if (priceBucket(provider, { ...bucket, variant: '' }) === null) return bucket.model
  const modes = (bucket.variant.split(',') as Variant[]).filter((v) => priceBucket(provider, { ...bucket, variant: v }) === null)
  return modes.length ? `${bucket.model} (${modes.map((v) => MODE_NAME[v]).join(', ')})` : bucket.model
}

/**
 * A session's cost over its records' buckets: dollars over every bucket the table prices, the hosts that bill a
 * bucket's work themselves (an `openrouter/` model: SessionCost.billedBy), and what it could not price (with any tokens
 * at all), sorted: a model by its name, or, when only a mode of it has no price, by its name and that
 * mode ("claude-opus-4-6 (fast mode)"), so a model whose other work is counted is not read as left out whole. Whether
 * the records are all read (SessionCost.partial) is the store's to say, from their scans.
 */
export function sessionCost(rows: readonly { provider: CliProvider; bucket: UsageBucket }[]): Omit<SessionCost, 'partial'> {
  let usd = 0
  const unpriced = new Set<string>()
  const billedBy = new Set<string>()
  for (const { provider, bucket } of rows) {
    if (!hasTokens(bucket.tokens)) continue
    // OpenRouter's router models bill whichever model each request went to, at OpenRouter's price: never guessed here.
    if (modelRoute(bucket.model, provider) === 'openrouter') {
      billedBy.add(OPENROUTER_NAME)
      continue
    }
    const price = priceBucket(provider, bucket)
    if (price === null) unpriced.add(unpricedName(provider, bucket))
    else usd += price
  }
  return { usd, unpriced: [...unpriced].sort(), ...(billedBy.size ? { billedBy: [...billedBy].sort() } : {}) }
}
