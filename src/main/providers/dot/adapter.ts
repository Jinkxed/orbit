import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { isFile, type UserMessage } from '../../../shared/attachments'
import type { PendingRequest } from '../../../shared/types'
import { DOT_NO_DOT, DOT_NOT_CONNECTED, type DotStatus, dotUnavailable } from '../../../shared/dot'
import { errorMessage } from '../../../shared/errors'
import { canonicalJson } from '../../../shared/guards'
import { DOT_CONFIRMATION_CHANGED } from '../../../shared/pendingPrompt'
import { type DotUpdatesClock, SYSTEM_CLOCK } from '../../clock'
import { coalesced, serialByKey } from '../../serial'
import { mapLimited } from '../../skills/common'
import { unlessAborted } from '../../timeout'
import { EventHub } from '../common'
import { assertNotStopped, MessageNotDispatchedError, RequestGoneError } from '../types'
import type { DotDestination, NormalizedEvent, OutgoingMessage, ProviderAdapter, ProviderHistory, RequestAnswer, RunConfig, StopOutcome } from '../types'
import { type DotAccount, DotAccountChangedError, sameIdentity } from './auth'
import { DotConnectionEndedError } from './client'
import { byRoomOrder, DotMirror } from './mirror'
import { confirmationOpen, ownerTest, readDotHistory } from './source'
import type { DotSyncEvents } from './sync'
import { type DotApi, type DotConfirmationState, DotError, type DotMessage, type DotRoom, type DotStopReason } from './types'

export { DOT_CONFIRMATION_CHANGED, DOT_NO_DOT, DOT_NOT_CONNECTED }

/** What a message to the dot says when the lookup failed, before the reason. */
export const DOT_COULD_NOT_CONNECT = 'Your dot could not connect'

/** What a post says when the dot's connection changed (another account, or reconnected) before it went: nothing went. */
export const DOT_CONNECTION_CHANGED = "Your dot's connection changed before this was sent, so nothing was sent. Send it again."

export const sameDotDestination = (a: DotDestination | null, b: DotDestination): boolean =>
  a !== null && a.roomId === b.roomId && sameIdentity(a.account, b.account)

/** Why Stop does nothing on the dot: ChatGPT's Pause is the only way to stop it. */
export const DOT_CANNOT_STOP = "A dot can't be stopped from Orbit; use Pause in ChatGPT"

/** What a resume of a dot run says when its room is not the dot's conversation now (the account's dot changed). */
export const DOT_OTHER_ROOM = "This is not your dot's conversation any more. Start a new session with your dot."

/**
 * What a resume of a dot run says when another run is the dot's on its room now (an earlier session with the dot): only
 * that one hears its typing and confirmations.
 */
export const DOT_NOT_CURRENT_RUN = "This is an earlier session with your dot; its conversation goes on in your dot's newest session."

/** What Approve says on a confirmation that asks for more than a yes (a form to fill): ChatGPT answers it. */
export const DOT_ANSWER_IN_CHATGPT = 'This confirmation asks for more than a yes. Answer it in ChatGPT.'

/** What an answer to a confirmation ChatGPT no longer takes says (answered there, or expired). */
export const DOT_CONFIRMATION_GONE = 'This confirmation was answered or expired in ChatGPT'

/**
 * How many of the room's newest messages are looked at for confirmations still to answer: an older one has been
 * answered, declined or has expired in ChatGPT, and looking (an inspect call each) would only cost calls.
 */
export const CONFIRMATION_WINDOW = 50

/**
 * How many confirmations still open from before (an earlier launch's rows) whose messages are outside the window are
 * inspected when a run attaches; any older than these are closed unread.
 */
export const LEFTOVER_CONFIRMATIONS = 20

/** How many confirmations are inspected at once. */
const CONFIRMATION_INSPECTS = 4

/**
 * How long, once the dot stops typing, the turn waits for the dot's answer to be mirrored: realtime says the typing
 * stopped before the catch-up has read the message. Past it, the turn ends with no answer.
 */
export const DOT_ENDING_MS = 15_000

/** How many times a confirmation's inspection is tried (a 503, a timeout) before the thread says it could not be read. */
export const DOT_INSPECT_TRIES = 3

/** The wait before a failed inspection is tried again, doubled for each try after. */
export const DOT_INSPECT_RETRY_MS = 5_000

/**
 * The prompt a dot confirmation is stored with (PendingRequest.prompt), as describePending reads it. Everything but
 * `changed` is what its request id's revision is computed from (requestIdOf), so a change to any of it is another
 * request, and a click on the card of the one before can never answer it.
 */
export interface DotPrompt {
  dot: {
    title?: string
    message: string
    details: { label: string; value: string }[]
    /** ChatGPT's version of the confirmation shown, which its answer carries. */
    fingerprint: string
    /** What Approve sends; absent when a yes does not answer it, so it is answered in ChatGPT. */
    acceptContent?: Record<string, unknown>
    /** This request replaced one whose content changed while its card was open (DOT_CONFIRMATION_CHANGED). */
    changed?: true
  }
}

