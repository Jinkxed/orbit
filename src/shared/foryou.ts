import { agentFor, type DetectedAgents } from './agents'
import { findModel, GEMINI_FASTEST } from './models'
import { isProvider, PROVIDERS, type Provider } from './types'

/** The setting that holds the For You mode. Unset or unknown reads as the default. */
export const FOR_YOU_MODE_KEY = 'foryou.mode'
/**
 * When For You was first on (epoch ms): set the first time a turn ending is considered with the mode not off, never
 * reset. A session seen for the first time has its turns that ended since then queued; older ones are only marked.
 */
export const FOR_YOU_ENABLED_AT_KEY = 'foryou.enabled_at'
export const FOR_YOU_MODES = ['off', 'edits', 'suggests'] as const
/** Off stops queuing and batching; Edits the list applies the session's changes; Suggests only stores them for Chad. */
export type ForYouMode = (typeof FOR_YOU_MODES)[number]
export const DEFAULT_FOR_YOU_MODE: ForYouMode = 'edits'

export const isForYouMode = (value: unknown): value is ForYouMode => FOR_YOU_MODES.includes(value as ForYouMode)

/** The stored mode as a mode: the default when unset or not a mode. */
export const forYouMode = (stored: string | null): ForYouMode => (isForYouMode(stored) ? stored : DEFAULT_FOR_YOU_MODE)

/** The setting that holds the For You session's provider; unset reads as the first-run default. */
export const FOR_YOU_PROVIDER_KEY = 'foryou.provider'
/** The setting that holds the For You session's model; unset, or another provider's model, reads as the provider's default. */
export const FOR_YOU_MODEL_KEY = 'foryou.model'

/** The providers For You runs on: every one Orbit drives. */
export const FOR_YOU_PROVIDERS = PROVIDERS
export type ForYouProvider = (typeof FOR_YOU_PROVIDERS)[number]

/**
 * Each provider's default For You model and the lowest effort it accepts: `low` for Claude (through --effort), none
 * passed for Codex, whose Terra default is its lowest, and `low` for Gemini (agy's lowest thought_level; Hydrogen is
 * the only model agy offers, checked live with agy 1.5.22).
 */
export const FOR_YOU_DEFAULTS: Record<ForYouProvider, { model: string; effort?: string }> = {
  claude: { model: 'claude-haiku-5-5', effort: 'low' },
  codex: { model: 'gpt-6.1-terra' },
  gemini: GEMINI_FASTEST,
}

/** Whether a stored value names a provider For You can run on. */
export const isForYouProvider = isProvider

export interface ForYouChoice {
  /** The provider For You runs on, and its model. */
  provider: ForYouProvider
  model: string
  /** What Settings shows: the stored provider (the preferred agent when unset) and its model, kept while stale. */
  shown: { provider: ForYouProvider; model: string }
  /** A stored provider found missing, which runs on the preferred agent instead; null otherwise. */
  stale: Provider | null
}

/**
 * What the For You settings mean, for main and the Settings page alike: the provider as stored when it is one, else
 * the preferred agent, and one found missing runs on the preferred agent (agentFor). Each provider's model is the
 * stored one when it is among that provider's catalog models, else the provider's default.
 */
export function forYouChoice(stored: { provider: string | null; model: string | null }, preferred: Provider, detected: DetectedAgents | null): ForYouChoice {
  const kept = isForYouProvider(stored.provider) ? stored.provider : null
  const { agent, stale } = agentFor(kept, preferred, detected)
  const modelOf = (p: ForYouProvider) => (stored.model !== null && findModel(stored.model)?.provider === p ? stored.model : FOR_YOU_DEFAULTS[p].model)
  const shown = kept ?? preferred
  return { provider: agent, model: modelOf(agent), shown: { provider: shown, model: modelOf(shown) }, stale }
}
