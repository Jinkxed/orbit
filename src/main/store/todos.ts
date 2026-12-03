import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { CLOSED_LIST_MS, checkDate, checkText, stateForClose, undoKind } from '../../shared/todos'
import type { ForYouOp, NewTodo, Provider, Todo, TodoActor, TodoEventKind, TodoPatch, TodoSuggestion } from '../../shared/types'
import { openWays } from '../outside/file'
import type { SessionSource } from '../outside/sources/types'
import { iso, stmt, transaction } from './db'
import { goalExists } from './goals'

/** A todos row as stored. */
interface TodoRow {
  id: string
  text: string
  due_on: string | null
  goal_id: string | null
  origin: Todo['origin']
  source_provider: Provider | null
  source_ref: string | null
  state: Todo['state']
  created_by: TodoActor
  created_at: number
  closed_at: number | null
  closed_by: TodoActor | null
  deleted_at: number | null
}

/** A row with its source session's title and desktop id joined in, as the list and a new todo show it. */
interface SourcedRow extends TodoRow {
  source_title: string | null
  source_desktop_id: string | null
}

type TodoEvent = NonNullable<Todo['lastEvent']>

/** The fields a change can touch: what an event stores before and after, and what undo restores. */
interface Snapshot {
  text: string
  dueOn: string | null
  goalId: string | null
  state: Todo['state']
  closedAt: number | null
  closedBy: TodoActor | null
  deletedAt: number | null
}

const snapshotOf = (r: TodoRow): Snapshot => ({
  text: r.text,
  dueOn: r.due_on,
  goalId: r.goal_id,
  state: r.state,
  closedAt: r.closed_at,
  closedBy: r.closed_by,
  deletedAt: r.deleted_at,
})

/** The source's title: its session's own name (session_titles) first, else its listed title, else its filed run's. */
const SOURCED_COLUMNS = `t.*, coalesce(st.title, e.title, r.title) AS source_title, e.desktop_session_id AS source_desktop_id`
const SOURCED_FROM = `
  FROM todos t
  LEFT JOIN external_sessions e ON e.provider = t.source_provider AND e.native_ref = t.source_ref
  LEFT JOIN runs r ON r.id = e.run_id
  LEFT JOIN session_titles st ON st.provider = t.source_provider AND st.native_ref = t.source_ref`

function toTodo(r: SourcedRow, sources: SessionSource[], lastEvent: TodoEvent | null): Todo {
  return {
    id: r.id,
    text: r.text,
    dueOn: r.due_on,
    goalId: r.goal_id,
    origin: r.origin,
    source:
      r.source_provider && r.source_ref
        ? {
            provider: r.source_provider,
            nativeRef: r.source_ref,
            title: r.source_title,
            opens: openWays(sources, { provider: r.source_provider, nativeRef: r.source_ref, desktopSessionId: r.source_desktop_id }).url !== null,
          }
        : null,
    state: r.state,
    createdBy: r.created_by,
    createdAt: iso(r.created_at)!,
    closedAt: iso(r.closed_at),
    closedBy: r.closed_by,
    lastEvent,
  }
}

/** The todo's own row, deleted or not; undefined when there is none. */
const anyRow = (db: DatabaseSync, id: string) => stmt(db, 'SELECT * FROM todos WHERE id = ?').get(id) as unknown as TodoRow | undefined

/** The live (not deleted) todo, or a thrown error naming it. */
function liveRow(db: DatabaseSync, id: string): TodoRow {
  const row = anyRow(db, id)
  if (!row || row.deleted_at !== null) throw new Error(`Unknown todo ${id}`)
  return row
}

/** The goal id itself, or null; a goal that does not exist is refused by name rather than by the foreign key. */
function checkGoal(db: DatabaseSync, goalId: string | null | undefined): string | null {
  if (goalId === null || goalId === undefined) return null
  if (!goalExists(db, goalId)) throw new Error(`Unknown goal ${goalId}`)
  return goalId
}

/** The live todo with its source joined in, or a thrown error naming it. */
function sourcedRow(db: DatabaseSync, id: string): SourcedRow {
  const row = stmt(db, `SELECT ${SOURCED_COLUMNS} ${SOURCED_FROM} WHERE t.id = ? AND t.deleted_at IS NULL`).get(id) as unknown as SourcedRow | undefined
  if (!row) throw new Error(`Unknown todo ${id}`)
  return row
}

/**
 * Appends one event for a todo whose row has just been written and returns it. The only writer of todo_events.
 */
