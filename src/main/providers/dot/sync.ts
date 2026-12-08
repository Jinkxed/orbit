/**
 * Keeps the dot's room mirrored (mirror.ts) and says what changed. start() reads the newest page, then backfills older
 * pages (`before`) one at a time, paced, until an empty page: the room's start, recorded so a later start stops as soon
 * as it meets messages it already has. The realtime socket (realtime.ts) wakes a catch-up (`after` the newest message
 * read from ChatGPT's pages, never one only mirrored: a message Orbit sent is mirrored before a catch-up sees what came
 * before it), re-reads a message that changed, and says when the dot types. While the socket is down, the sync polls
 * every 60 s instead. Every failure is emitted as `error`, and `recovered` once each read that failed has worked since
 * (the same read again, or one that covers it: a newest page holding the catch-up's cursor, a page holding a message
 * whose re-read failed; a re-read that may pass, and a failed newest-page read once the socket is back, are tried again
 * after each catch-up); none is swallowed, and none stops the sync. A backfill stopped for paging back to the same page
 * is said as 'older-stopped' (not tried again this launch), and a re-read ChatGPT refused (a 4xx) is not tried again:
 * neither holds back recovery of the other reads.
 */
import { errorMessage } from '../../../shared/errors'
import { type DotUpdatesClock, SYSTEM_CLOCK } from '../../clock'
import { coalesced } from '../../serial'
import { byRoomOrder, type DotMirror } from './mirror'
import { DotRealtime, type DotSignal } from './realtime'
import { type DotApi, DotError, type DotMessage, type DotRoom, isTransientDotError } from './types'

/**
 * What a failed read holds back: 'new' the room kept current (new messages, changes), 'older' the backfill of older
 * messages (new ones still sync), 'older-stopped' the backfill stopped for this launch, which no later `recovered` covers.
 */
export type DotSyncErrorKind = 'new' | 'older' | 'older-stopped'

export interface DotSyncEvents {
  /** The mirror has new or changed messages. */
  changed: () => void
  typing: (typing: boolean) => void
  /** The socket is up (true) or the sync is polling instead (false). */
  live: (live: boolean) => void
  /** A read failed: which reads it holds back (DotSyncErrorKind). */
  error: (err: DotError, kind: DotSyncErrorKind) => void
  /** Every read that failed and may still work has worked since: the room is kept current again. */
  recovered: () => void
  /** The room or the dot changed (its name, its avatar, the dot left): the dot is looked up again. */
  room: () => void
}

/** Starts the realtime socket for a room; answers its close. Tests pass their own. */
export type DotConnect = (o: {
  roomId: string
  dotMemberId: string
  onSignal: (signal: DotSignal) => void
  onLive: (live: boolean, reason?: string) => void
}) => { close(): void }

export interface DotSyncOptions {
  api: DotApi
  mirror: DotMirror
  /** The socket; the default connects to ChatGPT's (DotRealtime over api.realtimeUrl). */
  connect?: DotConnect
  /** Orbit's version, for the socket's user agent. */
  version?: string
  /** How often to poll while the socket is down. */
  pollMs?: number
  /** The pause between two backfill pages; none at 0. */
  backfillPauseMs?: number
  /** How long typing lasts without another heartbeat from the dot. */
  typingMs?: number
  pageSize?: number
  /** The polling, backfill and typing timers' clock, for tests. */
  clock?: DotUpdatesClock
}

export const DOT_POLL_MS = 60_000
const BACKFILL_PAUSE_MS = 500
const TYPING_MS = 30_000
const PAGE = 32
const MESSAGES = 'GET messaging/rooms/{room}/messages'
/** A failed re-read's key in DotSync.failed, before the message id. */
const AROUND = 'around:'
/** A failed backfill's key in DotSync.failed. */
const BACKFILL = 'backfill'

/** The oldest of `messages` in room order. */
const oldest = (messages: DotMessage[]): DotMessage | undefined => messages.reduce<DotMessage | undefined>((a, m) => (!a || byRoomOrder(m, a) < 0 ? m : a), undefined)

/** The newest of `messages` in room order. */
const newest = (messages: DotMessage[]): DotMessage | undefined => messages.reduce<DotMessage | undefined>((a, m) => (!a || byRoomOrder(m, a) > 0 ? m : a), undefined)

