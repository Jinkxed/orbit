// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDb } from '../../../src/main/store/db'
import { createRun as createSessionRun, setRunStatus, setWaitsOnYou } from '../../../src/main/store/runs'
import {
  addItem,
  ALREADY_RUNNING,
  createRun,
  finishSettledRuns,
  getRun,
  groupItems,
  itemByRun,
  moveItem,
  recordCheck,
  recordOutcome,
  removeItem,
  renameGroup,
  runItem,
  runItems,
  setPhase,
  setSession,
  setTidied,
  setWorkspace,
  shiftLinks,
  shiftsState,
  stopRun,
  tidyCandidate,
  tidyCandidates,
  updateItem,
  workspaceReserved,
} from '../../../src/main/store/shifts'
import { NIGHT_GROUP_ID, runSummary, type NewShiftItem } from '../../../src/shared/shifts'

// The Shifts store on a real database: the groups and Queued items move as the page drags them, a started group
// becomes a run once, and every phase change is a compare-and-set.

let dir: string
let db: DatabaseSync

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-shift-store-'))
  db = openDb(join(dir, 'orbit.db'))
})

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const item = (over: Partial<NewShiftItem> = {}): NewShiftItem => ({
  task: 'Fix the export rows',
  folder: '/repo',
  model: null,
  effort: null,
  check: '',
  sourceRunId: null,
  groupId: NIGHT_GROUP_ID,
  ...over,
})
const tasks = (items: { task: string }[]) => items.map((i) => i.task)
const state = () => shiftsState(db)
const columns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)
const tables = () => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name)
/** A run's stored finish time (epoch ms), null while it goes on. */
const finishedAt = (runId: string) => (db.prepare('SELECT finished_at FROM shift_runs WHERE id = ?').get(runId) as { finished_at: number | null }).finished_at
/** A session run to link items to. */
const sessionRun = (nativeRef: string | null = null) => {
  const run = createSessionRun(db, { instruction: 'x', provider: 'claude', model: 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder: '/repo' })
  if (nativeRef) db.prepare('UPDATE runs SET native_ref = ? WHERE id = ?').run(nativeRef, run.id)
  return run.id
}

describe('migrate', () => {
  it('makes the Night shift group, first and empty', () => {
    expect(state().groups[0]).toEqual({ id: 'night', name: 'Night shift', kind: 'night', items: [] })
    expect(state()).toEqual({ groups: [{ id: 'night', name: 'Night shift', kind: 'night', items: [] }], queued: [], active: [], past: [] })
  })

  it('replaces the first Shifts tables and the runs execution column, once', () => {
    db.close()
    // A database as v0.1.118 left it: the old tables, an old-shaped shift_items, and runs.execution.
    const raw = new DatabaseSync(join(dir, 'orbit.db'))
    raw.exec('DROP TABLE shift_items; DROP TABLE shift_runs; DROP TABLE shift_groups')
    raw.exec('CREATE TABLE shifts (id TEXT PRIMARY KEY, brief TEXT NOT NULL)')
    raw.exec('CREATE TABLE shift_items (id TEXT PRIMARY KEY, shift_id TEXT NOT NULL REFERENCES shifts(id), outcome TEXT NOT NULL)')
    raw.exec('CREATE INDEX shift_items_shift ON shift_items(shift_id)')
    raw.exec('CREATE TABLE shift_attempts (id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES shift_items(id))')
    raw.exec('CREATE TABLE shift_reports (id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES shift_attempts(id))')
    raw.exec('CREATE TABLE shift_decisions (id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES shift_items(id))')
    raw.exec('CREATE TABLE shift_verifications (id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES shift_items(id))')
    raw.exec('ALTER TABLE runs ADD COLUMN execution TEXT')
    raw.exec("INSERT INTO shifts VALUES ('s1', '{}')")
    raw.exec("INSERT INTO shift_items VALUES ('i1', 's1', 'Old work')")
    raw.close()
    db = openDb(join(dir, 'orbit.db'))
    for (const old of ['shifts', 'shift_attempts', 'shift_reports', 'shift_decisions', 'shift_verifications']) expect(tables()).not.toContain(old)
    expect(columns('runs')).not.toContain('execution')
    expect(columns('shift_items')).toContain('task')
    expect(state().groups).toEqual([{ id: 'night', name: 'Night shift', kind: 'night', items: [] }])
    // A second launch finds nothing more to take out, and keeps what was added since.
    addItem(db, item())
    db.close()
    db = openDb(join(dir, 'orbit.db'))
    expect(tasks(state().groups[0]!.items)).toEqual(['Fix the export rows'])
  })

  it('adds the tidied_at column to a shift_items made before the sweep, keeping its items', () => {
    addItem(db, item())
    db.close()
    const raw = new DatabaseSync(join(dir, 'orbit.db'))
    raw.exec('ALTER TABLE shift_items DROP COLUMN tidied_at')
    raw.close()
    db = openDb(join(dir, 'orbit.db'))
    expect(columns('shift_items')).toContain('tidied_at')
    expect(tasks(state().groups[0]!.items)).toEqual(['Fix the export rows'])
  })
})

