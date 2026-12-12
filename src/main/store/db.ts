import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { StatementSync } from 'node:sqlite'
import { sessionCardKey } from '../../shared/board'
import { errorMessage } from '../../shared/errors'
import { NIGHT_GROUP_ID } from '../../shared/shifts'
import type { Provider } from '../../shared/types'
// board.ts imports this module too; dropCoworkEra only calls into it once both have loaded.
import { dropCard } from './board'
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
  { column: 'extra_folders', decl: 'TEXT' },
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
  { column: 'seen_at', decl: 'INTEGER' },
  { column: 'marked_done_at', decl: 'INTEGER' },
  { column: 'followups_through', decl: 'TEXT' },
  { column: 'parent_ref', decl: 'TEXT' },
  { column: 'desktop_running', decl: 'INTEGER' },
  { column: 'background_job_list', decl: 'TEXT' },
  { column: 'session_step', decl: 'TEXT' },
]

/** The table's column names; none for a table it does not have. */
const columnNames = (db: DatabaseSync, table: string): Set<string> =>
  new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name))

/** Adds each column the table lacks; CREATE TABLE IF NOT EXISTS never adds columns to a table that already exists. */
function addMissingColumns(db: DatabaseSync, table: string, columns: { column: string; decl: string }[]): void {
  const have = columnNames(db, table)
  for (const { column, decl } of columns) {
    if (!have.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
  }
}

const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined

/** Drops each of the table's columns it still has. */
function dropColumns(db: DatabaseSync, table: string, columns: string[]): void {
  const have = columnNames(db, table)
  for (const column of columns) if (have.has(column)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
}

/** The goal-era tables, each before any table it references. */
const GOAL_ERA_TABLES = ['handoffs', 'comparisons', 'artifact_versions', 'artifacts', 'decisions', 'steps', 'goals']

/**
 * Before goal-era data is dropped, a copy of the whole database as it stands, once, in the data root's backups folder:
 * nothing is lost for good. A database with no file (in memory) has nothing to copy.
 */
function snapshotBeforeGoalRemoval(db: DatabaseSync): void {
  const main = (db.prepare('PRAGMA database_list').all() as { name: string; file: string }[]).find((d) => d.name === 'main')
  if (!main?.file) return
  const folder = join(dirname(main.file), 'backups')
  const target = join(folder, 'orbit-before-goal-removal.db')
  if (existsSync(target)) return
  mkdirSync(folder, { recursive: true })
  db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`)
}

/**
 * Takes out what goals left in a database made before they were removed (TOOL-328, TOOL-341): their tables, the
 * goal_id columns, the run columns only goals wrote, and steps (a goal's units of work, one run each), whose
 * instruction moves onto its run. A run that was in a goal stays, as a session on the board: done when its goal was
 * done or it was a second opinion or review (which answered other runs), and waiting on no one, as Chad may have moved
 * past its question in the goal. It runs before the schema is applied, and drops the search view and triggers first
 * (the schema recreates them): SQLite refuses to drop a column a view or trigger names. The database is copied first
 * (snapshotBeforeGoalRemoval), then changed in one transaction; a database without goals has nothing to take out.
 */
function dropGoalEra(db: DatabaseSync): void {
  if (!hasTable(db, 'goals')) return
  snapshotBeforeGoalRemoval(db)
  transaction(db, () => {
    const runColumns = columnNames(db, 'runs')
    const now = Date.now()
    if (runColumns.has('goal_id') && runColumns.has('done_at')) {
      db.prepare(`UPDATE runs SET done_at = (SELECT g.done_at FROM goals g WHERE g.id = runs.goal_id)
        WHERE done_at IS NULL AND goal_id IN (SELECT id FROM goals WHERE done_at IS NOT NULL) AND status NOT IN ('starting', 'running')`).run()
    }
    if (runColumns.has('step_id') && runColumns.has('done_at') && columnNames(db, 'steps').has('action')) {
      db.prepare(`UPDATE runs SET done_at = ? WHERE done_at IS NULL AND status NOT IN ('starting', 'running')
        AND step_id IN (SELECT id FROM steps WHERE action IN ('second_opinion', 'review'))`).run(now)
    }
    const inGoal = ['goal_id', 'former_goal_id'].filter((c) => runColumns.has(c)).map((c) => `${c} IS NOT NULL`).join(' OR ')
    if (inGoal && runColumns.has('waits_on_you_at')) db.exec(`UPDATE runs SET waits_on_you_at = NULL WHERE ${inGoal}`)
    if (inGoal && columnNames(db, 'external_sessions').has('waits_on_you')) {
      db.exec(`UPDATE external_sessions SET waits_on_you = 0 WHERE waits_on_you = 1 AND run_id IN (SELECT id FROM runs WHERE ${inGoal})`)
    }
    const searchTriggers = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND (name GLOB 'search_*' OR name GLOB 'session_search_*')")
      .all() as { name: string }[]
    for (const { name } of searchTriggers) db.exec(`DROP TRIGGER "${name}"`)
    db.exec('DROP VIEW IF EXISTS session_search_rows')
    // The goal search index's own view and tables, on a database from before TOOL-328.
    db.exec('DROP VIEW IF EXISTS search_rows')
    db.exec('DROP TABLE IF EXISTS search_fts')
    db.exec('DROP TABLE IF EXISTS search_index')
    // Indexes on the run columns that go: SQLite refuses to drop an indexed column.
    for (const index of ['idx_runs_goal', 'idx_runs_goal_line', 'idx_runs_step']) db.exec(`DROP INDEX IF EXISTS ${index}`)
    if (hasTable(db, 'steps')) {
      addMissingColumns(db, 'runs', [{ column: 'instruction', decl: "TEXT NOT NULL DEFAULT ''" }])
      db.exec("UPDATE runs SET instruction = coalesce((SELECT s.instruction FROM steps s WHERE s.id = runs.step_id), '')")
    }
    dropColumns(db, 'runs', ['step_id', 'goal_id', 'former_goal_id', 'update_line', 'files_truncated', 'artifacts_scanned_at', 'artifacts_scanned_seq'])
    dropColumns(db, 'todos', ['goal_id'])
    dropColumns(db, 'todo_inputs', ['goal_id'])
    // waiting_turn_ended_at only served the rule that settled a question once a later step started in its goal.
    dropColumns(db, 'external_sessions', ['suggested_goal_id', 'suggestion_source', 'suggestion_tried_at', 'waiting_turn_ended_at'])
    for (const table of GOAL_ERA_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
    // A goal's pin names no card (a board_cards row with neither a group nor a pin is removed).
    if (hasTable(db, 'board_cards')) db.exec("DELETE FROM board_cards WHERE card_key LIKE 'goal:%'")
  })
}

/**
 * Takes out what Claude Cowork support left in a database made while Orbit had it (TOOL-354, removed 2026-12-09): the
 * sessions listed from Cowork (started_in 'cowork') and the column that pointed a converted one at the run continuing
 * it. Each such session leaves the board as a dismissed one does (dropCard: out of its group, unpinned) and its row is
 * deleted; one filed as a run keeps its row and card, which are the run's, now marked started in Claude. The runs those
 * sessions were continued as are ordinary Claude Code runs and stay. It runs last in migrate, on the current schema,
 * since it calls into the board (dropCard). A database without that column has nothing to take out, so this runs once.
 */
function dropCoworkEra(db: DatabaseSync): void {
  if (!hasTable(db, 'external_sessions') || !columnNames(db, 'external_sessions').has('continued_run_id')) return
  transaction(db, () => {
    const rows = db.prepare("SELECT provider, native_ref, state FROM external_sessions WHERE started_in = 'cowork'").all() as {
      provider: Provider
      native_ref: string
      state: string
    }[]
    for (const r of rows) if (r.state !== 'filed') dropCard(db, sessionCardKey(r.provider, r.native_ref))
    db.exec("DELETE FROM external_sessions WHERE started_in = 'cowork' AND state != 'filed'")
    db.exec("UPDATE external_sessions SET started_in = 'claude' WHERE started_in = 'cowork'")
    dropColumns(db, 'external_sessions', ['continued_run_id'])
  })
}

/** The first Shifts' tables (TOOL-414), each before any table it references. */
const SHIFTS_V1_TABLES = ['shift_verifications', 'shift_decisions', 'shift_reports', 'shift_attempts', 'shift_items', 'shifts']

/**
 * Takes out what the first Shifts left (TOOL-414, replaced on 2026-12-10 by TOOL-448): its tables, whose shift_items has
 * another shape than today's, and the runs column that marked a contained worker. Pre-launch, so nothing is carried
 * over: the sessions its workers ran stay as ordinary sessions. It runs before the schema is applied, which would
 * otherwise keep the old shift_items and fail on its new indexes. A database without the old `shifts` table has
 * nothing to take out, so this runs once.
 */
function dropShiftsV1(db: DatabaseSync): void {
  if (!columnNames(db, 'shifts').has('brief')) return
  transaction(db, () => {
    for (const table of SHIFTS_V1_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
    dropColumns(db, 'runs', ['execution'])
  })
}

export function migrate(db: DatabaseSync): void {
  dropGoalEra(db)
  dropShiftsV1(db)
  db.exec(schema)
  // The built-in Night shift group, always there (it is never removed or renamed).
  db.prepare("INSERT OR IGNORE INTO shift_groups (id, name, kind, created_at) VALUES (?, 'Night shift', 'night', 0)").run(NIGHT_GROUP_ID)
  addMissingColumns(db, 'runs', ADDED_RUN_COLUMNS)
  // external_sessions shipped on build/outside before these columns; a database made then lacks them.
  addMissingColumns(db, 'external_sessions', ADDED_EXTERNAL_COLUMNS)
  // todos shipped before task groups and sends.
  addMissingColumns(db, 'todos', [
    { column: 'group_id', decl: 'TEXT REFERENCES task_groups(id)' },
    { column: 'run_id', decl: 'TEXT' },
    { column: 'sent_at', decl: 'INTEGER' },
    { column: 'kind', decl: "TEXT NOT NULL DEFAULT 'yours' CHECK (kind IN ('yours', 'agent', 'check'))" },
    { column: 'kind_at', decl: 'INTEGER' },
  ])
  // session_notices shipped before it kept which were Needs you's: those it kept then show as news, and age out.
  addMissingColumns(db, 'session_notices', [{ column: 'needs_you', decl: 'INTEGER NOT NULL DEFAULT 0' }])
  // task_groups shipped before extra folders.
  addMissingColumns(db, 'task_groups', [{ column: 'extra_folders', decl: 'TEXT' }])
  // todo_events shipped before close reasons.
  addMissingColumns(db, 'todo_events', [{ column: 'why', decl: 'TEXT' }])
  // shift_items shipped before the sweep of old items.
  addMissingColumns(db, 'shift_items', [
    { column: 'common_dir', decl: 'TEXT' },
    { column: 'tidied_at', decl: 'INTEGER' },
  ])
  // for_you_session shipped on build/for-you before retired_at, and before archived_at.
  addMissingColumns(db, 'for_you_session', [
    { column: 'retired_at', decl: 'INTEGER' },
    { column: 'archived_at', decl: 'INTEGER' },
    { column: 'prompt_version', decl: 'TEXT' },
  ])
  // Side sessions by their parent (the session tools walk a card's family), and tasks by their group and by the run
  // they were sent to: here, not in the schema, as these columns came by addMissingColumns above.
  db.exec('CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs(parent_ref)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_external_sessions_parent ON external_sessions(provider, parent_ref)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_todos_group ON todos(group_id)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_todos_run ON todos(run_id)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_todos_kind ON todos(kind, state)')
  // Claude runs Orbit started before their sessions got rows (trackOrbitSession): one driven row each, once.
  db.exec(`INSERT INTO external_sessions (id, provider, native_ref, folder, title, first_message, last_activity_at, state, run_id, driven_at, created_at)
    SELECT lower(hex(randomblob(16))), r.provider, r.native_ref, r.folder, NULL, coalesce(r.title, ''), coalesce(r.last_event_at, r.started_at, 0),
      'filed', r.id, coalesce(r.last_event_at, r.started_at, 0), coalesce(r.started_at, 0)
    FROM runs r
    WHERE r.provider = 'claude' AND r.origin = 'orbit' AND r.native_ref IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM external_sessions e WHERE e.run_id = r.id OR (e.provider = r.provider AND e.native_ref = r.native_ref))
      AND r.rowid = (SELECT max(r2.rowid) FROM runs r2 WHERE r2.provider = r.provider AND r2.native_ref = r.native_ref)`)
  dropCoworkEra(db)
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