export class DotSync {
  private listeners: { [K in keyof DotSyncEvents]: Set<DotSyncEvents[K]> } = {
    changed: new Set(),
    typing: new Set(),
    live: new Set(),
    error: new Set(),
    recovered: new Set(),
    room: new Set(),
  }
  private room: DotRoom | null = null
  private stopped = false
  private socket: { close(): void } | null = null
  private poller: unknown = null
  private typingTimer: unknown = null
  private pause: { timer: unknown; resolve: () => void } | null = null
  private backfilling: Promise<void> | null = null
  private backfilled = false
  /** Where the backfill reads next: before this message id. */
  private cursor: string | undefined
  /**
   * Where a catch-up reads next: after the newest message a page from ChatGPT carried (deleted ones too), moved only by
   * pages read on from it. Undefined while the room has none.
   */
  private forward: string | undefined
  /**
   * The reads that failed and have not worked since, by what they read: 'forward' (the catch-up from the forward
   * cursor), 'backfill', 'newest' (the newest page, polled) and `around:<id>` (a changed message read again).
   */
  private readonly failed = new Set<string>()
  private readonly clock: DotUpdatesClock
  /** Whether the socket is up; null until it first says. */
  isLive: boolean | null = null
  isTyping = false

  constructor(private readonly o: DotSyncOptions) {
    this.clock = o.clock ?? SYSTEM_CLOCK
  }

  on<K extends keyof DotSyncEvents>(event: K, cb: DotSyncEvents[K]): () => void {
    const set = this.listeners[event] as Set<DotSyncEvents[K]>
    set.add(cb)
    return () => set.delete(cb)
  }

  private emit<K extends keyof DotSyncEvents>(event: K, ...args: Parameters<DotSyncEvents[K]>): void {
    for (const cb of [...this.listeners[event]]) (cb as (...a: Parameters<DotSyncEvents[K]>) => void)(...args)
  }

  /**
   * The read `work` (a key of `failed`) failed: said, and, when it is tried again (`retried`), remembered until that read
   * works. One that is not (the backfill stopped for this launch, a re-read ChatGPT refused) is never remembered: it
   * holds back no recovery of the others, which may then be due. A dropped re-read leaves the room as current as it can
   * be, so it recovers too once nothing else fails; the stopped backfill is said as its own kind, which nothing covers.
   */
  private fail(err: unknown, work: string, retried = true): void {
    if (this.stopped) return
    const was = this.failed.size
    if (retried) this.failed.add(work)
    else this.failed.delete(work)
    const kind: DotSyncErrorKind = work !== BACKFILL ? 'new' : retried ? 'older' : 'older-stopped'
    this.emit('error', err instanceof DotError ? err : new DotError('dot sync', errorMessage(err)), kind)
    if (!this.failed.size && (was > 0 || kind === 'new')) this.emit('recovered')
  }

  /**
   * The reads `works` worked, with `page` mirrored: each failed one recovers, as does a failed re-read of any message
   * the page holds. Once none is failing, says the room is kept current again.
   */
  private worked(page: readonly DotMessage[], ...works: string[]): void {
    if (!this.failed.size || this.stopped) return
    for (const work of [...works, ...page.map((m) => AROUND + m.id)]) this.failed.delete(work)
    if (!this.failed.size) this.emit('recovered')
  }

  private get pageSize(): number {
    return this.o.pageSize ?? PAGE
  }

  /** Mirrors `messages`; says `changed` when any was new or changed. */
  private async keep(messages: DotMessage[]): Promise<DotMessage[]> {
    const written = await this.o.mirror.append(messages)
    if (written.length && !this.stopped) this.emit('changed')
    return written
  }

  /**
   * Starts mirroring the dot's room: the newest page first (resolving once it is mirrored, or rejecting with why it
   * could not be read), then the backfill, the socket and, while that is down, polling, in the background.
   */
  async start(room: DotRoom): Promise<void> {
    if (this.room) throw new Error('This dot sync has already started')
    this.room = room
    // Which member is the dot, so the mirror's thread reads right even while the dot is offline.
    await this.o.mirror.markMembers(room)
    const newestPage = await this.o.api.messages(room.id, { limit: this.pageSize })
    await this.keep(newestPage)
    if (this.stopped) return
    // Back from the newest page, not from the oldest mirrored: messages that came while Orbit was closed may lie between.
    this.cursor = oldest(newestPage)?.id
    this.forward = newest(newestPage)?.id
    void this.backfill()
    this.socket = (this.o.connect ?? this.defaultConnect)({
      roomId: room.id,
      dotMemberId: room.dotMemberId,
      onSignal: (s) => this.signal(s),
      onLive: (live) => this.setLive(live),
    })
  }

