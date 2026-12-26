// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runRows } from '../../../src/main/outside/file'
import { searchSessions } from '../../../src/main/outside/sessionSearch'
import { dbPath, orbitHome } from '../../../src/main/paths'
import { afterCommit, iso, onRollback, openDb, openOrbitDb, transaction } from '../../../src/main/store/db'
import { makeGroup, setPinned } from '../../../src/main/store/board'
import { getExternalSession, setAppStates, upsertExternalSession } from '../../../src/main/store/external'
import { DOT_PARENT_REF } from '../../../src/shared/dot'
import { createRun, getRun } from '../../../src/main/store/runs'
import { ensureSessionIndex } from '../../../src/main/store/sessionIndex'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-test-'))
  process.env['ORBIT_HOME'] = root
})
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** A database file at dbPath() made by hand, as an older Orbit left it, without migrate. */
function oldDatabase(): DatabaseSync {
  mkdirSync(dirname(dbPath()), { recursive: true })
  return new DatabaseSync(dbPath())
}

const columnsOf = (db: DatabaseSync, table: string) => db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; notnull: number }[]
const columnNames = (db: DatabaseSync, table: string) => columnsOf(db, table).map((c) => c.name)

/** Each row without the named columns. */
const without = (rows: Record<string, unknown>[], columns: string[]) =>
  rows.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => !columns.includes(k))))

const HOME = '/Users/placeholder'

/** The goal-era tables. */
const GOAL_TABLES = ['goals', 'steps', 'decisions', 'artifacts', 'artifact_versions', 'comparisons', 'handoffs']
/** The run columns only goals wrote. */
const GOAL_RUN_COLUMNS = ['step_id', 'goal_id', 'former_goal_id', 'update_line', 'files_truncated', 'artifacts_scanned_at', 'artifacts_scanned_seq']
const GOAL_SESSION_COLUMNS = ['suggested_goal_id', 'suggestion_source', 'suggestion_tried_at', 'waiting_turn_ended_at']
/** Every search trigger the schema makes, and no other. */
const SEARCH_TRIGGERS = [
  'large_message_search_pending_move',
  'message_search_delete',
  'message_search_run_move',
  'session_search_fts_del',
  'session_search_fts_ins',
  'session_search_outside_del',
  'session_search_outside_ins',
  'session_search_outside_upd',
  'session_search_run_ins',
  'session_search_run_upd',
  'session_search_title_ins',
  'session_search_title_upd',
]

/**
 * The tables goals touched, as schema.sql made them before goals were taken out, comments removed: goals and
 * steps, runs that point at both, the sessions and tasks that named a goal, the tables keyed to goals, steps and runs,
 * and session search over goal-less runs, reading each run's instruction through its step. migrate makes the rest.
 */
