import type { ModelInfo } from './models'

/*
 * OpenRouter (TOOL-410): its two router models, Auto and Auto Code, run as Codex sessions whose thread is given a model
 * provider pointed at OpenRouter's Responses endpoint. The session stays a Codex session (provider 'codex'); the model's
 * route says it bills OpenRouter, and Codex cannot move a thread between providers, so a session never switches route.
 */

/** The route a model takes to its host when that is not its provider's own: OpenRouter's, for now the only one. */
export type ModelRoute = 'openrouter'

/** OpenRouter's name, as Settings, pickers and cost lines say it. */
export const OPENROUTER_NAME = 'OpenRouter'

/**
 * OpenRouter's two router models: Auto Code (tuned for coding agents) and Auto (mixed work). Each picks its model and
 * reasoning effort per request, so neither takes an effort from Orbit (efforts: none) nor a fast mode. Labels say
 * OpenRouter so a picker row reads on its own.
 */
export const OPENROUTER_MODELS: readonly ModelInfo[] = [
  { id: 'openrouter/auto-code', provider: 'codex', label: 'OpenRouter Auto Code', route: 'openrouter', efforts: [] },
  { id: 'openrouter/auto', provider: 'codex', label: 'OpenRouter Auto', route: 'openrouter', efforts: [] },
]

/** Whether a model id is one of OpenRouter's (its `openrouter/` prefix, as OpenRouter names its own models). */
export const isOpenRouterModel = (id: string | null | undefined): boolean => typeof id === 'string' && id.startsWith('openrouter/')

/** The setting behind OpenRouter's Show in Settings > Providers: on unless turned off (onUnlessOff). */
export const OPENROUTER_SHOWN_KEY = 'openrouter.shown'

/** The shell's variable Orbit falls back to when no key is saved, and the one Codex reads a shell key from. */
export const OPENROUTER_ENV_KEY = 'OPENROUTER_API_KEY'

/** What a pasted key that is not one hears; nothing is saved or sent. */
export const NOT_AN_OPENROUTER_KEY = 'That is not an OpenRouter key: they start with sk-or-'

/** Where an OpenRouter key is made. */
export const OPENROUTER_KEYS_URL = 'https://openrouter.ai/keys'

/** Where Auto Code's and Auto's cost tier and allowed models are set, for every request the key makes. */
export const OPENROUTER_ROUTING_URL = 'https://openrouter.ai/settings/routing'

/** What an OpenRouter key looks like (`sk-or-v1-` and hex, as OpenRouter issues them); anything else is refused unsaved. */
export const OPENROUTER_KEY_PATTERN = /^sk-or-[A-Za-z0-9_-]{8,200}$/

/** What a pasted key from another provider hears (OpenAI's and Anthropic's start sk- too); nothing is saved or sent. */
export const ANOTHER_PROVIDERS_KEY = "That is another provider's key: OpenRouter's start with sk-or-"

/** What a paste holding an OpenRouter key cut short (or with characters keys never have) hears; nothing is saved or sent. */
export const NOT_A_WHOLE_KEY = 'That OpenRouter key is not whole: copy it again from openrouter.ai/keys'

/** What a paste holding more than one OpenRouter key hears; nothing is saved or sent. */
export const MORE_THAN_ONE_KEY = 'That holds more than one OpenRouter key: paste just one'

/** An OpenRouter key standing alone in text: nothing of a key's own characters right before or after it. */
const KEY_IN_TEXT = /(?<![\w-])sk-or-[\w-]{8,200}(?![\w-])/g

/**
 * The OpenRouter key in what was pasted, however it came: alone, or as copied with what surrounds it (quotes, an
 * `OPENROUTER_API_KEY=` or `export` line from a .env, `Bearer `, a trailing comment). Throws a message that never
 * repeats what was pasted: more than one key, a key cut short, another provider's sk- key, or no key at all.
 */
export function keyFromPaste(pasted: string): string {
  const found = new Set(pasted.match(KEY_IN_TEXT) ?? [])
  if (found.size === 1) return [...found][0]!
  if (found.size > 1) throw new Error(MORE_THAN_ONE_KEY)
  if (/(?<![\w-])sk-or-/.test(pasted)) throw new Error(NOT_A_WHOLE_KEY)
  throw new Error(/(?<![\w-])sk-/.test(pasted) ? ANOTHER_PROVIDERS_KEY : NOT_AN_OPENROUTER_KEY)
}

/** Where Orbit's OpenRouter key comes from: the one saved in Settings (macOS Keychain), else OPENROUTER_API_KEY from the shell. */
export type OpenRouterKeySource = 'keychain' | 'shell'

/** The key's spend as OpenRouter reports it (GET /api/v1/key), in US dollars. */
export interface OpenRouterUsage {
  /** The key's name on OpenRouter, when it has one. */
  label: string | null
  /** All-time spend on the key. */
  total: number
  /** Spend today, this week and this month (UTC), as OpenRouter counts them. */
  daily: number
  weekly: number
  monthly: number
  /** The key's spending limit, and what is left of it; null when the key has none. */
  limit: number | null
  remaining: number | null
}

/** Where OpenRouter stands for Settings > Providers and the pickers. */
export interface OpenRouterStatus {
  /** Where the key comes from; null when Orbit has none, so OpenRouter's models are not offered. */
  source: OpenRouterKeySource | null
  /** The key's spend, when it was read; null before the read, without a key, or when the read failed. */
  usage: OpenRouterUsage | null
  /** Why the last read failed ("This key is not valid"), or null. */
  error: string | null
}

/** No key, nothing read. */
export const NO_OPENROUTER: OpenRouterStatus = { source: null, usage: null, error: null }

/** Whether OpenRouter's models are offered: Orbit has a key and Chad has not hidden OpenRouter. */
export const openRouterOffered = (status: OpenRouterStatus | null, hidden: boolean): boolean => !hidden && status?.source != null