describe('tidyCandidates', () => {
  /** An item of a run of its own, settled as `phase` and finished at `finishedAt` (epoch ms). */
  const finished = (task: string, finishedAt: number, phase: 'done' | 'needs_you' | 'failed' = 'done') => {
    const { id } = addItem(db, item({ task }))
    createRun(db, NIGHT_GROUP_ID, null, finishedAt - 1000)
    setPhase(db, id, ['waiting'], phase, null)
    finishSettledRuns(db, finishedAt)
    return id
  }

  it('lists the items of runs finished by the cutoff not yet tidied, oldest run first, leaving those waiting on the user or whose session runs', () => {
    const older = finished('older', 1_000)
    // Its worktree's repository, recorded as its start made the worktree.
    setWorkspace(db, older, { workspace: '/work/older', branch: 'orbit/shift-older', baseCommit: 'abc', commonDir: '/repo/.git' })
    const failed = finished('failed', 2_000, 'failed')
    const done = finished('done', 4_000)
    setTidied(db, done, 7_000)
    finished('asks', 5_000, 'needs_you')
    const running = finished('running', 6_000)
    const session = sessionRun()
    setSession(db, running, session)
    setRunStatus(db, session, 'running')
    finished('recent', 9_000)
    // A run still going is never one.
    addItem(db, item({ task: 'open' }))
    createRun(db, NIGHT_GROUP_ID, null, 1)
    expect(tidyCandidates(db, 8_000)).toEqual([
      { id: older, task: 'older', folder: '/repo', branch: 'orbit/shift-older', commonDir: '/repo/.git' },
      { id: failed, task: 'failed', folder: '/repo', branch: null, commonDir: null },
    ])
    // Its session ended: it is one again. One tidied never is.
    setRunStatus(db, session, 'completed')
    expect(tidyCandidates(db, 8_000).map((i) => i.task)).toEqual(['older', 'failed', 'running'])
    expect(tidyCandidate(db, 8_000, running)?.task).toBe('running')
    expect(tidyCandidate(db, 8_000, done)).toBeNull()
  })
})