const GOAL_ERA_SCHEMA = `
CREATE TABLE goals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  icon TEXT,
  color TEXT,
  tab_position INTEGER,
  tab_open INTEGER NOT NULL DEFAULT 1,
  home_folder TEXT,
  done_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE steps (
  id TEXT PRIMARY KEY,
  goal_id TEXT REFERENCES goals(id),
  instruction TEXT NOT NULL,
  action TEXT,
  parent_step_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL REFERENCES steps(id),
  goal_id TEXT REFERENCES goals(id),
  provider TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  fast INTEGER NOT NULL DEFAULT 0,
  permission_profile TEXT,
  folder TEXT,
  native_ref TEXT,
  origin TEXT NOT NULL DEFAULT 'orbit',
  status TEXT NOT NULL,
  error TEXT,
  has_output INTEGER NOT NULL DEFAULT 0,
  title TEXT,
  generated_title TEXT,
  update_line TEXT,
  files_truncated INTEGER NOT NULL DEFAULT 0,
  artifacts_scanned_at INTEGER,
  artifacts_scanned_seq INTEGER NOT NULL DEFAULT 0,
  recovery_checked_at INTEGER,
  started_at INTEGER,
  last_event_at INTEGER,
  ended_at INTEGER,
  output_seen_at INTEGER,
  followups_through TEXT,
  done_at INTEGER,
  parent_ref TEXT,
  waits_on_you_at INTEGER,
  keeper_state TEXT,
  keeper_lines TEXT,
  stopping_at INTEGER,
  stop_shortfall TEXT
);
CREATE TABLE events (
  run_id TEXT NOT NULL REFERENCES runs(id),
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (run_id, seq)
);
CREATE TABLE pending_requests (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  provider_request_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  prompt TEXT,
  state TEXT NOT NULL,
  answer TEXT,
  created_at INTEGER NOT NULL,
  answered_at INTEGER,
  UNIQUE (run_id, provider_request_id)
);
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE INDEX idx_steps_goal ON steps(goal_id);
CREATE INDEX idx_runs_goal ON runs(goal_id);
CREATE INDEX idx_runs_step ON runs(step_id);
CREATE INDEX idx_runs_native_ref ON runs(provider, native_ref);
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  path TEXT NOT NULL,
  UNIQUE (goal_id, path)
);
CREATE TABLE artifact_versions (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms REAL NOT NULL,
  ctime_ms REAL NOT NULL,
  ino INTEGER NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id),
  recorded_at INTEGER NOT NULL,
  UNIQUE (artifact_id, sha256)
);
CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  text TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('candidate', 'confirmed', 'dismissed')),
  made_by TEXT NOT NULL CHECK (made_by IN ('chad', 'generated')),
  source_run_id TEXT REFERENCES runs(id),
  evidence TEXT NOT NULL DEFAULT '[]',
  source TEXT CHECK (source IN ('lookup')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_decisions_goal ON decisions(goal_id);
CREATE TABLE handoffs (
  id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL REFERENCES steps(id),
  from_run_id TEXT REFERENCES runs(id),
  packet TEXT NOT NULL,
  removed TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_handoffs_step ON handoffs(step_id);
CREATE TABLE comparisons (
  id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL UNIQUE REFERENCES steps(id),
  goal_id TEXT NOT NULL REFERENCES goals(id),
  kind TEXT NOT NULL CHECK (kind IN ('second_opinion', 'review', 'adopt')),
  source_run_id TEXT REFERENCES runs(id),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('answer', 'file')),
  target_run_id TEXT,
  target_version_id TEXT,
  target_sha256 TEXT,
  snapshot_path TEXT,
  answer_text TEXT,
  packet TEXT NOT NULL,
  removed TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_comparisons_goal ON comparisons(goal_id);
CREATE TABLE external_sessions (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  folder TEXT,
  title TEXT,
  first_message TEXT NOT NULL,
  last_activity_at INTEGER NOT NULL,
  suggested_goal_id TEXT REFERENCES goals(id),
  suggestion_source TEXT CHECK (suggestion_source IN ('folder', 'generated')),
  state TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'filed', 'dismissed')),
  run_id TEXT REFERENCES runs(id),
  suggestion_tried_at INTEGER,
  started_in TEXT,
  last_turn TEXT,
  record_activity_at INTEGER,
  imported_through INTEGER,
  driven_at INTEGER,
  record_sig TEXT,
  session_started_at INTEGER,
  desktop_session_id TEXT,
  awaiting_user INTEGER,
  desktop_awaiting INTEGER,
  waits_on_you INTEGER,
  waiting_judged_at INTEGER,
  waiting_turn_ended_at INTEGER,
  background_job_list TEXT,
  session_step TEXT,
  desktop_running INTEGER,
  seen_at INTEGER,
  marked_done_at INTEGER,
  followups_through TEXT,
  parent_ref TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (provider, native_ref)
);
CREATE INDEX idx_external_sessions_state ON external_sessions(state, last_activity_at);
CREATE INDEX idx_external_sessions_run ON external_sessions(run_id);
CREATE TABLE session_titles (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  title TEXT NOT NULL,
  app_title TEXT,
  sync TEXT CHECK (sync IN ('queued', 'sending', 'failed')),
  sync_error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, native_ref)
);
CREATE TABLE board_groups (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  dissolved_at INTEGER
);
CREATE TABLE task_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  folder TEXT,
  created_by TEXT NOT NULL CHECK (created_by IN ('chad', 'housekeeping')),
  created_at INTEGER NOT NULL,
  board_group_id TEXT REFERENCES board_groups(id),
  batch_id TEXT,
  dissolved_batch_id TEXT,
  deleted_at INTEGER
);
CREATE TABLE todos (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  due_on TEXT,
  goal_id TEXT REFERENCES goals(id),
  origin TEXT NOT NULL CHECK (origin IN ('manual', 'session')),
  source_provider TEXT,
  source_ref TEXT,
  source_turn TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done', 'dismissed')),
  created_by TEXT NOT NULL CHECK (created_by IN ('chad', 'for_you')),
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  closed_by TEXT CHECK (closed_by IN ('chad', 'for_you')),
  deleted_at INTEGER,
  group_id TEXT REFERENCES task_groups(id),
  run_id TEXT,
  sent_at INTEGER
);
CREATE INDEX idx_todos_state ON todos(state, closed_at);
CREATE INDEX idx_todos_source ON todos(source_provider, source_ref);
CREATE TABLE todo_inputs (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  turn_key TEXT NOT NULL,
  session_title TEXT,
  folder TEXT,
  goal_id TEXT REFERENCES goals(id),
  final_text TEXT NOT NULL,
  app_summary TEXT,
  wrap_up TEXT,
  queued_at INTEGER NOT NULL,
  consumed_at INTEGER,
  UNIQUE (native_ref, turn_key)
);
CREATE INDEX idx_todo_inputs_pending ON todo_inputs(consumed_at, queued_at);
CREATE TABLE board_cards (
  card_key TEXT PRIMARY KEY,
  group_id TEXT REFERENCES board_groups(id),
  pinned_at INTEGER,
  pin_position INTEGER
);
CREATE INDEX idx_board_cards_group ON board_cards(group_id);
CREATE INDEX idx_runs_parent ON runs(parent_ref);
CREATE INDEX idx_external_sessions_parent ON external_sessions(provider, parent_ref);
CREATE INDEX idx_todos_group ON todos(group_id);
CREATE INDEX idx_todos_run ON todos(run_id);
CREATE TABLE session_search_index (
  id INTEGER PRIMARY KEY,
  kind TEXT,
  ref_id TEXT,
  text TEXT
);
CREATE INDEX idx_session_search_ref ON session_search_index(kind, ref_id);
CREATE VIRTUAL TABLE session_search_fts USING fts5(
  text, content = 'session_search_index', content_rowid = 'id', tokenize = 'trigram'
);
CREATE TRIGGER session_search_fts_ins AFTER INSERT ON session_search_index BEGIN
  INSERT INTO session_search_fts (rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER session_search_fts_del AFTER DELETE ON session_search_index BEGIN
  INSERT INTO session_search_fts (session_search_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE VIEW session_search_rows (kind, ref_id, text) AS
  SELECT kind, ref_id,
    name || char(10)
    || replace(replace(replace(replace(replace(replace(replace(message,
         '<command-name>/', ' /'), '<command-name>', ' /'), '</command-name>', ' '),
         '<command-message>', ' '), '</command-message>', ' '), '<command-args>', ' '), '</command-args>', ' ')
    || char(10)
    || CASE WHEN folder = home THEN '~'
         WHEN substr(folder, 1, length(home) + 1) = home || '/' THEN '~' || substr(folder, length(home) + 1)
         ELSE coalesce(folder, '') END
  FROM (
    SELECT 'outside' AS kind, es.id AS ref_id, coalesce(st.title, es.title, '') AS name,
        substr(es.first_message, 1, 16000) AS message, es.folder AS folder, h.value AS home
      FROM external_sessions es
      LEFT JOIN session_titles st ON st.provider = es.provider AND st.native_ref = es.native_ref
      LEFT JOIN settings h ON h.key = 'search.home'
      WHERE es.state = 'new'
    UNION ALL
    SELECT 'loose', r.id, coalesce(st.title, r.generated_title, r.title, ''),
        substr(coalesce(s.instruction, ''), 1, 16000) || char(10)
        || coalesce((SELECT substr(es.first_message, 1, 16000) FROM external_sessions es
             WHERE es.run_id = r.id AND r.origin = 'external' ORDER BY es.created_at, es.id LIMIT 1), ''),
        r.folder, h.value
      FROM runs r
      LEFT JOIN steps s ON s.id = r.step_id
      LEFT JOIN session_titles st ON st.provider = r.provider AND st.native_ref = r.native_ref
      LEFT JOIN settings h ON h.key = 'search.home'
      WHERE r.goal_id IS NULL
  );
CREATE TRIGGER session_search_outside_ins AFTER INSERT ON external_sessions BEGIN
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'outside' AND ref_id = new.id;
END;
CREATE TRIGGER session_search_outside_upd AFTER UPDATE OF title, first_message, folder, state, run_id ON external_sessions
WHEN old.title IS NOT new.title OR old.first_message IS NOT new.first_message OR old.folder IS NOT new.folder
  OR old.state IS NOT new.state OR old.run_id IS NOT new.run_id BEGIN
  DELETE FROM session_search_index WHERE kind = 'outside' AND ref_id = old.id;
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'outside' AND ref_id = new.id;
  DELETE FROM session_search_index WHERE kind = 'loose' AND ref_id = new.run_id;
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'loose' AND ref_id = new.run_id;
END;
CREATE TRIGGER session_search_outside_del AFTER DELETE ON external_sessions BEGIN
  DELETE FROM session_search_index WHERE kind = 'outside' AND ref_id = old.id;
END;
CREATE TRIGGER session_search_loose_ins AFTER INSERT ON runs BEGIN
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'loose' AND ref_id = new.id;
END;
CREATE TRIGGER session_search_loose_upd AFTER UPDATE OF generated_title, goal_id, native_ref ON runs
WHEN old.generated_title IS NOT new.generated_title OR old.goal_id IS NOT new.goal_id OR old.native_ref IS NOT new.native_ref BEGIN
  DELETE FROM session_search_index WHERE kind = 'loose' AND ref_id = old.id;
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'loose' AND ref_id = new.id;
END;
CREATE TRIGGER session_search_title_ins AFTER INSERT ON session_titles BEGIN
  DELETE FROM session_search_index WHERE kind = 'outside' AND ref_id = (SELECT id FROM external_sessions WHERE provider = new.provider AND native_ref = new.native_ref);
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows
    WHERE kind = 'outside' AND ref_id = (SELECT id FROM external_sessions WHERE provider = new.provider AND native_ref = new.native_ref);
  DELETE FROM session_search_index WHERE kind = 'loose' AND ref_id IN (SELECT id FROM runs WHERE provider = new.provider AND native_ref = new.native_ref);
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows
    WHERE kind = 'loose' AND ref_id IN (SELECT id FROM runs WHERE provider = new.provider AND native_ref = new.native_ref);
END;
CREATE TRIGGER session_search_title_upd AFTER UPDATE OF title ON session_titles WHEN old.title IS NOT new.title BEGIN
  DELETE FROM session_search_index WHERE kind = 'outside' AND ref_id = (SELECT id FROM external_sessions WHERE provider = new.provider AND native_ref = new.native_ref);
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows
    WHERE kind = 'outside' AND ref_id = (SELECT id FROM external_sessions WHERE provider = new.provider AND native_ref = new.native_ref);
  DELETE FROM session_search_index WHERE kind = 'loose' AND ref_id IN (SELECT id FROM runs WHERE provider = new.provider AND native_ref = new.native_ref);
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows
    WHERE kind = 'loose' AND ref_id IN (SELECT id FROM runs WHERE provider = new.provider AND native_ref = new.native_ref);
END;
`

