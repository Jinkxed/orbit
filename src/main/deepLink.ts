import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../shared/errors'
import { NAVIGATE_CHANNEL, orbitObjectPlace } from '../shared/navigate'
import { type SessionRef, sessionKey } from '../shared/thread'
import { ORBIT_SCHEME, type OrbitLink, parseOrbitUrl } from '../shared/orbitLinks'
import { stmt } from './store/db'

const ORBIT_PREFIX = `${ORBIT_SCHEME}://`

/**
 * The orbit:// link on a second launch's command line, or null. macOS hands a link to the running app as open-url; a
 * second launch's arguments carry one only when it was started with the link (`open -n`, a script).
 */
export const linkInArgv = (argv: readonly string[]): string | null =>
  argv.find((arg) => arg.slice(0, ORBIT_PREFIX.length).toLowerCase() === ORBIT_PREFIX) ?? null

function outsideTarget(db: DatabaseSync, link: OrbitLink) {
  return stmt(db, 'SELECT id, state FROM external_sessions WHERE provider = ? AND native_ref = ?').get(link.provider, link.ref) as
    | { id: string; state: string }
    | undefined
}

/** A dismissed outside row stays addressable without a card. Active rows must follow the board, including removals. */
export function isDismissedSessionLink(db: DatabaseSync, href: unknown): boolean {
  const link = typeof href === 'string' && parseOrbitUrl(href)
  return !!link && outsideTarget(db, link)?.state === 'dismissed'
}

/** The board session a link names: its outside row when Orbit lists one, else the newest run on that ref; null when neither. */
export function resolveLink(db: DatabaseSync, link: OrbitLink): SessionRef | null {
  const outside = outsideTarget(db, link)
  if (outside) return { type: 'outside', id: outside.id }
  const run = stmt(db, 'SELECT id FROM runs WHERE provider = ? AND native_ref = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(
    link.provider,
    link.ref,
  ) as { id: string } | undefined
  return run ? { type: 'run', id: run.id } : null
}

/** The part of a BrowserWindow a link uses, so tests can pass a fake. */
export interface LinkWindow {
  isMinimized(): boolean
  restore(): void
  focus(): void
  webContents: { send(channel: string): void }
}

export interface DeepLinkDeps {
  resolve(link: OrbitLink): SessionRef | null
  /** The focused window, else any open one; null when none is open. */
  window(): LinkWindow | null
  /** Opens a new window, which starts loading the app. */
  createWindow(): LinkWindow
  log(message: string): void
}

/**
 * Opens the places orbit:// links name. The newest link's place waits here until the page takes it: the page
 * takes it once its first load is in, and again each time it is told a link arrived, so a link that arrives while the
 * page loads or reloads is not lost and cannot be overwritten by the stored selection. A link that arrives before the
 * app is ready (macOS launching Orbit for it) is resolved at ready(), as the database is not open before then. A link
 * Orbit cannot open is logged and ignored, never thrown. Once closed (Orbit quitting), nothing opens a window again.
 */
export class DeepLinks {
  private deps: DeepLinkDeps | null = null
  private early: string[] = []
  private pending: string | null = null
  private closed = false

  open(url: string): void {
    if (this.deps) this.handle(this.deps, url)
    else if (!this.closed) this.early.push(url)
  }

  /** The app is ready: links from now on open at once, and those held so far open in order. */
  ready(deps: DeepLinkDeps): void {
    if (this.closed) return
    this.deps = deps
    for (const url of this.early.splice(0)) this.handle(deps, url)
  }

  /** Orbit is quitting: links and show() open nothing from now on, and links held for ready are dropped. */
  close(): void {
    this.closed = true
    this.deps = null
    this.early = []
  }

  /** The pending session key, Orbit object URL or Settings place, cleared as it is taken. */
  take(): string | null {
    const key = this.pending
    this.pending = null
    return key
  }

  /** Brings Orbit's window forward (restored, focused), opening one when none is; nothing before the app is ready. */
  show(): LinkWindow | null {
    return this.deps ? this.bringForward(this.deps) : null
  }

  /**
   * Brings Orbit's window forward showing `key`: a session key (`outside:<id>`, `run:<id>`), or a Settings page's place (settingsPlace). It
   * waits for the page to take it, as a link's session does; nothing before the app is ready or once closed.
   */
  showPlace(key: string): void {
    if (this.deps) this.place(this.deps, key)
  }

  /** Leaves `key` for the page to take and tells it, bringing the window forward (a page still loading takes it once loaded). */
  private place(deps: DeepLinkDeps, key: string): void {
    this.pending = key
    this.bringForward(deps).webContents.send(NAVIGATE_CHANNEL)
  }

  private bringForward(deps: DeepLinkDeps): LinkWindow {
    const win = deps.window() ?? deps.createWindow()
    if (win.isMinimized()) win.restore()
    win.focus()
    return win
  }

  /**
   * Follows a link from inside Orbit. A failure is reported to the caller so the UI can show it.
   */
  follow(url: string): void {
    if (!this.deps) throw new Error('Orbit is not ready to open sessions yet')
    const failed = this.navigate(this.deps, url)
    if (failed) throw new Error(failed)
  }

  private handle(deps: DeepLinkDeps, url: string): void {
    try {
      const failed = this.navigate(deps, url)
      if (failed) deps.log(`[orbit] ignored link ${url}: ${failed}`)
    } catch (err) {
      deps.log(`[orbit] could not open link ${url}: ${errorMessage(err)}`)
    }
  }

  /** Queues a desktop place. Only session URLs use the session resolver. */
  private navigate(deps: DeepLinkDeps, url: string): string | null {
    const place = orbitObjectPlace(url)
    if (place) {
      this.place(deps, place)
      return null
    }
    const link = parseOrbitUrl(url)
    if (!link) return 'not orbit://session/<provider>/<session id> or a supported Orbit object'
    const ref = deps.resolve(link)
    if (!ref) return `Orbit lists no ${link.provider} session ${link.ref}`
    this.place(deps, sessionKey(ref))
    return null
  }
}
