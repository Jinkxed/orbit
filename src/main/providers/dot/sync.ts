/**
 * Keeps the dot's room mirrored (mirror.ts) and says what changed. start() reads the newest page, then backfills older
 * pages (`before`) one at a time, paced, until an empty page: the room's start, recorded so a later start stops as soon
 * as it meets messages it already has. The realtime socket (realtime.ts) wakes a catch-up (`after` the newest message
 * read from ChatGPT's pages, never one only mirrored: a message Orbit sent is mirrored before a catch-up sees what came
 * before it), re-reads a message that changed, and says when the dot types. While the socket is down, the sync polls
 * every 60 s instead. What is failing is said as one snapshot, `health` (DotSyncHealth), whenever it changes; no failure
 * is swallowed, and none stops the sync.
 */
import { isDeepStrictEqual } from 'node:util'
import { errorMessage } from '../../../shared/errors'
import { type DotUpdatesClock, SYSTEM_CLOCK } from '../../clock'
import { coalesced } from '../../serial'
import { byRoomOrder, type DotMirror } from './mirror'
import { DotRealtime, type DotSignal } from './realtime'
import { type DotApi, DotError, type DotMessage, type DotRoom, isTransientDotError } from './types'

/**
 * What is failing now, by part; empty while nothing is. `new`: why the room is not kept current (new messages, changes),
 * until a whole round (DotSync.wake: the catch-up, the re-reads waiting, the newest page when due) finishes with no
 * failure of this part. `older`: why older messages are not all loaded, until a backfill run reaches what is already
 * mirrored; `lasting` when the backfill stopped for paging back to the same page, which nothing clears this launch (and
 * which never holds back `new`).
 */
export interface DotSyncHealth {
  new?: string
  older?: { message: string; lasting: boolean }
}

