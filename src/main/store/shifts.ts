import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  itemNeedsYou,
  type ShiftBrief,
  type ShiftCheckResult,
  type ShiftCheckpoint,
  type ShiftDecision,
  type ShiftItemPhase,
  type ShiftItemView,
  type ShiftLink,
  type ShiftLinkFacts,
  shiftLinksOf,
  type ShiftPreset,
  type ShiftState,
  type ShiftVerification,
  type ShiftView,
} from '../../shared/shifts'
import { isInside, realOrResolved } from '../paths'
import { groupBy, iso, stmt, transaction } from './db'

interface ShiftRow {
  id: string
  title: string
  preset: string
  timezone: string
  starts_at: number
  stop_starting_at: number
  keep_awake: number
  source_ref: string | null
  source_run_id: string | null
  brief: string
  brief_revision: number
  created_at: number
  cancelled_at: number | null
  finished_at: number | null
}

interface ItemRow {
  id: string
  shift_id: string
  position: number
  outcome: string
  source_folder: string
  base_commit: string | null
  workspace: string | null
  branch: string | null
  workspace_released_at: number | null
  model: string | null
  effort: string | null
  phase: string
  phase_detail: string | null
  run_id: string | null
  repairs: number
  review: string | null
  updated_at: number
  // Joined: the worker's session key.
  session_key: string | null
}

export interface ShiftItemRecord {
  id: string
  shiftId: string
  outcome: string
  sourceFolder: string
  baseCommit: string | null
  workspace: string | null
  branch: string | null
  workspaceReleased: boolean
  model: string | null
  effort: string | null
  phase: ShiftItemPhase
  phaseDetail: string | null
  runId: string | null
  repairs: number
  review: ShiftItemView['review']
}

export interface ShiftRecord {
  id: string
  title: string
  startsAt: number
  stopStartingAt: number
  keepAwake: boolean
  sourceRef: string | null
  sourceRunId: string | null
  brief: ShiftBrief
  briefRevision: number
  cancelledAt: number | null
  finishedAt: number | null
}

export interface NewShift {
  title: string
  preset: ShiftPreset
  timezone: string
  startsAt: number
  stopStartingAt: number
  keepAwake: boolean
  sourceRef: string | null
  sourceRunId: string | null
  brief: ShiftBrief
  /** Each item's `baseCommit`: the source's HEAD read at confirm, which its workspace is made from. */
  items: { outcome: string; sourceFolder: string; model: string; effort: string | null; baseCommit?: string | null }[]
}

const toRecord = (r: ShiftRow): ShiftRecord => ({
  id: r.id,
  title: r.title,
  startsAt: r.starts_at,
  stopStartingAt: r.stop_starting_at,
  keepAwake: r.keep_awake === 1,
  sourceRef: r.source_ref,
  sourceRunId: r.source_run_id,
  brief: JSON.parse(r.brief) as ShiftBrief,
  briefRevision: r.brief_revision,
  cancelledAt: r.cancelled_at,
  finishedAt: r.finished_at,
})

const toItemRecord = (r: ItemRow): ShiftItemRecord => ({
  id: r.id,
  shiftId: r.shift_id,
  outcome: r.outcome,
  sourceFolder: r.source_folder,
  baseCommit: r.base_commit,
  workspace: r.workspace,
  branch: r.branch,
  workspaceReleased: r.workspace_released_at !== null,
  model: r.model,
  effort: r.effort,
  phase: r.phase as ShiftItemPhase,
  phaseDetail: r.phase_detail,
  runId: r.run_id,
  repairs: r.repairs,
  review: (r.review as ShiftItemView['review']) ?? null,
})

