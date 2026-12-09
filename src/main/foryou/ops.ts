import { randomUUID } from 'node:crypto'
import { isRecord } from '../../shared/guards'
import type { DatabaseSync } from 'node:sqlite'
import { checkDate, checkKind, foldText as fold } from '../../shared/todos'
import type { ForYouOp, TodoActor, TodoKind } from '../../shared/types'
import { stmt, transaction } from '../store/db'
import { inputExists, readInputs, type TodoInputRow } from '../store/followups'
import { sentGroupForRef } from '../store/taskGroups'
import { closeTodo, createTodo, groupKind, mergeTodos, openTodos, updateTodo } from '../store/todos'

/** The most ops one reply may carry; the rest are dropped. */
export const MAX_OPS = 20
/** A follow-up's text, as Tasks writes it, is 1 to this many characters. */
export const MAX_TEXT = 200


/** A fenced block, on its own lines or on one line (```json {...}```); the language tag is optional. */
const FENCE = /```[A-Za-z]*\s*([\s\S]*?)```/

type Reply = { reply: string | null; ops: unknown[] }

/** The text as a reply object (`reply` a string or null, missing as null; `ops` an array, missing as none), else null. */
function asReply(text: string, needOps: boolean): Reply | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(value) || (needOps && !('ops' in value))) return null
  const { reply = null, ops = [] } = value as { reply?: unknown; ops?: unknown }
  if ((reply !== null && typeof reply !== 'string') || !Array.isArray(ops)) return null
  return { reply, ops }
}

/** Each balanced top-level {...} span in the text, in order; braces inside JSON strings are skipped. */
function* objectSpans(text: string): Generator<string> {
  let depth = 0
  let start = -1
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"' && depth > 0) inString = true
    else if (c === '{') {
      if (depth++ === 0) start = i
    } else if (c === '}' && depth > 0 && --depth === 0) yield text.slice(start, i + 1)
  }
}

/**
 * The session's reply as its reply line and raw ops, from the first of: the first fenced block (multi-line or one
 * line), the whole text, or the first balanced {...} in surrounding prose that parses as an object with an `ops`
 * array. A reply object's `reply` is a string or null (missing reads as null) and its `ops` an array (missing reads
 * as none). Null when none of these parse, which fails the batch; the ops are checked by validateOps.
 */
export function parseReply(raw: string): Reply | null {
  const fenced = FENCE.exec(raw)?.[1]
  const direct = (fenced !== undefined && asReply(fenced, false)) || asReply(raw, false)
  if (direct) return direct
  for (const span of objectSpans(raw)) {
    const found = asReply(span, true)
    if (found) return found
  }
  return null
}

/** A due value from the session: a YYYY-MM-DD day or null; anything else throws. */
const dueOf = (v: unknown): string | null => {
  if (v !== null && typeof v !== 'string') throw new Error('due is not a date or null')
  return checkDate(v)
}

/** Follow-up text from the session, trimmed to 1 to MAX_TEXT characters; anything else throws. */
const textOf = (v: unknown): string => {
  if (typeof v !== 'string') throw new Error('text is not a string')
  const text = v.trim()
  if (text.length < 1 || text.length > MAX_TEXT) throw new Error(`text is not 1 to ${MAX_TEXT} characters`)
  return text
}

/** An optional id field: null or missing reads as null; anything but a non-empty string throws. */
const optionalId = (v: unknown, what: string): string | null => {
  if (v === null || v === undefined) return null
  if (typeof v !== 'string' || !v) throw new Error(`${what} is not an id`)
  return v
}

/** What a batch does with a valid op: change the list now, or store it as a suggestion for Chad. */
export type Disposition = 'apply' | 'suggest'

/** A valid op and what its batch does with it. */
export interface DecidedOp {
  op: ForYouOp
  disposition: Disposition
}

/** The existing todos an op touches. */
const touched = (op: ForYouOp): string[] => (op.op === 'add' ? [] : op.op === 'merge' ? [op.keep, ...op.drop] : [op.id])

/**
 * Checks the session's ops against spec section 7 and returns the ones that may go ahead, normalized (text trimmed,
 * missing nullable fields as null) and each with its disposition, and the ones dropped with why. At most MAX_OPS are
 * considered; the rest are dropped. Every id must name an open todo, judged as the batch goes, so an op on a todo an
 * earlier op in the same batch closes or merges away is dropped. An add's text is 1 to MAX_TEXT characters and must
 * not match an open item (or an earlier add), case and spacing folded; its `from` must be a queued turn ending.
 * An add carries a kind (yours, agent or check); one without a valid kind is dropped, except Chad's own (`fromChad`),
 * which defaults to yours.
 * When Chad asked (`fromChad`, the Tell Tasks path) every valid op applies, in either mode.
 * Otherwise Suggests only stores every op as a suggestion; and since manual todos are Chad's, Tasks' edit of one is
 * dropped and its close or merge of one is stored as a proposal in either mode.
 */
