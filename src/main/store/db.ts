import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { StatementSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { COMPARISON_ACTIONS } from '../../shared/types'
import schema from './schema.sql?raw'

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

/**
 * Run columns added after plan 1 shipped the runs table; CREATE TABLE IF NOT EXISTS never adds them to an existing
 * database. Tables new since then are created whole from schema.sql, the source of truth.
 */
const ADDED_RUN_COLUMNS: { column: string; decl: string }[] = [
  { column: 'generated_title', decl: 'TEXT' },
  { column: 'update_line', decl: 'TEXT' },
  { column: 'files_truncated', decl: 'INTEGER NOT NULL DEFAULT 0' },
  { column: 'artifacts_scanned_at', decl: 'INTEGER' },
  { column: 'artifacts_scanned_seq', decl: 'INTEGER NOT NULL DEFAULT 0' },
  { column: 'recovery_checked_at', decl: 'INTEGER' },
  { column: 'followups_through', decl: 'TEXT' },
  { column: 'done_at', decl: 'INTEGER' },
  { column: 'parent_ref', decl: 'TEXT' },
  { column: 'waits_on_you_at', decl: 'INTEGER' },
  { column: 'fast', decl: 'INTEGER NOT NULL DEFAULT 0' },
  { column: 'keeper_state', decl: 'TEXT' },
  { column: 'keeper_lines', decl: 'TEXT' },
  { column: 'stopping_at', decl: 'INTEGER' },
  { column: 'stop_shortfall', decl: 'TEXT' },
]

const ADDED_EXTERNAL_COLUMNS: { column: string; decl: string }[] = [
  { column: 'started_in', decl: 'TEXT' },
  { column: 'last_turn', decl: 'TEXT' },
  { column: 'record_activity_at', decl: 'INTEGER' },
  { column: 'imported_through', decl: 'INTEGER' },
  { column: 'driven_at', decl: 'INTEGER' },
  { column: 'record_sig', decl: 'TEXT' },
  { column: 'session_started_at', decl: 'INTEGER' },
  { column: 'desktop_session_id', decl: 'TEXT' },
  { column: 'awaiting_user', decl: 'INTEGER' },
  { column: 'desktop_awaiting', decl: 'INTEGER' },
  { column: 'waits_on_you', decl: 'INTEGER' },
  { column: 'waiting_judged_at', decl: 'INTEGER' },
  { column: 'waiting_turn_ended_at', decl: 'INTEGER' },
  { column: 'seen_at', decl: 'INTEGER' },
  { column: 'marked_done_at', decl: 'INTEGER' },
  { column: 'followups_through', decl: 'TEXT' },
  { column: 'parent_ref', decl: 'TEXT' },
  { column: 'desktop_running', decl: 'INTEGER' },
  { column: 'background_job_list', decl: 'TEXT' },
  { column: 'session_step', decl: 'TEXT' },
]

/** Adds each column the table lacks; CREATE TABLE IF NOT EXISTS never adds columns to a table that already exists. */
function addMissingColumns(db: DatabaseSync, table: string, columns: { column: string; decl: string }[]): void {
  const have = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name))
  for (const { column, decl } of columns) {
    if (!have.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
  }
}

/** The tables whose goal_id became nullable for goal-less runs: steps before runs, which reference them. */
const GOAL_OPTIONAL_TABLES = ['steps', 'runs'] as const

const goalIdRequired = (db: DatabaseSync, table: string): boolean =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; notnull: number }[]).some((c) => c.name === 'goal_id' && c.notnull === 1)

/** The foreign key violations in the whole database, each as one comparable string. */
const foreignKeyViolations = (db: DatabaseSync): Set<string> => new Set(db.prepare('PRAGMA foreign_key_check').all().map((v) => JSON.stringify(v)))

/**
 * Rebuilds steps and runs with goal_id nullable, on a database made before goal-less runs (SQLite cannot drop a NOT
 * NULL in place). Each table is recreated from its own stored definition with only that constraint removed, so every
 * column added since (and its default) is kept; rows are copied with their rowid (run order and event cursors read
 * it). Foreign keys are off for the swap (a no-op inside a transaction, so it is set before BEGIN) and legacy ALTER
 * TABLE is on for the rename, so the tables that reference runs and steps keep naming them and the search view that
 * reads runs is not re-checked mid-swap. The swap is one transaction and is refused if it would add a foreign key
 * violation. Indexes and triggers go with the old table; the caller reapplies the schema to recreate them.
 * Returns whether anything was rebuilt.
 */