/**
 * The dot's connection (DotConnection) as the adapter reaches it, once the dot service found the dot and started its
 * sync: the same object the service and the wiring hold.
 */
export interface DotLink {
  /** Bound to `identity` (DotClient.boundTo): it makes no call as anyone else. */
  api: Pick<DotApi, 'send' | 'upload' | 'inspectConfirmation' | 'answerConfirmation'>
  /** The account and person the dot was found for. */
  identity: DotAccount
  room: DotRoom
  sync: { on<K extends keyof DotSyncEvents>(event: K, cb: DotSyncEvents[K]): () => void; readonly isTyping: boolean }
  mirror: Pick<DotMirror, 'read' | 'append' | 'members'>
}

/** A request still open in Orbit's store (listOpenPendingForRun), as the adapter reads it back. */
export type DotStoredRequest = Pick<PendingRequest, 'providerRequestId' | 'kind'>

export interface DotAdapterOptions {
  /** Orbit's data root, whose dot folder holds the mirrors readHistory reads. */
  dataRoot: string
  log?: (message: string) => void
  /** The timers' clock (the turn's end, inspection retries), for tests. */
  clock?: DotUpdatesClock
  /**
   * The run's requests still open in Orbit's store (listOpenPendingForRun): read when a run attaches, so the
   * confirmations an earlier launch left open are reconciled with ChatGPT.
   */
  openRequests?: (runId: string) => readonly DotStoredRequest[]
  /**
   * The dot's run on a room now (dotRunOf), the only one a resume attaches; null when it has none. Absent (tests with no
   * store), any run on the room resumes.
   */
  currentRun?: (roomId: string) => string | null
}

/** A confirmation as a request's prompt. */
const promptOf = (state: DotConfirmationState, changed = false): DotPrompt => ({
  dot: {
    ...(state.title ? { title: state.title } : {}),
    message: state.message,
    details: state.details,
    fingerprint: state.fingerprint,
    ...(state.acceptContent ? { acceptContent: state.acceptContent } : {}),
    ...(changed ? { changed: true as const } : {}),
  },
})

/**
 * The request id of message `messageId`'s confirmation as `state` has it: `<messageId>#<revision>`, the revision a hash
 * of its whole prompt but the changed mark (fingerprint, title, message, detail rows and what Approve sends), so
 * a confirmation that changed, under the same fingerprint or not, is another request with its own row and card.
 */
export function requestIdOf(messageId: string, state: DotConfirmationState): string {
  return `${messageId}#${createHash('sha256').update(canonicalJson(promptOf(state).dot)).digest('hex')}`
}

/** The message a request id is for (requestIdOf); an id with no revision (one stored before ids had one) is the message's own. */
export const messageOf = (requestId: string): string => {
  const hash = requestId.lastIndexOf('#')
  return hash < 0 ? requestId : requestId.slice(0, hash)
}

/** Whether a failure says the confirmation is gone from ChatGPT (its message or request no longer found). */
const isGone = (err: unknown): boolean => err instanceof DotError && err.status === 404

/** Whether two connections reach the same room as the same account and person. */
const sameConnection = (a: Pick<DotLink, 'room' | 'identity'>, b: Pick<DotLink, 'room' | 'identity'>): boolean => a.room.id === b.room.id && sameIdentity(a.identity, b.identity)

/** The version of a confirmation known only from Orbit's store (its message is not mirrored). */
const UNMIRRORED = 'unmirrored'

/** Each mirrored message's version, worked out once: a mirrored message never changes (a change is a new one). */
const versions = new WeakMap<DotMessage, string>()

/** A message's version as far as its confirmation goes: a change to either asks whether it can be answered again. */
function versionOf(m: DotMessage): string {
  let version = versions.get(m)
  if (version === undefined) versions.set(m, (version = `${m.updatedAt ?? m.createdAt}\n${JSON.stringify(m.confirmation)}`))
  return version
}

/** What was last made of a confirmation message: see Connected.looked. */
interface Look {
  version: string
  /** Its inspections of this version that failed. */
  tries: number
  /** When it is looked at again: Infinity, only once its version changes; after a failed inspection, once its wait ends. */
  nextAt: number
}

/**
 * The run attached to a connection's room (resumed, or found at launch), with the confirmations open on it. A run
 * attached in its place, or its connection ending, leaves this one dead: work still out for it reads `holds` false.
 */
interface Attached {
  readonly id: string
  /** The dot's newest answer the run has heard of; undefined until the run's first look at the room. */
  lastAnswer: DotMessage | null | undefined
  /** Confirmations open as requests: by message id, the request id (requestIdOf) of the one open for it. */
  readonly opened: Map<string, string>
  /** Open requests whose message has been in the mirror: one gone from it since was deleted. */
  readonly seen: Set<string>
  /** The timer for the soonest failed inspection's retry (armRetry). */
  retryTimer: unknown
}

