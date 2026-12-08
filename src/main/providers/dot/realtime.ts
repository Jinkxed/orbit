/**
 * The dot's realtime socket (`ws.chatgpt.com`, topic `calpico-chatgpt-messaging`). It only says that something changed
 * and whether the dot is typing; content is always read over REST (sync.ts). Connecting sets the account's presence to
 * `background`, as ChatGPT's apps do when not in front. The socket is pinged every 30 s, and a dropped one reconnects
 * with a capped backoff, fetching a new socket URL each time (it carries its own auth).
 */
import WebSocket from 'ws'
import { errorMessage } from '../../../shared/errors'
import { isRecord } from '../../../shared/guards'
import { type DotUpdatesClock, SYSTEM_CLOCK } from '../../clock'
import { nonEmpty } from '../../outside/sources/util'

export const DOT_TOPIC = 'calpico-chatgpt-messaging'

/** Sent once connected: presence `background`, then the messaging topic. */
export const SUBSCRIBE_FRAME = JSON.stringify([
  { id: 1, command: { type: 'connect', presence: { type: 'presence', state: 'background' } } },
  { id: 2, command: { type: 'subscribe', topic_id: DOT_TOPIC } },
])

/** What a frame tells the sync. */
export type DotSignal =
  /** The topic is subscribed: catch up now, to close any gap while it was down. */
  | { kind: 'subscribed' }
  /** Something in the room changed: catch up. */
  | { kind: 'wake' }
  /** A message changed (an edit, a task, a confirmation answered): read it again. */
  | { kind: 'message'; messageId: string }
  /** The dot started or stopped typing. */
  | { kind: 'typing'; typing: boolean }
  /** The room or the dot changed (name, avatar, left): look the dot up again. */
  | { kind: 'room' }

/**
 * The signals in one incoming frame (a JSON array of envelopes) for the room `roomId`, whose dot is the member
 * `dotMemberId`. Frames for other rooms, other topics, and anything that is not a JSON array say nothing.
 */
export function interpretFrame(frame: string, roomId: string, dotMemberId: string): DotSignal[] {
  let envelopes: unknown
  try {
    envelopes = JSON.parse(frame)
  } catch {
    return []
  }
  if (!Array.isArray(envelopes)) return []
  const signals: DotSignal[] = []
  for (const envelope of envelopes) {
    if (!isRecord(envelope)) continue
    const reply = envelope['reply']
    if (envelope['id'] === 2 && isRecord(reply) && reply['type'] === 'subscribe' && reply['topic_id'] === DOT_TOPIC) {
      signals.push({ kind: 'subscribed' })
      continue
    }
    if (envelope['type'] !== 'message' || envelope['topic_id'] !== DOT_TOPIC || !isRecord(envelope['payload'])) continue
    const kind = envelope['payload']['type']
    const payload = isRecord(envelope['payload']['payload']) ? envelope['payload']['payload'] : {}
    // A room update names its room as room.id; every other kind as room_id.
    if (kind === 'calpico-room-update') {
      if (isRecord(payload['room']) && payload['room']['id'] === roomId) signals.push({ kind: 'room' })
      continue
    }
    if (payload['room_id'] !== roomId) continue
    switch (kind) {
      case 'calpico-is-responding-heartbeat': {
        const source = isRecord(payload['source']) ? payload['source'] : {}
        if (source['account_user_id'] === dotMemberId) signals.push({ kind: 'typing', typing: payload['typing'] !== false })
        break
      }
      case 'calpico-message-add': {
        // The dot's message ends its typing.
        if (isRecord(payload['message']) && payload['message']['account_user_id'] === dotMemberId) signals.push({ kind: 'typing', typing: false })
        signals.push({ kind: 'wake' })
        break
      }
      case 'calpico-message-update':
      case 'calpico-message-task-associated': {
        const messageId = nonEmpty(payload['message_id'])
        signals.push(messageId ? { kind: 'message', messageId } : { kind: 'wake' })
        break
      }
      case 'calpico-room-metadata-update':
      case 'calpico-room-leave':
        signals.push({ kind: 'room' }, { kind: 'wake' })
        break
      // A member read the room (the owner elsewhere, or the dot): nothing in it changes.
      case 'calpico-room-read':
      case 'calpico-room-read-receipt':
        break
      default:
        signals.push({ kind: 'wake' })
    }
  }
  return signals
}

