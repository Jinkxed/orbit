import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHECK_SWEEP_MS, startCheckSweep } from '../../src/main/checkSweep'
import { openDb } from '../../src/main/store/db'
import { upsertExternalSession } from '../../src/main/store/external'
import { createTodo, setSessionDone } from '../../src/main/store/todos'
import { CHECK_STALE_MS } from '../../src/shared/todos'

let db: DatabaseSync
let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-sweep-'))
  db = openDb(join(dir, 'orbit.db'))
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const check = (text: string) => createTodo(db, { text, by: 'for_you', origin: 'session', kind: 'check' }).id
const state = (id: string) => (db.prepare('SELECT state FROM todos WHERE id = ?').get(id) as { state: string }).state
const closeWhy = (id: string) => (db.prepare("SELECT why FROM todo_events WHERE todo_id = ? AND kind = 'closed'").get(id) as { why: string } | undefined)?.why

describe('startCheckSweep', () => {
  it('closes stale checks at launch, then every six hours, telling the windows only when it closed any', () => {
    const t0 = Date.now()
    const old = check('Old check')
    const notify = vi.fn()
    // Launch: the check was made just now, so nothing is stale and nobody is told.
    const stop = startCheckSweep(db, notify)
    expect(notify).not.toHaveBeenCalled()
    expect(state(old)).toBe('open')

    // Time passes until the check is over a week old; the next six-hour tick closes it as stale and tells.
    vi.setSystemTime(t0 + CHECK_STALE_MS + 1)
    vi.advanceTimersByTime(CHECK_SWEEP_MS)
    expect(state(old)).toBe('done')
    expect(closeWhy(old)).toBe('stale')
    expect(notify).toHaveBeenCalledTimes(1)

    // A tick with nothing stale tells nothing; once stopped, no tick runs.
    vi.advanceTimersByTime(CHECK_SWEEP_MS)
    expect(notify).toHaveBeenCalledTimes(1)
    stop()
    const later = check('Later check')
    vi.setSystemTime(Date.now() + CHECK_STALE_MS + 1)
    vi.advanceTimersByTime(CHECK_SWEEP_MS * 2)
    expect(state(later)).toBe('open')
  })

  it('closes a check that is already stale at launch', () => {
    const old = check('Old check')
    vi.setSystemTime(Date.now() + CHECK_STALE_MS + 1)
    const notify = vi.fn()
    startCheckSweep(db, notify)()
    expect(state(old)).toBe('done')
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('logs a failed sweep, never throws out of launch or a tick, and the next tick tries again', () => {
    const old = check('Old check')
    vi.setSystemTime(Date.now() + CHECK_STALE_MS + 1)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // The read fails at launch (the table is gone for now): launch goes on and the failure is logged.
    db.exec('ALTER TABLE todos RENAME TO todos_away')
    const notify = vi.fn()
    const stop = startCheckSweep(db, notify)
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/^\[orbit\] the check sweep failed: .*todos/))
    expect(notify).not.toHaveBeenCalled()

    // Back again, the next tick closes it; a notify that throws is logged too and does not end the interval.
    db.exec('ALTER TABLE todos_away RENAME TO todos')
    notify.mockImplementation(() => {
      throw new Error('window gone')
    })
    vi.advanceTimersByTime(CHECK_SWEEP_MS)
    expect(state(old)).toBe('done')
    expect(error).toHaveBeenLastCalledWith('[orbit] the check sweep failed: window gone')
    const later = check('Later check')
    vi.setSystemTime(Date.now() + CHECK_STALE_MS + 1)
    vi.advanceTimersByTime(CHECK_SWEEP_MS)
    expect(state(later)).toBe('done')
    stop()
    error.mockRestore()
  })

  it('a notify that fails after closes committed is tried again at the next tick, even when nothing new closes', () => {
    const old = check('Old check')
    vi.setSystemTime(Date.now() + CHECK_STALE_MS + 1)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const notify = vi.fn((): void => {
      throw new Error('window gone')
    })
    const stop = startCheckSweep(db, notify)
    expect(state(old)).toBe('done')
    expect(notify).toHaveBeenCalledTimes(1)
    notify.mockImplementation(() => undefined)
    vi.advanceTimersByTime(CHECK_SWEEP_MS)
    expect(notify).toHaveBeenCalledTimes(2)
    // Told once: the next quiet tick tells nothing.
    vi.advanceTimersByTime(CHECK_SWEEP_MS)
    expect(notify).toHaveBeenCalledTimes(2)
    stop()
    error.mockRestore()
  })

  it("a check both stale and of a session whose done mark holds closes as the mark's close, so un-marking reopens it", () => {
    const session = upsertExternalSession(db, { provider: 'claude', nativeRef: 's1', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
    setSessionDone(db, { type: 'outside', id: session }, true)
    const id = createTodo(db, { text: 'Try the late build', by: 'for_you', origin: 'session', kind: 'check', source: { provider: 'claude', nativeRef: 's1' } }).id
    // Orbit was closed for over a week before the reconcile after the write ran.
    vi.setSystemTime(Date.now() + CHECK_STALE_MS + 1)
    startCheckSweep(db, vi.fn())()
    expect(closeWhy(id)).toBe('session marked done')
    expect((db.prepare("SELECT batch_id FROM todo_events WHERE todo_id = ? AND kind = 'closed'").get(id) as { batch_id: string }).batch_id).toMatch(
      new RegExp(`^session-done:outside:${session}:`),
    )
    expect(setSessionDone(db, { type: 'outside', id: session }, false)).toBe(1)
    expect(state(id)).toBe('open')
  })

  it('tells the windows about the closes one call committed even when the next call throws', () => {
    const session = upsertExternalSession(db, { provider: 'claude', nativeRef: 's1', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
    setSessionDone(db, { type: 'outside', id: session }, true)
    const marked = createTodo(db, { text: 'Try the late build', by: 'for_you', origin: 'session', kind: 'check', source: { provider: 'claude', nativeRef: 's1' } }).id
    vi.setSystemTime(Date.now() + CHECK_STALE_MS + 1)
    const old = check('Old check')
    vi.setSystemTime(Date.now() + CHECK_STALE_MS + 1)
    // The stale close fails; the done-mark close before it has committed.
    db.exec(`CREATE TRIGGER no_stale BEFORE INSERT ON todo_events WHEN NEW.why = 'stale' BEGIN SELECT RAISE(ABORT, 'disk gone'); END`)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const notify = vi.fn()
    startCheckSweep(db, notify)()
    expect(error).toHaveBeenCalledWith('[orbit] the check sweep failed: disk gone')
    expect([state(marked), state(old)]).toEqual(['done', 'open'])
    expect(notify).toHaveBeenCalledTimes(1)
    error.mockRestore()
  })

  it("closes a check whose session's done mark holds, as the done mark's close (the backstop)", () => {
    const session = upsertExternalSession(db, { provider: 'claude', nativeRef: 's1', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
    setSessionDone(db, { type: 'outside', id: session }, true)
    const id = createTodo(db, { text: 'Try the late build', by: 'for_you', origin: 'session', kind: 'check', source: { provider: 'claude', nativeRef: 's1' } }).id
    const notify = vi.fn()
    startCheckSweep(db, notify)()
    expect(state(id)).toBe('done')
    expect(closeWhy(id)).toBe('session marked done')
    expect(notify).toHaveBeenCalledTimes(1)
  })
})
