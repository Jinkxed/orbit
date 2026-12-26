// @vitest-environment node
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { migrate, openDb } from '../../../src/main/store/db'
import { objectUrl } from '../../../src/main/store/linkedWork'
import { transaction } from '../../../src/main/store/sqlite'
import { CLOSED_LIST_MS } from '../../../src/shared/todos'
import { workRelations } from '../../../src/main/store/workRelations'

let db: DatabaseSync
const session = 'orbit://session/codex/first'
const otherSession = 'orbit://session/claude/second'
const task = 'orbit://task/example'
const reminder = 'orbit://reminder/example'
const shift = 'orbit://shift/example'
const agent = 'orbit://agent/example'
const now = Date.UTC(2030, 0, 1)
const closedSince = now - CLOSED_LIST_MS

beforeEach(() => {
  db = openDb(':memory:')
  vi.spyOn(Date, 'now').mockReturnValue(now)
})
afterEach(() => {
  vi.restoreAllMocks()
  db.close()
})

function run(id: string, provider: string, ref: string | null) {
  db.prepare("INSERT INTO runs (id, provider, native_ref, instruction, status) VALUES (?, ?, ?, 'Synthetic input', 'completed')")
    .run(id, provider, ref)
}

function todo(id: string, sourceRef: string | null, runId: string | null = null) {
  db.prepare(`INSERT INTO todos (id, text, origin, source_provider, source_ref, run_id, sent_at, created_by, created_at)
    VALUES (?, 'Synthetic task', 'session', 'codex', ?, ?, ?, 'for_you', 1)`)
    .run(id, sourceRef, runId, runId === null ? null : 2)
}

function pending(id: string, link: string, taskId: string | null, due = 3) {
  db.prepare(`INSERT INTO reminders (id, link, session, task_id, message, due_at, time_zone)
    VALUES (?, ?, 'Synthetic session', ?, 'Synthetic reminder', ?, 'UTC')`).run(id, link, taskId, now + due)
}

function shiftRun(id: string) {
  db.prepare("INSERT INTO shift_runs (id, name, started_at, finished_at) VALUES (?, 'Synthetic shift', 1, 2)").run(id)
}

function shiftItem(id: string, shiftId: string | null, runId: string | null, removedAt: number | null = null) {
  db.prepare(`INSERT INTO shift_items (id, task, folder, shift_run_id, run_id, position, removed_at)
    VALUES (?, 'Synthetic work', '/fixture', ?, ?, 1, ?)`).run(id, shiftId, runId, removedAt)
}

function binding(id: string, runId: string | null) {
  db.prepare('INSERT INTO managed_runs (agent_id, binding) VALUES (?, ?)').run(id, JSON.stringify({ runId }))
}

function attempt(id: string, agentId: string, runId: string, afterSeq: number | null) {
  db.prepare(`INSERT INTO managed_attempts (id, agent_id, folder, at, trigger, outcome, run_id, after_seq)
    VALUES (?, ?, '/fixture', 1, 'manual', 'completed', ?, ?)`).run(id, agentId, runId, afterSeq)
}

it('links task provenance and the last sent run in both directions', () => {
  db.exec(`INSERT INTO external_sessions (id, provider, native_ref, first_message, last_activity_at, created_at)
    VALUES ('outside', 'codex', 'first', 'Synthetic input', 1, 1)`)
  run('second-run', 'claude', 'second')
  run('same-ref-other-provider', 'gemini', 'first')
  todo('example', 'first', 'second-run')
  todo('deleted', 'first', 'second-run')
  todo('dismissed', 'first', 'second-run')
  todo('old', 'first', 'second-run')
  todo('unsent', null, 'second-run')
  db.exec(`UPDATE todos SET state = 'done', closed_at = ${now} WHERE id = 'example';
    UPDATE todos SET state = 'done', closed_at = ${closedSince - 1} WHERE id = 'old';
    UPDATE todos SET deleted_at = 2 WHERE id = 'deleted';
    UPDATE todos SET state = 'dismissed' WHERE id = 'dismissed';
    UPDATE todos SET sent_at = NULL WHERE id = 'unsent'`)

  expect(workRelations(db, task)).toEqual([
    { url: session, label: 'Created by' },
    { url: otherSession, label: 'Sent to' },
  ])
  expect(workRelations(db, '  ORBIT://session/codex/first  ')).toEqual([{ url: task, label: 'Created' }])
  expect(workRelations(db, otherSession)).toEqual([{ url: task, label: 'Sent task' }])
  expect(workRelations(db, 'orbit://session/gemini/first')).toEqual([])
  for (const id of ['deleted', 'dismissed', 'old', 'unsent']) expect(workRelations(db, 'orbit://task/' + id)).toEqual([])

  db.exec("UPDATE external_sessions SET state = 'dismissed' WHERE id = 'outside'")
  expect(workRelations(db, session)).toEqual([])
  expect(workRelations(db, task)).toEqual([{ url: otherSession, label: 'Sent to' }])
})

