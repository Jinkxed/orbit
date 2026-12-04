import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../shared/errors'
import { NAVIGATE_CHANNEL } from '../shared/navigate'
import { type SessionRef, sessionKey } from '../shared/thread'
import { isProvider, type Provider } from '../shared/types'
import { SESSION_ID } from './approvals/protocol'
import { stmt } from './store/db'

/** The scheme Orbit registers: `orbit://session/<claude|codex|gemini>/<nativeRef>` opens that session's thread. */
export const ORBIT_SCHEME = 'orbit'

/**
 * The orbit:// link on a second launch's command line, or null. macOS hands a link to the running app as open-url; a
 * second launch's arguments carry one only when it was started with the link (`open -n`, a script).
 */
export const linkInArgv = (argv: readonly string[]): string | null => argv.find((arg) => arg.startsWith(`${ORBIT_SCHEME}://`)) ?? null

/** The orbit:// link that opens a provider session in Orbit (parseOrbitUrl reads it back). */
export const sessionLink = (provider: Provider, nativeRef: string): string => `${ORBIT_SCHEME}://session/${provider}/${nativeRef}`

/** What an orbit:// link names: a provider session by its native ref. */
export interface OrbitLink {
  provider: Provider
  ref: string
}

/**
 * The session an `orbit://session/<claude|codex|gemini>/<nativeRef>` URL names; null for anything else (another scheme or
 * host, an unknown provider, a ref that is not a plain session id, a missing or extra path segment, a query or hash).
 */
export function parseOrbitUrl(url: string): OrbitLink | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== `${ORBIT_SCHEME}:` || u.host !== 'session' || u.username || u.password || u.search || u.hash) return null
  const parts = u.pathname.split('/')
  if (parts.length !== 3) return null
  const [, provider, ref] = parts
  if (!isProvider(provider) || !ref || !SESSION_ID.test(ref)) return null
  return { provider, ref }
}

/** The board session a link names: its outside row when Orbit lists one, else the newest run on that ref; null when neither. */
export function resolveLink(db: DatabaseSync, link: OrbitLink): SessionRef | null {
  const outside = stmt(db, 'SELECT id FROM external_sessions WHERE provider = ? AND native_ref = ?').get(link.provider, link.ref) as
    | { id: string }
    | undefined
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
 * Opens the sessions orbit:// links name. The newest link's session key waits here until the page takes it: the page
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

  /** The session key of the link waiting to be shown, cleared as it is taken; null when none waits. */
  take(): string | null {
    const key = this.pending
    this.pending = null
    return key
  }

  /** Brings Orbit's window forward (restored, focused), opening one when none is; nothing before the app is ready. */
  show(): LinkWindow | null {
    return this.deps ? this.bringForward(this.deps) : null
  }

  private bringForward(deps: DeepLinkDeps): LinkWindow {
    const win = deps.window() ?? deps.createWindow()
    if (win.isMinimized()) win.restore()
    win.focus()
    return win
  }

  private handle(deps: DeepLinkDeps, url: string): void {
    try {
      const link = parseOrbitUrl(url)
      if (!link) return deps.log(`[orbit] ignored link ${url}: not orbit://session/<claude|codex|gemini>/<session id>`)
      const ref = deps.resolve(link)
      if (!ref) return deps.log(`[orbit] ignored link ${url}: Orbit lists no ${link.provider} session ${link.ref}`)
      this.pending = sessionKey(ref)
      // A page still loading has no listener yet; it takes the link once its first load is in.
      this.bringForward(deps).webContents.send(NAVIGATE_CHANNEL)
    } catch (err) {
      deps.log(`[orbit] could not open link ${url}: ${errorMessage(err)}`)
    }
  }
}
