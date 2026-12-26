import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { oneRowPerCard, sessionRefKey } from '../../shared/board'
import { CHECK_STALE_MS, CLOSED_LIST_MS, checkDate, checkKind, checkText, SESSION_DONE_WHY, stateForClose, undoKind } from '../../shared/todos'
import type { SessionRef } from '../../shared/thread'
import type { CheckRef, ForYouOp, NewTodo, Provider, ScreenVerdict, Todo, TodoActor, TodoEventKind, TodoKind, TodoPatch, TodoSuggestion } from '../../shared/types'
import { openWays } from '../outside/openWays'
import type { SessionLinks } from '../outside/sources/types'
import { groupBy, iso, stmt, transaction } from './sqlite'
import { getExternalSession, RUN_SESSION_JOIN, setMarkedDone } from './external'
import { getRun, setRunDone } from './runs'

export function briefingTasks(db: DatabaseSync, ids?: string[]): Pick<Todo, 'id' | 'text' | 'dueOn'>[] {
  const only = ids ? `AND id IN (${ids.map(() => '?').join(', ')})` : ''
  return stmt(db, `SELECT id, text, due_on AS dueOn FROM todos
    WHERE origin = 'manual' AND created_by = 'chad' AND kind = 'yours' AND state = 'open' AND deleted_at IS NULL
    ${only} ORDER BY due_on IS NULL, due_on, created_at DESC, id`).all(...(ids ?? [])) as unknown as Pick<Todo, 'id' | 'text' | 'dueOn'>[]
}

/** A todos row as stored. */
interface TodoRow {
  id: string
  text: string
  due_on: string | null
  origin: Todo['origin']
  source_provider: Provider | null
  source_ref: string | null
  state: Todo['state']
  created_by: TodoActor
  created_at: number
  closed_at: number | null
  closed_by: TodoActor | null
  deleted_at: number | null
  group_id: string | null
  run_id: string | null
  sent_at: number | null
  kind: TodoKind
  kind_at: number | null
}

/**
 * A row with its source session's title and desktop id, its live task group and its current screen joined in, as the
 * list and a new todo show it.
 */
interface SourcedRow extends TodoRow {
  source_title: string | null
  source_desktop_id: string | null
  source_run_id: string | null
  live_group_id: string | null
  screen_id: string | null
  screen_verdict: ScreenVerdict | null
  screen_reason: string | null
  screen_rewrite: string | null
  screen_at: number | null
  sent_status: string | null
  close_why: string | null
}

type TodoEvent = NonNullable<Todo['lastEvent']>

/** The fields a change can touch: what an event stores before and after, and what undo restores. */
interface Snapshot {
  text: string
  dueOn: string | null
  groupId: string | null
  kind: TodoKind
  kindAt: number | null
  state: Todo['state']
  closedAt: number | null
  closedBy: TodoActor | null
  deletedAt: number | null
}

const snapshotOf = (r: TodoRow): Snapshot => ({
  text: r.text,
  dueOn: r.due_on,
  groupId: r.group_id,
  kind: r.kind,
  kindAt: r.kind_at,
  state: r.state,
  closedAt: r.closed_at,
  closedBy: r.closed_by,
  deletedAt: r.deleted_at,
})

/**
 * A column (`why` or `batch_id`) of the event that put todo `t` in its current closed state, as an SQL expression: its
 * newest closed, dismissed or merged event that changed its state, so a merge after an older close decides (a merge
 * has no why). Deleting a closed todo, and undoing that delete, leave its state as it was, so neither counts.
 */
const closingEvent = (column: 'why' | 'batch_id'): string =>
  `(SELECT ${column} FROM todo_events WHERE todo_id = t.id AND kind IN ('closed', 'dismissed', 'merged')
     AND json_extract(before, '$.state') IS NOT json_extract(after, '$.state') ORDER BY rowid DESC LIMIT 1)`
const LATEST_CLOSE_WHY = closingEvent('why')

/**
 * The source's title: its session's own name (session_titles) first, else its listed title, else its filed run's. Its
 * Orbit run: the newest run on that session. The group only while it is live (a dissolved group's deleted member, restored later, is in none). The screen is the
 * latest one that judged the todo's current text, so an edited task reads as not screened. The status of the run it was
 * sent to tells a failed send. A closed todo's close reason is the why of the event that closed it (closingEvent).
 */