export interface DotSyncEvents {
  /** The mirror has new or changed messages. */
  changed: () => void
  typing: (typing: boolean) => void
  /** The socket is up (true) or the sync is polling instead (false). */
  live: (live: boolean) => void
  /** What is failing changed: the whole snapshot now. */
  health: (health: DotSyncHealth) => void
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

/** What a failure says in the health snapshot: a DotError's own message, anything else as the sync's. */
const said = (err: unknown): string => (err instanceof DotError ? err : new DotError('dot sync', errorMessage(err))).message

/** The oldest of `messages` in room order. */
const oldest = (messages: DotMessage[]): DotMessage | undefined => messages.reduce<DotMessage | undefined>((a, m) => (!a || byRoomOrder(m, a) < 0 ? m : a), undefined)

/** The newest of `messages` in room order. */
const newest = (messages: DotMessage[]): DotMessage | undefined => messages.reduce<DotMessage | undefined>((a, m) => (!a || byRoomOrder(m, a) > 0 ? m : a), undefined)

export class DotSync {
  private listeners: { [K in keyof DotSyncEvents]: Set<DotSyncEvents[K]> } = {
    changed: new Set(),
    typing: new Set(),
    live: new Set(),
    health: new Set(),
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
  /** Changed messages whose re-read failed in a way that may pass: read again in the next round. */
  private readonly rereads = new Set<string>()
  /** Whether the next round reads the newest page: each poll asks for it, and it stays due until a newest page is read. */
  private newestDue = false
  /** A read of the new part failed since the round under way began: that round clears nothing. */
  private roundFailed = false
  private readonly clock: DotUpdatesClock
  /** Whether the socket is up; null until it first says. */
  isLive: boolean | null = null
  isTyping = false
  /** What is failing now (DotSyncHealth), as last said. */
  private health: DotSyncHealth = {}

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

  /** Sets what `part` says in the health snapshot (undefined: nothing fails there); says the snapshot when it changed. */
  private setHealth<K extends keyof DotSyncHealth>(part: K, value: DotSyncHealth[K] | undefined): void {
    if (this.stopped || isDeepStrictEqual(this.health[part], value)) return
    const next = { ...this.health }
    if (value === undefined) delete next[part]
    else next[part] = value
    this.health = next
    this.emit('health', next)
  }

  /** A read of the new part failed: said at once, and the round under way, if any, clears nothing. */
  private failNew(err: unknown): void {
    this.roundFailed = true
    this.setHealth('new', said(err))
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

  /** A manual refresh or a poll while the socket is down also checks recent messages for changes. */
  async poll(): Promise<void> {
    this.newestDue = true
    await this.wake()
  }

  /**
   * Runs a round: catches up (every message after the forward cursor, a page at a time, until a page comes back short,
   * or one moves the cursor nowhere: deleted messages ChatGPT keeps answering), then, if that worked, reads again the
   * changed messages whose re-read may pass, then the newest page when due. A round that finishes with no failure of the
   * new part, its own or one meanwhile, clears `health.new`. One runs at a time; a wake meanwhile runs one more after it.
   * Resolves once the round is done. Also resumes a backfill that failed before reaching what is mirrored.
   */
  wake(): Promise<void> {
    if (this.stopped || !this.room) return Promise.resolve()
    void this.backfill()
    return this.rounds()
  }

  private readonly rounds = coalesced(
    async () => {
      this.roundFailed = false
      try {
        await this.catchUp()
        for (const id of [...this.rereads]) {
          if (this.stopped) return
          // One the socket asked for meanwhile may have been mirrored already.
          if (this.rereads.has(id)) await this.reread(id)
        }
      } catch (err) {
        this.failNew(err)
      }
      if (this.newestDue) await this.readNewest()
      if (!this.roundFailed) this.setHealth('new', undefined)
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
      if (!from) this.newestDue = false
      // A room with no message read yet has nothing to follow: the newest page is everything there is.
      const page = await this.o.api.messages(room.id, from ? { limit: this.pageSize, after: from } : { limit: this.pageSize })
      if (this.stopped) return
      await this.keep(page)
      const next = newest(page)?.id
      if (next) this.forward = next
      if (!from || page.length < this.pageSize || next === undefined || next === from) return
    }
  }

  /** Reads the newest page again (changes to recent messages), in a round where it is due. */
  private async readNewest(): Promise<void> {
    if (this.stopped || !this.room) return
    // Consume this request before yielding, so a click during the read queues another.
    this.newestDue = false
    try {
      const page = await this.o.api.messages(this.room.id, { limit: this.pageSize })
      if (this.stopped) return
      await this.keep(page)
      // The newest page follows on from the cursor when it holds it: what came after it is read too. One that does not
      // hold it leaves a gap only the catch-up reads.
      if (this.forward === undefined || page.some((m) => m.id === this.forward)) this.forward = newest(page)?.id ?? this.forward
    } catch (err) {
      this.newestDue = true
      this.failNew(err)
    }
  }

  /**
   * Reads a changed message again, by the page around it, until it is mirrored: any other failure tries it again in the
   * next round. One ChatGPT refused would only fail the same way each time, so it is said once and dropped, and a round
   * starts at once, which clears what it said when nothing else fails (nothing else would start one while the socket is
   * up and the room quiet).
   */
  private async reread(messageId: string): Promise<void> {
    if (!this.room) return
    try {
      const page = await this.o.api.messages(this.room.id, { limit: this.pageSize, around: messageId })
      if (this.stopped) return
      await this.keep(page)
      this.rereads.delete(messageId)
    } catch (err) {
      const refused = err instanceof DotError && !isTransientDotError(err)
      if (refused) this.rereads.delete(messageId)
      else this.rereads.add(messageId)
      this.failNew(err)
      if (refused) void this.wake()
    }
  }

  /**
   * Reads older pages, back from the newest page, until an empty one, which marks the room's start. Once the start is
   * known, a page of nothing new means everything older is mirrored too, and it stops there. A run that gets there
   * clears `health.older`; one that failed says why there, and resumes where it stopped on the next wake. One whose page
   * brings nothing new and pages back to the same cursor stops for this launch, said as lasting (asking again would only
   * repeat it).
   */
  backfill(): Promise<void> {
    if (this.backfilled) return Promise.resolve()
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
            break
          }
          const written = await this.keep(page)
          const next = !written.length && (await this.o.mirror.roomStart()) ? undefined : oldest(page)?.id
          if (next !== undefined && next === this.cursor && !written.length) {
            this.cursor = undefined
            this.backfilled = true
            this.setHealth('older', { message: said(new DotError(MESSAGES, 'paging back gave the same page again, so the backfill stopped')), lasting: true })
            return
          }
          this.cursor = next
          await this.paced()
        }
        if (this.stopped) return
        this.backfilled = true
        this.setHealth('older', undefined)
      } catch (err) {
        this.setHealth('older', { message: said(err), lasting: false })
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
