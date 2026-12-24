import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  AGENT_DEFAULT_KEY,
  AGENT_PREFERRED_KEY,
  effectiveHidden,
  everyAgent,
  HIDDEN_KEY,
  ONBOARDED_KEY,
  ONBOARDING_PENDING_KEY,
  parseAgentDefault,
  parseHidden,
  preferredAgent,
  withHidden,
} from '../../shared/agents'
import type { AgentActionResult, AgentAuth, AgentDefault, AgentDetection, DetectedAgents, UpdatableProvider } from '../../shared/agents'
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
  /** Whether setup was finished (AgentDetection.onboarded); false until detection answers. Until then setup shows on launch. */
  onboarded: boolean
  /** Runs detection again (setup's Check again), answering what it found with hidden providers missing. Rejects when it fails. */
  refresh(): Promise<DetectedAgents>
  /** Stores the preferred agent. Rejects when the write fails, and then nothing changes. */
  setPreferred(p: CliProvider): Promise<void>
  /**
   * The default model, effort and speed stored in Settings (AGENT_DEFAULT_KEY), or null. New sessions start on it while
   * its model is the preferred agent's (startingChoice).
   */
  saved: AgentDefault | null
  /**
   * Stores the default model, effort and speed, then its provider as the preferred agent. Rejects when a write fails, and
   * then the stored default is put back as it was.
   */
  setDefault(next: AgentDefault, provider: CliProvider): Promise<void>
  /**
   * Finishing setup stores any provider visibility changes and the preferred agent, then that setup is finished (ONBOARDED_KEY) and no longer pending
   * (ONBOARDING_PENDING_KEY). Rejects when a write fails.
   */
  finishSetup(p: CliProvider, excluded?: CliProvider[], model?: AgentDefault): Promise<void>
  /**
   * Stores the hidden set (Settings > Providers), shown everywhere at once (pickers, setup, the host filter, Settings)
   * before the write lands. Rejects when the write fails, and then the stored set shows again.
   */
  setHidden(next: CliProvider[]): Promise<void>
  /**
   * Installs an agent from Orbit (main joins a second call to one running), then takes main's detection after it, so a
   * newly installed agent shows everywhere. Rejects only when the call itself fails; a failed install answers ok false.
   */
  install(p: CliProvider): Promise<AgentActionResult>
  /** Whether Claude Code says it is signed in, the only sign-in Orbit shows (main keeps the answer). */
  claudeAuth(): Promise<AgentAuth>
  /** Signs Claude Code in (in the browser), answered when it ends. */
  claudeSignIn(): Promise<AgentActionResult>
  /** Updates an installed agent CLI by its own `update` command (main joins a second call to one running). */
  update(p: UpdatableProvider): Promise<AgentActionResult>
  /** Stops the provider's install, update or sign-in under way, which then answers ok false. */
  stop(p: CliProvider): Promise<void>
}

/** Outside a provider (a control rendered on its own): nothing detected, so every default is today's Claude one. */
const NO_DETECTION: Agents = {
  detected: null,
  raw: null,
  hidden: [],
  storedHidden: [],
  preferred: 'claude',
  stored: null,
  onboarded: true,
  refresh: async () => everyAgent('unknown'),
  setPreferred: async () => Promise.reject(new Error('Agents are not available here')),
  saved: null,
  setDefault: async () => Promise.reject(new Error('Agents are not available here')),
  finishSetup: async () => Promise.reject(new Error('Agents are not available here')),
  setHidden: async () => Promise.reject(new Error('Agents are not available here')),
  install: async () => Promise.reject(new Error('Agents are not available here')),
  update: async () => Promise.reject(new Error('Agents are not available here')),
  claudeAuth: async () => 'unknown',
  claudeSignIn: async () => Promise.reject(new Error('Agents are not available here')),
  stop: async () => {},
}

const AgentsContext = createContext<Agents>(NO_DETECTION)

/** The hidden set as stored; a read that fails hides nothing. */
const readHidden = (bridge: Pick<OrbitBridge, 'settings'>): Promise<CliProvider[]> =>
  bridge.settings.get(HIDDEN_KEY).then(parseHidden, () => [])

/** What detection answered, as the provider keeps it: the raw detection, the stored preferred agent, and onboarding. */
const fromDetection = ({ detected, preferred, onboarded }: AgentDetection) => ({ raw: detected, stored: preferred, onboarded })

/**
 * Detects the installed agents once (main's launch detection, cached) for every surface under it. The stored preferred
 * agent is read at once too, so a launch with one stored need not wait for detection; detection's answer replaces it. A
 * detection that fails counts every agent as unknown, which never brings up setup. The hidden set is read with it, and
 * again whenever the setting changes; `detected` waits for both, so a hidden provider never shows for a moment.
 */
