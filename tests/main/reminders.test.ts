// @vitest-environment node
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resolveLink } from '../../src/main/deepLink'
import { nativeNotices, type ShowNotice } from '../../src/main/notices'
import { Notifications } from '../../src/main/notifications'
import { Reminders } from '../../src/main/reminders'
import { openDb } from '../../src/main/store/db'
import { createRun, setNativeRef } from '../../src/main/store/runs'
import { recordSend } from '../../src/main/store/taskGroups'
import { createTodo, deleteTodo } from '../../src/main/store/todos'
import { parseOrbitUrl } from '../../src/shared/orbitLinks'

let folder: string
let db: DatabaseSync
let reminders: Reminders
const changed = vi.fn()
const pending = vi.fn()
const show = vi.fn<ShowNotice>(async () => 'shown')
const request = { action: 'set', date: '2030-01-07', timeZone: 'America/New_York', message: 'Review the sample' }

function session(nativeRef: string) {
  const run = createRun(db, { instruction: 'Demo', provider: 'codex', model: 'gpt-6.2-sol', effort: null, permissionProfile: 'auto', folder })
  setNativeRef(db, run.id, nativeRef)
  return { ...run, nativeRef }
}
let caller: ReturnType<typeof session>
const call = (args: Record<string, unknown>, run = caller) => JSON.parse(reminders.call(run, args))
const bell = () => new Notifications(db, 'dev', () => ({ releases: null, error: null })).list()

function launch(desktop: ShowNotice = show) {
  db = openDb(join(folder, 'fixture.db'))
  reminders = new Reminders(db, changed, desktop, pending)
  reminders.wake()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2030-01-07T13:59:00Z'))
  folder = mkdtempSync(join(tmpdir(), 'orbit-alarm-'))
  changed.mockClear()
  pending.mockClear()
  show.mockClear()
  launch()
  caller = session('demo')
})

afterEach(() => {
  reminders.stop()
  db.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(folder, { recursive: true, force: true })
})

it('keeps a single alarm, deduplicates equivalent requests and delivers exactly once at the saved instant', () => {
  expect(vi.getTimerCount()).toBe(0)
  const saved = call(request)
  expect(saved).toMatchObject({ local: '2030-01-07T09:00', timeZone: request.timeZone, instant: '2030-01-07T14:00:00.000Z' })
  expect(call({ ...request, timeZone: 'UTC', time: '14:00' })).toEqual(saved)
  const second = call({ ...request, message: 'Second', time: '09:01' })
  expect(vi.getTimerCount()).toBe(1)
  vi.advanceTimersByTime(59_999)
  expect(show).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(show).toHaveBeenCalledOnce()
  reminders.wake()
  expect(bell()).toHaveLength(1)
  vi.advanceTimersByTime(60_000)
  expect(show).toHaveBeenCalledTimes(2)
  expect(changed).toHaveBeenCalledTimes(2)
  expect(pending.mock.calls).toEqual([[[saved.id]], [[second.id]], [[saved.id]], [[second.id]]])
  expect(vi.getTimerCount()).toBe(0)
})

it('catches up after sleep in one bell change even if macOS refuses, and does not repeat on launch', async () => {
  show.mockRejectedValueOnce(new Error('disabled'))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  call(request)
  call({ ...request, message: 'Second' })
  vi.setSystemTime(new Date('2030-01-09T12:00Z'))
  reminders.wake()
  reminders.wake()
  await Promise.resolve()
  expect(warn).toHaveBeenCalledOnce()
  db.close()
  launch()
  expect(changed).toHaveBeenCalledOnce()
  expect(show).toHaveBeenCalledTimes(2)
  expect(bell()).toHaveLength(2)
})

it('persists edits across launches, links the bell and desktop click to the original conversation, and respects cancellation', () => {
  const { id } = call(request)
  const cancel = call({ ...request, message: 'Later' })
  expect(call({ action: 'cancel', id: cancel.id })).toMatchObject({ status: 'cancelled' })
  const moved = call({ action: 'reschedule', id, date: '2030-07-08' })
  expect(moved).toMatchObject({ id, instant: '2030-07-08T13:00:00.000Z' })
  reminders.stop()
  db.close()
  vi.setSystemTime(new Date('2030-03-01T00:00Z'))
  launch()
  expect(show).not.toHaveBeenCalled()
  const resumed = session('demo')
  expect(call({ action: 'list' }, resumed).pending).toEqual([expect.objectContaining({ id })])
  reminders.stop()
  db.close()
  const open = vi.fn()
  const notice = Object.assign(new EventEmitter(), { show: () => { notice.emit('show') } })
  vi.setSystemTime(new Date('2030-07-09T00:00Z'))
  launch(nativeNotices({ open, create: () => notice }))
  expect(bell()).toEqual([expect.objectContaining({ kind: 'session', link: moved.link, body: request.message, read: false })])
  notice.emit('click')
  expect(open).toHaveBeenCalledWith(moved.link)
  expect(resolveLink(db, parseOrbitUrl(moved.link)!)).toEqual({ type: 'run', id: resumed.id })
  expect(call({ action: 'list' }).pending).toEqual([])
})

