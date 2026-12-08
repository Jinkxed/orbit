import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import type { ChangeEvent, Provider, RenameReach } from '../../shared/types'
import type { ForwardedRequest } from '../approvals/protocol'
import { inboxLine, inboxRefusal, postToInbox } from '../outside/deliver'
import type { ClaudeLiveness, SessionHolder } from '../outside/liveness'
import type { CodexAdapter } from '../providers/codex/adapter'
import { stmt } from '../store/db'
import { RENAME_TOOL, renameRequestText } from './request'

export { RENAME_TOOL }
import { markPushed, queued, setSync, tellTitleChanges, titleOf, type SyncState } from '../store/sessionTitles'

/** How long a rename posted into a Claude session has to show in Claude desktop, and its approval to arrive. */
export const RENAME_CONFIRM_MS = 120_000
/** How many times a queued rename tries a just-started session's inbox before it fails. */
export const INBOX_TRIES = 5
/** The default wait between those tries. */
const INBOX_RETRY_MS = 1_000
/** A post that never reached the inbox (nothing listening on its socket yet), so trying again cannot send it twice. */
const NOT_LISTENING = /ECONNREFUSED|ENOENT/

/** Why a Claude rename failed when Claude desktop never showed the new name in time. */
export const NOT_CONFIRMED = 'Claude did not confirm the rename'


export interface RenamePushDeps {
  db: DatabaseSync
  codex: Pick<CodexAdapter, 'setThreadName'>
  liveness: Pick<ClaudeLiveness, 'refresh'>
  /** Tells the renderer what changed (a session's sync line). */
  broadcast: (event: ChangeEvent) => void
  /**
   * Records a message as Orbit's own post before it is sent, so the session's transcript verifies it as Orbit's (the
   * thread view then hides the rename turn). Absent, nothing is recorded.
   */
  remember?: (text: string) => void
  /** Writes one line to a Claude session's inbox; postToInbox by default. */
  post?: (socketPath: string, line: string) => Promise<void>
  confirmMs?: number
  /** How long a queued rename waits between tries while a just-started session's inbox is not listening yet. */
  retryMs?: number
  now?: () => number
  log?: (message: string) => void
}

/** A rename posted into a Claude session that Orbit lets through unseen, once, until it expires. */
interface Expected {
  title: string
  desktopId: string
  expires: number
  /** The push that posted it. */
  push: number
}

/** One push of a session's name: the name it sends, and whether it is still the session's newest push. */
interface Push {
  provider: Provider
  ref: string
  title: string
  n: number
}

/**
 * Sends a session's Orbit name on to its provider app, keeping session_titles.sync honest about it. Codex: one
 * thread/name/set on Orbit's own app-server. Claude: the session's live process is asked, through its inbox, to call
 * the desktop app's own rename tool, and the approval that call raises is allowed unseen when it is exactly that rename
 * (autoAllow); Claude desktop showing the name (the watcher's 'landed') confirms it. A Claude session no process holds
 * is queued and sent when one starts holding it (drain). Writes go only through the app-server call and the inbox.
 */
export class RenamePush {
  /** Each session's newest push, by `provider:ref`: an older push still in flight records nothing. */
  private readonly latest = new Map<string, number>()
  private pushes = 0
  /** The rename each Claude session was asked for, by its CLI session id (the native ref). */
  private readonly expected = new Map<string, Expected>()
  /** Queued renames being sent, by native ref: one at a time per session. */
  private readonly draining = new Map<string, Promise<void>>()
  /** Each Claude session's confirmation timer, by native ref: one per session, for its newest push. */
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly now: () => number

  constructor(private readonly deps: RenamePushDeps) {
    this.now = deps.now ?? Date.now
  }

  /**
   * Pushes the session's current Orbit name to its app; resolves once it is sent, queued, or failed (recorded in its
   * sync, never thrown). `orbitOnly`, with why, when the app takes no renames from Orbit (PROVIDER_TRAITS: Gemini, the
   * dot) or has no copy to rename (a Claude session with no desktop id, or a Cowork one).
   */
  async push(provider: Provider, ref: string): Promise<RenameReach> {
    const why = PROVIDER_TRAITS[provider].renameStaysInOrbit
    if (why) return { orbitOnly: true, why }
    if (provider === 'codex') {
      await this.pushCodex(ref)
      return { orbitOnly: false }
    }
    const desktopId = desktopIdOf(this.deps.db, ref)
    if (desktopId === COWORK) return { orbitOnly: true, why: 'Cowork takes no renames from Orbit' }
    if (desktopId === null) return { orbitOnly: true, why: 'this session is not in Claude desktop' }
    await this.pushClaude(ref, desktopId)
    return { orbitOnly: false }
  }

