// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REAL_SOURCES } from '../outside/fakeSources'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { openWays } from '../../../src/main/outside/file'
import { setAppStates, upsertExternalSession } from '../../../src/main/store/external'
import { createRun } from '../../../src/main/store/runs'
import { CHECK_STALE_MS } from '../../../src/shared/todos'
import {
  closeChecksOfDoneSessions,
  closeStaleChecks,
  closeTodo,
  createTodo,
  deleteTodo,
  listTodos,
  mergeTodos,
  openChecks,
  reopenTodo,
  setSessionDone,
  todoSource,
  undoEvent,
  unlabeledTodoIds,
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
  vi.useRealTimers()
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
    const snap = (text: string) => JSON.stringify({ text, dueOn: null, state: 'open', closedAt: null, closedBy: null, deletedAt: null })
    db.prepare(`INSERT INTO todo_events (id, todo_id, kind, "by", before, after, at) VALUES ('old-edit', ?, 'edited', 'chad', ?, ?, ?)`).run(
      t.id,
      snap('Old wording'),
      snap('New wording'),
      Date.now(),
    )
    expect(undoEvent(db, 'old-edit')).toBe(true)
    expect(listTodos(db, Date.now(), []).todos.find((x) => x.id === t.id)).toMatchObject({ text: 'Old wording', groupId: 'g1' })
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

  it('a todo from a Cowork session opens it in Cowork, not as a Claude Code desktop session', () => {
    const ref = '00000000-0000-4000-8000-00000000cd03'
    upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder: null, title: 'Board notes', firstMessage: 'Placeholder', lastActivityAt: 1, startedIn: 'cowork' })
    setAppStates(db, 'claude', new Map([[ref, { desktopSessionId: 'local_placeholder-cowork', lastFocusedAt: null, awaitingPerson: false, parentRef: null }]]))
    const t = createTodo(db, { text: 'From Cowork', by: 'for_you', origin: 'session', source: { provider: 'claude', nativeRef: ref } })

    const source = todoSource(db, t.id)!
    expect(source).toEqual({ provider: 'claude', nativeRef: ref, desktopSessionId: 'local_placeholder-cowork', startedIn: 'cowork' })
    expect(openWays(sources, source).url).toBe('claude://cowork/local_placeholder-cowork')
  })

  it('falls back to the filed run title when the session has none', () => {
    const ref = '00000000-0000-4000-8000-00000000cd09'
    const { id } = upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 })
    db.prepare("INSERT INTO runs (id, instruction, provider, title, status, started_at) VALUES ('rn', 'x', 'claude', 'Filed run title', 'idle', 1)").run()
    db.prepare('UPDATE external_sessions SET run_id = ? WHERE id = ?').run('rn', id)
    createTodo(db, { text: 'T', by: 'for_you', origin: 'session', source: { provider: 'claude', nativeRef: ref } })
    expect(listTodos(db, Date.now(), []).todos[0]!.source!.title).toBe('Filed run title')
  })

  it('a todo from a session Orbit ran carries the newest run Orbit lists on that session, on that provider only', () => {
    const run = db.prepare("INSERT INTO runs (id, instruction, provider, native_ref, status, started_at) VALUES (?, 'x', ?, ?, 'idle', 1)")
    run.run('older', 'codex', 'thread-1')
    run.run('newer', 'codex', 'thread-1')
    // A run on another provider's thread of that id, newer still.
    run.run('elsewhere', 'claude', 'thread-1')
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
    add.run('s2', JSON.stringify({ op: 'add', text: 'x', due: null, from: null }), null, 'b1', 'dismissed', 2_000)
    expect(listTodos(db, Date.now(), []).suggestions).toEqual([
      { id: 's1', op: { op: 'close', id: t.id, why: 'done in Codex' }, targetId: t.id, state: 'pending', createdAt: new Date(1_000).toISOString() },
    ])
  })

  it('refuses empty text or a malformed date', () => {
    const t = manual('Placeholder task')
    expect(() => manual('   ')).toThrow(/text/)
    expect(() => manual('Bad date', { dueOn: 'tomorrow' })).toThrow(/date/)
    expect(() => updateTodo(db, t.id, { dueOn: '2026-13-45x' }, 'chad')).toThrow(/date/)
    expect(eventCount()).toBe(1)
  })

  describe('kinds', () => {
    const kindAt = (id: string) => (db.prepare('SELECT kind_at FROM todos WHERE id = ?').get(id) as { kind_at: number | null }).kind_at

    it('createTodo defaults the kind to yours and stores check when given, with kind_at set', () => {
      const before = Date.now()
      const a = manual('Call Dana')
      const b = manual('Try the new build', { kind: 'check' })
      expect(a.kind).toBe('yours')
      expect(b.kind).toBe('check')
      expect(a.closeWhy).toBeNull()
      expect(kindAt(a.id)).toBeGreaterThanOrEqual(before)
      expect(kindAt(b.id)).toBeGreaterThanOrEqual(before)
    })

    it('a kind change sets kind and kind_at, clears the group, records edited, and undo restores both kind and group', () => {
      const group = 'g1'
      db.prepare(`INSERT INTO task_groups (id, name, created_by, created_at) VALUES (?, 'G', 'chad', 1)`).run(group)
      const t = manual('Fix the flaky test', { groupId: group })
      db.prepare('UPDATE todos SET kind_at = 1 WHERE id = ?').run(t.id)
      expect(updateTodo(db, t.id, { kind: 'agent' }, 'chad')).toBe(true)
      const changed = listTodos(db, Date.now(), []).todos.find((x) => x.id === t.id)!
      expect(changed).toMatchObject({ kind: 'agent', groupId: null, lastEvent: { kind: 'edited' } })
      expect(kindAt(t.id)).toBeGreaterThan(1)
      expect(updateTodo(db, t.id, { kind: 'agent' }, 'chad')).toBe(false)

      expect(undoEvent(db, changed.lastEvent!.id)).toBe(true)
      const restored = listTodos(db, Date.now(), []).todos.find((x) => x.id === t.id)!
      expect(restored).toMatchObject({ kind: 'yours', groupId: group })
    })

    it('closeTodo stores why, read back as closeWhy of the latest close; open and reopened read null', () => {
      const t = manual('Look at the release', { kind: 'check' })
      closeTodo(db, t.id, 'for_you', 'closed', null, 'stale')
      expect(listTodos(db, Date.now(), []).todos.find((x) => x.id === t.id)!.closeWhy).toBe('stale')
      reopenTodo(db, t.id, 'chad')
      expect(listTodos(db, Date.now(), []).todos.find((x) => x.id === t.id)!.closeWhy).toBeNull()
      closeTodo(db, t.id, 'chad', 'dismissed')
      expect(listTodos(db, Date.now(), []).todos.find((x) => x.id === t.id)!.closeWhy).toBeNull()
    })

    it('closeStaleChecks closes a check 8 days old, leaves one at 6 days and every yours task', () => {
      const now = Date.now()
      const old = manual('Old check', { kind: 'check' })
      const fresh = manual('Fresh check', { kind: 'check' })
      const mine = manual('Mine')
      db.prepare('UPDATE todos SET kind_at = ? WHERE id = ?').run(now - 8 * DAY, old.id)
      db.prepare('UPDATE todos SET kind_at = ? WHERE id = ?').run(now - 6 * DAY, fresh.id)
      db.prepare('UPDATE todos SET kind_at = ? WHERE id = ?').run(now - 30 * DAY, mine.id)
      expect(CHECK_STALE_MS).toBe(7 * DAY)
      expect(closeStaleChecks(db, now)).toBe(1)
      const byId = new Map(listTodos(db, now, []).todos.map((x) => [x.id, x]))
      expect(byId.get(old.id)).toMatchObject({ state: 'done', closeWhy: 'stale', closedBy: 'for_you' })
      expect(byId.get(fresh.id)!.state).toBe('open')
      expect(byId.get(mine.id)!.state).toBe('open')
    })

    it('a stale check undone or reopened restarts its clock, so the next sweep leaves it open; a yours task keeps its kind_at', () => {
      const now = Date.now()
      const undone = manual('Undone check', { kind: 'check' })
      const reopened = manual('Reopened check', { kind: 'check' })
      const mine = manual('Mine')
      for (const t of [undone, reopened, mine]) db.prepare('UPDATE todos SET kind_at = ? WHERE id = ?').run(now - 8 * DAY, t.id)
      expect(closeStaleChecks(db, now)).toBe(2)
      const closeEvent = listTodos(db, now, []).todos.find((x) => x.id === undone.id)!.lastEvent!
      expect(undoEvent(db, closeEvent.id)).toBe(true)
      expect(reopenTodo(db, reopened.id, 'chad')).toBe(true)
      closeTodo(db, mine.id, 'chad', 'closed')
      reopenTodo(db, mine.id, 'chad')

      expect(closeStaleChecks(db, Date.now())).toBe(0)
      const byId = new Map(listTodos(db, Date.now(), []).todos.map((x) => [x.id, x]))
      expect(byId.get(undone.id)!.state).toBe('open')
      expect(byId.get(reopened.id)!.state).toBe('open')
      expect(kindAt(undone.id)).toBeGreaterThanOrEqual(now)
      expect(kindAt(reopened.id)).toBeGreaterThanOrEqual(now)
      expect(kindAt(mine.id)).toBe(now - 8 * DAY)
      // Still stale a week on from the undo.
      expect(closeStaleChecks(db, Date.now() + 8 * DAY)).toBe(2)
    })

    it('unlabeledTodoIds lists only the open session tasks the relabel will label, never a manual one', () => {
      const session = createTodo(db, { text: 'From a session', by: 'for_you', origin: 'session', source: { provider: 'claude', nativeRef: 's1' } })
      const labeled = createTodo(db, { text: 'Labeled', by: 'for_you', origin: 'session', source: { provider: 'claude', nativeRef: 's1' } })
      const typed = manual('Typed before kinds')
      const closed = createTodo(db, { text: 'Closed', by: 'for_you', origin: 'session', source: { provider: 'claude', nativeRef: 's1' } })
      for (const t of [session, typed, closed]) db.prepare('UPDATE todos SET kind_at = NULL WHERE id = ?').run(t.id)
      closeTodo(db, closed.id, 'chad', 'closed')
      expect([...unlabeledTodoIds(db)]).toEqual([session.id])
      expect(kindAt(labeled.id)).not.toBeNull()
    })

    it('undoing a kind change back to check restarts its stale clock', () => {
      const now = Date.now()
      const t = manual('Try the build', { kind: 'check' })
      db.prepare('UPDATE todos SET kind_at = ? WHERE id = ?').run(now - 8 * DAY, t.id)
      expect(updateTodo(db, t.id, { kind: 'yours' }, 'chad')).toBe(true)
      const edited = listTodos(db, now, []).todos.find((x) => x.id === t.id)!.lastEvent!
      expect(undoEvent(db, edited.id)).toBe(true)
      expect(listTodos(db, now, []).todos.find((x) => x.id === t.id)!.kind).toBe('check')
      expect(kindAt(t.id)).toBeGreaterThanOrEqual(now)
      expect(closeStaleChecks(db, Date.now())).toBe(0)
    })

    it('setSessionDone closes only open checks of that provider and ref', () => {
      const session = upsertExternalSession(db, { provider: 'claude', nativeRef: 's1', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
      const src = (nativeRef: string, provider: 'claude' | 'codex' = 'claude') => ({ provider, nativeRef })
      const a = manual('Check A', { kind: 'check', source: src('s1') })
      const b = manual('Check B', { kind: 'check', source: src('s1') })
      const other = manual('Other session', { kind: 'check', source: src('s2') })
      const otherProvider = manual('Other provider', { kind: 'check', source: src('s1', 'codex') })
      const agent = manual('Agent work', { kind: 'agent', source: src('s1') })
      expect(setSessionDone(db, { type: 'outside', id: session }, true)).toBe(2)
      const byId = new Map(listTodos(db, Date.now(), []).todos.map((x) => [x.id, x]))
      for (const t of [a, b]) expect(byId.get(t.id)).toMatchObject({ state: 'done', closeWhy: 'session marked done', closedBy: 'for_you' })
      for (const t of [other, otherProvider, agent]) expect(byId.get(t.id)!.state).toBe('open')
      expect(setSessionDone(db, { type: 'run', id: 'no-such-run' }, true)).toBeNull()
    })

    it('a check merged away after a session-done close and a reopen stays merged when the session is un-marked done', () => {
      const session = upsertExternalSession(db, { provider: 'claude', nativeRef: 's1', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
      const c1 = manual('Check A', { kind: 'check', source: { provider: 'claude', nativeRef: 's1' } })
      const c2 = manual('Check B', { kind: 'check', source: { provider: 'claude', nativeRef: 's2' } })
      expect(setSessionDone(db, { type: 'outside', id: session }, true)).toBe(1)
      expect(reopenTodo(db, c1.id, 'chad')).toBe(true)
      mergeTodos(db, c2.id, [c1.id], 'for_you')

      expect(setSessionDone(db, { type: 'outside', id: session }, false)).toBe(0)
      const merged = listTodos(db, Date.now(), []).todos.find((x) => x.id === c1.id)!
      expect(merged).toMatchObject({ state: 'dismissed', lastEvent: { kind: 'merged' } })
      expect(merged.closeWhy).not.toBe('session marked done')
    })

    const outside = (nativeRef: string, lastActivityAt = 1) =>
      upsertExternalSession(db, { provider: 'claude', nativeRef, folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt }).id
    const row = (id: string) => listTodos(db, Date.now(), []).todos.find((x) => x.id === id)!
    const fromSession = (text: string, kind: 'yours' | 'agent' | 'check', nativeRef = 's1') =>
      createTodo(db, { text, by: 'for_you', origin: 'session', kind, source: { provider: 'claude', nativeRef } })

    it('a check made for a session already marked done stays open in the write; the reconcile after closes it in the mark batch, and un-marking reopens it', () => {
      const session = outside('s1')
      expect(setSessionDone(db, { type: 'outside', id: session }, true)).toBe(0)
      const late = fromSession('Try the late build', 'check')
      // Never closed inside the write that made it.
      expect(late).toMatchObject({ state: 'open', lastEvent: { kind: 'added' } })
      const agent = fromSession('Agent follow-up', 'agent')
      const other = fromSession('Other session check', 'check', 's2')
      expect(closeChecksOfDoneSessions(db)).toBe(1)
      expect(row(late.id)).toMatchObject({ state: 'done', closeWhy: 'session marked done', closedBy: 'for_you', lastEvent: { kind: 'closed' } })
      // Only checks of a session whose mark holds: an agent task and a check of another session stay open.
      expect(row(agent.id).state).toBe('open')
      expect(row(other.id).state).toBe('open')
      // Undoable from Done this week, and a later reconcile leaves the undone one open: Chad reopened it.
      expect(undoEvent(db, row(late.id).lastEvent!.id)).toBe(true)
      expect(closeChecksOfDoneSessions(db)).toBe(0)
      expect(row(late.id).state).toBe('open')
      closeTodo(db, late.id, 'for_you', 'closed', null, 'session marked done')
      const again = fromSession('Try it once more', 'check')
      expect(closeChecksOfDoneSessions(db, [again.id])).toBe(1)
      expect(setSessionDone(db, { type: 'outside', id: session }, false)).toBe(1)
      expect(row(again.id).state).toBe('open')
      // The hand-made close with the same why (not the mark's) stays closed.
      expect(row(late.id).state).toBe('done')
    })

    it('a done mark lapsed by new activity no longer closes a new check', () => {
      const session = outside('s1')
      setSessionDone(db, { type: 'outside', id: session }, true)
      upsertExternalSession(db, { provider: 'claude', nativeRef: 's1', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: Date.now() + 60_000 })
      const t = fromSession('Try the next build', 'check')
      expect(closeChecksOfDoneSessions(db)).toBe(0)
      expect(row(t.id).state).toBe('open')
    })

    it("the reconcile leaves open a check Chad reopened after the mark, whoever closed it before", () => {
      const session = outside('s1')
      const byHand = fromSession('Closed by hand first', 'check')
      closeTodo(db, byHand.id, 'chad', 'closed')
      const t = fromSession('Look at the deploy', 'yours')
      setSessionDone(db, { type: 'outside', id: session }, true)
      expect(updateTodo(db, t.id, { kind: 'check' }, 'for_you')).toBe(true)
      expect(row(t.id)).toMatchObject({ kind: 'check', state: 'open' })
      expect(closeChecksOfDoneSessions(db, [t.id])).toBe(1)
      expect(row(t.id)).toMatchObject({ kind: 'check', state: 'done', closeWhy: 'session marked done' })
      expect(reopenTodo(db, t.id, 'chad')).toBe(true)
      expect(reopenTodo(db, byHand.id, 'chad')).toBe(true)
      expect(closeChecksOfDoneSessions(db)).toBe(0)
      expect([row(t.id).state, row(byHand.id).state]).toEqual(['open', 'open'])
    })

    it('a reopen from before the task became a check does not exempt it: Tasks making it a check after the mark closes it', () => {
      const session = outside('s1')
      const t = fromSession('Look at the deploy', 'yours')
      closeTodo(db, t.id, 'chad', 'closed')
      setSessionDone(db, { type: 'outside', id: session }, true)
      // Chad brings it back as his own task after the mark; only later does Tasks make it a check.
      expect(reopenTodo(db, t.id, 'chad')).toBe(true)
      expect(updateTodo(db, t.id, { kind: 'check' }, 'for_you')).toBe(true)
      expect(closeChecksOfDoneSessions(db)).toBe(1)
      expect(row(t.id)).toMatchObject({ kind: 'check', state: 'done', closeWhy: 'session marked done' })
    })

    it('a check Chad undeletes after the mark stays open', () => {
      const session = outside('s1')
      setSessionDone(db, { type: 'outside', id: session }, true)
      const c = fromSession('Try the build', 'check')
      const del = deleteTodo(db, c.id)
      expect(undoEvent(db, del)).toBe(true)
      expect(row(c.id)).toMatchObject({ kind: 'check', state: 'open' })
      expect(closeChecksOfDoneSessions(db)).toBe(0)
      expect(row(c.id).state).toBe('open')
    })

    it('a check brought back by undoing its kind change after the mark stays open; his own edit to a check does not', () => {
      const session = outside('s1')
      const c = fromSession('Try the build', 'check')
      expect(updateTodo(db, c.id, { kind: 'yours' }, 'chad')).toBe(true)
      const edit = row(c.id).lastEvent!.id
      const mine = fromSession('Look at the logs', 'yours')
      setSessionDone(db, { type: 'outside', id: session }, true)
      expect(undoEvent(db, edit)).toBe(true)
      expect(row(c.id)).toMatchObject({ kind: 'check', state: 'open' })
      expect(updateTodo(db, mine.id, { kind: 'check' }, 'chad')).toBe(true)
      expect(closeChecksOfDoneSessions(db)).toBe(1)
      expect(row(c.id).state).toBe('open')
      expect(row(mine.id)).toMatchObject({ state: 'done', closeWhy: 'session marked done' })
    })

    it('marking done again while the mark holds leaves open a check whose close Chad undid', () => {
      const session = outside('s1')
      const c = fromSession('Try the build', 'check')
      expect(setSessionDone(db, { type: 'outside', id: session }, true)).toBe(1)
      expect(undoEvent(db, row(c.id).lastEvent!.id)).toBe(true)
      expect(setSessionDone(db, { type: 'outside', id: session }, true)).toBe(0)
      expect(row(c.id).state).toBe('open')
      // A check still open from before the mark that no one restored is closed by marking again.
      const late = fromSession('Try it again', 'check')
      expect(setSessionDone(db, { type: 'outside', id: session }, true)).toBe(1)
      expect(row(late.id).state).toBe('done')
    })

    it("a run's done mark closes a check made for its session after it", () => {
      const run = createRun(db, { instruction: 'Hi', provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: '', nativeRef: 'r1' })
      expect(setSessionDone(db, { type: 'run', id: run.id }, true)).toBe(0)
      const t = fromSession('Try the run build', 'check', 'r1')
      expect(closeChecksOfDoneSessions(db)).toBe(1)
      expect(row(t.id)).toMatchObject({ state: 'done', closeWhy: 'session marked done' })
    })

    it('decides by the row the board shows for the card: a run over an outside row, the most recently active run first', () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const t0 = Date.now()
      // An outside row marked done, and runs on the same session the board shows instead, active and not done.
      const session = outside('s1')
      setSessionDone(db, { type: 'outside', id: session }, true)
      vi.setSystemTime(t0 + 1000)
      const first = createRun(db, { instruction: 'Hi', provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: '', nativeRef: 's1' })
      vi.setSystemTime(t0 + 2000)
      const second = createRun(db, { instruction: 'Hi', provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: '', nativeRef: 's1' })
      // Activity order differs from insertion order: the first run made is the one active most recently.
      db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(t0 + 2500, first.id)
      const c = fromSession('Try the build', 'check')
      expect(closeChecksOfDoneSessions(db)).toBe(0)
      expect(row(c.id).state).toBe('open')
      // The run made last, marked done, does not count: the card's row is the run active most recently, not done.
      vi.setSystemTime(t0 + 3000)
      setSessionDone(db, { type: 'run', id: second.id }, true)
      const fresh = fromSession('Try the fresh build', 'check')
      expect(closeChecksOfDoneSessions(db)).toBe(0)
      expect(row(fresh.id).state).toBe('open')
      // The card's run marked done does: a check made after it closes in its batch.
      vi.setSystemTime(t0 + 4000)
      setSessionDone(db, { type: 'run', id: first.id }, true)
      const late = fromSession('Try it again', 'check')
      expect(closeChecksOfDoneSessions(db)).toBe(1)
      expect(row(late.id)).toMatchObject({ state: 'done', closeWhy: 'session marked done' })
      const batch = db.prepare("SELECT batch_id FROM todo_events WHERE todo_id = ? AND kind = 'closed'").get(late.id) as { batch_id: string }
      expect(batch.batch_id).toBe(`session-done:run:${first.id}:${t0 + 4000}`)
    })

    it('marking done again while the mark holds keeps the first mark, so un-marking reopens its closes', () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const t0 = Date.now()
      const session = outside('s1')
      const c = fromSession('Try the build', 'check')
      setSessionDone(db, { type: 'outside', id: session }, true)
      const first = (db.prepare('SELECT marked_done_at AS at FROM external_sessions WHERE id = ?').get(session) as { at: number }).at
      vi.setSystemTime(t0 + 5000)
      setSessionDone(db, { type: 'outside', id: session }, true)
      expect((db.prepare('SELECT marked_done_at AS at FROM external_sessions WHERE id = ?').get(session) as { at: number }).at).toBe(first)
      expect(setSessionDone(db, { type: 'outside', id: session }, false)).toBe(1)
      expect(row(c.id).state).toBe('open')
    })

    it('un-marking done reopens only the checks closed by the mark it reverses, not an earlier lapsed one', () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const t0 = Date.now()
      const session = outside('s1')
      const first = fromSession('First check', 'check')
      setSessionDone(db, { type: 'outside', id: session }, true)
      expect(row(first.id).state).toBe('done')
      // New activity lapses the mark; a later check comes; marked done again after it.
      upsertExternalSession(db, { provider: 'claude', nativeRef: 's1', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: t0 + 1000 })
      vi.setSystemTime(t0 + 2000)
      const second = fromSession('Second check', 'check')
      expect(second.state).toBe('open')
      expect(setSessionDone(db, { type: 'outside', id: session }, true)).toBe(1)
      expect(setSessionDone(db, { type: 'outside', id: session }, false)).toBe(1)
      expect(row(second.id).state).toBe('open')
      expect(row(first.id).state).toBe('done')
    })

    it('Delete then Undo on a session-closed check keeps its close reason, and un-marking still reopens it', () => {
      const session = outside('s1')
      const c = fromSession('Try the build', 'check')
      setSessionDone(db, { type: 'outside', id: session }, true)
      const del = deleteTodo(db, c.id)
      expect(undoEvent(db, del)).toBe(true)
      expect(row(c.id)).toMatchObject({ state: 'done', closeWhy: 'session marked done' })
      expect(setSessionDone(db, { type: 'outside', id: session }, false)).toBe(1)
      expect(row(c.id).state).toBe('open')
    })

    it('undo of a session-done close, then un-marking, reopens it once and keeps the clock the undo started', () => {
      const session = outside('s1')
      const c = fromSession('Try the build', 'check')
      db.prepare('UPDATE todos SET kind_at = 1 WHERE id = ?').run(c.id)
      setSessionDone(db, { type: 'outside', id: session }, true)
      const before = Date.now()
      expect(undoEvent(db, row(c.id).lastEvent!.id)).toBe(true)
      const clock = kindAt(c.id)
      expect(clock).toBeGreaterThanOrEqual(before)
      expect(setSessionDone(db, { type: 'outside', id: session }, false)).toBe(0)
      expect(row(c.id).state).toBe('open')
      expect(kindAt(c.id)).toBe(clock)
      expect(events(c.id).map((e) => e.kind)).toEqual(['added', 'closed', 'reopened'])
    })

    it('reopening, or undoing the close, delete or merge of a task whose group now holds another kind takes it out of the group', () => {
      const group = 'g1'
      db.prepare(`INSERT INTO task_groups (id, name, created_by, created_at) VALUES (?, 'G', 'chad', 1)`).run(group)
      const a = manual('Mine A', { groupId: group })
      const b = manual('Mine B', { groupId: group })
      const c = manual('Mine C', { groupId: group })
      const d = manual('Mine D', { groupId: group })
      const keep = manual('Kept elsewhere')
      closeTodo(db, a.id, 'chad', 'closed')
      closeTodo(db, b.id, 'chad', 'closed')
      mergeTodos(db, keep.id, [c.id], 'for_you')
      const deleted = deleteTodo(db, d.id)
      const merged = events(c.id).length
      // Every yours member closed: an agent task joins the now-empty group.
      manual('Agent follow-up', { kind: 'agent', groupId: group })
      expect(reopenTodo(db, a.id, 'chad')).toBe(true)
      expect(row(a.id)).toMatchObject({ state: 'open', groupId: null })
      expect(undoEvent(db, row(b.id).lastEvent!.id)).toBe(true)
      expect(row(b.id)).toMatchObject({ state: 'open', groupId: null })
      expect((db.prepare('SELECT group_id FROM todos WHERE id = ?').get(b.id) as { group_id: string | null }).group_id).toBeNull()
      const mergeEvent = (db.prepare("SELECT id FROM todo_events WHERE todo_id = ? AND kind = 'merged'").get(c.id) as { id: string }).id
      expect(merged).toBe(2)
      expect(undoEvent(db, mergeEvent)).toBe(true)
      expect(row(c.id)).toMatchObject({ state: 'open', groupId: null })
      expect(undoEvent(db, deleted)).toBe(true)
      expect(row(d.id)).toMatchObject({ state: 'open', groupId: null })
    })

    it('openChecks groups open checks by session key, leaving closed, other kinds and sourceless ones out', () => {
      const a = manual('Check A', { kind: 'check', source: { provider: 'claude', nativeRef: 's1' } })
      const done = manual('Done check', { kind: 'check', source: { provider: 'claude', nativeRef: 's1' } })
      manual('Not a check', { source: { provider: 'claude', nativeRef: 's1' } })
      manual('No session', { kind: 'check' })
      closeTodo(db, done.id, 'chad', 'closed')
      expect(openChecks(db)).toEqual(new Map([['claude:s1', [{ id: a.id, text: 'Check A' }]]]))
    })
  })
})
