// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { instanceLock, isLockRetry, launchInOrder, LOCK_RETRY_DATA, rendererDevUrl, type LaunchSteps } from '../../src/main/launch'

/** A clock that moves only when the lock's wait sleeps. */
function clock() {
  let t = 0
  return { now: () => t, sleep: async (ms: number) => void (t += ms) }
}

describe('instanceLock', () => {
  it('takes the lock in every launch on the real data root, and is this launch’s when free', async () => {
    const request = vi.fn(() => true)
    expect(await instanceLock(true, { request, retryMs: 5000, log: vi.fn() })).toBe(true)
    expect(request.mock.calls).toEqual([[false]])
  })

  it('takes no lock on a temp root (ORBIT_HOME, smoke), so tests and worktree checks run side by side', async () => {
    const request = vi.fn(() => false)
    expect(await instanceLock(false, { request, retryMs: 5000, log: vi.fn() })).toBe(true)
    expect(request).not.toHaveBeenCalled()
  })

  it('in a dev launch, asks again while electron-vite’s hot restart stops the old process, marking each retry', async () => {
    // The old process lets go after a second.
    const c = clock()
    const request = vi.fn(() => c.now() >= 1000)
    const log = vi.fn()
    expect(await instanceLock(true, { request, retryMs: 5000, intervalMs: 250, ...c, log })).toBe(true)
    expect(request.mock.calls).toEqual([[false], [true], [true], [true], [true]])
    expect(log).not.toHaveBeenCalled()
  })

  it('gives up after about five seconds when the old Orbit stays (its quit held), saying why', async () => {
    const c = clock()
    const request = vi.fn(() => false)
    const log = vi.fn()
    expect(await instanceLock(true, { request, retryMs: 5000, intervalMs: 250, ...c, log })).toBe(false)
    expect(request).toHaveBeenCalledTimes(1 + 20)
    expect(c.now()).toBe(5000)
    expect(log).toHaveBeenCalledWith('[orbit] another Orbit is running on this data root; it keeps the lock, so this launch quits')
  })

  it('in the packaged app, hands over at once (no retry), still saying why', async () => {
    const request = vi.fn(() => false)
    const log = vi.fn()
    expect(await instanceLock(true, { request, retryMs: 0, log })).toBe(false)
    expect(request).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledOnce()
  })

  it('marks a retry so the running Orbit ignores it: only a launch’s first request hands over', () => {
    expect(isLockRetry(LOCK_RETRY_DATA)).toBe(true)
    expect(isLockRetry(undefined)).toBe(false)
    expect(isLockRetry({})).toBe(false)
    expect(isLockRetry({ orbitLockRetry: 'yes' })).toBe(false)
  })
})

describe('launchInOrder', () => {
  /**
   * The launch's steps recorded in order, with the lock and the terminal's environment settled by the test. `open`
   * registers one IPC handler the way registerIpc does (it waits for `ready`); `call` is the renderer invoking it.
   */
  function steps(lock: boolean) {
    const order: string[] = []
    let adoptEnv = () => {}
    const env = new Promise<void>((r) => (adoptEnv = r))
    let finishStart = () => {}
    let handler: (() => Promise<string>) | null = null
    const launch = launchInOrder({
      lock: Promise.resolve(lock),
      open: (ready) => {
        order.push('open')
        handler = async () => {
          await ready
          order.push('ipc answered')
          return 'sessions'
        }
        return async () => {
          order.push('start')
          await new Promise<void>((r) => (finishStart = r))
          order.push('started')
        }
      },
      linksReady: () => void order.push('linksReady'),
      env,
    })
    const call = () => handler!()
    return { order, adoptEnv, launch, call, finishStart: () => finishStart() }
  }

  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  }

  it('opens IPC and the window and lets links open before the environment; starts everything else only after it', async () => {
    const { order, adoptEnv, launch, finishStart } = steps(true)
    // However long the terminal's environment takes, a link that launched Orbit already finds IPC and the window, and
    // nothing that reads the environment has started.
    await flush()
    expect(order).toEqual(['open', 'linksReady'])
    adoptEnv()
    await flush()
    expect(order).toEqual(['open', 'linksReady', 'start'])
    finishStart()
    await launch
    expect(order).toEqual(['open', 'linksReady', 'start', 'started'])
  })

  it('an IPC call made before the environment is in waits for it, and for the start it lets run', async () => {
    const { order, adoptEnv, launch, call, finishStart } = steps(true)
    await flush()
    const answer = call()
    await flush()
    expect(order).toEqual(['open', 'linksReady'])
    adoptEnv()
    await flush()
    expect(order).toEqual(['open', 'linksReady', 'start'])
    finishStart()
    expect(await answer).toBe('sessions')
    await launch
    expect(order).toEqual(['open', 'linksReady', 'start', 'started', 'ipc answered'])
  })

  it('in a launch that adopts no environment (smoke, ORBIT_HOME), starts at once', async () => {
    const order: string[] = []
    await launchInOrder({
      lock: Promise.resolve(true),
      open: (ready) => {
        order.push('open')
        void ready.then(() => order.push('ready'))
        return async () => void order.push('start')
      },
      linksReady: () => void order.push('linksReady'),
      env: Promise.resolve(),
    })
    await flush()
    expect(order).toEqual(['open', 'linksReady', 'start', 'ready'])
  })

  it('takes no async open or linksReady: an await slipped into either would let a link open before the window', () => {
    // pnpm typecheck holds these: each line is an error, and an unused @ts-expect-error is one too.
    // @ts-expect-error an async open returns a promise of the start, not the start
    const open: LaunchSteps['open'] = async () => async () => {}
    // @ts-expect-error an async linksReady returns a promise, not undefined
    const linksReady: LaunchSteps['linksReady'] = async () => undefined
    expect([open, linksReady]).toHaveLength(2)
  })

  it('opens nothing when another Orbit keeps the lock', async () => {
    const { order, adoptEnv, launch } = steps(false)
    adoptEnv()
    await launch
    expect(order).toEqual([])
  })
})

describe('rendererDevUrl', () => {
  it('loads the dev server only in a dev launch; a packaged app ignores ELECTRON_RENDERER_URL', () => {
    const env = { ELECTRON_RENDERER_URL: 'http://localhost:5173' }
    expect(rendererDevUrl(false, env)).toBe('http://localhost:5173')
    expect(rendererDevUrl(true, env)).toBeNull()
    expect(rendererDevUrl(false, {})).toBeNull()
  })
})
