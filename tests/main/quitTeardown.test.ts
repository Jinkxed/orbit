// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { allCleanup, QuitTeardown } from '../../src/main/quitTeardown'
import { deferred } from '../deferred'

/** A teardown whose windows and quit are recorded, and a before-quit event that says whether it was prevented. */
function setup() {
  const calls: string[] = []
  const teardown = new QuitTeardown({
    closeWindows: () => calls.push('closeWindows'),
    quit: () => calls.push('quit'),
    deadlineMs: 3_000,
  })
  const event = () => {
    const e = { prevented: false, preventDefault: () => void (e.prevented = true) }
    return e
  }
  return { teardown, calls, event }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('QuitTeardown', () => {
  it('before teardown, leaves the quit to the caller', () => {
    const { teardown, event } = setup()
    const e = event()
    expect(teardown.intercept(e)).toBe(false)
    expect(e.prevented).toBe(false)
  })

  it('closes the windows the moment teardown starts, before cleanup settles, and holds that quit', () => {
    const { teardown, calls, event } = setup()
    const e = event()
    teardown.start(e, deferred<void>().promise)
    expect(e.prevented).toBe(true)
    expect(calls).toEqual(['closeWindows'])
  })

  it('a second Cmd+Q during cleanup is held, and the quit goes through once, when cleanup settles', async () => {
    const { teardown, calls, event } = setup()
    const cleanup = deferred<void>()
    teardown.start(event(), cleanup.promise)
    const again = event()
    expect(teardown.intercept(again)).toBe(true)
    expect(again.prevented).toBe(true)
    // A repeated start (another before-quit reaching it) changes nothing.
    teardown.start(event(), cleanup.promise)
    expect(calls).toEqual(['closeWindows'])
    cleanup.resolve()
    await vi.waitFor(() => expect(calls).toEqual(['closeWindows', 'quit']))
    // The quit it asked for goes through.
    const last = event()
    expect(teardown.intercept(last)).toBe(true)
    expect(last.prevented).toBe(false)
  })

  it('cleanup that never settles: every quit is held until 3 s pass, then it goes through', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { teardown, calls, event } = setup()
    teardown.start(event(), new Promise(() => {}))
    await vi.advanceTimersByTimeAsync(2_999)
    const early = event()
    teardown.intercept(early)
    expect(early.prevented).toBe(true)
    expect(calls).toEqual(['closeWindows'])
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toEqual(['closeWindows', 'quit'])
    expect(warn).toHaveBeenCalledWith('[orbit] quit: cleanup ran out of time')
    const late = event()
    teardown.intercept(late)
    expect(late.prevented).toBe(false)
  })

  it('a system shutdown before teardown: teardown still runs, but the quit is never held', async () => {
    const { teardown, calls, event } = setup()
    teardown.release()
    const e = event()
    // Not handled yet: the caller runs Orbit's teardown.
    expect(teardown.intercept(e)).toBe(false)
    teardown.start(e, deferred<void>().promise)
    expect(e.prevented).toBe(false)
    expect(calls).toEqual([])
    const again = event()
    expect(teardown.intercept(again)).toBe(true)
    expect(again.prevented).toBe(false)
  })

  it('a system shutdown before teardown: cleanup that fails is logged, not left unhandled', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { teardown, event } = setup()
    teardown.release()
    teardown.start(event(), Promise.reject(new Error('agy busy')))
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[orbit] quit: agy busy'))
  })

  it('a system shutdown during the wait quits at once, and only once', async () => {
    const { teardown, calls, event } = setup()
    const cleanup = deferred<void>()
    teardown.start(event(), cleanup.promise)
    teardown.release()
    expect(calls).toEqual(['closeWindows', 'quit'])
    const after = event()
    expect(teardown.intercept(after)).toBe(true)
    expect(after.prevented).toBe(false)
    cleanup.resolve()
    await new Promise((r) => setImmediate(r))
    expect(calls).toEqual(['closeWindows', 'quit'])
  })

  it('cleanup that fails still quits, at once', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { teardown, calls, event } = setup()
    teardown.start(event(), Promise.reject(new Error('agy busy')))
    await vi.waitFor(() => expect(calls).toEqual(['closeWindows', 'quit']))
  })
})

describe('allCleanup', () => {
  it('settles once every part has, whatever the others do', async () => {
    const slow = deferred<void>()
    let settled = false
    const all = allCleanup([Promise.reject(new Error('agy busy')), slow.promise, undefined]).catch(() => {})
    void all.then(() => (settled = true))
    await new Promise((r) => setImmediate(r))
    expect(settled).toBe(false)
    slow.resolve()
    await all
    expect(settled).toBe(true)
  })

  it('rejects with every failure, so the teardown logs each, on a shutdown as on a quit', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(allCleanup([Promise.reject(new Error('agy busy')), Promise.resolve(), Promise.reject(new Error('usage CLI stuck'))])).rejects.toThrow(
      'agy busy; usage CLI stuck',
    )
    const { teardown, event } = setup()
    teardown.release()
    teardown.start(event(), allCleanup([Promise.reject(new Error('agy busy')), Promise.resolve()]))
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[orbit] quit: agy busy'))
  })

  it('resolves when every part succeeds', async () => {
    await expect(allCleanup([Promise.resolve(1), undefined])).resolves.toBeUndefined()
  })
})