/** What the original goal search launch added: which goal a run or step was in, and the index on it. */
const TOOL_328_ADDITIONS = `
ALTER TABLE runs ADD COLUMN former_goal_id TEXT;
ALTER TABLE steps ADD COLUMN former_goal_id TEXT;
CREATE INDEX idx_runs_goal_line ON runs(coalesce(goal_id, former_goal_id));
`

/** The goal search index a database last opened before goal search was removed still has, as schema.sql made it then. */
const GOAL_SEARCH_INDEX = `
CREATE TABLE search_index (
  id INTEGER PRIMARY KEY,
  goal_id TEXT,
  kind TEXT,
  ref_id TEXT,
  text TEXT
);
CREATE INDEX idx_search_index_ref ON search_index(kind, ref_id);
CREATE VIRTUAL TABLE search_fts USING fts5(
  text, content = 'search_index', content_rowid = 'id', tokenize = 'trigram'
);
CREATE TRIGGER search_fts_ins AFTER INSERT ON search_index BEGIN
  INSERT INTO search_fts (rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER search_fts_del AFTER DELETE ON search_index BEGIN
  INSERT INTO search_fts (search_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE VIEW search_rows (goal_id, kind, ref_id, text) AS
  SELECT id, 'goal', id, title FROM goals
  UNION ALL SELECT goal_id, 'decision', id, text FROM decisions WHERE state != 'dismissed'
  UNION ALL SELECT goal_id, 'file', id, path FROM artifacts
  UNION ALL SELECT goal_id, 'run', id, title FROM runs WHERE title IS NOT NULL AND title != ''
  UNION ALL SELECT goal_id, 'run', id, generated_title FROM runs
    WHERE generated_title IS NOT NULL AND generated_title != '' AND generated_title IS NOT title;
CREATE TRIGGER search_goal_ins AFTER INSERT ON goals BEGIN
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'goal' AND ref_id = new.id;
END;
CREATE TRIGGER search_goal_upd AFTER UPDATE OF title ON goals BEGIN
  DELETE FROM search_index WHERE kind = 'goal' AND ref_id = old.id;
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'goal' AND ref_id = new.id;
END;
CREATE TRIGGER search_goal_del AFTER DELETE ON goals BEGIN
  DELETE FROM search_index WHERE kind = 'goal' AND ref_id = old.id;
END;
CREATE TRIGGER search_decision_ins AFTER INSERT ON decisions BEGIN
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'decision' AND ref_id = new.id;
END;
CREATE TRIGGER search_decision_upd AFTER UPDATE OF text, state ON decisions BEGIN
  DELETE FROM search_index WHERE kind = 'decision' AND ref_id = old.id;
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'decision' AND ref_id = new.id;
END;
CREATE TRIGGER search_decision_del AFTER DELETE ON decisions BEGIN
  DELETE FROM search_index WHERE kind = 'decision' AND ref_id = old.id;
END;
CREATE TRIGGER search_artifact_ins AFTER INSERT ON artifacts BEGIN
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'file' AND ref_id = new.id;
END;
CREATE TRIGGER search_artifact_upd AFTER UPDATE OF path ON artifacts BEGIN
  DELETE FROM search_index WHERE kind = 'file' AND ref_id = old.id;
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'file' AND ref_id = new.id;
END;
CREATE TRIGGER search_artifact_del AFTER DELETE ON artifacts BEGIN
  DELETE FROM search_index WHERE kind = 'file' AND ref_id = old.id;
END;
CREATE TRIGGER search_run_ins AFTER INSERT ON runs BEGIN
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'run' AND ref_id = new.id;
END;
CREATE TRIGGER search_run_upd AFTER UPDATE OF title, generated_title, goal_id ON runs BEGIN
  DELETE FROM search_index WHERE kind = 'run' AND ref_id = old.id;
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'run' AND ref_id = new.id;
END;
CREATE TRIGGER search_run_del AFTER DELETE ON runs BEGIN
  DELETE FROM search_index WHERE kind = 'run' AND ref_id = old.id;
END;
`

/**
 * Rows in every goal-era table: a goal marked done and an open one; a board run, a run in the done goal, and a second
 * opinion in the open goal (each run with its step); the sessions, tasks, decisions, files, handoffs and comparisons
 * keyed to them; and a goal's pin beside a session's. The runs' rowids are spaced and out of id order, so a kept rowid
 * is told from a renumbered one. The session index is filled from the old view, as the launch before left it.
 */
