import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'
import { errorMessage } from '../../shared/errors'
import { allowShown, type OutsideApproval, type OutsideApprovalAnswer, type OutsideApprovalResult } from '../../shared/outsideApproval'
import type { Provider } from '../../shared/types'
import { isMissing } from '../fsErrors'
import { decisionOutput, describeRequest, type ForwardedNotify, type ForwardedRequest, MAX_REQUEST_BYTES, parseForwarded, parseNotify, passesThrough } from './protocol'

/** macOS caps a Unix socket path at 104 bytes, the terminating NUL included. */
const MAX_SOCKET_PATH = 103
/** How often an open Claude request is checked against its session's record while any is open. */
const CHECK_EVERY_MS = 2000
/** A connection that has not sent its one request line within this long is closed. */
const REQUEST_LINE_MS = 10_000

/** A check of whether a Claude session moved past one request in its own app; each call reads only what is new. */
export type MovedOnCheck = () => Promise<boolean>

export interface ApprovalServerDeps {
  /** The home folder, for folders shown from ~. */
  home: string
  now?: () => number
  /**
   * Whether Orbit itself drives this session right now: its request is left to Orbit's own approval flow (the run's
   * Needs you card) at once, so it never shows twice or holds a Codex run Orbit is driving.
   */
  drivenByOrbit(provider: Provider, sessionId: string): boolean
  /**
   * Whether Orbit may hold this Codex thread's request: Codex shows its own prompt only after the hook gives up, so
   * a request is held only while Chad can see it in Orbit (its window focused, or that thread open in the thread
   * view). Otherwise it is let go at once, and holds already open are checked again on recheckHolds. Absent, held.
   */
  holdsCodex?(sessionId: string): boolean
  /**
   * Starts watching whether a Claude session moved past this request in its own app (its record shows the call ran
   * or was refused). The check runs every few seconds while the request is open; Codex requests need none.
   */
  movedOn?(request: ForwardedRequest): MovedOnCheck
  /**
   * A Claude session is waiting on Chad (its Notification hook): Orbit records the wait at once, as the marker the
   * forwarder would have left had Orbit not answered. Absent, notifications are dropped.
   */
  onNotify?(notify: ForwardedNotify): void
  /**
   * Whether Orbit itself asked for exactly this call and allows it unseen (the one rename Orbit posted into a Claude
   * session, once). True answers allow at once: no box, no onChange. Absent, every request is shown.
   */
  autoAllow?(request: ForwardedRequest): boolean
  /** One session's open requests changed (one arrived, was answered, or went). */
  onChange(provider: Provider, sessionId: string): void
  checkEveryMs?: number
  /** How long a connection may take to send its request line; REQUEST_LINE_MS by default. */
  requestLineMs?: number
  log?(message: string): void
}

interface Open {
  view: OutsideApproval
  request: ForwardedRequest
  /** The whole input, for Show full input; null when nothing is cut or it is too long to show. */
  full: string | null
  socket: Socket
  timer: NodeJS.Timeout
  check: MovedOnCheck | null
  /** A movedOn check is in flight. */
  checking: boolean
}

const keyOf = (provider: Provider, sessionId: string): string => `${provider}:${sessionId}`

/**
 * Orbit's end of the approval forwarder: a Unix socket in Orbit's data folder that the provider's PermissionRequest
 * hook connects to with one request line. Orbit holds the connection open while the request waits; an answer is
 * written back as the hook's exact output and the connection closed. A request Orbit does not show (not Orbit's
 * shape, a question, a session Orbit drives, a Codex thread Chad cannot see in Orbit now) is closed at once with
 * nothing written, and so is one that times out or that its app answered first, so the app's own prompt decides.
 *
 * Who may connect: the socket's folder is 0700 and the socket 0600, so only Chad's own user reaches it. A per-install
 * secret in the hook command would add nothing, since it would sit in settings files the same user can read, and a
 * forged request could only open a box whose answer goes back to the forger, never to a real session.
 */
