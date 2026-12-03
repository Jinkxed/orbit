// @vitest-environment node
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHECK_INTERVAL_MS, Updater, type AutoUpdaterLike } from '../../src/main/updater'
import { QuitGuard } from '../../src/main/quitGuard'

/** electron-updater's autoUpdater as far as Orbit uses it: events it emits, checks and installs counted. */
class FakeAutoUpdater extends EventEmitter implements AutoUpdaterLike {
  checks = 0
  installs = 0
  nextCheck: () => Promise<unknown> = async () => null
  checkForUpdates(): Promise<unknown> {
    this.checks++
    return this.nextCheck()
  }
  quitAndInstall(): void {
    this.installs++
  }
}

/** Lets a rejected check's catch run (fake timers leave promises alone). */
const settle = async () => {
  for (let i = 0; i < 3; i++) await Promise.resolve()
}

let fake: FakeAutoUpdater
let ready: (string | null)[]
let quits: number
let failed: string[]
let abandoned: number
let log: ReturnType<typeof vi.fn>
let updater: Updater

beforeEach(() => {
  vi.useFakeTimers()
  fake = new FakeAutoUpdater()
  ready = []
  quits = 0
  failed = []
  abandoned = 0
  log = vi.fn()
  updater = new Updater(fake, {
    onReady: (v) => ready.push(v),
    quit: () => quits++,
    onInstallFailed: (m) => failed.push(m),
    onRestartAbandoned: () => abandoned++,
    log,
  })
})

const downloaded = (version: string) => fake.emit('update-downloaded', { version })

afterEach(() => {
  updater.dispose()
  vi.useRealTimers()
})