/** A confirmed shift with its items, all queued, in one transaction. */
export function createShift(db: DatabaseSync, input: NewShift, now = Date.now()): { shiftId: string; itemIds: string[] } {
  return transaction(db, () => {
    const shiftId = randomUUID()
    stmt(
      db,
      `INSERT INTO shifts(id, title, preset, timezone, starts_at, stop_starting_at, keep_awake, source_ref, source_run_id, brief, brief_revision, created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,1,?)`,
    ).run(shiftId, input.title, input.preset, input.timezone, input.startsAt, input.stopStartingAt, input.keepAwake ? 1 : 0, input.sourceRef, input.sourceRunId, JSON.stringify(input.brief), now)
    const itemIds = input.items.map((item, position) => {
      const id = randomUUID()
      stmt(
        db,
        `INSERT INTO shift_items(id, shift_id, position, outcome, source_folder, base_commit, model, effort, phase, updated_at)
         VALUES(?,?,?,?,?,?,?,?,'queued',?)`,
      ).run(id, shiftId, position, item.outcome, item.sourceFolder, item.baseCommit ?? null, item.model, item.effort, now)
      return id
    })
    return { shiftId, itemIds }
  })
}

export function getShiftRecord(db: DatabaseSync, id: string): ShiftRecord | null {
  const row = stmt(db, 'SELECT * FROM shifts WHERE id = ?').get(id) as unknown as ShiftRow | undefined
  return row ? toRecord(row) : null
}

const ITEM_SELECT = `SELECT i.*, CASE WHEN r.native_ref IS NULL THEN NULL ELSE r.provider || ':' || r.native_ref END AS session_key
  FROM shift_items i LEFT JOIN runs r ON r.id = i.run_id`

export function getItem(db: DatabaseSync, id: string): ShiftItemRecord | null {
  const row = stmt(db, `${ITEM_SELECT} WHERE i.id = ?`).get(id) as unknown as ItemRow | undefined
  return row ? toItemRecord(row) : null
}

/** The item a worker run belongs to, or null for any other run. */
export function itemByRun(db: DatabaseSync, runId: string): ShiftItemRecord | null {
  const row = stmt(db, `${ITEM_SELECT} WHERE i.run_id = ?`).get(runId) as unknown as ItemRow | undefined
  return row ? toItemRecord(row) : null
}

/** A shift's items, in position order. */
export function itemsOfShift(db: DatabaseSync, shiftId: string): ShiftItemRecord[] {
  return (stmt(db, `${ITEM_SELECT} WHERE i.shift_id = ? ORDER BY i.position`).all(shiftId) as unknown as ItemRow[]).map(toItemRecord)
}

/** Items of shifts not cancelled or finished, in their shift's start order then position: what the dispatcher advances. */
export function openItems(db: DatabaseSync): (ShiftItemRecord & { shift: ShiftRecord })[] {
  const rows = stmt(
    db,
    `${ITEM_SELECT} JOIN shifts s ON s.id = i.shift_id WHERE s.cancelled_at IS NULL AND s.finished_at IS NULL ORDER BY s.starts_at, i.position`,
  ).all() as unknown as ItemRow[]
  const shifts = new Map<string, ShiftRecord>()
  return rows.map((r) => {
    let shift = shifts.get(r.shift_id)
    if (!shift) {
      shift = getShiftRecord(db, r.shift_id)!
      shifts.set(r.shift_id, shift)
    }
    return { ...toItemRecord(r), shift }
  })
}

/** Shifts whose stop was written (cancelShift) but never finished: a quit cut the stop off part way. */
export function unfinishedStops(db: DatabaseSync): string[] {
  return (stmt(db, 'SELECT id FROM shifts WHERE cancelled_at IS NOT NULL AND finished_at IS NULL').all() as { id: string }[]).map((r) => r.id)
}

export function setItemWorkspace(db: DatabaseSync, itemId: string, ws: { workspace: string; branch: string; baseCommit: string }, now = Date.now()): void {
  stmt(db, 'UPDATE shift_items SET workspace = ?, branch = ?, base_commit = ?, updated_at = ? WHERE id = ?').run(ws.workspace, ws.branch, ws.baseCommit, now, itemId)
}

export function releaseWorkspace(db: DatabaseSync, itemId: string, now = Date.now()): void {
  stmt(db, 'UPDATE shift_items SET workspace_released_at = ?, updated_at = ? WHERE id = ? AND workspace_released_at IS NULL').run(now, now, itemId)
}

