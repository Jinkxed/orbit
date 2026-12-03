// @vitest-environment node
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHECK_INTERVAL_MS, FOCUS_CHECK_GAP_MS, Updater, type AutoUpdaterLike } from '../../src/main/updater'
import { QuitGuard } from '../../src/main/quitGuard'
import type { UpdateState } from '../../src/shared/types'

/** The running Orbit's version, which a check compares the newest release with. */
const RUNNING = '0.1.0'

type Check = Awaited<ReturnType<AutoUpdaterLike['checkForUpdates']>>

/** A check that finds `version` as the newest release, as electron-updater answers for a running RUNNING. */
const finds = (version: string): Check => ({ isUpdateAvailable: version !== RUNNING, updateInfo: { version } })

/**
 * electron-updater's autoUpdater as far as Orbit uses it: events it emits, checks, downloads and installs counted. A
 * download resolves only when the test says (finishDownload / failDownload), as the real one waits on the network.
 */
class FakeAutoUpdater extends EventEmitter implements AutoUpdaterLike {
  autoDownload = true
  checks = 0
  downloads = 0
  installs = 0
  /** The newest release; the running version by default (no update). */
  newest = RUNNING
  nextCheck: () => Promise<Check> = async () => finds(this.newest)
  private pending: { version: string; resolve: () => void; reject: (err: Error) => void } | null = null
  checkForUpdates(): Promise<Check> {
    this.checks++
    return this.nextCheck()
  }
  private inFlight: Promise<void> | null = null
  /** As electron-updater's: a download already under way is joined (its promise), not started again. */
  downloadUpdate(): Promise<unknown> {
    if (this.pending && this.inFlight) return this.inFlight
    this.downloads++
    const version = this.newest
    this.inFlight = new Promise<void>((resolve, reject) => (this.pending = { version, resolve, reject }))
    return this.inFlight
  }
  /** The download is fetched as electron-updater's is: update-downloaded, then its promise resolves; not staged yet. */
  fetchDownload(): void {
    const p = this.pending!
    this.pending = null
    this.emit('update-downloaded', { version: p.version })
    p.resolve()
  }
  /** The download is fetched and Squirrel.Mac staged it. */
  finishDownload(): void {
    this.fetchDownload()
    staging.emit('update-downloaded')
  }
  /** The download fails as electron-updater's does: an `error` event, and its promise rejects. */
  failDownload(message: string): void {
    const p = this.pending!
    this.pending = null
    this.emit('error', new Error(message))
    p.reject(new Error(message))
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
/** Electron's own autoUpdater (Squirrel.Mac): `update-downloaded` once a download is staged. */
let staging: EventEmitter
let ready: (string | null)[]
let quits: number
let failed: string[]
let abandoned: number
let log: ReturnType<typeof vi.fn>
let updater: Updater

beforeEach(() => {
  vi.useFakeTimers()
  fake = new FakeAutoUpdater()
  staging = new EventEmitter()
  ready = []
  quits = 0
  failed = []
  abandoned = 0
  log = vi.fn()
  updater = new Updater(fake, staging, {
    onChange: (s) => ready.push(s.ready),
    quit: () => quits++,
    onInstallFailed: (m) => failed.push(m),
    onRestartAbandoned: () => abandoned++,
    log,
  })
})

/** An update electron-updater downloaded and Squirrel.Mac staged, outside a download Orbit started. */
const downloaded = (version: string) => {
  fake.emit('update-downloaded', { version })
  staging.emit('update-downloaded')
}

const noDeps = { onChange: () => {}, quit: () => {}, onInstallFailed: () => {}, onRestartAbandoned: () => {}, log: () => {} }

afterEach(() => {
  updater.dispose()
  vi.useRealTimers()
})

describe('Updater', () => {
  it('checks at start, with none ready yet', () => {
    updater.start()
    expect(fake.checks).toBe(1)
    expect(updater.state().ready).toBeNull()
  })

  it('is ready with the version once an update is downloaded, and says so', () => {
    updater.start()
    downloaded('0.2.0')
    expect(updater.state().ready).toBe('0.2.0')
    expect(ready).toEqual(['0.2.0'])
  })

  it('logs a failure from the error event; the rejected check it also comes as is not logged again', async () => {
    fake.nextCheck = () => Promise.reject(new Error('net::ERR_INTERNET_DISCONNECTED'))
    updater.start()
    fake.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'))
    await settle()
    expect(log.mock.calls).toEqual([['[orbit] update failed: net::ERR_INTERNET_DISCONNECTED']])
    expect(updater.state().ready).toBeNull()
    expect(ready).toEqual([])
  })

  it('checks again every four hours, and a failed check does not stop the next', async () => {
    fake.nextCheck = () => Promise.reject(new Error('offline'))
    updater.start()
    await settle()
    fake.nextCheck = async () => finds(RUNNING)
    vi.advanceTimersByTime(CHECK_INTERVAL_MS - 1)
    expect(fake.checks).toBe(1)
    vi.advanceTimersByTime(1)
    expect(fake.checks).toBe(2)
    vi.advanceTimersByTime(CHECK_INTERVAL_MS)
    expect(fake.checks).toBe(3)
  })

  it('downloads only what Orbit asks for: electron-updater’s own download on check is off', () => {
    updater.start()
    expect(fake.autoDownload).toBe(false)
    expect(fake.downloads).toBe(0)
  })

  it('downloads the newest release a check finds, saying it is downloading, then ready', async () => {
    const states: UpdateState[] = []
    const u = new Updater(fake, staging, { ...noDeps, onChange: (s) => states.push(s) })
    fake.newest = '0.1.19'
    u.start()
    await settle()
    expect(fake.downloads).toBe(1)
    expect(u.state()).toEqual({ ready: null, downloading: '0.1.19', failed: null })
    fake.finishDownload()
    await settle()
    expect(u.state()).toEqual({ ready: '0.1.19', downloading: null, failed: null })
    expect(states).toEqual([
      { ready: null, downloading: '0.1.19', failed: null },
      { ready: '0.1.19', downloading: null, failed: null },
    ])
    u.dispose()
  })

  it('keeps checking after a download, and a newer release replaces the downloaded one: the restart installs the newest', async () => {
    fake.newest = '0.1.18'
    updater.start()
    await settle()
    fake.finishDownload()
    await settle()
    expect(updater.state().ready).toBe('0.1.18')
    // 0.1.19 is published before Chad restarts: the next check downloads it, while 0.1.18 stays on offer meanwhile.
    fake.newest = '0.1.19'
    vi.advanceTimersByTime(CHECK_INTERVAL_MS)
    await settle()
    expect(fake.checks).toBe(2)
    expect(fake.downloads).toBe(2)
    expect(updater.state()).toEqual({ ready: '0.1.18', downloading: '0.1.19', failed: null })
    fake.finishDownload()
    await settle()
    expect(updater.state()).toEqual({ ready: '0.1.19', downloading: null, failed: null })
    updater.install()
    expect(updater.installOnQuit()).toBe(true)
    expect(fake.installs).toBe(1)
  })

  it('skips releases in between: a check finds the newest, not the next one', async () => {
    // Running 0.1.0 while 0.1.1 to 0.1.19 were published: the feed's newest is what downloads, once.
    fake.newest = '0.1.19'
    updater.start()
    await settle()
    fake.finishDownload()
    await settle()
    expect(fake.downloads).toBe(1)
    expect(updater.state().ready).toBe('0.1.19')
  })

  it('does not download again a release already downloaded or downloading', async () => {
    fake.newest = '0.1.19'
    updater.start()
    await settle()
    expect(fake.downloads).toBe(1)
    await updater.checkNow()
    expect(fake.downloads).toBe(1)
    fake.finishDownload()
    await settle()
    await updater.checkNow()
    vi.advanceTimersByTime(CHECK_INTERVAL_MS)
    await settle()
    expect(fake.downloads).toBe(1)
    expect(updater.state()).toEqual({ ready: '0.1.19', downloading: null, failed: null })
  })

  it('a failed download is logged and kept to show, stops saying downloading, and the next check tries again', async () => {
    fake.newest = '0.1.19'
    updater.start()
    await settle()
    fake.failDownload('net::ERR_CONNECTION_RESET')
    await settle()
    expect(log).toHaveBeenCalledWith('[orbit] update failed: net::ERR_CONNECTION_RESET')
    expect(updater.state()).toEqual({ ready: null, downloading: null, failed: 'Orbit 0.1.19 did not download: net::ERR_CONNECTION_RESET' })
    await updater.checkNow()
    expect(fake.downloads).toBe(2)
    expect(updater.state()).toEqual({ ready: null, downloading: '0.1.19', failed: null })
  })

  it('is ready only once Squirrel staged the download: until then a restart would install what was staged before', async () => {
    fake.newest = '0.1.18'
    updater.start()
    await settle()
    fake.finishDownload()
    fake.newest = '0.1.19'
    await updater.checkNow()
    fake.fetchDownload()
    await settle()
    // Fetched but not staged: 0.1.18 is still what a restart installs, and 0.1.19 is still on its way.
    expect(updater.state()).toEqual({ ready: '0.1.18', downloading: '0.1.19', failed: null })
    staging.emit('update-downloaded')
    expect(updater.state()).toEqual({ ready: '0.1.19', downloading: null, failed: null })
  })

  it('downloads one release at a time: a newer one found meanwhile is fetched once the download under way settles', async () => {
    fake.newest = '0.1.19'
    updater.start()
    await settle()
    // 0.1.20 is published while 0.1.19 downloads: electron-updater would only join the 0.1.19 download.
    fake.newest = '0.1.20'
    expect(await updater.checkNow()).toEqual({ ready: null, downloading: '0.1.19', failed: null })
    expect(fake.downloads).toBe(1)
    // The 0.1.19 download (the fake keeps the version each download began with) is staged; the look again finds 0.1.20.
    fake.finishDownload()
    await settle()
    expect(fake.checks).toBe(3)
    expect(fake.downloads).toBe(2)
    expect(updater.state()).toEqual({ ready: '0.1.19', downloading: '0.1.20', failed: null })
    fake.finishDownload()
    expect(updater.state()).toEqual({ ready: '0.1.20', downloading: null, failed: null })
  })

  it('never replaces the downloaded update with an older release (one pulled from the feed)', async () => {
    fake.newest = '0.1.20'
    updater.start()
    await settle()
    fake.finishDownload()
    fake.newest = '0.1.19'
    await updater.checkNow()
    expect(fake.downloads).toBe(1)
    expect(updater.state()).toEqual({ ready: '0.1.20', downloading: null, failed: null })
  })

  it('a newer download failing while a restart waits on the quit guard keeps the restart into the update on offer', async () => {
    fake.newest = '0.1.19'
    updater.start()
    await settle()
    fake.finishDownload()
    fake.newest = '0.1.20'
    await updater.checkNow()
    updater.install()
    fake.failDownload('net::ERR_CONNECTION_RESET')
    await settle()
    expect(abandoned).toBe(0)
    expect(updater.state().ready).toBe('0.1.19')
    expect(updater.installOnQuit()).toBe(true)
    expect(fake.installs).toBe(1)
  })

  it('looks no more once disposed (Orbit quitting)', async () => {
    updater.start()
    await settle()
    updater.dispose()
    vi.advanceTimersByTime(CHECK_INTERVAL_MS)
    updater.checkIfStale()
    expect(fake.checks).toBe(1)
  })

  it('checkNow answers with the state after the check: up to date, or the download it started', async () => {
    updater.start()
    await settle()
    expect(await updater.checkNow()).toEqual({ ready: null, downloading: null, failed: null })
    fake.newest = '0.2.0'
    expect(await updater.checkNow()).toEqual({ ready: null, downloading: '0.2.0', failed: null })
  })

  it('checkNow rejects with why when the check fails, and when updates are off', async () => {
    updater.start()
    await settle()
    fake.nextCheck = () => Promise.reject(new Error('net::ERR_INTERNET_DISCONNECTED'))
    await expect(updater.checkNow()).rejects.toThrow('net::ERR_INTERNET_DISCONNECTED')
    fake.nextCheck = async () => null
    await expect(updater.checkNow()).rejects.toThrow('Updates come only with the packaged app')
  })

  it('looks again when the window comes to the front, but not within ten minutes of the last look', async () => {
    updater.start()
    await settle()
    updater.checkIfStale()
    expect(fake.checks).toBe(1)
    vi.advanceTimersByTime(FOCUS_CHECK_GAP_MS - 1)
    updater.checkIfStale()
    expect(fake.checks).toBe(1)
    vi.advanceTimersByTime(1)
    updater.checkIfStale()
    expect(fake.checks).toBe(2)
    // Coming to the front again and again right after counts once.
    updater.checkIfStale()
    updater.checkIfStale()
    expect(fake.checks).toBe(2)
    // A check Chad asked for also counts as the last look.
    vi.advanceTimersByTime(FOCUS_CHECK_GAP_MS)
    await updater.checkNow()
    updater.checkIfStale()
    expect(fake.checks).toBe(3)
  })

  it('the four-hour timer skips its look when another began under ten minutes before it', async () => {
    updater.start()
    await settle()
    vi.advanceTimersByTime(CHECK_INTERVAL_MS - 60_000)
    await updater.checkNow()
    expect(fake.checks).toBe(2)
    vi.advanceTimersByTime(60_000)
    expect(fake.checks).toBe(2)
    vi.advanceTimersByTime(CHECK_INTERVAL_MS)
    expect(fake.checks).toBe(3)
  })

  it('fetches nothing over a restart into the update that is under way', async () => {
    updater.start()
    downloaded('0.2.0')
    updater.install()
    fake.newest = '0.3.0'
    vi.advanceTimersByTime(CHECK_INTERVAL_MS + FOCUS_CHECK_GAP_MS)
    updater.checkIfStale()
    expect(await updater.checkNow()).toEqual({ ready: '0.2.0', downloading: null, failed: null })
    expect(fake.checks).toBe(1)
    expect(fake.downloads).toBe(0)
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
    expect(updater.state().ready).toBe('0.2.0')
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
    expect(updater.state().ready).toBe('0.2.0')
    expect(ready).toEqual(['0.2.0'])
    // The request is gone: a later quit is an ordinary one.
    expect(updater.installOnQuit()).toBe(false)
  })

  it('keeps a downloaded update when a later check fails with no restart under way: logged only', () => {
    updater.start()
    downloaded('0.2.0')
    fake.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'))
    expect(updater.state().ready).toBe('0.2.0')
    expect(ready).toEqual(['0.2.0'])
    expect(log.mock.calls).toEqual([['[orbit] update failed: net::ERR_INTERNET_DISCONNECTED']])
    expect(failed).toEqual([])
    expect(abandoned).toBe(0)
    // Still on offer, and the checks go on, for a newer release.
    vi.advanceTimersByTime(2 * CHECK_INTERVAL_MS)
    expect(fake.checks).toBe(3)
    expect(updater.state().ready).toBe('0.2.0')
  })

  it('drops a restart still waiting on the quit guard when the update fails: stands the guard down without saying an install failed', () => {
    updater.start()
    downloaded('0.2.0')
    updater.install()
    staging.emit('error', new Error('staged update removed'))
    expect(failed).toEqual([])
    expect(abandoned).toBe(1)
    expect(updater.state().ready).toBeNull()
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
    staging.emit('error', new Error('Code signature did not pass validation'))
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
    staging.emit('error', new Error('Code signature did not pass validation'))
    vi.advanceTimersByTime(CHECK_INTERVAL_MS)
    downloaded('0.3.0')
    expect(updater.state().ready).toBe('0.3.0')
    expect(ready).toEqual(['0.2.0', null, '0.3.0'])
  })

  it('a check failing while a restart waits on the quit guard keeps the restart into the update', async () => {
    updater.start()
    await settle()
    downloaded('0.2.0')
    updater.install()
    fake.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'))
    expect(abandoned).toBe(0)
    expect(updater.state().ready).toBe('0.2.0')
    expect(updater.installOnQuit()).toBe(true)
    expect(fake.installs).toBe(1)
  })

  it('a newer download failing once the install started does not say the install failed', async () => {
    fake.newest = '0.1.19'
    updater.start()
    await settle()
    fake.finishDownload()
    fake.newest = '0.1.20'
    await updater.checkNow()
    updater.install()
    expect(updater.installOnQuit()).toBe(true)
    fake.failDownload('net::ERR_CONNECTION_RESET')
    await settle()
    expect(failed).toEqual([])
    expect(fake.installs).toBe(1)
  })

  it('a staging that fails after the fetch settles the download as failed, and offers nothing', async () => {
    fake.newest = '0.1.19'
    updater.start()
    await settle()
    fake.fetchDownload()
    await settle()
    staging.emit('error', new Error('Code signature did not pass validation'))
    expect(updater.state()).toEqual({ ready: null, downloading: null, failed: 'Orbit 0.1.19 did not download: Code signature did not pass validation' })
    // A stray staging later does not offer the version that failed.
    staging.emit('update-downloaded')
    expect(updater.state().ready).toBeNull()
    // And the next look downloads it again.
    await updater.checkNow()
    expect(fake.downloads).toBe(2)
  })

  it('stops its checks on dispose', () => {
    updater.start()
    updater.dispose()
    vi.advanceTimersByTime(2 * CHECK_INTERVAL_MS)
    expect(fake.checks).toBe(1)
  })
})
