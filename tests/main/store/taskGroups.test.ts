// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { boardLayout, makeGroup, ungroup } from '../../../src/main/store/board'
import { openDb } from '../../../src/main/store/db'
import {
  createTaskGroup,
  dissolveTaskGroup,
  getTaskGroup,
  listTaskGroups,
  moveTodo,
  passRate,
  recentScreenedOut,
  recordScreen,
  recordSend,
  renameTaskGroup,
  setBoardGroup,
  setTaskGroupExtraFolders,
  setTaskGroupFolder,
  TASKS_EXTRA_FOLDERS_KEY,
  tasksForRef,
  undoBatch,
} from '../../../src/main/store/taskGroups'
import { closeTodo, createTodo, deleteTodo, listTodos, undoEvent, updateTodo } from '../../../src/main/store/todos'
import { setSetting } from '../../../src/main/store/settings'
import { GROUP_FOLDERS_DAMAGED } from '../../../src/shared/extraFolders'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-task-groups-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  vi.useRealTimers()
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const DAY = 24 * 60 * 60 * 1000
const auto = (text: string) => createTodo(db, { text, by: 'for_you', origin: 'session' })
const todo = (id: string) => listTodos(db, Date.now(), []).todos.find((t) => t.id === id)
const textOf = (todoId: string) => (db.prepare('SELECT text FROM todos WHERE id = ?').get(todoId) as { text: string }).text
/** A screen of the todo's text as it is now. */
const screen = (todoId: string, verdict: 'ready' | 'needs_detail' | 'human_only' | 'not_needed', rewrite: string | null = null) =>
  recordScreen(db, todoId, { text: textOf(todoId), verdict, reason: `Judged ${verdict}`, rewrite, backend: 'claude', model: 'haiku' })
/** Runs `fn` with Date.now() reading `at`. */
function at<T>(ms: number, fn: () => T): T {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(ms)
  try {
    return fn()
  } finally {
    vi.useRealTimers()
  }
}

