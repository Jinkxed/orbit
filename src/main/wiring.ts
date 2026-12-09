import type { DatabaseSync } from 'node:sqlite'
import type { Provider } from '../shared/types'
import type { ProviderAdapter } from './providers/types'
import { resolveCommandTarget } from './sessions'
import { CommandCatalog } from './skills/catalog'
import type { RunSupervisor } from './supervisor'

/** What ends with Orbit that a quit waits for, each part counted when the launch has it. */
export interface EndsWithOrbit {
  /** Turns of providers whose runs end with Orbit (0 until the launch settled last time's runs). */
  turns: number
  forYou?: { activeCount(): number } | null
  shells?: { activeCount(): number } | null
  /** Orbit's shells running a job of their own: they end with Orbit. */
  terminals?: { busyCount(): number } | null
  /**
   * Messages waiting behind a slash command, or on their way (RunSupervisor.heldCount): kept across a quit, they would
   * go only once Orbit is back, so a quit waits for them. And the turns in its terminals' TUIs, which end with Orbit
   * (RunSupervisor.terminalTurnCount).
   */
  supervisor?: Pick<RunSupervisor, 'heldCount' | 'terminalTurnCount'> | null
}

/** How many things a quit would end now: the quit guard's activeTurns. */
export const endsWithOrbitCount = (p: EndsWithOrbit): number =>
  p.turns + (p.forYou?.activeCount() ?? 0) + (p.shells?.activeCount() ?? 0) + (p.terminals?.busyCount() ?? 0) + (p.supervisor?.heldCount() ?? 0) + (p.supervisor?.terminalTurnCount() ?? 0)

/**
 * The composer's `/` menu for a run, session or folder, and which command a sent message calls. A Codex thread the
 * Codex app held at Orbit's last send to it (the supervisor's appHolds) offers none.
 */
export const commandCatalog = (db: DatabaseSync, adapters: Record<Provider, ProviderAdapter>, supervisor: () => Pick<RunSupervisor, 'appHolds'>): CommandCatalog =>
  new CommandCatalog({ db, adapters, resolve: (target) => resolveCommandTarget(db, target, (nativeRef) => supervisor().appHolds(nativeRef)) })