/**
 * Whether removing `path` would remove the workspace of an item not yet handed back (accepted, taken over or stopped):
 * the workspace itself or a folder holding it, as its worktree root does when the item works in a subfolder. Compared
 * as real paths, so a link in either names the same folder. Home's worktree cleanup checks it right before removing.
 */
export async function workspaceReserved(db: DatabaseSync, path: string): Promise<boolean> {
  const held = stmt(db, 'SELECT workspace FROM shift_items WHERE workspace IS NOT NULL AND workspace_released_at IS NULL').all() as { workspace: string }[]
  if (held.length === 0) return false
  const target = await realOrResolved(path)
  for (const { workspace } of held) if (isInside(target, await realOrResolved(workspace))) return true
  return false
}

/**
 * Moves an item to `to` only when it is in one of `from` now (compare-and-set): concurrent starts, stops, answers and
 * takeovers race through here, and the loser learns it lost (false) instead of acting twice.
 */
export function moveItem(db: DatabaseSync, itemId: string, from: readonly ShiftItemPhase[], to: ShiftItemPhase, detail: string | null = null, now = Date.now()): boolean {
  const marks = from.map(() => '?').join(',')
  return stmt(db, `UPDATE shift_items SET phase = ?, phase_detail = ?, updated_at = ? WHERE id = ? AND phase IN (${marks})`).run(to, detail, now, itemId, ...from).changes === 1
}

export function setItemRun(db: DatabaseSync, itemId: string, runId: string, now = Date.now()): void {
  stmt(db, 'UPDATE shift_items SET run_id = ?, updated_at = ? WHERE id = ?').run(runId, now, itemId)
}

export function countRepair(db: DatabaseSync, itemId: string, now = Date.now()): void {
  stmt(db, 'UPDATE shift_items SET repairs = repairs + 1, updated_at = ? WHERE id = ?').run(now, itemId)
}

export function setReview(db: DatabaseSync, itemId: string, review: 'accepted' | 'rework', now = Date.now()): boolean {
  return stmt(db, 'UPDATE shift_items SET review = ?, updated_at = ? WHERE id = ?').run(review, now, itemId).changes === 1
}

export interface AttemptRecord {
  id: string
  itemId: string
  runId: string | null
  briefRevision: number
  capability: string
  scratch: string
  endedAt: number | null
}

interface AttemptRow {
  id: string
  item_id: string
  run_id: string | null
  brief_revision: number
  capability: string
  scratch: string
  ended_at: number | null
}

const toAttempt = (r: AttemptRow): AttemptRecord => ({
  id: r.id,
  itemId: r.item_id,
  runId: r.run_id,
  briefRevision: r.brief_revision,
  capability: r.capability,
  scratch: r.scratch,
  endedAt: r.ended_at,
})

export function createAttempt(db: DatabaseSync, input: { itemId: string; briefRevision: number; capability: string; scratch: string }, now = Date.now()): string {
  const id = randomUUID()
  stmt(db, 'INSERT INTO shift_attempts(id, item_id, brief_revision, capability, scratch, created_at) VALUES(?,?,?,?,?,?)').run(id, input.itemId, input.briefRevision, input.capability, input.scratch, now)
  return id
}

export function bindAttemptRun(db: DatabaseSync, attemptId: string, runId: string): void {
  stmt(db, 'UPDATE shift_attempts SET run_id = ? WHERE id = ?').run(runId, attemptId)
}

export function endAttempt(db: DatabaseSync, attemptId: string, now = Date.now()): void {
  stmt(db, 'UPDATE shift_attempts SET ended_at = ? WHERE id = ? AND ended_at IS NULL').run(now, attemptId)
}

/** Ends an item's open attempts, bound to a run or not (one whose worker never got a run). */
export function endItemAttempts(db: DatabaseSync, itemId: string, now = Date.now()): void {
  stmt(db, 'UPDATE shift_attempts SET ended_at = ? WHERE item_id = ? AND ended_at IS NULL').run(now, itemId)
}

/**
 * The open attempt of run `runId` that `capability` authenticates, or null: unknown, another run's, or ended (its
 * worker was stopped or taken over).
 */
