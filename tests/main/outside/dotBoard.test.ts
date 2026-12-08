// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { boardRowsByRef, type DotBoard, fileOutsideSession, looseRunRows, outsideRows } from '../../../src/main/outside/file'
import { DOT_PARENT_REF } from '../../../src/shared/dot'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { setTrackedRecord, upsertExternalSession } from '../../../src/main/store/external'
import { createStepAndRun, setGeneratedTitle, setNativeRef } from '../../../src/main/store/runs'
import { observeAppTitle } from '../../../src/main/store/sessionTitles'
import { sessionFamilies } from '../../../src/shared/outside'
import type { BackgroundJob, Provider, Run } from '../../../src/shared/types'

const ROOM = 'room-pip'
const NOW = Date.now()
const iso = (agoMs: number) => new Date(NOW - agoMs).toISOString()

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-dot-board-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** A goal-less run on `provider`'s session `nativeRef`, its turn over. */
function looseRun(provider: Provider, nativeRef: string): Run {
  const run = createStepAndRun(db, { goalId: null, instruction: `On ${nativeRef}`, action: null, provider, model: provider, effort: null, permissionProfile: 'auto', folder: root, status: 'idle' })
  setNativeRef(db, run.id, nativeRef)
  return run
}

/** An outside session awaiting filing, its last turn done a minute ago. */
function outside(provider: Provider, nativeRef: string): string {
  const { id } = upsertExternalSession(db, { provider, nativeRef, folder: root, title: `Outside ${nativeRef}`, firstMessage: 'Placeholder', lastActivityAt: NOW - 120_000 })
  setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 60_000, awaitingUser: false, jobsText: null, sig: 's' })
  return id
}

const job = (id: string, readAgoMs: number): BackgroundJob => ({
  id,
  kind: 'agent',
  name: `Task ${id}`,
  startedAt: iso(3_600_000),
  activity: { tool: null, text: 'Running', at: iso(readAgoMs) },
})

describe("the dot's tasks on the board", () => {
  it("folds a local Codex session that is one of the dot's tasks under the dot's run, across providers", () => {
    const dot = looseRun('dot', ROOM)
    const task = outside('codex', 'task-1')
    const other = outside('codex', 'not-a-task')
    const sameIdElsewhere = outside('claude', 'task-1')
    const taskRun = looseRun('codex', 'task-2')
    const board: DotBoard = { roomId: ROOM, jobs: [], taskIds: new Set(['task-1', 'task-2']) }
    const rowByRef = boardRowsByRef(db)
    const outsideOf = (id: string, d: DotBoard | null) => outsideRows(db, root, [], { rowByRef, dot: d }).find((r) => r.id === id)!
    const runOf = (id: string, d: DotBoard | null) => looseRunRows(db, root, [], { rowByRef, dot: d }).find((r) => r.id === id)!
    expect(outsideOf(task, board).parentId).toBe(dot.id)
    expect(runOf(taskRun.id, board).parentId).toBe(dot.id)
    // Only a Codex thread whose id is a task folds; the dot itself has no parent.
    expect(outsideOf(other, board).parentId).toBeNull()
    expect(outsideOf(sameIdElsewhere, board).parentId).toBeNull()
    expect(runOf(dot.id, board).parentId).toBeNull()
    // With the dot off (no board) nothing folds.
    expect(outsideOf(task, null).parentId).toBeNull()
    expect(runOf(taskRun.id, null).parentId).toBeNull()
    // Nor while the dot has no run on the board to fold under.
    expect(outsideOf(task, { ...board, roomId: 'another-room' }).parentId).toBeNull()

    const rows = [...outsideRows(db, root, [], { rowByRef, dot: board }), ...looseRunRows(db, root, [], { rowByRef, dot: board })]
    const families = sessionFamilies(rows, NOW)
    const family = families.find((f) => f.row.id === dot.id)!
    expect(family.children.map((c) => c.row.id).sort()).toEqual([task, taskRun.id].sort())
    expect(families.some((f) => f.row.id === task || f.row.id === taskRun.id)).toBe(false)
  })

  it('folds a local Codex session the dot created (listed with the dot marker) under the dot, though its id is no task in the room', async () => {
    const dot = looseRun('dot', ROOM)
    const { id: made } = upsertExternalSession(db, {
      provider: 'codex',
      nativeRef: 'local-made-by-dot',
      folder: root,
      title: 'List scratch folder files',
      firstMessage: 'Placeholder',
      lastActivityAt: NOW - 120_000,
      parentRef: DOT_PARENT_REF,
    })
    setTrackedRecord(db, made, { lastTurn: 'completed', recordActivityAt: NOW - 60_000, awaitingUser: false, jobsText: null, sig: 's' })
    const board: DotBoard = { roomId: ROOM, jobs: [], taskIds: new Set() }
    const rowByRef = boardRowsByRef(db)
    const row = (d: DotBoard | null) => outsideRows(db, root, [], { rowByRef, dot: d }).find((r) => r.id === made)!
    expect(row(board).parentId).toBe(dot.id)
    // With the dot off it is a card of its own: the marker never resolves to anything else.
    expect(row(null).parentId).toBeNull()

    // Continued in Orbit, the run keeps the marker and still folds under the dot.
    const filed = await fileOutsideSession(db, made, null, { readHistory: async () => null })
    expect((db.prepare('SELECT parent_ref FROM runs WHERE id = ?').get(filed.id) as { parent_ref: string }).parent_ref).toBe(DOT_PARENT_REF)
    const runRow = looseRunRows(db, root, [], { rowByRef: boardRowsByRef(db), dot: board }).find((r) => r.id === filed.id)!
    expect(runRow.parentId).toBe(dot.id)
  })

  it("puts the dot's running tasks on its row as jobs, so it works in background while they run", () => {
    const dot = looseRun('dot', ROOM)
    // The dot last spoke 40 days ago: its running tasks still bring its card to Working.
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(NOW - 40 * 86_400_000, dot.id)
    const board: DotBoard = { roomId: ROOM, jobs: [job('t1', 20_000), job('t2', 5_000)], taskIds: new Set(['t1', 't2']) }
    const row = looseRunRows(db, root, [], { dot: board }).find((r) => r.id === dot.id)!
    expect(row.jobs).toEqual(board.jobs)
    expect(row.recordActivityAt).toBe(iso(5_000))
    const [family] = sessionFamilies([row], NOW, () => true)
    expect(family!.placement).toMatchObject({ column: 'working', background: 2, jobs: ['Task t1', 'Task t2'] })
    // No running task: no jobs, and the row's activity is the run's own (a run has no record of its own to read).
    const idle = looseRunRows(db, root, [], { dot: { ...board, jobs: [] } }).find((r) => r.id === dot.id)!
    expect(idle.jobs).toBeUndefined()
    expect(idle.recordActivityAt).toBeNull()
    expect(idle.lastActivityAt).toBe(new Date(NOW - 40 * 86_400_000).toISOString())
    // Another provider's run never takes the dot's jobs.
    const other = looseRun('codex', ROOM)
    expect(looseRunRows(db, root, [], { dot: board }).find((r) => r.id === other.id)!.jobs).toBeUndefined()
  })
})