function seedGoalEra(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO goals (id, title, slug, done_at, created_at, updated_at) VALUES
      ('g-open', 'Open goal', 'open-goal', NULL, 1, 1), ('g-done', 'Shipped goal', 'shipped-goal', 5000, 1, 1);
    INSERT INTO steps (id, goal_id, instruction, action, parent_step_id, created_at) VALUES
      ('s-memo', NULL, 'Draft the quokkafish memo', NULL, NULL, 1),
      ('s-invoices', 'g-done', 'Reconcile the zebracorn invoices', NULL, NULL, 2),
      ('s-opinion', 'g-open', 'Second opinion on the pangolinox memo', 'second_opinion', 's-memo', 3);
    INSERT INTO runs (rowid, id, step_id, goal_id, provider, model, permission_profile, folder, native_ref, origin, status, title,
        generated_title, update_line, files_truncated, artifacts_scanned_at, artifacts_scanned_seq, started_at, last_event_at, done_at, waits_on_you_at) VALUES
      (30, 'r-invoices', 's-invoices', 'g-done', 'claude', 'claude-opus-5-5', 'auto', '/opt/work', 'n-invoices', 'orbit', 'completed', 'Reconcile invoices',
        NULL, 'Reconciled 12 invoices', 1, 40, 7, 2000, 2500, NULL, 2500),
      (10, 'r-memo', 's-memo', NULL, 'claude', 'claude-opus-5-5', 'auto', '${HOME}/notes', 'n-memo', 'external', 'idle', 'Memo',
        'Quokkafish memo', NULL, 0, NULL, 0, 1000, 1500, NULL, 1500),
      (20, 'r-opinion', 's-opinion', 'g-open', 'codex', 'gpt-6.2-sol', 'auto', '/opt/work', NULL, 'orbit', 'completed', 'Second opinion',
        NULL, NULL, 0, NULL, 0, 3000, 3500, NULL, NULL);
    INSERT INTO events (run_id, seq, type, payload, at) VALUES
      ('r-invoices', 1, 'message', '{}', 1), ('r-invoices', 2, 'turn.completed', '{}', 2), ('r-opinion', 1, 'message', '{}', 3);
    INSERT INTO pending_requests (id, run_id, provider_request_id, kind, state, created_at) VALUES ('p-1', 'r-memo', 'q-1', 'approval', 'open', 4);
    INSERT INTO external_sessions (id, provider, native_ref, folder, title, first_message, last_activity_at, suggested_goal_id,
        suggestion_source, state, run_id, suggestion_tried_at, record_activity_at, waits_on_you, created_at) VALUES
      ('e-memo', 'claude', 'n-memo', '${HOME}/notes', 'Memo session', 'Draft the quokkafish memo', 10, 'g-open', 'folder', 'filed', 'r-memo', 9, 11, 1, 1),
      ('e-invoices', 'claude', 'n-invoices', '/opt/work', 'Invoices session', 'Reconcile the zebracorn invoices', 12, NULL, NULL, 'filed', 'r-invoices', NULL, 13, 1, 2),
      ('e-trip', 'codex', 'n-trip', '/opt/trip', NULL, 'Plan the axolotlgnu trip', 20, 'g-open', 'generated', 'new', NULL, 19, 21, NULL, 3);
    INSERT INTO todos (id, text, due_on, goal_id, origin, source_provider, source_ref, state, created_by, created_at) VALUES
      ('t-1', 'Send the zebracorn invoices', '2026-12-10', 'g-done', 'session', 'claude', 'n-memo', 'open', 'chad', 1);
    INSERT INTO todo_inputs (id, provider, native_ref, turn_key, session_title, folder, goal_id, final_text, queued_at) VALUES
      ('ti-1', 'claude', 'n-memo', 'turn-1', 'Memo', '/opt/work', 'g-open', 'The memo is drafted', 5);
    INSERT INTO decisions (id, goal_id, text, state, made_by, source_run_id, created_at, updated_at) VALUES
      ('d-1', 'g-open', 'Cap liability at 12 months', 'confirmed', 'chad', 'r-opinion', 1, 1);
    INSERT INTO artifacts (id, goal_id, path) VALUES ('a-1', 'g-done', '/opt/work/invoices.csv');
    INSERT INTO artifact_versions (id, artifact_id, sha256, size, mtime_ms, ctime_ms, ino, run_id, recorded_at) VALUES
      ('v-1', 'a-1', 'abc', 10, 1, 1, 1, 'r-invoices', 2);
    INSERT INTO handoffs (id, step_id, from_run_id, packet, removed, created_at) VALUES ('h-1', 's-opinion', 'r-memo', '{}', '[]', 3);
    INSERT INTO comparisons (id, step_id, goal_id, kind, source_run_id, target_kind, packet, removed, request_id, created_at) VALUES
      ('c-1', 's-opinion', 'g-open', 'second_opinion', 'r-memo', 'answer', '{}', '[]', 'req-1', 3);
    INSERT INTO board_cards (card_key, pinned_at, pin_position) VALUES ('goal:g-open', 1, 0), ('claude:n-memo', 2, 1);
  `)
  ensureSessionIndex(db, HOME)
}

/** What migrate must keep of a goal-era database: its runs (with each step's instruction), sessions, tasks and more. */
function keptRows(db: DatabaseSync) {
  const all = (sql: string) => db.prepare(sql).all() as Record<string, unknown>[]
  return {
    runs: all('SELECT r.rowid AS rowid, r.*, s.instruction AS instruction FROM runs r JOIN steps s ON s.id = r.step_id ORDER BY r.rowid'),
    externalSessions: all('SELECT * FROM external_sessions ORDER BY id'),
    todos: all('SELECT * FROM todos ORDER BY id'),
    todoInputs: all('SELECT * FROM todo_inputs ORDER BY id'),
    events: all('SELECT * FROM events ORDER BY run_id, seq'),
    pendingRequests: all('SELECT * FROM pending_requests ORDER BY id'),
  }
}

/**
 * Opens a goal-era database (as `prepare` leaves it after the seed) through migrate and checks every goal remnant is
 * gone and everything else is kept, findable and consistent; then that a second migrate changes nothing.
 */
function expectGoalEraMigrated(prepare: (db: DatabaseSync) => void): void {
  const old = oldDatabase()
  old.exec('PRAGMA foreign_keys = ON')
  old.exec(GOAL_ERA_SCHEMA)
  prepare(old)
  // A task group from before groups took extra folders.
  old.exec("INSERT INTO task_groups (id, name, folder, created_by, created_at) VALUES ('tg-site', 'Site', '/opt/site', 'chad', 1)")
  const before = keptRows(old)
  // As the old view indexed them: board runs only, as 'loose'.
  expect(old.prepare("SELECT ref_id FROM session_search_index WHERE kind = 'loose' ORDER BY ref_id").all().length).toBeGreaterThan(0)
  expect(old.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  old.close()

  const db = openDb(dbPath())
  // The database as it stood is copied to the backups folder first, goal tables and all.
  const backup = join(dirname(dbPath()), 'backups', 'orbit-before-goal-removal.db')
  const copy = new DatabaseSync(backup, { readOnly: true })
  expect(copy.prepare('SELECT id FROM goals ORDER BY id').all()).toEqual([{ id: 'g-done' }, { id: 'g-open' }])
  expect(copy.prepare('SELECT text FROM decisions').all()).toEqual([{ text: 'Cap liability at 12 months' }])
  copy.close()
  const backupMtime = statSync(backup).mtimeMs
  // Every goal-era table, view, index and trigger is gone.
  const goalEra = db
    .prepare(
      `SELECT type, name FROM sqlite_master WHERE name IN (${[...GOAL_TABLES, 'search_index', 'search_fts', 'search_rows'].map((t) => `'${t}'`).join(', ')})
         OR name GLOB 'search_*' OR name GLOB 'idx_*goal*' OR name IN ('idx_runs_step', 'idx_handoffs_step') OR name GLOB 'session_search_loose_*'`,
    )
    .all()
  expect(goalEra).toEqual([])
  for (const column of GOAL_RUN_COLUMNS) expect(columnNames(db, 'runs')).not.toContain(column)
  expect(columnNames(db, 'todos')).not.toContain('goal_id')
  expect(columnNames(db, 'todo_inputs')).not.toContain('goal_id')
  for (const column of GOAL_SESSION_COLUMNS) expect(columnNames(db, 'external_sessions')).not.toContain(column)
  expect(columnsOf(db, 'runs').find((c) => c.name === 'instruction')).toMatchObject({ notnull: 1 })

  // Every run is kept, with its rowid (run order and cursors read it) and every other column, and its step's
  // instruction is its own now: the board run, the one in the done goal and the second opinion in the open goal.
  // On purpose: the done goal's run is done with it, the second opinion (which answered another run) is done, and a
  // run that was in a goal waits on no one, as Chad may have moved past its question there; the board run still waits.
  const changed: Record<string, Record<string, unknown>> = {
    'r-invoices': { done_at: 5000, waits_on_you_at: null },
    'r-opinion': { done_at: expect.any(Number) },
  }
  const runs = db.prepare('SELECT rowid, * FROM runs ORDER BY rowid').all()
  expect(runs).toEqual(without(before.runs, GOAL_RUN_COLUMNS).map((r) => ({ ...r, managed_result: null, managed_personal: 0, done_revision: 0, agent_started: 0, started_by_managed_agent: 0, fast_known: 0, extra_folders: null, ...changed[r['id'] as string] })))
  expect(runs.find((r) => (r as { id: string }).id === 'r-memo')).toMatchObject({ waits_on_you_at: 1500, done_at: null })
  expect(runs.map((r) => [(r as { rowid: number }).rowid, (r as { id: string }).id, (r as { instruction: string }).instruction])).toEqual([
    [10, 'r-memo', 'Draft the quokkafish memo'],
    [20, 'r-opinion', 'Second opinion on the pangolinox memo'],
    [30, 'r-invoices', 'Reconcile the zebracorn invoices'],
  ])
  // Sessions, tasks and what runs own keep every other column.
  // The filed session of a run that was in a goal waits on no one either; the board run's session still does.
  expect(db.prepare('SELECT * FROM external_sessions ORDER BY id').all()).toEqual(
    without(before.externalSessions, GOAL_SESSION_COLUMNS).map((e) => ({
      ...e, agent_started: 0, waiting_turn_id: null, hours_job_at: null, ...(e['id'] === 'e-invoices' ? { waits_on_you: 0 } : {}),
    })),
  )
  expect(db.prepare("SELECT waits_on_you FROM external_sessions WHERE id = 'e-memo'").get()).toEqual({ waits_on_you: 1 })
  // Their kind (added since) is yours, as every task was before kinds, with no kind_at.
  expect(db.prepare('SELECT * FROM todos ORDER BY id').all()).toEqual(without(before.todos, ['goal_id']).map((t) => ({ ...t, kind: 'yours', kind_at: null })))
  expect(db.prepare('SELECT * FROM todo_inputs ORDER BY id').all()).toEqual(without(before.todoInputs, ['goal_id']))
  expect(db.prepare('SELECT * FROM events ORDER BY run_id, seq').all()).toEqual(before.events)
  expect(db.prepare('SELECT * FROM pending_requests ORDER BY id').all()).toEqual(before.pendingRequests)
  // Task groups take extra folders now; one made before holds none.
  expect(db.prepare('SELECT id, folder, extra_folders FROM task_groups').all()).toEqual([{ id: 'tg-site', folder: '/opt/site', extra_folders: null }])
  // A goal's pin names no card and goes; the session's stays.
  expect(db.prepare('SELECT card_key, pinned_at, pin_position FROM board_cards').all()).toEqual([{ card_key: 'claude:n-memo', pinned_at: 2, pin_position: 1 }])
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  expect((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1)

  // Search runs on the schema's triggers alone, and the launch refills the index from the new view: every run is a
  // 'run' row, the ones that were in a goal too, and each is found by its instruction.
  expect((db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB '*search*' ORDER BY name").all() as { name: string }[]).map((t) => t.name)).toEqual(
    SEARCH_TRIGGERS,
  )
  ensureSessionIndex(db, HOME)
  expect(db.prepare('SELECT kind, ref_id FROM session_search_index ORDER BY kind, ref_id').all()).toEqual([
    { kind: 'outside', ref_id: 'e-trip' },
    { kind: 'run', ref_id: 'r-invoices' },
    { kind: 'run', ref_id: 'r-memo' },
    { kind: 'run', ref_id: 'r-opinion' },
  ])
  expect(searchSessions(db, HOME, 'zebracorn').map((h) => h.id)).toEqual(['r-invoices'])
  expect(searchSessions(db, HOME, 'pangolinox').map((h) => h.id)).toEqual(['r-opinion'])
  expect(searchSessions(db, HOME, 'quokkafish').map((h) => h.id)).toEqual(['r-memo'])
  expect(searchSessions(db, HOME, 'axolotlgnu').map((h) => h.id)).toEqual(['e-trip'])
  // Every run is on the board, the ones that were in a goal too.
  expect(runRows(db, HOME, []).map((r) => r.id).sort()).toEqual(['r-invoices', 'r-memo', 'r-opinion'])
  // A run made now is indexed by the run triggers, and renaming it reindexes it.
  const made = createRun(db, { instruction: 'Audit the capybaraowl ledger', provider: 'claude', model: 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder: '/opt/work' })
  expect(searchSessions(db, HOME, 'capybaraowl').map((h) => h.id)).toEqual([made.id])
  db.prepare("UPDATE runs SET generated_title = 'Wombatfern audit' WHERE id = ?").run(made.id)
  expect(searchSessions(db, HOME, 'wombatfern').map((h) => h.id)).toEqual([made.id])
  const schemaOf = (d: DatabaseSync) => d.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all()
  const schemaAfter = schemaOf(db)
  const runsAfter = db.prepare('SELECT rowid, * FROM runs ORDER BY rowid').all()
  db.close()

  // A second migrate finds no goals and changes nothing, the copy included.
  const again = openDb(dbPath())
  expect(statSync(backup).mtimeMs).toBe(backupMtime)
  expect(schemaOf(again)).toEqual(schemaAfter)
  expect(again.prepare('SELECT rowid, * FROM runs ORDER BY rowid').all()).toEqual(runsAfter)
  expect(again.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  again.close()
}

describe('store', () => {
  it('preserves unread personal turns on upgrade without keeping routine syncs on Home', () => {
    const old = openDb(dbPath())
    old.exec(`ALTER TABLE runs DROP COLUMN managed_personal;
      INSERT INTO runs (id, provider, status, instruction, started_by_managed_agent, has_output) VALUES
        ('personal', 'codex', 'idle', 'Explain', 1, 1), ('scheduled', 'codex', 'idle', 'Sync', 1, 1);
      INSERT INTO managed_runs (agent_id, binding) VALUES ('a', '{"runId":"personal"}'), ('b', '{"runId":"scheduled"}');
      INSERT INTO events (run_id, seq, type, payload, at) VALUES
        ('personal', 1, 'message', '{"role":"user","requiresFreshInputs":true}', 1),
        ('personal', 2, 'message', '{"role":"user"}', 2),
        ('personal', 3, 'message', '{"role":"user","requiresFreshInputs":true}', 3),
        ('scheduled', 1, 'message', '{"role":"user","requiresFreshInputs":true}', 1)`)
    old.close()
    const db = openDb(dbPath())
    try {
      expect(db.prepare('SELECT id FROM runs WHERE managed_personal').all()).toEqual([{ id: 'personal' }])
    } finally {
      db.close()
    }
  })

  it('backfills managed starts and persistent sessions with first-prompt evidence and keeps them after archive', () => {
    const old = openDb(dbPath())
    old.exec(`ALTER TABLE runs DROP COLUMN started_by_managed_agent;
      INSERT INTO runs (id, provider, status, instruction) VALUES
        ('settled-start', 'claude', 'idle', 'Check'),
        ('pending-start', 'claude', 'running', 'Check'),
        ('continued', 'claude', 'idle', 'Check'),
        ('persistent', 'claude', 'idle', 'Check'),
        ('associated', 'claude', 'idle', 'Check');
      INSERT INTO events (run_id, seq, type, payload, at) VALUES
        ('persistent', 1, 'message', '{"role":"user","requiresFreshInputs":true}', 1);
      INSERT INTO managed_runs (agent_id, binding) VALUES ('example-agent', '{"runId":"associated"}');
      INSERT INTO managed_attempts (id, agent_id, folder, at, trigger, outcome, run_id, message_seq, after_seq) VALUES
        ('first', 'example-agent', '/example', 1, 'manual', 'completed', 'settled-start', NULL, 1),
        ('pending', 'example-agent', '/example', 2, 'scheduled', 'starting', 'pending-start', 1, 2),
        ('persistent', 'example-agent', '/example', 4, 'scheduled', 'completed', 'persistent', NULL, 9),
        ('later', 'example-agent', '/example', 3, 'scheduled', 'completed', 'continued', NULL, 4)`)
    old.close()

    const marked = (db: DatabaseSync) => runRows(db, HOME, [], { placementOnly: true })
      .filter(row => row.startedByManagedAgent).map(row => row.id).sort()
    const db = openDb(dbPath())
    expect(marked(db)).toEqual(['pending-start', 'persistent', 'settled-start'])
    db.exec('DELETE FROM managed_runs')
    db.close()
    const reopened = openDb(dbPath())
    try {
      expect(marked(reopened)).toEqual(['pending-start', 'persistent', 'settled-start'])
    } finally {
      reopened.close()
    }
  })

  it('stops showing old worker follow-ups while keeping a user-started child waiting', () => {
    const old = openDb(dbPath())
    const child = upsertExternalSession(old, {
      nativeRef: 'local-task', provider: 'codex', parentRef: DOT_PARENT_REF, folder: null,
      title: null, firstMessage: 'Check', lastActivityAt: 1000,
    })
    old.exec(`ALTER TABLE runs DROP COLUMN agent_started;
      ALTER TABLE external_sessions DROP COLUMN agent_started;
      UPDATE external_sessions SET desktop_awaiting = 1, waits_on_you = 1, waiting_judged_at = 1000, record_activity_at = 1000, last_turn = 'completed';
      INSERT INTO runs (id, provider, status, instruction, parent_ref, waits_on_you_at) VALUES
        ('lead', 'claude', 'idle', 'Review', NULL, NULL),
        ('worker', 'claude', 'idle', 'Check', 'claude:lead', 1000),
        ('manual', 'claude', 'idle', 'Check', 'claude:lead', 1000);
      INSERT INTO delegation_workers (run_id, lead_id, seq, role) VALUES ('worker', 'lead', 1, 'review')`)
    old.close()
    const db = openDb(dbPath())
    try {
      expect(getExternalSession(db, child.id)).toMatchObject({ waitsOnYou: false, desktopAwaiting: true })
      setAppStates(db, 'codex', new Map([['local-task', {
        desktopSessionId: null, lastFocusedAt: null, awaitingPerson: false, parentRef: DOT_PARENT_REF,
      }]]))
      expect(getExternalSession(db, child.id)?.desktopAwaiting).toBe(false)
      expect(getRun(db, 'worker')?.waitsOnYou).toBe(false)
      expect(getRun(db, 'manual')?.waitsOnYou).toBe(true)
    } finally {
      db.close()
    }
  })

  it('migrate creates all tables', () => {
    const db = openDb(dbPath())
    const names = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((r) => r.name)
    for (const t of ['runs', 'events', 'pending_requests', 'settings', 'external_sessions', 'todos', 'board_cards', 'site_groups', 'site_group_members']) {
      expect(names).toContain(t)
    }
    expect((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1)
    expect((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('wal')
    db.close()
  })

  it('a new database has no goal-era table or column, and runs carry their own instruction', () => {
    const db = openDb(dbPath())
    const names = (db.prepare('SELECT name FROM sqlite_master').all() as { name: string }[]).map((r) => r.name)
    for (const t of [...GOAL_TABLES, 'search_index', 'search_fts', 'search_rows']) expect(names).not.toContain(t)
    expect(names.filter((n) => n.includes('goal') || n.includes('loose'))).toEqual([])
    for (const column of GOAL_RUN_COLUMNS) expect(columnNames(db, 'runs')).not.toContain(column)
    expect(columnsOf(db, 'runs').find((c) => c.name === 'instruction')).toMatchObject({ notnull: 1 })
    expect(columnNames(db, 'runs')).toContain('done_at')
    expect(columnNames(db, 'todos')).not.toContain('goal_id')
    expect(columnNames(db, 'todo_inputs')).not.toContain('goal_id')
    for (const column of GOAL_SESSION_COLUMNS) expect(columnNames(db, 'external_sessions')).not.toContain(column)
    expect((db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB '*search*' ORDER BY name").all() as { name: string }[]).map((t) => t.name)).toEqual(
      SEARCH_TRIGGERS,
    )
    db.close()
  })

  it('a database from after goals were taken off the board loses every goal table and column, and keeps its runs, sessions and tasks', () => {
    expectGoalEraMigrated((old) => {
      old.exec(TOOL_328_ADDITIONS)
      seedGoalEra(old)
      // As the original goal search launch left them: the run in the done goal back on the board, done, and its step out of the goal;
      // the second opinion kept in its goal.
      old.exec("UPDATE runs SET former_goal_id = goal_id, goal_id = NULL, done_at = 5000 WHERE id = 'r-invoices'")
      old.exec("UPDATE steps SET former_goal_id = goal_id, goal_id = NULL WHERE id = 's-invoices'")
    })
  })

  it('a database from before goals were taken off the board, with the goal search index, is migrated the same way', () => {
    expectGoalEraMigrated((old) => {
      old.exec(GOAL_SEARCH_INDEX)
      seedGoalEra(old)
      // The goal search index was live: it holds the goals, the decision, the file and the runs.
      expect((old.prepare('SELECT DISTINCT kind FROM search_index ORDER BY kind').all() as { kind: string }[]).map((r) => r.kind)).toEqual([
        'decision',
        'file',
        'goal',
        'run',
      ])
    })
  })

  it("a database from before notifications kept Needs you's gains the column, its notices then kept as news", () => {
    const made = openDb(dbPath())
    made.exec('ALTER TABLE session_notices DROP COLUMN needs_you')
    made.prepare("INSERT INTO session_notices (title, body, session, link, created_at) VALUES ('Needs you', 'Asked in text', 'S', 'orbit://x', 1)").run()
    made.close()
    const db = openDb(dbPath())
    expect(db.prepare('SELECT title, needs_you FROM session_notices').all()).toEqual([{ title: 'Needs you', needs_you: 0 }])
    db.close()
  })

  it('a database from while Orbit listed Claude Cowork loses its Cowork sessions, their board places and continued_run_id, once', () => {
    const made = openDb(dbPath())
    const run = createRun(made, { instruction: 'Continue the memo', provider: 'claude', model: 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder: '/opt/work' })
    const session = (nativeRef: string) =>
      upsertExternalSession(made, { provider: 'claude', nativeRef, folder: null, title: nativeRef, firstMessage: 'Placeholder ask', lastActivityAt: 1_000 }).id
    const listed = session('cw-listed')
    const continued = session('cw-continued')
    const converted = session('converted')
    const code = session('code')
    const filedCowork = session('cw-filed')
    const other = createRun(made, { instruction: 'Carry on', provider: 'claude', model: 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder: '/opt/work' })
    made.exec('ALTER TABLE external_sessions ADD COLUMN continued_run_id TEXT REFERENCES runs(id)')
    // As Cowork support left them: two Cowork rows, one hidden and pointing at the run its converted copy is filed as.
    made.prepare("UPDATE external_sessions SET started_in = 'cowork' WHERE id IN (?, ?)").run(listed, continued)
    made.prepare("UPDATE external_sessions SET state = 'dismissed', continued_run_id = ? WHERE id = ?").run(run.id, continued)
    made.prepare("UPDATE external_sessions SET state = 'filed', run_id = ? WHERE id = ?").run(run.id, converted)
    // A Cowork row filed as a run itself (the first builds filed it so): it is the run's, and stays, as started in Claude.
    made.prepare("UPDATE external_sessions SET started_in = 'cowork', state = 'filed', run_id = ? WHERE id = ?").run(other.id, filedCowork)
    // The listed Cowork card is grouped with a Claude Code card; the converted session's card is pinned.
    const group = makeGroup(made, ['claude:cw-listed', 'claude:code'], 'Memo work', 100)
    setPinned(made, 'claude:converted', true, 200)
    made.close()

    const db = openDb(dbPath())
    expect(columnNames(db, 'external_sessions')).not.toContain('continued_run_id')
    expect(db.prepare('SELECT id FROM external_sessions ORDER BY native_ref').all()).toEqual([{ id: code }, { id: converted }, { id: filedCowork }])
    expect(db.prepare('SELECT state, run_id, started_in FROM external_sessions WHERE id = ?').get(filedCowork)).toEqual({ state: 'filed', run_id: other.id, started_in: 'claude' })
    expect(db.prepare('SELECT state, run_id FROM external_sessions WHERE id = ?').get(converted)).toEqual({ state: 'filed', run_id: run.id })
    expect(db.prepare('SELECT id FROM runs ORDER BY rowid').all()).toEqual([{ id: run.id }, { id: other.id }])
    // The group the Cowork card left, under two cards, is dissolved; only the converted session's pin is left.
    expect(db.prepare('SELECT dissolved_at FROM board_groups WHERE id = ?').get(group.id)).toEqual({ dissolved_at: expect.any(Number) })
    expect(db.prepare('SELECT card_key, group_id, pinned_at FROM board_cards ORDER BY card_key').all()).toEqual([
      { card_key: 'claude:converted', group_id: null, pinned_at: 200 },
    ])
    // Without the column, a later launch takes nothing out, whatever a row says.
    db.prepare("UPDATE external_sessions SET started_in = 'cowork' WHERE id = ?").run(code)
    db.close()
    const again = openDb(dbPath())
    expect(again.prepare('SELECT count(*) AS n FROM external_sessions').get()).toEqual({ n: 3 })
    again.close()
  })

  it('external_sessions is indexed by run_id (observed runs and record signatures look up by run)', () => {
    const db = openDb(dbPath())
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT record_sig FROM external_sessions WHERE run_id = 'r'").all() as { detail: string }[]
    expect(plan.map((p) => p.detail).join('\n')).toContain('idx_external_sessions_run')
    db.close()
  })

  it('migrate is idempotent', () => {
    openDb(dbPath()).close()
    openDb(dbPath()).close()
  })

  it('pending_requests rejects duplicate provider_request_id per run', () => {
    const db = openDb(dbPath())
    db.exec("INSERT INTO runs(id,instruction,provider,status) VALUES('r','i','claude','working')")
    const ins = db.prepare(
      "INSERT INTO pending_requests(id,run_id,provider_request_id,kind,state,created_at) VALUES(?,?,?,?,?,?)",
    )
    ins.run('p1', 'r', 'req-1', 'approval', 'pending', 0)
    expect(() => ins.run('p2', 'r', 'req-1', 'approval', 'pending', 0)).toThrow(/constraint/i)
    db.close()
  })

  it('migrate adds the run columns made since plan 1 to a database made then, and gives each run its step\'s instruction', () => {
    const old = oldDatabase()
    // goals, steps and runs as plan 1 made them, goal_id required.
    old.exec(`CREATE TABLE goals (id TEXT PRIMARY KEY, title TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, icon TEXT, color TEXT,
      tab_position INTEGER, tab_open INTEGER NOT NULL DEFAULT 1, home_folder TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`)
    old.exec(`CREATE TABLE steps (id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id), instruction TEXT NOT NULL, action TEXT,
      parent_step_id TEXT, created_at INTEGER NOT NULL)`)
    old.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, step_id TEXT NOT NULL REFERENCES steps(id), goal_id TEXT NOT NULL REFERENCES goals(id),
      provider TEXT NOT NULL, model TEXT, effort TEXT, permission_profile TEXT, folder TEXT, native_ref TEXT, origin TEXT NOT NULL DEFAULT 'orbit',
      status TEXT NOT NULL, error TEXT, has_output INTEGER NOT NULL DEFAULT 0, title TEXT, started_at INTEGER,
      last_event_at INTEGER, ended_at INTEGER, output_seen_at INTEGER)`)
    old.exec("INSERT INTO goals(id, title, slug, created_at, updated_at) VALUES('g', 'Goal', 'goal', 0, 0)")
    old.exec("INSERT INTO steps(id, goal_id, instruction, created_at) VALUES('s', 'g', 'Tidy the release notes', 0)")
    old.exec("INSERT INTO runs(id, step_id, goal_id, provider, status, title) VALUES('r', 's', 'g', 'claude', 'idle', 'Tidy')")
    old.close()
    const db = openDb(dbPath())
    expect(db.prepare('SELECT id, instruction, title, generated_title, recovery_checked_at, done_at, parent_ref, fast, keeper_state FROM runs').get()).toEqual({
      id: 'r',
      instruction: 'Tidy the release notes',
      title: 'Tidy',
      generated_title: null,
      recovery_checked_at: null,
      done_at: null,
      parent_ref: null,
      fast: 0,
      keeper_state: null,
    })
    for (const column of GOAL_RUN_COLUMNS) expect(columnNames(db, 'runs')).not.toContain(column)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('goals', 'steps')").all()).toEqual([])
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    db.close()
    openDb(dbPath()).close()
  })

  it('migrate adds retired_at to a for_you_session made before it', () => {
    const old = oldDatabase()
    old.exec('CREATE TABLE for_you_session (provider TEXT NOT NULL, model TEXT NOT NULL, native_ref TEXT NOT NULL, started_at INTEGER NOT NULL)')
    old.exec("INSERT INTO for_you_session VALUES ('claude', 'claude-haiku-5-5', 'ref-1', 1)")
    old.close()
    const db = openDb(dbPath())
    expect(db.prepare('SELECT native_ref, retired_at FROM for_you_session').get()).toEqual({ native_ref: 'ref-1', retired_at: null })
    db.close()
    openDb(dbPath()).close()
  })

  it('migrate adds group_id, run_id and sent_at to a todos table made before task groups, and the group index', () => {
    const old = oldDatabase()
    // todos shipped while goals were still there, with a goal_id that goes.
    old.exec('CREATE TABLE goals (id TEXT PRIMARY KEY, title TEXT NOT NULL)')
    old.exec(`CREATE TABLE todos (id TEXT PRIMARY KEY, text TEXT NOT NULL, due_on TEXT, goal_id TEXT, origin TEXT NOT NULL,
      source_provider TEXT, source_ref TEXT, source_turn TEXT, state TEXT NOT NULL DEFAULT 'open', created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL, closed_at INTEGER, closed_by TEXT, deleted_at INTEGER)`)
    old.exec("INSERT INTO goals (id, title) VALUES ('g', 'Goal')")
    old.exec("INSERT INTO todos (id, text, goal_id, origin, created_by, created_at) VALUES ('t1', 'Old task', 'g', 'manual', 'chad', 1)")
    old.close()
    const db = openDb(dbPath())
    expect(db.prepare('SELECT id, text, group_id, run_id, sent_at FROM todos').get()).toEqual({ id: 't1', text: 'Old task', group_id: null, run_id: null, sent_at: null })
    expect(columnNames(db, 'todos')).not.toContain('goal_id')
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_todos_group'").get()).toEqual({ name: 'idx_todos_group' })
    db.close()
    openDb(dbPath()).close()
  })

  it('migrate gives a todos table made before kinds a yours kind, kind_at, close reasons, the prompt version and the kind index', () => {
    const old = oldDatabase()
    old.exec(`CREATE TABLE todos (id TEXT PRIMARY KEY, text TEXT NOT NULL, due_on TEXT, origin TEXT NOT NULL,
      source_provider TEXT, source_ref TEXT, source_turn TEXT, state TEXT NOT NULL DEFAULT 'open', created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL, closed_at INTEGER, closed_by TEXT, deleted_at INTEGER)`)
    old.exec("INSERT INTO todos (id, text, origin, created_by, created_at) VALUES ('t1', 'Old task', 'manual', 'chad', 1)")
    old.exec(`CREATE TABLE todo_events (id TEXT PRIMARY KEY, todo_id TEXT NOT NULL, kind TEXT NOT NULL, "by" TEXT NOT NULL,
      before TEXT, after TEXT NOT NULL, batch_id TEXT, at INTEGER NOT NULL)`)
    old.exec('CREATE TABLE for_you_session (provider TEXT NOT NULL, model TEXT NOT NULL, native_ref TEXT NOT NULL, started_at INTEGER NOT NULL)')
    old.close()
    const db = openDb(dbPath())
    expect(db.prepare('SELECT id, kind, kind_at FROM todos').get()).toEqual({ id: 't1', kind: 'yours', kind_at: null })
    expect(columnNames(db, 'todo_events')).toContain('why')
    expect(columnNames(db, 'for_you_session')).toContain('prompt_version')
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_todos_kind'").get()).toEqual({ name: 'idx_todos_kind' })
    expect(() => db.prepare("UPDATE todos SET kind = 'bogus'").run()).toThrow()
    db.close()
    openDb(dbPath()).close()
  })

  it('runs has has_output and title columns', () => {
    const db = openDb(dbPath())
    const cols = (db.prepare('PRAGMA table_info(runs)').all() as { name: string }[]).map((c) => c.name)
    expect(cols).toEqual(expect.arrayContaining(['has_output', 'title', 'origin']))
    db.close()
  })
})