  private defaultConnect: DotConnect = (c) => {
    const socket = new DotRealtime({ ...c, url: () => this.o.api.realtimeUrl(), ...(this.o.version ? { userAgent: `Orbit/${this.o.version}` } : {}) })
    socket.start()
    return socket
  }

  stop(): void {
    this.stopped = true
    this.socket?.close()
    this.socket = null
    this.stopPolling()
    if (this.typingTimer !== null) this.clock.clearTimeout(this.typingTimer)
    this.typingTimer = null
    if (this.pause) {
      this.clock.clearTimeout(this.pause.timer)
      this.pause.resolve()
    }
    this.pause = null
    for (const set of Object.values(this.listeners)) set.clear()
  }

  private setLive(live: boolean): void {
    if (this.stopped || this.isLive === live) return
    this.isLive = live
    if (live) this.stopPolling()
    else this.pollLater()
    this.emit('live', live)
  }

  /**
   * Polls once the poll interval passes, and again after each poll, while the socket stays down. One chain at a time:
   * a poll whose timer was cleared or replaced while it ran (the socket came back, maybe dropped again, or the sync
   * stopped) sets no next one.
   */
  private pollLater(): void {
    if (this.poller !== null || this.stopped) return
    const handle = this.clock.setTimeout(async () => {
      await this.poll()
      if (this.poller !== handle) return
      this.poller = null
      if (this.isLive === false) this.pollLater()
    }, this.o.pollMs ?? DOT_POLL_MS)
    this.poller = handle
  }

  private stopPolling(): void {
    if (this.poller !== null) this.clock.clearTimeout(this.poller)
    this.poller = null
  }

  private setTyping(typing: boolean): void {
    if (this.typingTimer !== null) this.clock.clearTimeout(this.typingTimer)
    this.typingTimer = null
    // A dot that stops without saying so stops typing once its heartbeats do.
    if (typing) this.typingTimer = this.clock.setTimeout(() => this.setTyping(false), this.o.typingMs ?? TYPING_MS)
    if (this.isTyping === typing || this.stopped) return
    this.isTyping = typing
    this.emit('typing', typing)
  }

  private signal(s: DotSignal): void {
    if (this.stopped) return
    switch (s.kind) {
      case 'typing':
        return this.setTyping(s.typing)
      case 'room':
        this.emit('room')
        void this.wake()
        return
      case 'subscribed':
      case 'wake':
        void this.wake()
        return
      case 'message':
        void this.reread(s.messageId)
        return
    }
  }

  /** Polls while the socket is down: new messages, then the newest page again for changes to recent ones. */
  private async poll(): Promise<void> {
    await this.wake()
    await this.readNewest()
  }

  /**
   * Reads the newest page again (changes to recent messages): each poll, and after a catch-up while the socket is up
   * when the last one failed, so the room recovers once current.
   */
  private async readNewest(): Promise<void> {
    if (this.stopped || !this.room) return
    try {
      const page = await this.o.api.messages(this.room.id, { limit: this.pageSize })
      if (this.stopped) return
      await this.keep(page)
      // The newest page follows on from the cursor when it holds it: what came after it is read too, so a catch-up
      // that failed has nothing left to read. One that does not hold it leaves a gap only the catch-up reads.
      const follows = this.forward === undefined || page.some((m) => m.id === this.forward)
      if (follows) this.forward = newest(page)?.id ?? this.forward
      this.worked(page, 'newest', ...(follows ? ['forward'] : []))
    } catch (err) {
      this.fail(err, 'newest')
    }
  }

