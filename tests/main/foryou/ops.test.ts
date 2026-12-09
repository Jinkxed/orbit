// @vitest-environment node
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { acceptSuggestion, applyBatch, type DecidedOp, dismissSuggestion, parseReply, validateOps } from '../../../src/main/foryou/ops'
import { readInputs, type TodoInputRow } from '../../../src/main/store/followups'
import { FOR_YOU_SYSTEM_PROMPT, batchMessage, tellMessage } from '../../../src/main/foryou/prompt'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { createTaskGroup, dissolveTaskGroup, moveTodo, recordSend } from '../../../src/main/store/taskGroups'
import { upsertExternalSession } from '../../../src/main/store/external'
import { closeChecksOfDoneSessions, closeTodo, createTodo, listTodos, setSessionDone, updateTodo } from '../../../src/main/store/todos'
import type { ForYouOp } from '../../../src/shared/types'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-foryou-ops-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const manual = (text: string) => createTodo(db, { text, by: 'chad', origin: 'manual' }).id
const fromSession = (text: string) =>
  createTodo(db, { text, by: 'for_you', origin: 'session', source: { provider: 'claude', nativeRef: '00000000-0000-4000-8000-00000000cc01' } }).id

let inputs = 0
/** Queues one turn ending the way the queue does and returns its row. */
function queueInput(over: Partial<TodoInputRow> = {}): TodoInputRow {
  const row: TodoInputRow = {
    id: `input-${++inputs}`,
    provider: 'codex',
    native_ref: '019a0000-0000-7000-8000-00000000cc02',
    turn_key: `00000000000000${String(inputs).padStart(2, '0')}`,
    session_title: 'Placeholder session',
    folder: '/placeholder/folder',
    final_text: 'Placeholder answer',
    app_summary: null,
    wrap_up: null,
    queued_at: Date.now(),
    consumed_at: null,
    ...over,
  }
  db.prepare(
    `INSERT INTO todo_inputs (id, provider, native_ref, turn_key, session_title, folder, final_text, app_summary, wrap_up, queued_at, consumed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.provider, row.native_ref, row.turn_key, row.session_title, row.folder, row.final_text, row.app_summary, row.wrap_up, row.queued_at, row.consumed_at)
  return row
}

const add = (text: string, over: Partial<Extract<ForYouOp, { op: 'add' }>> = {}): ForYouOp => ({ op: 'add', text, due: null, from: null, kind: 'yours', ...over })
const ctx = (fromChad = false, rows: TodoInputRow[] = []) => ({
  fromChad,
  batchId: 'batch-1',
  inputs: new Map(rows.map((r) => [r.id, r])),
})
/** The ops validateOps let through, without their dispositions. */
const opsOf = (valid: DecidedOp[]) => valid.map((v) => v.op)
/** An op stored as a suggestion, as validateOps decides for Suggests only mode. */
const suggested = (op: ForYouOp): DecidedOp => ({ op, disposition: 'suggest' })
const state = (id: string) => (db.prepare('SELECT state FROM todos WHERE id = ?').get(id) as { state: string }).state
const events = () => db.prepare('SELECT todo_id, kind, "by", batch_id FROM todo_events ORDER BY rowid').all() as { todo_id: string; kind: string; by: string; batch_id: string | null }[]
/** A batch message's extras when nothing was screened out and no turn ending is from a sent session. */
const NO_EXTRA = { screenedOut: [], forTasks: {} }
const groupOf = (id: string) => (db.prepare('SELECT group_id FROM todos WHERE id = ?').get(id) as { group_id: string | null }).group_id

let runs = 0
/** Files an Orbit run of `provider` on session `nativeRef` and returns its id. */
function run(provider: string, nativeRef: string): string {
  const id = `run-${++runs}`
  db.prepare("INSERT INTO runs (id, instruction, provider, native_ref, status, started_at) VALUES (?, 'Placeholder', ?, ?, 'idle', 1)").run(id, provider, nativeRef)
  return id
}
/** A session todo in a new task group, sent as a session on `nativeRef`; returns the todo's and the group's ids. */
function sentInGroup(text: string, nativeRef: string, provider = 'codex') {
  const todo = fromSession(text)
  const group = createTaskGroup(db, { name: 'Release', by: 'chad' }).id
  moveTodo(db, todo, group, 'chad')
  recordSend(db, todo, 'sent', run(provider, nativeRef), null)
  return { todo, group }
}

const suggestionRows = () => db.prepare('SELECT op, target_id, batch_id, state FROM todo_suggestions ORDER BY rowid').all() as { op: string; target_id: string | null; batch_id: string; state: string }[]

describe('parseReply', () => {
  it('parses fenced and bare replies; prose fails', () => {
    const body = { reply: 'Added one follow-up.', ops: [{ op: 'close', id: 't1', why: 'shipped' }] }
    expect(parseReply(JSON.stringify(body))).toEqual(body)
    expect(parseReply(`Here is the update.\n\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\`\nAnything else?`)).toEqual(body)
    // The first fenced block wins, with or without a language tag.
    expect(parseReply(`\`\`\`\n${JSON.stringify({ reply: null, ops: [] })}\n\`\`\`\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\``)).toEqual({ reply: null, ops: [] })
    // A missing reply reads as null and missing ops as none; anything that is not that object fails.
    expect(parseReply('{ "ops": [] }')).toEqual({ reply: null, ops: [] })
    expect(parseReply('{ "reply": "nothing to add" }')).toEqual({ reply: 'nothing to add', ops: [] })
    expect(parseReply('I closed the vendor follow-up and added two more.')).toBeNull()
    expect(parseReply('```json\n{ not json }\n```')).toBeNull()
    expect(parseReply('[1, 2]')).toBeNull()
    expect(parseReply('{ "reply": 3, "ops": [] }')).toBeNull()
    expect(parseReply('{ "reply": null, "ops": {} }')).toBeNull()
    expect(parseReply('')).toBeNull()
  })

  it('parses a one-line fence and an object inside prose; prose with no such object fails', () => {
    const body = { reply: null, ops: [{ op: 'close', id: 't1', why: 'shipped' }] }
    expect(parseReply(`\`\`\`json ${JSON.stringify(body)}\`\`\``)).toEqual(body)
    // Braces inside strings do not end the object early.
    const tricky = { reply: 'Closed {one}', ops: [{ op: 'close', id: 't1', why: 'a } brace and a \\" quote' }] }
    expect(parseReply(`Here is the update: ${JSON.stringify(tricky)} Let me know.`)).toEqual(tricky)
    // The first object that has an ops array wins; one without ops (or not JSON) is passed over.
    expect(parseReply(`I looked at {the list} and {"note": 1} then ${JSON.stringify(body)} and ${JSON.stringify({ ops: [] })}`)).toEqual(body)
    expect(parseReply('I looked at {the list} and changed nothing.')).toBeNull()
    expect(parseReply('Nothing to do: {"reply": "ok"}')).toBeNull()
    expect(parseReply('Here: {"reply": 3, "ops": []}')).toBeNull()
  })
})

