/**
 * The Shifts store (docs/superpowers/specs/2026-12-10-shifts-simplify-design.md): groups (the built-in Night shift and
 * custom ones), the items queued in them or in none (Queued), and the runs a started group becomes. Every write the
 * runner makes to an item of a run goes through a compare-and-set on its phase (setPhase), so a stop, a turn end and a
 * check that race act once.
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { delegationRunKey } from '../../shared/delegation'
import { getSetting } from './settings'
import {
  ACTIVE_PHASES,
  NIGHT_GROUP_ID,
  PHASE_WORDS,
  SETTLED_PHASES,
  type NewShiftItem,
  type ShiftChanges,
  type ShiftCheck,
  type ShiftCheckResult,
  type ShiftGroup,
  type ShiftGroupKind,
  type ShiftItem,
  type ShiftItemPatch,
  type ShiftItemPhase,
  type ShiftLink,
  type ShiftRun,
  type ShiftRunItem,
  type ShiftsState,
} from '../../shared/shifts'
import { isInside, realOrResolved } from '../paths'
import { ACTIVE_STATUSES } from '../../shared/status'
import { afterCommit, groupBy, iso, sqlList, stmt, transaction } from './sqlite'
import { RUN_SESSION_JOIN } from './external'
import { RUN_WAITS_ON_YOU_SQL } from './runs'

/** Finished runs the Shifts page lists under Past, newest first. */
const PAST_RUNS = 30
/** How long a finished run still links its sessions' cards. */
const LINKED_FOR_MS = 30 * 86_400_000

/** Why an item cannot be edited, moved or removed: it is in a run. */
export const ALREADY_RUNNING = 'It is already running'
/** Why an item or a group cannot be found (removed, or a custom group emptied or started). */
const ITEM_GONE = 'That item is gone'
const GROUP_GONE = 'That group is gone'
/** Why starting a group is refused: it holds no item. */
export const nothingToRun = (groupName: string): string => `Nothing to run in ${groupName}`

interface GroupRow {
  id: string
  name: string
  kind: ShiftGroupKind
}

interface ItemRow {
  id: string
  task: string
  folder: string
  model: string | null
  effort: string | null
  check_command: string
  delegation: string | null
  source_run_id: string | null
  group_id: string | null
  shift_run_id: string | null
  position: number
  removed_at: number | null
  phase: string | null
  phase_detail: string | null
  run_id: string | null
  workspace: string | null
  branch: string | null
  base_commit: string | null
  check_result: string | null
  check_detail: string | null
  changes: string | null
  summary: string | null
  repairs: number
  /** SHOWN_PHASE_SQL, where a read selects it. */
  shown_phase?: string | null
}

interface RunRow {
  id: string
  name: string
  started_at: number
  stop_starting_at: number | null
  finished_at: number | null
  stopped_at: number | null
}

/** An item as the runner reads it: its row, with its run's cutoff and stop when it is in one. */
export interface ShiftItemRow {
  id: string
  task: string
  folder: string
  model: string | null
  effort: string | null
  check: string
  delegation: string | null
  sourceRunId: string | null
  shiftRunId: string | null
  phase: ShiftItemPhase | null
  phaseDetail: string | null
  runId: string | null
  workspace: string | null
  branch: string | null
  baseCommit: string | null
  repairs: number
  /** Its run's cutoff (epoch ms); null with none, or when it is in no run. */
  stopStartingAt: number | null
  /** Its run was stopped. */
  stopped: boolean
  /** Its run finished (every item settled, or it was stopped). */
  finished: boolean
}

const ITEM_SELECT = 'SELECT * FROM shift_items i'

/**
 * An item's phase as shown: one done whose session waits on you in text shows as needing you, by the rule its session's
 * card on Home uses (shared/status waitsOnYou: judged to end on a question, and no turn running or failed since). That
 * judgment is the housekeeper's and lands seconds after the turn (or never, with housekeeping off), often after the run
 * finished, so it is read, never stored: the runner counts the item settled either way.
 */
