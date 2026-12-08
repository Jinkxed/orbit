import type { DatabaseSync } from 'node:sqlite'
import { stmt } from './db'
import { latestRunFolder } from './runs'

/**
 * Goals were removed as a feature on 2026-12-08 (TOOL-328); their rows are kept, and the handoff, second opinion,
 * decision and file records still keyed to a goal read its title and home folder here.
 */

/** Whether a goal with this id exists. */
export const goalExists = (db: DatabaseSync, id: string): boolean => stmt(db, 'SELECT 1 FROM goals WHERE id = ?').get(id) !== undefined

/** The goal's title and home folder (null when it has none), or null for an unknown goal. */
export function getGoalMeta(db: DatabaseSync, id: string): { title: string; homeFolder: string | null } | null {
  const row = stmt(db, 'SELECT title, home_folder FROM goals WHERE id = ?').get(id) as
    | { title: string; home_folder: string | null }
    | undefined
  return row ? { title: row.title, homeFolder: row.home_folder } : null
}

/** Where a goal's next run works: its most recent run's folder, else its home (empty when it has neither). Throws for an unknown goal. */
export function goalFolder(db: DatabaseSync, id: string): string {
  const goal = getGoalMeta(db, id)
  if (!goal) throw new Error(`Unknown goal ${id}`)
  return latestRunFolder(db, id) ?? goal.homeFolder ?? ''
}
