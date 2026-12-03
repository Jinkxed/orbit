import { join } from 'node:path'
// Explicit .ts extensions: the acceptance drivers run under Node's type stripping, which resolves no others.
import { openDb } from '../src/main/store/db.ts'
import { getSetting, setSetting } from '../src/main/store/settings.ts'
import { AGENT_PREFERRED_KEY } from '../src/shared/agents.ts'

/**
 * Stores Claude as the preferred agent in a driver's temp ORBIT_HOME (migrating a fresh one), unless one is stored: a
 * fresh home on a machine with several agents opens on first-run setup instead of the board, and the drivers' steps
 * were written for the Claude defaults Orbit had before setup. Call it while no app runs on the home.
 */
export function seedPreferredAgent(home: string): void {
  const db = openDb(join(home, 'orbit.db'))
  try {
    if (!getSetting(db, AGENT_PREFERRED_KEY)) setSetting(db, AGENT_PREFERRED_KEY, 'claude')
  } finally {
    db.close()
  }
}
