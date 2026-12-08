// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KIND_DEFINITIONS } from '../../../src/main/foryou/kinds'
import { KIND_CHUNK, relabelKinds } from '../../../src/main/foryou/relabel'
import { TASKS, validate } from '../../../src/main/housekeeping/prompts'
import { HousekeepingOffError, type Housekeeper, type HousekeepingResult, type HousekeepingTask } from '../../../src/main/housekeeping/types'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { upsertExternalSession } from '../../../src/main/store/external'
import { createTaskGroup, undoBatch } from '../../../src/main/store/taskGroups'
import { closeTodo, createTodo, listTodos, reopenTodo, setSessionDone, unlabeledTodoIds, updateTodo } from '../../../src/main/store/todos'

interface KindInput {
  tasks: { id: string; text: string; source: string | null }[]
}

class FakeHousekeeper implements Housekeeper {
  readonly calls: { task: HousekeepingTask; input: KindInput }[] = []
  constructor(private readonly answer: (input: KindInput, call: number) => unknown) {}
  async run<T>(task: HousekeepingTask, input: string): Promise<HousekeepingResult<T>> {
    const parsed = JSON.parse(input) as KindInput
    this.calls.push({ task, input: parsed })
    return { value: this.answer(parsed, this.calls.length) as T, model: 'haiku-test', backend: 'claude', ms: 1 }
  }
}

let root: string
let db: DatabaseSync
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-relabel-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** A session task as the kinds migration left it: yours, with no kind_at. */
function fromSession(text: string): string {
  const id = labeled(text)
  db.prepare('UPDATE todos SET kind_at = NULL WHERE id = ?').run(id)
  return id
}
/** A session task made since kinds: kind_at is set from the start. */
const labeled = (text: string) =>
  createTodo(db, { text, by: 'for_you', origin: 'session', source: { provider: 'claude', nativeRef: '00000000-0000-4000-8000-00000000cc01' } }).id
const manual = (text: string) => createTodo(db, { text, by: 'chad', origin: 'manual' }).id
const row = (id: string) => listTodos(db, Date.now(), []).todos.find((t) => t.id === id)
const kindOf = (id: string) => row(id)!.kind
let notified = 0
beforeEach(() => {
  notified = 0
})
const deps = (hk: Housekeeper | null) => ({ db, housekeeper: () => hk, notify: () => void notified++ })
const kindAtOf = (id: string) => (db.prepare('SELECT kind_at FROM todos WHERE id = ?').get(id) as { kind_at: number | null }).kind_at
const batchesOf = () => (db.prepare('SELECT DISTINCT batch_id AS b FROM todo_events WHERE batch_id IS NOT NULL').all() as { b: string }[]).map((r) => r.b)