describe('paths', () => {
  it('orbitHome honors ORBIT_HOME and dbPath lives inside it', () => {
    expect(orbitHome()).toBe(root)
    expect(dbPath()).toBe(join(root, 'orbit.db'))
  })

  it('transaction commits on return, rolls back on throw, and joins an outer transaction', () => {
    const db = openDb(dbPath())
    const count = () => (db.prepare('SELECT count(*) AS n FROM settings').get() as { n: number }).n
    const put = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?)')
    expect(transaction(db, () => (put.run('a', '1'), 'done'))).toBe('done')
    expect(count()).toBe(1)
    expect(() =>
      transaction(db, () => {
        put.run('b', '2')
        throw new Error('nope')
      }),
    ).toThrow('nope')
    expect(count()).toBe(1)
    // A nested call joins the outer transaction: the outer rollback undoes the inner write too.
    expect(() =>
      transaction(db, () => {
        transaction(db, () => put.run('c', '3'))
        throw new Error('outer')
      }),
    ).toThrow('outer')
    expect(count()).toBe(1)
    // The database is usable again afterwards.
    transaction(db, () => put.run('d', '4'))
    expect(count()).toBe(2)
  })

  it('onRollback hooks run when the outermost transaction rolls back, never on commit or outside one', () => {
    const db = openDb(dbPath())
    const undone: string[] = []
    onRollback(db, () => undone.push('outside'))
    transaction(db, () => onRollback(db, () => undone.push('committed')))
    expect(() =>
      transaction(db, () => {
        transaction(db, () => onRollback(db, () => undone.push('inner')))
        throw new Error('outer')
      }),
    ).toThrow('outer')
    expect(undone).toEqual(['inner'])
  })

  it('afterCommit hooks each run once the commit is in, and one that throws neither skips the rest nor fails the commit', () => {
    const db = openDb(dbPath())
    const put = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?)')
    const ran: string[] = []
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = transaction(db, () => {
      put.run('a', '1')
      afterCommit(db, () => {
        ran.push('first')
        throw new Error('observer broke')
      })
      afterCommit(db, () => ran.push(`second (in transaction: ${db.isTransaction})`))
      return 'done'
    })
    expect(result).toBe('done')
    expect(ran).toEqual(['first', 'second (in transaction: false)'])
    expect((db.prepare("SELECT value FROM settings WHERE key = 'a'").get() as { value: string }).value).toBe('1')
    expect(error).toHaveBeenCalledWith(expect.stringContaining('observer broke'))
    error.mockRestore()
  })

  it('iso converts epoch ms and keeps null', () => {
    expect(iso(0)).toBe('1970-01-01T00:00:00.000Z')
    expect(iso(null)).toBeNull()
  })
})