function record(db: DatabaseSync, todoId: string, kind: TodoEventKind, by: TodoActor, before: Snapshot | null, batchId: string | null): TodoEvent {
  const after = snapshotOf(anyRow(db, todoId)!)
  const id = randomUUID()
  stmt(db, `INSERT INTO todo_events (id, todo_id, kind, "by", before, after, batch_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id,
    todoId,
    kind,
    by,
    before ? JSON.stringify(before) : null,
    JSON.stringify(after),
    batchId,
    Date.now(),
  )
  return { id, by, kind }
}

/**
 * The follow-ups the tab shows: every open one, and those closed (done or dismissed) within the last
 * CLOSED_VISIBLE_DAYS + 1 days of `now` (epoch ms), a superset the renderer narrows to its local-day rule; never a
 * deleted one. Open ones come newest first, closed ones after them, newest closed first, each with its newest event.
 * Also the suggestions still pending. A source session opens in its app when its provider's source in `sources` can
 * build a link.
 */
/** The open (not deleted) todos' ids, texts and origins: what For You's ops are checked against. */
export function openTodos(db: DatabaseSync): Pick<Todo, 'id' | 'text' | 'origin'>[] {
  return stmt(db, `SELECT id, text, origin FROM todos WHERE state = 'open' AND deleted_at IS NULL`).all() as Pick<Todo, 'id' | 'text' | 'origin'>[]
}

export function listTodos(db: DatabaseSync, now: number, sources: SessionSource[]): { todos: Todo[]; suggestions: TodoSuggestion[] } {
  const rows = stmt(
    db,
    `SELECT ${SOURCED_COLUMNS}, ev.id AS event_id, ev."by" AS event_by, ev.kind AS event_kind
     ${SOURCED_FROM}
     LEFT JOIN todo_events ev ON ev.rowid = (SELECT max(rowid) FROM todo_events WHERE todo_id = t.id)
     WHERE t.deleted_at IS NULL AND (t.state = 'open' OR t.closed_at >= ?)
     ORDER BY t.state != 'open', coalesce(t.closed_at, 0) DESC, t.created_at DESC, t.rowid DESC`,
  ).all(now - CLOSED_LIST_MS) as unknown as (SourcedRow & { event_id: string | null; event_by: TodoActor; event_kind: TodoEventKind })[]
  const suggestions = stmt(db, `SELECT * FROM todo_suggestions WHERE state = 'pending' ORDER BY created_at, rowid`).all() as {
    id: string
    op: string
    target_id: string | null
    state: TodoSuggestion['state']
    created_at: number
  }[]
  return {
    todos: rows.map((r) => toTodo(r, sources, r.event_id ? { id: r.event_id, by: r.event_by, kind: r.event_kind } : null)),
    suggestions: suggestions.map((s) => ({
      id: s.id,
      op: JSON.parse(s.op) as ForYouOp,
      targetId: s.target_id,
      state: s.state,
      createdAt: iso(s.created_at)!,
    })),
  }
}

export interface CreateTodoInput extends NewTodo {
  by: TodoActor
  origin: Todo['origin']
  source?: { provider: Provider; nativeRef: string } | null
  /** The key of the turn it was taken from (the dedupe handle for For You). */
  sourceTurn?: string | null
  batchId?: string | null
}

/** Adds an open todo and its 'added' event in one transaction. Text is trimmed and must not be empty; a due date is YYYY-MM-DD. */
export function createTodo(db: DatabaseSync, input: CreateTodoInput, sources: SessionSource[] = []): Todo {
  const text = checkText(input.text)
  const dueOn = checkDate(input.dueOn)
  const id = randomUUID()
  return transaction(db, () => {
    stmt(
      db,
      `INSERT INTO todos (id, text, due_on, goal_id, origin, source_provider, source_ref, source_turn, state, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    ).run(id, text, dueOn, checkGoal(db, input.goalId), input.origin, input.source?.provider ?? null, input.source?.nativeRef ?? null, input.sourceTurn ?? null, input.by, Date.now())
    const event = record(db, id, 'added', input.by, null, input.batchId ?? null)
    return toTodo(sourcedRow(db, id), sources, event)
  })
}

/** Changes a todo's text, due date or goal. Returns whether anything changed; a patch that changes nothing writes no event. */
export function updateTodo(db: DatabaseSync, id: string, patch: TodoPatch, by: TodoActor, batchId?: string | null): boolean {
  return transaction(db, () => {
    const row = liveRow(db, id)
    const text = patch.text === undefined ? row.text : checkText(patch.text)
    const dueOn = patch.dueOn === undefined ? row.due_on : checkDate(patch.dueOn)
    const goalId = patch.goalId === undefined ? row.goal_id : checkGoal(db, patch.goalId)
    if (text === row.text && dueOn === row.due_on && goalId === row.goal_id) return false
    stmt(db, 'UPDATE todos SET text = ?, due_on = ?, goal_id = ? WHERE id = ?').run(text, dueOn, goalId, id)
    record(db, id, 'edited', by, snapshotOf(row), batchId ?? null)
    return true
  })
}

