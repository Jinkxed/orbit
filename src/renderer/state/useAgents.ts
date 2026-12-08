import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { AGENT_PREFERRED_KEY, effectiveHidden, everyAgent, HIDDEN_KEY, parseHidden, preferredAgent, withHidden } from '../../shared/agents'
import type { DetectedAgents } from '../../shared/agents'
import type { CliProvider, OrbitBridge } from '../../shared/types'

export interface Agents {
  /**
   * What detection found, with every hidden provider read as missing (withHidden), so pickers, setup and defaults treat
   * it as not installed; null until detection and the hidden set have both answered.
   */
  detected: DetectedAgents | null
  /** What detection found, hidden providers as found (Settings shows a hidden provider that is installed); null until then. */
  raw: DetectedAgents | null
  /**
   * The providers hidden in effect (effectiveHidden): the ones Chad hid (`providers.hidden`), kept current as the setting
   * changes, or none when hiding them would leave no installed provider. The one set every surface shows or leaves out by.
   */
  hidden: CliProvider[]
  /**
   * The hidden set as stored (`providers.hidden`), before the keep-one-visible fallback (effectiveHidden) is applied.
   * A change to the hidden set starts from this, so a provider shown only by the fallback keeps Chad's stored choice.
   */
  storedHidden: CliProvider[]
  /** The agent defaults follow (preferredAgent): the stored one unless missing, else installed, else unknown, else Claude. */
  preferred: CliProvider
  /** The stored `agent.preferred`, as stored: read at once, then as detection answers it (after any auto-pick). */
  stored: string | null
  /** Runs detection again (setup's Check again), answering what it found with hidden providers missing. Rejects when it fails. */
  refresh(): Promise<DetectedAgents>
  /** Stores the preferred agent. Rejects when the write fails, and then nothing changes. */
  setPreferred(p: CliProvider): Promise<void>
  /**
   * Stores the hidden set (Settings > Providers), shown everywhere at once (pickers, setup, the host filter, Settings)
   * before the write lands. Rejects when the write fails, and then the stored set shows again.
   */
  setHidden(next: CliProvider[]): Promise<void>
}

/** Outside a provider (a control rendered on its own): nothing detected, so every default is today's Claude one. */
const NO_DETECTION: Agents = {
  detected: null,
  raw: null,
  hidden: [],
  storedHidden: [],
  preferred: 'claude',
  stored: null,
  refresh: async () => everyAgent('unknown'),
  setPreferred: async () => Promise.reject(new Error('Agents are not available here')),
  setHidden: async () => Promise.reject(new Error('Agents are not available here')),
}

const AgentsContext = createContext<Agents>(NO_DETECTION)

/** The hidden set as stored; a read that fails hides nothing. */
const readHidden = (bridge: Pick<OrbitBridge, 'settings'>): Promise<CliProvider[]> =>
  bridge.settings.get(HIDDEN_KEY).then(parseHidden, () => [])

/**
 * Detects the installed agents once (main's launch detection, cached) for every surface under it. The stored preferred
 * agent is read at once too, so a launch with one stored need not wait for detection; detection's answer replaces it. A
 * detection that fails counts every agent as unknown, which never brings up setup. The hidden set is read with it, and
 * again whenever the setting changes; `detected` waits for both, so a hidden provider never shows for a moment.
 */
export function AgentsProvider({ bridge, children }: { bridge: Pick<OrbitBridge, 'agents' | 'settings' | 'onChange'>; children: ReactNode }) {
  const [state, setState] = useState<{ raw: DetectedAgents | null; stored: string | null }>({ raw: null, stored: null })
  // Null until the first read answers.
  const [hidden, setHiddenState] = useState<CliProvider[] | null>(null)

  useEffect(() => {
    let live = true
    bridge.settings.get(AGENT_PREFERRED_KEY).then(
      (stored) => live && setState((s) => (s.raw ? s : { ...s, stored })),
      () => {},
    )
    bridge.agents.detect().then(
      ({ detected, preferred }) => live && setState({ raw: detected, stored: preferred }),
      () => live && setState((s) => ({ ...s, raw: everyAgent('unknown') })),
    )
    const reread = () => void readHidden(bridge).then((h) => live && setHiddenState(h))
    reread()
    const off = bridge.onChange((e) => {
      if (e.kind === 'settings' && e.key === HIDDEN_KEY) reread()
    })
    return () => {
      live = false
      off()
    }
  }, [bridge])

  const refresh = useCallback(async () => {
    const [{ detected, preferred }, hiddenNow] = await Promise.all([bridge.agents.detect(true), readHidden(bridge)])
    setState({ raw: detected, stored: preferred })
    setHiddenState(hiddenNow)
    return withHidden(detected, hiddenNow)
  }, [bridge])
  const setPreferred = useCallback(
    async (p: CliProvider) => {
      await bridge.settings.set(AGENT_PREFERRED_KEY, p)
      setState((s) => ({ ...s, stored: p }))
    },
    [bridge],
  )
  const setHidden = useCallback(
    async (next: CliProvider[]) => {
      setHiddenState(next)
      try {
        await bridge.settings.set(HIDDEN_KEY, JSON.stringify(next))
      } catch (err) {
        setHiddenState(await readHidden(bridge))
        throw err
      }
    },
    [bridge],
  )
  const { raw, stored } = state
  const value = useMemo(() => {
    const detected = hidden ? withHidden(raw, hidden) : null
    const storedHidden = hidden ?? []
    const shownHidden = effectiveHidden(raw, storedHidden)
    return { detected, raw, hidden: shownHidden, storedHidden, stored, preferred: preferredAgent(detected, stored), refresh, setPreferred, setHidden }
  }, [raw, hidden, stored, refresh, setPreferred, setHidden])
  return createElement(AgentsContext.Provider, { value }, children)
}

/** The installed agents and the preferred agent, from the nearest AgentsProvider. */
export function useAgents(): Agents {
  return useContext(AgentsContext)
}