describe('task groups store', () => {
  it('creates a group with a trimmed name, refuses an empty or 61-character one, and lists only live groups', () => {
    const g = createTaskGroup(db, { name: '  Retry and release  ', folder: ' /r/orbit ', by: 'chad' })
    expect(g).toMatchObject({ name: 'Retry and release', folder: '/r/orbit', createdBy: 'chad', boardGroupId: null })
    expect(() => createTaskGroup(db, { name: '   ', by: 'chad' })).toThrow('Invalid group label')
    expect(() => createTaskGroup(db, { name: 'x'.repeat(61), by: 'chad' })).toThrow('Invalid group label')
    expect(createTaskGroup(db, { name: 'x'.repeat(60), by: 'housekeeping' }).name).toHaveLength(60)
    const other = createTaskGroup(db, { name: 'Docs', by: 'housekeeping' })
    expect(listTaskGroups(db).map((x) => x.name)).toEqual(['Retry and release', 'x'.repeat(60), 'Docs'])
    dissolveTaskGroup(db, other.id, 'chad')
    expect(listTaskGroups(db).map((x) => x.id)).not.toContain(other.id)
    expect(listTaskGroups(db)).toHaveLength(2)
  })

  it('creates a group holding the todos it is given, in one change: an unknown todo makes nothing', () => {
    const [a, b, c] = [auto('One'), auto('Two'), auto('Three')]
    expect(() => createTaskGroup(db, { name: 'Pair', by: 'chad', todoIds: [a.id, 'no-such-todo'] })).toThrow('Unknown todo no-such-todo')
    expect(listTaskGroups(db)).toEqual([])
    expect(todo(a.id)!.groupId).toBeNull()
    const g = createTaskGroup(db, { name: 'Pair', by: 'chad', todoIds: [a.id, b.id] })
    expect([todo(a.id)!.groupId, todo(b.id)!.groupId, todo(c.id)!.groupId]).toEqual([g.id, g.id, null])
    const moves = db.prepare(`SELECT "by" FROM todo_events WHERE kind = 'edited' AND todo_id IN (?, ?)`).all(a.id, b.id) as { by: string }[]
    expect(moves).toEqual([{ by: 'chad' }, { by: 'chad' }])
  })

  it('getTaskGroup reads a live group and refuses an unknown or dissolved one by id', () => {
    const g = createTaskGroup(db, { name: 'Release', by: 'chad' })
    expect(getTaskGroup(db, g.id)).toEqual(g)
    expect(() => getTaskGroup(db, 'nope')).toThrow('Unknown task group nope')
    dissolveTaskGroup(db, g.id, 'chad')
    expect(() => getTaskGroup(db, g.id)).toThrow(`Unknown task group ${g.id}`)
  })

  it('moving a todo writes an edited event with the old group in before, and undoing it moves the todo back', () => {
    const a = createTaskGroup(db, { name: 'A', by: 'chad' })
    const b = createTaskGroup(db, { name: 'B', by: 'chad' })
    const t = auto('Retry the upload')
    expect(moveTodo(db, t.id, a.id, 'chad')).toBe(true)
    expect(moveTodo(db, t.id, a.id, 'chad')).toBe(false)
    expect(moveTodo(db, t.id, b.id, 'chad')).toBe(true)
    const move = db.prepare(`SELECT id, kind, before, after FROM todo_events WHERE todo_id = ? ORDER BY rowid DESC LIMIT 1`).get(t.id) as {
      id: string
      kind: string
      before: string
      after: string
    }
    expect(move.kind).toBe('edited')
    expect(JSON.parse(move.before).groupId).toBe(a.id)
    expect(JSON.parse(move.after).groupId).toBe(b.id)
    expect(todo(t.id)!.groupId).toBe(b.id)
    expect(undoEvent(db, move.id)).toBe(true)
    expect(todo(t.id)!.groupId).toBe(a.id)
  })

  it('refuses to move a todo into a group that does not exist or is dissolved', () => {
    const t = auto('Retry the upload')
    expect(() => moveTodo(db, t.id, 'no-such-group', 'chad')).toThrow('Unknown task group no-such-group')
    const g = createTaskGroup(db, { name: 'Gone', by: 'chad' })
    dissolveTaskGroup(db, g.id, 'chad')
    expect(() => moveTodo(db, t.id, g.id, 'chad')).toThrow(`Unknown task group ${g.id}`)
    expect(todo(t.id)!.groupId).toBeNull()
  })

  it('dissolving soft deletes the group and ungroups its tasks in one batch, which undoBatch reverses', () => {
    const g = createTaskGroup(db, { name: 'Release', by: 'chad' })
    const keep = createTaskGroup(db, { name: 'Keep', by: 'chad' })
    const t1 = auto('One')
    const t2 = auto('Two')
    const t3 = auto('Three')
    moveTodo(db, t1.id, g.id, 'chad')
    moveTodo(db, t2.id, g.id, 'chad')
    moveTodo(db, t3.id, keep.id, 'chad')
    const batch = dissolveTaskGroup(db, g.id, 'chad')
    const row = db.prepare('SELECT deleted_at FROM task_groups WHERE id = ?').get(g.id) as { deleted_at: number | null }
    expect(row.deleted_at).not.toBeNull()
    expect([todo(t1.id)!.groupId, todo(t2.id)!.groupId, todo(t3.id)!.groupId]).toEqual([null, null, keep.id])
    const batched = db.prepare('SELECT todo_id FROM todo_events WHERE batch_id = ? ORDER BY rowid').all(batch) as { todo_id: string }[]
    expect(batched.map((e) => e.todo_id)).toEqual([t1.id, t2.id])

    expect(undoBatch(db, batch)).toBe(true)
    expect((db.prepare('SELECT deleted_at FROM task_groups WHERE id = ?').get(g.id) as { deleted_at: number | null }).deleted_at).toBeNull()
    expect(listTaskGroups(db).map((x) => x.id)).toEqual([g.id, keep.id])
    expect([todo(t1.id)!.groupId, todo(t2.id)!.groupId, todo(t3.id)!.groupId]).toEqual([g.id, g.id, keep.id])
    expect(undoBatch(db, batch)).toBe(false)
  })

  it('undoing an empty group dissolve brings the group back', () => {
    const g = createTaskGroup(db, { name: 'Empty', by: 'chad' })
    const batch = dissolveTaskGroup(db, g.id, 'chad')
    expect(listTaskGroups(db)).toEqual([])
    expect(undoBatch(db, batch)).toBe(true)
    expect(listTaskGroups(db).map((x) => x.id)).toEqual([g.id])
  })

  it('undoBatch on a Group similar batch moves both todos back to no group and removes the group it made', () => {
    const t1 = auto('One')
    const t2 = auto('Two')
    const batch = 'batch-1'
    const g = createTaskGroup(db, { name: 'Similar', by: 'housekeeping', batchId: batch })
    moveTodo(db, t1.id, g.id, 'chad', batch)
    moveTodo(db, t2.id, g.id, 'chad', batch)
    expect([todo(t1.id)!.groupId, todo(t2.id)!.groupId]).toEqual([g.id, g.id])
    expect(undoBatch(db, batch)).toBe(true)
    expect([todo(t1.id)!.groupId, todo(t2.id)!.groupId]).toEqual([null, null])
    expect(listTaskGroups(db)).toEqual([])
    expect(undoBatch(db, batch)).toBe(false)
  })

  it('undoBatch keeps a task Chad moved after the batch where he put it, and still reverses the rest', () => {
    const [t1, t2, t3] = [auto('One'), auto('Two'), auto('Three')]
    const batch = 'batch-similar'
    const g = createTaskGroup(db, { name: 'Similar', by: 'housekeeping', batchId: batch })
    for (const t of [t1, t2, t3]) moveTodo(db, t.id, g.id, 'chad', batch)
    const mine = createTaskGroup(db, { name: 'Mine', by: 'chad' })
    moveTodo(db, t2.id, mine.id, 'chad')
    moveTodo(db, t3.id, null, 'chad')

    expect(undoBatch(db, batch)).toBe(true)
    expect([todo(t1.id)!.groupId, todo(t2.id)!.groupId, todo(t3.id)!.groupId]).toEqual([null, mine.id, null])
    expect(listTaskGroups(db).map((x) => x.name)).toEqual(['Mine'])
  })

  it('undoBatch keeps a group it made while a task Chad moved into it since is there, and reverses the batch\'s own moves', () => {
    const [t1, t2, mine] = [auto('One'), auto('Two'), auto('Mine')]
    const batch = 'batch-kept'
    const g = createTaskGroup(db, { name: 'Similar', by: 'housekeeping', todoIds: [t1.id, t2.id], batchId: batch })
    moveTodo(db, mine.id, g.id, 'chad')

    expect(undoBatch(db, batch)).toBe(true)
    expect([todo(t1.id)!.groupId, todo(t2.id)!.groupId, todo(mine.id)!.groupId]).toEqual([null, null, g.id])
    expect(listTaskGroups(db).map((x) => [x.name, x.openCount])).toEqual([['Similar', 1]])
  })

  it("undoing a dissolve leaves a task Chad has since put in another group there; the rest return", () => {
    const g = createTaskGroup(db, { name: 'Release', by: 'chad' })
    const [t1, t2] = [auto('One'), auto('Two')]
    moveTodo(db, t1.id, g.id, 'chad')
    moveTodo(db, t2.id, g.id, 'chad')
    const batch = dissolveTaskGroup(db, g.id, 'chad')
    const other = createTaskGroup(db, { name: 'Other', by: 'chad' })
    moveTodo(db, t2.id, other.id, 'chad')

    expect(undoBatch(db, batch)).toBe(true)
    expect([todo(t1.id)!.groupId, todo(t2.id)!.groupId]).toEqual([g.id, other.id])
  })

  it('counts each group\'s open tasks and its tasks ever sent, closed ones included and deleted ones not', () => {
    const g = createTaskGroup(db, { name: 'Release', by: 'chad' })
    const [open, sentOpen, sentDone, sentDeleted, held] = ['Open', 'Sent open', 'Sent done', 'Sent deleted', 'Held'].map((t) => auto(t).id)
    for (const id of [open, sentOpen, sentDone, sentDeleted, held]) moveTodo(db, id, g.id, 'chad')
    for (const id of [sentOpen, sentDone, sentDeleted]) recordSend(db, id, 'sent', `run-${id}`, null)
    recordSend(db, held!, 'held', null, null)
    closeTodo(db, sentDone!, 'chad', 'closed')
    deleteTodo(db, sentDeleted!)
    const empty = createTaskGroup(db, { name: 'Empty', by: 'chad' })

    expect(getTaskGroup(db, g.id)).toMatchObject({ openCount: 3, sentCount: 2, kind: 'yours' })
    expect(listTaskGroups(db).map((x) => [x.name, x.openCount, x.sentCount, x.kind])).toEqual([
      ['Release', 3, 2, 'yours'],
      ['Empty', 0, 0, null],
    ])
    closeTodo(db, open!, 'chad', 'closed')
    closeTodo(db, sentOpen!, 'chad', 'closed')
    closeTodo(db, held!, 'chad', 'dismissed')
    expect(getTaskGroup(db, g.id)).toMatchObject({ openCount: 0, sentCount: 2, kind: null })
    expect(getTaskGroup(db, empty.id)).toMatchObject({ openCount: 0, sentCount: 0, kind: null })
  })

  it('a deleted member of a dissolved group comes back in no group', () => {
    const g = createTaskGroup(db, { name: 'Release', by: 'chad' })
    const t = auto('One')
    moveTodo(db, t.id, g.id, 'chad')
    const deleted = deleteTodo(db, t.id)
    dissolveTaskGroup(db, g.id, 'chad')
    undoEvent(db, deleted)
    expect(todo(t.id)).toMatchObject({ state: 'open', groupId: null })
  })

  it('renaming renames the live Home group too, and leaves a dissolved one alone', () => {
    const g = createTaskGroup(db, { name: 'Release', by: 'chad' })
    const home = makeGroup(db, ['run:a', 'run:b'], 'Release')
    setBoardGroup(db, g.id, home.id)
    renameTaskGroup(db, g.id, '  Ship it  ')
    expect(listTaskGroups(db)[0]).toMatchObject({ name: 'Ship it', boardGroupId: home.id })
    expect(boardLayout(db).groups.find((x) => x.id === home.id)?.label).toBe('Ship it')
    ungroup(db, home.id)
    renameTaskGroup(db, g.id, 'Later')
    expect(listTaskGroups(db)[0]!.name).toBe('Later')
    expect(db.prepare('SELECT label FROM board_groups WHERE id = ?').get(home.id)).toEqual({ label: 'Ship it' })
    expect(() => renameTaskGroup(db, g.id, '')).toThrow('Invalid group label')
    expect(() => renameTaskGroup(db, 'nope', 'X')).toThrow('Unknown task group nope')
  })

  it('lists a group\'s Home group only while it is live, so "Open on Home" never names a dissolved one', () => {
    const g = createTaskGroup(db, { name: 'Release', by: 'chad' })
    const home = makeGroup(db, ['run:a', 'run:b'], 'Release')
    setBoardGroup(db, g.id, home.id)
    expect(listTaskGroups(db)[0]!.boardGroupId).toBe(home.id)
    expect(getTaskGroup(db, g.id).boardGroupId).toBe(home.id)
    ungroup(db, home.id)
    expect(listTaskGroups(db)[0]!.boardGroupId).toBeNull()
    expect(getTaskGroup(db, g.id).boardGroupId).toBeNull()
  })

  it('sets and clears the group folder', () => {
    const g = createTaskGroup(db, { name: 'Release', by: 'chad' })
    setTaskGroupFolder(db, g.id, '/r/orbit')
    expect(listTaskGroups(db)[0]!.folder).toBe('/r/orbit')
    setTaskGroupFolder(db, g.id, null)
    expect(listTaskGroups(db)[0]!.folder).toBeNull()
  })

  it('screens and sends are append-only', () => {
    const t = auto('One')
    const s = screen(t.id, 'ready')
    expect(() => db.prepare(`UPDATE task_screens SET verdict = 'not_needed' WHERE id = ?`).run(s.id)).toThrow(/append-only/)
    expect(() => db.prepare('DELETE FROM task_screens WHERE id = ?').run(s.id)).toThrow(/append-only/)
    recordSend(db, t.id, 'held', null, s.id)
    expect(() => db.prepare(`UPDATE task_sends SET decision = 'sent'`).run()).toThrow(/append-only/)
    expect(() => db.prepare('DELETE FROM task_sends').run()).toThrow(/append-only/)
    expect(db.prepare('SELECT decision, screen_id FROM task_sends').all()).toEqual([{ decision: 'held', screen_id: s.id }])
  })

  it('the pass rate counts each task first screened in the last 7 days, by its first verdict', () => {
    const now = Date.now()
    const a = auto('A')
    const b = auto('B')
    const c = auto('C')
    at(now - 2 * DAY, () => screen(a.id, 'needs_detail'))
    at(now - DAY, () => screen(a.id, 'ready'))
    at(now - 8 * DAY, () => screen(b.id, 'ready'))
    at(now - DAY, () => screen(c.id, 'ready'))
    // b was first screened before the week: screened again inside it, it still does not count.
    at(now - DAY, () => screen(b.id, 'ready'))
    expect(passRate(db, now)).toEqual({ ready: 1, screened: 2 })
    expect(passRate(db, now + 30 * DAY)).toEqual({ ready: 0, screened: 0 })
  })

  it('a todo shows its latest screen until its text changes, then none', () => {
    const t0 = Date.now()
    const t = at(t0, () => auto('Retry the upload'))
    expect(todo(t.id)!.screen).toBeNull()
    at(t0 + 1, () => screen(t.id, 'needs_detail', 'Retry the S3 upload in scripts/release.mjs'))
    const s = at(t0 + 2, () => screen(t.id, 'ready'))
    expect(todo(t.id)!.screen).toEqual({ id: s.id, verdict: 'ready', reason: 'Judged ready', rewrite: null, at: s.at })
    // A change that is not to the text keeps the screen.
    at(t0 + 3, () => updateTodo(db, t.id, { dueOn: '2026-12-10' }, 'chad'))
    expect(todo(t.id)!.screen?.id).toBe(s.id)
    at(t0 + 4, () => updateTodo(db, t.id, { text: 'Retry the S3 upload' }, 'chad'))
    expect(todo(t.id)!.screen).toBeNull()
    const again = at(t0 + 5, () => screen(t.id, 'not_needed'))
    expect(todo(t.id)!.screen).toMatchObject({ id: again.id, verdict: 'not_needed' })
    // Back to the words screened before: that screen speaks for them again.
    at(t0 + 6, () => updateTodo(db, t.id, { text: 'Retry the upload' }, 'chad'))
    expect(todo(t.id)!.screen?.id).toBe(s.id)
    expect(db.prepare('SELECT text FROM task_screens WHERE id = ?').get(again.id)).toEqual({ text: 'Retry the S3 upload' })
  })

  it('a sent task shows its run, and a held one does not', () => {
    const t = auto('One')
    const held = auto('Two')
    expect(todo(t.id)!.sent).toBeNull()
    recordSend(db, t.id, 'sent', 'run-1', null)
    recordSend(db, held.id, 'held', null, null)
    expect(todo(t.id)!.sent).toMatchObject({ runId: 'run-1' })
    expect(Date.parse(todo(t.id)!.sent!.at)).not.toBeNaN()
    expect(todo(held.id)!.sent).toBeNull()
    expect(() => recordSend(db, t.id, 'sent', null, null)).toThrow('A sent task needs its run')
    expect(() => recordSend(db, 'no-such-todo', 'held', null, null)).toThrow('Unknown todo no-such-todo')
  })

  it('a task whose session failed reads sent and failed, and leaves the sent count; a stopped one stays sent', () => {
    const g = createTaskGroup(db, { name: 'Release', by: 'chad' })
    const [failed, stopped] = [auto('Failed'), auto('Stopped')]
    const [failedRun, stoppedRun] = [run('claude', 'ref-failed'), run('claude', 'ref-stopped')]
    for (const [t, r] of [[failed, failedRun], [stopped, stoppedRun]] as const) {
      moveTodo(db, t.id, g.id, 'chad')
      recordSend(db, t.id, 'sent', r, null)
    }
    expect(todo(failed.id)!.sent).toMatchObject({ runId: failedRun, failed: false })
    expect(getTaskGroup(db, g.id).sentCount).toBe(2)

    db.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").run(failedRun)
    db.prepare("UPDATE runs SET status = 'interrupted' WHERE id = ?").run(stoppedRun)
    expect(todo(failed.id)!.sent).toMatchObject({ runId: failedRun, failed: true })
    expect(todo(stopped.id)!.sent).toMatchObject({ runId: stoppedRun, failed: false })
    expect(getTaskGroup(db, g.id).sentCount).toBe(1)
  })
})