const SHOWN_PHASE_SQL = `CASE WHEN i.phase = 'done' AND EXISTS (SELECT 1 FROM runs r LEFT JOIN external_sessions es ON ${RUN_SESSION_JOIN}
    WHERE r.id = i.run_id AND ${RUN_WAITS_ON_YOU_SQL} AND r.status NOT IN (${sqlList([...ACTIVE_STATUSES, 'failed'])}))
  THEN 'needs_you' ELSE i.phase END`

const toItem = (r: ItemRow): ShiftItem => ({
  id: r.id,
  task: r.task,
  folder: r.folder,
  model: r.model,
  effort: r.effort,
  check: r.check_command,
  groupId: r.group_id,
})

/** The newest check run: an item in a run is never edited, so its command is the one that ran. */
const toCheck = (r: ItemRow): ShiftCheck | null =>
  r.check_result === null ? null : { command: r.check_command, result: r.check_result as ShiftCheckResult, detail: r.check_detail }

const toRunItem = (r: ItemRow): ShiftRunItem => ({
  id: r.id,
  task: r.task,
  folder: r.folder,
  model: r.model,
  effort: r.effort,
  phase: (r.shown_phase ?? r.phase) as ShiftItemPhase,
  phaseDetail: r.phase_detail,
  runId: r.run_id,
  check: toCheck(r),
  changes: r.changes === null ? null : (JSON.parse(r.changes) as ShiftChanges),
  summary: r.summary,
})

const toRun = (r: RunRow, items: ShiftRunItem[]): ShiftRun => ({
  id: r.id,
  name: r.name,
  startedAt: iso(r.started_at)!,
  stopped: r.stopped_at !== null,
  items,
})

/** `json_each(?)` over a JSON list of ids: one prepared statement whatever the list's size. */
const IDS = 'SELECT value FROM json_each(?)'

// Keep failures in the companion's bounded brief before other items that need attention.
const BRIEF_PRIORITY = `CASE
  WHEN shown_phase IN ('failed', 'check_failed') THEN 0
  WHEN shown_phase IN ('needs_you', 'not_started') THEN 1
  ELSE 2 END`

/** Run rows in item position order, with priority items first when the list is capped. */
function runsOf(db: DatabaseSync, rows: RunRow[], itemLimit?: number): ShiftRun[] {
  if (rows.length === 0) return []
  const ids = JSON.stringify(rows.map(row => row.id))
  const select = `SELECT i.*, ${SHOWN_PHASE_SQL} AS shown_phase FROM shift_items i WHERE i.shift_run_id IN (${IDS})`
  // Rank once per shift. Keep the full desktop read in its original position order.
  const result = itemLimit === undefined ? stmt(db, `${select} ORDER BY i.position`).all(ids)
    : stmt(db, `WITH ranked AS (
        SELECT *, row_number() OVER (PARTITION BY shift_run_id ORDER BY ${BRIEF_PRIORITY}, position) AS priority
        FROM (${select})
      ) SELECT * FROM ranked WHERE priority <= ? ORDER BY priority`).all(ids, itemLimit)
  const items = groupBy(result as unknown as ItemRow[], item => item.shift_run_id!)
  return rows.map((r) => toRun(r, (items.get(r.id) ?? []).map(toRunItem)))
}

export function recentShiftRuns(db: DatabaseSync, limit: number, itemLimit: number) {
  const rows = stmt(db, `SELECT * FROM shift_runs
    ORDER BY finished_at IS NOT NULL, started_at DESC, rowid DESC LIMIT ?`).all(limit) as unknown as RunRow[]
  return runsOf(db, rows, itemLimit).map((run, index) => ({ run, active: rows[index]!.finished_at === null }))
}

