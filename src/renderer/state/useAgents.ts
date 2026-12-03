import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { AGENT_PREFERRED_KEY, everyAgent, preferredAgent } from '../../shared/agents'
import type { DetectedAgents } from '../../shared/agents'
import type { OrbitBridge, Provider } from '../../shared/types'

export interface Agents {
  /** What detection found; null until it answers. */
  detected: DetectedAgents | null
  /** The agent defaults follow (preferredAgent): the stored one unless missing, else installed, else unknown, else Claude. */
  preferred: Provider
  /** The stored `agent.preferred`, as stored: read at once, then as detection answers it (after any auto-pick). */
  stored: string | null
  /** Runs detection again (setup's Check again), answering what it found. Rejects when it fails. */
  refresh(): Promise<DetectedAgents>
  /** Stores the preferred agent. Rejects when the write fails, and then nothing changes. */
  setPreferred(p: Provider): Promise<void>
}

/** Outside a provider (a control rendered on its own): nothing detected, so every default is today's Claude one. */
const NO_DETECTION: Agents = {
  detected: null,
  preferred: 'claude',
  stored: null,
  refresh: async () => everyAgent('unknown'),
  setPreferred: async () => Promise.reject(new Error('Agents are not available here')),
}

const AgentsContext = createContext<Agents>(NO_DETECTION)

/**
 * Detects the installed agents once (main's launch detection, cached) for every surface under it. The stored preferred
 * agent is read at once too, so a launch with one stored need not wait for detection; detection's answer replaces it. A
 * detection that fails counts every agent as unknown, which never brings up setup.
 */
export function AgentsProvider({ bridge, children }: { bridge: Pick<OrbitBridge, 'agents' | 'settings'>; children: ReactNode }) {
  const [state, setState] = useState<{ detected: DetectedAgents | null; stored: string | null }>({ detected: null, stored: null })

  useEffect(() => {
    let live = true
    bridge.settings.get(AGENT_PREFERRED_KEY).then(
      (stored) => live && setState((s) => (s.detected ? s : { ...s, stored })),
      () => {},
    )
    bridge.agents.detect().then(
      ({ detected, preferred }) => live && setState({ detected, stored: preferred }),
      () => live && setState((s) => ({ ...s, detected: everyAgent('unknown') })),
    )
    return () => {
      live = false
    }
  }, [bridge])

  const refresh = useCallback(async () => {
    const { detected, preferred } = await bridge.agents.detect(true)
    setState({ detected, stored: preferred })
    return detected
  }, [bridge])
  const setPreferred = useCallback(
    async (p: Provider) => {
      await bridge.settings.set(AGENT_PREFERRED_KEY, p)
      setState((s) => ({ ...s, stored: p }))
    },
    [bridge],
  )
  const { detected, stored } = state
  const value = useMemo(
    () => ({ detected, stored, preferred: preferredAgent(detected, stored), refresh, setPreferred }),
    [detected, stored, refresh, setPreferred],
  )
  return createElement(AgentsContext.Provider, { value }, children)
}

/** The installed agents and the preferred agent, from the nearest AgentsProvider. */
export function useAgents(): Agents {
  return useContext(AgentsContext)
}