/**
 * One connection as the adapter has it: its link, the dot's turn on it, what was looked at of its confirmations, and
 * the run attached to it. Replaced or ended, it is dead (no longer DotAdapter.conn): what is still out for it writes
 * here and reaches nothing.
 */
interface Connected {
  readonly link: DotLink
  /** Its sync's listeners, removed once it is let go. */
  readonly offs: (() => void)[]
  run: Attached | null
  typing: boolean
  /** A new answer of the dot's was mirrored while it typed: the turn ends with it. */
  answered: boolean
  /** The typing stopped and the turn waits for the answer to be mirrored (DOT_ENDING_MS). */
  ending: unknown
  /**
   * Each confirmation message looked at, by id: its version then, and what came of it (Look), so each version is
   * inspected once, and a failed inspection again only after its wait. Carried over to the next connection on the same
   * room and account (a reconnect), so a sync restart does not inspect everything again; a request let go here is
   * always looked at afresh.
   */
  readonly looked: Map<string, Look>
}

/**
 * The ChatGPT dot as a provider: one long-lived run on the dot's one conversation (its native ref is the room id).
 * Nothing runs on this Mac: a start or send posts into the room (files uploaded first; one post at a time per room, in
 * the order sent), the room's sync (sync.ts, started by the dot service) mirrors what comes back, and the thread is read
 * from that mirror. The dot typing is the run's turn (turn.started, then turn.completed once it stopped and its answer
 * is mirrored); a new answer of the dot's mirrored while it was not heard typing (the socket down) is a turn of its own;
 * a post alone is none. A message carrying a confirmation that can still be answered opens an approval request (its
 * provider request id is the message's id and its content's revision, requestIdOf), closed once it is answered or no
 * longer answerable, and replaced by another request when its content changes; those an earlier launch left open are
 * reconciled when the run attaches (openRequests). Stop cannot
 * reach it (ChatGPT has Pause). While the dot is not connected a message waits for the dot service's lookup to settle
 * (setStatus): it goes once the dot connects, and is refused with why once the lookup finds it off, absent or failing.
 * Everything a connection and its run hold is on their own records (Connected, Attached), so what is still out for one
 * replaced or ended writes to a dead record: an event reaches a run only while it is attached to the current connection
 * (emit), and every post and answer checks its connection is still current before each call, so nothing reaches a room
 * or account the dot is no longer on.
 */
export class DotAdapter implements ProviderAdapter {
  readonly provider = 'dot' as const
  private readonly hub = new EventHub()
  /** The current connection; null while the dot is not connected. */
  private conn: Connected | null = null
  /** What the last connection let go looked at, on its room and account: a reconnect to them takes it over. */
  private carried: { room: DotRoom; identity: DotAccount; looked: Map<string, Look> } | null = null
  /** Where the dot service's lookup stands, as it last said (setStatus); null until it says. */
  private status: DotStatus | null = null
  /** Messages waiting for the dot to connect. */
  private readonly waiters = new Set<() => void>()
  private readonly posts = serialByKey<string>()
  private readonly log: (message: string) => void
  private readonly clock: DotUpdatesClock

  constructor(private readonly options: DotAdapterOptions) {
    this.log = options.log ?? ((m) => console.warn(m))
    this.clock = options.clock ?? SYSTEM_CLOCK
  }

  dotDestination(): DotDestination | null {
    const link = this.conn?.link
    if (!link) return null
    const { accountId, userId } = link.identity
    return { roomId: link.room.id, account: { accountId, userId } }
  }

  private assertDestination(conn: Connected, expected?: DotDestination): void {
    this.stillOn(conn)
    if (expected && !sameDotDestination(this.dotDestination(), expected)) throw new MessageNotDispatchedError(DOT_CONNECTION_CHANGED)
  }

  /**
   * Where the dot service's lookup stands, each time it settles: a message waiting for the dot is refused at once with
   * why once it is off, absent or failing, and keeps waiting while it is looked for.
   */
  setStatus(status: DotStatus): void {
    this.status = status
    if (this.refusal() !== null) for (const wake of [...this.waiters]) wake()
  }

  /** The dot service found the dot and started its sync: messages go into `link.room`, as `link.identity`, from now. */
  connect(link: DotLink): void {
    this.disconnect('replaced')
    // What was looked at is for one room and account: another starts over.
    const carried = this.carried
    this.carried = null
    const conn: Connected = {
      link,
      offs: [],
      run: null,
      typing: link.sync.isTyping,
      answered: false,
      ending: null,
      looked: carried && sameConnection(carried, link) ? carried.looked : new Map(),
    }
    this.conn = conn
    conn.offs.push(
      link.sync.on('changed', () => void this.scan()),
      link.sync.on('typing', (typing) => this.setTyping(conn, typing)),
    )
    for (const wake of [...this.waiters]) wake()
    void this.scan()
  }

