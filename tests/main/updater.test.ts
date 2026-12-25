// @vitest-environment node
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHECK_INTERVAL_MS, FOCUS_CHECK_GAP_MS, Updater, type AutoUpdaterLike } from '../../src/main/updater'
import { QuitGuard } from '../../src/main/quitGuard'
import type { UpdateState } from '../../src/shared/types'
import { deferred } from '../deferred'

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
let log: ReturnType<typeof vi.fn<(message: string) => void>>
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
    ...noDeps,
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

const noDeps = {
  onChange: () => {}, quit: () => {}, onInstallFailed: () => {}, onRestartAbandoned: () => {}, log: () => {},
  confirmRestart: async () => false, restartWhenIdle: () => {},
}

afterEach(() => {
  updater.dispose()
  vi.useRealTimers()
})

describe('connector restarts', () => {
  function wireConnector() {
    let busy = true
    const prepare = vi.fn(async () => {})
    const ask = vi.fn(async () => 'quit' as const)
    const confirmRestart = vi.fn<ConstructorParameters<typeof Updater>[2]['confirmRestart']>(async () => true)
    const quit = vi.fn()
    const guard = new QuitGuard({ activeTurns: () => 0, prepare, ask, quit, hide: () => {}, quitDropped: () => updater.cancelRestart() })
    updater = new Updater(fake, staging, {
      ...noDeps,
      quit,
      confirmRestart,
      restartWhenIdle: (cancel) => guard.restartWhenIdle(() => busy, cancel),
      onRestartAbandoned: () => guard.standDown(),
    })
    updater.start()
    downloaded('0.2.0')
    return { guard, prepare, ask, confirmRestart, quit, setBusy: (value: boolean) => { busy = value } }
  }

  it('only prepares after native approval and idle, then installs the exact staged release through the normal quit', async () => {
    const { guard, ask, prepare, confirmRestart, quit, setBusy } = wireConnector()
    await expect(updater.requestRestart('0.2.0')).resolves.toBe(true)
    expect(confirmRestart).toHaveBeenCalledWith('0.2.0', undefined)
    expect(updater.restartRequestedVersion).toBe('0.2.0')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(prepare).not.toHaveBeenCalled()
    expect(quit).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
    setBusy(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(quit).toHaveBeenCalledTimes(1)
    expect(guard.holds()).toBe(false)
    expect(updater.installOnQuit()).toBe(true)
    expect(updater.installOnQuit()).toBe(false)
    expect(fake.installs).toBe(1)
  })

  it('decline, aborted relay and stale versions cannot arm or leave a confirmation in progress', async () => {
    const { prepare, confirmRestart } = wireConnector()
    await expect(updater.requestRestart('0.1.9')).rejects.toThrow('staged update')
    expect(confirmRestart).not.toHaveBeenCalled()
    confirmRestart.mockResolvedValueOnce(false)
    await expect(updater.requestRestart('0.2.0')).resolves.toBe(false)
    const controller = new AbortController()
    const answer = deferred<boolean>()
    confirmRestart.mockReturnValueOnce(answer.promise)
    const prompt = updater.requestRestart('0.2.0', controller.signal)
    await expect(updater.requestRestart('0.2.0')).rejects.toThrow('confirmation open')
    controller.abort()
    answer.resolve(true)
    await expect(prompt).resolves.toBe(false)
    expect(updater.restartRequestedVersion).toBeNull()
    expect(prepare).not.toHaveBeenCalled()
    confirmRestart.mockRejectedValueOnce(new Error('window closed'))
    await expect(updater.requestRestart('0.2.0')).rejects.toThrow('window closed')
    await expect(updater.requestRestart('0.2.0')).resolves.toBe(true)
  })

  it('requires a stable staged release before asking, and revalidates the offer after asking', async () => {
    const { confirmRestart, prepare } = wireConnector()
    const answer = deferred<boolean>()
    confirmRestart.mockReturnValueOnce(answer.promise)
    const prompt = updater.requestRestart('0.2.0')
    fake.newest = '0.3.0'
    await updater.checkNow()
    fake.fetchDownload()
    expect(updater.stagedVersion).toBe('0.2.0')
    staging.emit('update-downloaded')
    answer.resolve(true)
    await expect(prompt).rejects.toThrow('staged update')
    expect(updater.stagedVersion).toBe('0.3.0')
    expect(updater.restartRequestedVersion).toBeNull()

    fake.newest = '0.4.0'
    await updater.checkNow()
    await expect(updater.requestRestart('0.3.0')).rejects.toThrow('downloading or staging')
    expect(confirmRestart).toHaveBeenCalledTimes(1)
    expect(prepare).not.toHaveBeenCalled()
  })

  it('does not download a newer release from a check that resolves after approval', async () => {
    const { guard } = wireConnector()
    const finish = deferred<Check>()
    fake.nextCheck = () => finish.promise
    await settle()
    const check = updater.checkNow()
    await expect(updater.requestRestart('0.2.0')).resolves.toBe(true)
    finish.resolve(finds('0.3.0'))
    expect(await check).toEqual({ ready: '0.2.0', downloading: null, failed: null })
    expect(fake.downloads).toBe(0)
    guard.activated()
    expect(updater.restartRequestedVersion).toBeNull()
    fake.newest = '0.3.0'
    fake.nextCheck = async () => finds(fake.newest)
    await updater.checkNow()
    expect(fake.downloads).toBe(1)
  })

  it.each(['reactivation', 'native failure', 'restaging'] as const)('drops the pending restart on %s', async (event) => {
    const { guard, prepare, setBusy } = wireConnector()
    await updater.requestRestart('0.2.0')
    await vi.advanceTimersByTimeAsync(0)
    if (event === 'reactivation') guard.activated()
    if (event === 'native failure') staging.emit('error', new Error('staged update removed'))
    if (event === 'restaging') downloaded('0.3.0')
    setBusy(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(prepare).not.toHaveBeenCalled()
    expect(updater.restartRequestedVersion).toBeNull()
    expect(updater.installOnQuit()).toBe(false)
  })

  it('keeps a manual refresh separate from an exact connector restart in either order', async () => {
    const { confirmRestart } = wireConnector()
    await settle()
    const pending = deferred<Check>()
    fake.nextCheck = () => pending.promise
    const manual = updater.install()
    await expect(updater.requestRestart('0.2.0')).rejects.toThrow('restart in progress')
    expect(confirmRestart).not.toHaveBeenCalled()
    pending.resolve(finds('0.2.0'))
    await manual
    updater.cancelRestart()
    expect(await updater.requestRestart('0.2.0')).toBe(true)
    await expect(updater.install()).rejects.toThrow('restart in progress')
    expect(updater.restartRequestedVersion).toBe('0.2.0')
  })

  it('keeps native staging authoritative when a cache write fails after handoff', async () => {
    const { confirmRestart } = wireConnector()
    await settle()
    fake.newest = '0.3.0'
    const transfer = deferred()
    fake.downloadUpdate = () => transfer.promise
    await updater.checkNow()
    fake.emit('update-downloaded', { version: '0.3.0' })
    transfer.reject(new Error('cache write failed'))
    await settle()
    await expect(updater.requestRestart('0.2.0')).rejects.toThrow('downloading or staging')
    expect(confirmRestart).not.toHaveBeenCalled()
    staging.emit('update-downloaded')
    expect(updater.stagedVersion).toBe('0.3.0')
    await expect(updater.requestRestart('0.2.0')).rejects.toThrow('staged update')
  })

  it('refuses to use a previously staged offer after a native error, until it is staged again', async () => {
    const { confirmRestart } = wireConnector()
    fake.newest = '0.2.0'
    staging.emit('error', new Error('staged update removed'))
    expect(updater.stagedVersion).toBeNull()
    await expect(updater.requestRestart('0.2.0')).rejects.toThrow('staged update')
    expect(confirmRestart).not.toHaveBeenCalled()
    await updater.checkNow()
    fake.finishDownload()
    expect(updater.stagedVersion).toBe('0.2.0')
  })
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
    await updater.install()
    expect(updater.installOnQuit()).toBe(true)
    expect(fake.installs).toBe(1)
  })

  it('starts a fresh check after a background check that selected its release before the click', async () => {
    const background = deferred<Check>()
    fake.nextCheck = () => background.promise
    updater.start()
    downloaded('0.2.0')
    fake.newest = '0.3.0'
    const restart = updater.install()
    expect(fake.checks).toBe(1)
    fake.nextCheck = async () => finds(fake.newest)
    background.resolve(finds('0.2.1'))
    await settle()
    expect(fake.checks).toBe(2)
    expect(fake.downloads).toBe(1)
    expect(updater.state().downloading).toBe('0.3.0')
    expect(quits).toBe(0)
    fake.finishDownload()
    await restart
    expect(updater.stagedVersion).toBe('0.3.0')
    expect(quits).toBe(1)
  })

  it('releases every caller on cancellation and ignores a late check error', async () => {
    updater.start()
    await settle()
    downloaded('0.2.0')
    const pending = deferred<Check>()
    fake.nextCheck = () => pending.promise
    const first = updater.install()
    const second = updater.install()
    updater.cancelRestart()
    await Promise.all([first, second])
    pending.reject(new Error('offline'))
    await settle()
    expect(quits).toBe(0)
    expect(updater.installOnQuit()).toBe(false)
  })

  it('preserves the background download when a restart supersedes a check and is then canceled', async () => {
    const prior = deferred<Check>()
    fake.nextCheck = () => prior.promise
    updater.start()
    downloaded('0.2.0')
    const fresh = deferred<Check>()
    fake.nextCheck = () => fresh.promise
    const restart = updater.install()
    prior.resolve(finds('0.2.1'))
    await settle()
    expect(fake.checks).toBe(2)
    expect(fake.downloads).toBe(0)
    updater.cancelRestart()
    await restart
    fake.newest = '0.3.0'
    fresh.resolve(finds(fake.newest))
    await settle()
    expect(fake.downloads).toBe(1)
    fake.finishDownload()
    expect(updater.stagedVersion).toBe('0.3.0')
    expect(quits).toBe(0)
  })

  it('keeps a newer release spotted by an independent check during another download after cancel', async () => {
    updater.start()
    await settle()
    downloaded('0.2.0')
    fake.newest = '0.3.0'
    await updater.checkNow()
    fake.newest = '0.4.0'
    const check = updater.checkNow()
    const restart = updater.install()
    await check
    updater.cancelRestart()
    await restart
    fake.finishDownload()
    await settle()
    expect(updater.state().downloading).toBe('0.4.0')
    expect(fake.downloads).toBe(2)
    expect(quits).toBe(0)
  })

  it('cancels a restart during staging without losing the download or quitting later', async () => {
    updater.start()
    await settle()
    downloaded('0.2.0')
    fake.newest = '0.3.0'
    const restart = updater.install()
    await settle()
    updater.cancelRestart()
    await restart
    fake.finishDownload()
    expect(quits).toBe(0)
    expect(updater.installOnQuit()).toBe(false)
    expect(updater.stagedVersion).toBe('0.3.0')
    await updater.install()
    expect(quits).toBe(1)
  })

  it('can replace a failed download with a release published while it was in flight', async () => {
    updater.start()
    await settle()
    downloaded('0.2.0')
    fake.newest = '0.3.0'
    await updater.checkNow()
    const restart = updater.install()
    fake.newest = '0.4.0'
    fake.failDownload('withdrawn')
    await settle()
    expect(updater.state().downloading).toBe('0.4.0')
    expect(quits).toBe(0)
    fake.finishDownload()
    await restart
    expect(updater.stagedVersion).toBe('0.4.0')
    expect(quits).toBe(1)
  })

  it('refreshes a ready update at restart, even within the focus gap, and waits for native staging', async () => {
    fake.newest = '0.1.292'
    updater.start()
    await settle()
    fake.finishDownload()
    fake.newest = '0.1.293'
    const restart = updater.install()
    const duplicate = updater.install()
    await settle()
    expect(quits).toBe(0)
    expect(fake.checks).toBe(2)
    expect(fake.downloads).toBe(2)
    fake.fetchDownload()
    await settle()
    expect(quits).toBe(0)
    expect(updater.installOnQuit()).toBe(false)
    staging.emit('update-downloaded')
    await Promise.all([restart, duplicate])
    expect(fake.checks).toBe(3)
    expect(updater.stagedVersion).toBe('0.1.293')
    expect(quits).toBe(1)
    expect(updater.installOnQuit()).toBe(true)
    expect(fake.installs).toBe(1)
  })

  it.each(['resolves', 'rejects'])('waits for an earlier transfer that %s after native staging', async (outcome) => {
    const transfer = deferred()
    const download = fake.downloadUpdate.bind(fake)
    fake.downloadUpdate = vi.fn(download).mockImplementationOnce(() => transfer.promise)
    fake.newest = '0.2.0'
    updater.start()
    await settle()
    downloaded('0.2.0')
    fake.newest = '0.3.0'
    const restart = updater.install()
    await settle()
    expect(fake.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(quits).toBe(0)
    // An explicit check can replace the library's selected release while it finishes the old transfer.
    fake.newest = '0.4.0'
    const concurrent = updater.checkNow()
    await settle()
    if (outcome === 'resolves') transfer.resolve()
    else transfer.reject(new Error('cache write failed'))
    expect((await concurrent).downloading).toBe('0.4.0')
    expect(fake.downloadUpdate).toHaveBeenCalledTimes(2)
    fake.finishDownload()
    await restart
    expect(updater.stagedVersion).toBe('0.4.0')
    expect(quits).toBe(1)
  })

  it('joins a download and picks up a release published while it was staging', async () => {
    fake.newest = '0.2.0'
    updater.start()
    await settle()
    downloaded('0.1.9')
    fake.fetchDownload()
    const restart = updater.install()
    vi.advanceTimersByTime(CHECK_INTERVAL_MS)
    updater.checkIfStale()
    expect(fake.checks).toBe(1)
    fake.newest = '0.3.0'
    await updater.checkNow()
    staging.emit('update-downloaded')
    await settle()
    expect(quits).toBe(0)
    expect(fake.downloads).toBe(2)
    expect(updater.state().downloading).toBe('0.3.0')
    fake.finishDownload()
    await restart
    expect(fake.checks).toBe(4)
    expect(updater.stagedVersion).toBe('0.3.0')
    expect(quits).toBe(1)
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

  it('keeps Orbit open when a newer download fails, then lets a retry install it', async () => {
    fake.newest = '0.1.19'
    updater.start()
    await settle()
    fake.finishDownload()
    fake.newest = '0.1.20'
    await updater.checkNow()
    const restart = updater.install()
    fake.failDownload('net::ERR_CONNECTION_RESET')
    await expect(restart).rejects.toThrow('ERR_CONNECTION_RESET')
    expect(abandoned).toBe(0)
    expect(updater.state().ready).toBe('0.1.19')
    expect(quits).toBe(0)
    expect(updater.installOnQuit()).toBe(false)
    const retry = updater.install()
    await settle()
    fake.finishDownload()
    await retry
    expect(updater.stagedVersion).toBe('0.1.20')
    expect(updater.installOnQuit()).toBe(true)
    expect(fake.installs).toBe(1)
  })

  it.each(['0.2.0', '0.1.9'])('keeps the staged release after a failed release rolls back to %s', async (latest) => {
    updater.start()
    await settle()
    downloaded('0.2.0')
    fake.newest = '0.3.0'
    await updater.checkNow()
    fake.failDownload('missing zip')
    await settle()
    fake.newest = latest
    await updater.install()
    expect(updater.state()).toEqual({ ready: '0.2.0', downloading: null, failed: null })
    expect(quits).toBe(1)
  })

  it('never quits into an older offer after a failed check or native staging error', async () => {
    updater.start()
    await settle()
    downloaded('0.2.0')
    fake.nextCheck = async () => { throw new Error('offline') }
    await expect(updater.install()).rejects.toThrow('offline')
    fake.newest = '0.3.0'
    fake.nextCheck = async () => finds(fake.newest)
    const restart = updater.install()
    await settle()
    fake.fetchDownload()
    staging.emit('error', new Error('validation failed'))
    await expect(restart).rejects.toThrow('validation failed')
    expect(quits).toBe(0)
    expect(updater.installOnQuit()).toBe(false)
    expect(fake.installs).toBe(0)
  })

  it('stops waiting for staging when disposed, without restarting or checking again', async () => {
    updater.start()
    await settle()
    downloaded('0.2.0')
    fake.newest = '0.3.0'
    const restart = updater.install()
    await settle()
    updater.dispose()
    await restart
    fake.finishDownload()
    expect(quits).toBe(0)
    expect(fake.checks).toBe(2)
    expect(updater.installOnQuit()).toBe(false)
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
    await updater.install()
    fake.newest = '0.3.0'
    vi.advanceTimersByTime(CHECK_INTERVAL_MS + FOCUS_CHECK_GAP_MS)
    updater.checkIfStale()
    expect(await updater.checkNow()).toEqual({ ready: '0.2.0', downloading: null, failed: null })
    expect(fake.checks).toBe(2)
    expect(fake.downloads).toBe(0)
  })

  it('restarts only into a downloaded update, by quitting through the quit guard first, not by installing at once', async () => {
    updater.start()
    await expect(updater.install()).rejects.toThrow('No update is downloaded yet')
    expect(quits).toBe(0)
    downloaded('0.2.0')
    await updater.install()
    expect(quits).toBe(1)
    expect(fake.installs).toBe(0)
  })

  it('installs once a quit the guard held goes ahead; the install’s own quit then goes ahead too', async () => {
    updater.start()
    downloaded('0.2.0')
    await updater.install()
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

  it('quits plainly when Chad came back to Orbit before the held quit went ahead, and keeps the update', async () => {
    updater.start()
    downloaded('0.2.0')
    await updater.install()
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
    await updater.install()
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
    await updater.install()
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
      prepare: () => {
        updater.dispose() // prepareQuit stops update checks before the guard releases the quit.
        return new Promise<void>((resolve) => (letGo = resolve)).then(() => void steps.push('let go'))
      },
      quitDropped: () => updater.cancelRestart(),
    })
    fake.quitAndInstall = () => void steps.push('install')
    updater = new Updater(fake, staging, { ...noDeps, quit: () => { expect(guard.holds()).toBe(true) } })
    updater.start()
    downloaded('0.2.0')
    await updater.install()
    // The first before-quit is held while the runs are let go.
    expect(guard.quitting).toBe(true)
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
    await updater.install()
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

  it('says why when the install throws, without standing the quit guard down (its quit was prepared); the update stays ready', async () => {
    updater.start()
    downloaded('0.2.0')
    fake.quitAndInstall = () => {
      throw new Error('Squirrel is not ready')
    }
    await updater.install()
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

  it('drops a restart still waiting on the quit guard when the update fails: stands the guard down without saying an install failed', async () => {
    updater.start()
    downloaded('0.2.0')
    await updater.install()
    staging.emit('error', new Error('staged update removed'))
    expect(failed).toEqual([])
    expect(abandoned).toBe(1)
    expect(updater.state().ready).toBeNull()
    expect(ready).toEqual(['0.2.0', null])
    expect(updater.installOnQuit()).toBe(false)
    expect(fake.installs).toBe(0)
    vi.advanceTimersByTime(CHECK_INTERVAL_MS)
    expect(fake.checks).toBe(3)
  })

  it('says why when the install fails after it started, without standing the quit guard down', async () => {
    updater.start()
    downloaded('0.2.0')
    await updater.install()
    expect(updater.installOnQuit()).toBe(true)
    staging.emit('error', new Error('Code signature did not pass validation'))
    expect(failed).toEqual(['Code signature did not pass validation'])
    expect(abandoned).toBe(0)
    expect(ready).toEqual(['0.2.0', null])
    expect(updater.installOnQuit()).toBe(false)
    expect(fake.installs).toBe(1)
  })

  it('offers the newer version when a later download replaces a failed one', async () => {
    updater.start()
    downloaded('0.2.0')
    await updater.install()
    expect(updater.installOnQuit()).toBe(true)
    staging.emit('error', new Error('Code signature did not pass validation'))
    vi.advanceTimersByTime(CHECK_INTERVAL_MS)
    downloaded('0.3.0')
    expect(updater.state().ready).toBe('0.3.0')
    expect(ready).toEqual(['0.2.0', null, '0.3.0'])
  })

  it('keeps the restart through updater errors before and after the install starts', async () => {
    updater.start()
    await settle()
    downloaded('0.2.0')
    await updater.install()
    fake.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'))
    expect(abandoned).toBe(0)
    expect(updater.state().ready).toBe('0.2.0')
    expect(updater.installOnQuit()).toBe(true)
    expect(fake.installs).toBe(1)
    fake.emit('error', new Error('net::ERR_CONNECTION_RESET'))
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
