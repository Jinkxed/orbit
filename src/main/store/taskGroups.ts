import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { checkGroupLabel } from '../../shared/board'
import { errorMessage } from '../../shared/errors'
import { trimmedText } from '../../shared/guards'
import type { Provider, ScreenVerdict, TaskGroup, TaskScreen, TodoActor, TodoKind } from '../../shared/types'
import { renameGroup } from './board'
import { iso, stmt, transaction } from './sqlite'
import { defaultsReadFailed, folderListJson, GROUP_FOLDERS_DAMAGED, parseFolderList, readFolderList } from '../../shared/extraFolders'
import { getSetting } from './settings'
import { groupKindSql, undoEvent, updateTodo } from './todos'

/** A live task group as read, its Home group joined in only while that is live. */
interface TaskGroupRow {
  id: string
  name: string
  folder: string | null
  extra_folders: string | null
  created_by: TaskGroup['createdBy']
  created_at: number
  live_board_group_id: string | null
  open_count: number
  sent_count: number
  kind: TodoKind | null
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000
const MONTH_MS = 30 * 24 * 60 * 60 * 1000
/** The most screened-out tasks the Tasks session is shown (recentScreenedOut). */
const SCREENED_OUT_MAX = 10

/**
 * The live task groups, each with its Home group only while that is not dissolved, its open tasks counted and their
 * kind, and its tasks ever sent (open or closed, not deleted), less those whose session failed (they count as unsent).
 */
const LIVE_GROUPS = `SELECT g.id, g.name, g.folder, g.extra_folders, g.created_by, g.created_at, b.id AS live_board_group_id,
    (SELECT count(*) FROM todos t WHERE t.group_id = g.id AND t.state = 'open' AND t.deleted_at IS NULL) AS open_count,
    (SELECT count(*) FROM todos t WHERE t.group_id = g.id AND t.sent_at IS NOT NULL AND t.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = t.run_id AND r.status = 'failed')) AS sent_count,
    ${groupKindSql('g.id')} AS kind
  FROM task_groups g LEFT JOIN board_groups b ON b.id = g.board_group_id AND b.dissolved_at IS NULL
  WHERE g.deleted_at IS NULL`

/** The JSON setting holding the extra folders every Tasks send starts with: a group with no list of its own starts on it. */
export const TASKS_EXTRA_FOLDERS_KEY = 'tasks.extraFolders'

/** The Tasks default extra folders (TASKS_EXTRA_FOLDERS_KEY), none when unset; throws when the saved value does not read. */
export const taskExtraFolderDefaults = (db: DatabaseSync): string[] =>
  parseFolderList(getSetting(db, TASKS_EXTRA_FOLDERS_KEY), 'The saved Tasks extra folders could not be read')

/**
 * A group's extra folders: its own list once saved (even emptied), else the Tasks defaults. One that does not read is the
 * group's error, never none and never thrown, so the group still lists and a new list can replace it.
 */
function groupExtraFolders(db: DatabaseSync, r: TaskGroupRow): Pick<TaskGroup, 'extraFolders' | 'extraFoldersError'> {
  if (r.extra_folders !== null) {
    const own = readFolderList(r.extra_folders)
    return own === null ? { extraFolders: [], extraFoldersError: GROUP_FOLDERS_DAMAGED } : { extraFolders: own }
  }
  try {
    return { extraFolders: taskExtraFolderDefaults(db) }
  } catch (err) {
    return { extraFolders: [], extraFoldersError: defaultsReadFailed(errorMessage(err)) }
  }
}

const toTaskGroup = (db: DatabaseSync, r: TaskGroupRow): TaskGroup => ({
  id: r.id,
  name: r.name,
  folder: r.folder,
  ...groupExtraFolders(db, r),
  createdBy: r.created_by,
  createdAt: iso(r.created_at)!,
  boardGroupId: r.live_board_group_id,
  openCount: r.open_count,
  sentCount: r.sent_count,
  kind: r.kind,
})

/** The live (not dissolved) task group, or a thrown error naming it. */
export function getTaskGroup(db: DatabaseSync, id: string): TaskGroup {
  const row = stmt(db, `${LIVE_GROUPS} AND g.id = ?`).get(id) as unknown as TaskGroupRow | undefined
  if (!row) throw new Error(`Unknown task group ${id}`)
  return toTaskGroup(db, row)
}

/** The live task groups, oldest first. */
export function listTaskGroups(db: DatabaseSync): TaskGroup[] {
  return (stmt(db, `${LIVE_GROUPS} ORDER BY g.created_at, g.rowid`).all() as unknown as TaskGroupRow[]).map((r) => toTaskGroup(db, r))
}

/**
 * Adds a task group and moves the live todos `todoIds` into it, as one change (an unknown todo, or todos of more than one
 * kind, refuse it all). Its
 * name is trimmed and 1 to GROUP_LABEL_MAX characters; `batchId` lets undoBatch remove it and undo the moves.
 */
export function createTaskGroup(
  db: DatabaseSync,
  input: { name: string; folder?: string | null; by: TaskGroup['createdBy']; todoIds?: string[]; batchId?: string | null },
): TaskGroup {
  const name = checkGroupLabel(input.name)
  const id = randomUUID()
  const batchId = input.batchId ?? null
  return transaction(db, () => {
    stmt(db, 'INSERT INTO task_groups (id, name, folder, created_by, created_at, batch_id) VALUES (?, ?, ?, ?, ?, ?)').run(
      id,
      name,
      trimmedText(input.folder),
      input.by,
      Date.now(),
      batchId,
    )
    // The moves are Chad's: he made the group, or pressed Group similar.
    for (const todoId of input.todoIds ?? []) moveTodo(db, todoId, id, 'chad', batchId)
    return getTaskGroup(db, id)
  })
}

/** Renames a live task group, and its Home group with it while that one is live. */
export function renameTaskGroup(db: DatabaseSync, id: string, name: string): void {
  const label = checkGroupLabel(name)
  transaction(db, () => {
    const { boardGroupId } = getTaskGroup(db, id)
    stmt(db, 'UPDATE task_groups SET name = ? WHERE id = ?').run(label, id)
    if (boardGroupId) renameGroup(db, boardGroupId, label)
  })
}

/** Sets (or clears, with null) where a live task group's tasks with no usable source folder run. */
export function setTaskGroupFolder(db: DatabaseSync, id: string, folder: string | null): void {
  transaction(db, () => {
    getTaskGroup(db, id)
    stmt(db, 'UPDATE task_groups SET folder = ? WHERE id = ?').run(trimmedText(folder), id)
  })
}

/** Replaces a live task group's extra folders (already validated). An emptied list is kept as `[]`: the group decided on none. */
export function setTaskGroupExtraFolders(db: DatabaseSync, groupId: string, folders: string[]): void {
  transaction(db, () => {
    getTaskGroup(db, groupId)
    stmt(db, 'UPDATE task_groups SET extra_folders = ? WHERE id = ?').run(folderListJson(folders), groupId)
  })
}

/** Records the Home group a live task group's latest send made or joined (null when none). */
export function setBoardGroup(db: DatabaseSync, taskGroupId: string, boardGroupId: string | null): void {
  transaction(db, () => {
    getTaskGroup(db, taskGroupId)
    stmt(db, 'UPDATE task_groups SET board_group_id = ? WHERE id = ?').run(boardGroupId, taskGroupId)
  })
}

/**
 * Dissolves a live task group (soft delete) and moves each of its tasks to no group, all under one new batch id, which
 * it returns: undoBatch on it brings the group and its tasks back.
 */
export function dissolveTaskGroup(db: DatabaseSync, id: string, by: TodoActor): string {
  const batchId = randomUUID()
  transaction(db, () => {
    getTaskGroup(db, id)
    const members = stmt(db, 'SELECT id FROM todos WHERE group_id = ? AND deleted_at IS NULL ORDER BY rowid').all(id) as { id: string }[]
    for (const m of members) updateTodo(db, m.id, { groupId: null }, by, batchId)
    stmt(db, 'UPDATE task_groups SET deleted_at = ?, dissolved_batch_id = ? WHERE id = ?').run(Date.now(), batchId, id)
  })
  return batchId
}

/**
 * Moves a live todo into a live task group, or out of any with null. A group holds one kind: a todo whose kind differs
 * from the group's open members' is refused (updateTodo). Returns whether anything changed.
 */
export function moveTodo(db: DatabaseSync, todoId: string, groupId: string | null, by: TodoActor, batchId?: string | null): boolean {
  return updateTodo(db, todoId, { groupId }, by, batchId)
}

/** Whether the event moved its todo between groups and the todo has since left where it put it (a later move). */
function movedSince(db: DatabaseSync, e: { todo_id: string; before: string | null; after: string }): boolean {
  if (e.before === null) return false
  const before = JSON.parse(e.before) as { groupId?: string | null }
  const after = JSON.parse(e.after) as { groupId?: string | null }
  if (before.groupId === after.groupId) return false
  const now = stmt(db, 'SELECT group_id FROM todos WHERE id = ?').get(e.todo_id) as { group_id: string | null } | undefined
  return (now?.group_id ?? null) !== (after.groupId ?? null)
}

/**
 * Reverses a batch: groups it dissolved are live again, every todo event in it is undone newest first (each undo
 * appends its own event), and groups it created are dissolved once no live todo is left in them. A move is reversed
 * only while its todo is still where the batch put it: one Chad moved since stays where he put it, and so does a group
 * he moved a task into since. Returns whether anything changed.
 */
export function undoBatch(db: DatabaseSync, batchId: string): boolean {
  return transaction(db, () => {
    let changed = stmt(db, 'UPDATE task_groups SET deleted_at = NULL, dissolved_batch_id = NULL WHERE dissolved_batch_id = ? AND deleted_at IS NOT NULL').run(batchId).changes > 0
    const events = stmt(db, 'SELECT id, todo_id, before, after FROM todo_events WHERE batch_id = ? ORDER BY rowid DESC').all(batchId) as {
      id: string
      todo_id: string
      before: string | null
      after: string
    }[]
    for (const e of events) if (!movedSince(db, e) && undoEvent(db, e.id)) changed = true
    const emptied = stmt(
      db,
      `UPDATE task_groups SET deleted_at = ? WHERE batch_id = ? AND deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM todos t WHERE t.group_id = task_groups.id AND t.deleted_at IS NULL)`,
    ).run(Date.now(), batchId)
    if (emptied.changes > 0) changed = true
    return changed
  })
}

/** Throws naming the todo unless it exists (deleted or not). */
function knownTodo(db: DatabaseSync, todoId: string): void {
  if (!stmt(db, 'SELECT 1 FROM todos WHERE id = ?').get(todoId)) throw new Error(`Unknown todo ${todoId}`)
}

/** Appends one screen of a task, judging its `text` as it was sent to the screen, and returns it. */
export function recordScreen(
  db: DatabaseSync,
  todoId: string,
  s: { text: string; verdict: ScreenVerdict; reason: string; rewrite: string | null; backend: string; model: string },
): TaskScreen {
  knownTodo(db, todoId)
  const id = randomUUID()
  const at = Date.now()
  stmt(db, 'INSERT INTO task_screens (id, todo_id, text, verdict, reason, rewrite, backend, model, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    todoId,
    s.text,
    s.verdict,
    s.reason,
    s.rewrite,
    s.backend,
    s.model,
    at,
  )
  return { id, verdict: s.verdict, reason: s.reason, rewrite: s.rewrite, at: iso(at)! }
}

/**
 * Appends one send decision for a task: `sent` with the run it started (also kept on the todo with its time), or
 * `held`. `screenId` is the screen Chad saw, or null.
 */
export function recordSend(db: DatabaseSync, todoId: string, decision: 'sent' | 'held', runId: string | null, screenId: string | null): void {
  if (decision === 'sent' && !runId) throw new Error('A sent task needs its run')
  transaction(db, () => {
    knownTodo(db, todoId)
    const at = Date.now()
    stmt(db, 'INSERT INTO task_sends (id, todo_id, screen_id, decision, run_id, at) VALUES (?, ?, ?, ?, ?, ?)').run(randomUUID(), todoId, screenId, decision, runId, at)
    if (decision === 'sent') stmt(db, 'UPDATE todos SET run_id = ?, sent_at = ? WHERE id = ?').run(runId, at, todoId)
  })
}

/**
 * Of the tasks first screened in the 7 days before `now` (epoch ms), how many were first judged ready. Reads only the
 * week's screens (idx_task_screens_at), each kept when no earlier screen of its task exists (idx_task_screens_todo).
 */
export function passRate(db: DatabaseSync, now: number): { ready: number; screened: number } {
  const row = stmt(
    db,
    `SELECT count(*) AS screened, coalesce(sum(s.verdict = 'ready'), 0) AS ready
     FROM task_screens s
     WHERE s.at >= ? AND NOT EXISTS (SELECT 1 FROM task_screens e WHERE e.todo_id = s.todo_id AND e.rowid < s.rowid)`,
  ).get(now - WEEK_MS) as { screened: number; ready: number }
  return { ready: row.ready, screened: row.screened }
}

/** A task an independent check judged not worth sending, as the Tasks session sees it. */
export interface ScreenedOut {
  text: string
  verdict: ScreenVerdict
  reason: string
}

/**
 * The newest tasks (at most `limit`) whose latest screen, in the 30 days before `now` (epoch ms), judged them anything
 * but ready, newest screen first, each with the text that screen judged. A task screened again as ready, or whose text
 * changed after its screen, is left out (the verdict no longer speaks for its words); a closed or deleted task stays,
 * since its verdict still teaches.
 */
export function recentScreenedOut(db: DatabaseSync, now: number, limit = SCREENED_OUT_MAX): ScreenedOut[] {
  return stmt(
    db,
    `SELECT s.text, s.verdict, s.reason
     FROM task_screens s JOIN todos t ON t.id = s.todo_id
     WHERE s.rowid = (SELECT max(rowid) FROM task_screens WHERE todo_id = s.todo_id)
       AND s.verdict != 'ready' AND s.text = t.text AND s.at >= ?
     ORDER BY s.at DESC, s.rowid DESC
     LIMIT ?`,
  ).all(now - MONTH_MS, limit) as unknown as ScreenedOut[]
}

/** The open todos sent as the Orbit run on this provider's session `nativeRef`, oldest first. */
export function tasksForRef(db: DatabaseSync, provider: Provider, nativeRef: string): string[] {
  const rows = stmt(
    db,
    `SELECT t.id FROM todos t JOIN runs r ON r.id = t.run_id
     WHERE r.provider = ? AND r.native_ref = ? AND t.state = 'open' AND t.deleted_at IS NULL
     ORDER BY t.rowid`,
  ).all(provider, nativeRef) as { id: string }[]
  return rows.map((r) => r.id)
}

/**
 * The live task group of the todo most recently sent as the Orbit run on this provider's session `nativeRef`, or null:
 * where a follow-up that session produces belongs. The sent todo may since be closed; a dissolved group is none.
 */
export function sentGroupForRef(db: DatabaseSync, provider: Provider, nativeRef: string): string | null {
  const row = stmt(
    db,
    `SELECT g.id FROM todos t JOIN runs r ON r.id = t.run_id JOIN task_groups g ON g.id = t.group_id AND g.deleted_at IS NULL
     WHERE r.provider = ? AND r.native_ref = ? AND t.deleted_at IS NULL
     ORDER BY t.sent_at DESC, t.rowid DESC LIMIT 1`,
  ).get(provider, nativeRef) as { id: string } | undefined
  return row?.id ?? null
}
