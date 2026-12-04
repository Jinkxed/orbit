// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CODEX_AUTOMATIONS_LINK, codexAppDbFiles, codexAppDbPath, codexAppStanding } from '../../../src/main/standing/codexApp'
import { STANDING_RUNS_MAX } from '../../../src/shared/standing'

// The two tables as the Codex app creates them (its schema, read 2026-12-04), so a read that works here works on its file.
const SCHEMA = `
  CREATE TABLE automations (id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE',
    next_run_at INTEGER, last_run_at INTEGER, cwds TEXT NOT NULL DEFAULT '[]', rrule TEXT NOT NULL DEFAULT 'FREQ=HOURLY;INTERVAL=24;BYMINUTE=0',
    model TEXT, reasoning_effort TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, target_type TEXT, project_id TEXT,
    kind TEXT NOT NULL DEFAULT 'cron', target_thread_id TEXT, execution_environment TEXT, local_environment_config_path TEXT,
    plugin_template_id TEXT, notification_policy TEXT, account_id TEXT, user_id TEXT, installation_id TEXT, legacy_automation_id TEXT,
    auto_archive INTEGER NOT NULL DEFAULT 0, next_run_nominal_at INTEGER, remote_host TEXT, model_authored_prompt INTEGER);
  CREATE TABLE automation_runs (thread_id TEXT PRIMARY KEY, automation_id TEXT NOT NULL, status TEXT NOT NULL, read_at INTEGER,
    thread_title TEXT, source_cwd TEXT, inbox_title TEXT, inbox_summary TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    archived_user_message TEXT, archived_assistant_message TEXT, archived_reason TEXT);`

// Every database the code under test opens, with whether it asked for read-only: Orbit must never open Codex's read-write.
const opened: { path: string; readOnly: boolean }[] = []
vi.mock('node:sqlite', async (original) => {
  const real = await original<typeof import('node:sqlite')>()
  class Recording extends real.DatabaseSync {
    constructor(path: string, opts?: { readOnly?: boolean }) {
      super(path, opts ?? {})
      opened.push({ path, readOnly: opts?.readOnly === true })
    }
  }
  return { ...real, DatabaseSync: Recording }
})

const T0 = Date.parse('2026-12-04T06:30:00.000Z')
const HOUR = 3_600_000
const thread = (n: number) => `019a0000-0000-7000-8000-00000000c${String(n).padStart(3, '0')}`

let home: string
let writer: DatabaseSync | null
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'orbit-codex-app-'))
  writer = null
})
afterEach(() => {
  writer?.close()
  rmSync(home, { recursive: true, force: true })
})

const env = () => ({ CODEX_HOME: home })

/** The database as the Codex app keeps it: WAL mode, its writer connection open while Orbit reads. */
function db(schema = SCHEMA): DatabaseSync {
  mkdirSync(join(home, 'sqlite'), { recursive: true })
  writer = new DatabaseSync(join(home, 'sqlite', 'codex.db'))
  writer.exec(`PRAGMA journal_mode = WAL; ${schema}`)
  return writer
}

function automation(w: DatabaseSync, id: string, name: string, status = 'ACTIVE', next: number | null = T0 + 24 * HOUR) {
  w.prepare(`INSERT INTO automations (id, name, prompt, status, next_run_at, last_run_at, rrule, created_at, updated_at) VALUES (?, ?, 'fixture prompt', ?, ?, ?, ?, ?, ?)`).run(
    id,
    name,
    status,
    next,
    T0,
    'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=6;BYMINUTE=30',
    T0 - 48 * HOUR,
    T0,
  )
}