  /**
   * Catches up: every message after the forward cursor, a page at a time, until a page comes back short, or one moves
   * the cursor nowhere (deleted messages ChatGPT keeps answering), then tries again the re-reads that failed. One runs
   * at a time; a wake meanwhile runs one more after it. Resolves once the mirror is current; failures go to `error`.
   * Also resumes a backfill that failed before reaching the room's start.
   */
  wake(): Promise<void> {
    if (this.stopped || !this.room) return Promise.resolve()
    if (!this.backfilled && !this.backfilling) void this.backfill()
    return this.catchUps()
  }

  private readonly catchUps = coalesced(
    async () => {
      try {
        await this.catchUp()
      } catch (err) {
        return this.fail(err, 'forward')
      }
      // A re-read that failed is tried again once the room reads again (it waits on nothing else), unless a read before
      // it in this loop covered it (a page holding its message).
      for (const work of [...this.failed]) {
        if (this.stopped) return
        if (work.startsWith(AROUND) && this.failed.has(work)) await this.reread(work.slice(AROUND.length))
      }
      // So is a newest-page read that failed, once the socket is back (while polling, the poll reads it next anyway).
      if (this.failed.has('newest') && this.isLive !== false) await this.readNewest()
    },
    { stopped: () => this.stopped },
  )

  /**
   * Pages forward from the cursor until a page comes back short, or one moves the cursor nowhere. Whether a page
   * brought anything new to the mirror says nothing of what follows it (Orbit's own sends are mirrored as they go out).
   */
  private async catchUp(): Promise<void> {
    const room = this.room!
    for (;;) {
      const from = this.forward
      // A room with no message read yet has nothing to follow: the newest page is everything there is.
      const page = await this.o.api.messages(room.id, from ? { limit: this.pageSize, after: from } : { limit: this.pageSize })
      if (this.stopped) return
      await this.keep(page)
      const next = newest(page)?.id
      if (next) this.forward = next
      this.worked(page, 'forward', ...(from ? [] : ['newest']))
      if (!from || page.length < this.pageSize || next === undefined || next === from) return
    }
  }

  /**
   * Reads a changed message again, by the page around it. A failure that may pass is tried again after each catch-up;
   * one ChatGPT refused would only fail the same way each time, so it is said once and dropped.
   */
  private async reread(messageId: string): Promise<void> {
    if (!this.room) return
    try {
      const page = await this.o.api.messages(this.room.id, { limit: this.pageSize, around: messageId })
      if (this.stopped) return
      await this.keep(page)
      this.worked(page, AROUND + messageId)
    } catch (err) {
      this.fail(err, AROUND + messageId, isTransientDotError(err))
    }
  }

  /**
   * Reads older pages, back from the newest page, until an empty one, which marks the room's start. Once the start is
   * known, a page of nothing new means everything older is mirrored too, and it stops there. A backfill that failed
   * resumes where it stopped; one whose page brings nothing new and pages back to the same cursor stops for this launch,
   * said as an error (asking again would only repeat it).
   */
  backfill(): Promise<void> {
    if (this.backfilling) return this.backfilling
    const run = (async () => {
      try {
        const room = this.room!
        while (this.cursor && !this.stopped) {
          const page = await this.o.api.messages(room.id, { limit: this.pageSize, before: this.cursor })
          if (this.stopped) return
          if (!page.length) {
            await this.o.mirror.markRoomStart(this.cursor)
            this.cursor = undefined
            this.worked(page, BACKFILL)
            break
          }
          const written = await this.keep(page)
          const next = !written.length && (await this.o.mirror.roomStart()) ? undefined : oldest(page)?.id
          if (next !== undefined && next === this.cursor && !written.length) {
            this.cursor = undefined
            this.backfilled = true
            this.fail(new DotError(MESSAGES, 'paging back gave the same page again, so the backfill stopped'), BACKFILL, false)
            return
          }
          this.worked(page, BACKFILL)
          this.cursor = next
          await this.paced()
        }
        if (!this.stopped) this.backfilled = true
      } catch (err) {
        this.fail(err, BACKFILL)
      }
    })().finally(() => (this.backfilling = null))
    this.backfilling = run
    return run
  }

  private paced(): Promise<void> {
    return new Promise((resolve) => {
      const ms = this.o.backfillPauseMs ?? BACKFILL_PAUSE_MS
      if (this.stopped || ms <= 0) return resolve()
      this.pause = { timer: this.clock.setTimeout(() => ((this.pause = null), resolve()), ms), resolve }
    })
  }
}
