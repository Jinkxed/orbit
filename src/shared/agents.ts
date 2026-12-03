import { isProvider, PROVIDERS, type Provider } from './types'

/** The setting that holds the preferred agent: a Provider, chosen at setup or in Settings > General. */
export const AGENT_PREFERRED_KEY = 'agent.preferred'

/** What detection found for one agent CLI. `unknown`: the lookup failed, so it says nothing either way. */
export type AgentPresence = 'installed' | 'missing' | 'unknown'
export type DetectedAgents = Record<Provider, AgentPresence>

/** Every agent at one presence: all unknown stands for a detection that failed. */
export const everyAgent = (p: AgentPresence): DetectedAgents => ({ claude: p, codex: p, gemini: p })

/** What `orbit:agents:detect` answers: the detection, and the stored preferred agent after any auto-pick it made. */
export interface AgentDetection {
  detected: DetectedAgents
  preferred: string | null
}

/** The installed agents, in PROVIDERS order. */
export const installedAgents = (d: DetectedAgents): Provider[] => PROVIDERS.filter((p) => d[p] === 'installed')

/** Whether setup is due at launch, and what it should show. */
export type SetupState =
  /** No detection yet, or undecidable while something is unknown. */
  | { kind: 'pending' }
  /** The stored preferred agent is not missing. */
  | { kind: 'ready'; agent: Provider }
  /** Exactly one installed, none unknown, preferred unset or missing: use it without asking. */
  | { kind: 'auto'; agent: Provider }
  /** Two or more installed and no usable preferred agent; `stale` is a stored one that is now missing. */
  | { kind: 'choose'; installed: Provider[]; stale: Provider | null }
  /** Nothing installed. */
  | { kind: 'none' }

/**
 * Decides setup from detection and the stored preferred agent. Never auto-picks or shows none while an agent is
 * unknown; chooses only among agents known to be installed.
 */
export function setupState(d: DetectedAgents | null, preferred: string | null): SetupState {
  if (!d) return { kind: 'pending' }
  const stored = isProvider(preferred) ? preferred : null
  if (stored && d[stored] !== 'missing') return { kind: 'ready', agent: stored }
  const installed = installedAgents(d)
  if (installed.length >= 2) return { kind: 'choose', installed, stale: stored }
  if (PROVIDERS.some((p) => d[p] === 'unknown')) return { kind: 'pending' }
  return installed[0] ? { kind: 'auto', agent: installed[0] } : { kind: 'none' }
}

export type SetupAsking = Extract<SetupState, { kind: 'choose' | 'none' }>

/** The setup state when setup is on screen, asking the user (to choose, or to install an agent); else null. */
export const setupAsking = (s: SetupState): SetupAsking | null => (s.kind === 'choose' || s.kind === 'none' ? s : null)

/**
 * The agent defaults follow: the stored one unless it is missing, else the first installed, else the first unknown
 * (provisionally, while its lookup is unresolved), else Claude. Never a missing one while another is not known missing.
 */
export function preferredAgent(d: DetectedAgents | null, preferred: string | null): Provider {
  if (isProvider(preferred) && d?.[preferred] !== 'missing') return preferred
  return (d && (installedAgents(d)[0] ?? PROVIDERS.find((p) => d[p] === 'unknown'))) ?? 'claude'
}

/**
 * The agent a surface with its own setting runs on: the stored one unless it is missing, then the preferred agent with
 * the missing one named as `stale` (its stored value is kept, so reinstalling restores it). A stored agent that is the
 * preferred one is never stale: there is nothing else to run instead.
 */
export function agentFor(stored: Provider | null, preferred: Provider, d: DetectedAgents | null): { agent: Provider; stale: Provider | null } {
  if (stored && stored !== preferred && d?.[stored] === 'missing') return { agent: preferred, stale: stored }
  return { agent: stored ?? preferred, stale: null }
}

/** A picker's options: the agents in `list` not found missing, plus `current` (shown even when missing). */
export const runnable = <P extends Provider>(list: readonly P[], current: string | null, d: DetectedAgents | null): P[] =>
  list.filter((p) => p === current || d?.[p] !== 'missing')