const SOURCED_COLUMNS = `t.*, coalesce(st.title, e.title, r.title) AS source_title, e.desktop_session_id AS source_desktop_id,
  (SELECT o.id FROM runs o WHERE o.provider = t.source_provider AND o.native_ref = t.source_ref
    ORDER BY o.rowid DESC LIMIT 1) AS source_run_id,
  g.id AS live_group_id, sc.id AS screen_id, sc.verdict AS screen_verdict, sc.reason AS screen_reason,
  sc.rewrite AS screen_rewrite, sc.at AS screen_at, sr.status AS sent_status,
  CASE WHEN t.state != 'open' THEN ${LATEST_CLOSE_WHY} END AS close_why`
const SOURCED_FROM = `
  FROM todos t
  LEFT JOIN external_sessions e ON e.provider = t.source_provider AND e.native_ref = t.source_ref
  LEFT JOIN runs r ON r.id = e.run_id
  LEFT JOIN session_titles st ON st.provider = t.source_provider AND st.native_ref = t.source_ref
  LEFT JOIN task_groups g ON g.id = t.group_id AND g.deleted_at IS NULL
  LEFT JOIN task_screens sc ON sc.rowid = (SELECT max(rowid) FROM task_screens WHERE todo_id = t.id AND text = t.text)
  LEFT JOIN runs sr ON sr.id = t.run_id`

