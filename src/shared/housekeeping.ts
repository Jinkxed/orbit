import { agentFor, type DetectedAgents } from './agents'
import { CLI_PROVIDERS, type CliProvider, isCliProvider } from './types'

/** The setting main reads per housekeeping job: a backend name, or 'off'. Unset means the preferred agent. */
export const HOUSEKEEPING_KEY = 'housekeeping.backend'
export const HOUSEKEEPING_OFF = 'off'
/** The providers housekeeping runs on: every agent CLI (never the dot). */
export const HOUSEKEEPING_BACKENDS = CLI_PROVIDERS
export type HousekeepingBackend = (typeof HOUSEKEEPING_BACKENDS)[number]
/** Each backend by the model it runs (main's HOUSEKEEPING_MODELS): Haiku, Terra, and Gemini 4 Hydrogen, low effort. */
export const MODEL_NAME: Record<HousekeepingBackend, string> = { claude: 'Haiku', codex: 'Terra', gemini: 'Hydrogen' }

export const isHousekeepingBackend = isCliProvider

/**
 * What the housekeeping setting means, for main and the Settings row alike. `shown` is the row's value: the stored
 * backend, the preferred agent when unset, else off ('off' or not a backend). `runs` is the backend that runs (null
 * when off); a stored backend found missing runs on the preferred agent and is named as `stale`, its stored value kept.
 */
export function housekeepingChoice(
  stored: string | null,
  preferred: CliProvider,
  detected: DetectedAgents | null,
): { shown: CliProvider | typeof HOUSEKEEPING_OFF; runs: CliProvider | null; stale: CliProvider | null } {
  if (stored !== null && !isHousekeepingBackend(stored)) return { shown: HOUSEKEEPING_OFF, runs: null, stale: null }
  const { agent, stale } = agentFor(stored, preferred, detected)
  return { shown: stored ?? preferred, runs: agent, stale }
}