export function attemptByCapability(db: DatabaseSync, runId: string, capability: string): AttemptRecord | null {
  const row = stmt(db, 'SELECT * FROM shift_attempts WHERE capability = ? AND run_id = ? AND ended_at IS NULL').get(capability, runId) as unknown as AttemptRow | undefined
  return row ? toAttempt(row) : null
}

/** The open attempt of a worker run, or null. */
export function openAttemptOfRun(db: DatabaseSync, runId: string): AttemptRecord | null {
  const row = stmt(db, 'SELECT * FROM shift_attempts WHERE run_id = ? AND ended_at IS NULL ORDER BY created_at DESC LIMIT 1').get(runId) as unknown as AttemptRow | undefined
  return row ? toAttempt(row) : null
}

/** The newest attempt of a worker run, ended or not (a taken-over worker keeps its fence), or null. */
export function latestAttemptOfRun(db: DatabaseSync, runId: string): AttemptRecord | null {
  const row = stmt(db, 'SELECT * FROM shift_attempts WHERE run_id = ? ORDER BY created_at DESC LIMIT 1').get(runId) as unknown as AttemptRow | undefined
  return row ? toAttempt(row) : null
}

/** Records a worker's report once per `dedupe`; false when it was already recorded. */
export function addReport(db: DatabaseSync, input: { attemptId: string; itemId: string; kind: 'checkpoint' | 'submit'; body: object; dedupe: string }, now = Date.now()): boolean {
  return stmt(db, 'INSERT OR IGNORE INTO shift_reports(id, attempt_id, item_id, kind, body, dedupe, created_at) VALUES(?,?,?,?,?,?,?)').run(randomUUID(), input.attemptId, input.itemId, input.kind, JSON.stringify(input.body), input.dedupe, now).changes === 1
}

/** Records a reserved decision once per `dedupe`: its id, and whether this call recorded it. */
export function addDecision(
  db: DatabaseSync,
  input: { itemId: string; attemptId: string | null; briefRevision: number; question: string; recommended: string; consequence: string; dedupe: string },
  now = Date.now(),
): { id: string; inserted: boolean } {
  const id = randomUUID()
  const inserted = stmt(
    db,
    'INSERT OR IGNORE INTO shift_decisions(id, item_id, attempt_id, brief_revision, question, recommended, consequence, dedupe, created_at) VALUES(?,?,?,?,?,?,?,?,?)',
  ).run(id, input.itemId, input.attemptId, input.briefRevision, input.question, input.recommended, input.consequence, input.dedupe, now).changes === 1
  if (inserted) return { id, inserted }
  const existing = stmt(db, 'SELECT id FROM shift_decisions WHERE dedupe = ?').get(input.dedupe) as { id: string }
  return { id: existing.id, inserted: false }
}

/** The decision's one answer; false when it has one already or is unknown. */
export function answerDecision(db: DatabaseSync, decisionId: string, answer: string, now = Date.now()): boolean {
  return stmt(db, 'UPDATE shift_decisions SET answer = ?, answered_at = ? WHERE id = ? AND answer IS NULL').run(answer, now, decisionId).changes === 1
}

export function getDecision(db: DatabaseSync, id: string): { id: string; itemId: string; question: string; answer: string | null } | null {
  const row = stmt(db, 'SELECT id, item_id, question, answer FROM shift_decisions WHERE id = ?').get(id) as { id: string; item_id: string; question: string; answer: string | null } | undefined
  return row ? { id: row.id, itemId: row.item_id, question: row.question, answer: row.answer } : null
}

export function openDecisionCount(db: DatabaseSync, itemId: string): number {
  return (stmt(db, 'SELECT COUNT(*) AS n FROM shift_decisions WHERE item_id = ? AND answer IS NULL').get(itemId) as { n: number }).n
}

/**
 * The questions an item held on a decision had answered since it was held, in the order asked: what its resume carries.
 * Read while it is still held, as its phase changed last when it was held (nothing else writes a held item), and every
 * answer comes after that (answerProblem): one given in an earlier hold is older.
 */