describe('validateOps', () => {
  it('drops ops on unknown or closed ids', () => {
    const open = fromSession('Open follow-up')
    const other = fromSession('Another open follow-up')
    const closed = fromSession('Closed follow-up')
    closeTodo(db, closed, 'chad', 'closed')
    const ops: unknown[] = [
      { op: 'close', id: 'nope', why: 'gone' },
      { op: 'close', id: closed, why: 'already done' },
      { op: 'edit', id: closed, text: 'Reworded' },
      { op: 'merge', keep: open, drop: [closed] },
      { op: 'merge', keep: 'nope', drop: [open] },
      { op: 'add', text: 'From nowhere', due: null, from: 'missing-input' },
      { op: 'close', id: open, why: 'done in the session' },
      // The close above leaves it closed for the rest of the batch.
      { op: 'edit', id: open, due: '2026-12-01' },
      { op: 'merge', keep: other, drop: [open] },
    ]
    const { valid, dropped } = validateOps(db, ops, { fromChad: false, mode: 'edits' })
    expect(opsOf(valid)).toEqual([{ op: 'close', id: open, why: 'done in the session' }])
    expect(dropped.map((d) => d.op)).toEqual([ops[0], ops[1], ops[2], ops[3], ops[4], ops[5], ops[7], ops[8]])
    for (const d of dropped) expect(d.why).toMatch(/\S/)
  })

  it('drops a merge across kinds, keeping one within a kind', () => {
    const yours = fromSession('Send the deck')
    const check = fromSession('Look at the deck export')
    const otherCheck = fromSession('Look at the deck export again')
    db.prepare("UPDATE todos SET kind = 'check' WHERE id IN (?, ?)").run(check, otherCheck)
    const across = { op: 'merge', keep: yours, drop: [check] }
    const within = { op: 'merge', keep: check, drop: [otherCheck] }
    const { valid, dropped } = validateOps(db, [across, within], { fromChad: false, mode: 'edits' })
    expect(opsOf(valid)).toEqual([within])
    expect(dropped).toEqual([{ op: across, why: 'merges tasks of different kinds' }])
  })

  it('drops a merge across kinds made by an earlier edit in the same batch', () => {
    const a = fromSession('Look at the deck export')
    const b = fromSession('Send the deck')
    const edit = { op: 'edit', id: a, kind: 'check' }
    const merge = { op: 'merge', keep: b, drop: [a] }
    const { valid, dropped } = validateOps(db, [edit, merge], { fromChad: false, mode: 'edits' })
    expect(opsOf(valid)).toEqual([edit])
    expect(dropped).toEqual([{ op: merge, why: 'merges tasks of different kinds' }])
  })

  it('drops ops that are not of the contract', () => {
    const open = fromSession('Open follow-up')
    const ops: unknown[] = [
      null,
      'close it',
      { op: 'delete', id: open },
      { op: 'close', id: open },
      { op: 'close', id: open, why: '   ' },
      { op: 'close', id: open, why: 'w'.repeat(201) },
      { op: 'merge', keep: open, drop: [] },
      { op: 'merge', keep: open, drop: [open] },
      { op: 'edit', id: open },
      { op: 'edit', id: open, due: 'Friday' },
      { op: 'add', text: 'Bad due', due: '12/01/2026', from: null },
      { op: 'add', text: 42, due: null, from: null },
    ]
    const { valid, dropped } = validateOps(db, ops, { fromChad: false, mode: 'edits' })
    expect(opsOf(valid)).toEqual([])
    expect(dropped).toHaveLength(ops.length)
  })

  it('drops add text outside 1 to 200 characters', () => {
    const ops = [add(''), add('   '), add('x'.repeat(201)), add('x'.repeat(200)), add('  y  ')]
    const { valid, dropped } = validateOps(db, ops, { fromChad: false, mode: 'edits' })
    expect(opsOf(valid)).toEqual([add('x'.repeat(200)), add('y')])
    expect(dropped.map((d) => d.op)).toEqual(ops.slice(0, 3))
    // An edit's new text follows the same rule.
    const id = fromSession('Placeholder')
    expect(opsOf(validateOps(db, [{ op: 'edit', id, text: 'z'.repeat(201) }], { fromChad: false, mode: 'edits' }).valid)).toEqual([])
    // A close's why is shown to Chad, so it is trimmed and held to the same bound.
    expect(opsOf(validateOps(db, [{ op: 'close', id, why: `  ${'w'.repeat(200)}  ` }], { fromChad: false, mode: 'edits' }).valid)).toEqual([{ op: 'close', id, why: 'w'.repeat(200) }])
  })

  it('drops an add matching an open item, case and spacing folded', () => {
    fromSession('Follow up with  Elvex')
    const closed = fromSession('Check the dashboard')
    closeTodo(db, closed, 'chad', 'closed')
    const ops = [add('  follow UP with elvex '), add('Check the dashboard'), add('check  THE dashboard')]
    const { valid, dropped } = validateOps(db, ops, { fromChad: false, mode: 'edits' })
    // A closed item does not block an add, but an add earlier in the same batch does.
    expect(opsOf(valid)).toEqual([add('Check the dashboard')])
    expect(dropped.map((d) => d.op)).toEqual([ops[0], ops[2]])
  })

  it('keeps at most 20 ops', () => {
    const ops = Array.from({ length: 23 }, (_, i) => add(`Follow-up ${i}`))
    const { valid, dropped } = validateOps(db, ops, { fromChad: false, mode: 'edits' })
    expect(opsOf(valid)).toEqual(ops.slice(0, 20))
    expect(dropped.map((d) => d.op)).toEqual(ops.slice(20))
  })

  it("drops Tasks' own edit of a manual todo, but keeps it when Chad asked", () => {
    const mine = manual('Call the vendor')
    const op: ForYouOp = { op: 'edit', id: mine, due: '2026-12-02' }
    expect(opsOf(validateOps(db, [op], { fromChad: false, mode: 'edits' }).valid)).toEqual([])
    expect(opsOf(validateOps(db, [op], { fromChad: true, mode: 'edits' }).valid)).toEqual([op])
  })
})