it('keeps distinct task facts for a shared session and follows a newly sent run', () => {
  run('first-run', 'codex', 'first')
  run('same-native-ref', 'codex', 'first')
  run('second-run', 'claude', 'second')
  todo('example', 'first', 'same-native-ref')
  expect(workRelations(db, session)).toEqual([
    { url: task, label: 'Created' },
    { url: task, label: 'Sent task' },
  ])
  expect(workRelations(db, task)).toEqual([
    { url: session, label: 'Created by' },
    { url: session, label: 'Sent to' },
  ])

  db.exec("UPDATE todos SET run_id = 'second-run', sent_at = 4 WHERE id = 'example'")
  expect(workRelations(db, session)).toEqual([{ url: task, label: 'Created' }])
  expect(workRelations(db, otherSession)).toEqual([{ url: task, label: 'Sent task' }])
})

it('links pending reminders to their conversation and live task until either link disappears', () => {
  run('first-run', 'codex', 'first')
  todo('example', null)
  pending('example', session, 'example')
  pending('missing-task', session, 'absent', 4)
  pending('missing-session', 'orbit://session/codex/absent', null, 5)
  pending('overdue', session, 'example', 0)

  expect(workRelations(db, reminder)).toEqual([
    { url: task, label: 'Reminder for' },
    { url: session, label: 'Reminder for' },
  ])
  expect(workRelations(db, task)).toEqual([{ url: reminder, label: 'Reminder' }])
  expect(workRelations(db, session)).toHaveLength(2)
  expect(workRelations(db, 'orbit://reminder/missing-task')).toEqual([{ url: session, label: 'Reminder for' }])
  expect(workRelations(db, 'orbit://reminder/missing-session')).toEqual([])
  expect(workRelations(db, 'orbit://reminder/overdue')).toEqual([])

  db.exec("UPDATE todos SET deleted_at = 2 WHERE id = 'example'")
  expect(workRelations(db, task)).toEqual([])
  expect(workRelations(db, reminder)).toEqual([{ url: session, label: 'Reminder for' }])
  db.exec("DELETE FROM reminders WHERE id = 'example'")
  expect(workRelations(db, reminder)).toEqual([])
  expect(workRelations(db, session)).toEqual([{ url: 'orbit://reminder/missing-task', label: 'Reminder' }])
})

it('keeps an explicit reminder reachable in both directions after session dismissal', () => {
  db.exec(`INSERT INTO external_sessions (id, provider, native_ref, first_message, last_activity_at, created_at, state)
    VALUES ('outside', 'codex', 'first', 'Synthetic input', 1, 1, 'dismissed')`)
  pending('example', session, null)
  expect(workRelations(db, reminder)).toEqual([{ url: session, label: 'Reminder for' }])
  expect(workRelations(db, session)).toEqual([{ url: reminder, label: 'Reminder' }])
})