/** Everything the Shifts page shows, in one read. */
export function shiftsState(db: DatabaseSync): ShiftsState {
  const groups = stmt(db, "SELECT id, name, kind FROM shift_groups ORDER BY kind = 'night' DESC, created_at, rowid").all() as unknown as GroupRow[]
  const waiting = stmt(db, `${ITEM_SELECT} WHERE i.removed_at IS NULL AND i.shift_run_id IS NULL ORDER BY i.position`).all() as unknown as ItemRow[]
  const byGroup = groupBy(
    waiting.filter((i) => i.group_id !== null),
    (i) => i.group_id!,
  )
  const active = stmt(db, 'SELECT * FROM shift_runs WHERE finished_at IS NULL ORDER BY started_at DESC, rowid DESC').all() as unknown as RunRow[]
  const past = stmt(db, 'SELECT * FROM shift_runs WHERE finished_at IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT ?').all(PAST_RUNS) as unknown as RunRow[]
  return {
    groups: groups.map((g) => ({ id: g.id, name: g.name, kind: g.kind, items: (byGroup.get(g.id) ?? []).map(toItem) })),
    queued: waiting.filter((i) => i.group_id === null).map(toItem),
    active: runsOf(db, active),
    past: runsOf(db, past),
  }
}

/** One run by its id, recent or not; null when there is none. */
export function getRun(db: DatabaseSync, id: string): ShiftRun | null {
  const row = stmt(db, 'SELECT * FROM shift_runs WHERE id = ?').get(id) as unknown as RunRow | undefined
  return row ? runsOf(db, [row])[0]! : null
}

const groupRow = (db: DatabaseSync, id: string): GroupRow | undefined => stmt(db, 'SELECT id, name, kind FROM shift_groups WHERE id = ?').get(id) as unknown as GroupRow | undefined

/** The next free position: after every item, so a group's newest item is its last. */
const nextPosition = (db: DatabaseSync): number => (stmt(db, 'SELECT coalesce(max(position), -1) + 1 AS n FROM shift_items').get() as { n: number }).n

/** A live item not in a run, or why not. */
function waitingItem(db: DatabaseSync, itemId: string): ItemRow {
  const row = stmt(db, 'SELECT * FROM shift_items WHERE id = ? AND removed_at IS NULL').get(itemId) as unknown as ItemRow | undefined
  if (!row) throw new Error(ITEM_GONE)
  if (row.shift_run_id !== null) throw new Error(ALREADY_RUNNING)
  return row
}

/** Removes a custom group with no live item left in it (an empty one goes away); Night shift always stays. */
function dropIfEmpty(db: DatabaseSync, groupId: string | null): void {
  if (groupId === null || groupId === NIGHT_GROUP_ID) return
  const left = stmt(db, 'SELECT 1 FROM shift_items WHERE group_id = ? AND removed_at IS NULL LIMIT 1').get(groupId)
  if (left) return
  // A removed item keeps its row, not its group: the group's row can then go.
  stmt(db, 'UPDATE shift_items SET group_id = NULL WHERE group_id = ?').run(groupId)
  stmt(db, "DELETE FROM shift_groups WHERE id = ? AND kind = 'custom'").run(groupId)
}

/** A group an item can go to: Night shift, or a custom group that is there; null is Queued. */
function assertGroup(db: DatabaseSync, groupId: string | null): void {
  if (groupId !== null && !groupRow(db, groupId)) throw new Error(GROUP_GONE)
}

