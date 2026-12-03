import { ClaudeHousekeeper, type ClaudeHousekeeperDeps } from './claude'
import { CodexHousekeeper, type CodexHousekeeperDeps } from './codex'
import { usesConnectors } from './connectors'
import { GeminiHousekeeper, type GeminiHousekeeperDeps } from './gemini'
import { ConnectorsUnavailableError, type Housekeeper, type HousekeepingBackend } from './types'

export type { Housekeeper, HousekeepingBackend, HousekeepingResult, HousekeepingTask } from './types'
export { ConnectorsUnavailableError } from './types'

export interface HousekeeperDeps {
  claude?: ClaudeHousekeeperDeps
  codex?: CodexHousekeeperDeps
  gemini?: GeminiHousekeeperDeps
}

/**
 * The housekeeper for the housekeeping setting; null (housekeeping off) without a backend. The chosen backend runs
 * title, update, decision and waiting. Connector tasks (lookups, ticket refreshes) run only on Claude, whatever the
 * pick (Codex and Gemini housekeeping never get connectors): every pick is a router that sends them to a Claude
 * housekeeper while `claudeInstalled()` (default: always) says Claude is there, and rejects them with
 * ConnectorsUnavailableError, spawning nothing, when it is not.
 */
export function createHousekeeper(
  backend: HousekeepingBackend | null,
  deps: HousekeeperDeps & { claudeInstalled?: () => boolean } = {},
): Housekeeper | null {
  if (!backend) return null
  const claude = new ClaudeHousekeeper(deps.claude)
  const own = backend === 'claude' ? claude : backend === 'codex' ? new CodexHousekeeper(deps.codex) : new GeminiHousekeeper(deps.gemini)
  const claudeInstalled = deps.claudeInstalled ?? (() => true)
  return {
    run: (task, input) => {
      if (!usesConnectors(task)) return own.run(task, input)
      return claudeInstalled() ? claude.run(task, input) : Promise.reject(new ConnectorsUnavailableError(task))
    },
    dispose: () => Promise.all([own.dispose(), own === claude ? undefined : claude.dispose()]).then(() => {}),
  }
}
