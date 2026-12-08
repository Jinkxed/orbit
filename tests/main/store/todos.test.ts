// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { REAL_SOURCES } from '../outside/fakeSources'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { setAppStates, upsertExternalSession } from '../../../src/main/store/external'
import { createGoal } from '../../../src/main/store/goals'
import {
  closeTodo,
  createTodo,
  deleteTodo,
  listTodos,
  mergeTodos,
  reopenTodo,
  undoEvent,
  updateTodo,
} from '../../../src/main/store/todos'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-todos-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const DAY = 24 * 60 * 60 * 1000
const sources = Object.values(REAL_SOURCES)
const manual = (text: string, extra: Partial<Parameters<typeof createTodo>[1]> = {}) =>
  createTodo(db, { text, by: 'chad', origin: 'manual', ...extra })
const eventCount = () => (db.prepare('SELECT count(*) AS n FROM todo_events').get() as { n: number }).n
const events = (todoId: string) =>
  db.prepare('SELECT kind, "by" AS by FROM todo_events WHERE todo_id = ? ORDER BY rowid').all(todoId) as { kind: string; by: string }[]

describe('todos store', () => {
  it('create, close, reopen round trip with one event each', () => {
    const t = manual('Follow up with Elvex', { dueOn: '2026-12-04' })
    expect(t).toMatchObject({ text: 'Follow up with Elvex', dueOn: '2026-12-04', origin: 'manual', state: 'open', createdBy: 'chad', source: null })
    expect(events(t.id)).toEqual([{ kind: 'added', by: 'chad' }])

    closeTodo(db, t.id, 'chad', 'closed')
    const closed = listTodos(db, Date.now(), []).todos.find((x) => x.id === t.id)!
    expect(closed).toMatchObject({ state: 'done', closedBy: 'chad', lastEvent: { by: 'chad', kind: 'closed' } })
    expect(closed.closedAt).not.toBeNull()
    expect(events(t.id)).toHaveLength(2)

    reopenTodo(db, t.id, 'chad')
    const reopened = listTodos(db, Date.now(), []).todos.find((x) => x.id === t.id)!
    expect(reopened).toMatchObject({ state: 'open', closedAt: null, closedBy: null, lastEvent: { kind: 'reopened' } })
    expect(events(t.id).map((e) => e.kind)).toEqual(['added', 'closed', 'reopened'])
  })

  it('each change says whether it changed anything, and a new todo carries the event it wrote', () => {
    const t = manual('Return values')
    const [added] = db.prepare('SELECT id, "by" AS by, kind FROM todo_events WHERE todo_id = ?').all(t.id) as { id: string; by: string; kind: string }[]
    expect(t.lastEvent).toEqual(added)
    expect(updateTodo(db, t.id, { text: 'Return values' }, 'chad')).toBe(false)
    expect(updateTodo(db, t.id, { text: 'Return values v2' }, 'chad')).toBe(true)
    expect(reopenTodo(db, t.id, 'chad')).toBe(false)
    expect(closeTodo(db, t.id, 'chad', 'closed')).toBe(true)
    expect(closeTodo(db, t.id, 'chad', 'closed')).toBe(false)
    // Closing a done todo as dismissed is a change.
    expect(closeTodo(db, t.id, 'chad', 'dismissed')).toBe(true)
    expect(reopenTodo(db, t.id, 'chad')).toBe(true)
    expect(events(t.id).map((e) => e.kind)).toEqual(['added', 'edited', 'closed', 'dismissed', 'reopened'])
    // The list carries each todo's newest event, not another todo's.
    const other = manual('Other')
    const listed = listTodos(db, Date.now(), []).todos
    expect(listed.find((x) => x.id === t.id)!.lastEvent).toMatchObject({ kind: 'reopened', by: 'chad' })
    expect(listed.find((x) => x.id === other.id)!.lastEvent).toEqual(other.lastEvent)
  })

  it('dismissing closes with the dismissed state and event kind', () => {
    const t = manual('Skip this')
    closeTodo(db, t.id, 'for_you', 'dismissed')
    expect(listTodos(db, Date.now(), []).todos[0]).toMatchObject({ state: 'dismissed', closedBy: 'for_you', lastEvent: { by: 'for_you', kind: 'dismissed' } })
  })

  it('closing or reopening a todo already in that state changes nothing and logs nothing', () => {
    const t = manual('Once')
    reopenTodo(db, t.id, 'chad')
    expect(events(t.id)).toHaveLength(1)
    closeTodo(db, t.id, 'chad', 'closed')
    closeTodo(db, t.id, 'chad', 'closed')
    expect(events(t.id)).toHaveLength(2)
  })

  it('undo restores the previous text and appends an event', () => {
    const t = manual('Separate PR for retries')
    updateTodo(db, t.id, { text: 'Separate PR for the retry logic', dueOn: '2026-12-01' }, 'for_you')
    const [edit] = db.prepare("SELECT id FROM todo_events WHERE todo_id = ? AND kind = 'edited'").all(t.id) as { id: string }[]

    const before = eventCount()
    undoEvent(db, edit!.id)
    expect(listTodos(db, Date.now(), []).todos[0]).toMatchObject({ text: 'Separate PR for retries', dueOn: null, lastEvent: { by: 'chad', kind: 'edited' } })
    expect(eventCount()).toBe(before + 1)
  })

  it('undoing an older edit leaves later changes to other fields alone', () => {
    const t = manual('Draft', { dueOn: '2026-12-01' })
    updateTodo(db, t.id, { text: 'Draft v2' }, 'for_you')
    updateTodo(db, t.id, { dueOn: '2026-12-09' }, 'chad')
    const [textEdit] = db.prepare("SELECT id FROM todo_events WHERE kind = 'edited' ORDER BY rowid").all() as { id: string }[]
    undoEvent(db, textEdit!.id)
    expect(listTodos(db, Date.now(), []).todos[0]).toMatchObject({ text: 'Draft', dueOn: '2026-12-09' })
  })

  it('undoing a close reopens it, and undoing an add removes it from the list', () => {
    const t = manual('Check the dashboard')
    closeTodo(db, t.id, 'for_you', 'closed')
    const [close] = db.prepare("SELECT id FROM todo_events WHERE kind = 'closed'").all() as { id: string }[]
    undoEvent(db, close!.id)
    expect(listTodos(db, Date.now(), []).todos[0]).toMatchObject({ state: 'open', closedAt: null, closedBy: null, lastEvent: { kind: 'reopened' } })

    const [added] = db.prepare("SELECT id FROM todo_events WHERE kind = 'added'").all() as { id: string }[]
    undoEvent(db, added!.id)
    expect(listTodos(db, Date.now(), []).todos).toEqual([])
    expect(() => undoEvent(db, 'no-such-event')).toThrow(/Unknown todo event/)
  })

  it('undoing an event that is already reverted writes nothing and says so', () => {
    const t = manual('Twice')
    updateTodo(db, t.id, { text: 'Twice v2' }, 'for_you')
    const [edit] = db.prepare("SELECT id FROM todo_events WHERE kind = 'edited'").all() as { id: string }[]
    expect(undoEvent(db, edit!.id)).toBe(true)
    const after = eventCount()
    expect(undoEvent(db, edit!.id)).toBe(false)
    expect(eventCount()).toBe(after)
    // An add undone twice: removed once, then nothing more.
    expect(undoEvent(db, t.lastEvent!.id)).toBe(true)
    expect(undoEvent(db, t.lastEvent!.id)).toBe(false)
    expect(events(t.id).map((e) => e.kind)).toEqual(['added', 'edited', 'edited', 'dismissed'])
  })

  it('a new todo is in no group, never sent and not screened', () => {
    const t = manual('Fresh')
    expect(t).toMatchObject({ groupId: null, sent: null, screen: null })
    expect(listTodos(db, Date.now(), []).todos.find((x) => x.id === t.id)).toMatchObject({ groupId: null, sent: null, screen: null })
  })

  it('undoing an event written before snapshots carried groupId restores its fields and leaves the group alone', () => {
    const t = manual('Old wording')
    db.prepare("INSERT INTO task_groups (id, name, created_by, created_at) VALUES ('g1', 'Group', 'chad', 1)").run()
    db.prepare("UPDATE todos SET text = 'New wording', group_id = 'g1' WHERE id = ?").run(t.id)
    const snap = (text: string) => JSON.stringify({ text, dueOn: null, goalId: null, state: 'open', closedAt: null, closedBy: null, deletedAt: null })
    db.prepare(`INSERT INTO todo_events (id, todo_id, kind, "by", before, after, at) VALUES ('old-edit', ?, 'edited', 'chad', ?, ?, ?)`).run(
      t.id,
      snap('Old wording'),
      snap('New wording'),
      Date.now(),
    )
    expect(undoEvent(db, 'old-edit')).toBe(true)
    expect(listTodos(db, Date.now(), []).todos.find((x) => x.id === t.id)).toMatchObject({ text: 'Old wording', groupId: 'g1' })
  })

  it('a goal that does not exist is refused by name on create and update', () => {
    expect(() => manual('Orphan', { goalId: 'no-such-goal' })).toThrow('Unknown goal no-such-goal')
    const t = manual('Unlinked')
    expect(() => updateTodo(db, t.id, { goalId: 'no-such-goal' }, 'chad')).toThrow('Unknown goal no-such-goal')
    expect(events(t.id)).toHaveLength(1)
  })

  it('merge dismisses the dropped rows', () => {
    const keep = manual('Follow up with Elvex')
    const a = manual('Ping Elvex')
    const b = manual('Email Elvex')
    mergeTodos(db, keep.id, [a.id, b.id], 'for_you', 'batch-1')
    const todos = listTodos(db, Date.now(), []).todos
    expect(todos.find((t) => t.id === keep.id)).toMatchObject({ state: 'open' })
    for (const id of [a.id, b.id]) {
      expect(todos.find((t) => t.id === id)).toMatchObject({ state: 'dismissed', closedBy: 'for_you', lastEvent: { by: 'for_you', kind: 'merged' } })
    }
    expect(db.prepare("SELECT count(*) AS n FROM todo_events WHERE batch_id = 'batch-1'").get()).toEqual({ n: 2 })
    expect(() => mergeTodos(db, keep.id, [keep.id], 'for_you')).toThrow()
    expect(() => mergeTodos(db, keep.id, [a.id], 'for_you')).toThrow(/not open/)
  })

  it('list hides deleted rows and closed rows older than its window, one day wider than Done this week', () => {
    const now = 1_800_000_000_000
    const open = manual('Open one')
    const fresh = manual('Done recently')
    const edge = manual('Done 7.5 days ago')
    const old = manual('Done long ago')
    const gone = manual('Deleted')
    closeTodo(db, fresh.id, 'chad', 'closed')
    closeTodo(db, edge.id, 'chad', 'closed')
    closeTodo(db, old.id, 'chad', 'closed')
    db.prepare('UPDATE todos SET closed_at = ? WHERE id = ?').run(now - 2 * DAY, fresh.id)
    // Main sends a superset (CLOSED_VISIBLE_DAYS + 1 days) so the renderer's local-day rule decides; past that, nothing.
    db.prepare('UPDATE todos SET closed_at = ? WHERE id = ?').run(now - 7.5 * DAY, edge.id)
    db.prepare('UPDATE todos SET closed_at = ? WHERE id = ?').run(now - 9 * DAY, old.id)
    deleteTodo(db, gone.id)

    expect(
      listTodos(db, now, [])
        .todos.map((t) => t.text)
        .sort(),
    ).toEqual(['Done 7.5 days ago', 'Done recently', 'Open one'])
    expect(open.id).toBeTruthy()
    expect(() => updateTodo(db, gone.id, { text: 'x' }, 'chad')).toThrow(/Unknown todo/)
  })

  it('deleting returns its event id, and undo with that id puts the todo back on the list', () => {
    const t = manual('Delete me')
    const eventId = deleteTodo(db, t.id)
    expect(eventId).toEqual(expect.any(String))
    expect(db.prepare('SELECT kind FROM todo_events WHERE id = ?').get(eventId)).toMatchObject({ kind: 'dismissed' })
    expect(listTodos(db, Date.now(), []).todos.map((x) => x.id)).not.toContain(t.id)
    expect(undoEvent(db, eventId)).toBe(true)
    expect(listTodos(db, Date.now(), []).todos.find((x) => x.id === t.id)).toMatchObject({ text: 'Delete me', state: 'open' })
  })

  it('deleting is a soft delete that undo brings back', () => {
    const t = manual('Oops')
    deleteTodo(db, t.id)
    expect(db.prepare('SELECT deleted_at FROM todos WHERE id = ?').get(t.id)).toMatchObject({ deleted_at: expect.any(Number) })
    const [del] = db.prepare("SELECT id FROM todo_events WHERE todo_id = ? ORDER BY rowid DESC LIMIT 1").all(t.id) as { id: string }[]
    undoEvent(db, del!.id)
    expect(listTodos(db, Date.now(), []).todos.map((x) => x.id)).toEqual([t.id])
  })

  it('events are append-only: the row count only grows across every operation', () => {
    const counts: number[] = [eventCount()]
    const step = (fn: () => void) => {
      fn()
      counts.push(eventCount())
    }
    let a!: ReturnType<typeof manual>
    let b!: ReturnType<typeof manual>
    step(() => (a = manual('A')))
    step(() => (b = manual('B')))
    step(() => updateTodo(db, a.id, { text: 'A2' }, 'chad'))
    step(() => closeTodo(db, a.id, 'chad', 'closed'))
    step(() => reopenTodo(db, a.id, 'chad'))
    step(() => mergeTodos(db, a.id, [b.id], 'for_you'))
    step(() => {
      const [e] = db.prepare('SELECT id FROM todo_events ORDER BY rowid DESC LIMIT 1').all() as { id: string }[]
      undoEvent(db, e!.id)
    })
    step(() => deleteTodo(db, a.id))
    for (let i = 1; i < counts.length; i++) expect(counts[i]!).toBeGreaterThan(counts[i - 1]!)
    // No statement in the store updates or deletes an event row.
    const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'todo_events'").all()
    expect(triggers.length).toBeGreaterThan(0)
    expect(() => db.prepare("UPDATE todo_events SET kind = 'added'").run()).toThrow(/append-only/)
    expect(() => db.prepare('DELETE FROM todo_events').run()).toThrow(/append-only/)
  })

  it('a todo from a session carries its source with the session title and whether it opens', () => {
    const ref = '00000000-0000-4000-8000-00000000cd01'
    upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder: null, title: 'Vale dashboard', firstMessage: 'Placeholder', lastActivityAt: 1 })
    setAppStates(db, 'claude', new Map([[ref, { desktopSessionId: 'local_placeholder-desktop', lastFocusedAt: null, awaitingPerson: false, parentRef: null }]]))
    const terminalRef = '00000000-0000-4000-8000-00000000cd02'
    upsertExternalSession(db, { provider: 'claude', nativeRef: terminalRef, folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 })

    const t = createTodo(db, {
      text: 'Check the Vale dashboard on iOS', by: 'for_you', origin: 'session', source: { provider: 'claude', nativeRef: ref }, sourceTurn: 'abcd1234abcd1234', batchId: 'b1',
    })
    createTodo(db, { text: 'From a terminal', by: 'for_you', origin: 'session', source: { provider: 'claude', nativeRef: terminalRef } })
    createTodo(db, { text: 'From an unlisted thread', by: 'for_you', origin: 'session', source: { provider: 'codex', nativeRef: 'unlisted' } })

    const byText = (s: typeof sources) => Object.fromEntries(listTodos(db, Date.now(), s).todos.map((x) => [x.text, x]))
    const todos = byText(sources)
    expect(todos['Check the Vale dashboard on iOS']).toMatchObject({
      id: t.id, origin: 'session', createdBy: 'for_you', source: { provider: 'claude', nativeRef: ref, title: 'Vale dashboard', runId: null, opens: true },
    })
    expect(todos['From a terminal']!.source).toEqual({ provider: 'claude', nativeRef: terminalRef, title: null, runId: null, opens: false })
    expect(todos['From an unlisted thread']!.source).toEqual({ provider: 'codex', nativeRef: 'unlisted', title: null, runId: null, opens: true })
    // With no sources registered nothing opens.
    expect(byText([])['Check the Vale dashboard on iOS']!.source!.opens).toBe(false)
  })

  it('falls back to the filed run title when the session has none', () => {
    const goal = createGoal(db, { title: 'G', icon: 'rocket', color: 'blue' })
    const ref = '00000000-0000-4000-8000-00000000cd09'
    const { id } = upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 })
    db.prepare("INSERT INTO steps (id, goal_id, instruction, created_at) VALUES ('st', ?, 'x', 1)").run(goal.id)
    db.prepare("INSERT INTO runs (id, step_id, goal_id, provider, title, status, started_at) VALUES ('rn', 'st', ?, 'claude', 'Filed run title', 'idle', 1)").run(goal.id)
    db.prepare('UPDATE external_sessions SET run_id = ? WHERE id = ?').run('rn', id)
    createTodo(db, { text: 'T', by: 'for_you', origin: 'session', source: { provider: 'claude', nativeRef: ref } })
    expect(listTodos(db, Date.now(), []).todos[0]!.source!.title).toBe('Filed run title')
    // Filed into a goal's run, it is no session of Orbit's own: nothing to open in Orbit.
    expect(listTodos(db, Date.now(), []).todos[0]!.source!.runId).toBeNull()
  })

  it('a todo from a session Orbit ran carries the newest goal-less run on that session, on that provider only', () => {
    const goal = createGoal(db, { title: 'G', icon: 'rocket', color: 'blue' })
    db.prepare("INSERT INTO steps (id, goal_id, instruction, created_at) VALUES ('st', ?, 'x', 1)").run(goal.id)
    const run = db.prepare("INSERT INTO runs (id, step_id, goal_id, provider, native_ref, status, started_at) VALUES (?, 'st', ?, ?, ?, 'idle', 1)")
    run.run('older', null, 'codex', 'thread-1')
    run.run('newer', null, 'codex', 'thread-1')
    // A goal's run on the same session, newer still, and a goal-less run on another provider's thread of that id.
    run.run('goal-step', goal.id, 'codex', 'thread-1')
    run.run('elsewhere', null, 'claude', 'thread-1')
    createTodo(db, { text: 'From Orbit', by: 'for_you', origin: 'session', source: { provider: 'codex', nativeRef: 'thread-1' } })
    createTodo(db, { text: 'From nowhere Orbit ran', by: 'for_you', origin: 'session', source: { provider: 'codex', nativeRef: 'thread-2' } })
    const byText = Object.fromEntries(listTodos(db, Date.now(), sources).todos.map((x) => [x.text, x]))
    expect(byText['From Orbit']!.source).toMatchObject({ provider: 'codex', nativeRef: 'thread-1', runId: 'newer' })
    expect(byText['From nowhere Orbit ran']!.source!.runId).toBeNull()
  })

  it('lists pending suggestions only', () => {
    const t = manual('Draft RFP')
    const add = db.prepare('INSERT INTO todo_suggestions (id, op, target_id, batch_id, state, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    add.run('s1', JSON.stringify({ op: 'close', id: t.id, why: 'done in Codex' }), t.id, 'b1', 'pending', 1_000)
    add.run('s2', JSON.stringify({ op: 'add', text: 'x', due: null, from: null, goal: null }), null, 'b1', 'dismissed', 2_000)
    expect(listTodos(db, Date.now(), []).suggestions).toEqual([
      { id: 's1', op: { op: 'close', id: t.id, why: 'done in Codex' }, targetId: t.id, state: 'pending', createdAt: new Date(1_000).toISOString() },
    ])
  })

  it('links a goal, and refuses empty text or a malformed date', () => {
    const goal = createGoal(db, { title: 'Vale development', icon: 'rocket', color: 'blue' })
    const t = manual('Linked', { goalId: goal.id })
    expect(listTodos(db, Date.now(), []).todos[0]).toMatchObject({ id: t.id, goalId: goal.id })
    updateTodo(db, t.id, { goalId: null }, 'chad')
    expect(listTodos(db, Date.now(), []).todos[0]!.goalId).toBeNull()
    expect(() => manual('   ')).toThrow(/text/)
    expect(() => manual('Bad date', { dueOn: 'tomorrow' })).toThrow(/date/)
    expect(() => updateTodo(db, t.id, { dueOn: '2026-13-45x' }, 'chad')).toThrow(/date/)
    expect(eventCount()).toBe(2)
  })
})
