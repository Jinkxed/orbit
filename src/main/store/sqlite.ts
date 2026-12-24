import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'

/** A stored epoch-ms time as ISO text; null stays null. */
export const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString())

/** Fixed string constants as a SQL IN list: ('a', 'b'). Never for user input. */
export const sqlList = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(', ')

/** Rows grouped by key, each group in row order, the groups in the order their keys first appear. */
export function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const row of rows) {
    const k = key(row)
    const list = out.get(k)
    if (list) list.push(row)
    else out.set(k, [row])
  }
  return out
}

const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>()

/** A prepared statement, compiled once per database and reused: the hot store calls run on every CLI event. */
export function stmt(db: DatabaseSync, sql: string): StatementSync {
  let cache = statements.get(db)
  if (!cache) statements.set(db, (cache = new Map()))
  let s = cache.get(sql)
  if (!s) cache.set(sql, (s = db.prepare(sql)))
  return s
}

/** Per database with an open transaction: what to undo in memory if it rolls back, and what to run once it commits. */
const openTransactions = new WeakMap<DatabaseSync, { undo: (() => void)[]; then: (() => void)[] }>()

/**
 * Runs fn in one transaction: committed when it returns, rolled back when it throws. A call inside another
 * transaction joins it, so store helpers can be atomic alone and still compose into a caller's transaction.
 */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  if (openTransactions.has(db)) return fn()
  const hooks = { undo: [] as (() => void)[], then: [] as (() => void)[] }
  db.exec('BEGIN')
  openTransactions.set(db, hooks)
  let result: T
  try {
    result = fn()
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    for (const undo of hooks.undo) undo()
    throw err
  } finally {
    openTransactions.delete(db)
  }
  // The writes are in whatever a hook does: each runs on its own, and one that throws is logged, never skipping the
  // rest nor failing a transaction that committed.
  for (const then of hooks.then) {
    try {
      then()
    } catch (err) {
      console.error(`[orbit] a hook after a commit failed: ${errorMessage(err)}`)
    }
  }
  return result
}

/**
 * Runs `then` once the outermost open transaction commits (never if it rolls back), or at once outside one: for what
 * must only follow writes that are in, such as telling observers about them. A deferred `then` that throws is logged.
 */
export function afterCommit(db: DatabaseSync, then: () => void): void {
  const open = openTransactions.get(db)
  if (open) open.then.push(then)
  else then()
}

/**
 * Inside a transaction: runs `undo` if the outermost transaction rolls back, so in-memory state derived from its
 * writes cannot outlive them. Outside one there is nothing to roll back, and it does nothing.
 */
export function onRollback(db: DatabaseSync, undo: () => void): void {
  openTransactions.get(db)?.undo.push(undo)
}

export const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