export function validateOps(
  db: DatabaseSync,
  ops: unknown[],
  ctx: { fromChad: boolean; mode: 'edits' | 'suggests' },
): { valid: DecidedOp[]; dropped: { op: unknown; why: string }[] } {
  const rows = openTodos(db)
  /** Each open todo's origin as the batch found it, so a manual todo stays Chad's after an earlier op in it. */
  const origin = new Map(rows.map((r) => [r.id, r.origin]))
  const kindOf = new Map(rows.map((r) => [r.id, r.kind]))
  const open = new Set(origin.keys())
  const texts = new Set(rows.map((r) => fold(r.text)))
  const disposition = (op: ForYouOp): Disposition =>
    !ctx.fromChad && (ctx.mode === 'suggests' || touched(op).some((id) => origin.get(id) === 'manual')) ? 'suggest' : 'apply'
  const openId = (v: unknown, what: string): string => {
    const id = optionalId(v, what)
    if (id === null || !open.has(id)) throw new Error(`${what} is not an open todo`)
    return id
  }

  const check = (raw: unknown): ForYouOp => {
    if (!isRecord(raw)) throw new Error('not an object')
    switch (raw.op) {
      case 'add': {
        const text = textOf(raw.text)
        const from = optionalId(raw.from, 'from')
        if (from !== null && !inputExists(db, from)) throw new Error(`turn ending ${from} does not exist`)
        // Chad's own words may leave the kind out or null (it is his task); a turn's add without a valid kind is dropped.
        const kind = (raw.kind === undefined || raw.kind === null) && ctx.fromChad ? 'yours' : checkKind(raw.kind)
        const op: ForYouOp = { op: 'add', text, due: dueOf(raw.due ?? null), from, kind }
        if (texts.has(fold(text))) throw new Error('matches an open item')
        texts.add(fold(text))
        return op
      }
      case 'close': {
        const id = openId(raw.id, 'id')
        // The why is shown to Chad on a suggestion, so it is held to the same bound as a todo's text.
        let why: string
        try {
          why = textOf(raw.why)
        } catch (err) {
          throw new Error(`why: ${(err as Error).message}`)
        }
        open.delete(id)
        return { op: 'close', id, why }
      }
      case 'merge': {
        const keep = openId(raw.keep, 'keep')
        if (!Array.isArray(raw.drop) || raw.drop.length === 0) throw new Error('drop is not a list of ids')
        const drop = [...new Set(raw.drop.map((d) => openId(d, 'drop')))]
        if (drop.includes(keep)) throw new Error('drop includes keep')
        // A merge stays within a kind, as the prompt asks: a check folded into a yours task would vanish from its card.
        if (drop.some((id) => kindOf.get(id) !== kindOf.get(keep))) throw new Error('merges tasks of different kinds')
        for (const id of drop) open.delete(id)
        return { op: 'merge', keep, drop }
      }
      case 'edit': {
        const id = openId(raw.id, 'id')
        // A null kind changes no kind, as a missing one does.
        const rawKind = raw.kind ?? undefined
        if (raw.text === undefined && raw.due === undefined && rawKind === undefined) throw new Error('changes nothing')
        if (!ctx.fromChad && origin.get(id) === 'manual') throw new Error("edits a manual todo Chad did not ask about")
        const op: ForYouOp = { op: 'edit', id }
        if (raw.text !== undefined) op.text = textOf(raw.text)
        if (raw.due !== undefined) op.due = dueOf(raw.due)
        if (rawKind !== undefined) {
          op.kind = checkKind(rawKind)
          // A later merge in the batch is judged by the kind this edit gives.
          kindOf.set(id, op.kind)
        }
        return op
      }
      default:
        throw new Error(`unknown op ${JSON.stringify(raw.op)}`)
    }
  }

  const valid: DecidedOp[] = []
  const dropped: { op: unknown; why: string }[] = []
  ops.forEach((op, i) => {
    if (i >= MAX_OPS) return dropped.push({ op, why: `more than ${MAX_OPS} ops` })
    try {
      const checked = check(op)
      valid.push({ op: checked, disposition: disposition(checked) })
    } catch (err) {
      dropped.push({ op, why: (err as Error).message })
    }
  })
  return { valid, dropped }
}

/** The todo an op acts on, as a suggestion stores it: null for an add, the kept one for a merge. */
const targetOf = (op: ForYouOp): string | null => (op.op === 'add' ? null : op.op === 'merge' ? op.keep : op.id)

/** A group holds one kind: the group when it holds `kind` (or nothing open yet), else null. */
function groupForKind(db: DatabaseSync, groupId: string | null, kind: TodoKind): string | null {
  return groupId !== null && [null, kind].includes(groupKind(db, groupId)) ? groupId : null
}

/**
 * Applies one op through the todos store, so each change writes its event. An add is a session todo, or a manual one
 * when Chad asked for it (`fromChad`), so the manual-todo protection covers it; one taken from a turn ending carries
 * that session as its source and the turn's key, and when that session was sent to do a task, starts in that task's
 * live group when its open members are of the add's kind. Returns whether anything changed.
 */