it('keeps the pending request on a failed bell write and retries without duplicating the desktop alert', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  call(request)
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON session_notices BEGIN SELECT RAISE(ABORT, 'test'); END")
  vi.advanceTimersByTime(60_000)
  expect(call({ action: 'list' }).pending).toHaveLength(1)
  expect(show).not.toHaveBeenCalled()
  db.exec('DROP TRIGGER fail')
  vi.advanceTimersByTime(60_000)
  expect(show).toHaveBeenCalledOnce()
  expect(bell()).toHaveLength(1)
})

it('only exposes tasks sourced from or sent to the caller, leaving every task and due date intact', () => {
  const other = session('other')
  const source = createTodo(db, { origin: 'session', by: 'for_you', source: caller, text: 'Sample', dueOn: '2030-03-04' })
  const sent = createTodo(db, { origin: 'manual', by: 'chad', text: 'Sent' })
  recordSend(db, sent.id, 'sent', caller.id, null)
  const rows = () => db.prepare('SELECT * FROM todos').all()
  const before = rows()
  expect(call({ action: 'list' }).tasks.map((t: { id: string }) => t.id).sort()).toEqual([sent.id, source.id].sort())
  const { id } = call({ ...request, taskId: source.id })
  expect(call({ action: 'list' }).pending[0].taskId).toBe(source.id)
  expect(call({ action: 'list' }, other)).toMatchObject({ pending: [], tasks: [] })
  expect(() => call({ ...request, taskId: sent.id }, other)).toThrow('open task')
  expect(() => call({ action: 'cancel', id }, other)).toThrow('pending')
  expect(() => call({ action: 'reschedule', id, date: '2031-01-01' }, other)).toThrow('pending')
  expect(rows()).toEqual(before)
  deleteTodo(db, sent.id)
  expect(() => call({ ...request, taskId: sent.id })).toThrow('open task')
})

it('rejects invalid, past, skipped and ambiguous times and accepts fractional offsets', () => {
  for (const patch of [
    { time: '24:00' }, { date: '2030-02-29' }, { timeZone: 'Invalid/Zone' }, { time: '08:59' },
    { date: '2030-03-10', time: '02:30' }, { date: '2030-11-03', time: '01:30' }, { message: ' ' },
  ]) expect(() => call({ ...request, ...patch })).toThrow()
  expect(vi.getTimerCount()).toBe(0)
  expect(call({ ...request, date: '2030-01-08', timeZone: 'Asia/Kathmandu' }).instant).toBe('2030-01-08T03:15:00.000Z')
  expect(call({ ...request, date: '2030-01-09', timeZone: undefined }).timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
})

it('keeps both reminders when a reschedule would collide, and cancels the last alarm', () => {
  const first = call(request)
  const second = call({ ...request, time: '10:00' })
  expect(() => call({ action: 'reschedule', id: first.id, date: request.date, time: '10:00' })).toThrow('already exists')
  expect(call({ action: 'list' }).pending).toHaveLength(2)
  call({ action: 'cancel', id: first.id })
  call({ action: 'cancel', id: second.id })
  expect(vi.getTimerCount()).toBe(0)
})

it('follows a replacement session id when the old conversation would no longer open', () => {
  const saved = call(request)
  setNativeRef(db, caller.id, 'replacement')
  const moved = call({ action: 'list' }, { ...caller, nativeRef: 'replacement' })
  expect(moved.pending[0].id).toBe(saved.id)
  vi.advanceTimersByTime(60_000)
  const link = show.mock.calls[0]![0].link
  expect(resolveLink(db, parseOrbitUrl(link)!)).toEqual({ type: 'run', id: caller.id })
})

it('looks up related tasks by session and run, never by scanning open tasks', () => {
  const prepare = vi.spyOn(db, 'prepare')
  call({ action: 'list' })
  const query = prepare.mock.calls.find(([sql]) => sql.includes('FROM todos'))![0]
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + query).all('codex', 'demo', 'codex', 'demo').map(row => row.detail).join(' ')
  for (const index of ['idx_todos_source', 'idx_runs_native_ref', 'idx_todos_run']) expect(plan).toContain(index)
})