  /**
   * Sends the queued Claude renames of `started` (the holders of sessions a live process now holds, as the liveness
   * read that found them reports them), one at a time per session, to those holders. The liveness's first read reports
   * every session held at Orbit's start as started, so renames queued before a restart go out then.
   */
  async drain(started: readonly SessionHolder[]): Promise<void> {
    const held = new Map(started.map((h) => [h.sessionId, h]))
    const due = queued(this.deps.db, 'claude').flatMap((t) => {
      const holder = held.get(t.nativeRef)
      return holder ? [{ ref: t.nativeRef, holder }] : []
    })
    await Promise.all(due.map(({ ref, holder }) => this.drainOne(ref, holder)))
  }

  /**
   * The app now shows the session's pushed name (the watcher's 'landed'): its confirmation timer stops and its
   * approval is no longer expected.
   */
  landed(provider: Provider, ref: string): void {
    if (provider !== 'claude') return
    this.stopTimer(ref)
    this.expected.delete(ref)
  }

  /**
   * The approval server's autoAllow: true only for the exact rename Orbit posted, once. The request must be Claude's,
   * for RENAME_TOOL, from a session Orbit asked within RENAME_CONFIRM_MS, with input of exactly `title` (the name
   * asked for) and `session_id` ("self", the CLI session id or its desktop id), while that name is still the one Orbit
   * is sending. A match is used up; anything else is left to the box.
   */
  autoAllow(request: ForwardedRequest): boolean {
    if (request.provider !== 'claude' || request.tool !== RENAME_TOOL) return false
    const e = this.expected.get(request.sessionId)
    if (!e) return false
    if (this.now() >= e.expires) {
      this.expected.delete(request.sessionId)
      return false
    }
    const { input } = request
    const target = input['session_id']
    if (Object.keys(input).length !== 2 || input['title'] !== e.title) return false
    if (target !== 'self' && target !== request.sessionId && target !== e.desktopId) return false
    const row = titleOf(this.deps.db, 'claude', request.sessionId)
    if (row?.title !== e.title || row.sync?.state !== 'sending') return false
    this.expected.delete(request.sessionId)
    return true
  }