/** Files an Orbit run of `provider` on session `nativeRef` and returns its id. */
let runs = 0
function run(provider: string, nativeRef: string): string {
  const id = `run-${++runs}`
  db.prepare("INSERT INTO runs (id, instruction, provider, native_ref, status, started_at) VALUES (?, 'Placeholder', ?, ?, 'idle', 1)").run(id, provider, nativeRef)
  return id
}

describe('the Tasks session feed', () => {
  it('tasksForRef names the open todos sent to a run of that provider and session', () => {
    const sent = auto('Sent and open')
    const done = auto('Sent and done')
    const other = auto('Sent elsewhere')
    const unsent = auto('Never sent')
    const r = run('claude', 'ref-a')
    recordSend(db, sent.id, 'sent', r, null)
    recordSend(db, done.id, 'sent', r, null)
    closeTodo(db, done.id, 'chad', 'closed')
    recordSend(db, other.id, 'sent', run('claude', 'ref-b'), null)
    recordSend(db, unsent.id, 'held', null, null)
    expect(tasksForRef(db, 'claude', 'ref-a')).toEqual([sent.id])
    expect(tasksForRef(db, 'claude', 'ref-b')).toEqual([other.id])
    // The same native ref under another provider is another session.
    expect(tasksForRef(db, 'codex', 'ref-a')).toEqual([])
    expect(tasksForRef(db, 'claude', 'ref-none')).toEqual([])
  })

  it('recentScreenedOut lists the latest screens not judged ready, newest first, with the text they judged', () => {
    const t0 = Date.now()
    const ready = at(t0, () => auto('Ready one'))
    const vague = at(t0, () => auto('Look into it'))
    const human = at(t0, () => auto('Call the vendor'))
    const fixed = at(t0, () => auto('Retry the upload'))
    const rewritten = at(t0, () => auto('Fix the thing'))
    at(t0 + 1, () => screen(ready.id, 'ready'))
    at(t0 + 2, () => screen(vague.id, 'needs_detail'))
    at(t0 + 3, () => screen(human.id, 'human_only'))
    // Screened out once, then ready: its latest verdict stands, so it is left out.
    at(t0 + 4, () => screen(fixed.id, 'needs_detail'))
    at(t0 + 5, () => screen(fixed.id, 'ready'))
    // Screened out, then its text changed: the verdict judged other words, so it is left out.
    at(t0 + 6, () => screen(rewritten.id, 'needs_detail', 'Fix the retry in scripts/release.mjs'))
    at(t0 + 7, () => updateTodo(db, rewritten.id, { text: 'Fix the retry in scripts/release.mjs' }, 'chad'))
    // A closed task's verdict still teaches.
    at(t0 + 8, () => closeTodo(db, human.id, 'chad', 'dismissed'))

    expect(recentScreenedOut(db, t0 + 9)).toEqual([
      { text: 'Call the vendor', verdict: 'human_only', reason: 'Judged human_only' },
      { text: 'Look into it', verdict: 'needs_detail', reason: 'Judged needs_detail' },
    ])
    expect(recentScreenedOut(db, t0 + 9, 1)).toEqual([{ text: 'Call the vendor', verdict: 'human_only', reason: 'Judged human_only' }])
  })

  it('recentScreenedOut reads only the last 30 days of screens', () => {
    const t0 = Date.now()
    const old = at(t0, () => auto('Old and vague'))
    const recent = at(t0, () => auto('Recent and vague'))
    at(t0, () => screen(old.id, 'needs_detail'))
    at(t0 + 10 * DAY, () => screen(recent.id, 'not_needed'))
    expect(recentScreenedOut(db, t0 + 30 * DAY).map((s) => s.text)).toEqual(['Recent and vague', 'Old and vague'])
    expect(recentScreenedOut(db, t0 + 30 * DAY + 1).map((s) => s.text)).toEqual(['Recent and vague'])
    expect(recentScreenedOut(db, t0 + 41 * DAY)).toEqual([])
  })

  it('recentScreenedOut keeps at most 10 by default', () => {
    const t0 = Date.now()
    for (let i = 0; i < 12; i++) {
      const t = at(t0, () => auto(`Vague ${i}`))
      at(t0 + 1 + i, () => screen(t.id, 'not_needed'))
    }
    const out = recentScreenedOut(db, t0 + 20)
    expect(out).toHaveLength(10)
    expect(out[0]!.text).toBe('Vague 11')
    expect(out[9]!.text).toBe('Vague 2')
  })

  it('undoing a dissolve leaves out of the group a task whose kind changed since, whichever member it is', () => {
    for (const moved of [0, 1]) {
      const g = createTaskGroup(db, { name: `Agent work ${moved}`, by: 'chad' })
      const members = ['Fix A', 'Fix B'].map((text) => createTodo(db, { text: `${text} ${moved}`, by: 'chad', origin: 'manual', kind: 'agent' }).id)
      for (const id of members) moveTodo(db, id, g.id, 'chad')
      const batch = dissolveTaskGroup(db, g.id, 'chad')
      // Move to Yours on one member.
      expect(updateTodo(db, members[moved]!, { kind: 'yours' }, 'chad')).toBe(true)

      expect(undoBatch(db, batch)).toBe(true)
      const stayed = members[1 - moved]!
      expect(todo(members[moved]!)).toMatchObject({ kind: 'yours', groupId: null })
      expect(todo(stayed)).toMatchObject({ kind: 'agent', groupId: g.id })
    }
  })

  it('moveTodo refuses a group whose open members are of another kind', () => {
    const group = createTaskGroup(db, { name: 'Agent work', by: 'chad' })
    const agent = createTodo(db, { text: 'Fix it', by: 'chad', origin: 'manual', kind: 'agent' })
    const mine = createTodo(db, { text: 'Call Dana', by: 'chad', origin: 'manual' })
    moveTodo(db, agent.id, group.id, 'chad')
    expect(() => moveTodo(db, mine.id, group.id, 'chad')).toThrow('A task can only join a group of its own kind')
    expect(todo(mine.id)!.groupId).toBeNull()
    const another = createTodo(db, { text: 'Fix that too', by: 'chad', origin: 'manual', kind: 'agent' })
    expect(moveTodo(db, another.id, group.id, 'chad')).toBe(true)
    // Every write that puts a task in a group keeps the rule: a new task starting there, and a new group of mixed kinds.
    expect(() => createTodo(db, { text: 'Call Lee', by: 'chad', origin: 'manual', groupId: group.id })).toThrow('A task can only join a group of its own kind')
    expect(() => createTaskGroup(db, { name: 'Mixed', by: 'chad', todoIds: [mine.id, createTodo(db, { text: 'Fix more', by: 'chad', origin: 'manual', kind: 'agent' }).id] })).toThrow(
      'A task can only join a group of its own kind',
    )
    expect(listTaskGroups(db).map((g) => g.name)).toEqual(['Agent work'])
  })
})