  /**
   * The dot's connection stopped, for `reason`: a turn under way ends, the run on its room is let go (a room found next
   * is another run's until one attaches), and messages are refused until it connects again. Turned off or replaced
   * (another room or account), its confirmations can no longer be answered here: closed. Stopped by a failure, they stay
   * open in Orbit's store, as at quit (letGo): closing would store them as answered, and one outside the window would
   * never come back; the next attach reconciles them with ChatGPT (openRequests). Given `link`, only that connection
   * is let go: one that already gave way to another changes nothing.
   */
  disconnect(reason: DotStopReason, link?: DotLink): void {
    const conn = this.conn
    if (!conn || (link && conn.link !== link)) return
    const run = conn.run
    if (run && reason !== 'failed') for (const id of run.opened.values()) this.emit(run, { type: 'request.closed', providerRequestId: id })
    if (conn.typing || conn.ending !== null) this.endTurn(conn, false)
    this.letGo()
  }

  /**
   * Orbit quits: let go of the room and its run without a word, so its open confirmations stay open for the next launch
   * (which finds them again under the same request ids) and no turn is ended for it. disconnect ends with this too.
   */
  letGo(): void {
    const conn = this.conn
    if (!conn) return
    this.conn = null
    for (const off of conn.offs) off()
    this.clearEnding(conn)
    this.forgetRun(conn)
    // Only what a reconnect takes over is kept: a look still out for this connection puts back what it marked (scanOnce).
    this.carried = { room: conn.link.room, identity: conn.link.identity, looked: conn.looked }
  }

  /**
   * Forgets the run's confirmations, and any inspection retry. Each one open is looked at afresh next time (it is
   * closed here, or taken back from Orbit's store, and its card must open again); what was looked at of the rest stays.
   */
  private forgetRun(conn: Connected): void {
    const run = conn.run
    if (!run) return
    for (const id of run.opened.keys()) conn.looked.delete(id)
    if (run.retryTimer !== null) this.clock.clearTimeout(run.retryTimer)
    run.retryTimer = null
  }

  /**
   * Why a message is refused while the dot is not connected: the lookup settled off, absent or failing (dotUnavailable,
   * a failure after DOT_COULD_NOT_CONNECT); null while it is looked for, or before it said.
   */
  private refusal(): string | null {
    const status = this.status
    if (!status || status.state === 'looking' || status.state === 'ready') return null
    const reason = dotUnavailable(status)
    return status.state === 'error' ? `${DOT_COULD_NOT_CONNECT}: ${reason}` : reason
  }

  /**
   * The connection, once the dot is connected: while it is not, waits for it (no clock: the lookup always settles) until
   * the lookup settles without one, refused with why, or the message is stopped.
   */
  private async need(signal?: AbortSignal, expected?: DotDestination): Promise<Connected> {
    while (!this.conn) {
      const refused = this.refusal()
      if (refused !== null) throw expected ? new MessageNotDispatchedError(refused) : new Error(refused)
      assertNotStopped(signal)
      let wake!: () => void
      const woken = new Promise<void>((resolve) => (wake = resolve))
      this.waiters.add(wake)
      try {
        await unlessAborted(woken, signal)
      } catch {
        // Stopped while it waited: said as a message stopped before it was sent.
        assertNotStopped(signal)
      } finally {
        this.waiters.delete(wake)
      }
    }
    return this.conn
  }

  /** Whether `run` is still the run attached to the current connection: the one test what is still out for it meets. */
  private holds(run: Attached | null): run is Attached {
    return run !== null && this.conn?.run === run
  }

  /** Throws unless `conn` is still the dot's connection: a post made for one replaced or ended since goes nowhere. */
  private stillOn(conn: Connected): void {
    if (this.conn !== conn) throw new MessageNotDispatchedError(DOT_CONNECTION_CHANGED)
  }

  /** Tells `run` of `e`, while it holds (holds): a dead run's is dropped. */
  private emit(run: Attached | null, e: NormalizedEvent): void {
    if (this.holds(run)) this.hub.emit(run.id, e)
  }

  async start(cfg: RunConfig, firstMessage: UserMessage, signal?: AbortSignal): Promise<{ nativeRef: string }> {
    const conn = await this.need(signal, cfg.dotDestination)
    this.assertDestination(conn, cfg.dotDestination)
    const { room } = conn.link
    if (cfg.nativeRef && cfg.nativeRef !== room.id) throw new Error(DOT_OTHER_ROOM)
    await this.post(conn, firstMessage, signal, firstMessage.requestId)
    // The connection may have changed while the post was out: the run follows the dot only on the room and account it
    // posted to, never a replacement (another account's dot); it is told its start either way.
    const current = this.conn
    if (current && sameConnection(current.link, conn.link)) this.attach(cfg.runId)
    const attached = current?.run?.id === cfg.runId
    this.hub.emit(cfg.runId, { type: 'run.started', nativeRef: room.id })
    // The post is not a turn: the run is working only while the dot types.
    if (!attached || !current.typing) this.hub.emit(cfg.runId, { type: 'turn.completed' })
    return { nativeRef: room.id }
  }

