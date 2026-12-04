import type { DatabaseSync } from 'node:sqlite'
import type { Provider } from '../../shared/types'
import { stmt } from './db'

/** A queued turn ending (todo_inputs) as stored. */
export interface TodoInputRow {
  id: string
  provider: Provider
  native_ref: string
  turn_key: string
  session_title: string | null
  folder: string | null
  goal_id: string | null
  /** The answer's last characters. Empty, with app_summary and wrap_up null, once consumed longer ago than the retention window (clearConsumedText). */
  final_text: string
  app_summary: string | null
  wrap_up: string | null
  queued_at: number
  consumed_at: number | null
}

/** A turn ending to queue: every todo_inputs column but its id, queued_at and consumed_at. */
export type NewTodoInput = Omit<TodoInputRow, 'id' | 'queued_at' | 'consumed_at'>

/**
 * Queues a turn ending under a fresh id, unless the same turn of the same session is already queued (unique on
 * native_ref and turn_key). Returns whether it was queued.
 */
export function queueInput(db: DatabaseSync, input: NewTodoInput, id: string, queuedAt: number): boolean {
  const result = stmt(
    db,
    `INSERT OR IGNORE INTO todo_inputs (id, provider, native_ref, turn_key, session_title, folder, goal_id, final_text, app_summary, wrap_up, queued_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.provider, input.native_ref, input.turn_key, input.session_title, input.folder, input.goal_id, input.final_text, input.app_summary, input.wrap_up, queuedAt)
  return Number(result.changes) > 0
}

/** The oldest turn endings not yet consumed, at most `limit`, in queue order. */
export function pendingInputs(db: DatabaseSync, limit: number): TodoInputRow[] {
  return stmt(db, 'SELECT * FROM todo_inputs WHERE consumed_at IS NULL ORDER BY queued_at, rowid LIMIT ?').all(limit) as unknown as TodoInputRow[]
}

/** Marks a turn ending consumed (never deleted: an accepted suggestion looks up its source later). */
export function consumeInput(db: DatabaseSync, id: string, at: number): void {
  stmt(db, 'UPDATE todo_inputs SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL').run(at, id)
}

/**
 * Clears what the agent and its app wrote of the turn endings consumed before `before` (epoch ms): the answer's text,
 * the app's summary and its wrap-up; returns how many rows. Only a batch still to send reads them (pendingInputs,
 * batchMessage); what reads a consumed row later (a todo taken from it, an accepted suggestion, queueInput's duplicate
 * check) needs its ids and turn key, so the row stays. The text becomes the empty string, not NULL: its column is NOT
 * NULL, which SQLite cannot drop without rebuilding the table.
 */
export function clearConsumedText(db: DatabaseSync, before: number): number {
  const { changes } = stmt(
    db,
    `UPDATE todo_inputs SET final_text = '', app_summary = NULL, wrap_up = NULL
     WHERE consumed_at IS NOT NULL AND consumed_at < ? AND (final_text != '' OR app_summary IS NOT NULL OR wrap_up IS NOT NULL)`,
  ).run(before)
  return Number(changes)
}

/** The queued turn endings with these ids, keyed by id; an id with no row is left out. */
export function readInputs(db: DatabaseSync, ids: string[]): Map<string, TodoInputRow> {
  const read = stmt(db, 'SELECT * FROM todo_inputs WHERE id = ?')
  return new Map(
    ids.flatMap((id) => {
      const row = read.get(id) as unknown as TodoInputRow | undefined
      return row ? [[id, row] as const] : []
    }),
  )
}

/** Whether a turn ending with this id was ever queued. */
export const inputExists = (db: DatabaseSync, id: string): boolean => stmt(db, 'SELECT 1 FROM todo_inputs WHERE id = ?').get(id) !== undefined

/**
 * A session's or run's follow-up mark (followups_through): the newest completed turn queued (or seen at the first
 * sighting), key null when none had completed yet. A mark with a time and no key was set while Tasks was off
 * without reading the record: what ended after that time is new.
 */
export interface Mark {
  key: string | null
  endedAt: string | null
}

/** The row that holds a mark: an outside session's (external_sessions) or a run's. */
export interface MarkHolder {
  kind: 'session' | 'run'
  id: string
}

const markTable = (kind: MarkHolder['kind']) => (kind === 'session' ? 'external_sessions' : 'runs')

/** The holder's mark: undefined when it was never seen, null when its row is gone. */
export function getMark(db: DatabaseSync, holder: MarkHolder): Mark | null | undefined {
  const row = stmt(db, `SELECT followups_through AS mark FROM ${markTable(holder.kind)} WHERE id = ?`).get(holder.id) as { mark: string | null } | undefined
  if (!row) return null
  return row.mark === null ? undefined : (JSON.parse(row.mark) as Mark)
}

export function setMark(db: DatabaseSync, holder: MarkHolder, mark: Mark): void {
  stmt(db, `UPDATE ${markTable(holder.kind)} SET followups_through = ? WHERE id = ?`).run(JSON.stringify(mark), holder.id)
}
