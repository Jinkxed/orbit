import { isRecord, trimmedText } from './guards'
import { type AgentChoice, CLI_PROVIDERS, type CliProvider, isAutomationProvider, isCliProvider, type Provider } from './types'

/** The setting that holds the preferred agent: an agent CLI (CliProvider), chosen at setup or in Settings > Providers. */
export const AGENT_PREFERRED_KEY = 'agent.preferred'

/**
 * The setting that holds the default model, effort and speed new sessions start on (Settings > Providers), as JSON. Its
 * model's provider is the preferred agent, stored beside it (AGENT_PREFERRED_KEY), which detection and setup keep using.
 */
export const AGENT_DEFAULT_KEY = 'agent.default'

/** The default model, effort and speed as stored (AGENT_DEFAULT_KEY). */
export type AgentDefault = Omit<AgentChoice, 'provider'>

/** The stored default, or null when none is stored or it does not read as one. */
export function parseAgentDefault(raw: string | null): AgentDefault | null {
  if (!raw) return null
  try {
    const v: unknown = JSON.parse(raw)
    if (!isRecord(v)) return null
    const model = trimmedText(v.model)
    return model ? { model, effort: trimmedText(v.effort), fast: v.fast === true } : null
  } catch {
    return null
  }
}

/** What detection found for one agent CLI. `unknown`: the lookup failed, so it says nothing either way. */
export type AgentPresence = 'installed' | 'missing' | 'unknown'
/** What detection found for each agent CLI. The dot is not a CLI: detection never covers it, so it is never installed. */
export type DetectedAgents = Record<CliProvider, AgentPresence>

/** Every agent at one presence: all unknown stands for a detection that failed. */
export const everyAgent = (p: AgentPresence): DetectedAgents => ({ claude: p, codex: p, gemini: p, copilot: p })

/**
 * What `orbit:agents:detect` answers: the detection, the stored preferred agent after any auto-pick it made, and whether
 * setup was finished (wasOnboarded, as Orbit launched, or since).
 */
export interface AgentDetection {
  detected: DetectedAgents
  preferred: string | null
  onboarded: boolean
}

/** What an install or sign-in from Orbit ended with: whether it worked, and the end of what it printed (why, when not). */
export interface AgentActionResult {
  ok: boolean
  output: string
}

/**
 * The agent CLIs Orbit updates by their own `update` command (Settings > Providers). Not Codex: Orbit runs the CLI
 * bundled in the ChatGPT app, which keeps itself current.
 */
const UPDATABLE = ['claude', 'gemini'] as const satisfies readonly CliProvider[]
export type UpdatableProvider = (typeof UPDATABLE)[number]
export const isUpdatable = (p: CliProvider): p is UpdatableProvider => (UPDATABLE as readonly CliProvider[]).includes(p)

/** Whether an agent CLI says it is signed in; unknown when it cannot say, or its sign-in is not Orbit's to show. */
export type AgentAuth = 'signed-in' | 'signed-out' | 'unknown'

/** The setting that holds the providers Chad hid (Settings > Providers): a JSON array of agent CLIs (CliProvider). */
export const HIDDEN_KEY = 'providers.hidden'

/** The hidden providers as stored, in stored order: unset, unreadable or non-array JSON hides nothing; unknown values drop. */
export function parseHidden(raw: string | null): CliProvider[] {
  let value: unknown
  try {
    value = JSON.parse(raw ?? '[]')
  } catch {
    return []
  }
  return Array.isArray(value) ? [...new Set(value.filter(isCliProvider))] : []
}

/**
 * The providers hidden in effect: the stored hidden set, or none when hiding it would leave no installed provider
 * (Orbit always has an agent to run, so hiding every installed one hides none). Before detection answers, the stored
 * set. Every surface that shows or leaves out a provider (pickers, Settings, the host filter) reads this one set.
 */
export function effectiveHidden(detected: DetectedAgents | null, hidden: readonly CliProvider[]): CliProvider[] {
  if (!detected || hidden.length === 0) return [...hidden]
  return installedAgents(detected).some((p) => !hidden.includes(p)) ? [...hidden] : []
}

/**
 * The detection with every hidden provider in effect (effectiveHidden) read as missing, so setup, the preferred agent,
 * pickers and auto-pick treat it as not installed. Everything that decides from detection reads it through here. With
 * nothing hidden in effect it answers `detected` itself.
 */
export function withHidden(detected: DetectedAgents, hidden: readonly CliProvider[]): DetectedAgents
export function withHidden(detected: DetectedAgents | null, hidden: readonly CliProvider[]): DetectedAgents | null
export function withHidden(detected: DetectedAgents | null, hidden: readonly CliProvider[]): DetectedAgents | null {
  const hiding = effectiveHidden(detected, hidden)
  if (!detected || hiding.length === 0) return detected
  const shown = { ...detected }
  for (const p of hiding) shown[p] = 'missing'
  return shown
}

/** Whether detection found `provider` missing. The dot is never detected, so it never is. */
export const foundMissing = (d: DetectedAgents | null, provider: Provider): boolean => isCliProvider(provider) && d?.[provider] === 'missing'

/** Whether `provider` is among the hidden ones. Only an agent CLI can be hidden (Settings > Providers). */
export const isHiddenProvider = (hidden: readonly CliProvider[], provider: Provider): boolean => isCliProvider(provider) && hidden.includes(provider)

/** The installed agents, in CLI_PROVIDERS order. */
export const installedAgents = (d: DetectedAgents): CliProvider[] => CLI_PROVIDERS.filter((p) => d[p] === 'installed')