describe("the database is its owner's only", () => {
  const mode = (path: string) => statSync(path).mode & 0o777
  const files = () => [dbPath(), `${dbPath()}-wal`, `${dbPath()}-shm`]

  it('makes a fresh data root 0700 under a 0755 parent, and the database with its write-ahead and shared-memory files 0600', () => {
    chmodSync(root, 0o755)
    process.env['ORBIT_HOME'] = join(root, 'Orbit', 'Data')
    const db = openOrbitDb()
    try {
      db.exec('CREATE TABLE probe (x); INSERT INTO probe VALUES (1)')
      expect(mode(root)).toBe(0o755)
      expect(mode(orbitHome())).toBe(0o700)
      for (const f of files()) expect(mode(f), f).toBe(0o600)
    } finally {
      db.close()
    }
  })

  it('tightens a data root and database files an earlier launch left open to others', () => {
    const old = oldDatabase()
    try {
      old.exec('PRAGMA journal_mode = WAL')
      old.exec('CREATE TABLE probe (x); INSERT INTO probe VALUES (1)')
      chmodSync(orbitHome(), 0o755)
      for (const f of files()) chmodSync(f, 0o644)
      const db = openOrbitDb()
      db.close()
      expect(mode(orbitHome())).toBe(0o700)
      for (const f of files()) expect(mode(f), f).toBe(0o600)
    } finally {
      old.close()
    }
  })
})