describe('items and groups', () => {
  it('adds to Night shift, Queued or a custom group, each in order, and refuses a group that is gone', () => {
    const a = addItem(db, item({ task: 'a' }))
    const q = addItem(db, item({ task: 'q', groupId: null }))
    const g = groupItems(db, 'Release prep', [q.id])
    const b = addItem(db, item({ task: 'b', groupId: g.id }))
    const c = addItem(db, item({ task: 'c' }))
    expect(a).toEqual({ id: a.id, task: 'a', folder: '/repo', model: null, effort: null, check: '', groupId: 'night' })
    expect(state().groups.map((x) => [x.name, tasks(x.items)])).toEqual([
      ['Night shift', ['a', 'c']],
      ['Release prep', ['q', 'b']],
    ])
    expect(b.groupId).toBe(g.id)
    const queued = addItem(db, item({ task: 'later', groupId: null }))
    expect(state().queued.map((i) => i.id)).toEqual([queued.id])
    expect(() => addItem(db, item({ groupId: 'nope' }))).toThrow('That group is gone')
  })

  it('a dropped-on item makes a custom group of the two, in order; moving both out removes it', () => {
    const a = addItem(db, item({ task: 'a', groupId: null }))
    const b = addItem(db, item({ task: 'b' }))
    const g = groupItems(db, 'New group', [a.id, b.id])
    expect(g).toEqual({ id: g.id, name: 'New group', kind: 'custom' })
    expect(state().groups.map((x) => [x.name, tasks(x.items)])).toEqual([
      ['Night shift', []],
      ['New group', ['a', 'b']],
    ])
    expect(state().queued).toEqual([])
    moveItem(db, a.id, null)
    expect(state().groups[1]!.items.map((i) => i.id)).toEqual([b.id])
    moveItem(db, b.id, NIGHT_GROUP_ID)
    expect(state().groups.map((x) => x.id)).toEqual(['night'])
    expect(tasks(state().queued)).toEqual(['a'])
    expect(tasks(state().groups[0]!.items)).toEqual(['b'])
  })

  it('renames a custom group, never Night shift', () => {
    const g = groupItems(db, 'New group', [addItem(db, item()).id])
    renameGroup(db, g.id, 'Release prep')
    expect(state().groups[1]!.name).toBe('Release prep')
    expect(() => renameGroup(db, NIGHT_GROUP_ID, 'Day shift')).toThrow('Night shift keeps its name')
    expect(() => renameGroup(db, 'nope', 'x')).toThrow('That group is gone')
  })

  it('edits an item in place, null model and effort included', () => {
    const a = addItem(db, item({ model: 'gpt-6.2-sol', effort: 'high' }))
    updateItem(db, a.id, { task: 'Fix the rows', check: 'pnpm test' })
    expect(state().groups[0]!.items[0]).toMatchObject({ task: 'Fix the rows', check: 'pnpm test', model: 'gpt-6.2-sol', effort: 'high' })
    updateItem(db, a.id, { model: null, effort: null, folder: '/other' })
    expect(state().groups[0]!.items[0]).toMatchObject({ model: null, effort: null, folder: '/other', task: 'Fix the rows' })
  })

  it('removing keeps the row, takes the item off the page, and an empty custom group goes', () => {
    const a = addItem(db, item())
    const b = addItem(db, item({ groupId: null }))
    groupItems(db, 'New group', [b.id])
    removeItem(db, a.id)
    removeItem(db, b.id)
    expect(state().groups.map((g) => [g.id, g.items.length])).toEqual([['night', 0]])
    const rows = db.prepare('SELECT id, removed_at FROM shift_items ORDER BY position').all() as { id: string; removed_at: number | null }[]
    expect(rows.map((r) => r.id)).toEqual([a.id, b.id])
    expect(rows.every((r) => typeof r.removed_at === 'number')).toBe(true)
    expect(() => removeItem(db, a.id)).toThrow('That item is gone')
  })

  it('keeps the thread an item was added from for the runner, off the page', () => {
    const source = sessionRun('abc')
    const a = addItem(db, item({ sourceRunId: source }))
    expect(a).not.toHaveProperty('sourceRunId')
    createRun(db, NIGHT_GROUP_ID, null)
    expect(runItem(db, a.id)).toMatchObject({ id: a.id, sourceRunId: source })
  })
})