  async send(runId: string, message: OutgoingMessage, signal?: AbortSignal): Promise<void> {
    const conn = await this.need(signal, message.dotDestination)
    this.assertDestination(conn, message.dotDestination)
    const run = conn.run
    if (run?.id !== runId) throw new Error(DOT_NOT_CONNECTED)
    await this.post(conn, message, signal, message.requestId)
    if (!this.holds(run) || conn.typing) return
    // Chad spoke last: a turn waiting on the dot's answer ends now, and the answer, when it comes, is a turn of its own.
    this.endTurn(conn, false)
  }

  /**
   * Posts Orbit's own text into the dot's room (its updates, DotUpdates), as a message of Chad's account and no turn of
   * the run's: it shows in the thread once mirrored. `requestId` is the post's id (and idempotency token), so a retried
   * update posts once; a new one when absent. Rejects while the dot is not connected, or when the post failed.
   */
  async postText(text: string, requestId?: string): Promise<void> {
    await this.post(await this.need(), { text, images: [] }, undefined, requestId)
  }

  /**
   * Says `message` in the dot's thread, as a notice, when a run is on its room; answers whether one was. Whoever says it
   * decides when (the dot service says each failure once while it lasts).
   */
  notice(message: string): boolean {
    const run = this.conn?.run ?? null
    this.emit(run, { type: 'notice', message })
    return run !== null
  }

  /**
   * Uploads the message's files to the room (side by side, their order kept), then posts it once with `requestId` as its
   * id (and idempotency token: the message's own, which Send again reuses, else a new one). One post at a time per room,
   * in the order asked: a short reply never lands before a message still uploading its files. Its connection is checked
   * after the queue and again after the uploads, and its client sends nothing once the connection ended: one replaced
   * meanwhile (DOT_CONNECTION_CHANGED) sends nothing.
   */
  private post(conn: Connected, message: UserMessage, signal?: AbortSignal, requestId: string = randomUUID()): Promise<void> {
    return this.posts(conn.link.room.id, () => this.unlessEnded(this.postNow(conn, message, requestId, signal)))
  }

  /** `work`, with its client's refusal once its connection ended said as the connection having changed. */
  private async unlessEnded<T>(work: Promise<T>): Promise<T> {
    try {
      return await work
    } catch (err) {
      throw err instanceof DotConnectionEndedError || err instanceof DotAccountChangedError
        ? new MessageNotDispatchedError(DOT_CONNECTION_CHANGED, { cause: err }) : err
    }
  }

  private async postNow(conn: Connected, message: UserMessage, requestId: string, signal?: AbortSignal): Promise<void> {
    const { api, room, mirror } = conn.link
    this.stillOn(conn)
    assertNotStopped(signal)
    const fileIds = await Promise.all(
      message.images.map(async (file) => {
        let bytes: Buffer<ArrayBuffer>
        try {
          bytes = await readFile(file.path)
        } catch (err) {
          throw new Error(`An attached file could not be read: ${errorMessage(err)}`)
        }
        this.stillOn(conn)
        assertNotStopped(signal)
        const { fileId } = await api.upload(room.id, { name: isFile(file) ? file.name : basename(file.path), mime: file.mediaType, bytes })
        return fileId
      }),
    )
    this.stillOn(conn)
    assertNotStopped(signal)
    const sent = await api.send(room.id, { text: message.text, fileIds, requestId })
    // Shown at once; the sync's next catch-up mirrors it too, should this write fail.
    await mirror.append([sent]).catch((err: unknown) => this.log(`[orbit] the dot's mirror did not take a sent message: ${errorMessage(err)}`))
  }

  /**
   * Attaches the run to the dot's room: only the dot's run on it now (currentRun); an earlier one is refused
   * (DOT_NOT_CURRENT_RUN), leaving the typing and confirmations with the run that has them.
   */
  async resume(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal): Promise<void> {
    const conn = await this.need(signal, cfg.dotDestination)
    this.assertDestination(conn, cfg.dotDestination)
    const { room } = conn.link
    if (cfg.nativeRef !== room.id) throw new Error(DOT_OTHER_ROOM)
    const current = this.options.currentRun?.(room.id)
    if (current !== undefined && current !== cfg.runId) throw new Error(DOT_NOT_CURRENT_RUN)
    this.attach(cfg.runId)
  }