describe('applyBatch', () => {
  it("a manual todo's close becomes a proposal in edits mode", () => {
    const mine = manual('Call the vendor')
    const alsoMine = manual('Call the vendor back')
    const theirs = fromSession('Separate PR for the retry logic')
    const other = fromSession('Retry logic follow-up')
    const ops: ForYouOp[] = [
      { op: 'close', id: mine, why: 'called in the session' },
      { op: 'merge', keep: theirs, drop: [alsoMine] },
      { op: 'close', id: other, why: 'shipped' },
    ]
    const { valid } = validateOps(db, ops, { fromChad: false, mode: 'edits' })
    expect(opsOf(valid)).toEqual(ops)
    expect(valid.map((v) => v.disposition)).toEqual(['suggest', 'suggest', 'apply'])
    expect(applyBatch(db, valid, ctx())).toEqual({ applied: 1, suggested: 2 })
    expect(state(mine)).toBe('open')
    expect(state(alsoMine)).toBe('open')
    expect(state(theirs)).toBe('open')
    expect(state(other)).toBe('done')
    expect(suggestionRows()).toEqual([
      { op: JSON.stringify(ops[0]), target_id: mine, batch_id: 'batch-1', state: 'pending' },
      { op: JSON.stringify(ops[1]), target_id: theirs, batch_id: 'batch-1', state: 'pending' },
    ])
  })

  it("Chad's own request closes a manual todo in either mode", () => {
    for (const mode of ['edits', 'suggests'] as const) {
      const mine = manual(`Call the vendor (${mode})`)
      const op: ForYouOp = { op: 'close', id: mine, why: 'Chad said it is done' }
      const { valid } = validateOps(db, [op], { fromChad: true, mode })
      expect(applyBatch(db, valid, ctx(true))).toEqual({ applied: 1, suggested: 0 })
      expect(state(mine)).toBe('done')
    }
    expect(suggestionRows()).toEqual([])
  })

  describe('task kinds', () => {
    const todoNamed = (text: string) => listTodos(db, Date.now(), []).todos.find((t) => t.text === text)!

    it('an add with a kind creates a todo of that kind', () => {
      const { valid } = validateOps(db, [add('Look at the iOS build', { kind: 'check' })], { fromChad: false, mode: 'edits' })
      expect(applyBatch(db, valid, ctx())).toEqual({ applied: 1, suggested: 0 })
      expect(todoNamed('Look at the iOS build').kind).toBe('check')
    })

    it('a turn add with no kind or an unknown kind is dropped, naming the kind', () => {
      const noKind = { op: 'add', text: 'No kind', due: null, from: null }
      const urgent = { op: 'add', text: 'Urgent kind', due: null, from: null, kind: 'urgent' }
      const { valid, dropped } = validateOps(db, [noKind, urgent], { fromChad: false, mode: 'edits' })
      expect(valid).toEqual([])
      expect(dropped.map((d) => d.why)).toEqual(['Invalid todo kind undefined', 'Invalid todo kind urgent'])
    })

    it('a Tell add with no kind is yours, and one with a bad kind is still dropped', () => {
      const bare = { op: 'add', text: 'Call the bank', due: null, from: null }
      const bad = { op: 'add', text: 'Bad kind', due: null, from: null, kind: 'urgent' }
      const { valid, dropped } = validateOps(db, [bare, bad], { fromChad: true, mode: 'edits' })
      expect(opsOf(valid)).toEqual([{ op: 'add', text: 'Call the bank', due: null, from: null, kind: 'yours' }])
      expect(dropped).toHaveLength(1)
    })

    it('an edit with a kind changes the kind', () => {
      const id = fromSession('Verify the release')
      expect(todoNamed('Verify the release').kind).toBe('yours')
      const { valid } = validateOps(db, [{ op: 'edit', id, kind: 'agent' }], { fromChad: false, mode: 'edits' })
      expect(applyBatch(db, valid, ctx())).toEqual({ applied: 1, suggested: 0 })
      expect(todoNamed('Verify the release').kind).toBe('agent')
    })

    it('an edit with kind null changes no kind and keeps its text and due changes; a Tell add with kind null is yours', () => {
      const id = fromSession('Verify the release')
      const edit = { op: 'edit', id, text: 'Verify the release notes', due: '2026-12-10', kind: null }
      const onlyNull = { op: 'edit', id, kind: null }
      const { valid, dropped } = validateOps(db, [edit, onlyNull], { fromChad: false, mode: 'edits' })
      expect(opsOf(valid)).toEqual([{ op: 'edit', id, text: 'Verify the release notes', due: '2026-12-10' }])
      expect(dropped).toEqual([{ op: onlyNull, why: 'changes nothing' }])
      expect(applyBatch(db, valid, ctx())).toEqual({ applied: 1, suggested: 0 })
      expect(todoNamed('Verify the release notes')).toMatchObject({ kind: 'yours', dueOn: '2026-12-10' })

      const tell = validateOps(db, [{ op: 'add', text: 'Call the bank', due: null, from: null, kind: null }], { fromChad: true, mode: 'edits' })
      expect(opsOf(tell.valid)).toEqual([{ op: 'add', text: 'Call the bank', due: null, from: null, kind: 'yours' }])
      const turn = validateOps(db, [{ op: 'add', text: 'Call the bank', due: null, from: null, kind: null }], { fromChad: false, mode: 'edits' })
      expect(turn.dropped.map((d) => d.why)).toEqual(['Invalid todo kind null'])
    })

    it("a close op's why is stored as the todo's closeWhy", () => {
      const id = fromSession('Ship the fix')
      const { valid } = validateOps(db, [{ op: 'close', id, why: 'merged in the session' }], { fromChad: false, mode: 'edits' })
      expect(applyBatch(db, valid, ctx())).toEqual({ applied: 1, suggested: 0 })
      expect(todoNamed('Ship the fix').closeWhy).toBe('merged in the session')
    })
  })

  it("a Tell add is manual, so a later turn batch's close of it becomes a proposal", () => {
    const { valid } = validateOps(db, [add('Call the landlord')], { fromChad: true, mode: 'edits' })
    expect(applyBatch(db, valid, ctx(true))).toEqual({ applied: 1, suggested: 0 })
    const told = db.prepare(`SELECT id, origin, created_by FROM todos WHERE text = 'Call the landlord'`).get() as { id: string; origin: string; created_by: string }
    expect(told).toMatchObject({ origin: 'manual', created_by: 'for_you' })
    // A turn batch may not edit it and may only propose closing it.
    const later = validateOps(db, [{ op: 'edit', id: told.id, due: '2026-12-05' }, { op: 'close', id: told.id, why: 'called in the session' }], { fromChad: false, mode: 'edits' })
    expect(opsOf(later.valid)).toEqual([{ op: 'close', id: told.id, why: 'called in the session' }])
    expect(applyBatch(db, later.valid, ctx())).toEqual({ applied: 0, suggested: 1 })
    expect(state(told.id)).toBe('open')
  })

  it('suggests mode stores every op as pending and changes nothing', () => {
    const theirs = fromSession('Separate PR for the retry logic')
    const other = fromSession('Retry logic follow-up')
    const third = fromSession('Retry logic, again')
    const input = queueInput()
    const ops: ForYouOp[] = [
      add('Check the Vale dashboard on iOS', { from: input.id }),
      { op: 'close', id: theirs, why: 'shipped' },
      { op: 'edit', id: other, text: 'Retry logic follow-up, second pass' },
      { op: 'merge', keep: other, drop: [third] },
    ]
    const before = events().length
    const { valid } = validateOps(db, ops, { fromChad: false, mode: 'suggests' })
    expect(applyBatch(db, valid, ctx(false, [input]))).toEqual({ applied: 0, suggested: 4 })
    expect(events()).toHaveLength(before)
    expect(listTodos(db, Date.now(), []).todos.map((t) => [t.text, t.state])).toEqual([
      ['Retry logic, again', 'open'],
      ['Retry logic follow-up', 'open'],
      ['Separate PR for the retry logic', 'open'],
    ])
    expect(suggestionRows().map((s) => [JSON.parse(s.op), s.target_id, s.state])).toEqual([
      [ops[0], null, 'pending'],
      [ops[1], theirs, 'pending'],
      [ops[2], other, 'pending'],
      [ops[3], other, 'pending'],
    ])
  })

  it('an applied batch writes one event per change with the batch id', () => {
    const a = fromSession('First follow-up')
    const b = fromSession('Second follow-up')
    const c = fromSession('Third follow-up')
    const d = fromSession('Fourth follow-up')
    const input = queueInput({ provider: 'claude', native_ref: '00000000-0000-4000-8000-00000000cc09', turn_key: 'abcdef0123456789' })
    const before = events().length
    const ops: ForYouOp[] = [
      add('Check the Vale dashboard on iOS', { from: input.id, due: '2026-12-03' }),
      add('Ping the vendor'),
      { op: 'close', id: a, why: 'shipped' },
      { op: 'edit', id: b, text: 'Second follow-up, reworded', due: '2026-12-04' },
      // An edit that changes nothing writes nothing.
      { op: 'edit', id: d, text: 'Fourth follow-up' },
      { op: 'merge', keep: b, drop: [c] },
    ]
    const { valid } = validateOps(db, ops, { fromChad: false, mode: 'edits' })
    expect(applyBatch(db, valid, ctx(false, [input]))).toEqual({ applied: 5, suggested: 0 })
    const written = events().slice(before)
    expect(written.map((e) => e.kind)).toEqual(['added', 'added', 'closed', 'edited', 'merged'])
    for (const e of written) expect(e).toMatchObject({ by: 'for_you', batch_id: 'batch-1' })
    expect(written.map((e) => e.todo_id).slice(2)).toEqual([a, b, c])

    // The add from a turn ending carries that session as its source and the turn's key.
    const added = db.prepare(`SELECT * FROM todos WHERE text = 'Check the Vale dashboard on iOS'`).get() as Record<string, unknown>
    expect(added).toMatchObject({
      origin: 'session', source_provider: 'claude', source_ref: '00000000-0000-4000-8000-00000000cc09', source_turn: 'abcdef0123456789',
      due_on: '2026-12-03', created_by: 'for_you',
    })
    const loose = db.prepare(`SELECT * FROM todos WHERE text = 'Ping the vendor'`).get() as Record<string, unknown>
    expect(loose).toMatchObject({ origin: 'session', source_provider: null, source_ref: null, source_turn: null })
  })

  it('a batch whose op fails part way changes nothing', () => {
    const a = fromSession('First follow-up')
    const before = events().length
    // Validation is skipped here on purpose: the second op names a todo that does not exist.
    const ops: ForYouOp[] = [{ op: 'close', id: a, why: 'shipped' }, { op: 'close', id: 'nope', why: 'gone' }]
    expect(() => applyBatch(db, ops.map((op) => ({ op, disposition: 'apply' as const })), ctx())).toThrow(/Unknown todo/)
    expect(state(a)).toBe('open')
    expect(events()).toHaveLength(before)
  })
})