describe('createRun', () => {
  it('moves Night shift into a waiting run in order, leaving Night shift empty and there', () => {
    const a = addItem(db, item({ task: 'a' }))
    const b = addItem(db, item({ task: 'b' }))
    const run = createRun(db, NIGHT_GROUP_ID, 5_000, 1_000)
    expect(run).toMatchObject({ name: 'Night shift', startedAt: new Date(1_000).toISOString(), stopped: false })
    expect(run.items.map((i) => [i.id, i.phase])).toEqual([
      [a.id, 'waiting'],
      [b.id, 'waiting'],
    ])
    expect(run.items[0]).toEqual({ id: a.id, task: 'a', folder: '/repo', model: null, effort: null, phase: 'waiting', phaseDetail: null, runId: null, check: null, changes: null, summary: null })
    // What the runner reads of it: the cutoff, and nothing worked or repaired yet.
    expect(runItem(db, a.id)).toMatchObject({ shiftRunId: run.id, stopStartingAt: 5_000, stopped: false, finished: false, workspace: null, branch: null, baseCommit: null, repairs: 0 })
    expect(finishedAt(run.id)).toBeNull()
    expect(state().groups).toEqual([{ id: 'night', name: 'Night shift', kind: 'night', items: [] }])
    expect(state().active.map((r) => r.id)).toEqual([run.id])
    // Its items are the run's now: not edited, moved or removed from the page.
    expect(() => updateItem(db, a.id, { task: 'x' })).toThrow(ALREADY_RUNNING)
    expect(() => moveItem(db, a.id, null)).toThrow(ALREADY_RUNNING)
    expect(() => removeItem(db, a.id)).toThrow(ALREADY_RUNNING)
  })

  it('a custom group goes away once started', () => {
    const g = groupItems(db, 'Release prep', [addItem(db, item()).id])
    const run = createRun(db, g.id, null)
    expect(run).toMatchObject({ name: 'Release prep' })
    expect(runItem(db, run.items[0]!.id)!.stopStartingAt).toBeNull()
    expect(state().groups.map((x) => x.id)).toEqual(['night'])
    expect(() => createRun(db, g.id, null)).toThrow('That group is gone')
  })

  it('refuses an empty group, so a second start (a double click) runs nothing twice', () => {
    expect(() => createRun(db, NIGHT_GROUP_ID, null)).toThrow('Nothing to run in Night shift')
    addItem(db, item())
    createRun(db, NIGHT_GROUP_ID, null)
    expect(() => createRun(db, NIGHT_GROUP_ID, null)).toThrow('Nothing to run in Night shift')
    expect(state().active).toHaveLength(1)
  })
})

describe('phases and runs', () => {
  it('moves only from the listed phases', () => {
    const a = addItem(db, item())
    const run = createRun(db, NIGHT_GROUP_ID, null)
    expect(setPhase(db, a.id, ['checking'], 'done', null)).toBe(false)
    expect(setPhase(db, a.id, ['waiting'], 'working', null)).toBe(true)
    expect(setPhase(db, a.id, ['waiting'], 'working', null)).toBe(false)
    expect(setPhase(db, a.id, ['working'], 'checking', null)).toBe(true)
    expect(setPhase(db, a.id, ['checking'], 'working', 'Repairing')).toBe(true)
    expect(getRun(db, run.id)!.items[0]).toMatchObject({ phase: 'working', phaseDetail: 'Repairing' })
    expect(setPhase(db, a.id, ['working'], 'failed', 'It broke')).toBe(true)
    expect(getRun(db, run.id)!.items[0]).toMatchObject({ phase: 'failed', phaseDetail: 'It broke' })
  })

  it('finishes a run once every item settled, then lists it under Past', () => {
    const a = addItem(db, item())
    const b = addItem(db, item())
    const run = createRun(db, NIGHT_GROUP_ID, null)
    setPhase(db, a.id, ['waiting'], 'working', null)
    setPhase(db, a.id, ['working'], 'needs_you', null)
    expect(finishSettledRuns(db, 9_000)).toEqual([])
    expect(runItems(db).map((i) => i.id)).toEqual([a.id, b.id])
    setPhase(db, b.id, ['waiting'], 'not_started', null)
    expect(finishSettledRuns(db, 9_000)).toEqual([run.id])
    expect(finishSettledRuns(db, 9_500)).toEqual([])
    expect(state().active).toEqual([])
    expect(state().past.map((r) => r.id)).toEqual([run.id])
    expect(finishedAt(run.id)).toBe(9_000)
    expect(runItems(db)).toEqual([])
  })

  it('stopping stops what waits, works or checks, keeps what settled, and finishes the run once', () => {
    const [a, b, c] = [addItem(db, item()), addItem(db, item()), addItem(db, item())]
    const run = createRun(db, NIGHT_GROUP_ID, null)
    setPhase(db, a.id, ['waiting'], 'working', null)
    setPhase(db, b.id, ['waiting'], 'working', null)
    setPhase(db, b.id, ['working'], 'needs_you', null)
    expect(stopRun(db, run.id, 8_000)).toBe(true)
    expect(stopRun(db, run.id, 9_000)).toBe(false)
    const stopped = getRun(db, run.id)!
    expect(stopped).toMatchObject({ stopped: true })
    expect(finishedAt(run.id)).toBe(8_000)
    expect(state().past.map((r) => r.id)).toEqual([run.id])
    expect(stopped.items.map((i) => [i.id, i.phase])).toEqual([
      [a.id, 'stopped'],
      [b.id, 'needs_you'],
      [c.id, 'stopped'],
    ])
  })

  it('records the session, workspace, check and outcome on the run item', () => {
    const a = addItem(db, item({ check: 'pnpm test' }))
    const run = createRun(db, NIGHT_GROUP_ID, 4_000)
    const session = sessionRun('fake-1')
    setSession(db, a.id, session)
    setWorkspace(db, a.id, { workspace: '/work/a', branch: 'orbit/shift-a', baseCommit: 'abc', commonDir: '/repo/.git' })
    recordCheck(db, a.id, { result: 'failed', detail: 'boom' })
    recordOutcome(db, a.id, { summary: 'Fixed it.', changes: { files: 2, added: 10, removed: 3 } })
    // An outcome read later that has nothing new keeps what was recorded.
    recordOutcome(db, a.id, { summary: null, changes: null })
    expect(getRun(db, run.id)!.items[0]).toMatchObject({
      runId: session,
      check: { command: 'pnpm test', result: 'failed', detail: 'boom' },
      summary: 'Fixed it.',
      changes: { files: 2, added: 10, removed: 3 },
    })
    expect(itemByRun(db, session)).toMatchObject({
      id: a.id,
      shiftRunId: run.id,
      runId: session,
      check: 'pnpm test',
      workspace: '/work/a',
      branch: 'orbit/shift-a',
      baseCommit: 'abc',
      stopStartingAt: 4_000,
      stopped: false,
    })
    expect(itemByRun(db, 'other')).toBeNull()
  })
})

