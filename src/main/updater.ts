import { errorMessage } from '../shared/errors'

/** How often a running Orbit looks for an update after the one at launch. */
export const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000

/**
 * The part of electron-updater's autoUpdater Orbit uses, so tests pass a fake. Its feed is the `publish:` block of
 * electron-builder.yml (written into the app as app-update.yml); it downloads what it finds and installs it on quit.
 */
export interface AutoUpdaterLike {
  checkForUpdates(): Promise<unknown>
  quitAndInstall(): void
  on(event: 'update-downloaded', listener: (info: { version: string }) => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
}

export interface UpdaterDeps {
  /** The downloaded update changed: `version` installs on the next restart; null when none is ready any more. */
  onReady(version: string | null): void
  /** Quits Orbit the way Cmd+Q does, through the quit guard (app.quit). */
  quit(): void
  /**
   * The install failed. It starts only once the quit guard prepared the quit (the runs let go, new starts refused), so
   * Orbit cannot carry on: it says why, then quits.
   */
  onInstallFailed(message: string): void
  /**
   * A restart Chad asked for will not happen after all, before its install started: the quit guard stands down
   * (QuitGuard.standDown).
   */
  onRestartAbandoned(): void
  log(message: string): void
}

/**
 * The packaged app's updates, on electron-updater's own model: a check at start() and every four hours until an update
 * is downloaded, which then installs when Orbit quits, or now through install() ("Restart to update"). Any `error` is
 * logged once; one during a restart into the update drops the update and the restart, and the checks start again.
 *
 * Accepted electron-updater limitation: once quitAndInstall() waits on Squirrel.Mac, a staging that fails and a later
 * check that stages can still restart Orbit through MacUpdater's own listener.
 */
export class Updater {
  /** The downloaded version, which the next restart installs; null until one is, or once it failed. */
  private version: string | null = null
  private timer: NodeJS.Timeout | null = null
  /** Chad asked to restart into the update ('asked'), and the quit guard let that quit through ('installing'). */
  private restart: 'none' | 'asked' | 'installing' = 'none'

  constructor(
    private readonly updater: AutoUpdaterLike,
    private readonly deps: UpdaterDeps,
  ) {}

  ready(): string | null {
    return this.version
  }

  start(): void {
    this.updater.on('update-downloaded', (info) => {
      this.version = info.version
      this.dispose()
      this.deps.onReady(this.version)
    })
    this.updater.on('error', (err) => {
      const message = errorMessage(err)
      this.deps.log(`[orbit] update failed: ${message}`)
      // With no restart under way the error is a check's (one still in flight after the download, say): the
      // downloaded update stays on offer. During a restart it is the install's: the update and the restart go.
      if (this.restart === 'none') return
      const installing = this.restart === 'installing'
      this.version = null
      this.deps.onReady(null)
      this.schedule()
      this.abandon(message, installing)
    })
    this.check()
    this.schedule()
  }

  /** Chad asked to restart into the update: Orbit quits through the quit guard, and installOnQuit takes it from there. */
  install(): void {
    if (this.version === null) throw new Error('No update is downloaded yet')
    this.restart = 'asked'
    this.deps.quit()
  }

  /** Chad came back to Orbit before the quit went ahead: it no longer restarts into the update. */
  cancelRestart(): void {
    if (this.restart === 'asked') this.restart = 'none'
  }

  /**
   * A quit the quit guard let through (prepared): true when it is held for the install Chad asked for. The install closes
   * the windows and quits again itself, and that quit, like any other, is false. An install that throws also holds the
   * quit, while Orbit says why before it quits (onInstallFailed).
   */
  installOnQuit(): boolean {
    if (this.restart !== 'asked' || this.version === null) return false
    this.restart = 'installing'
    try {
      this.updater.quitAndInstall()
    } catch (err) {
      this.deps.log(`[orbit] restart into the update failed: ${errorMessage(err)}`)
      this.abandon(errorMessage(err), true)
    }
    return true
  }

  /**
   * The restart into the update will not happen: the request goes. An install that had started failed after its quit was
   * prepared, so Chad hears why and Orbit quits (onInstallFailed); a restart still waiting on the quit guard just does
   * not happen, and the guard stands down.
   */
  private abandon(message: string, installing: boolean): void {
    this.restart = 'none'
    if (installing) this.deps.onInstallFailed(message)
    else this.deps.onRestartAbandoned()
  }

  dispose(): void {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
  }

  private schedule(): void {
    this.dispose()
    this.timer = setInterval(() => this.check(), CHECK_INTERVAL_MS)
  }

  private check(): void {
    // A failure is also emitted as 'error', which logs it.
    this.updater.checkForUpdates().catch(() => {})
  }
}
