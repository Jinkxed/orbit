import type { DatabaseSync } from 'node:sqlite'
import {
  AGENT_DEFAULT_KEY,
  AGENT_PREFERRED_KEY,
  type AgentDefault,
  effectiveHidden,
  type AgentDetection,
  type AgentPresence,
  type DetectedAgents,
  HIDDEN_KEY,
  ONBOARDED_KEY,
  ONBOARDING_PENDING_KEY,
  parseAgentDefault,
  defaultAgent,
  parseHidden,
  type SetupState,
  setupState,
  wasOnboarded,
  withHidden,
} from '../shared/agents'
import { findModel, type ModelInfo, startingChoice } from '../shared/models'
import { onUnlessOff } from '../shared/onOff'
import { OPENROUTER_SHOWN_KEY } from '../shared/openrouter'
import { type AgentChoice, type CliProvider, isCliProvider, type Provider } from '../shared/types'
import { codexBinPath } from './providers/codex/binary'
import { childPath, findOnPath, isExecutable } from './providers/common'
import { getSetting, setSetting } from './store/settings'

/** Which agent CLIs are on this Mac (never the dot, which is not a CLI). Detection runs once and is cached; `detect(true)` runs it again (Check again). */
export interface AgentDetector {
  /** The last finished detection, or null before the first one finishes. */
  current(): DetectedAgents | null
  detect(fresh?: boolean): Promise<DetectedAgents>
}

/**
 * Finds each agent the way its adapter does: Claude by ORBIT_CLAUDE_BIN else the first `claude` on Orbit's PATH (the
 * terminal's, once the launch adopted it), Gemini by ORBIT_GEMINI_BIN else `agy`, Codex by its bundled (or
 * ORBIT_CODEX_BIN) binary. A path that is not executable is missing; a lookup that throws is unknown. The lookups run in
 * parallel, and a detection already running is shared.
 */
export function createAgentDetector(
  deps: {
    env?: NodeJS.ProcessEnv
    lookup?: (command: string) => Promise<string | null> | string | null
    executable?: (path: string) => boolean
  } = {},
): AgentDetector {
  const { env = process.env, lookup = (command: string) => findOnPath(command, childPath(env)), executable = isExecutable } = deps
  let cached: DetectedAgents | null = null
  let running: Promise<DetectedAgents> | null = null

  const at = (path: string): AgentPresence => (executable(path) ? 'installed' : 'missing')
  const onPath = async (override: string | undefined, command: string): Promise<AgentPresence> => {
    if (override) return at(override)
    const found = await lookup(command)
    return found ? at(found) : 'missing'
  }
  const safely = (check: () => Promise<AgentPresence>): Promise<AgentPresence> => check().catch(() => 'unknown' as const)

  // Never rejects: every check goes through `safely`.
  const run = async (): Promise<DetectedAgents> => {
    const [claude, codex, gemini, copilot] = await Promise.all([
      safely(() => onPath(env['ORBIT_CLAUDE_BIN'], 'claude')),
      safely(async () => at(codexBinPath(env))),
      safely(() => onPath(env['ORBIT_GEMINI_BIN'], 'agy')),
      safely(() => onPath(env['ORBIT_COPILOT_BIN'], 'copilot')),
    ])
    return { claude, codex, gemini, copilot }
  }

  return {
    current: () => cached,
    detect(fresh = false) {
      if (cached && !fresh) return Promise.resolve(cached)
      // A fresh check (Check again, maybe after an install) never joins one that started before it.
      if (running && !fresh) return running
      // Only the newest detection counts: an older one finishing later answers with the newer result (awaiting it if
      // it is still running), so neither the cache nor an auto-pick ever acts on an answer a newer check replaced.
      const next: Promise<DetectedAgents> = run().then((found) => {
        if (running !== next) return running ?? cached!
        cached = found
        running = null
        return found
      })
      running = next
      return next
    },
  }
}

/**
 * After detection: with exactly one agent installed and not hidden, and no usable preferred one (setupState `auto`),
 * stores it as the preferred agent and returns it. Every other state writes nothing (null): a choice is the setup page's.
 * `firstRun` (setup not finished): the pick first marks setup pending (ONBOARDING_PENDING_KEY), so the agent it stores
 * never reads as an older Orbit's finished setup on the next launch (wasOnboarded).
 */
export function applyAutoPick(db: DatabaseSync, detected: DetectedAgents, firstRun = false): CliProvider | null {
  const state = readSetupState(db, detected)
  if (state.kind !== 'auto') return null
  if (firstRun) setSetting(db, ONBOARDING_PENDING_KEY, '1')
  setSetting(db, AGENT_PREFERRED_KEY, state.agent)
  return state.agent
}