describe('task group extra folders', () => {
  it('reads the Tasks defaults for a group made without any, stores a list of its own, and keeps an emptied one empty', () => {
    const g = createTaskGroup(db, { name: 'Work', by: 'chad' })
    expect(g.extraFolders).toEqual([])
    setSetting(db, TASKS_EXTRA_FOLDERS_KEY, JSON.stringify(['/defaults']))
    expect(getTaskGroup(db, g.id).extraFolders).toEqual(['/defaults'])
    expect(listTaskGroups(db)[0]!.extraFolders).toEqual(['/defaults'])
    setTaskGroupExtraFolders(db, g.id, ['/a', '/b'])
    expect(getTaskGroup(db, g.id).extraFolders).toEqual(['/a', '/b'])
    expect(listTaskGroups(db)[0]!.extraFolders).toEqual(['/a', '/b'])
    setTaskGroupExtraFolders(db, g.id, [])
    // Emptied is a decision, not "never saved": stored as [], it does not fall back to the defaults.
    expect(getTaskGroup(db, g.id).extraFolders).toEqual([])
    expect((db.prepare('SELECT extra_folders FROM task_groups WHERE id = ?').get(g.id) as { extra_folders: string | null }).extra_folders).toBe('[]')
  })

  it('names a failed read of the Tasks defaults on a group without a list of its own, never reading it as none', () => {
    const g = createTaskGroup(db, { name: 'Work', by: 'chad' })
    const own = createTaskGroup(db, { name: 'Own', by: 'chad' })
    setTaskGroupExtraFolders(db, own.id, ['/a'])
    setSetting(db, TASKS_EXTRA_FOLDERS_KEY, '{oops')
    expect(getTaskGroup(db, g.id)).toMatchObject({ extraFolders: [], extraFoldersError: 'Could not read the default extra folders: The saved Tasks extra folders could not be read' })
    expect(getTaskGroup(db, own.id).extraFolders).toEqual(['/a'])
    expect(getTaskGroup(db, own.id)).not.toHaveProperty('extraFoldersError')
  })

  it('refuses an unknown group', () => {
    expect(() => setTaskGroupExtraFolders(db, 'nope', ['/a'])).toThrow('Unknown task group nope')
  })

  it('a damaged column reads as an error on the group, never as no folders, and a new list repairs it', () => {
    const g = createTaskGroup(db, { name: 'Work', by: 'chad' })
    setSetting(db, TASKS_EXTRA_FOLDERS_KEY, JSON.stringify(['/defaults']))
    db.prepare('UPDATE task_groups SET extra_folders = ? WHERE id = ?').run('[1]', g.id)
    // Not the defaults either: the group had a list of its own.
    expect(getTaskGroup(db, g.id)).toMatchObject({ extraFolders: [], extraFoldersError: GROUP_FOLDERS_DAMAGED })
    expect(listTaskGroups(db).map((x) => x.id)).toEqual([g.id])
    setTaskGroupExtraFolders(db, g.id, ['/a'])
    expect(getTaskGroup(db, g.id).extraFolders).toEqual(['/a'])
    expect(getTaskGroup(db, g.id)).not.toHaveProperty('extraFoldersError')
  })
})
