import { agentFor, type DetectedAgents } from './agents'
import { availableDefault, effortAllowed, findModel, GEMINI_FASTEST } from './models'
import { AUTOMATION_PROVIDERS, type AutomationProvider, type CliProvider, isAutomationProvider, isCliProvider } from './types'

/** The setting that holds the Tasks mode. Unset or unknown reads as the default. */
export const FOR_YOU_MODE_KEY = 'foryou.mode'
/**
 * When Tasks was first on (epoch ms): set the first time a turn ending is considered with the mode not off, never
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

/** The setting that holds the Tasks session's provider; unset reads as the first-run default. */
export const FOR_YOU_PROVIDER_KEY = 'foryou.provider'
/** The setting that holds the Tasks session's model; unset, or another provider's model, reads as the provider's default. */
export const FOR_YOU_MODEL_KEY = 'foryou.model'

/** The providers that can run the tool-less Tasks session. */
export const FOR_YOU_PROVIDERS = AUTOMATION_PROVIDERS
export type ForYouProvider = AutomationProvider

/**
 * Each provider's default Tasks model and the lowest effort it accepts: `low` for Claude (through --effort), none
 * passed for Codex, whose Terra default is its lowest, and `low` for Gemini (agy's lowest thought_level; Hydrogen is
 * the only model agy offers, checked live with agy 1.5.22).
 */
export const FOR_YOU_DEFAULTS: Record<ForYouProvider, { model: string; effort?: string }> = {
  claude: { model: 'claude-haiku-5-5', effort: 'low' },
  codex: { model: 'gpt-6.1-terra' },
  gemini: GEMINI_FASTEST,
}

/**
 * The effort a Tasks session on the model starts at: its provider's Tasks effort (FOR_YOU_DEFAULTS) when the model takes
 * it (effortAllowed), else none, so a model that takes no effort runs at its CLI's own.
 */
export function forYouEffort(provider: ForYouProvider, model: string): string | null {
  const { effort } = FOR_YOU_DEFAULTS[provider]
  return effort !== undefined && effortAllowed(model, effort, provider) ? effort : null
}

/** Whether a stored value names a provider Tasks can run on. */
export const isForYouProvider = isAutomationProvider

export type ForYouModel = { provider: ForYouProvider; model: string }
const unavailable = { provider: null, model: null } as const
type Selection = ForYouModel | typeof unavailable

export type ForYouChoice = Selection & {
  /** Settings keeps an eligible stored selection visible while it is missing. */
  shown: Selection
  /** A missing stored provider for which Tasks uses an eligible fallback. */
  stale: ForYouProvider | null
}

/**
 * Tasks follows its stored provider or the preferred agent. A missing stored provider can fall back to an
 * eligible preferred agent. An interactive-only choice blocks delivery until an eligible provider is selected.
 * The selected model must be in the provider's catalog and current, or Tasks uses that provider's default.
 */
export function forYouChoice(stored: { provider: string | null; model: string | null }, preferred: CliProvider, detected: DetectedAgents | null): ForYouChoice {
  const kept = isForYouProvider(stored.provider) ? stored.provider : null
  if (!kept && isCliProvider(stored.provider)) return { ...unavailable, shown: unavailable, stale: null }
  const { agent, stale } = agentFor(kept, preferred, detected)
  const model = findModel(stored.model ?? undefined, kept ?? undefined)
  const modelOf = (p: ForYouProvider) => {
    if (model?.provider === p && !model.retired) return model.id
    const fallback = FOR_YOU_DEFAULTS[p].model
    return findModel(fallback, p)?.retired ? availableDefault(p) : fallback
  }
  const shown = kept ?? preferred
  const selection = isForYouProvider(shown) ? { provider: shown, model: modelOf(shown) } : unavailable
  if (!isForYouProvider(agent)) return { ...unavailable, shown: selection, stale: null }
  return { provider: agent, model: modelOf(agent), shown: selection, stale: isForYouProvider(stale) ? stale : null }
}