function makeGoalOptional(db: DatabaseSync): boolean {
  const tables = GOAL_OPTIONAL_TABLES.filter((t) => goalIdRequired(db, t))
  if (tables.length === 0) return false
  const foreignKeys = (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys
  db.exec('PRAGMA foreign_keys = OFF')
  db.exec('PRAGMA legacy_alter_table = ON')
  try {
    const violationsBefore = foreignKeyViolations(db)
    transaction(db, () => {
      for (const table of tables) {
        const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string }
        const rebuilt = sql
          .replace(/^CREATE TABLE(?: IF NOT EXISTS)?\s+"?\w+"?/i, `CREATE TABLE ${table}_new`)
          .replace(/\bgoal_id\s+TEXT\s+NOT\s+NULL\b/i, 'goal_id TEXT')
        if (rebuilt === sql || /\bgoal_id\s+TEXT\s+NOT\s+NULL\b/i.test(rebuilt)) throw new Error(`Cannot rebuild ${table}: unexpected definition`)
        const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => `"${c.name}"`).join(', ')
        db.exec(rebuilt)
        db.exec(`INSERT INTO ${table}_new (rowid, ${columns}) SELECT rowid, ${columns} FROM ${table}`)
        db.exec(`DROP TABLE ${table}`)
        db.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`)
      }
      const added = [...foreignKeyViolations(db)].filter((v) => !violationsBefore.has(v))
      if (added.length > 0) throw new Error(`Rebuilding ${tables.join(' and ')} broke references: ${added.slice(0, 3).join('; ')}`)
    })
  } finally {
    db.exec('PRAGMA legacy_alter_table = OFF')
    db.exec(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`)
  }
  return true
}

export function migrate(db: DatabaseSync): void {
  db.exec(schema)
  addMissingColumns(db, 'runs', ADDED_RUN_COLUMNS)
  // external_sessions shipped on build/outside before these columns; a database made then lacks them.
  addMissingColumns(db, 'external_sessions', ADDED_EXTERNAL_COLUMNS)
  // todos shipped before task groups and sends.
  addMissingColumns(db, 'todos', [
    { column: 'group_id', decl: 'TEXT REFERENCES task_groups(id)' },
    { column: 'run_id', decl: 'TEXT' },
    { column: 'sent_at', decl: 'INTEGER' },
  ])
  // for_you_session shipped on build/for-you before retired_at, and before archived_at.
  addMissingColumns(db, 'for_you_session', [
    { column: 'retired_at', decl: 'INTEGER' },
    { column: 'archived_at', decl: 'INTEGER' },
  ])
  // Goal-less runs: goal_id was NOT NULL on steps and runs before them. Once rebuilt, the schema is applied again
  // for the indexes and search triggers the old tables took with them.
  if (makeGoalOptional(db)) db.exec(schema)
  // Goals were removed (2026-12-08, TOOL-328): every run and step filed in one comes back as a session on the board, a
  // run of a goal marked done as done (Previous work). Soft: which goal each was in stays in former_goal_id, and the
  // goals rows and the decisions, files and comparisons keyed to them are kept. Changing goal_id moves each run's rows
  // into session search (session_search_loose_upd). A goal's pin names no card now, so its layout row goes (a
  // board_cards row with neither a group nor a pin is removed; a goal card was never in a group).
  addMissingColumns(db, 'runs', [{ column: 'former_goal_id', decl: 'TEXT' }])
  addMissingColumns(db, 'steps', [{ column: 'former_goal_id', decl: 'TEXT' }])
  // movedOnSinceSql matches runs by the goal they are or were in: indexed, or every run read scans runs.
  db.exec('CREATE INDEX IF NOT EXISTS idx_runs_goal_line ON runs(coalesce(goal_id, former_goal_id))')
  db.exec(`UPDATE runs SET done_at = (SELECT g.done_at FROM goals g WHERE g.id = runs.goal_id)
    WHERE goal_id IN (SELECT id FROM goals WHERE done_at IS NOT NULL) AND done_at IS NULL AND status NOT IN ('starting', 'running')`)
  // A goal's second opinions and reviews stay in it: they answered its other runs and are no sessions of their own (the
  // board keeps comparison folders off it too).
  const comparison = `action IN (${sqlList(COMPARISON_ACTIONS)})`
  db.exec(`UPDATE runs SET former_goal_id = goal_id, goal_id = NULL
    WHERE goal_id IS NOT NULL AND step_id NOT IN (SELECT id FROM steps WHERE ${comparison})`)
  db.exec(`UPDATE steps SET former_goal_id = goal_id, goal_id = NULL WHERE goal_id IS NOT NULL AND (action IS NULL OR NOT ${comparison})`)
  db.exec("DELETE FROM board_cards WHERE card_key LIKE 'goal:%'")
  // Side sessions by their parent (the session tools walk a card's family), and tasks by their group and by the run
  // they were sent to: here, not in the schema, as these columns came by addMissingColumns above, and after any
  // rebuild, which drops a table's indexes.
  db.exec('CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs(parent_ref)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_external_sessions_parent ON external_sessions(provider, parent_ref)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_todos_group ON todos(group_id)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_todos_run ON todos(run_id)')
  // Claude runs Orbit started before their sessions got rows (trackOrbitSession): one driven row each, once.
  db.exec(`INSERT INTO external_sessions (id, provider, native_ref, folder, title, first_message, last_activity_at, state, run_id, driven_at, created_at)
    SELECT lower(hex(randomblob(16))), r.provider, r.native_ref, r.folder, NULL, coalesce(r.title, ''), coalesce(r.last_event_at, r.started_at, 0),
      'filed', r.id, coalesce(r.last_event_at, r.started_at, 0), coalesce(r.started_at, 0)
    FROM runs r
    WHERE r.provider = 'claude' AND r.origin = 'orbit' AND r.native_ref IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM external_sessions e WHERE e.run_id = r.id OR (e.provider = r.provider AND e.native_ref = r.native_ref))
      AND r.rowid = (SELECT max(r2.rowid) FROM runs r2 WHERE r2.provider = r.provider AND r2.native_ref = r.native_ref)`)
}

/**
 * Opens (creating the parent folder if needed) the Orbit database, with WAL and foreign keys on. Under WAL,
 * synchronous NORMAL stays consistent and only risks the last commits on power loss, not corruption.
 */
export function openDb(file: string): DatabaseSync {
  mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA foreign_keys = ON')
  migrate(db)
  return db
}