it('includes a delegated worker in the shift until its item is removed', () => {
  run('lead', 'codex', 'first')
  run('worker', 'claude', 'second')
  shiftRun('example')
  shiftItem('item', 'example', 'lead')
  db.exec("INSERT INTO delegation_workers (run_id, lead_id, seq, role) VALUES ('worker', 'lead', 1, 'execute')")
  expect(workRelations(db, shift)).toEqual([{ url: session, label: 'Ran' }, { url: otherSession, label: 'Ran' }])
  expect(workRelations(db, otherSession)).toEqual([{ url: shift, label: 'Ran in' }])
  db.exec("UPDATE shift_items SET removed_at = 1 WHERE id = 'item'")
  expect(workRelations(db, shift)).toEqual([])
  expect(workRelations(db, otherSession)).toEqual([])
})

it('links only existing shift runs and their non-removed worker sessions', () => {
  run('first-run', 'codex', 'first')
  run('same-native-ref', 'codex', 'first')
  run('second-run', 'claude', 'second')
  run('starting-run', 'codex', null)
  shiftRun('example')
  shiftItem('worker', 'example', 'first-run')
  shiftItem('same-worker', 'example', 'same-native-ref')
  shiftItem('removed', 'example', 'second-run', 2)
  shiftItem('starting', 'example', 'starting-run')
  shiftItem('unstarted', 'example', null)
  shiftItem('queued', null, 'second-run')
  db.exec("UPDATE shift_items SET source_run_id = 'second-run' WHERE id = 'worker'")

  expect(workRelations(db, shift)).toEqual([{ url: session, label: 'Ran' }])
  expect(workRelations(db, session)).toEqual([{ url: shift, label: 'Ran in' }])
  expect(workRelations(db, otherSession)).toEqual([])
  expect(workRelations(db, 'orbit://shift/missing')).toEqual([])
})

it('links agents to the current binding and proven retained dispatches', () => {
  run('first-run', 'codex', 'first')
  run('second-run', 'claude', 'second')
  run('third-run', 'gemini', 'third')
  binding('example', 'first-run')
  binding('other-agent', 'missing-run')
  attempt('current', 'example', 'first-run', 1)
  attempt('previous', 'example', 'second-run', 1)
  attempt('repeat', 'example', 'second-run', 2)
  attempt('refused', 'example', 'third-run', null)

  expect(workRelations(db, agent)).toEqual([{ url: session, label: 'Ran' }, { url: otherSession, label: 'Ran' }])
  expect(workRelations(db, session)).toEqual([{ url: agent, label: 'Managed by' }])
  expect(workRelations(db, otherSession)).toEqual([{ url: agent, label: 'Managed by' }])
  expect(workRelations(db, 'orbit://session/gemini/third')).toEqual([])
  expect(workRelations(db, 'orbit://agent/other-agent')).toEqual([])

  db.exec("DELETE FROM managed_attempts WHERE id = 'current'")
  expect(workRelations(db, session)).toEqual([{ url: agent, label: 'Managed by' }])
  db.exec("DELETE FROM managed_runs WHERE agent_id = 'example'")
  expect(workRelations(db, agent)).toEqual([])
  expect(workRelations(db, session)).toEqual([])
  expect(workRelations(db, otherSession)).toEqual([])
})

it('reads existing opaque addresses without writing new registry or link rows', () => {
  run('first-run', 'codex', 'first')
  todo('synthetic:registered', 'first')
  todo('synthetic:unregistered', 'first')
  const address = objectUrl(db, 'task', 'synthetic:registered')
  db.exec('PRAGMA query_only = ON')

  expect(workRelations(db, session)).toEqual([{ url: address, label: 'Created' }])
  expect(workRelations(db, address)).toEqual([{ url: session, label: 'Created by' }])
  expect(workRelations(db, 'orbit://task/local_00000000-0000-0000-0000-000000000000')).toEqual([])
  expect(workRelations(db, 'orbit://task/example?unexpected')).toEqual([])
  expect(workRelations(db, 'orbit://site/example')).toEqual([])
  expect(workRelations(db, null as unknown as string)).toEqual([])
  expect(db.prepare('SELECT count(*) AS count FROM orbit_object_ids').get()?.count).toBe(1)
  expect(db.prepare('SELECT count(*) AS count FROM linked_work').get()?.count).toBe(0)
})