/** The one write path that closes a todo (done, dismissed, or dismissed by a merge) and records it. */
function setClosed(db: DatabaseSync, row: TodoRow, state: Todo['state'], by: TodoActor, kind: TodoEventKind, batchId: string | null): void {
  stmt(db, 'UPDATE todos SET state = ?, closed_at = ?, closed_by = ? WHERE id = ?').run(state, Date.now(), by, row.id)
  record(db, row.id, kind, by, snapshotOf(row), batchId)
}

/** Closes it as done ('closed') or dismisses it. Returns whether anything changed: one already in that state is left alone and logs nothing. */
export function closeTodo(db: DatabaseSync, id: string, by: TodoActor, kind: 'closed' | 'dismissed', batchId?: string | null): boolean {
  const state = stateForClose(kind)
  return transaction(db, () => {
    const row = liveRow(db, id)
    if (row.state === state) return false
    setClosed(db, row, state, by, kind, batchId ?? null)
    return true
  })
}

/** Reopens a done or dismissed todo. Returns whether anything changed: an open one is left alone. */
export function reopenTodo(db: DatabaseSync, id: string, by: TodoActor): boolean {
  return transaction(db, () => {
    const row = liveRow(db, id)
    if (row.state === 'open') return false
    stmt(db, `UPDATE todos SET state = 'open', closed_at = NULL, closed_by = NULL WHERE id = ?`).run(id)
    record(db, id, 'reopened', by, snapshotOf(row), null)
    return true
  })
}

/** Folds the `drop` todos into `keep`: each dropped one is dismissed with a 'merged' event. All must be open, and none may be `keep`. */
export function mergeTodos(db: DatabaseSync, keep: string, drop: string[], by: TodoActor, batchId?: string | null): void {
  transaction(db, () => {
    if (drop.length === 0 || drop.includes(keep)) throw new Error('Merge needs other todos to drop')
    const rows = [keep, ...new Set(drop)].map((id) => liveRow(db, id))
    for (const row of rows) if (row.state !== 'open') throw new Error(`Todo ${row.id} is not open`)
    for (const row of rows.slice(1)) setClosed(db, row, 'dismissed', by, 'merged', batchId ?? null)
  })
}

/**
 * Reverses one event by writing back the fields it changed (its `before` where it differs from its `after`), so a
 * reversal of an older event leaves later changes to other fields alone. An added todo, which had no before, is removed
 * from the list. Appends a new event by Chad for the reversal; nothing is deleted, so a reversal can be undone too.
 * Returns whether anything changed: undoing an event whose fields are already back writes nothing.
 */
export function undoEvent(db: DatabaseSync, eventId: string): boolean {
  return transaction(db, () => {
    const event = stmt(db, 'SELECT todo_id, before, after FROM todo_events WHERE id = ?').get(eventId) as
      | { todo_id: string; before: string | null; after: string }
      | undefined
    if (!event) throw new Error(`Unknown todo event ${eventId}`)
    const now = snapshotOf(anyRow(db, event.todo_id)!)
    const target: Snapshot = { ...now }
    if (event.before === null) target.deletedAt = now.deletedAt ?? Date.now()
    else {
      const before = JSON.parse(event.before) as Snapshot
      const after = JSON.parse(event.after) as Snapshot
      for (const key of Object.keys(before) as (keyof Snapshot)[]) if (before[key] !== after[key]) Object.assign(target, { [key]: before[key] })
    }
    if ((Object.keys(now) as (keyof Snapshot)[]).every((key) => target[key] === now[key])) return false
    stmt(db, 'UPDATE todos SET text = ?, due_on = ?, goal_id = ?, state = ?, closed_at = ?, closed_by = ?, deleted_at = ? WHERE id = ?').run(
      target.text, target.dueOn, target.goalId, target.state, target.closedAt, target.closedBy, target.deletedAt, event.todo_id,
    )
    const kind = undoKind({ state: now.state, deleted: now.deletedAt !== null }, { state: target.state, deleted: target.deletedAt !== null })
    record(db, event.todo_id, kind, 'chad', now, null)
    return true
  })
}

/**
 * Removes a todo from every list (soft delete) and records it as a dismissal that undo can reverse. Returns that
 * event's id, so the tab can offer Undo for the delete itself.
 */
export function deleteTodo(db: DatabaseSync, id: string): string {
  return transaction(db, () => {
    const row = liveRow(db, id)
    stmt(db, 'UPDATE todos SET deleted_at = ? WHERE id = ?').run(Date.now(), id)
    return record(db, id, 'dismissed', 'chad', snapshotOf(row), null).id
  })
}

/** The session a todo came from, for opening it in its app: provider, native ref and the desktop id; null when it has none. */
export function todoSource(db: DatabaseSync, id: string): { provider: Provider; nativeRef: string; desktopSessionId: string | null } | null {
  const row = sourcedRow(db, id)
  return row.source_provider && row.source_ref
    ? { provider: row.source_provider, nativeRef: row.source_ref, desktopSessionId: row.source_desktop_id }
    : null
}