export function AgentsProvider({ bridge, children }: { bridge: Pick<OrbitBridge, 'agents' | 'settings' | 'onChange'>; children: ReactNode }) {
  const [state, setState] = useState<{ raw: DetectedAgents | null; stored: string | null; onboarded: boolean }>({ raw: null, stored: null, onboarded: false })
  // Null until the first read answers.
  const [hidden, setHiddenState] = useState<CliProvider[] | null>(null)
  const [saved, setSaved] = useState<AgentDefault | null>(null)
  // Counts setDefault's writes, so a read of the default asked before one never lands over it.
  const defaultWrites = useRef(0)

  useEffect(() => {
    let live = true
    bridge.settings.get(AGENT_PREFERRED_KEY).then(
      (stored) => live && setState((s) => (s.raw ? s : { ...s, stored })),
      () => {},
    )
    bridge.agents.detect().then(
      (detection) => live && setState(fromDetection(detection)),
      () => live && setState((s) => ({ ...s, raw: everyAgent('unknown') })),
    )
    const reread = () => void readHidden(bridge).then((h) => live && setHiddenState(h))
    reread()
    const rereadDefault = () => {
      const at = defaultWrites.current
      void bridge.settings.get(AGENT_DEFAULT_KEY).then(
        (raw) =>
          live && at === defaultWrites.current && setSaved((prev) => (prev !== null && JSON.stringify(prev) === raw ? prev : parseAgentDefault(raw))),
        () => {},
      )
    }
    rereadDefault()
    const off = bridge.onChange((e) => {
      if (e.kind === 'settings' && e.key === HIDDEN_KEY) reread()
      if (e.kind === 'settings' && e.key === AGENT_DEFAULT_KEY) rereadDefault()
    })
    return () => {
      live = false
      off()
    }
  }, [bridge])

  const acceptDetection = useCallback((detection: AgentDetection) => {
    // A check begun in setup can finish after the last Continue. Keep the saved choices and the live
    // hidden set (maintained by the settings subscription), even if the check saw the earlier ones.
    setState((s) => s.onboarded && !detection.onboarded ? { ...s, raw: detection.detected } : fromDetection(detection))
  }, [])

  const refresh = useCallback(async () => {
    const [detection, hiddenNow] = await Promise.all([bridge.agents.detect(true), readHidden(bridge)])
    acceptDetection(detection)
    return withHidden(detection.detected, hiddenNow)
  }, [bridge, acceptDetection])
  const install = useCallback(
    async (p: CliProvider) => {
      const result = await bridge.agents.install(p)
      // Main detected afresh as the install ended; its cached answer is that detection.
      acceptDetection(await bridge.agents.detect())
      return result
    },
    [bridge, acceptDetection],
  )
  const setPreferred = useCallback(
    async (p: CliProvider) => {
      await bridge.settings.set(AGENT_PREFERRED_KEY, p)
      setState((s) => ({ ...s, stored: p }))
    },
    [bridge],
  )
  const saveWithModel = useCallback(
    async (next: AgentDefault | undefined, finish: () => Promise<void>) => {
      if (!next) return finish()
      defaultWrites.current++
      const before = await bridge.settings.get(AGENT_DEFAULT_KEY)
      await bridge.settings.set(AGENT_DEFAULT_KEY, JSON.stringify(next))
      try {
        await finish()
      } catch (err) {
        // Both or neither: a pick that says it was not saved leaves the stored default as it was.
        await bridge.settings.set(AGENT_DEFAULT_KEY, before ?? '').catch(() => {})
        throw err
      }
      setSaved(next)
    },
    [bridge],
  )
  const setDefault = useCallback(
    (next: AgentDefault, provider: CliProvider) => saveWithModel(next, () => setPreferred(provider)),
    [saveWithModel, setPreferred],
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
  const finishSetup = useCallback(
    async (p: CliProvider, excluded?: CliProvider[], model?: AgentDefault) => {
      const previous = hidden ?? []
      const changed = excluded && (excluded.length !== previous.length || excluded.some((id) => !previous.includes(id)))
      if (changed) await setHidden(excluded)
      try {
        await saveWithModel(model, () => bridge.settings.set(AGENT_PREFERRED_KEY, p))
      } catch (err) {
        // As with setDefault, restore the paired setting if the provider write failed.
        if (changed) await setHidden(previous).catch(() => {})
        throw err
      }
      // A failure here leaves both choices in place for the next launch of setup.
      await bridge.settings.set(ONBOARDED_KEY, '1')
      await bridge.settings.set(ONBOARDING_PENDING_KEY, '0')
      setState((s) => ({ ...s, stored: p, onboarded: true }))
    },
    [bridge, hidden, setHidden, saveWithModel],
  )
  const { raw, stored, onboarded } = state
  const value = useMemo(() => {
    const detected = hidden ? withHidden(raw, hidden) : null
    const storedHidden = hidden ?? []
    const shownHidden = effectiveHidden(raw, storedHidden)
    const preferred = preferredAgent(detected, stored)
    return {
      detected,
      raw,
      hidden: shownHidden,
      storedHidden,
      stored,
      onboarded,
      preferred,
      refresh,
      setPreferred,
      saved: stored && preferred !== stored ? null : saved,
      setDefault,
      finishSetup,
      setHidden,
      install,
      update: bridge.agents.update,
      claudeAuth: bridge.agents.claudeAuth,
      claudeSignIn: bridge.agents.claudeSignIn,
      stop: bridge.agents.stop,
    }
  }, [bridge, raw, hidden, stored, onboarded, refresh, setPreferred, saved, setDefault, finishSetup, setHidden, install])
  return createElement(AgentsContext.Provider, { value }, children)
}

/** The installed agents and the preferred agent, from the nearest AgentsProvider. */
export function useAgents(): Agents {
  return useContext(AgentsContext)
}

/** Preview the pending choices in the defaults step without changing the board or saving half of setup. */
export function SetupAgents({ preferred, hidden, children }: {
  preferred: CliProvider
  hidden: CliProvider[]
  children: ReactNode
}) {
  const agents = useAgents()
  const value = { ...agents, preferred, hidden, detected: withHidden(agents.raw, hidden) }
  return createElement(AgentsContext.Provider, { value }, children)
}
