import type { DatabaseSync } from 'node:sqlite'
import {
  AGENT_PREFERRED_KEY,
  type AgentDetection,
  type AgentPresence,
  type DetectedAgents,
  HIDDEN_KEY,
  parseHidden,
  preferredAgent,
  type SetupState,
  setupState,
  withHidden,
} from '../shared/agents'
import { type CliProvider, isCliProvider, type Provider } from '../shared/types'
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
 * ORBIT_CODEX_BIN) binary. A path that is not executable is missing; a lookup that throws is unknown. The three run in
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
    const [claude, codex, gemini] = await Promise.all([
      safely(() => onPath(env['ORBIT_CLAUDE_BIN'], 'claude')),
      safely(async () => at(codexBinPath(env))),
      safely(() => onPath(env['ORBIT_GEMINI_BIN'], 'agy')),
    ])
    return { claude, codex, gemini }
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
 */
export function applyAutoPick(db: DatabaseSync, detected: DetectedAgents): CliProvider | null {
  const state = readSetupState(db, detected)
  if (state.kind !== 'auto') return null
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
  /**
   * Detects (`fresh` runs it again, for Check again) and answers with the preferred agent as stored after it. The
   * detection answered is as found, hidden providers included: the renderer applies the hidden set itself and shows
   * hidden but installed providers in Settings.
   */
  detect(fresh?: boolean): Promise<AgentDetection>
}

export function createAgents(db: DatabaseSync, detector: AgentDetector = createAgentDetector()): Agents {
  return {
    current: () => shownAgents(db, detector.current()),
    async detect(fresh) {
      const detected = await detector.detect(fresh)
      applyAutoPick(db, detected)
      return { detected, preferred: getSetting(db, AGENT_PREFERRED_KEY) }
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
  preferredAgent(shownAgents(db, detected), getSetting(db, AGENT_PREFERRED_KEY))