/** Whether setup is due at launch, and what it should show. */
export type SetupState =
  /** No detection yet, or undecidable while something is unknown. */
  | { kind: 'pending' }
  /** The stored preferred agent is not missing. */
  | { kind: 'ready'; agent: CliProvider }
  /** Exactly one installed, none unknown, preferred unset or missing: use it without asking. */
  | { kind: 'auto'; agent: CliProvider }
  /** A choice is required before changing providers; `stale` is a stored one that is now missing. */
  | { kind: 'choose'; installed: CliProvider[]; stale: CliProvider | null }
  /** Nothing installed. */
  | { kind: 'none' }

/**
 * Decides setup from detection and the stored preferred agent. Never auto-picks or shows none while an agent is
 * unknown; chooses only among agents known to be installed.
 */
export function setupState(d: DetectedAgents | null, preferred: string | null): SetupState {
  if (!d) return { kind: 'pending' }
  const stored = isCliProvider(preferred) ? preferred : null
  if (stored && d[stored] !== 'missing') return { kind: 'ready', agent: stored }
  const installed = installedAgents(d)
  if (installed.length >= 2) return { kind: 'choose', installed, stale: stored }
  if (CLI_PROVIDERS.some((p) => d[p] === 'unknown')) return { kind: 'pending' }
  // A new default can enable unattended jobs. Never silently replace interactive-only Copilot.
  if (stored === 'copilot' && installed.length) return { kind: 'choose', installed, stale: stored }
  return installed[0] ? { kind: 'auto', agent: installed[0] } : { kind: 'none' }
}

export type SetupAsking = Extract<SetupState, { kind: 'choose' | 'none' }>

/** The setup state when setup is on screen, asking the user (to choose, or to install an agent); else null. */
export const setupAsking = (s: SetupState): SetupAsking | null => (s.kind === 'choose' || s.kind === 'none' ? s : null)

/** The setting setup's Continue stores: until it is set, setup shows on launch, so every first run sees it. */
export const ONBOARDED_KEY = 'onboarding.done'

/**
 * '1' after a first-run auto-pick or while reviewing defaults. This keeps Tasks from starting before the defaults
 * are confirmed and an interrupted setup from looking finished (wasOnboarded). Completing setup clears it to '0'.
 */
export const ONBOARDING_PENDING_KEY = 'onboarding.pending'

/**
 * Whether setup was already finished on this Mac: Continue stored ONBOARDED_KEY, or (an Orbit from before that setting)
 * a preferred agent is stored while no setup is pending (ONBOARDING_PENDING_KEY), so quitting a first run's setup
 * after its auto-pick still shows setup on the next launch.
 */
export const wasOnboarded = (onboarded: string | null, preferred: string | null, pending: string | null): boolean =>
  onboarded !== null || (preferred !== null && pending !== '1')

/**
 * What the setup page shows: setup's own asking (setupAsking), or before onboarding is done, the installed agents to
 * choose from even when setup decided on its own (one agent installed, a stored one), so a first run can install the
 * others. Nothing before onboarding when detection found none installed and is undecided.
 */
export function setupPage(state: SetupState, d: DetectedAgents | null, onboarded: boolean): SetupAsking | null {
  const asking = setupAsking(state)
  if (asking || onboarded || !d) return asking
  const installed = installedAgents(d)
  return installed.length > 0 ? { kind: 'choose', installed, stale: null } : null
}

/**
 * The agent defaults follow: the stored one unless it is missing, else the first installed, else the first unknown
 * (provisionally, while its lookup is unresolved), else Claude. Never a missing one while another is not known missing.
 */
export function preferredAgent(d: DetectedAgents | null, preferred: string | null): CliProvider {
  if (isCliProvider(preferred) && d?.[preferred] !== 'missing') return preferred
  return (d && (installedAgents(d)[0] ?? CLI_PROVIDERS.find((p) => d[p] === 'unknown'))) ?? 'claude'
}

/**
 * The agent defaults follow from the settings as stored (HIDDEN_KEY's and AGENT_PREFERRED_KEY's values) and `detected`,
 * hidden providers read as missing: what main reads (readPreferredAgent) and what a sending notice names alike.
 */
export const defaultAgent = (hidden: string | null, preferred: string | null, d: DetectedAgents | null): CliProvider =>
  preferredAgent(withHidden(d, parseHidden(hidden)), preferred)

/** Keep an interactive-only preference even when missing or hidden. Background jobs must then stay off. */
export const backgroundAgent = (stored: string | null, fallback: CliProvider): CliProvider =>
  isCliProvider(stored) && !isAutomationProvider(stored) ? stored : fallback

/** The companies whose models the agent CLIs run. */
export type Company = 'Anthropic' | 'OpenAI' | 'Google' | 'GitHub'

/** The company behind each agent CLI's own models. */
export const COMPANY_OF: Record<CliProvider, Company> = { claude: 'Anthropic', codex: 'OpenAI', gemini: 'Google', copilot: 'GitHub' }

/**
 * The agent a surface with its own setting runs on: the stored one unless it is missing, then the preferred agent with
 * the missing one named as `stale` (its stored value is kept, so reinstalling restores it). A stored agent that is the
 * preferred one is never stale: there is nothing else to run instead.
 */
export function agentFor(stored: CliProvider | null, preferred: CliProvider, d: DetectedAgents | null): { agent: CliProvider; stale: CliProvider | null } {
  if (stored && stored !== preferred && d?.[stored] === 'missing') return { agent: preferred, stale: stored }
  return { agent: stored ?? preferred, stale: null }
}

/** A picker's options: the agents in `list` not found missing, plus `current` (shown even when missing). */
export const runnable = <P extends CliProvider>(list: readonly P[], current: string | null, d: DetectedAgents | null): P[] =>
  list.filter((p) => p === current || d?.[p] !== 'missing')