export function answeredSinceHold(db: DatabaseSync, itemId: string): { question: string; answer: string }[] {
  return stmt(
    db,
    `SELECT d.question, d.answer FROM shift_decisions d JOIN shift_items i ON i.id = d.item_id
     WHERE d.item_id = ? AND i.phase = 'needs_decision' AND d.answer IS NOT NULL AND d.answered_at >= i.updated_at
     ORDER BY d.created_at, d.rowid`,
  ).all(itemId) as { question: string; answer: string }[]
}

/** How many of an attempt's decisions have an answer. */
export function answeredDecisionCount(db: DatabaseSync, attemptId: string): number {
  return (stmt(db, 'SELECT COUNT(*) AS n FROM shift_decisions WHERE attempt_id = ? AND answer IS NOT NULL').get(attemptId) as { n: number }).n
}

export interface NewVerification {
  itemId: string
  attemptId: string | null
  command: string
  cwd: string
  baseCommit: string | null
  inputTree: string | null
  result: ShiftCheckResult
  exitCode: number | null
  logPath: string | null
  snapshotCommit: string | null
  detail: string | null
  startedAt: number
  endedAt: number
}

export function addVerification(db: DatabaseSync, v: NewVerification): string {
  const id = randomUUID()
  stmt(
    db,
    `INSERT INTO shift_verifications(id, item_id, attempt_id, command, cwd, base_commit, input_tree, result, exit_code, log_path, snapshot_commit, detail, started_at, ended_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, v.itemId, v.attemptId, v.command, v.cwd, v.baseCommit, v.inputTree, v.result, v.exitCode, v.logPath, v.snapshotCommit, v.detail, v.startedAt, v.endedAt)
  return id
}

/** Writes the cancellation first (before any worker is interrupted); false when it was already cancelled or finished. */
export function cancelShift(db: DatabaseSync, shiftId: string, now = Date.now()): boolean {
  return stmt(db, 'UPDATE shifts SET cancelled_at = ? WHERE id = ? AND cancelled_at IS NULL AND finished_at IS NULL').run(now, shiftId).changes === 1
}

export function finishShift(db: DatabaseSync, shiftId: string, now = Date.now()): boolean {
  return stmt(db, 'UPDATE shifts SET finished_at = ? WHERE id = ? AND finished_at IS NULL').run(now, shiftId).changes === 1
}

function shiftState(r: ShiftRow, now: number): ShiftState {
  if (r.cancelled_at !== null || r.finished_at !== null) return 'past'
  return r.starts_at > now ? 'upcoming' : 'active'
}

interface DecisionRow {
  id: string
  item_id: string
  question: string
  recommended: string
  consequence: string
  answer: string | null
  answered_at: number | null
  created_at: number
}

interface VerificationRow {
  id: string
  item_id: string
  command: string
  result: string
  exit_code: number | null
  input_tree: string | null
  base_commit: string | null
  snapshot_commit: string | null
  log_path: string | null
  detail: string | null
  ended_at: number
}

/** `json_each(?)` over a JSON list of ids: one prepared statement whatever the page's size. */
const IDS = 'SELECT value FROM json_each(?)'

/**
 * The item views of `shiftIds` by shift, each in position order. One read per table for the whole page, never one per
 * item: the items, then their decisions, latest check, checkpoints and latest submission, each grouped by item.
 */
function itemViewsOf(db: DatabaseSync, shiftIds: readonly string[]): Map<string, ShiftItemView[]> {
  if (shiftIds.length === 0) return new Map()
  const rows = stmt(db, `${ITEM_SELECT} WHERE i.shift_id IN (${IDS}) ORDER BY i.position`).all(JSON.stringify(shiftIds)) as unknown as ItemRow[]
  const itemIds = JSON.stringify(rows.map((r) => r.id))
  const decisions = groupBy(stmt(db, `SELECT * FROM shift_decisions WHERE item_id IN (${IDS}) ORDER BY created_at, rowid`).all(itemIds) as unknown as DecisionRow[], (d) => d.item_id)
  // Each item's newest check and newest submission: the first of its rows, newest first.
  const latestVerification = groupBy(
    stmt(db, `SELECT * FROM shift_verifications WHERE item_id IN (${IDS}) ORDER BY ended_at DESC, rowid DESC`).all(itemIds) as unknown as VerificationRow[],
    (v) => v.item_id,
  )
  const reports = stmt(db, `SELECT item_id, kind, body, created_at FROM shift_reports WHERE item_id IN (${IDS}) ORDER BY created_at, rowid`).all(itemIds) as unknown as ReportRow[]
  const checkpoints = groupBy(
    reports.filter((r) => r.kind === 'checkpoint'),
    (r) => r.item_id,
  )
  const submissions = groupBy(
    reports.filter((r) => r.kind === 'submit'),
    (r) => r.item_id,
  )
  const view = (r: ItemRow): ShiftItemView => {
    const v = latestVerification.get(r.id)?.[0]
    const submitted = submissions.get(r.id)?.at(-1)
    return {
      id: r.id,
      outcome: r.outcome,
      phase: r.phase as ShiftItemPhase,
      phaseDetail: r.phase_detail,
      runId: r.run_id,
      sessionKey: r.session_key,
      sourceFolder: r.source_folder,
      workspace: r.workspace,
      branch: r.branch,
      baseCommit: r.base_commit,
      decisions: (decisions.get(r.id) ?? []).map(toDecision),
      verification: v ? toVerification(v) : null,
      checkpoints: (checkpoints.get(r.id) ?? []).map(toCheckpoint),
      summary: submitted ? String((JSON.parse(submitted.body) as { summary?: unknown }).summary ?? '') || null : null,
      repairs: r.repairs,
      review: (r.review as ShiftItemView['review']) ?? null,
    }
  }
  const out = new Map<string, ShiftItemView[]>()
  for (const [shiftId, items] of groupBy(rows, (r) => r.shift_id)) out.set(shiftId, items.map(view))
  return out
}

interface ReportRow {
  item_id: string
  kind: 'checkpoint' | 'submit'
  body: string
  created_at: number
}

const toDecision = (d: DecisionRow): ShiftDecision => ({
  id: d.id,
  itemId: d.item_id,
  question: d.question,
  recommended: d.recommended,
  consequence: d.consequence,
  answer: d.answer,
  answeredAt: iso(d.answered_at),
  createdAt: iso(d.created_at)!,
})

const toVerification = (v: VerificationRow): ShiftVerification => ({
  id: v.id,
  command: v.command,
  result: v.result as ShiftCheckResult,
  exitCode: v.exit_code,
  inputTree: v.input_tree,
  baseCommit: v.base_commit,
  snapshotCommit: v.snapshot_commit,
  logPath: v.log_path,
  detail: v.detail,
  ranAt: iso(v.ended_at)!,
})

const toCheckpoint = (c: ReportRow): ShiftCheckpoint => ({ note: String((JSON.parse(c.body) as { note?: unknown }).note ?? ''), at: iso(c.created_at)! })

function toView(r: ShiftRow, items: ShiftItemView[], now: number): ShiftView {
  return {
    id: r.id,
    title: r.title,
    preset: r.preset as ShiftPreset,
    timezone: r.timezone,
    startsAt: iso(r.starts_at)!,
    stopStartingAt: iso(r.stop_starting_at)!,
    keepAwake: r.keep_awake === 1,
    sourceKey: r.source_ref,
    sourceRunId: r.source_run_id,
    brief: JSON.parse(r.brief) as ShiftBrief,
    briefRevision: r.brief_revision,
    createdAt: iso(r.created_at)!,
    cancelledAt: iso(r.cancelled_at),
    finishedAt: iso(r.finished_at),
    state: shiftState(r, now),
    items,
  }
}

/** Shift rows as views, their items read for all of them at once (itemViewsOf). */
function toViews(db: DatabaseSync, rows: ShiftRow[], now: number): ShiftView[] {
  const items = itemViewsOf(
    db,
    rows.map((r) => r.id),
  )
  return rows.map((r) => toView(r, items.get(r.id) ?? [], now))
}

export function getShift(db: DatabaseSync, id: string, now = Date.now()): ShiftView | null {
  const row = stmt(db, 'SELECT * FROM shifts WHERE id = ?').get(id) as unknown as ShiftRow | undefined
  return row ? toViews(db, [row], now)[0]! : null
}

/**
 * The Shifts list (Active, Upcoming and Past are split from `state`): the newest shifts first, at most `limit`, then
 * every older one with an item waiting on the engineer (waitingShiftRows), so a decision or a result to review never
 * falls off the list with age.
 */
export function listShifts(db: DatabaseSync, limit = 100, now = Date.now()): ShiftView[] {
  const rows = stmt(db, 'SELECT * FROM shifts ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit) as unknown as ShiftRow[]
  return toViews(db, [...rows, ...waitingShiftRows(db, limit)], now)
}

/** An item's open decisions, as a column of a query over `shift_items i`. */
const OPEN_DECISIONS = '(SELECT count(*) FROM shift_decisions d WHERE d.item_id = i.id AND d.answer IS NULL)'

/**
 * The shifts past the newest `skip`, newest first, with an item waiting on the engineer: an open decision, or a result
 * handed back and not reviewed. Only the columns that needs are read, and put through the window's own test
 * (itemNeedsYou), so the list cannot drift from what the page counts; the query only leaves out items reviewed with no
 * open decision.
 */
function waitingShiftRows(db: DatabaseSync, skip: number): ShiftRow[] {
  const items = stmt(
    db,
    `SELECT * FROM (
       SELECT i.shift_id, i.phase, i.review, ${OPEN_DECISIONS} AS open_decisions
       FROM (SELECT id FROM shifts ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?) s
       JOIN shift_items i ON i.shift_id = s.id
     ) WHERE review IS NULL OR open_decisions > 0`,
  ).all(skip) as unknown as { shift_id: string; phase: string; review: string | null; open_decisions: number }[]
  const ids = new Set(
    items
      .filter((i) => itemNeedsYou({ phase: i.phase as ShiftItemPhase, review: i.review as ShiftItemView['review'], openDecisions: i.open_decisions }))
      .map((i) => i.shift_id),
  )
  if (ids.size === 0) return []
  return stmt(db, `SELECT * FROM shifts WHERE id IN (${IDS}) ORDER BY created_at DESC, rowid DESC`).all(JSON.stringify([...ids])) as unknown as ShiftRow[]
}

/** How long a finished shift still links its sessions' cards. */
const LINKED_FOR_MS = 30 * 86_400_000

interface LinkRow {
  shift_id: string
  source_run_id: string | null
  id: string
  run_id: string | null
  phase: string
  review: string | null
  open_decisions: number
}

/**
 * Each session's shift link by its run id: a worker's own item, and the source thread of each shift handed off from it
 * (the most relevant of its items). The board reads it on every refresh, so it is one query for only the columns a
 * link needs, put through the same projection the window's fixture uses (shiftLinksOf), so the two cannot drift.
 */
export function shiftLinks(db: DatabaseSync, now = Date.now()): Map<string, ShiftLink> {
  const rows = stmt(
    db,
    `SELECT s.id AS shift_id, s.source_run_id, i.id, i.run_id, i.phase, i.review, ${OPEN_DECISIONS} AS open_decisions
     FROM (SELECT id, source_run_id, created_at, rowid AS seq FROM shifts WHERE finished_at IS NULL OR finished_at > ? ORDER BY created_at DESC, rowid DESC LIMIT 200) s
     JOIN shift_items i ON i.shift_id = s.id
     ORDER BY s.created_at DESC, s.seq DESC, i.position`,
  ).all(now - LINKED_FOR_MS) as unknown as LinkRow[]
  const shifts = [...groupBy(rows, (r) => r.shift_id).values()].map(
    (items): ShiftLinkFacts => ({
      id: items[0]!.shift_id,
      sourceRunId: items[0]!.source_run_id,
      items: items.map((i) => ({ id: i.id, runId: i.run_id, phase: i.phase as ShiftItemPhase, review: i.review as ShiftItemView['review'], openDecisions: i.open_decisions })),
    }),
  )
  return shiftLinksOf(shifts)
}