it('installs the additive indexes on migration and seeks only named neighbors', () => {
  db.exec('DROP INDEX idx_managed_runs_session; DROP INDEX idx_managed_attempts_session; DROP INDEX idx_reminders_task')
  run('first-run', 'codex', 'first')
  todo('example', 'first', 'first-run')
  pending('example', session, 'example')
  shiftRun('example')
  shiftItem('example', 'example', 'first-run')
  binding('example', 'first-run')
  attempt('example', 'example', 'first-run', 1)
  transaction(db, () => {
    for (let i = 0; i < 200; i++) {
      const id = 'other-' + i
      const link = 'orbit://session/codex/' + id
      run(id, 'codex', id)
      todo(id, id, id)
      pending(id, link, id)
      shiftRun(id)
      shiftItem(id, id, id)
      binding(id, id)
      attempt(id, id, id, 1)
    }
  })
  migrate(db)
  db.exec('ANALYZE')

  const prepare = vi.spyOn(db, 'prepare')
  expect(workRelations(db, session)).toHaveLength(5)
  expect(prepare).toHaveBeenCalledTimes(2)
  expect(workRelations(db, task)).toHaveLength(3)
  expect(prepare).toHaveBeenCalledTimes(4)
  expect(workRelations(db, shift)).toHaveLength(1)
  expect(workRelations(db, agent)).toHaveLength(1)
  expect(workRelations(db, reminder)).toHaveLength(2)
  expect(prepare).toHaveBeenCalledTimes(7)
  const statements = prepare.mock.results.map(({ value }) => value)
  const queries = prepare.mock.calls.map(([sql]) => sql)
  prepare.mockRestore()

  const exists = vi.spyOn(statements[0]!, 'get')
  const reverse = vi.spyOn(statements[1]!, 'all')
  const taskSessions = vi.spyOn(statements[2]!, 'all')
  const taskReminders = vi.spyOn(statements[3]!, 'all')
  workRelations(db, session)
  workRelations(db, task)
  expect(exists.mock.calls).toEqual([['codex', 'first'], ['codex', 'first']])
  expect(reverse).toHaveBeenCalledExactlyOnceWith({ provider: 'codex', ref: 'first', link: session, now, closedSince })
  expect(taskSessions).toHaveBeenCalledExactlyOnceWith({ id: 'example', closedSince })
  expect(taskReminders).toHaveBeenCalledExactlyOnceWith({ id: 'example', now, closedSince })

  const explain = (index: number, args: string[] | Record<string, SQLInputValue>) => {
    const statement = db.prepare('EXPLAIN QUERY PLAN ' + queries[index])
    const plan = Array.isArray(args) ? statement.all(...args) : statement.all(args)
    return plan.map(row => String(row.detail)).join('\n')
  }
  const plan = explain(1, { provider: 'codex', ref: 'first', link: session, now, closedSince })
  for (const index of ['idx_todos_source', 'idx_todos_run', 'idx_runs_native_ref', 'idx_reminders_request',
    'shift_items_run', 'idx_managed_runs_session', 'idx_managed_attempts_session']) expect(plan).toContain(index)
  expect(plan).not.toMatch(/\bSCAN\b/)
  for (const plan of [
    explain(2, { id: 'example', closedSince }),
    explain(3, { id: 'example', now, closedSince }),
    explain(4, ['example']),
    explain(5, ['example']),
    explain(6, { id: 'example', now, closedSince }),
  ]) expect(plan).not.toMatch(/\bSCAN\b/)
  const sessionPlan = explain(0, ['codex', 'first']).replace('SCAN CONSTANT ROW', '')
  expect(sessionPlan).not.toMatch(/\bSCAN\b/)
  expect(sessionPlan).toContain('idx_runs_native_ref')
  expect(explain(3, { id: 'example', now, closedSince })).toContain('idx_reminders_task')
  expect(explain(4, ['example'])).toContain('shift_items_shift_run')
  expect(explain(5, ['example'])).toContain('idx_managed_attempts_agent')
})