/** Adds an item, last in its group (or Queued for `groupId` null). */
export function addItem(db: DatabaseSync, input: NewShiftItem): ShiftItem {
  return transaction(db, () => {
    assertGroup(db, input.groupId)
    const id = randomUUID()
    const delegation = input.delegation ?? (input.sourceRunId ? getSetting(db, delegationRunKey(input.sourceRunId)) : null)
    stmt(
      db,
      `INSERT INTO shift_items (id, task, folder, model, effort, check_command, source_run_id, group_id, position, delegation)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.task, input.folder, input.model, input.effort, input.check, input.sourceRunId, input.groupId, nextPosition(db), delegation)
    return toItem(stmt(db, `${ITEM_SELECT} WHERE i.id = ?`).get(id) as unknown as ItemRow)
  })
}

/** Edits an item still waiting in a group or Queued. */
export function updateItem(db: DatabaseSync, itemId: string, patch: ShiftItemPatch): void {
  transaction(db, () => {
    const row = waitingItem(db, itemId)
    stmt(db, 'UPDATE shift_items SET task = ?, folder = ?, model = ?, effort = ?, check_command = ? WHERE id = ?').run(
      patch.task ?? row.task,
      patch.folder ?? row.folder,
      patch.model === undefined ? row.model : patch.model,
      patch.effort === undefined ? row.effort : patch.effort,
      patch.check ?? row.check_command,
      itemId,
    )
  })
}

/** Takes an item out for good (its row stays, removed); an empty custom group it leaves goes away. */
export function removeItem(db: DatabaseSync, itemId: string, now = Date.now()): void {
  transaction(db, () => {
    const row = waitingItem(db, itemId)
    stmt(db, 'UPDATE shift_items SET removed_at = ? WHERE id = ?').run(now, itemId)
    dropIfEmpty(db, row.group_id)
  })
}

/** Moves an item to the end of a group, or to Queued (null); an empty custom group it leaves goes away. */
export function moveItem(db: DatabaseSync, itemId: string, groupId: string | null): void {
  transaction(db, () => {
    const row = waitingItem(db, itemId)
    if (row.group_id === groupId) return
    assertGroup(db, groupId)
    stmt(db, 'UPDATE shift_items SET group_id = ?, position = ? WHERE id = ?').run(groupId, nextPosition(db), itemId)
    dropIfEmpty(db, row.group_id)
  })
}

/** Makes a custom group of items, in the order given; the groups they leave go away once empty. */
export function groupItems(db: DatabaseSync, name: string, itemIds: string[], now = Date.now()): ShiftGroup {
  return transaction(db, () => {
    if (itemIds.length === 0) throw new Error('A group needs at least one item')
    const rows = itemIds.map((id) => waitingItem(db, id))
    const group: ShiftGroup = { id: randomUUID(), name, kind: 'custom' }
    stmt(db, "INSERT INTO shift_groups (id, name, kind, created_at) VALUES (?, ?, 'custom', ?)").run(group.id, name, now)
    for (const row of rows) stmt(db, 'UPDATE shift_items SET group_id = ?, position = ? WHERE id = ?').run(group.id, nextPosition(db), row.id)
    for (const left of new Set(rows.map((r) => r.group_id))) dropIfEmpty(db, left)
    return group
  })
}

/** Renames a custom group; Night shift keeps its name. */
export function renameGroup(db: DatabaseSync, groupId: string, name: string): void {
  const group = groupRow(db, groupId)
  if (!group) throw new Error(GROUP_GONE)
  if (group.kind === 'night') throw new Error('Night shift keeps its name')
  stmt(db, 'UPDATE shift_groups SET name = ? WHERE id = ?').run(name, groupId)
}

/**
 * Starts a group: its live items move into a new run in their order, each waiting, and no item starts after
 * `stopStartingAt` (null for no cutoff). Night shift stays, empty; a custom group goes away. Refused, saying why, when
 * the group has nothing in it (a double click), so nothing runs twice.
 */
export function createRun(db: DatabaseSync, groupId: string, stopStartingAt: number | null, now = Date.now()): ShiftRun {
  return transaction(db, () => {
    const group = groupRow(db, groupId)
    if (!group) throw new Error(GROUP_GONE)
    const items = stmt(db, 'SELECT id FROM shift_items WHERE group_id = ? AND removed_at IS NULL AND shift_run_id IS NULL').all(groupId) as { id: string }[]
    if (items.length === 0) throw new Error(nothingToRun(group.name))
    const id = randomUUID()
    stmt(db, 'INSERT INTO shift_runs (id, name, started_at, stop_starting_at) VALUES (?, ?, ?, ?)').run(id, group.name, now, stopStartingAt)
    stmt(db, "UPDATE shift_items SET shift_run_id = ?, group_id = NULL, phase = 'waiting' WHERE group_id = ? AND removed_at IS NULL AND shift_run_id IS NULL").run(id, groupId)
    dropIfEmpty(db, groupId)
    return getRun(db, id)!
  })
}

const toItemRow = (r: ItemRow & { stop_starting_at: number | null; stopped_at: number | null; finished_at: number | null }): ShiftItemRow => ({
  id: r.id,
  task: r.task,
  folder: r.folder,
  model: r.model,
  effort: r.effort,
  check: r.check_command,
  delegation: r.delegation,
  sourceRunId: r.source_run_id,
  shiftRunId: r.shift_run_id,
  phase: r.phase as ShiftItemPhase | null,
  phaseDetail: r.phase_detail,
  runId: r.run_id,
  workspace: r.workspace,
  branch: r.branch,
  baseCommit: r.base_commit,
  repairs: r.repairs,
  stopStartingAt: r.stop_starting_at,
  stopped: r.stopped_at !== null,
  finished: r.finished_at !== null,
})

const RUN_ITEM_COLUMNS = 'i.*, s.stop_starting_at, s.stopped_at, s.finished_at'
const RUN_ITEM_SELECT = `SELECT ${RUN_ITEM_COLUMNS} FROM shift_items i JOIN shift_runs s ON s.id = i.shift_run_id`

/**
 * Every item of a run not finished yet, in its run's start order, then position: what the runner advances. Reconciliation
 * goes from the open runs (their partial index) to their items, never across every item
 * ever made: CROSS JOIN keeps that order.
 */
export function runItems(db: DatabaseSync): ShiftItemRow[] {
  return (
    stmt(
      db,
      `SELECT ${RUN_ITEM_COLUMNS} FROM shift_runs s CROSS JOIN shift_items i ON i.shift_run_id = s.id
       WHERE s.finished_at IS NULL ORDER BY s.started_at, s.rowid, i.position`,
    ).all() as unknown as Parameters<typeof toItemRow>[0][]
  ).map(toItemRow)
}

/** One item of a run, by its id; null for an item in no run. */
export function runItem(db: DatabaseSync, itemId: string): ShiftItemRow | null {
  const row = stmt(db, `${RUN_ITEM_SELECT} WHERE i.id = ?`).get(itemId) as unknown as Parameters<typeof toItemRow>[0] | undefined
  return row ? toItemRow(row) : null
}

// A new lead turn may change the delegation budget while an earlier worker is still writing in this workspace.
export function activeShiftWorkers(db: DatabaseSync, leadIds: string[]): Map<string, string[]> {
  const result = new Map<string, string[]>()
  const rows = stmt(db, `SELECT w.lead_id, w.run_id FROM delegation_workers w JOIN runs r ON r.id = w.run_id
    WHERE w.lead_id IN (${IDS}) AND r.status IN (${sqlList(ACTIVE_STATUSES)})`).all(JSON.stringify(leadIds))
  for (const { lead_id, run_id } of rows) {
    const id = String(lead_id)
    if (!result.has(id)) result.set(id, [])
    result.get(id)!.push(String(run_id))
  }
  return result
}

export function shiftWorkerIds(db: DatabaseSync, leadId: string): string[] {
  return stmt(db, 'SELECT run_id FROM delegation_workers WHERE lead_id = ?').all(leadId).map((r) => String(r.run_id))
}

// Membership only, including past shifts that can still receive an answer. Phases always come from the store.
const leads = new WeakMap<DatabaseSync, Map<string, string>>()

export function shiftLeads(db: DatabaseSync): ReadonlyMap<string, string> {
  let index = leads.get(db)
  if (!index) {
    const rows = stmt(db, `SELECT i.run_id AS lead, w.run_id AS worker FROM shift_items i
      LEFT JOIN delegation_workers w ON w.lead_id = i.run_id WHERE i.run_id IS NOT NULL`).all()
    index = new Map()
    for (const { lead, worker } of rows) {
      index.set(String(lead), String(lead))
      if (worker) index.set(String(worker), String(lead))
    }
    leads.set(db, index)
  }
  return index
}

export function noteShiftWorker(db: DatabaseSync, lead: string, worker: string): void {
  afterCommit(db, () => {
    const index = leads.get(db)
    if (index?.has(lead)) index.set(worker, lead)
  })
}

const SHIFT_LEAD = 'coalesce((SELECT lead_id FROM delegation_workers WHERE run_id = ?), ?)'

/** Include an assigned item even before it has a shift run. */
export function inShift(db: DatabaseSync, runId: string): boolean {
  return !!stmt(db, `SELECT 1 FROM shift_items WHERE run_id = ${SHIFT_LEAD}`).get(runId, runId)
}

/** The item whose lead or delegated worker is `runId`; null for any other run. */
export function itemByRun(db: DatabaseSync, runId: string): ShiftItemRow | null {
  const row = stmt(db, `${RUN_ITEM_SELECT} WHERE i.run_id = ${SHIFT_LEAD}`).get(runId, runId) as unknown as Parameters<typeof toItemRow>[0] | undefined
  return row ? toItemRow(row) : null
}

const SETTLED_SQL = sqlList([...SETTLED_PHASES])
const ACTIVE_SQL = sqlList([...ACTIVE_PHASES])

/**
 * Moves an item to `to` only when it is in one of `from` now (compare-and-set): a stop, a turn end and a check race
 * through here, and the loser learns it lost (false) instead of acting twice.
 */
export function setPhase(db: DatabaseSync, itemId: string, from: readonly ShiftItemPhase[], to: ShiftItemPhase, detail: string | null): boolean {
  return stmt(db, `UPDATE shift_items SET phase = ?, phase_detail = ? WHERE id = ? AND phase IN (${IDS})`).run(to, detail, itemId, JSON.stringify(from)).changes === 1
}

/**
 * Moves a working or answered item to checking, and opens its run again when it had finished (the item was answered
 * after its run settled), so that check is stopped, counted in the slots and recovered as any other. False when the
 * item was in neither phase.
 */
export function startChecking(db: DatabaseSync, itemId: string): boolean {
  return transaction(db, () => {
    if (!setPhase(db, itemId, ['working', 'needs_you'], 'checking', null)) return false
    stmt(db, 'UPDATE shift_runs SET finished_at = NULL WHERE id = (SELECT shift_run_id FROM shift_items WHERE id = ?)').run(itemId)
    return true
  })
}

/** Records the item's session (its run), written with that run. */
export function setSession(db: DatabaseSync, itemId: string, runId: string): void {
  stmt(db, 'UPDATE shift_items SET run_id = ? WHERE id = ?').run(runId, itemId)
  afterCommit(db, () => leads.get(db)?.set(runId, runId))
}

/** Records where the item's session works: its worktree, branch and base commit, or its folder (no branch or base). */
export function setWorkspace(db: DatabaseSync, itemId: string, ws: { workspace: string; branch: string | null; baseCommit: string | null; commonDir: string | null }): void {
  stmt(db, 'UPDATE shift_items SET workspace = ?, branch = ?, base_commit = ?, common_dir = ? WHERE id = ?').run(ws.workspace, ws.branch, ws.baseCommit, ws.commonDir, itemId)
}

/** Records the newest run of the item's check (its command is the item's own). */
export function recordCheck(db: DatabaseSync, itemId: string, check: Omit<ShiftCheck, 'command'>): void {
  stmt(db, 'UPDATE shift_items SET check_result = ?, check_detail = ? WHERE id = ?').run(check.result, check.detail, itemId)
}

/** Records what the item's session left: its last message's first lines and its changes, each kept when not read. */
export function recordOutcome(db: DatabaseSync, itemId: string, o: { summary: string | null; changes: ShiftChanges | null }): void {
  stmt(db, 'UPDATE shift_items SET summary = coalesce(?, summary), changes = coalesce(?, changes) WHERE id = ?').run(o.summary, o.changes && JSON.stringify(o.changes), itemId)
}

/** Counts a repair turn after a failed check. */
export function countRepair(db: DatabaseSync, itemId: string): void {
  stmt(db, 'UPDATE shift_items SET repairs = repairs + 1 WHERE id = ?').run(itemId)
}

/** Finishes each unfinished run whose items have all settled; the ids of those it finished. */
export function finishSettledRuns(db: DatabaseSync, now = Date.now()): string[] {
  return (
    stmt(
      db,
      `UPDATE shift_runs SET finished_at = ? WHERE finished_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM shift_items i WHERE i.shift_run_id = shift_runs.id AND coalesce(i.phase, '') NOT IN (${SETTLED_SQL}))
       RETURNING id`,
    ).all(now) as { id: string }[]
  ).map((r) => r.id)
}

/**
 * Stops a run not finished yet: what waits, works or is being checked is stopped, what already settled (one that needs
 * the user included) stays, and the run is finished. False when it was finished already. The runner then stops the
 * sessions and checks it held.
 */
export function stopRun(db: DatabaseSync, shiftRunId: string, now = Date.now()): boolean {
  return transaction(db, () => {
    if (stmt(db, 'UPDATE shift_runs SET stopped_at = ?, finished_at = ? WHERE id = ? AND finished_at IS NULL').run(now, now, shiftRunId).changes !== 1) return false
    stmt(db, `UPDATE shift_items SET phase = 'stopped', phase_detail = NULL WHERE shift_run_id = ? AND phase IN ('waiting', ${ACTIVE_SQL})`).run(shiftRunId)
    return true
  })
}

interface LinkRow {
  finished_at: number | null
  shift_run_id: string | null
  phase: string | null
  run_id: string | null
  source_run_id: string | null
  name: string | null
}

/**
 * An item's link label: "<run name>: <phase words>" in a run ("Night shift: Working"), "<group name>: Waiting" in a
 * group, "Queued" in neither.
 */
const linkLabel = (r: LinkRow): string =>
  r.shift_run_id !== null ? `${r.name}: ${PHASE_WORDS[r.phase as ShiftItemPhase]}` : r.name !== null ? `${r.name}: ${PHASE_WORDS.waiting}` : 'Queued'

/** An item that can link a session: not removed, with a session of its own or a thread it was added from. */
const LINKS_A_SESSION = 'i.removed_at IS NULL AND (i.run_id IS NOT NULL OR i.source_run_id IS NOT NULL)'

/**
 * Each session's shift link by its run id: an item's own session gets a worker link, and the thread an item was added
 * from a source link with the same label, each while the item waits (queued or in a group) or its run is recent. A
 * session that is both keeps its worker link; of several items, the first by position wins, a working
 * one before a waiting one. The board reads it on every refresh, so it is one query for only the columns a link needs,
 * in two parts that each read by an index: the items in no run, and the items of the open or recent runs (never every
 * item ever run). An item in no run links no run: its `shiftRunId` is empty.
 */
export function shiftLinks(db: DatabaseSync, now = Date.now(), ids?: string[]): Map<string, ShiftLink> {
  const filter = ids ? 'WHERE run_id IN (SELECT value FROM json_each(?2)) OR source_run_id IN (SELECT value FROM json_each(?2))' : ''
  const rows = stmt(
    db,
    `SELECT shift_run_id, phase, run_id, source_run_id, name, finished_at FROM (
       SELECT NULL AS shift_run_id, i.phase, i.run_id, i.source_run_id, g.name, i.position, NULL AS finished_at
       FROM shift_items i LEFT JOIN shift_groups g ON g.id = i.group_id
       WHERE i.shift_run_id IS NULL AND ${LINKS_A_SESSION}
       UNION ALL
       SELECT i.shift_run_id, ${SHOWN_PHASE_SQL} AS phase, i.run_id, i.source_run_id, s.name, i.position, s.finished_at
       FROM shift_runs s CROSS JOIN shift_items i ON i.shift_run_id = s.id
       WHERE (s.finished_at IS NULL OR s.finished_at > ?) AND ${LINKS_A_SESSION}
     ) ${filter} ORDER BY phase IN (${ACTIVE_SQL}) DESC, position`,
  ).all(now - LINKED_FOR_MS, ...(ids ? [JSON.stringify(ids)] : [])) as unknown as LinkRow[]
  const link = (r: LinkRow, role: ShiftLink['role']): ShiftLink => ({
    shiftRunId: r.shift_run_id ?? '', role, label: linkLabel(r),
    ...(r.finished_at === null ? {} : { expiresAt: r.finished_at + LINKED_FOR_MS }),
  })
  const links = new Map<string, ShiftLink>()
  for (const r of rows) {
    if (r.run_id !== null) links.set(r.run_id, link(r, 'worker'))
  }
  for (const r of rows) {
    if (r.source_run_id === null || links.has(r.source_run_id)) continue
    links.set(r.source_run_id, link(r, 'source'))
  }
  return links
}

/** An item the sweep may tidy (tidyCandidates). */
export interface TidyItem {
  id: string
  task: string
  folder: string
  /** Its worktree's branch; null when it worked in its folder itself (or never started). */
  branch: string | null
  /** Its worktree's repository's common git dir; null without a worktree, or for one made before it was recorded. */
  commonDir: string | null
}

const TIDY_SELECT = `SELECT i.id, i.task, i.folder, i.branch, i.common_dir AS commonDir
  FROM shift_runs s CROSS JOIN shift_items i ON i.shift_run_id = s.id LEFT JOIN runs r ON r.id = i.run_id
  WHERE s.finished_at IS NOT NULL AND s.finished_at <= ? AND i.tidied_at IS NULL
    AND (r.id IS NULL OR r.status NOT IN (${sqlList(ACTIVE_STATUSES)}))
    AND ${SHOWN_PHASE_SQL} IS NOT 'needs_you'`

/**
 * The items left to tidy whose run finished at or before `before` (epoch ms): their session is not running and they do
 * not wait on the user, as the brief shows it (SHOWN_PHASE_SQL), oldest run first. Read from the runs (one per started
 * group), so it never walks the items still queued.
 */
export function tidyCandidates(db: DatabaseSync, before: number): TidyItem[] {
  return stmt(db, `${TIDY_SELECT} ORDER BY s.finished_at, i.position`).all(before) as unknown as TidyItem[]
}

/** One item of tidyCandidates, read again right before it is tidied; null when it is no longer one. */
export function tidyCandidate(db: DatabaseSync, before: number, itemId: string): TidyItem | null {
  return (stmt(db, `${TIDY_SELECT} AND i.id = ?`).get(before, itemId) as unknown as TidyItem | undefined) ?? null
}

/**
 * The folders of the items besides `itemId`, not removed, the sweep is not done with and that are not due (tidyCandidates with
 * `before`): queued, at work, waiting on the user, or finished lately. One added from a shift session's thread starts in
 * that item's worktree.
 */
export function pendingItemFolders(db: DatabaseSync, before: number, itemId: string): string[] {
  const rows = stmt(db, `SELECT folder FROM shift_items WHERE tidied_at IS NULL AND removed_at IS NULL AND id != ? AND id NOT IN (SELECT id FROM (${TIDY_SELECT}))`).all(
    itemId,
    before,
  ) as { folder: string }[]
  return rows.map((r) => r.folder)
}

/** Records that the sweep left nothing of an item, at `at` (epoch ms). */
export function setTidied(db: DatabaseSync, itemId: string, at: number): void {
  stmt(db, 'UPDATE shift_items SET tidied_at = ? WHERE id = ?').run(at, itemId)
}

/**
 * Whether removing `path` would remove the worktree of an item whose session is still at work (working, or being
 * checked): the worktree itself or a folder holding it. Compared as real paths, so a link in either names the same
 * folder. Home's worktree cleanup checks it right before removing.
 */
export async function workspaceReserved(db: DatabaseSync, path: string): Promise<boolean> {
  const held = stmt(db, `SELECT workspace FROM shift_items WHERE workspace IS NOT NULL AND branch IS NOT NULL AND phase IN (${ACTIVE_SQL})`).all() as { workspace: string }[]
  if (held.length === 0) return false
  const target = await realOrResolved(path)
  for (const { workspace } of held) if (isInside(target, await realOrResolved(workspace))) return true
  return false
}