describe('relabelKinds', () => {
  it('labels open session tasks in one batch, undoBatch reverses it, and manual tasks stay yours', async () => {
    const a = fromSession('Fix the retry bug')
    const b = fromSession('Try the new build')
    const c = fromSession('Call Jack back')
    const m = manual('Send the deck')
    const hk = new FakeHousekeeper(() => ({
      tasks: [
        { id: a, kind: 'agent' },
        { id: b, kind: 'check' },
        { id: c, kind: 'yours' },
        { id: m, kind: 'agent' },
      ],
    }))

    expect(await relabelKinds(deps(hk))).toBe('done')

    expect(hk.calls).toHaveLength(1)
    expect(hk.calls[0]!.task).toBe('kind_tasks')
    expect(hk.calls[0]!.input.tasks.map((t) => t.id).sort()).toEqual([a, b, c].sort())
    expect([a, b, c, m].map(kindOf)).toEqual(['agent', 'check', 'yours', 'yours'])
    const batches = batchesOf()
    expect(batches).toHaveLength(1)

    expect(undoBatch(db, batches[0]!)).toBe(true)
    expect([a, b, c, m].map(kindOf)).toEqual(['yours', 'yours', 'yours', 'yours'])
  })

  it('undoing the relabel leaves the task labeled, so it is not asked about again', async () => {
    const t = fromSession('Fix the retry bug')
    await relabelKinds(deps(new FakeHousekeeper(() => ({ tasks: [{ id: t, kind: 'agent' }] }))))
    expect(kindOf(t)).toBe('agent')
    expect(undoBatch(db, batchesOf()[0]!)).toBe(true)
    expect(kindOf(t)).toBe('yours')
    expect(kindAtOf(t)).not.toBeNull()
    expect(unlabeledTodoIds(db).has(t)).toBe(false)
  })

  it('skips a task whose kind was set by hand to the kind it already had', async () => {
    const t = fromSession('Call Jack back')
    expect(updateTodo(db, t, { kind: 'yours' }, 'chad')).toBe(false)
    expect(kindAtOf(t)).not.toBeNull()
    const hk = new FakeHousekeeper(() => ({ tasks: [{ id: t, kind: 'agent' }] }))
    expect(await relabelKinds(deps(hk))).toBe('skipped')
    expect(hk.calls).toHaveLength(0)
    expect(kindOf(t)).toBe('yours')
  })

  it('takes a task whose kind changes out of its group', async () => {
    const a = fromSession('Fix the retry bug')
    const other = fromSession('Another yours')
    const g = createTaskGroup(db, { name: 'Retry', by: 'chad', todoIds: [a, other] }).id
    await relabelKinds(deps(new FakeHousekeeper(() => ({ tasks: [{ id: a, kind: 'agent' }] }))))
    expect(row(a)!.groupId).toBeNull()
    expect(row(other)!.groupId).toBe(g)
  })

  it('skips a second launch without asking the housekeeper again once every task is labeled', async () => {
    const t = fromSession('Fix the retry bug')
    const hk = new FakeHousekeeper(() => ({ tasks: [{ id: t, kind: 'yours' }] }))
    expect(await relabelKinds(deps(hk))).toBe('done')
    expect(await relabelKinds(deps(hk))).toBe('skipped')
    expect(hk.calls).toHaveLength(1)
  })

  it('asks again at the next launch about a task the answer left out, and only it', async () => {
    const a = fromSession('Fix the retry bug')
    const missed = fromSession('Try the new build')
    expect(await relabelKinds(deps(new FakeHousekeeper(() => ({ tasks: [{ id: a, kind: 'agent' }] }))))).toBe('done')
    expect(kindAtOf(missed)).toBeNull()
    const next = new FakeHousekeeper(() => ({ tasks: [{ id: missed, kind: 'check' }] }))
    expect(await relabelKinds(deps(next))).toBe('done')
    expect(next.calls.map((c) => c.input.tasks.map((t) => t.id))).toEqual([[missed]])
    expect(kindOf(missed)).toBe('check')
  })

  it('labels at the next launch a task closed during a finished pass and reopened after it', async () => {
    const a = fromSession('Fix the retry bug')
    const closed = fromSession('Closed while the pass ran')
    closeTodo(db, closed, 'chad', 'closed')
    expect(await relabelKinds(deps(new FakeHousekeeper(() => ({ tasks: [{ id: a, kind: 'yours' }] }))))).toBe('done')
    expect(reopenTodo(db, closed, 'chad')).toBe(true)
    const next = new FakeHousekeeper(() => ({ tasks: [{ id: closed, kind: 'agent' }] }))
    expect(await relabelKinds(deps(next))).toBe('done')
    expect(next.calls.map((c) => c.input.tasks.map((t) => t.id))).toEqual([[closed]])
    expect(kindOf(closed)).toBe('agent')
  })

  it('leaves unlabeled a task whose text changed while it was asked about, for the next launch to ask with the new text', async () => {
    const t = fromSession('Verify the export')
    const hk = new FakeHousekeeper(() => {
      updateTodo(db, t, { text: 'Write the export memo' }, 'chad')
      return { tasks: [{ id: t, kind: 'check' }] }
    })
    expect(await relabelKinds(deps(hk))).toBe('done')
    expect(kindOf(t)).toBe('yours')
    expect(kindAtOf(t)).toBeNull()
    const next = new FakeHousekeeper(() => ({ tasks: [{ id: t, kind: 'yours' }] }))
    await relabelKinds(deps(next))
    expect(next.calls[0]!.input.tasks).toEqual([{ id: t, text: 'Write the export memo', source: null }])
    expect(kindAtOf(t)).not.toBeNull()
  })

  it('reads the housekeeper when the call slot opens: turned off while waiting, it asks nothing and the pass is retryable', async () => {
    const t = fromSession('Fix the retry bug')
    let current: Housekeeper | null = new FakeHousekeeper(() => ({ tasks: [{ id: t, kind: 'agent' }] }))
    const asked = current as FakeHousekeeper
    const limit = <T>(fn: () => Promise<T>) => {
      // Housekeeping is turned off while the call waits for its slot.
      current = null
      return fn()
    }
    expect(await relabelKinds({ db, housekeeper: () => current, limit, notify: () => void notified++ })).toBe('failed')
    expect(asked.calls).toHaveLength(0)
    expect(kindAtOf(t)).toBeNull()
  })

  it("closes at once a task it makes a check whose session was marked done long ago, as the done mark's close", async () => {
    const ref = '00000000-0000-4000-8000-00000000cc01'
    const session = upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
    expect(setSessionDone(db, { type: 'outside', id: session }, true)).toBe(0)
    const old = fromSession('Try the old build')
    const agent = fromSession('Rerun the import')
    await relabelKinds(deps(new FakeHousekeeper(() => ({ tasks: [{ id: old, kind: 'check' }, { id: agent, kind: 'agent' }] }))))
    expect(row(old)).toMatchObject({ kind: 'check', state: 'done', closeWhy: 'session marked done' })
    expect(row(agent)).toMatchObject({ kind: 'agent', state: 'open' })
    // The close is the done mark's, after the chunk, not part of the relabel batch.
    const events = db.prepare("SELECT kind, batch_id FROM todo_events WHERE todo_id = ? ORDER BY rowid").all(old) as { kind: string; batch_id: string | null }[]
    expect(events.map((e) => e.kind)).toEqual(['added', 'edited', 'closed'])
    expect(events[2]!.batch_id).toMatch(new RegExp(`^session-done:outside:${session}:`))
    expect(events[1]!.batch_id).not.toBe(events[2]!.batch_id)
    // Un-marking the session reopens it with the checks the mark closed.
    expect(setSessionDone(db, { type: 'outside', id: session }, false)).toBe(1)
    expect(row(old)!.state).toBe('open')
  })

  it('a failed done-mark close after a chunk still tells the windows and finishes the pass; the sweep closes it later', async () => {
    const ref = '00000000-0000-4000-8000-00000000cc01'
    const session = upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
    setSessionDone(db, { type: 'outside', id: session }, true)
    const old = fromSession('Try the old build')
    db.exec(`CREATE TRIGGER no_mark_close BEFORE INSERT ON todo_events WHEN NEW.why = 'session marked done' BEGIN SELECT RAISE(ABORT, 'disk gone'); END`)
    const before = notified
    expect(await relabelKinds(deps(new FakeHousekeeper(() => ({ tasks: [{ id: old, kind: 'check' }] }))))).toBe('done')
    expect(notified).toBe(before + 1)
    expect(row(old)).toMatchObject({ kind: 'check', state: 'open' })
    db.exec('DROP TRIGGER no_mark_close')
  })

  it('undoing the relabel batch restores the kind of a check the done mark closed after it; the task stays closed, as yours', async () => {
    const ref = '00000000-0000-4000-8000-00000000cc01'
    const session = upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
    setSessionDone(db, { type: 'outside', id: session }, true)
    const old = fromSession('Try the old build')
    await relabelKinds(deps(new FakeHousekeeper(() => ({ tasks: [{ id: old, kind: 'check' }] }))))
    const relabel = (db.prepare("SELECT batch_id AS b FROM todo_events WHERE todo_id = ? AND kind = 'edited'").get(old) as { b: string }).b
    expect(undoBatch(db, relabel)).toBe(true)
    // Documented (relabelKinds): the kind goes back, the done mark's close stays, so it shows in Done this week as
    // yours, where its close is undone on its own; un-marking reopens only checks, so it leaves this one closed.
    expect(row(old)).toMatchObject({ kind: 'yours', state: 'done', closeWhy: 'session marked done' })
    expect(setSessionDone(db, { type: 'outside', id: session }, false)).toBe(0)
    expect(row(old)!.state).toBe('done')
  })

  it('fails with nothing changed when the housekeeper throws, HousekeepingOffError included, or is off', async () => {
    const a = fromSession('Fix the retry bug')
    for (const err of [new Error('boom'), new HousekeepingOffError()]) {
      const failing: Housekeeper = { run: () => Promise.reject(err) }
      const logs: string[] = []
      expect(await relabelKinds({ ...deps(failing), log: (m) => logs.push(m) })).toBe('failed')
      expect(logs[0]).toContain(err.message)
    }
    expect(await relabelKinds(deps(null))).toBe('failed')
    expect(kindOf(a)).toBe('yours')
    expect(kindAtOf(a)).toBeNull()
  })

  it('ignores an id it did not ask about, an unknown kind, a malformed entry and a task closed meanwhile', async () => {
    const a = fromSession('Fix the retry bug')
    const b = fromSession('Try the new build')
    const gone = fromSession('Closed while asked')
    const stranger = manual('Not asked about')
    const hk = new FakeHousekeeper(() => {
      closeTodo(db, gone, 'chad', 'closed')
      return { tasks: [{ id: 'invented', kind: 'agent' }, { id: stranger, kind: 'agent' }, { id: a, kind: 'sparkly' }, 7, null, { id: gone, kind: 'agent' }, { id: b, kind: 'check' }] }
    })
    expect(await relabelKinds(deps(hk))).toBe('done')
    expect([a, b, stranger].map(kindOf)).toEqual(['yours', 'check', 'yours'])
    expect(row(gone)!.kind).toBe('yours')
  })

  it('asks in chunks, keeps the chunks applied when a later one fails, and finishes the rest on the next launch', async () => {
    const ids = Array.from({ length: KIND_CHUNK + 5 }, (_, i) => fromSession(`Task ${i}`))
    const failing = new FakeHousekeeper((input, call) => {
      if (call === 2) throw new Error('second call down')
      return { tasks: input.tasks.map((t) => ({ id: t.id, kind: 'agent' })) }
    })
    expect(await relabelKinds(deps(failing))).toBe('failed')
    expect(failing.calls.map((c) => c.input.tasks.length)).toEqual([KIND_CHUNK, 5])
    expect(ids.filter((id) => kindOf(id) === 'agent')).toHaveLength(KIND_CHUNK)

    const ok = new FakeHousekeeper((input) => ({ tasks: input.tasks.map((t) => ({ id: t.id, kind: 'check' })) }))
    expect(await relabelKinds(deps(ok))).toBe('done')
    // The labeled chunk is no longer yours, so only the five left are asked about.
    expect(ok.calls.map((c) => c.input.tasks.length)).toEqual([5])
    expect(ids.filter((id) => kindOf(id) === 'check')).toHaveLength(5)
  })

  it('asks only tasks that never had a kind, and runs each call through the limit it was given', async () => {
    const migrated = fromSession('Fix the retry bug')
    const since = labeled('Labeled yours by the Tasks session')
    const hk = new FakeHousekeeper((input) => ({ tasks: input.tasks.map((t) => ({ id: t.id, kind: 'agent' })) }))
    let limited = 0
    const limit = <T>(fn: () => Promise<T>) => {
      limited++
      return fn()
    }
    expect(await relabelKinds({ ...deps(hk), limit })).toBe('done')
    expect(hk.calls.map((c) => c.input.tasks.map((t) => t.id))).toEqual([[migrated]])
    expect(limited).toBe(1)
    expect([migrated, since].map(kindOf)).toEqual(['agent', 'yours'])
  })

  it('tells the windows after each chunk that changed a task, a pass that later fails included, and not for a chunk that changed none', async () => {
    const ids = Array.from({ length: 2 * KIND_CHUNK + 1 }, (_, i) => fromSession(`Task ${i}`))
    const failing = new FakeHousekeeper((input, call) => {
      if (call === 2) return { tasks: [{ id: 'invented', kind: 'agent' }] }
      if (call === 3) throw new Error('third call down')
      return { tasks: input.tasks.map((t) => ({ id: t.id, kind: 'agent' })) }
    })
    expect(await relabelKinds(deps(failing))).toBe('failed')
    expect(ids.filter((id) => kindOf(id) === 'agent')).toHaveLength(KIND_CHUNK)
    expect(notified).toBe(1)
  })

  it('stamps kind_at on tasks answered yours, so a pass that fails later does not ask them again', async () => {
    const ids = Array.from({ length: KIND_CHUNK + 3 }, (_, i) => fromSession(`Task ${i}`))
    const unanswered = ids[1]!
    const failing = new FakeHousekeeper((input, call) => {
      if (call === 2) throw new Error('second call down')
      return { tasks: input.tasks.filter((t) => t.id !== unanswered).map((t) => ({ id: t.id, kind: 'yours' })) }
    })
    expect(await relabelKinds(deps(failing))).toBe('failed')
    expect(ids.slice(0, KIND_CHUNK).filter((id) => id !== unanswered).every((id) => kindAtOf(id) !== null)).toBe(true)
    expect(kindAtOf(unanswered)).toBeNull()
    expect(notified).toBe(1)

    const ok = new FakeHousekeeper((input) => ({ tasks: input.tasks.map((t) => ({ id: t.id, kind: 'yours' })) }))
    expect(await relabelKinds(deps(ok))).toBe('done')
    // Only the task left unanswered and the chunk that failed are asked again.
    expect(ok.calls.map((c) => c.input.tasks.map((t) => t.id).sort())).toEqual([[unanswered, ...ids.slice(KIND_CHUNK)].sort()])
    expect(ids.map(kindOf).every((k) => k === 'yours')).toBe(true)
  })

  it('skips with nothing to label and never calls the housekeeper', async () => {
    manual('Only a manual task')
    const hk = new FakeHousekeeper(() => ({ tasks: [] }))
    expect(await relabelKinds(deps(hk))).toBe('skipped')
    expect(hk.calls).toHaveLength(0)
  })
})

describe('kind_tasks prompt', () => {
  it('carries the shared kind definitions, and validate wants a task list', () => {
    expect(TASKS.kind_tasks.prompt('{}')).toContain(KIND_DEFINITIONS)
    expect(validate('kind_tasks', { tasks: [] })).toBe(true)
    expect(validate('kind_tasks', { tasks: 'x' })).toBe(false)
  })
})
