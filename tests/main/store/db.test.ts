// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbPath, orbitHome } from '../../../src/main/paths'
import { afterCommit, iso, onRollback, openDb, transaction } from '../../../src/main/store/db'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-test-'))
  process.env['ORBIT_HOME'] = root
})
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

describe('store', () => {
  it('migrate creates all tables', () => {
    const db = openDb(dbPath())
    const names = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((r) => r.name)
    for (const t of ['goals', 'steps', 'runs', 'events', 'pending_requests', 'settings']) {
      expect(names).toContain(t)
    }
    expect((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1)
    expect((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('wal')
    db.close()
  })

  it('external_sessions is indexed by run_id (observed runs and record signatures look up by run)', () => {
    const db = openDb(dbPath())
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT record_sig FROM external_sessions WHERE run_id = 'r'").all() as { detail: string }[]
    expect(plan.map((p) => p.detail).join('\n')).toContain('idx_external_sessions_run')
    db.close()
  })

  it('a database with the goal search index loses it: its tables, view and triggers (TOOL-328)', () => {
    let db = openDb(dbPath())
    // As a launch before goals were removed left it.
    db.exec(`CREATE TABLE search_index (id INTEGER PRIMARY KEY, goal_id TEXT, kind TEXT, ref_id TEXT, text TEXT);
      CREATE VIRTUAL TABLE search_fts USING fts5(text, content = 'search_index', content_rowid = 'id', tokenize = 'trigram');
      CREATE VIEW search_rows (goal_id, kind, ref_id, text) AS SELECT goal_id, 'run', id, title FROM runs;
      CREATE TRIGGER search_run_upd AFTER UPDATE OF title, generated_title, goal_id ON runs BEGIN
        DELETE FROM search_index WHERE kind = 'run' AND ref_id = old.id;
      END;
      CREATE TRIGGER search_fts_ins AFTER INSERT ON search_index BEGIN
        INSERT INTO search_fts (rowid, text) VALUES (new.id, new.text);
      END;`)
    db.close()
    db = openDb(dbPath())
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'search\\_%' ESCAPE '\\'").all()).toEqual([])
    db.close()
  })

  it('runs are indexed by the goal they are or were in (movedOnSinceSql matches on it for every run read)', () => {
    const db = openDb(dbPath())
    const plan = db
      .prepare("EXPLAIN QUERY PLAN SELECT 1 FROM runs later WHERE coalesce(later.goal_id, later.former_goal_id) = 'g'")
      .all() as { detail: string }[]
    expect(plan.map((p) => p.detail).join('\n')).toContain('idx_runs_goal_line')
    db.close()
  })

  it('migrate is idempotent', () => {
    openDb(dbPath()).close()
    openDb(dbPath()).close()
  })

  it('pending_requests rejects duplicate provider_request_id per run', () => {
    const db = openDb(dbPath())
    db.exec("INSERT INTO goals(id,title,slug,created_at,updated_at) VALUES('g','t','t',0,0)")
    db.exec("INSERT INTO steps(id,goal_id,instruction,created_at) VALUES('s','g','i',0)")
    db.exec("INSERT INTO runs(id,step_id,goal_id,provider,status) VALUES('r','s','g','claude','working')")
    const ins = db.prepare(
      "INSERT INTO pending_requests(id,run_id,provider_request_id,kind,state,created_at) VALUES(?,?,?,?,?,?)",
    )
    ins.run('p1', 'r', 'req-1', 'approval', 'pending', 0)
    expect(() => ins.run('p2', 'r', 'req-1', 'approval', 'pending', 0)).toThrow(/constraint/i)
    db.close()
  })

  it('migrate adds the housekeeping run columns to a database made before them', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { mkdirSync } = await import('node:fs')
    const { dirname } = await import('node:path')
    mkdirSync(dirname(dbPath()), { recursive: true })
    const old = new DatabaseSync(dbPath())
    old.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, step_id TEXT NOT NULL, goal_id TEXT NOT NULL, provider TEXT NOT NULL,
      model TEXT, effort TEXT, permission_profile TEXT, folder TEXT, native_ref TEXT, origin TEXT NOT NULL DEFAULT 'orbit',
      status TEXT NOT NULL, error TEXT, has_output INTEGER NOT NULL DEFAULT 0, title TEXT, started_at INTEGER,
      last_event_at INTEGER, ended_at INTEGER, output_seen_at INTEGER)`)
    old.exec("INSERT INTO runs(id, step_id, goal_id, provider, status) VALUES('r', 's', 'g', 'claude', 'idle')")
    old.close()
    const db = openDb(dbPath())
    const row = db.prepare('SELECT generated_title, update_line, files_truncated, artifacts_scanned_at, artifacts_scanned_seq FROM runs').get()
    expect(row).toEqual({ generated_title: null, update_line: null, files_truncated: 0, artifacts_scanned_at: null, artifacts_scanned_seq: 0 })
    db.close()
    openDb(dbPath()).close()
  })

  it('migrate adds runs.parent_ref (null) to a database made before child sessions', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { mkdirSync } = await import('node:fs')
    const { dirname } = await import('node:path')
    mkdirSync(dirname(dbPath()), { recursive: true })
    const old = new DatabaseSync(dbPath())
    old.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, step_id TEXT NOT NULL, goal_id TEXT, provider TEXT NOT NULL,
      model TEXT, effort TEXT, permission_profile TEXT, folder TEXT, native_ref TEXT, origin TEXT NOT NULL DEFAULT 'orbit',
      status TEXT NOT NULL, error TEXT, has_output INTEGER NOT NULL DEFAULT 0, title TEXT, started_at INTEGER,
      last_event_at INTEGER, ended_at INTEGER, output_seen_at INTEGER)`)
    old.exec("INSERT INTO runs(id, step_id, provider, status) VALUES('r', 's', 'claude', 'idle')")
    old.close()
    const db = openDb(dbPath())
    expect(db.prepare('SELECT parent_ref FROM runs').get()).toEqual({ parent_ref: null })
    db.close()
  })

  it('migrate adds retired_at to a for_you_session made before it', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { mkdirSync } = await import('node:fs')
    const { dirname } = await import('node:path')
    mkdirSync(dirname(dbPath()), { recursive: true })
    const old = new DatabaseSync(dbPath())
    old.exec('CREATE TABLE for_you_session (provider TEXT NOT NULL, model TEXT NOT NULL, native_ref TEXT NOT NULL, started_at INTEGER NOT NULL)')
    old.exec("INSERT INTO for_you_session VALUES ('claude', 'claude-haiku-5-5', 'ref-1', 1)")
    old.close()
    const db = openDb(dbPath())
    expect(db.prepare('SELECT native_ref, retired_at FROM for_you_session').get()).toEqual({ native_ref: 'ref-1', retired_at: null })
    db.close()
    openDb(dbPath()).close()
  })

  it('migrate adds group_id, run_id and sent_at to a todos table made before task groups, and the group index', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { mkdirSync } = await import('node:fs')
    const { dirname } = await import('node:path')
    mkdirSync(dirname(dbPath()), { recursive: true })
    const old = new DatabaseSync(dbPath())
    old.exec(`CREATE TABLE todos (id TEXT PRIMARY KEY, text TEXT NOT NULL, due_on TEXT, goal_id TEXT, origin TEXT NOT NULL,
      source_provider TEXT, source_ref TEXT, source_turn TEXT, state TEXT NOT NULL DEFAULT 'open', created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL, closed_at INTEGER, closed_by TEXT, deleted_at INTEGER)`)
    old.exec("INSERT INTO todos (id, text, origin, created_by, created_at) VALUES ('t1', 'Old task', 'manual', 'chad', 1)")
    old.close()
    const db = openDb(dbPath())
    expect(db.prepare('SELECT id, group_id, run_id, sent_at FROM todos').get()).toEqual({ id: 't1', group_id: null, run_id: null, sent_at: null })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_todos_group'").get()).toEqual({ name: 'idx_todos_group' })
    db.close()
    openDb(dbPath()).close()
  })

  it('migrate makes goal_id nullable on an old database, keeping every row, rowid and reference', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { mkdirSync } = await import('node:fs')
    const { dirname } = await import('node:path')
    mkdirSync(dirname(dbPath()), { recursive: true })
    const old = new DatabaseSync(dbPath())
    old.exec('PRAGMA foreign_keys = ON')
    // steps and runs as a database made before goal-less runs has them (runs with its later columns appended).
    old.exec(`CREATE TABLE goals (id TEXT PRIMARY KEY, title TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, icon TEXT, color TEXT,
      tab_position INTEGER, tab_open INTEGER NOT NULL DEFAULT 1, home_folder TEXT, done_at INTEGER, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL)`)
    old.exec(`CREATE TABLE steps (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  instruction TEXT NOT NULL,
  action TEXT,
  parent_step_id TEXT,
  created_at INTEGER NOT NULL
)`)
    old.exec(`CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL REFERENCES steps(id),
  goal_id TEXT NOT NULL REFERENCES goals(id),
  provider TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  permission_profile TEXT,
  folder TEXT,
  native_ref TEXT,
  origin TEXT NOT NULL DEFAULT 'orbit',
  status TEXT NOT NULL,
  error TEXT,
  has_output INTEGER NOT NULL DEFAULT 0,
  title TEXT,
  started_at INTEGER,
  last_event_at INTEGER,
  ended_at INTEGER,
  output_seen_at INTEGER
, generated_title TEXT, update_line TEXT, files_truncated INTEGER NOT NULL DEFAULT 0, artifacts_scanned_at INTEGER, artifacts_scanned_seq INTEGER NOT NULL DEFAULT 0, recovery_checked_at INTEGER, followups_through TEXT)`)
    old.exec('CREATE INDEX idx_steps_goal ON steps(goal_id)')
    old.exec('CREATE INDEX idx_runs_goal ON runs(goal_id)')
    old.exec('CREATE INDEX idx_runs_step ON runs(step_id)')
    old.close()
    // Every other table (events, pending requests, handoffs, comparisons, external sessions, triggers) as the schema
    // makes them, referencing the old steps and runs.
    const db0 = openDb(dbPath())
    db0.exec('PRAGMA foreign_keys = ON')
    db0.exec("INSERT INTO goals(id,title,slug,created_at,updated_at) VALUES('g','Goal','goal',0,0)")
    db0.exec("INSERT INTO steps(id,goal_id,instruction,created_at) VALUES('s1','g','first',1),('s2','g','second',2)")
    db0.exec(`INSERT INTO runs(id,step_id,goal_id,provider,status,title,started_at,generated_title)
      VALUES('r2','s2','g','codex','idle','Second',2,'Gen two'),('r1','s1','g','claude','completed','First',1,NULL)`)
    db0.exec(`INSERT INTO events(run_id,seq,type,payload,at) VALUES('r1',1,'message','{}',1),('r1',2,'turn.completed','{}',2),('r2',1,'message','{}',3)`)
    db0.exec("INSERT INTO pending_requests(id,run_id,provider_request_id,kind,state,created_at) VALUES('p','r2','q','approval','open',3)")
    db0.exec("INSERT INTO handoffs(id,step_id,from_run_id,packet,removed,created_at) VALUES('h','s2','r1','{}','[]',2)")
    db0.exec(`INSERT INTO comparisons(id,step_id,goal_id,kind,source_run_id,target_kind,packet,removed,request_id,created_at)
      VALUES('c','s2','g','review','r1','answer','{}','[]','req',2)`)
    db0.exec(`INSERT INTO external_sessions(id,provider,native_ref,first_message,last_activity_at,state,run_id,created_at)
      VALUES('e','claude','n','hi',1,'filed','r1',1)`)
    const before = (sql: string) => db0.prepare(sql).all()
    const runsBefore = before('SELECT rowid, * FROM runs ORDER BY id')
    const stepsBefore = before('SELECT rowid, * FROM steps ORDER BY id')
    db0.close()

    const db = openDb(dbPath())
    const notnull = (table: string) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; notnull: number }[]).find((c) => c.name === 'goal_id')!.notnull
    expect(notnull('runs')).toBe(0)
    expect(notnull('steps')).toBe(0)
    // Every row and rowid kept (run order and cursors read rowid); the new column is there, empty. Goals were removed
    // since (TOOL-328), so the same launch takes the runs and steps out of their goal.
    const outOfGoal = (r: object) => ({ ...r, goal_id: null, former_goal_id: (r as { goal_id: string }).goal_id })
    expect(db.prepare('SELECT rowid, * FROM runs ORDER BY id').all().map((r) => ({ ...r, done_at: undefined }))).toEqual(
      runsBefore.map((r) => ({ ...outOfGoal(r), done_at: undefined })),
    )
    expect(db.prepare('SELECT done_at FROM runs').all()).toEqual([{ done_at: null }, { done_at: null }])
    expect(db.prepare('SELECT rowid, * FROM steps ORDER BY id').all()).toEqual(stepsBefore.map(outOfGoal))
    expect(db.prepare('SELECT count(*) AS n FROM events').get()).toEqual({ n: 3 })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1)
    // Other tables still reference runs and steps by name, never a temporary table.
    const sqlOf = (name: string) => (db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name) as { sql: string }).sql
    for (const t of ['events', 'pending_requests', 'artifact_versions', 'decisions', 'external_sessions', 'comparisons']) {
      expect(sqlOf(t)).toMatch(/REFERENCES runs\(id\)/)
    }
    expect(sqlOf('handoffs')).toMatch(/REFERENCES steps\(id\)/)
    expect(sqlOf('runs')).toMatch(/REFERENCES steps\(id\)/)
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE sql LIKE '%runs_new%' OR sql LIKE '%steps_new%' OR name LIKE '%_new'").get()).toEqual({ n: 0 })
    // The indexes on runs and steps are back.
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE tbl_name IN ('runs', 'steps')").all() as { name: string }[]).map((r) => r.name)
    expect(names).toEqual(expect.arrayContaining(['idx_steps_goal', 'idx_runs_goal', 'idx_runs_step']))
    // A goal-less step and run are accepted; references still hold.
    db.exec("INSERT INTO steps(id,goal_id,instruction,created_at) VALUES('s3',NULL,'loose',3)")
    db.exec("INSERT INTO runs(id,step_id,goal_id,provider,status,title) VALUES('r3','s3',NULL,'claude','idle','Loose')")
    expect(() => db.exec("INSERT INTO events(run_id,seq,type,at) VALUES('nope',1,'x',1)")).toThrow(/FOREIGN KEY/)
    expect(() => db.exec("INSERT INTO runs(id,step_id,goal_id,provider,status) VALUES('r4','nope',NULL,'claude','idle')")).toThrow(/FOREIGN KEY/)
    db.close()

    // A second migrate finds nothing to rebuild and changes nothing.
    const again = openDb(dbPath())
    expect(again.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 3 })
    expect(again.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    again.close()
  })

  it('a launch takes every run and step out of its goal, soft: a done goal\'s runs come back done, and no goal or record is deleted', async () => {
    const { createStepAndRun, getRun } = await import('../../../src/main/store/runs')
    const { looseRunRows } = await import('../../../src/main/outside/file')
    const { searchSessions } = await import('../../../src/main/outside/sessionSearch')
    const { ensureSessionIndex } = await import('../../../src/main/store/sessionIndex')
    const HOME = '/Users/placeholder'
    const db0 = openDb(dbPath())
    // As the launch before this change left them: the session index filled, and runs filed in two goals.
    ensureSessionIndex(db0, HOME)
    const goal = (id: string, title: string, doneAt: number | null) => {
      db0.prepare('INSERT INTO goals (id, title, slug, home_folder, done_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, title, id, root, doneAt, 1, 1)
      return { id }
    }
    const done = goal('g-done', 'Shipped goal', 5_000)
    const open = goal('g-open', 'Open goal', null)
    /** A run and its step filed in a goal, as goals left them. */
    const inGoal = <R extends { id: string; stepId: string }>(goalId: string, r: R): R => {
      db0.prepare('UPDATE runs SET goal_id = ? WHERE id = ?').run(goalId, r.id)
      db0.prepare('UPDATE steps SET goal_id = ? WHERE id = ?').run(goalId, r.stepId)
      return r
    }
    const run = (goalId: string, instruction: string) =>
      inGoal(goalId, createStepAndRun(db0, {
        instruction, action: null, provider: 'claude', model: 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder: '/opt/work',
      }))
    const finished = run(done.id, 'Reconcile the zebracorn invoices')
    db0.prepare("UPDATE runs SET status = 'completed' WHERE id = ?").run(finished.id)
    // Still running when its goal was marked done: it is not marked done with it.
    const stillRunning = run(done.id, 'Watch the narwhalbat deploy')
    db0.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(stillRunning.id)
    const ongoing = run(open.id, 'Draft the quokkafish memo')
    // A run in the open goal that ended on a question in text, which Chad moved past by starting the memo run after it.
    const asked = run(open.id, 'Sketch the walrusbee outline')
    db0.prepare('UPDATE runs SET started_at = 1000, waits_on_you_at = 2000 WHERE id = ?').run(asked.id)
    db0.prepare('UPDATE runs SET started_at = 3000 WHERE id = ?').run(ongoing.id)
    // A second opinion on the memo run, in the same goal.
    const opinion = inGoal(open.id, createStepAndRun(db0, {
      instruction: 'Second opinion', action: 'second_opinion', provider: 'codex', model: 'gpt-6.2-sol', effort: null,
      permissionProfile: 'auto', folder: '/opt/work',
    }))
    expect(getRun(db0, asked.id)!.waitsOnYou).toBe(false)
    // A decision Chad made in the open goal.
    db0.prepare(`INSERT INTO decisions (id, goal_id, text, state, made_by, source_run_id, evidence, source, created_at, updated_at)
      VALUES ('d-1', ?, 'Cap liability at 12 months', 'confirmed', 'chad', NULL, '[]', NULL, 1, 1)`).run(open.id)
    const decision = { id: 'd-1' }
    // A goal's pin, beside a session's.
    db0.exec(`INSERT INTO board_cards (card_key, pinned_at, pin_position) VALUES ('goal:${open.id}', 1, 0), ('claude:kept', 2, 1)`)
    expect(looseRunRows(db0, HOME, [])).toEqual([])
    expect(searchSessions(db0, HOME, 'zebracorn')).toEqual([])
    db0.close()

    const db = openDb(dbPath())
    // Every run and step but the second opinion's is out of its goal; that one stays in it, off the board.
    expect(db.prepare('SELECT id FROM runs WHERE goal_id IS NOT NULL').all()).toEqual([{ id: opinion.id }])
    expect(db.prepare('SELECT id FROM steps WHERE goal_id IS NOT NULL').all()).toEqual([{ id: opinion.stepId }])
    // The question Chad moved past stays settled: the run that moved on is matched by the goal both were in.
    expect(getRun(db, asked.id)!.waitsOnYou).toBe(false)
    const doneAt = (id: string) => (db.prepare('SELECT done_at FROM runs WHERE id = ?').get(id) as { done_at: number | null }).done_at
    expect(doneAt(finished.id)).toBe(5_000)
    expect(doneAt(stillRunning.id)).toBeNull()
    expect(doneAt(ongoing.id)).toBeNull()
    // Which goal each was in is kept.
    const former = (table: string, id: string) =>
      (db.prepare(`SELECT former_goal_id FROM ${table} WHERE id = ?`).get(id) as { former_goal_id: string }).former_goal_id
    expect(former('runs', finished.id)).toBe(done.id)
    expect(former('runs', ongoing.id)).toBe(open.id)
    expect(former('steps', finished.stepId)).toBe(done.id)
    // The goal's pin names no card now and goes; the session's stays.
    expect(db.prepare('SELECT card_key FROM board_cards').all()).toEqual([{ card_key: 'claude:kept' }])
    // Kept: the goals and what is keyed to them.
    expect((db.prepare('SELECT title FROM goals ORDER BY title').all() as { title: string }[]).map((g) => g.title)).toEqual(['Open goal', 'Shipped goal'])
    expect(db.prepare('SELECT goal_id, text FROM decisions WHERE id = ?').get(decision.id)).toEqual({ goal_id: open.id, text: 'Cap liability at 12 months' })
    // Back on the board as sessions, the done one in Previous work, and found by search.
    const rows = looseRunRows(db, HOME, [])
    expect(rows.map((r) => r.id).sort()).toEqual([finished.id, ongoing.id, asked.id, stillRunning.id].sort())
    expect(rows.find((r) => r.id === asked.id)!.needsYou).toBe(false)
    expect(rows.find((r) => r.id === finished.id)!.markedDoneAt).toBe(new Date(5_000).toISOString())
    expect(rows.find((r) => r.id === ongoing.id)!.markedDoneAt).toBeNull()
    expect(searchSessions(db, HOME, 'zebracorn').map((h) => h.id)).toEqual([finished.id])
    expect(searchSessions(db, HOME, 'quokkafish').map((h) => h.id)).toEqual([ongoing.id])
    db.close()

    // Once more changes nothing: the next launch finds nothing in a goal.
    const again = openDb(dbPath())
    expect(again.prepare('SELECT id, goal_id, former_goal_id, done_at FROM runs ORDER BY id').all()).toEqual(
      [
        { id: finished.id, goal_id: null, former_goal_id: done.id, done_at: 5_000 },
        { id: ongoing.id, goal_id: null, former_goal_id: open.id, done_at: null },
        { id: asked.id, goal_id: null, former_goal_id: open.id, done_at: null },
        { id: stillRunning.id, goal_id: null, former_goal_id: done.id, done_at: null },
        { id: opinion.id, goal_id: open.id, former_goal_id: null, done_at: null },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    )
    again.close()
  })

  it('a new database has goal_id nullable and runs.done_at', () => {
    const db = openDb(dbPath())
    const cols = (t: string) => db.prepare(`PRAGMA table_info(${t})`).all() as { name: string; notnull: number }[]
    expect(cols('runs').find((c) => c.name === 'goal_id')!.notnull).toBe(0)
    expect(cols('steps').find((c) => c.name === 'goal_id')!.notnull).toBe(0)
    expect(cols('runs').map((c) => c.name)).toContain('done_at')
    db.close()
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