function toTodo(r: SourcedRow, sources: SessionLinks[], lastEvent: TodoEvent | null): Todo {
  return {
    id: r.id,
    text: r.text,
    dueOn: r.due_on,
    origin: r.origin,
    source:
      r.source_provider && r.source_ref
        ? {
            provider: r.source_provider,
            nativeRef: r.source_ref,
            title: r.source_title,
            runId: r.source_run_id,
            opens: openWays(sources, { provider: r.source_provider, nativeRef: r.source_ref, desktopSessionId: r.source_desktop_id }).url !== null,
          }
        : null,
    state: r.state,
    kind: r.kind,
    createdBy: r.created_by,
    createdAt: iso(r.created_at)!,
    closedAt: iso(r.closed_at),
    closedBy: r.closed_by,
    closeWhy: r.close_why,
    lastEvent,
    groupId: r.live_group_id,
    sent: r.run_id !== null && r.sent_at !== null ? { runId: r.run_id, at: iso(r.sent_at)!, failed: r.sent_status === 'failed' } : null,
    screen:
      r.screen_id !== null
        ? { id: r.screen_id, verdict: r.screen_verdict!, reason: r.screen_reason!, rewrite: r.screen_rewrite, at: iso(r.screen_at)! }
        : null,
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

/**
 * The kind of the open (not deleted) todos in the task group whose id is the SQL expression `groupId`, as an SQL
 * expression: a group holds one kind, so any one of them names it. NULL while it holds none.
 */
export const groupKindSql = (groupId: string): string =>
  `(SELECT k.kind FROM todos k WHERE k.group_id = ${groupId} AND k.state = 'open' AND k.deleted_at IS NULL LIMIT 1)`

/** The kind of a task group's open todos (a group holds one kind); null while it holds none. */
export function groupKind(db: DatabaseSync, groupId: string): TodoKind | null {
  return (stmt(db, `SELECT ${groupKindSql('?')} AS kind`).get(groupId) as { kind: TodoKind | null }).kind
}

/**
 * The task group a todo of `kind` joins, or null for none. A group that does not exist or is dissolved is refused by
 * name, as getTaskGroup does (read here, not through store/taskGroups, which imports this module), and so is one whose
 * open todos are of another kind: a group holds one kind. Every write that puts a todo in a group passes this check.
 */
function checkTaskGroup(db: DatabaseSync, groupId: string | null | undefined, kind: TodoKind): string | null {
  if (groupId === null || groupId === undefined) return null
  if (!stmt(db, 'SELECT 1 FROM task_groups WHERE id = ? AND deleted_at IS NULL').get(groupId)) throw new Error(`Unknown task group ${groupId}`)
  const held = groupKind(db, groupId)
  if (held !== null && held !== kind) throw new Error('A task can only join a group of its own kind')
  return groupId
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
function record(
  db: DatabaseSync,
  todoId: string,
  kind: TodoEventKind,
  by: TodoActor,
  before: Snapshot | null,
  batchId: string | null,
  why: string | null = null,
): TodoEvent {
  const after = snapshotOf(anyRow(db, todoId)!)
  const id = randomUUID()
  stmt(db, `INSERT INTO todo_events (id, todo_id, kind, "by", before, after, batch_id, at, why) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id,
    todoId,
    kind,
    by,
    before ? JSON.stringify(before) : null,
    JSON.stringify(after),
    batchId,
    Date.now(),
    why,
  )
  return { id, by, kind }
}

/** The open (not deleted) todos' ids, texts, origins and kinds: what Tasks' ops are checked against. */
export function openTodos(db: DatabaseSync): Pick<Todo, 'id' | 'text' | 'origin' | 'kind'>[] {
  return stmt(db, `SELECT id, text, origin, kind FROM todos WHERE state = 'open' AND deleted_at IS NULL`).all() as Pick<Todo, 'id' | 'text' | 'origin' | 'kind'>[]
}

/**
 * The open (not deleted) session todos that never had a kind, oldest first: the ones the relabel pass labels (kind_at
 * NULL: made before kinds existed; every create and kind change since sets it, as does the relabel pass's answer).
 * Manual todos stay yours and are never relabeled, so they are not listed. With `ids`, only those of them.
 */
export function unlabeledTodos(db: DatabaseSync, ids?: readonly string[]): { id: string; text: string }[] {
  const only = ids ? `AND id IN (${ids.map(() => '?').join(', ')})` : ''
  return stmt(
    db,
    `SELECT id, text FROM todos WHERE state = 'open' AND deleted_at IS NULL AND origin = 'session' AND kind_at IS NULL ${only} ORDER BY created_at, rowid`,
  ).all(...(ids ?? [])) as { id: string; text: string }[]
}

/** The ids of unlabeledTodos. */
export const unlabeledTodoIds = (db: DatabaseSync): Set<string> => new Set(unlabeledTodos(db).map((t) => t.id))

/** Records that a todo's kind was judged and kept (the relabel answered its own kind): kind_at set, no event, as nothing shown changes. */
export function markKindLabeled(db: DatabaseSync, id: string, at = Date.now()): void {
  stmt(db, 'UPDATE todos SET kind_at = ? WHERE id = ?').run(at, id)
}

/**
 * The open (not deleted) agent-work todos, each with its place in the order todos were made (`seq`, its rowid: todos
 * are never removed, only soft deleted, so a new one always comes after every one before it), and `cursor`, the place
 * of the newest todo of any kind: what the dot is told about when one is new (seq past the cursor of the last read).
 */
export function agentWork(db: DatabaseSync): { cursor: number; tasks: { id: string; text: string; seq: number }[] } {
  const tasks = stmt(
    db,
    `SELECT id, text, rowid AS seq FROM todos WHERE state = 'open' AND deleted_at IS NULL AND kind = 'agent' ORDER BY created_at, rowid`,
  ).all() as { id: string; text: string; seq: number }[]
  return { cursor: (stmt(db, 'SELECT coalesce(max(rowid), 0) AS n FROM todos').get() as { n: number }).n, tasks }
}

/** The open (not deleted) todos of `kind` in no live task group, newest first: what Group similar sorts. */
export function ungroupedOpenTodos(db: DatabaseSync, kind: TodoKind): Pick<Todo, 'id' | 'text' | 'origin'>[] {
  return stmt(
    db,
    `SELECT t.id, t.text, t.origin FROM todos t
     WHERE t.state = 'open' AND t.deleted_at IS NULL AND t.kind = ?
       AND NOT EXISTS (SELECT 1 FROM task_groups g WHERE g.id = t.group_id AND g.deleted_at IS NULL)
     ORDER BY t.created_at DESC, t.rowid DESC`,
  ).all(kind) as Pick<Todo, 'id' | 'text' | 'origin'>[]
}

/**
 * The open (not deleted) todos in task group `groupId`, newest first, as the list shows them but without their newest
 * event (`lastEvent` null) or a source that opens (no session links): what a group's screen and send read.
 */
export function openTodosInGroup(db: DatabaseSync, groupId: string): Todo[] {
  const rows = stmt(
    db,
    `SELECT ${SOURCED_COLUMNS} ${SOURCED_FROM}
     WHERE t.group_id = ? AND t.state = 'open' AND t.deleted_at IS NULL
     ORDER BY t.created_at DESC, t.rowid DESC`,
  ).all(groupId) as unknown as SourcedRow[]
  return rows.map((r) => toTodo(r, [], null))
}

/** Open tasks for a bounded companion page, or one exact target before a companion action. */
export function openTodoPage(db: DatabaseSync, limit: number, offset: number, id?: string): Todo[] {
  const rows = stmt(db, `
    SELECT ${SOURCED_COLUMNS}, ev.id AS event_id, ev."by" AS event_by, ev.kind AS event_kind
    ${SOURCED_FROM}
    LEFT JOIN todo_events ev ON ev.rowid = (SELECT max(rowid) FROM todo_events WHERE todo_id = t.id)
    WHERE t.deleted_at IS NULL AND t.state = 'open' AND (?3 IS NULL OR t.id = ?3)
    ORDER BY t.created_at DESC, t.rowid DESC LIMIT ?1 OFFSET ?2`
  ).all(limit, offset, id ?? null) as unknown as (SourcedRow & { event_id: string | null; event_by: TodoActor; event_kind: TodoEventKind })[]
  return rows.map(r => toTodo(r, [], r.event_id ? { id: r.event_id, by: r.event_by, kind: r.event_kind } : null))
}

/**
 * The follow-ups the tab shows: every open one, and those closed (done or dismissed) within the last
 * CLOSED_VISIBLE_DAYS + 1 days of `now` (epoch ms), a superset the renderer narrows to its local-day rule; never a
 * deleted one. Open ones come newest first, closed ones after them, newest closed first, each with its newest event.
 * Also the suggestions still pending. A source session opens in its app when its provider's source in `sources` can
 * build a link.
 */
export function listTodos(db: DatabaseSync, now: number, sources: SessionLinks[]): { todos: Todo[]; suggestions: TodoSuggestion[] } {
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
  /** The key of the turn it was taken from (the dedupe handle for Tasks). */
  sourceTurn?: string | null
  /** The live task group it starts in. */
  groupId?: string | null
  batchId?: string | null
}

/**
 * Adds an open todo and its 'added' event in one transaction. Text is trimmed and must not be empty; a due date is
 * YYYY-MM-DD; a group it starts in must hold its kind.
 */
export function createTodo(db: DatabaseSync, input: CreateTodoInput, sources: SessionLinks[] = []): Todo {
  const text = checkText(input.text)
  const dueOn = checkDate(input.dueOn)
  const kind = input.kind === undefined ? 'yours' : checkKind(input.kind)
  const id = randomUUID()
  return transaction(db, () => {
    const now = Date.now()
    stmt(
      db,
      `INSERT INTO todos (id, text, due_on, group_id, origin, source_provider, source_ref, source_turn, state, created_by, created_at, kind, kind_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
    ).run(
      id,
      text,
      dueOn,
      checkTaskGroup(db, input.groupId, kind),
      input.origin,
      input.source?.provider ?? null,
      input.source?.nativeRef ?? null,
      input.sourceTurn ?? null,
      input.by,
      now,
      kind,
      now,
    )
    const event = record(db, id, 'added', input.by, null, input.batchId ?? null)
    return toTodo(sourcedRow(db, id), sources, event)
  })
}

/** A change to a todo: Chad's patch from the Tasks tab, or main's move to a task group (moveTodo). */
type TodoChange = TodoPatch & { groupId?: string | null }

/**
 * Changes a todo's text, due date, kind or task group (which must be live and hold its kind). A new kind restarts
 * kind_at (so a new check starts its stale clock) and takes the todo out of its group (a group holds one kind), unless
 * the change names a group. A kind given for a todo that never had one (kind_at NULL) labels it, even when it is the
 * kind it has, so the relabel pass leaves it alone. Returns whether anything changed; a patch that changes nothing
 * shown writes no event.
 */
export function updateTodo(db: DatabaseSync, id: string, patch: TodoChange, by: TodoActor, batchId?: string | null): boolean {
  return transaction(db, () => {
    const row = liveRow(db, id)
    const text = patch.text === undefined ? row.text : checkText(patch.text)
    const dueOn = patch.dueOn === undefined ? row.due_on : checkDate(patch.dueOn)
    const kind = patch.kind === undefined ? row.kind : checkKind(patch.kind)
    const kindChanged = kind !== row.kind
    const labels = patch.kind !== undefined && row.kind_at === null
    const groupId = patch.groupId !== undefined ? checkTaskGroup(db, patch.groupId, kind) : kindChanged ? null : row.group_id
    if (text === row.text && dueOn === row.due_on && groupId === row.group_id && !kindChanged) {
      if (labels) markKindLabeled(db, id)
      return false
    }
    stmt(db, 'UPDATE todos SET text = ?, due_on = ?, group_id = ?, kind = ?, kind_at = ? WHERE id = ?').run(
      text,
      dueOn,
      groupId,
      kind,
      kindChanged || labels ? Date.now() : row.kind_at,
      id,
    )
    record(db, id, 'edited', by, snapshotOf(row), batchId ?? null)
    return true
  })
}

/** The one write path that closes a todo (done, dismissed, or dismissed by a merge) and records it. */
function setClosed(db: DatabaseSync, row: TodoRow, state: Todo['state'], by: TodoActor, kind: TodoEventKind, batchId: string | null, why: string | null = null): void {
  stmt(db, 'UPDATE todos SET state = ?, closed_at = ?, closed_by = ? WHERE id = ?').run(state, Date.now(), by, row.id)
  record(db, row.id, kind, by, snapshotOf(row), batchId, why)
}

/**
 * Closes it as done ('closed') or dismisses it, with the reason `why` when there is one (the close event keeps it).
 * Returns whether anything changed: one already in that state is left alone and logs nothing.
 */
export function closeTodo(db: DatabaseSync, id: string, by: TodoActor, kind: 'closed' | 'dismissed', batchId?: string | null, why?: string | null): boolean {
  const state = stateForClose(kind)
  return transaction(db, () => {
    const row = liveRow(db, id)
    if (row.state === state) return false
    setClosed(db, row, state, by, kind, batchId ?? null, why ?? null)
    return true
  })
}

/** The open (not deleted) checks that have a source session, keyed by sessionRefKey, oldest first. */
export function openChecks(db: DatabaseSync, sessions?: { provider: Provider; nativeRef: string | null }[]): Map<string, CheckRef[]> {
  const filter = sessions ? 'AND (source_provider, source_ref) IN (SELECT value ->> 0, value ->> 1 FROM json_each(?))' : ''
  const rows = stmt(
    db,
    `SELECT id, text, source_provider, source_ref FROM todos
     WHERE kind = 'check' AND state = 'open' AND deleted_at IS NULL AND source_provider IS NOT NULL AND source_ref IS NOT NULL ${filter}
     ORDER BY created_at, rowid`,
  ).all(...(sessions ? [JSON.stringify(sessions.map(s => [s.provider, s.nativeRef]))] : [])) as { id: string; text: string; source_provider: Provider; source_ref: string }[]
  const bySession = groupBy(rows, (r) => sessionRefKey(r.source_provider, r.source_ref))
  return new Map([...bySession].map(([key, checks]) => [key, checks.map(({ id, text }) => ({ id, text }))]))
}

/** Closes each of `ids` (open checks) by Tasks with the reason `why`, in one transaction. Returns how many closed. */
function closeChecks(db: DatabaseSync, ids: string[], why: string, batchId: string | null = null): number {
  return transaction(db, () => ids.filter((id) => closeTodo(db, id, 'for_you', 'closed', batchId, why)).length)
}

/**
 * The batch id of the check closes one done mark makes: the session (`ref`) and when it was marked. Un-marking that
 * session reopens only the checks whose close carries it, never one an earlier (lapsed) mark or a hand close took.
 */
const doneMarkBatch = (ref: SessionRef, markedAt: number): string => `session-done:${ref.type}:${ref.id}:${markedAt}`

/**
 * A session row's done mark (`at`, epoch ms, null when not marked) and when it last did anything (`worked`: its latest
 * recorded or listed activity, as the board's workedAt reads it), as SQL columns. An outside row is `es`; a run is `r`
 * with its session row `es` joined by RUN_SESSION_JOIN.
 */
const OUTSIDE_MARK = `es.marked_done_at AS at, max(coalesce(es.record_activity_at, es.last_activity_at), es.last_activity_at) AS worked`
// Filing a successful managed turn is not a decision to close its linked checks.
const RUN_MARK = `CASE WHEN r.managed_result IS NOT 'done' THEN r.done_at END AS at,
  max(coalesce(es.record_activity_at, r.last_event_at, r.started_at, 0), coalesce(r.last_event_at, r.started_at, 0)) AS worked`

/** A session row with its done mark, as markRows reads it. */
interface MarkRow {
  id: string
  kind: 'outside' | 'run'
  cardKey: string
  parentId: null
  at: number | null
  worked: number
}

/** A done mark holds while nothing happened in the session since it was set (sessionPlacement's rule). */
const holds = (row: Pick<MarkRow, 'at' | 'worked'>): boolean => row.at !== null && row.at >= row.worked

/** A session's done mark and its latest activity (MarkRow's `at` and `worked`); null when there is no such session. */
function markOf(db: DatabaseSync, ref: SessionRef): Pick<MarkRow, 'at' | 'worked'> | null {
  const row =
    ref.type === 'run'
      ? stmt(db, `SELECT ${RUN_MARK} FROM runs r LEFT JOIN external_sessions es ON ${RUN_SESSION_JOIN} WHERE r.id = ?`).get(ref.id)
      : stmt(db, `SELECT ${OUTSIDE_MARK} FROM external_sessions es WHERE es.id = ?`).get(ref.id)
  return (row as Pick<MarkRow, 'at' | 'worked'> | undefined) ?? null
}

/**
 * The done mark that holds for this provider's session `nativeRef`, read from the row the board shows for its card
 * (oneRowPerCard over the outside row awaiting filing and its runs, newest activity first, as listBoardRuns orders
 * them): that row marked done with nothing since. Null when its row is not, or there is none.
 */
function heldDoneMark(db: DatabaseSync, provider: Provider, nativeRef: string): { ref: SessionRef; at: number } | null {
  const cardKey = sessionRefKey(provider, nativeRef)
  const outside = stmt(db, `SELECT es.id, ${OUTSIDE_MARK} FROM external_sessions es WHERE es.provider = ? AND es.native_ref = ? AND es.state = 'new'`).all(
    provider,
    nativeRef,
  ) as { id: string; at: number | null; worked: number }[]
  const runs = stmt(
    db,
    `SELECT r.id, ${RUN_MARK} FROM runs r LEFT JOIN external_sessions es ON ${RUN_SESSION_JOIN}
     WHERE r.provider = ? AND r.native_ref = ? ORDER BY COALESCE(r.last_event_at, r.started_at) DESC, r.id`,
  ).all(provider, nativeRef) as { id: string; at: number | null; worked: number }[]
  const rows: MarkRow[] = [
    ...outside.map((r) => ({ ...r, kind: 'outside' as const, cardKey, parentId: null })),
    ...runs.map((r) => ({ ...r, kind: 'run' as const, cardKey, parentId: null })),
  ]
  const [shown] = oneRowPerCard(rows)
  return shown && holds(shown) ? { ref: { type: shown.kind, id: shown.id }, at: shown.at! } : null
}

/** The why on an undo that brings a todo back, so a kind change undone reads apart from an edit (restoredSince). */
const UNDO_WHY = 'undo'

/** A snapshot JSON column (`col`, an event's before or after) that holds a live check. */
const LIVE_CHECK = (col: 'before' | 'after'): string =>
  `(json_extract(${col}, '$.kind') = 'check' AND json_extract(${col}, '$.state') = 'open' AND json_extract(${col}, '$.deletedAt') IS NULL)`

/**
 * Whether Chad brought this check back himself at or after `at` (a done mark's time): the latest event that made it a
 * live check is his restore (a reopen, or an undo of its close, delete, merge or kind change), not Tasks making it a
 * check, nor his own edit. A reopen from before it last became a check does not count. The done-session close leaves
 * such a check open: his explicit restore wins over an automatic close.
 */
function restoredSince(db: DatabaseSync, id: string, at: number): boolean {
  const made = stmt(
    db,
    `SELECT "by", at, why, before FROM todo_events WHERE todo_id = ? AND ${LIVE_CHECK('after')} AND NOT coalesce(${LIVE_CHECK('before')}, 0)
     ORDER BY rowid DESC LIMIT 1`,
  ).get(id) as { by: TodoActor; at: number; why: string | null; before: string | null } | undefined
  if (!made || made.by !== 'chad' || made.at < at || made.before === null) return false
  return made.why === UNDO_WHY || !isLive(JSON.parse(made.before) as Snapshot)
}

/**
 * Closes the open checks (only those in `ids`, when given) whose source session's done mark holds (heldDoneMark): a
 * check made, or made a check, for a session Chad is already finished with is as moot as those the mark closed, so it
 * closes the same way (SESSION_DONE_WHY, in the mark's batch, undoable; un-marking the session reopens it). It runs in
 * its own write after the change that made the check (a Tasks batch or Tell, a relabel chunk, Chad's edit) and in the
 * stale sweep, never inside that change, so a batch's later ops and its undo see only what the batch did. A check
 * Chad brought back since the mark was set (restoredSince) stays open. Returns how many closed.
 */
export function closeChecksOfDoneSessions(db: DatabaseSync, ids?: readonly string[]): number {
  return transaction(db, () => {
    const only = ids ? `AND id IN (${ids.map(() => '?').join(', ')})` : ''
    const rows = stmt(
      db,
      `SELECT id, source_provider, source_ref FROM todos
       WHERE kind = 'check' AND state = 'open' AND deleted_at IS NULL AND source_provider IS NOT NULL AND source_ref IS NOT NULL ${only}
       ORDER BY created_at, rowid`,
    ).all(...(ids ?? [])) as { id: string; source_provider: Provider; source_ref: string }[]
    const marks = new Map<string, { ref: SessionRef; at: number } | null>()
    let closed = 0
    for (const row of rows) {
      const key = sessionRefKey(row.source_provider, row.source_ref)
      if (!marks.has(key)) marks.set(key, heldDoneMark(db, row.source_provider, row.source_ref))
      const mark = marks.get(key)!
      if (!mark || restoredSince(db, row.id, mark.at)) continue
      if (closeTodo(db, row.id, 'for_you', 'closed', doneMarkBatch(mark.ref, mark.at), SESSION_DONE_WHY)) closed++
    }
    return closed
  })
}

/** The ids of the open (or, with `open` false, closed) checks whose source is this provider's session `nativeRef`, narrowed by the SQL `extra` with its `args`. */
function sessionCheckIds(db: DatabaseSync, provider: Provider, nativeRef: string, open: boolean, extra = '', ...args: string[]): string[] {
  const rows = stmt(
    db,
    `SELECT t.id FROM todos t WHERE t.kind = 'check' AND ${open ? "t.state = 'open'" : "t.state != 'open'"} AND t.deleted_at IS NULL
       AND t.source_provider = ? AND t.source_ref = ? ${extra}`,
  ).all(provider, nativeRef, ...args) as { id: string }[]
  return rows.map((r) => r.id)
}

/**
 * Marks a session (an outside one, or an Orbit run) done or not done, and with it the checks it made, as one change:
 * done closes them (Tasks' Done list can undo that), in a batch tied to this mark (doneMarkBatch), as are checks made
 * for the session while the mark holds (closeChecksOfDoneSessions); marking it done again while the mark holds keeps
 * that mark and leaves open a check Chad brought back since (restoredSince); an explicit un-mark (`done` false) reopens the ones this
 * mark closed (their closing event is in its batch), so a check closed by hand, or by an earlier mark that lapsed,
 * stays closed, and each reopen restarts its stale clock. A done mark that lapses on its own, through new activity in
 * the session, does not come through here and reopens nothing. Every manual done mark goes through here, so none leaves a
 * moot check open. Returns null when the session is unknown (or an outside one no longer awaiting filing), else how
 * many checks closed or reopened.
 */
export function setSessionDone(db: DatabaseSync, ref: SessionRef, done: boolean): number | null {
  return transaction(db, () => {
    const mark = markOf(db, ref)
    const was = mark?.at ?? null
    // Marked done again while its mark holds: the mark stays as it was, so un-marking reopens what it closed, and a
    // check Chad brought back since stays open.
    const held = done && mark !== null && holds(mark)
    const at = held ? mark.at! : Date.now()
    const session =
      ref.type === 'run'
        ? setRunDone(db, ref.id, done, at) ? getRun(db, ref.id) : null
        : setMarkedDone(db, ref.id, done, at) ? getExternalSession(db, ref.id) : null
    if (!session) return null
    if (!session.nativeRef) return 0
    if (done) {
      const open = sessionCheckIds(db, session.provider, session.nativeRef, true)
      return closeChecks(db, held ? open.filter((id) => !restoredSince(db, id, at)) : open, SESSION_DONE_WHY, doneMarkBatch(ref, at))
    }
    if (was === null) return 0
    const closed = sessionCheckIds(db, session.provider, session.nativeRef, false, `AND ${closingEvent('batch_id')} = ?`, doneMarkBatch(ref, was))
    return closed.filter((id) => reopenTodo(db, id, 'for_you')).length
  })
}

/**
 * Closes the open checks whose clock started more than `maxAgeMs` before `now` (epoch ms), with the reason 'stale':
 * what a check confirms is no longer news. A check's clock (kind_at) starts when it last became a check, or was last
 * reopened (reopenTodo, or undo of its close or delete), so an undone stale close stays open for another `maxAgeMs`.
 * Yours and agent tasks never go stale. Returns how many closed.
 */
export function closeStaleChecks(db: DatabaseSync, now: number, maxAgeMs: number = CHECK_STALE_MS): number {
  const rows = stmt(
    db,
    `SELECT id FROM todos WHERE kind = 'check' AND state = 'open' AND deleted_at IS NULL AND coalesce(kind_at, created_at) < ?`,
  ).all(now - maxAgeMs) as { id: string }[]
  return closeChecks(db, rows.map((r) => r.id), 'stale')
}

/** A live todo: open and not deleted. */
const isLive = (s: Pick<Snapshot, 'state' | 'deletedAt'>): boolean => s.state === 'open' && s.deletedAt === null

/** A live check: open, not deleted, of kind check (the only todos that go stale). */
const isLiveCheck = (s: Pick<Snapshot, 'kind' | 'state' | 'deletedAt'>): boolean => s.kind === 'check' && isLive(s)

/**
 * kind_at after a change from `was` to `next`, which keeps `kindAt` otherwise: a todo that becomes a live check
 * (reopened, or its close or delete undone) starts its stale clock now.
 */
const kindAtAfter = (was: Snapshot, next: Snapshot, kindAt: number | null): number | null => (isLiveCheck(next) && !isLiveCheck(was) ? Date.now() : kindAt)

/**
 * The group a todo of `kind` coming back live keeps: `groupId`, unless that group's open todos are now of another kind
 * (its own kind's members all closed and another kind's joined), when it comes back in none: a group holds one kind.
 */
function groupFor(db: DatabaseSync, groupId: string | null, kind: TodoKind): string | null {
  if (groupId === null) return null
  const held = groupKind(db, groupId)
  return held !== null && held !== kind ? null : groupId
}

/**
 * Reopens a done or dismissed todo; a check's stale clock (kind_at) starts again, and it leaves a group that now holds
 * another kind (groupFor). Returns whether anything changed: an open one is left alone.
 */
export function reopenTodo(db: DatabaseSync, id: string, by: TodoActor): boolean {
  return transaction(db, () => {
    const row = liveRow(db, id)
    if (row.state === 'open') return false
    const was = snapshotOf(row)
    stmt(db, `UPDATE todos SET state = 'open', closed_at = NULL, closed_by = NULL, kind_at = ?, group_id = ? WHERE id = ?`).run(
      kindAtAfter(was, { ...was, state: 'open' }, row.kind_at),
      groupFor(db, row.group_id, row.kind),
      id,
    )
    record(db, id, 'reopened', by, was, null)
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
 * from the list. Appends a new event by Chad for the reversal; nothing is deleted, so a reversal can be undone too. A
 * check the reversal brings back open and live (its close or delete undone) starts its stale clock (kind_at) again.
 * A group holds one kind, so a todo goes back into a group only while its kind is the one it had there and the one the
 * group's open todos hold now; else it comes back in no group. A todo once labeled (kind_at set) stays labeled: undo
 * never sets kind_at back to NULL but takes the undo time, so the relabel pass never takes it up again.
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
      // Snapshots written before kinds or groups lack those fields.
      const before = JSON.parse(event.before) as Partial<Snapshot>
      const after = JSON.parse(event.after) as Partial<Snapshot>
      for (const key of Object.keys(before) as (keyof Snapshot)[]) if (before[key] !== after[key]) Object.assign(target, { [key]: before[key] })
      if (target.groupId !== null && target.groupId !== now.groupId) {
        const held = groupKind(db, target.groupId)
        if ((before.kind !== undefined && before.kind !== target.kind) || (held !== null && held !== target.kind)) target.groupId = null
      }
    }
    // Brought back live (its close, delete or merge undone) into a group whose open todos are now of another kind: it
    // comes back in none.
    if (isLive(target) && !isLive(now)) target.groupId = groupFor(db, target.groupId, target.kind)
    if (target.kindAt === null && now.kindAt !== null) target.kindAt = Date.now()
    if ((Object.keys(now) as (keyof Snapshot)[]).every((key) => target[key] === now[key])) return false
    target.kindAt = kindAtAfter(now, target, target.kindAt)
    stmt(db, 'UPDATE todos SET text = ?, due_on = ?, group_id = ?, kind = ?, kind_at = ?, state = ?, closed_at = ?, closed_by = ?, deleted_at = ? WHERE id = ?').run(
      target.text, target.dueOn, target.groupId, target.kind, target.kindAt, target.state, target.closedAt, target.closedBy, target.deletedAt, event.todo_id,
    )
    const kind = undoKind({ state: now.state, deleted: now.deletedAt !== null }, { state: target.state, deleted: target.deletedAt !== null })
    // Only a bring-back carries UNDO_WHY: a close's why is its reason in the Done list.
    record(db, event.todo_id, kind, 'chad', now, null, kind === 'edited' || kind === 'reopened' ? UNDO_WHY : null)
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

// Only tasks sourced from this conversation or sent to it. Each arm uses its own index.
export function reminderTasks(db: DatabaseSync, provider: Provider, ref: string) {
  return stmt(db, `SELECT id, text FROM todos WHERE source_provider = ? AND source_ref = ? AND state = 'open' AND deleted_at IS NULL
    UNION SELECT t.id, t.text FROM runs r CROSS JOIN todos t ON t.run_id = r.id
    WHERE r.provider = ? AND r.native_ref = ? AND t.state = 'open' AND t.deleted_at IS NULL`
  ).all(provider, ref, provider, ref) as { id: string; text: string }[]
}

/** The session a todo came from, for opening it in its app: provider, native ref and the desktop id; null when it has none. */
export function todoSource(db: DatabaseSync, id: string): { provider: Provider; nativeRef: string; desktopSessionId: string | null } | null {
  const row = sourcedRow(db, id)
  return row.source_provider && row.source_ref
    ? { provider: row.source_provider, nativeRef: row.source_ref, desktopSessionId: row.source_desktop_id }
    : null
}