function run(w: DatabaseSync, automationId: string, threadId: string, status: string, at: number) {
  w.prepare('INSERT INTO automation_runs (thread_id, automation_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(threadId, automationId, status, at, at)
}

describe('codexAppStanding', () => {
  it('is empty, with no problem, when the Codex app has no database', async () => {
    const reader = codexAppStanding(env())
    expect(await reader.read()).toEqual([])
    expect(await reader.link('a1')).toBeNull()
    expect(existsSync(join(home, 'sqlite'))).toBe(false)
  })

  it('is empty when the database holds no automations', async () => {
    db()
    expect(await codexAppStanding(env()).read()).toEqual([])
  })

  it('maps each automation and its runs, newest first, live, with nothing read from the prompt', async () => {
    const w = db()
    automation(w, 'daily-review', 'Daily review')
    run(w, 'daily-review', thread(1), 'ARCHIVED', T0 - 48 * HOUR)
    run(w, 'daily-review', thread(2), 'PENDING_REVIEW', T0 - 24 * HOUR)
    run(w, 'daily-review', thread(3), 'ACCEPTED', T0)
    const [agent, ...rest] = await codexAppStanding(env()).read()
    expect(rest).toEqual([])
    expect(agent).toEqual({
      key: 'codex-app:daily-review',
      provider: 'codex',
      source: 'codex-app',
      name: 'Daily review',
      schedule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=6;BYMINUTE=30',
      enabled: true,
      state: 'scheduled',
      lastRun: { id: thread(3), at: '2026-12-04T06:30:00.000Z', result: 'ok', opens: true },
      nextRunAt: '2026-12-05T06:30:00.000Z',
      runs: [
        { id: thread(3), at: '2026-12-04T06:30:00.000Z', result: 'ok', opens: true },
        { id: thread(2), at: '2026-12-03T06:30:00.000Z', result: 'ok', opens: true },
        { id: thread(1), at: '2026-12-02T06:30:00.000Z', result: 'ok', opens: true },
      ],
      opens: true,
      freshness: { kind: 'live' },
    })
    expect(JSON.stringify(agent)).not.toContain('fixture prompt')
  })

  it('says running while a run is in progress, paused when switched off, and leaves deleted automations out', async () => {
    const w = db()
    automation(w, 'busy', 'Busy')
    run(w, 'busy', thread(1), 'ACCEPTED', T0 - HOUR)
    run(w, 'busy', thread(2), 'IN_PROGRESS', T0)
    // Switched off, each still holding the next run the app planned before: an automation that is off runs at no time.
    automation(w, 'off', 'Off', 'PAUSED')
    automation(w, 'disabled', 'Disabled', 'DISABLED')
    automation(w, 'archive/acct/gone', 'Gone', 'DELETED', null)
    run(w, 'archive/acct/gone', thread(3), 'ACCEPTED', T0)
    const agents = await codexAppStanding(env()).read()
    expect(agents.map((a) => [a.key, a.state, a.enabled, a.nextRunAt, a.lastRun?.result ?? null])).toEqual([
      ['codex-app:busy', 'running', true, '2026-12-05T06:30:00.000Z', 'running'],
      ['codex-app:off', 'paused', false, null, null],
      ['codex-app:disabled', 'paused', false, null, null],
    ])
    expect(agents[1]!.runs).toEqual([])
  })

  it(`keeps at most ${STANDING_RUNS_MAX} runs per automation, the newest`, async () => {
    const w = db()
    automation(w, 'often', 'Often')
    for (let i = 0; i < STANDING_RUNS_MAX + 3; i++) run(w, 'often', thread(i), 'ACCEPTED', T0 + i * HOUR)
    const [agent] = await codexAppStanding(env()).read()
    expect(agent!.runs).toHaveLength(STANDING_RUNS_MAX)
    expect(agent!.runs[0]!.id).toBe(thread(STANDING_RUNS_MAX + 2))
    expect(agent!.runs.at(-1)!.id).toBe(thread(3))
  })

  it('reads what the app wrote since the last read, while its writer stays open', async () => {
    const w = db()
    const reader = codexAppStanding(env())
    expect(await reader.read()).toEqual([])
    automation(w, 'new', 'New one')
    expect((await reader.read()).map((a) => a.name)).toEqual(['New one'])
  })

  it('opens the database read-only for each read and link, never read-write', async () => {
    const w = db()
    automation(w, 'a1', 'One')
    const reader = codexAppStanding(env())
    opened.length = 0
    await reader.read()
    await reader.link('a1')
    expect(opened).toEqual([
      { path: codexAppDbPath(env()), readOnly: true },
      { path: codexAppDbPath(env()), readOnly: true },
    ])
  })

  it('throws a sentence when a table it reads is missing', async () => {
    db(`CREATE TABLE automations (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT, rrule TEXT, next_run_at INTEGER, last_run_at INTEGER);`)
    await expect(codexAppStanding(env()).read()).rejects.toThrow("The Codex app's database has no automation_runs table.")
  })

  it('throws a sentence naming the columns a changed table lost', async () => {
    db(SCHEMA.replace('next_run_at INTEGER, last_run_at INTEGER,', ''))
    await expect(codexAppStanding(env()).read()).rejects.toThrow("The Codex app's automations table has no next_run_at, last_run_at columns.")
  })

  it('throws on an automation or run status it does not know, and places a new run word by its shape', async () => {
    const w = db()
    automation(w, 'a1', 'One')
    run(w, 'a1', thread(1), 'FAILED_TO_START', T0)
    expect((await codexAppStanding(env()).read())[0]!.state).toBe('failed')
    run(w, 'a1', thread(2), 'QUEUED', T0 + HOUR)
    expect((await codexAppStanding(env()).read())[0]!.state).toBe('running')
    run(w, 'a1', thread(3), 'MYSTERY', T0 + 2 * HOUR)
    await expect(codexAppStanding(env()).read()).rejects.toThrow('A Codex automation run has a status Orbit does not know ("MYSTERY").')
    automation(w, 'a2', 'Two', 'SNOOZED')
    w.exec('DELETE FROM automation_runs')
    await expect(codexAppStanding(env()).read()).rejects.toThrow(`Codex's automations have a status Orbit does not know ("SNOOZED").`)
  })

  describe('link', () => {
    it("opens a run's thread in the Codex app, and an automation its latest run's thread", async () => {
      const w = db()
      automation(w, 'a1', 'One')
      run(w, 'a1', thread(1), 'ACCEPTED', T0)
      run(w, 'a1', thread(2), 'IN_PROGRESS', T0 + HOUR)
      const reader = codexAppStanding(env())
      expect(await reader.link('a1', thread(1))).toBe(`codex://threads/${thread(1)}`)
      expect(await reader.link('a1')).toBe(`codex://threads/${thread(2)}`)
    })

    it("opens an automation with no run, or whose latest run does not open, on the app's automations page", async () => {
      const w = db()
      automation(w, 'a1', 'One')
      automation(w, 'a2', 'Two')
      run(w, 'a2', thread(1), 'ACCEPTED', T0)
      run(w, 'a2', 'abc/../../settings', 'ACCEPTED', T0 + HOUR)
      const reader = codexAppStanding(env())
      expect(await reader.link('a1')).toBe(CODEX_AUTOMATIONS_LINK)
      expect(await reader.link('a2')).toBe(CODEX_AUTOMATIONS_LINK)
    })

    it("has none for a run of another automation, one not in the store, or a deleted automation", async () => {
      const w = db()
      automation(w, 'a1', 'One')
      automation(w, 'a2', 'Two')
      automation(w, 'gone', 'Gone', 'DELETED')
      run(w, 'a2', thread(1), 'ACCEPTED', T0)
      const reader = codexAppStanding(env())
      expect(await reader.link('a1', thread(1))).toBeNull()
      expect(await reader.link('a1', thread(9))).toBeNull()
      expect(await reader.link('gone')).toBeNull()
    })

    it('refuses a thread id that is not plain characters, even one the store holds, and marks its run as not opening', async () => {
      const w = db()
      automation(w, 'a1', 'One')
      const unsafe = 'abc/../../settings?x=1'
      run(w, 'a1', unsafe, 'ACCEPTED', T0)
      const reader = codexAppStanding(env())
      expect(await reader.link('a1', unsafe)).toBeNull()
      expect((await reader.read())[0]!.runs[0]).toEqual({ id: unsafe, at: '2026-12-04T06:30:00.000Z', result: 'ok', opens: false })
    })
  })

  it('names the database and its write-ahead log for the watch, under CODEX_HOME', () => {
    expect(codexAppDbFiles(env())).toEqual([join(home, 'sqlite', 'codex.db'), join(home, 'sqlite', 'codex.db-wal')])
  })
})