/** Detection as main uses it: every finished detection auto-picks (applyAutoPick) before it is answered. */
export interface Agents {
  /**
   * The last finished detection with hidden providers read as missing (shownAgents), or null before the first one
   * finishes: what housekeeping and Tasks decide from.
   */
  current(): DetectedAgents | null
  /** The last finished detection as found, hidden providers included, or null before the first one finishes. */
  found(): DetectedAgents | null
  /** OpenRouter can use the Codex CLI even when the native provider is hidden. */
  installed(provider: CliProvider): boolean
  /**
   * Detects (`fresh` runs it again, for Check again) and answers with the preferred agent as stored after it, and
   * whether setup was finished. The detection answered is as found, hidden providers included: the renderer applies the
   * hidden set itself and shows hidden but installed providers in Settings.
   */
  detect(fresh?: boolean): Promise<AgentDetection>
}

/**
 * Detection with auto-pick. Whether setup was finished is read as the agents are created, at launch, before any
 * detection auto-picks a preferred agent (wasOnboarded), then follows ONBOARDED_KEY, which setup's Continue stores. An
 * auto-pick before then marks setup pending (applyAutoPick), so a quit before Continue leaves the next launch on setup.
 */
export function createAgents(db: DatabaseSync, detector: AgentDetector = createAgentDetector()): Agents {
  const onboardedAtLaunch = wasOnboarded(getSetting(db, ONBOARDED_KEY), getSetting(db, AGENT_PREFERRED_KEY), getSetting(db, ONBOARDING_PENDING_KEY))
  const onboarded = () => onboardedAtLaunch || getSetting(db, ONBOARDED_KEY) !== null
  return {
    current: () => shownAgents(db, detector.current()),
    found: () => detector.current(),
    installed: (provider) => detector.current()?.[provider] !== 'missing',
    async detect(fresh) {
      const detected = await detector.detect(fresh)
      applyAutoPick(db, detected, !onboarded())
      return { detected, preferred: getSetting(db, AGENT_PREFERRED_KEY), onboarded: onboarded() }
    },
  }
}

/** The providers Chad hid, read from the store on every call so a change applies at once. */
export const readHidden = (db: DatabaseSync): CliProvider[] => parseHidden(getSetting(db, HIDDEN_KEY))

/**
 * Whether a provider can take what Orbit held for it (outbox.ts): not missing in the last detection, hidden ones read
 * as missing; before a detection finishes, not hidden. The dot is not detected or hidden, so it always can (its own
 * failures show on its thread).
 */
export const providerShown =
  (db: DatabaseSync, agents: Pick<Agents, 'current'>) =>
  (provider: Provider): boolean => {
    if (!isCliProvider(provider)) return true
    const detected = agents.current()
    return detected ? detected[provider] !== 'missing' : !readHidden(db).includes(provider)
  }

/** `detected` with the providers hidden now read as missing (withHidden). */
export const shownAgents = (db: DatabaseSync, detected: DetectedAgents | null): DetectedAgents | null => withHidden(detected, readHidden(db))

/** The setup state (setupState) for `detected`, hidden providers read as missing, and the stored preferred agent. */
export const readSetupState = (db: DatabaseSync, detected: DetectedAgents | null): SetupState =>
  setupState(shownAgents(db, detected), getSetting(db, AGENT_PREFERRED_KEY))

/** The agent defaults follow (preferredAgent), from the stored preferred agent and `detected`, hidden ones read as missing. */
export const readPreferredAgent = (db: DatabaseSync, detected: DetectedAgents | null): CliProvider =>
  defaultAgent(getSetting(db, HIDDEN_KEY), getSetting(db, AGENT_PREFERRED_KEY), detected)

/**
 * The Settings default (AGENT_DEFAULT_KEY) with the model it names (with Gemini preferred, its Gemini model first), or
 * null when none is saved, Orbit knows no such model, or the model is on OpenRouter while OpenRouter is hidden (no key:
 * a start on it would fail, OPENROUTER_NO_KEY).
 */
export function savedAgentDefault(db: DatabaseSync): { saved: AgentDefault; model: ModelInfo } | null {
  const saved = parseAgentDefault(getSetting(db, AGENT_DEFAULT_KEY))
  if (!saved) return null
  const model = getSetting(db, AGENT_PREFERRED_KEY) === 'gemini' ? (findModel(saved.model, 'gemini') ?? findModel(saved.model)) : findModel(saved.model)
  if (!model || (model.route && !onUnlessOff(getSetting(db, OPENROUTER_SHOWN_KEY)))) return null
  return { saved, model }
}

/**
 * What a session Orbit starts with no model named starts on, as Home and the shift add box show the default
 * (useStartingChoice, so what starts is what was shown): the preferred agent's starting model (startingChoice), the
 * Settings default when it is that agent's. A preferred agent that fell back (the stored one hidden or not installed)
 * drops the default saved beside the stored one, as useAgents does.
 */
export function defaultAgentChoice(db: DatabaseSync, detected: DetectedAgents | null): AgentChoice {
  const preferred = readPreferredAgent(db, detected)
  const stored = getSetting(db, AGENT_PREFERRED_KEY)
  const found = stored && preferred !== stored ? null : savedAgentDefault(db)
  return startingChoice(preferred, found?.saved ?? null)
}