  /**
   * The run on the dot's room is `runId` (resumed, or found at launch): the dot's typing and confirmations go to it
   * from now. Nothing when it already is, or while the dot is not connected. Its requests still open in Orbit's store
   * (openRequests) are taken as open and looked at afresh, so the first look reconciles them with ChatGPT: those whose
   * message is outside the window are inspected (LEFTOVER_CONFIRMATIONS of them) and closed when settled or gone, and
   * one whose confirmation changed is replaced by the request it is now. The run before it (a new
   * session started on the room) has the confirmations it had open here closed, so none stays open on a run nothing
   * answers for (the new run opens them), and a turn under way ended, so it is not left working.
   */
  attach(runId: string): void {
    const conn = this.conn
    if (!conn || conn.run?.id === runId) return
    const before = conn.run
    if (before) {
      for (const id of before.opened.values()) this.emit(before, { type: 'request.closed', providerRequestId: id })
      // A turn under way ends for the run let go, with what it heard: the dot's typing goes to the new run from now.
      if (conn.typing || conn.ending !== null) this.endTurn(conn, false)
    }
    this.forgetRun(conn)
    const run: Attached = { id: runId, lastAnswer: undefined, opened: new Map(), seen: new Set(), retryTimer: null }
    conn.run = run
    for (const r of this.options.openRequests?.(runId) ?? []) {
      if (r.kind !== 'approval') continue
      const id = messageOf(r.providerRequestId)
      // One message has one request open: an older row for it (left by a close that never landed) closes.
      const earlier = run.opened.get(id)
      if (earlier !== undefined) this.emit(run, { type: 'request.closed', providerRequestId: earlier })
      run.opened.set(id, r.providerRequestId)
      conn.looked.delete(id)
    }
    void this.scan()
  }

  async interrupt(): Promise<StopOutcome | string> {
    return DOT_CANNOT_STOP
  }

  /**
   * Answers a confirmation once, never again by itself (an answer is not idempotent), and only as its card showed it
   * (the content `requestId` was made from): inspected first, so one ChatGPT no longer takes is gone (RequestGoneError),
   * one whose card would read differently now (its version, title, question, rows or what Approve sends) is gone too
   * (DOT_CONFIRMATION_CHANGED), with the request it is now opened in its place, marked as changed, and Approve on one a
   * yes does not answer is refused. A run that is not the one attached to the dot's room, or a connection to another
   * room or account by the time it inspected, has nothing to answer here: gone too. A connection renewed on the same
   * room and account meanwhile owns the request now (it may have opened it again): the answer is refused
   * (DOT_CONNECTION_CHANGED), never gone, so the request is not expired under it.
   */
  async answer(runId: string, requestId: string, answer: RequestAnswer): Promise<void> {
    const conn = await this.need()
    if (answer.kind !== 'approval' || (answer.decision !== 'accept' && answer.decision !== 'decline')) throw new Error('A dot confirmation is answered with Approve or Decline')
    const run = conn.run
    if (run?.id !== runId) throw new RequestGoneError(DOT_OTHER_ROOM)
    const { api, room } = conn.link
    const messageId = messageOf(requestId)
    let state: DotConfirmationState
    try {
      state = await this.unlessEnded(api.inspectConfirmation(room.id, messageId))
    } catch (err) {
      throw isGone(err) ? new RequestGoneError(DOT_CONFIRMATION_GONE) : err
    }
    if (!this.holds(run)) {
      // Renewed on the same room and account, with this run attached again or about to be (adopt attaches it next).
      const now = this.conn
      const renewed = now !== null && now !== conn && (now.run?.id === runId || now.run === null) && sameConnection(now.link, conn.link)
      if (!renewed) throw new RequestGoneError(DOT_OTHER_ROOM)
      throw now.run && this.replaced(now.run, messageId, requestId) ? new RequestGoneError(DOT_CONFIRMATION_CHANGED) : new Error(DOT_CONNECTION_CHANGED)
    }
    if (!state.canRespond) {
      this.close(run, messageId)
      throw new RequestGoneError(DOT_CONFIRMATION_GONE)
    }
    const now = requestIdOf(messageId, state)
    if (now !== requestId) {
      // The card showed something else: nothing is sent, and the request it is now opens in its place, marked as changed
      // (unless a look opened it already).
      this.replace(run, messageId, now, state, true)
      throw new RequestGoneError(DOT_CONFIRMATION_CHANGED)
    }
    if (answer.decision === 'accept' && !state.acceptContent) throw new Error(DOT_ANSWER_IN_CHATGPT)
    try {
      await this.unlessEnded(api.answerConfirmation(room.id, messageId, state.fingerprint, answer.decision, state.acceptContent))
    } catch (err) {
      // A look replaced it while the answer was out: it can never be answered again, and the change has its own card.
      const current = this.conn?.run
      throw current && this.replaced(current, messageId, requestId) ? new RequestGoneError(DOT_CONFIRMATION_CHANGED) : err
    }
    // Answered: its message changes once ChatGPT settles it, and that version is looked at again. A request a look opened
    // for it meanwhile (its content changed) was not the one answered, and stays.
    if (run.opened.get(messageId) === requestId) this.close(run, messageId)
  }

  /** Nothing runs for a dot run on this Mac, so there is nothing to stop. */
  async stop(): Promise<void> {}

  onEvent(cb: (runId: string, e: NormalizedEvent) => void): () => void {
    return this.hub.onEvent(cb)
  }

