import { AGENT_PREFERRED_KEY, HIDDEN_KEY, agentFor, type DetectedAgents } from './agents'
import { AUTOMATION_PROVIDERS, type AutomationProvider, type CliProvider, isAutomationProvider } from './types'

/** The setting main reads per housekeeping job: a backend name, or 'off'. Unset means the preferred agent. */
export const HOUSEKEEPING_KEY = 'housekeeping.backend'
export const HOUSEKEEPING_OFF = 'off'
/** Suggested replies are on unless explicitly turned off, and require housekeeping. */
export const SUGGESTED_REPLIES_KEY = 'housekeeping.suggestedReplies'
/** Settings that can change which housekeeper handles a turn. */
export const housekeepingSetting = (key: string): boolean =>
  key === HOUSEKEEPING_KEY || key === SUGGESTED_REPLIES_KEY || key === AGENT_PREFERRED_KEY || key === HIDDEN_KEY

/** The providers that can run housekeeping in isolation. */
export const HOUSEKEEPING_BACKENDS = AUTOMATION_PROVIDERS
export type HousekeepingBackend = AutomationProvider
/** Each backend by the model it runs (main's HOUSEKEEPING_MODELS): Haiku, Terra, and Gemini 4 Hydrogen, low effort. */
export const MODEL_NAME: Record<HousekeepingBackend, string> = { claude: 'Haiku', codex: 'Terra', gemini: 'Hydrogen' }

export const isHousekeepingBackend = isAutomationProvider

/**
 * What the housekeeping setting means, for main and the Settings row alike. `shown` is the row's value: the stored
 * backend, the preferred agent when unset, else off ('off' or not a backend). `runs` is the backend that runs (null
 * when off or the resolved provider is interactive only). A stored backend found missing can fall back to an
 * eligible preferred agent and is named as `stale` when that fallback runs.
 */
export function housekeepingChoice(
  stored: string | null,
  preferred: CliProvider,
  detected: DetectedAgents | null,
): { shown: HousekeepingBackend | typeof HOUSEKEEPING_OFF; runs: HousekeepingBackend | null; stale: HousekeepingBackend | null } {
  if (stored !== null && !isHousekeepingBackend(stored)) return { shown: HOUSEKEEPING_OFF, runs: null, stale: null }
  const { agent, stale } = agentFor(stored, preferred, detected)
  if (!isHousekeepingBackend(agent)) return { shown: HOUSEKEEPING_OFF, runs: null, stale: null }
  return { shown: stored ?? agent, runs: agent, stale: isHousekeepingBackend(stale) ? stale : null }
}