export class ApprovalServer {
  /** Open requests by id, and their ids by provider session. */
  private readonly open = new Map<string, Open>()
  private readonly bySession = new Map<string, Set<string>>()
  private server: Server | null = null
  private check: NodeJS.Timeout | null = null
  private readonly now: () => number

  constructor(private readonly deps: ApprovalServerDeps) {
    this.now = deps.now ?? Date.now
  }

  /**
   * Listens at `socketPath` (its folder made 0700). Resolves false, listening nowhere, when the path is too long for a
   * Unix socket or another Orbit already answers there; a stale socket file left by a crash is replaced.
   */
  async listen(socketPath: string): Promise<boolean> {
    if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) {
      this.log(`[orbit] approval socket path is too long for a Unix socket, approvals stay in their apps: ${socketPath}`)
      return false
    }
    await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 })
    await chmod(dirname(socketPath), 0o700)
    if (await answering(socketPath)) {
      this.log(`[orbit] another Orbit answers approvals at ${socketPath}; this one does not`)
      return false
    }
    try {
      if ((await lstat(socketPath)).isSocket()) await unlink(socketPath)
    } catch (err) {
      if (!isMissing(err)) throw err
    }
    const server = createServer((socket) => this.accept(socket))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, () => {
        server.off('error', reject)
        resolve()
      })
    })
    server.on('error', (err) => this.log(`[orbit] approval socket: ${errorMessage(err)}`))
    await chmod(socketPath, 0o600)
    this.server = server
    return true
  }

  /** The open requests of one provider session, oldest first. */
  forSession(provider: Provider, sessionId: string): OutsideApproval[] {
    return [...(this.bySession.get(keyOf(provider, sessionId)) ?? [])].map((id) => this.open.get(id)!.view)
  }

  /** Whether any request of this provider session is open (its board card shows Needs you). */
  waiting(provider: Provider, sessionId: string): boolean {
    return this.forSession(provider, sessionId).length > 0
  }

  /** The provider sessions with an open request. */
  sessions(): { provider: Provider; sessionId: string }[] {
    return [...this.bySession.keys()].map((k) => {
      const i = k.indexOf(':')
      return { provider: k.slice(0, i) as Provider, sessionId: k.slice(i + 1) }
    })
  }

  /** Every open request, oldest first. */
  list(): OutsideApproval[] {
    return [...this.open.values()].map((o) => o.view)
  }

  /** The whole input of an open request whose preview is cut, for Show full input; null when there is none to show. */
  full(id: string): string | null {
    return this.open.get(id)?.full ?? null
  }

  /**
   * Answers an open request: written back to its hook, which prints it. 'gone' when it no longer waits. An allow is
   * refused ('not_shown') unless the whole input was on screen: nothing cut, or `sawFull` (Chad opened the full
   * input). Deny is always taken.
   */
  answer(id: string, answer: OutsideApprovalAnswer, sawFull = false): OutsideApprovalResult {
    const o = this.open.get(id)
    if (!o || o.socket.destroyed || !o.socket.writable) return { ok: false, reason: 'gone' }
    if (answer !== 'deny' && !allowShown(o.view, sawFull)) return { ok: false, reason: 'not_shown' }
    o.socket.end(`${decisionOutput(o.request, answer)}\n`)
    this.drop(id)
    return { ok: true }
  }

  /** Lets go of every open Codex request Chad can no longer see in Orbit (the window lost focus, a thread closed). */
  recheckHolds(): void {
    const holds = this.deps.holdsCodex
    if (!holds) return
    for (const [id, o] of this.open) if (o.request.provider === 'codex' && !holds(o.request.sessionId)) this.release(id)
  }

  /** Stops listening and lets every open request go to its app's own prompt. */
  async close(): Promise<void> {
    for (const [id, o] of this.open) {
      o.socket.destroy()
      this.drop(id, false)
    }
    if (this.check) clearInterval(this.check)
    this.check = null
    const server = this.server
    this.server = null
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  private accept(socket: Socket): void {
    let buf = ''
    let size = 0
    socket.setEncoding('utf8')
    socket.on('error', () => socket.destroy())
    // A connection that never finishes its request line is not kept open.
    socket.setTimeout(this.deps.requestLineMs ?? REQUEST_LINE_MS, () => socket.destroy())
    const onData = (chunk: string) => {
      size += Buffer.byteLength(chunk)
      if (size > MAX_REQUEST_BYTES) return socket.destroy()
      buf += chunk
      const end = buf.indexOf('\n')
      if (end === -1) return
      socket.off('data', onData)
      socket.setTimeout(0)
      this.received(socket, buf.slice(0, end))
    }
    socket.on('data', onData)
  }

  private received(socket: Socket, line: string): void {
    // A notification needs no reply: recorded, and the connection closed.
    const notify = parseNotify(line)
    if (notify) {
      socket.end()
      this.deps.onNotify?.(notify)
      return
    }
    const request = parseForwarded(line, this.deps.home)
    // A hook already gone (killed between its write and this read) has nothing to wait on.
    if (socket.destroyed) return
    if (
      !request ||
      passesThrough(request) ||
      this.deps.drivenByOrbit(request.provider, request.sessionId) ||
      (request.provider === 'codex' && this.deps.holdsCodex && !this.deps.holdsCodex(request.sessionId))
    ) {
      socket.end()
      return
    }
    if (this.deps.autoAllow?.(request)) {
      socket.end(`${decisionOutput(request, 'allow')}\n`)
      return
    }
    const id = randomUUID()
    const at = this.now()
    const { view, full } = describeRequest(request, this.deps.home)
    // Orbit lets go a moment before the forwarder would, so the box never outlives the wait.
    const timer = setTimeout(() => this.release(id), Math.max(0, request.wait * 1000 - 500))
    const check = request.provider === 'claude' && this.deps.movedOn ? this.deps.movedOn(request) : null
    this.open.set(id, {
      view: { ...view, id, at: new Date(at).toISOString(), expiresAt: new Date(at + request.wait * 1000).toISOString() },
      request,
      full,
      socket,
      timer,
      check,
      checking: false,
    })
    const key = keyOf(request.provider, request.sessionId)
    this.bySession.set(key, (this.bySession.get(key) ?? new Set()).add(id))
    // The hook gone (answered in the app, timed out, its session ended) takes the box with it.
    socket.on('close', () => this.drop(id))
    this.watch()
    this.deps.onChange(request.provider, request.sessionId)
  }

  /** Closes a request's connection with nothing written, so its app's own prompt decides. */
  private release(id: string): void {
    this.open.get(id)?.socket.destroy()
    this.drop(id)
  }

  private drop(id: string, notify = true): void {
    const o = this.open.get(id)
    if (!o) return
    clearTimeout(o.timer)
    this.open.delete(id)
    const { provider, sessionId } = o.request
    const ids = this.bySession.get(keyOf(provider, sessionId))
    ids?.delete(id)
    if (ids?.size === 0) this.bySession.delete(keyOf(provider, sessionId))
    if (this.check && !this.checking()) {
      clearInterval(this.check)
      this.check = null
    }
    if (notify) this.deps.onChange(provider, sessionId)
  }

  /** Whether any open request has a moved-on check. */
  private checking(): boolean {
    return [...this.open.values()].some((o) => o.check !== null)
  }

  /** While a Claude request is open, checks every few seconds whether its session moved on in its own app. */
  private watch(): void {
    if (this.check || !this.checking()) return
    this.check = setInterval(() => {
      for (const [id, o] of this.open) {
        if (!o.check || o.checking) continue
        o.checking = true
        o.check().then(
          (moved) => {
            o.checking = false
            if (moved) this.release(id)
          },
          (err: unknown) => {
            o.checking = false
            this.log(`[orbit] could not check approval ${id} against its record: ${errorMessage(err)}`)
          },
        )
      }
    }, this.deps.checkEveryMs ?? CHECK_EVERY_MS)
    this.check.unref()
  }

  private log(message: string): void {
    ;(this.deps.log ?? console.warn)(message)
  }
}

/** Whether something answers at `path` now (another Orbit's approval socket). */
function answering(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(path)
    s.once('connect', () => {
      s.destroy()
      resolve(true)
    })
    s.once('error', () => resolve(false))
  })
}