describe("what Orbit's updates to the dot read of a row", () => {
  it("marks a dot's local task by its listing, with the dot off and as a run continued in Orbit; nothing else", async () => {
    const { id: made } = upsertExternalSession(db, { provider: 'codex', nativeRef: 'made', folder: root, title: 'T', firstMessage: 'P', lastActivityAt: NOW - 120_000, parentRef: DOT_PARENT_REF })
    const plain = outside('codex', 'plain')
    const rows = outsideRows(db, root, [], { dot: null })
    expect(rows.find((r) => r.id === made)!.dotTask).toBe(true)
    expect(rows.find((r) => r.id === plain)!).not.toHaveProperty('dotTask')
    const filed = await fileOutsideSession(db, made, null, { readHistory: async () => null })
    expect(looseRunRows(db, root, [], { dot: null }).find((r) => r.id === filed.id)!.dotTask).toBe(true)
  })

  it("marks the dot's tasks by this launch's ids with the dot off, and what folds under the dot's row; never the dot's own row", () => {
    const dot = looseRun('dot', ROOM)
    const task = outside('codex', 'task-1')
    const taskRun = looseRun('codex', 'task-2')
    const folded = outside('codex', 'task-3')
    const plain = outside('codex', 'plain')
    const rowByRef = boardRowsByRef(db)
    const launch = new Set(['task-1', 'task-2'])
    // Off (no board), the launch's task ids still mark its tasks.
    const off = [...outsideRows(db, root, [], { rowByRef, dot: null, dotTaskIds: launch }), ...looseRunRows(db, root, [], { rowByRef, dot: null, dotTaskIds: launch })]
    const marked = (rows: typeof off) => rows.filter((r) => r.dotTask === true).map((r) => r.id).sort()
    expect(marked(off)).toEqual([task, taskRun.id].sort())
    // Connected, one of its current tasks folds under its row and is marked though this launch never named it.
    const board: DotBoard = { roomId: ROOM, jobs: [], taskIds: new Set(['task-3']) }
    const on = [...outsideRows(db, root, [], { rowByRef, dot: board, dotTaskIds: launch }), ...looseRunRows(db, root, [], { rowByRef, dot: board, dotTaskIds: launch })]
    expect(on.find((r) => r.id === folded)!.parentId).toBe(dot.id)
    expect(marked(on)).toEqual([task, taskRun.id, folded].sort())
    expect(on.find((r) => r.id === plain)!).not.toHaveProperty('dotTask')
    expect(on.find((r) => r.id === dot.id)!).not.toHaveProperty('dotTask')
  })

  it("marks a run's title that is only its instruction, never a session or generated title (even one that reads the same)", () => {
    const untitled = looseRun('claude', 'untitled')
    const generated = looseRun('claude', 'generated')
    setGeneratedTitle(db, generated.id, 'On generated')
    const named = looseRun('claude', 'named')
    observeAppTitle(db, 'claude', 'named', 'On named', true)
    const rows = looseRunRows(db, root, [])
    const of = (id: string) => rows.find((r) => r.id === id)!
    expect(of(untitled.id)).toMatchObject({ title: 'On untitled', instructionTitle: true })
    expect(of(generated.id)).toMatchObject({ title: 'On generated', firstMessage: 'On generated' })
    expect(of(generated.id)).not.toHaveProperty('instructionTitle')
    expect(of(named.id)).toMatchObject({ title: 'On named' })
    expect(of(named.id)).not.toHaveProperty('instructionTitle')
    // An outside session's title is its app's: never marked.
    const id = outside('claude', 'outside-1')
    expect(outsideRows(db, root, []).find((r) => r.id === id)!).not.toHaveProperty('instructionTitle')
  })
})