describe('follow-ups from a sent session', () => {
  const SENT_REF = '019a0000-0000-7000-8000-00000000cc09'

  it("an add taken from a sent session's turn lands in the group its task was sent from", () => {
    const { group } = sentInGroup('Fix the retry', SENT_REF)
    const input = queueInput({ native_ref: SENT_REF })
    const { valid } = validateOps(db, [add('Check the retry on iOS', { from: input.id })], { fromChad: false, mode: 'edits' })
    expect(applyBatch(db, valid, ctx(false, [input]))).toEqual({ applied: 1, suggested: 0 })
    const added = listTodos(db, Date.now(), []).todos.find((t) => t.text === 'Check the retry on iOS')!
    expect(added.groupId).toBe(group)
  })

  it("an add joins the sent task's group only when it is of the group's kind", () => {
    const { todo, group } = sentInGroup('Fix the retry', SENT_REF)
    db.prepare("UPDATE todos SET kind = 'agent' WHERE id = ?").run(todo)
    const input = queueInput({ native_ref: SENT_REF })
    const ops = [add('Look at the retry on iOS', { from: input.id, kind: 'check' }), add('Fix the backoff too', { from: input.id, kind: 'agent' })]
    const { valid } = validateOps(db, ops, { fromChad: false, mode: 'edits' })
    expect(applyBatch(db, valid, ctx(false, [input]))).toEqual({ applied: 2, suggested: 0 })
    const todos = listTodos(db, Date.now(), []).todos
    expect(todos.find((t) => t.text === 'Look at the retry on iOS')!.groupId).toBeNull()
    expect(todos.find((t) => t.text === 'Fix the backoff too')!.groupId).toBe(group)
  })

  it('a check added from a turn of a session marked done before the batch applied stays open in the batch; the reconcile after closes it', () => {
    const ref = '019a0000-0000-7000-8000-00000000cc09'
    const session = upsertExternalSession(db, { provider: 'codex', nativeRef: ref, folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
    const input = queueInput({ native_ref: ref })
    // Chad marks the session done while its finished turn still waits in the batch queue.
    expect(setSessionDone(db, { type: 'outside', id: session }, true)).toBe(0)
    const ops = [add('Try the build on iOS', { from: input.id, kind: 'check' }), add('Fix the backoff too', { from: input.id, kind: 'agent' })]
    const { valid } = validateOps(db, ops, { fromChad: false, mode: 'edits' })
    expect(applyBatch(db, valid, ctx(false, [input]))).toEqual({ applied: 2, suggested: 0 })
    const added = () => listTodos(db, Date.now(), []).todos.find((t) => t.text === 'Try the build on iOS')!
    expect(added().state).toBe('open')
    expect(closeChecksOfDoneSessions(db)).toBe(1)
    expect(added()).toMatchObject({ state: 'done', closeWhy: 'session marked done', closedBy: 'for_you' })
    expect(listTodos(db, Date.now(), []).todos.find((t) => t.text === 'Fix the backoff too')!.state).toBe('open')
  })

  it('an edit that makes a task a check of a done session, then a merge that drops it, applies as one batch: it ends merged', () => {
    const ref = '00000000-0000-4000-8000-00000000cc01'
    const session = upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
    const x = fromSession('Look at the release build')
    const y = createTodo(db, { text: 'Look at the release', by: 'for_you', origin: 'session', kind: 'check', source: { provider: 'claude', nativeRef: '00000000-0000-4000-8000-00000000cc02' } }).id
    expect(setSessionDone(db, { type: 'outside', id: session }, true)).toBe(0)
    const ops: ForYouOp[] = [{ op: 'edit', id: x, kind: 'check' }, { op: 'merge', keep: y, drop: [x] }]
    const { valid, dropped } = validateOps(db, ops, { fromChad: false, mode: 'edits' })
    expect(dropped).toEqual([])
    expect(applyBatch(db, valid, ctx())).toEqual({ applied: 2, suggested: 0 })
    expect(closeChecksOfDoneSessions(db)).toBe(0)
    const merged = listTodos(db, Date.now(), []).todos.find((t) => t.id === x)!
    expect(merged).toMatchObject({ kind: 'check', state: 'dismissed', lastEvent: { kind: 'merged' } })
  })

  it("an accepted add stored before kinds (no kind) is yours, and joins the sent task's group only when that group is yours", () => {
    const { todo, group } = sentInGroup('Fix the retry', SENT_REF)
    db.prepare("UPDATE todos SET kind = 'agent' WHERE id = ?").run(todo)
    const input = queueInput({ native_ref: SENT_REF })
    applyBatch(db, [suggested(add('Stored before kinds', { from: input.id }))], ctx(false, [input]))
    db.prepare("UPDATE todo_suggestions SET op = json_remove(op, '$.kind')").run()
    const [row] = db.prepare('SELECT id, op FROM todo_suggestions').all() as { id: string; op: string }[]
    expect(JSON.parse(row!.op)).not.toHaveProperty('kind')
    expect(acceptSuggestion(db, row!.id)).toBe(true)
    const added = listTodos(db, Date.now(), []).todos.find((t) => t.text === 'Stored before kinds')!
    expect(added.kind).toBe('yours')
    expect(added.groupId).toBeNull()
    expect(groupOf(todo)).toBe(group)
  })

  it('an add from an unrelated turn, or with no turn, is in no group', () => {
    sentInGroup('Fix the retry', SENT_REF)
    const other = queueInput()
    const { valid } = validateOps(db, [add('From elsewhere', { from: other.id }), add('From nowhere')], { fromChad: false, mode: 'edits' })
    applyBatch(db, valid, ctx(false, [other]))
    const todos = listTodos(db, Date.now(), []).todos
    expect(todos.find((t) => t.text === 'From elsewhere')!.groupId).toBeNull()
    expect(todos.find((t) => t.text === 'From nowhere')!.groupId).toBeNull()
  })

  it('the same session ref under another provider is not the sent session', () => {
    sentInGroup('Fix the retry', SENT_REF, 'claude')
    const input = queueInput({ native_ref: SENT_REF })
    const { valid } = validateOps(db, [add('Codex follow-up', { from: input.id })], { fromChad: false, mode: 'edits' })
    applyBatch(db, valid, ctx(false, [input]))
    expect(listTodos(db, Date.now(), []).todos.find((t) => t.text === 'Codex follow-up')!.groupId).toBeNull()
  })

  it('a dissolved group is not inherited', () => {
    const { group } = sentInGroup('Fix the retry', SENT_REF)
    dissolveTaskGroup(db, group, 'chad')
    const input = queueInput({ native_ref: SENT_REF })
    const { valid } = validateOps(db, [add('After the dissolve', { from: input.id })], { fromChad: false, mode: 'edits' })
    applyBatch(db, valid, ctx(false, [input]))
    expect(listTodos(db, Date.now(), []).todos.find((t) => t.text === 'After the dissolve')!.groupId).toBeNull()
  })

  it('an accepted suggested add lands in the group too', () => {
    const { group } = sentInGroup('Fix the retry', SENT_REF)
    const input = queueInput({ native_ref: SENT_REF })
    const { valid } = validateOps(db, [add('Suggested follow-up', { from: input.id })], { fromChad: false, mode: 'suggests' })
    applyBatch(db, valid, ctx(false, [input]))
    const [row] = db.prepare('SELECT id FROM todo_suggestions').all() as { id: string }[]
    expect(acceptSuggestion(db, row!.id)).toBe(true)
    const added = (db.prepare("SELECT id FROM todos WHERE text = 'Suggested follow-up'").get() as { id: string }).id
    expect(groupOf(added)).toBe(group)
  })
})

describe('suggestions', () => {
  const pendingId = () => (db.prepare(`SELECT id FROM todo_suggestions WHERE state = 'pending' ORDER BY rowid DESC`).get() as { id: string }).id
  const suggestionState = (id: string) => (db.prepare('SELECT state FROM todo_suggestions WHERE id = ?').get(id) as { state: string }).state

  it('accepting a suggestion whose target closed marks it stale', () => {
    const theirs = fromSession('Separate PR for the retry logic')
    applyBatch(db, [suggested({ op: 'close', id: theirs, why: 'shipped' })], ctx())
    const id = pendingId()
    closeTodo(db, theirs, 'chad', 'dismissed')
    expect(acceptSuggestion(db, id)).toBe(true)
    expect(suggestionState(id)).toBe('stale')
    expect(state(theirs)).toBe('dismissed')
    // A suggestion that is no longer pending is left alone.
    expect(acceptSuggestion(db, id)).toBe(false)
    expect(dismissSuggestion(db, id)).toBe(false)
    expect(() => acceptSuggestion(db, 'nope')).toThrow(/Unknown suggestion/)
  })

  it('accepting applies the op and records the change; dismissing changes nothing but the suggestion', () => {
    const mine = manual('Call the vendor')
    const input = queueInput({ provider: 'claude', native_ref: '00000000-0000-4000-8000-00000000cc07' })
    applyBatch(db, validateOps(db, [{ op: 'close', id: mine, why: 'called in the session' }], { fromChad: false, mode: 'edits' }).valid, ctx())
    const close = pendingId()
    applyBatch(db, [suggested(add('Check the Vale dashboard on iOS', { from: input.id }))], ctx(false, [input]))
    const addition = pendingId()
    applyBatch(db, [suggested(add('Ping the vendor'))], ctx())
    const declined = pendingId()

    expect(acceptSuggestion(db, close)).toBe(true)
    expect(suggestionState(close)).toBe('accepted')
    expect(state(mine)).toBe('done')
    expect(acceptSuggestion(db, addition)).toBe(true)
    expect(db.prepare(`SELECT source_ref FROM todos WHERE text = 'Check the Vale dashboard on iOS'`).get()).toEqual({ source_ref: '00000000-0000-4000-8000-00000000cc07' })
    const before = events().length
    expect(dismissSuggestion(db, declined)).toBe(true)
    expect(suggestionState(declined)).toBe('dismissed')
    expect(events()).toHaveLength(before)
    expect(listTodos(db, Date.now(), []).suggestions).toEqual([])
  })

  it('a merge whose dropped task changed kind since it was suggested goes stale on accept', () => {
    const x = fromSession('Look at the deck export')
    const y = fromSession('Send the deck')
    applyBatch(db, [suggested({ op: 'merge', keep: y, drop: [x] })], ctx())
    const id = pendingId()
    updateTodo(db, x, { kind: 'check' }, 'chad')
    expect(acceptSuggestion(db, id)).toBe(true)
    expect(suggestionState(id)).toBe('stale')
    expect(state(x)).toBe('open')
    expect(listTodos(db, Date.now(), []).todos.find((t) => t.id === x)!.kind).toBe('check')
  })

  it('an add that now matches an open item goes stale on accept', () => {
    applyBatch(db, [suggested(add('Ping the vendor'))], ctx())
    const id = pendingId()
    manual('ping  the VENDOR')
    expect(acceptSuggestion(db, id)).toBe(true)
    expect(suggestionState(id)).toBe('stale')
    expect(db.prepare('SELECT count(*) AS n FROM todos').get()).toEqual({ n: 1 })
  })
})

describe('readInputs', () => {
  it('reads queued turn endings by id, skipping unknown ids', () => {
    const one = queueInput()
    expect([...readInputs(db, [one.id, 'nope']).entries()]).toEqual([[one.id, one]])
  })
})

describe('the prompt', () => {
  const spec = readFileSync(join(__dirname, '../../../docs/superpowers/specs/2026-11-30-for-you-design.md'), 'utf8')

  it('carries the JSON contract and the follow-up definition verbatim from the spec', () => {
    const contract = /### Output contract[\s\S]*?```json\n([\s\S]*?)```/.exec(spec)![1]!.trim()
    expect(FOR_YOU_SYSTEM_PROMPT).toContain(contract)
    const followUp = /\*\*Follow-up, not Needs you\*\*: the prompt tells it to (.*)$/m.exec(spec)![1]!
    expect(followUp).toMatch(/^add only things Chad would come back to later/)
    expect(FOR_YOU_SYSTEM_PROMPT).toContain(followUp)
    // The manual-todo rule and the 20-op cap ride along, so the session knows what will be refused.
    expect(FOR_YOU_SYSTEM_PROMPT).toMatch(/manual/i)
    expect(FOR_YOU_SYSTEM_PROMPT).toContain('20')
  })

  it('builds batch and tell messages as JSON over the open list', () => {
    const mine = manual('Call the vendor')
    const theirs = fromSession('Separate PR for the retry logic')
    closeTodo(db, fromSession('Closed follow-up'), 'chad', 'closed')
    const list = listTodos(db, Date.now(), []).todos
    const input = queueInput({ app_summary: JSON.stringify({ headline: 'Placeholder' }), wrap_up: 'Placeholder wrap-up' })

    const batch = JSON.parse(batchMessage(list, [input], NO_EXTRA)) as { open: { id: string; origin: string }[]; turnEndings: Record<string, unknown>[] }
    expect(batch.open.map((t) => t.id).sort()).toEqual([mine, theirs].sort())
    expect(batch.open.find((t) => t.id === mine)).toEqual({ id: mine, text: 'Call the vendor', kind: 'yours', due: null, origin: 'manual', source: null })
    expect(batch.turnEndings).toEqual([
      {
        id: input.id, provider: 'codex', session: 'Placeholder session', folder: '/placeholder/folder',
        finalText: 'Placeholder answer', appSummary: { headline: 'Placeholder' }, wrapUp: 'Placeholder wrap-up',
      },
    ])

    // A stored summary that does not parse is left out rather than failing the batch.
    const broken = queueInput({ app_summary: '{ not json' })
    expect((JSON.parse(batchMessage(list, [broken], NO_EXTRA)) as { turnEndings: { appSummary: unknown }[] }).turnEndings[0]!.appSummary).toBeNull()

    expect(batch).toMatchObject({ screenedOut: [] })
    expect(batch.turnEndings[0]).not.toHaveProperty('forTasks')

    const tell = JSON.parse(tellMessage(list, 'Close the vendor one, I called them')) as Record<string, unknown>
    expect(tell).toEqual({ fromChad: 'Close the vendor one, I called them', open: batch.open })
  })

  it('sends a task whose kind is null (never had one) as kind null, and tells the session Orbit labels those itself', () => {
    const old = fromSession('Made before kinds')
    const fresh = fromSession('Made since kinds')
    const list = listTodos(db, Date.now(), []).todos.map((t) => (t.id === old ? { ...t, kind: null } : t))
    const kinds = (open: { id: string; kind: string | null }[]) => Object.fromEntries(open.map((t) => [t.id, t.kind]))
    const batch = JSON.parse(batchMessage(list, [], NO_EXTRA)) as { open: { id: string; kind: string | null }[] }
    expect(kinds(batch.open)).toEqual({ [old]: null, [fresh]: 'yours' })
    const tell = JSON.parse(tellMessage(list, 'Anything new?')) as { open: { id: string; kind: string | null }[] }
    expect(kinds(tell.open)).toEqual({ [old]: null, [fresh]: 'yours' })
    expect(FOR_YOU_SYSTEM_PROMPT).toContain(
      'An entry whose "kind" is null was made before kinds existed: Orbit labels those itself, so leave their kind alone.',
    )
  })

  it('words follow-ups and kinds role-neutrally, with no pronoun for the user, and keeps yours for real doubt', () => {
    expect(FOR_YOU_SYSTEM_PROMPT).toContain('checks of a change')
    expect(FOR_YOU_SYSTEM_PROMPT).not.toMatch(/\b(he|him|his|she|her)\b/i)
    expect(FOR_YOU_SYSTEM_PROMPT).not.toContain('When unsure between yours and either, it is yours.')
    expect(FOR_YOU_SYSTEM_PROMPT).toContain('it is yours only in real doubt')
  })

  it('tells the session about screened-out tasks and turn endings from sent sessions', () => {
    expect(FOR_YOU_SYSTEM_PROMPT).toContain(
      '"screenedOut" lists recent tasks an independent check judged not worth sending, with why; do not add tasks like these.',
    )
    expect(FOR_YOU_SYSTEM_PROMPT).toContain(
      'A turn ending with "forTasks" comes from a session sent to do those todos; close the ones it shows done (propose for manual ones).',
    )
  })

  it('a batch carries the screened-out tasks it is given, in order, and forTasks only on turn endings from a sent session', () => {
    const list = listTodos(db, Date.now(), []).todos
    const sent = queueInput()
    const other = queueInput()
    const screenedOut = Array.from({ length: 3 }, (_, i) => ({ text: `Vague ${i}`, verdict: 'needs_detail' as const, reason: `Too vague ${i}` }))
    const batch = JSON.parse(batchMessage(list, [sent, other], { screenedOut, forTasks: { [sent.id]: ['t1'] } })) as {
      screenedOut: unknown[]
      turnEndings: Record<string, unknown>[]
    }
    expect(batch.screenedOut).toEqual(screenedOut)
    expect(batch.turnEndings[0]).toMatchObject({ id: sent.id, forTasks: ['t1'] })
    expect(batch.turnEndings[1]!.id).toBe(other.id)
    expect(batch.turnEndings[1]).not.toHaveProperty('forTasks')
  })
})
