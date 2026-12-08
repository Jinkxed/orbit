import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { orbitHome } from '../../src/main/paths'

/**
 * A goals row, inserted directly: goals were removed as a feature (TOOL-328), yet the handoff, second opinion, decision
 * and file records kept for Chad's decision are still keyed to one. Its home folder is made under the data root.
 */
export function insertGoal(
  db: DatabaseSync,
  { title, doneAt = null }: { title: string; doneAt?: number | null },
): { id: string; title: string; homeFolder: string } {
  const id = randomUUID()
  const homeFolder = join(orbitHome(), 'projects', id)
  mkdirSync(homeFolder, { recursive: true })
  const now = Date.now()
  db.prepare('INSERT INTO goals (id, title, slug, home_folder, done_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    id, title, id, homeFolder, doneAt, now, now,
  )
  return { id, title, homeFolder }
}

/** Puts a run and its step in a goal, as filing one did before goals were removed: such runs are kept, and still read. */
export function putInGoal(db: DatabaseSync, runId: string, goalId: string): void {
  db.prepare('UPDATE runs SET goal_id = ? WHERE id = ?').run(goalId, runId)
  db.prepare('UPDATE steps SET goal_id = ? WHERE id = (SELECT step_id FROM runs WHERE id = ?)').run(goalId, runId)
}