  /** Stops the confirmation timers (Orbit is quitting). */
  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
  }

  private drainOne(ref: string, holder: SessionHolder): Promise<void> {
    const running = this.draining.get(ref)
    if (running) return running
    const run = (async () => {
      // Sent, renamed again or overtaken by the app since it was listed: nothing queued is left to send.
      if (titleOf(this.deps.db, 'claude', ref)?.sync?.state !== 'queued') return
      const desktopId = desktopIdOf(this.deps.db, ref)
      if (desktopId === null || desktopId === COWORK) {
        const p = this.begin('claude', ref)
        if (p) this.record(p, 'failed', 'the session is no longer in Claude desktop')
        return
      }
      await this.pushClaude(ref, desktopId, holder)
    })()
      .catch((err: unknown) => this.log(`[orbit] could not send the queued rename of ${ref}: ${errorMessage(err)}`))
      .finally(() => this.draining.delete(ref))
    this.draining.set(ref, run)
    return run
  }

  private async pushCodex(ref: string): Promise<void> {
    const p = this.begin('codex', ref)
    if (!p) return
    this.record(p, 'sending')
    try {
      await this.deps.codex.setThreadName(ref, p.title)
    } catch (err) {
      this.record(p, 'failed', errorMessage(err))
      return
    }
    // The app holds the name now: it is the app's title too, and nothing is pending.
    if (this.current(p) && markPushed(this.deps.db, 'codex', ref, p.title)) this.tell(p)
  }

  /**
   * Asks the session's live process to rename it: `held`, the holder a liveness read just found, else the one a fresh
   * read finds (none running: queued).
   */
  private async pushClaude(ref: string, desktopId: string, held?: SessionHolder): Promise<void> {
    const p = this.begin('claude', ref)
    if (!p) return
    try {
      let holder = held
      if (!holder) {
        const snap = await this.deps.liveness.refresh([desktopId])
        if (!snap) return this.record(p, 'failed', 'the running Claude sessions could not be read')
        if (!snap.isRunning(ref, desktopId)) return this.record(p, 'queued')
        holder = snap.holders.get(ref)
        // Running but found only by ps (a CLI too old to register): it has no inbox to post to.
        if (!holder) return this.record(p, 'failed', 'its process has no inbox')
      }
      const refusal = inboxRefusal(holder)
      if (refusal !== null) return this.record(p, 'failed', refusal)
      if (!this.current(p)) return
      // Expected before the post, so the approval the call raises can never arrive first.
      this.expected.set(ref, { title: p.title, desktopId, expires: this.now() + this.confirmMs(), push: p.n })
      this.record(p, 'sending')
      // inboxRefusal passed: the holder has an inbox. A session a liveness read just found starting (`held`, a queued
      // rename) may register before its inbox listens, so that post tries again while nothing is listening.
      const text = renameRequestText(p.title)
      this.deps.remember?.(text)
      await this.post(holder.socketPath!, inboxLine(holder.sessionId, text), held ? INBOX_TRIES : 1)
      this.awaitLanding(p)
    } catch (err) {
      this.forget(p)
      this.record(p, 'failed', errorMessage(err))
    }
  }

  /** Posts the line, trying up to `tries` times while the inbox is not listening yet; any other failure throws at once. */
  private async post(socketPath: string, line: string, tries: number): Promise<void> {
    const post = this.deps.post ?? postToInbox
    for (let attempt = 1; ; attempt++) {
      try {
        return await post(socketPath, line)
      } catch (err) {
        if (attempt >= tries || !NOT_LISTENING.test(errorMessage(err))) throw err
        await new Promise((resolve) => setTimeout(resolve, this.deps.retryMs ?? INBOX_RETRY_MS))
      }
    }
  }

  /**
   * No landing within the confirmation window: the rename failed, and its approval is no longer expected. Nothing to
   * wait for when the name already landed (or a newer rename took over) while the post was going out.
   */
  private awaitLanding(p: Push): void {
    this.stopTimer(p.ref)
    if (titleOf(this.deps.db, p.provider, p.ref)?.sync?.state !== 'sending') return
    const timer = setTimeout(() => {
      this.timers.delete(p.ref)
      this.forget(p)
      if (titleOf(this.deps.db, p.provider, p.ref)?.sync?.state === 'sending') this.record(p, 'failed', NOT_CONFIRMED)
    }, this.confirmMs())
    timer.unref?.()
    this.timers.set(p.ref, timer)
  }

  private stopTimer(ref: string): void {
    const timer = this.timers.get(ref)
    if (timer === undefined) return
    clearTimeout(timer)
    this.timers.delete(ref)
  }

  private confirmMs(): number {
    return this.deps.confirmMs ?? RENAME_CONFIRM_MS
  }

  /** Starts a push of the session's current name, replacing any earlier push's confirmation timer; null when it has none. */
  private begin(provider: Provider, ref: string): Push | null {
    const row = titleOf(this.deps.db, provider, ref)
    if (!row) return null
    if (provider === 'claude') this.stopTimer(ref)
    const n = ++this.pushes
    this.latest.set(`${provider}:${ref}`, n)
    return { provider, ref, title: row.title, n }
  }

  /** Whether the push is still the session's newest and its name still the session's (no rename since, either side). */
  private current(p: Push): boolean {
    return this.latest.get(`${p.provider}:${p.ref}`) === p.n && titleOf(this.deps.db, p.provider, p.ref)?.title === p.title
  }

  /** Records where the push stands, unless a newer push or rename took over the session. */
  private record(p: Push, sync: SyncState, error?: string): void {
    if (!this.current(p)) return
    setSync(this.deps.db, p.provider, p.ref, sync, error)
    this.tell(p)
  }

  /** Drops the push's expected approval, unless a newer push replaced it. */
  private forget(p: Push): void {
    if (this.expected.get(p.ref)?.push === p.n) this.expected.delete(p.ref)
  }

  private tell(p: Push): void {
    tellTitleChanges(this.deps.db, [{ provider: p.provider, nativeRef: p.ref }], this.deps.broadcast)
  }

  private log(message: string): void {
    ;(this.deps.log ?? console.warn)(message)
  }
}

/** What desktopIdOf gives a Cowork session: the Claude app's id it has is Cowork's, which has no inbox Orbit can post to. */
const COWORK = Symbol('cowork')

/**
 * Claude desktop's own id (local_…) for a Claude session; null when the session is not in Claude desktop, COWORK when it
 * is a Cowork session (it runs in Cowork's VM, and Cowork takes no renames from Orbit).
 */
function desktopIdOf(db: DatabaseSync, ref: string): string | typeof COWORK | null {
  const row = stmt(db, "SELECT desktop_session_id, started_in FROM external_sessions WHERE provider = 'claude' AND native_ref = ?").get(ref) as
    | { desktop_session_id: string | null; started_in: string | null }
    | undefined
  if (row?.started_in === 'cowork') return COWORK
  return row?.desktop_session_id ?? null
}