describe('Updater', () => {
  it('checks at start, with none ready yet', () => {
    updater.start()
    expect(fake.checks).toBe(1)
    expect(updater.ready()).toBeNull()
  })

  it('is ready with the version once an update is downloaded, and says so', () => {
    updater.start()
    downloaded('0.2.0')
    expect(updater.ready()).toBe('0.2.0')
    expect(ready).toEqual(['0.2.0'])
  })

  it('logs a failure from the error event; the rejected check it also comes as is not logged again', async () => {
    fake.nextCheck = () => Promise.reject(new Error('net::ERR_INTERNET_DISCONNECTED'))
    updater.start()
    fake.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'))
    await settle()
    expect(log.mock.calls).toEqual([['[orbit] update failed: net::ERR_INTERNET_DISCONNECTED']])
    expect(updater.ready()).toBeNull()
    expect(ready).toEqual([])
  })

  it('checks again every four hours, and a failed check does not stop the next', async () => {
    fake.nextCheck = () => Promise.reject(new Error('offline'))
    updater.start()
    await settle()
    fake.nextCheck = async () => null
    vi.advanceTimersByTime(CHECK_INTERVAL_MS - 1)
    expect(fake.checks).toBe(1)
    vi.advanceTimersByTime(1)
    expect(fake.checks).toBe(2)
    vi.advanceTimersByTime(CHECK_INTERVAL_MS)
    expect(fake.checks).toBe(3)
  })

  it('stops checking once an update is downloaded: the next restart installs it', () => {
    updater.start()
    downloaded('0.2.0')
    vi.advanceTimersByTime(3 * CHECK_INTERVAL_MS)
    expect(fake.checks).toBe(1)
    expect(updater.ready()).toBe('0.2.0')
  })

  it('restarts only into a downloaded update, by quitting through the quit guard first, not by installing at once', () => {
    updater.start()
    expect(() => updater.install()).toThrow('No update is downloaded yet')
    expect(quits).toBe(0)
    downloaded('0.2.0')
    updater.install()
    expect(quits).toBe(1)
    expect(fake.installs).toBe(0)
  })

  it('installs once a quit the guard held goes ahead; the install’s own quit then goes ahead too', () => {
    updater.start()
    downloaded('0.2.0')
    updater.install()
    expect(updater.installOnQuit()).toBe(true)
    expect(fake.installs).toBe(1)
    // The install closes the windows and quits again: that quit is not held, and not installed twice, and coming back
    // to Orbit meanwhile cannot stop it.
    updater.cancelRestart()
    expect(updater.installOnQuit()).toBe(false)
    expect(fake.installs).toBe(1)
  })

  it('quits plainly when no restart was asked for', () => {
    updater.start()
    downloaded('0.2.0')
    expect(updater.installOnQuit()).toBe(false)
    expect(fake.installs).toBe(0)
  })

  it('quits plainly when Chad came back to Orbit before the held quit went ahead, and keeps the update', () => {
    updater.start()
    downloaded('0.2.0')
    updater.install()
    updater.cancelRestart()
    expect(updater.installOnQuit()).toBe(false)
    expect(fake.installs).toBe(0)
    expect(updater.ready()).toBe('0.2.0')
  })

  it('Hide in the quit dialog after Restart to update drops the restart: a later quit from the Dock quits plainly', async () => {
    let turns = 1
    const guard = new QuitGuard({
      activeTurns: () => turns,
      ask: async () => 'hide',
      hide: () => {},
      quit: () => {},
      prepare: async () => {},
      quitDropped: () => updater.cancelRestart(),
    })
    updater.start()
    downloaded('0.2.0')
    updater.install()
    expect(guard.holds()).toBe(true)
    await settle()
    turns = 0
    // The later quit is prepared (its runs let go) like any other, then goes through.
    expect(guard.holds()).toBe(true)
    await settle()
    expect(guard.holds()).toBe(false)
    expect(updater.installOnQuit()).toBe(false)
    expect(fake.installs).toBe(0)
  })

  it('still restarts into the update when Chad switched away and back while the quit dialog was up', async () => {
    let answer: (choice: 'quit') => void = () => {}
    const guard = new QuitGuard({
      activeTurns: () => 1,
      ask: () => new Promise((resolve) => (answer = resolve)),
      hide: () => {},
      quit: () => {},
      prepare: async () => {},
      quitDropped: () => updater.cancelRestart(),
    })
    updater.start()
    downloaded('0.2.0')
    updater.install()
    expect(guard.holds()).toBe(true)
    // Cmd-Tab away and back to the dialog: Orbit becomes active again (did-become-active).
    guard.activated()
    answer('quit')
    await settle()
    // Quit anyway's quit is prepared first; coming back meanwhile still drops nothing.
    expect(guard.holds()).toBe(true)
    guard.activated()
    await settle()
    expect(guard.holds()).toBe(false)
    expect(updater.installOnQuit()).toBe(true)
    expect(fake.installs).toBe(1)
  })

  it('Restart to update lets the runs go first: the install starts only once the quit was prepared', async () => {
    const steps: string[] = []
    let letGo: () => void = () => {}
    const guard = new QuitGuard({
      activeTurns: () => 0,
      ask: async () => 'hide',
      hide: () => {},
      quit: () => steps.push('quit'),
      prepare: () => new Promise<void>((resolve) => (letGo = resolve)).then(() => void steps.push('let go')),
      quitDropped: () => updater.cancelRestart(),
    })
    fake.quitAndInstall = () => void steps.push('install')
    updater.start()
    downloaded('0.2.0')
    updater.install()
    // before-quit: held while the runs are let go, so installOnQuit is not reached yet.
    expect(guard.holds()).toBe(true)
    expect(steps).toEqual([])
    letGo()
    await settle()
    expect(guard.holds()).toBe(false)
    expect(updater.installOnQuit()).toBe(true)
    expect(steps).toEqual(['let go', 'quit', 'install'])
  })

  it('an install that fails once the quit was prepared says why and stands nothing down: the quit Orbit then makes goes through', async () => {
    const guard = new QuitGuard({
      activeTurns: () => 0,
      ask: async () => 'hide',
      hide: () => {},
      quit: () => {},
      prepare: async () => {},
      quitDropped: () => updater.cancelRestart(),
    })
    fake.quitAndInstall = () => {
      throw new Error('Squirrel is not ready')
    }
    updater.start()
    downloaded('0.2.0')
    updater.install()
    expect(guard.holds()).toBe(true)
    await settle()
    expect(guard.holds()).toBe(false)
    expect(updater.installOnQuit()).toBe(true)
    expect(failed).toEqual(['Squirrel is not ready'])
    expect(abandoned).toBe(0)
    // Orbit quits once it said why (onInstallFailed): the runs were let go, so the guard is past the quit and lets it
    // through, as a plain quit.
    expect(guard.quitting).toBe(true)
    expect(guard.holds()).toBe(false)
    expect(updater.installOnQuit()).toBe(false)
  })

  it('says why when the install throws, without standing the quit guard down (its quit was prepared); the update stays ready', () => {
    updater.start()
    downloaded('0.2.0')
    fake.quitAndInstall = () => {
      throw new Error('Squirrel is not ready')
    }
    updater.install()
    expect(updater.installOnQuit()).toBe(true)
    expect(failed).toEqual(['Squirrel is not ready'])
    expect(abandoned).toBe(0)
    expect(log).toHaveBeenCalledWith('[orbit] restart into the update failed: Squirrel is not ready')
    expect(updater.ready()).toBe('0.2.0')
    expect(ready).toEqual(['0.2.0'])
    // The request is gone: a later quit is an ordinary one.
    expect(updater.installOnQuit()).toBe(false)
  })

  it('keeps a downloaded update when a later check fails with no restart under way: logged only', () => {
    updater.start()
    downloaded('0.2.0')
    fake.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'))
    expect(updater.ready()).toBe('0.2.0')
    expect(ready).toEqual(['0.2.0'])
    expect(log.mock.calls).toEqual([['[orbit] update failed: net::ERR_INTERNET_DISCONNECTED']])
    expect(failed).toEqual([])
    expect(abandoned).toBe(0)
    // Still on offer: no new checks are scheduled.
    vi.advanceTimersByTime(2 * CHECK_INTERVAL_MS)
    expect(fake.checks).toBe(1)
  })

  it('drops a restart still waiting on the quit guard when the update fails: stands the guard down without saying an install failed', () => {
    updater.start()
    downloaded('0.2.0')
    updater.install()
    fake.emit('error', new Error('staged update removed'))
    expect(failed).toEqual([])
    expect(abandoned).toBe(1)
    expect(updater.ready()).toBeNull()
    expect(ready).toEqual(['0.2.0', null])
    expect(updater.installOnQuit()).toBe(false)
    expect(fake.installs).toBe(0)
    vi.advanceTimersByTime(CHECK_INTERVAL_MS)
    expect(fake.checks).toBe(2)
  })

  it('says why when the install fails after it started, without standing the quit guard down', () => {
    updater.start()
    downloaded('0.2.0')
    updater.install()
    expect(updater.installOnQuit()).toBe(true)
    fake.emit('error', new Error('Code signature did not pass validation'))
    expect(failed).toEqual(['Code signature did not pass validation'])
    expect(abandoned).toBe(0)
    expect(ready).toEqual(['0.2.0', null])
    expect(updater.installOnQuit()).toBe(false)
    expect(fake.installs).toBe(1)
  })

  it('offers the newer version when a later download replaces a failed one', () => {
    updater.start()
    downloaded('0.2.0')
    updater.install()
    expect(updater.installOnQuit()).toBe(true)
    fake.emit('error', new Error('Code signature did not pass validation'))
    vi.advanceTimersByTime(CHECK_INTERVAL_MS)
    downloaded('0.3.0')
    expect(updater.ready()).toBe('0.3.0')
    expect(ready).toEqual(['0.2.0', null, '0.3.0'])
    vi.advanceTimersByTime(2 * CHECK_INTERVAL_MS)
    expect(fake.checks).toBe(2)
  })

  it('stops its checks on dispose', () => {
    updater.start()
    updater.dispose()
    vi.advanceTimersByTime(2 * CHECK_INTERVAL_MS)
    expect(fake.checks).toBe(1)
  })
})