function applyOp(db: DatabaseSync, op: ForYouOp, by: TodoActor, batchId: string, input: (id: string) => TodoInputRow | undefined, fromChad = false): boolean {
  switch (op.op) {
    case 'add': {
      const from = op.from === null ? undefined : input(op.from)
      createTodo(db, {
        text: op.text,
        dueOn: op.due,
        kind: op.kind,
        by,
        origin: fromChad ? 'manual' : 'session',
        source: from ? { provider: from.provider, nativeRef: from.native_ref } : null,
        sourceTurn: from?.turn_key ?? null,
        // A suggestion stored before kinds has none: it is created yours, so it joins only a yours group.
        groupId: from ? groupForKind(db, sentGroupForRef(db, from.provider, from.native_ref), op.kind ?? 'yours') : null,
        batchId,
      })
      return true
    }
    case 'close':
      return closeTodo(db, op.id, by, 'closed', batchId, op.why)
    case 'merge':
      mergeTodos(db, op.keep, op.drop, by, batchId)
      return true
    case 'edit':
      return updateTodo(db, op.id, { ...(op.text !== undefined && { text: op.text }), ...(op.due !== undefined && { dueOn: op.due }), ...(op.kind !== undefined && { kind: op.kind }) }, by, batchId)
  }
}

/**
 * Applies a validated batch in one transaction as validateOps decided: an op to suggest is stored pending in
 * todo_suggestions and changes nothing, the rest apply. When Chad asked (`fromChad`, the Tell Tasks path) an add is
 * Chad's (origin manual, created by Tasks). Applied changes are by Tasks and carry `batchId`; an add's turn
 * ending comes from `inputs`, else is read from the table. Returns how many changes were made and how many
 * suggestions stored. An op that fails rolls the whole batch back and throws, so the batch fails and its items stay
 * queued.
 */
export function applyBatch(
  db: DatabaseSync,
  decided: DecidedOp[],
  ctx: { fromChad: boolean; batchId: string; inputs?: Map<string, TodoInputRow> },
): { applied: number; suggested: number } {
  const input = (id: string) => ctx.inputs?.get(id) ?? readInputs(db, [id]).get(id)
  return transaction(db, () => {
    let applied = 0
    let suggested = 0
    const suggest = stmt(db, `INSERT INTO todo_suggestions (id, op, target_id, batch_id, state, created_at) VALUES (?, ?, ?, ?, 'pending', ?)`)
    for (const { op, disposition } of decided) {
      if (disposition === 'suggest') {
        suggest.run(randomUUID(), JSON.stringify(op), targetOf(op), ctx.batchId, Date.now())
        suggested++
      } else if (applyOp(db, op, 'for_you', ctx.batchId, input, ctx.fromChad)) applied++
    }
    return { applied, suggested }
  })
}

interface SuggestionRow {
  id: string
  op: string
  batch_id: string | null
  state: 'pending' | 'accepted' | 'dismissed' | 'stale'
}

function suggestionRow(db: DatabaseSync, id: string): SuggestionRow {
  const row = stmt(db, 'SELECT id, op, batch_id, state FROM todo_suggestions WHERE id = ?').get(id) as unknown as SuggestionRow | undefined
  if (!row) throw new Error(`Unknown suggestion ${id}`)
  return row
}

const setSuggestionState = (db: DatabaseSync, id: string, state: SuggestionRow['state']) =>
  stmt(db, 'UPDATE todo_suggestions SET state = ? WHERE id = ?').run(state, id)

/**
 * Whether a stored op could still apply: every todo it touches is open, a merge's dropped todos are still of its kept
 * one's kind (a merge stays within a kind), and an add matches no open item.
 */
function stillApplies(db: DatabaseSync, op: ForYouOp): boolean {
  const rows = openTodos(db)
  if (op.op === 'add') return !rows.some((r) => fold(r.text) === fold(op.text))
  const kindOf = new Map(rows.map((r) => [r.id, r.kind]))
  if (!touched(op).every((id) => kindOf.has(id))) return false
  return op.op !== 'merge' || op.drop.every((id) => kindOf.get(id) === kindOf.get(op.keep))
}

/**
 * Chad accepts a pending suggestion: its op applies as Tasks' change under the suggestion's batch (so the row keeps
 * its "by Tasks" undo), or, when it no longer applies (a target is no longer open, a merge now crosses kinds, or an add
 * now matches an open item), the suggestion is marked stale and nothing else changes. Returns whether anything changed: a suggestion that
 * is no longer pending is left alone.
 */
export function acceptSuggestion(db: DatabaseSync, id: string): boolean {
  return transaction(db, () => {
    const row = suggestionRow(db, id)
    if (row.state !== 'pending') return false
    const op = JSON.parse(row.op) as ForYouOp
    if (!stillApplies(db, op)) {
      setSuggestionState(db, id, 'stale')
      return true
    }
    applyOp(db, op, 'for_you', row.batch_id ?? id, (inputId) => readInputs(db, [inputId]).get(inputId))
    setSuggestionState(db, id, 'accepted')
    return true
  })
}

/** Chad dismisses a pending suggestion; nothing else changes. Returns whether anything changed. */
export function dismissSuggestion(db: DatabaseSync, id: string): boolean {
  const row = suggestionRow(db, id)
  if (row.state !== 'pending') return false
  setSuggestionState(db, id, 'dismissed')
  return true
}