  /** The room as its mirror holds it (dotHistory), read from the file without touching it. */
  async readHistory(nativeRef: string): Promise<ProviderHistory | null> {
    return readDotHistory(new DotMirror(this.options.dataRoot, nativeRef).path)
  }

  private setTyping(conn: Connected, typing: boolean): void {
    if (conn.typing === typing) return
    conn.typing = typing
    if (typing) {
      this.clearEnding(conn)
      conn.answered = false
      this.emit(conn.run, { type: 'turn.started' })
    } else if (conn.answered) {
      this.endTurn(conn, true)
    } else {
      // Realtime says the typing stopped before the catch-up read the answer: the turn ends once it is mirrored (scan),
      // or with none once DOT_ENDING_MS passed.
      conn.ending = this.clock.setTimeout(() => {
        conn.ending = null
        this.endTurn(conn, false)
      }, DOT_ENDING_MS)
      void this.scan()
    }
  }

  private clearEnding(conn: Connected): void {
    if (conn.ending !== null) this.clock.clearTimeout(conn.ending)
    conn.ending = null
  }

  private endTurn(conn: Connected, hadFinal: boolean): void {
    this.clearEnding(conn)
    conn.answered = false
    this.emit(conn.run, { type: 'turn.completed', ...(hadFinal ? { hadFinal: true as const } : {}) })
  }

  /** A new answer of the dot's is mirrored: the turn typing has it; one waiting for it ends; else it is a turn of its own. */
  private heardAnswer(conn: Connected): void {
    if (conn.typing) conn.answered = true
    else if (conn.ending !== null) this.endTurn(conn, true)
    else {
      this.emit(conn.run, { type: 'turn.started' })
      this.emit(conn.run, { type: 'turn.completed', hadFinal: true })
    }
  }

  /** Looks at the room's newest messages for answers and confirmations; one look at a time, again if asked meanwhile. */
  private readonly scan = coalesced(
    async () => {
      try {
        await this.scanOnce()
      } catch (err) {
        this.log(`[orbit] could not read the dot's confirmations: ${errorMessage(err)}`)
      }
    },
    { stopped: () => !this.conn },
  )

  /**
   * One look: the dot's newest answer, then the confirmations to reconcile: those in the newest CONFIRMATION_WINDOW
   * messages, and those open here from further back (an earlier launch's, LEFTOVER_CONFIRMATIONS of them). A settled one
   * closes; any other version not looked at yet is inspected, except one whose failed inspection waits out its backoff.
   * Only a confirmation open here needs the mirror by message id (still mirrored? how old?). A look whose run no longer
   * holds once it read stops there.
   */
  private async scanOnce(): Promise<void> {
    const conn = this.conn
    const run = conn?.run ?? null
    if (!conn || !run) return
    const { link, looked } = conn
    const [messages, members] = await Promise.all([link.mirror.read(), link.mirror.members()])
    if (!this.holds(run)) return
    this.noteAnswer(conn, run, messages, ownerTest(members))
    const byId = run.opened.size ? new Map(messages.map((m) => [m.id, m])) : null
    const mirrored = (id: string): DotMessage | undefined => byId?.get(id)
    // A request whose message was mirrored and is gone from it now was deleted: it can no longer be answered.
    for (const id of [...run.opened.keys()]) {
      if (mirrored(id)) run.seen.add(id)
      else if (run.seen.has(id)) this.close(run, id)
    }
    const recent = messages.slice(-CONFIRMATION_WINDOW)
    const inWindow = new Set(recent.map((m) => m.id))
    // One in the window whose newest version carries no confirmation any more was settled in ChatGPT.
    for (const m of recent) if (m.confirmation === undefined && run.opened.has(m.id)) this.close(run, m.id)
    // Further back: those older than the mirror first, then in room order; past the bound, the oldest close unread.
    const leftovers = [...run.opened.keys()]
      .filter((id) => !inWindow.has(id))
      .sort((a, b) => {
        const [ma, mb] = [mirrored(a), mirrored(b)]
        return ma && mb ? byRoomOrder(ma, mb) : ma ? 1 : mb ? -1 : 0
      })
    for (const id of leftovers.splice(0, Math.max(0, leftovers.length - LEFTOVER_CONFIRMATIONS))) this.close(run, id)
    const looks = [...recent.filter((m) => m.confirmation !== undefined).map((m) => ({ id: m.id, m })), ...leftovers.map((id) => ({ id, m: mirrored(id) }))]
    /** Each inspection asked for, with what was known of its message before (`last`) and the mark this look left. */
    const asking: { id: string; version: string; m: DotMessage | undefined; last: Look | undefined; mark: Look }[] = []
    const now = this.clock.now()
    for (const { id, m } of looks) {
      const version = m ? versionOf(m) : UNMIRRORED
      const last = looked.get(id)
      if (last?.version === version && now < last.nextAt) continue
      const mark: Look = { version, tries: last?.version === version ? last.tries : 0, nextAt: Infinity }
      looked.set(id, mark)
      // Settled, or no longer answerable: closed.
      if (m && m.confirmation !== undefined && !confirmationOpen(m.confirmation)) this.close(run, id)
      else asking.push({ id, version, m, last, mark })
    }
    const states = await mapLimited(asking, CONFIRMATION_INSPECTS, ({ id }) =>
      link.api.inspectConfirmation(link.room.id, id).then(
        (state) => ({ state }),
        (err: unknown) => ({ err }),
      ),
    )
    if (!this.holds(run)) {
      // Nothing came of these looks: what was known of each before stands, so the next look (on a reconnect that takes
      // this map over, or the run attached next) inspects them again. An entry changed since (a request attach took
      // back, to be looked at afresh) is left as it is.
      for (const { id, last, mark } of asking) {
        if (looked.get(id) !== mark) continue
        if (last) looked.set(id, last)
        else looked.delete(id)
      }
      return
    }
    asking.forEach(({ id, version, m }, i) => {
      const read = states[i]!
      if ('err' in read && !isGone(read.err)) return this.inspectFailed(conn, run, id, version, read.err)
      looked.set(id, { version, tries: 0, nextAt: Infinity })
      if ('err' in read || !read.state.canRespond) return this.close(run, id)
      if (m) run.seen.add(id)
      this.replace(run, id, requestIdOf(id, read.state), read.state)
    })
    this.armRetry(conn, run)
  }