describe('shiftLinks', () => {
  it("gives an item's session its worker link and the thread it came from a source link with the same label", () => {
    const source = sessionRun()
    const worker = sessionRun()
    const a = addItem(db, item({ sourceRunId: source }))
    // Waiting in a group: the thread says where it waits, linking no run yet.
    expect(shiftLinks(db).get(source)).toEqual({ shiftRunId: '', role: 'source', label: 'Night shift: Waiting' })
    const run = createRun(db, NIGHT_GROUP_ID, null)
    setPhase(db, a.id, ['waiting'], 'working', null)
    setSession(db, a.id, worker)
    const links = shiftLinks(db)
    expect(links.get(worker)).toEqual({ shiftRunId: run.id, role: 'worker', label: 'Night shift: Working' })
    expect(links.get(source)).toEqual({ shiftRunId: run.id, role: 'source', label: 'Night shift: Working' })
    setPhase(db, a.id, ['working'], 'needs_you', null)
    expect(shiftLinks(db).get(source)?.label).toBe('Night shift: Needs you')
    // Settled and finished: both keep their links while the run is recent.
    setPhase(db, a.id, ['needs_you'], 'done', null)
    finishSettledRuns(db)
    expect(shiftLinks(db).get(worker)?.label).toBe('Night shift: Done')
    expect(shiftLinks(db).get(source)).toEqual({ shiftRunId: run.id, role: 'source', label: 'Night shift: Done' })
  })

  it('shows a done item whose session was judged, after its turn, to end on a question as needing you', () => {
    const source = sessionRun()
    const worker = sessionRun()
    const a = addItem(db, item({ sourceRunId: source }))
    const run = createRun(db, NIGHT_GROUP_ID, null)
    setPhase(db, a.id, ['waiting'], 'working', null)
    setSession(db, a.id, worker)
    // Its turn ended: the session is idle, as a done item's is.
    expect(setRunStatus(db, worker, 'idle')).toBe(true)
    setPhase(db, a.id, ['working'], 'done', null)
    finishSettledRuns(db)
    expect(state().past[0]!.items[0]!.phase).toBe('done')
    // The housekeeper's judgment lands after the run finished.
    expect(setWaitsOnYou(db, worker, true)).toBe(true)
    expect(state().past[0]).toMatchObject({ id: run.id, items: [{ id: a.id, phase: 'needs_you' }] })
    expect(runSummary(state().past[0]!)).toBe('0 of 1 done · 1 needs you')
    expect(shiftLinks(db).get(worker)?.label).toBe('Night shift: Needs you')
    expect(shiftLinks(db).get(source)?.label).toBe('Night shift: Needs you')
    // Stored as done all along: the run stays finished, and an answered question shows it done again.
    expect(finishedAt(run.id)).not.toBeNull()
    setWaitsOnYou(db, worker, false)
    expect(state().past[0]!.items[0]!.phase).toBe('done')
  })

  it('shows a judged done item as done while its session runs the reply turn or after that turn failed, as Home does', () => {
    const worker = sessionRun()
    const a = addItem(db, item())
    createRun(db, NIGHT_GROUP_ID, null)
    setPhase(db, a.id, ['waiting'], 'working', null)
    setSession(db, a.id, worker)
    expect(setRunStatus(db, worker, 'idle')).toBe(true)
    setPhase(db, a.id, ['working'], 'done', null)
    finishSettledRuns(db)
    expect(setWaitsOnYou(db, worker, true)).toBe(true)
    expect(state().past[0]!.items[0]!.phase).toBe('needs_you')
    // You answered it: the reply turn runs, and the judgment is cleared only when it ends.
    expect(setRunStatus(db, worker, 'running')).toBe(true)
    expect(state().past[0]!.items[0]!.phase).toBe('done')
    expect(shiftLinks(db).get(worker)?.label).toBe('Night shift: Done')
    expect(setRunStatus(db, worker, 'failed', { error: 'x' })).toBe(true)
    expect(state().past[0]!.items[0]!.phase).toBe('done')
  })

  it('of several items from one thread, links the working one first, then the first by position', () => {
    const source = sessionRun()
    const first = addItem(db, item({ sourceRunId: source, groupId: null }))
    const group = groupItems(db, 'Release prep', [first.id])
    const second = addItem(db, item({ sourceRunId: source }))
    // Both wait in their groups: the first by position wins.
    expect(shiftLinks(db).get(source)).toEqual({ shiftRunId: '', role: 'source', label: 'Release prep: Waiting' })
    const firstRun = createRun(db, group.id, null)
    const secondRun = createRun(db, NIGHT_GROUP_ID, null)
    expect(shiftLinks(db).get(source)).toEqual({ shiftRunId: firstRun.id, role: 'source', label: 'Release prep: Waiting' })
    // The later one works: it wins over the one still waiting before it.
    setPhase(db, second.id, ['waiting'], 'working', null)
    expect(shiftLinks(db).get(source)).toEqual({ shiftRunId: secondRun.id, role: 'source', label: 'Night shift: Working' })
    // Settled, it no longer comes first: the first by position wins again.
    setPhase(db, second.id, ['working'], 'done', null)
    expect(shiftLinks(db).get(source)).toEqual({ shiftRunId: firstRun.id, role: 'source', label: 'Release prep: Waiting' })
  })

  it('links nothing for an item removed, nor for a run finished more than 30 days ago', () => {
    const source = sessionRun()
    const a = addItem(db, item({ sourceRunId: source }))
    removeItem(db, a.id)
    expect(shiftLinks(db).size).toBe(0)
    const worker = sessionRun()
    const b = addItem(db, item())
    createRun(db, NIGHT_GROUP_ID, null)
    setSession(db, b.id, worker)
    setPhase(db, b.id, ['waiting'], 'not_started', null)
    finishSettledRuns(db, 1_000)
    expect(shiftLinks(db, 1_000 + 30 * 86_400_000 - 1).has(worker)).toBe(true)
    expect(shiftLinks(db, 1_000 + 30 * 86_400_000 + 1).has(worker)).toBe(false)
  })
})

describe('workspaceReserved', () => {
  it("holds an item's worktree, and a folder holding it, only while it works or is checked", async () => {
    const a = addItem(db, item())
    createRun(db, NIGHT_GROUP_ID, null)
    const ws = join(dir, 'work', a.id)
    setWorkspace(db, a.id, { workspace: join(ws, 'pkg'), branch: 'orbit/shift-x', baseCommit: 'abc', commonDir: null })
    expect(await workspaceReserved(db, ws)).toBe(false)
    setPhase(db, a.id, ['waiting'], 'working', null)
    expect(await workspaceReserved(db, ws)).toBe(true)
    expect(await workspaceReserved(db, join(dir, 'elsewhere'))).toBe(false)
    setPhase(db, a.id, ['working'], 'checking', null)
    expect(await workspaceReserved(db, ws)).toBe(true)
    setPhase(db, a.id, ['checking'], 'done', null)
    expect(await workspaceReserved(db, ws)).toBe(false)
  })
})