export interface DotRealtimeOptions {
  /** A fresh socket URL (DotApi.realtimeUrl), read before every connect. */
  url: () => Promise<string>
  roomId: string
  dotMemberId: string
  onSignal: (signal: DotSignal) => void
  /** The socket is subscribed (true) or down (false, with why). Said on each change, and on the first failure. */
  onLive: (live: boolean, reason?: string) => void
  userAgent?: string
  /** The only host a socket URL may name (`ws.chatgpt.com`); tests name theirs. */
  host?: string
  /** Allow `ws:` (tests); production takes `wss:` only. */
  allowPlain?: boolean
  pingMs?: number
  /** How long a ping, the handshake, or the subscription may go unanswered before the socket is dropped. */
  answerMs?: number
  /** The first reconnect's wait, doubled each failure up to maxBackoffMs, reset once subscribed. */
  backoffMs?: number
  maxBackoffMs?: number
  /** The ping, answer and backoff timers' clock, for tests. */
  clock?: DotUpdatesClock
}

/** A socket that keeps itself connected until close(). */
export class DotRealtime {
  private socket: WebSocket | null = null
  private closed = false
  private live: boolean | null = null
  private attempt = 0
  private timers = new Set<unknown>()
  private readonly clock: DotUpdatesClock

  constructor(private readonly o: DotRealtimeOptions) {
    this.clock = o.clock ?? SYSTEM_CLOCK
  }

  start(): void {
    this.connectOrRetry()
  }

  close(): void {
    this.closed = true
    for (const t of this.timers) this.clock.clearTimeout(t)
    this.timers.clear()
    this.socket?.terminate()
    this.socket = null
  }

  private setLive(live: boolean, reason?: string): void {
    if (this.live === live) return
    this.live = live
    this.o.onLive(live, reason)
  }

  private later(ms: number, fn: () => unknown): unknown {
    const t = this.clock.setTimeout(() => {
      this.timers.delete(t)
      return fn()
    }, ms)
    this.timers.add(t)
    return t
  }

  private clear(t: unknown): void {
    if (t === null) return
    this.clock.clearTimeout(t)
    this.timers.delete(t)
  }

  /** Waits out the backoff after a failure, then connects again. */
  private retry(reason: string): void {
    this.socket = null
    if (this.closed) return
    this.setLive(false, reason)
    const base = this.o.backoffMs ?? 1000
    const wait = Math.min(base * 2 ** this.attempt, this.o.maxBackoffMs ?? 60_000)
    this.attempt++
    this.later(wait, () => this.connectOrRetry())
  }

  /** Connects; a connect that fails (the URL, the address, the socket) is retried after the backoff, never unheard. */
  private connectOrRetry(): void {
    this.connect().catch((err: unknown) => this.retry(`realtime: ${errorMessage(err)}`))
  }

  private checkUrl(raw: string): string {
    const url = new URL(raw)
    const schemeOk = url.protocol === 'wss:' || (this.o.allowPlain === true && url.protocol === 'ws:')
    if (!schemeOk || url.hostname !== (this.o.host ?? 'ws.chatgpt.com')) throw new Error(`unexpected socket address ${url.protocol}//${url.hostname}`)
    return url.href
  }

  private async connect(): Promise<void> {
    if (this.closed) return
    const url = this.checkUrl(await this.o.url())
    if (this.closed) return
    const answerMs = this.o.answerMs ?? 15_000
    // An address the library will not open (a fragment, say) throws here, and is retried like any other failed connect.
    const socket = new WebSocket(url, { handshakeTimeout: answerMs, headers: this.o.userAgent ? { 'User-Agent': this.o.userAgent } : {} })
    this.socket = socket
    let ping: unknown = null
    let unanswered: unknown = null
    let ended = false
    const end = (reason: string) => {
      if (ended) return
      ended = true
      this.clear(ping)
      this.clear(unanswered)
      socket.removeAllListeners()
      socket.on('error', () => {})
      socket.terminate()
      if (this.socket === socket) this.retry(`realtime: ${reason}`)
    }
    // Waits for an answer (the subscription's, or a ping's pong), dropping the socket without one.
    const expect = (what: string) => {
      this.clear(unanswered)
      unanswered = this.later(answerMs, () => end(`${what} went unanswered`))
    }
    // One ping chain per socket: a second subscription reply, or a pong, replaces the ping waiting.
    const schedulePing = () => {
      this.clear(ping)
      ping = this.later(this.o.pingMs ?? 30_000, () => {
        socket.ping()
        expect('a ping')
      })
    }
    socket.on('open', () => {
      socket.send(SUBSCRIBE_FRAME)
      expect('the subscription')
    })
    socket.on('pong', () => {
      this.clear(unanswered)
      unanswered = null
      schedulePing()
    })
    socket.on('message', (data, isBinary) => {
      if (isBinary) return
      for (const signal of interpretFrame(data.toString(), this.o.roomId, this.o.dotMemberId)) {
        if (signal.kind === 'subscribed') {
          this.clear(unanswered)
          unanswered = null
          this.attempt = 0
          this.setLive(true)
          schedulePing()
        }
        this.o.onSignal(signal)
      }
    })
    socket.on('error', (err) => end(err.message))
    socket.on('close', (code) => end(`the socket closed (${code})`))
  }
}