  /** Notes the dot's newest answer; a new one since the run last looked is heard (heardAnswer). The first look only notes. */
  private noteAnswer(conn: Connected, run: Attached, messages: readonly DotMessage[], isOwner: (m: DotMessage) => boolean): void {
    const answer = messages.findLast((m) => m.authorId !== '' && !isOwner(m)) ?? null
    const before = run.lastAnswer
    // Newer in room order, not merely another: the newest answer deleted leaves an older one newest, which is not new.
    const heard = before !== undefined && answer !== null && (before === null || byRoomOrder(answer, before) > 0)
    if (before === undefined || heard) run.lastAnswer = answer
    if (heard) this.heardAnswer(conn)
  }

  /**
   * An inspection that failed (a 503, a timeout) is tried again, DOT_INSPECT_TRIES times in all, each after a longer
   * wait that every look honours (scanOnce skips it until then); once none read, the thread says so, and the message is
   * looked at again only once it changes.
   */
  private inspectFailed(conn: Connected, run: Attached, id: string, version: string, err: unknown): void {
    // The look set this version's entry, keeping its earlier tries.
    const tries = (conn.looked.get(id)?.tries ?? 0) + 1
    if (tries >= DOT_INSPECT_TRIES) {
      conn.looked.set(id, { version, tries, nextAt: Infinity })
      this.emit(run, { type: 'notice', message: `Orbit could not read a confirmation your dot asked for: ${errorMessage(err)}` })
      return
    }
    conn.looked.set(id, { version, tries, nextAt: this.clock.now() + DOT_INSPECT_RETRY_MS * 2 ** (tries - 1) })
  }

  /**
   * One timer, for the soonest retry still outstanding across every confirmation, set again after each look: a retry
   * that read (or gave up) leaves the next one armed, so each is tried in a quiet room too.
   */
  private armRetry(conn: Connected, run: Attached): void {
    if (run.retryTimer !== null) this.clock.clearTimeout(run.retryTimer)
    run.retryTimer = null
    let nextAt = Infinity
    for (const look of conn.looked.values()) nextAt = Math.min(nextAt, look.nextAt)
    if (!Number.isFinite(nextAt)) return
    run.retryTimer = this.clock.setTimeout(
      () => {
        run.retryTimer = null
        return this.scan()
      },
      Math.max(0, nextAt - this.clock.now()),
    )
  }

  /**
   * Opens `requestId` on `run`, message `id`'s confirmation as `state` has it, unless it already is open. One open for it
   * before (another content, or stored by an earlier launch) closes first, and its card says it changed
   * (DOT_CONFIRMATION_CHANGED), as does one replacing a request Chad answered (`changed`).
   */
  private replace(run: Attached, id: string, requestId: string, state: DotConfirmationState, changed = false): void {
    if (run.opened.get(id) === requestId) return
    const prompt = promptOf(state, changed || run.opened.has(id))
    this.close(run, id)
    run.opened.set(id, requestId)
    this.emit(run, { type: 'request.opened', providerRequestId: requestId, kind: 'approval', prompt })
  }

  /** Whether another request than `requestId` is open on `run` for message `id` (a look found its content changed). */
  private replaced(run: Attached, id: string, requestId: string): boolean {
    const open = run.opened.get(id)
    return open !== undefined && open !== requestId
  }

  /** Closes the request open on `run` for message `id`, if any. */
  private close(run: Attached, id: string): void {
    const open = run.opened.get(id)
    if (open === undefined) return
    run.opened.delete(id)
    this.emit(run, { type: 'request.closed', providerRequestId: open })
  }
}
