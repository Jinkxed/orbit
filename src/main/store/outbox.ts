import type { DatabaseSync } from 'node:sqlite'
import type { UserMessage } from '../../shared/attachments'
import type { ShellRun } from '../../shared/shell'
import { stmt } from './sqlite'

/**
 * What an outbox entry holds: the message as it goes (its files saved under Orbit's attachments folder), the shell
 * commands a held reply carries, and `recorded` once a run's log shows it (refused after that), so its files stay.
 */
export type OutboxMessage = UserMessage & { shells?: ShellRun[]; recorded?: true }

export type OutboxKind = 'run' | 'outside'

export interface OutboxRow {
  id: number
  key: string
  message: OutboxMessage
  error: string | null
  /** Its send was under way when the last Orbit stopped. */
  sending: boolean
}

export function insertOutbox(db: DatabaseSync, kind: OutboxKind, key: string, message: OutboxMessage): number {
  const res = stmt(db, 'INSERT INTO outbox (kind, key, message, created_at) VALUES (?, ?, ?, ?)').run(kind, key, JSON.stringify(message), Date.now())
  return Number(res.lastInsertRowid)
}

export function updateOutbox(db: DatabaseSync, id: number, message: OutboxMessage, error: string | null, sending: boolean): void {
  stmt(db, 'UPDATE outbox SET message = ?, error = ?, sending = ? WHERE id = ?').run(JSON.stringify(message), error, sending ? 1 : 0, id)
}

export function deleteOutbox(db: DatabaseSync, id: number): void {
  stmt(db, 'DELETE FROM outbox WHERE id = ?').run(id)
}

/** Every row of `kind`, by key, each key's rows in the order they were held. */
export function listOutbox(db: DatabaseSync, kind: OutboxKind): OutboxRow[] {
  const rows = stmt(db, 'SELECT id, key, message, error, sending FROM outbox WHERE kind = ? ORDER BY id').all(kind) as {
    id: number
    key: string
    message: string
    error: string | null
    sending: number
  }[]
  return rows.map((r) => ({ id: r.id, key: r.key, message: JSON.parse(r.message) as OutboxMessage, error: r.error, sending: r.sending === 1 }))
}
