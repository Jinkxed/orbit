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
import { assertNotStopped, RequestGoneError } from '../types'
import type { NormalizedEvent, ProviderAdapter, ProviderHistory, RequestAnswer, RunConfig, StopOutcome } from '../types'
import { type DotAccount, sameIdentity } from './auth'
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

/** The dot's room as the adapter reaches it, once the dot service found it and started its sync. */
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
const sameConnection = (a: DotLink, b: DotLink): boolean => a.room.id === b.room.id && sameIdentity(a.identity, b.identity)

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

/** What was last made of a confirmation message: see DotAdapter.looked. */
interface Look {
  version: string
  /** Its inspections of this version that failed. */
  tries: number
  /** When it is looked at again: Infinity, only once its version changes; after a failed inspection, once its wait ends. */
  nextAt: number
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
 * reconciled when the run attaches (openRequests). Stop cannot reach it (ChatGPT has Pause). While the dot is not
 * connected a message waits for the dot service's lookup to settle (setStatus): it goes once the dot connects, and is
 * refused with why once the lookup finds it off, absent or failing. Every post and answer checks that its connection is
 * still the current one after each wait, so nothing reaches a room or account the dot is no longer on.
 */
export class DotAdapter implements ProviderAdapter {
  readonly provider = 'dot' as const
  private readonly hub = new EventHub()
  private link: DotLink | null = null
  private offs: (() => void)[] = []
  /** The run on the dot's room, once one started or resumed; none once the dot is disconnected. */
  private runId: string | null = null
  private typing = false
  /** The dot's newest answer the run has heard of; undefined until the run's first look at the room. */
  private lastAnswer: DotMessage | null | undefined = undefined
  /** A new answer of the dot's was mirrored while it typed: the turn ends with it. */
  private answered = false
  /** The typing stopped and the turn waits for the answer to be mirrored (DOT_ENDING_MS). */
  private ending: unknown = null
  /** Confirmations open as requests: by message id, the request id (requestIdOf) of the one open for it. */
  private readonly opened = new Map<string, string>()
  /** Open requests whose message has been in the mirror: one gone from it since was deleted. */
  private readonly seen = new Set<string>()
  /**
   * Each confirmation message looked at, by id: its version then, and what came of it (Look), so each version is
   * inspected once, and a failed inspection again only after its wait. Kept while the room and account stay the same
   * (`lookedOn`), a reconnect included, so a sync restart does not inspect everything again; a request let go here is
   * always looked at afresh.
   */
  private readonly looked = new Map<string, Look>()
  /** The room and account `looked` is for. */
  private lookedOn: { roomId: string; identity: DotAccount } | null = null
  /** The timer for the soonest failed inspection's retry (armRetry). */
  private retryTimer: unknown = null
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
    const on = this.lookedOn
    if (!on || on.roomId !== link.room.id || !sameIdentity(on.identity, link.identity)) this.looked.clear()
    this.lookedOn = { roomId: link.room.id, identity: link.identity }
    this.link = link
    this.typing = link.sync.isTyping
    this.offs = [link.sync.on('changed', () => void this.scan()), link.sync.on('typing', (typing) => this.setTyping(typing))]
    for (const wake of [...this.waiters]) wake()
    void this.scan()
  }

  /**
   * The dot's connection stopped, for `reason`: a turn under way ends, the run on its room is let go (a room found next
   * is another run's until one attaches), and messages are refused until it connects again. Turned off or replaced
   * (another room or account), its confirmations can no longer be answered here: closed. Stopped by a failure, they stay
   * open in Orbit's store, as at quit (letGo): closing would store them as answered, and one outside the window would
   * never come back; the next attach reconciles them with ChatGPT (openRequests).
   */
  disconnect(reason: DotStopReason): void {
    if (!this.link) return this.detach()
    if (reason !== 'failed') for (const id of this.opened.values()) this.emit({ type: 'request.closed', providerRequestId: id })
    if (this.typing || this.ending !== null) this.endTurn(false)
    this.detach()
  }

  /**
   * Orbit quits: let go of the room and its run without a word, so its open confirmations stay open for the next launch
   * (which finds them again under the same request ids) and no turn is ended for it.
   */
  letGo(): void {
    this.detach()
  }

  private detach(): void {
    for (const off of this.offs) off()
    this.offs = []
    this.link = null
    this.runId = null
    this.typing = false
    this.answered = false
    this.lastAnswer = undefined
    if (this.ending !== null) this.clock.clearTimeout(this.ending)
    this.ending = null
    this.forgetConfirmations()
  }

  /**
   * Forgets the confirmations open here, and any inspection retry. Each one open is looked at afresh next time (it is
   * closed here, or taken back from Orbit's store, and its card must open again); what was looked at of the rest stays.
   */
  private forgetConfirmations(): void {
    for (const id of this.opened.keys()) this.looked.delete(id)
    this.opened.clear()
    this.seen.clear()
    if (this.retryTimer !== null) this.clock.clearTimeout(this.retryTimer)
    this.retryTimer = null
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
   * The link, once the dot is connected: while it is not, waits for it (no clock: the lookup always settles) until the
   * lookup settles without one, refused with why, or the message is stopped.
   */
  private async need(signal?: AbortSignal): Promise<DotLink> {
    while (!this.link) {
      const refused = this.refusal()
      if (refused !== null) throw new Error(refused)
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
    return this.link
  }

  /** Throws unless `link` is still the dot's connection: a post made for one replaced since goes nowhere. */
  private stillOn(link: DotLink): void {
    if (this.link !== link) throw new Error(DOT_CONNECTION_CHANGED)
  }

  private emit(e: NormalizedEvent): void {
    if (this.runId) this.hub.emit(this.runId, e)
  }

  async start(cfg: RunConfig, firstMessage: UserMessage, signal?: AbortSignal): Promise<{ nativeRef: string }> {
    const link = await this.need(signal)
    if (cfg.nativeRef && cfg.nativeRef !== link.room.id) throw new Error(DOT_OTHER_ROOM)
    await this.post(link, firstMessage, signal, firstMessage.requestId)
    // The connection may have changed while the post was out: the run follows the dot only on the room and account it
    // posted to, never a replacement (another account's dot); it is told its start either way.
    const current = this.link
    if (current && sameConnection(current, link)) this.attach(cfg.runId)
    const attached = this.runId === cfg.runId
    this.hub.emit(cfg.runId, { type: 'run.started', nativeRef: link.room.id })
    // The post is not a turn: the run is working only while the dot types.
    if (!attached || !this.typing) this.hub.emit(cfg.runId, { type: 'turn.completed' })
    return { nativeRef: link.room.id }
  }

  async send(runId: string, message: UserMessage, signal?: AbortSignal): Promise<void> {
    const link = await this.need(signal)
    if (runId !== this.runId) throw new Error(DOT_NOT_CONNECTED)
    await this.post(link, message, signal, message.requestId)
    if (this.link !== link || runId !== this.runId || this.typing) return
    // Chad spoke last: a turn waiting on the dot's answer ends now, and the answer, when it comes, is a turn of its own.
    this.endTurn(false)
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
    if (!this.runId) return false
    this.emit({ type: 'notice', message })
    return true
  }

  /**
   * Uploads the message's files to the room (side by side, their order kept), then posts it once with `requestId` as its
   * id (and idempotency token: the message's own, which Send again reuses, else a new one). One post at a time per room,
   * in the order asked: a short reply never lands before a message still uploading its files. Its connection is checked
   * after the queue and again after the uploads, and its client sends nothing once the connection ended: one replaced
   * meanwhile (DOT_CONNECTION_CHANGED) sends nothing.
   */
  private post(link: DotLink, message: UserMessage, signal?: AbortSignal, requestId: string = randomUUID()): Promise<void> {
    return this.posts(link.room.id, () => this.unlessEnded(this.postNow(link, message, requestId, signal)))
  }

  /** `work`, with its client's refusal once its connection ended said as the connection having changed. */
  private async unlessEnded<T>(work: Promise<T>): Promise<T> {
    try {
      return await work
    } catch (err) {
      throw err instanceof DotConnectionEndedError ? new Error(DOT_CONNECTION_CHANGED) : err
    }
  }

  private async postNow(link: DotLink, message: UserMessage, requestId: string, signal?: AbortSignal): Promise<void> {
    this.stillOn(link)
    assertNotStopped(signal)
    const fileIds = await Promise.all(
      message.images.map(async (file) => {
        let bytes: Buffer
        try {
          bytes = await readFile(file.path)
        } catch (err) {
          throw new Error(`An attached file could not be read: ${errorMessage(err)}`)
        }
        assertNotStopped(signal)
        const { fileId } = await link.api.upload(link.room.id, { name: isFile(file) ? file.name : basename(file.path), mime: file.mediaType, bytes })
        return fileId
      }),
    )
    this.stillOn(link)
    assertNotStopped(signal)
    const sent = await link.api.send(link.room.id, { text: message.text, fileIds, requestId })
    // Shown at once; the sync's next catch-up mirrors it too, should this write fail.
    await link.mirror.append([sent]).catch((err: unknown) => this.log(`[orbit] the dot's mirror did not take a sent message: ${errorMessage(err)}`))
  }

  /**
   * Attaches the run to the dot's room: only the dot's run on it now (currentRun); an earlier one is refused
   * (DOT_NOT_CURRENT_RUN), leaving the typing and confirmations with the run that has them.
   */
  async resume(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal): Promise<void> {
    const link = await this.need(signal)
    if (cfg.nativeRef !== link.room.id) throw new Error(DOT_OTHER_ROOM)
    const current = this.options.currentRun?.(link.room.id)
    if (current !== undefined && current !== cfg.runId) throw new Error(DOT_NOT_CURRENT_RUN)
    this.attach(cfg.runId)
  }

  /**
   * The run on the dot's room is `runId` (resumed, or found at launch): the dot's typing and confirmations go to it
   * from now. Nothing when it already is. Its requests still open in Orbit's store (openRequests) are taken as open
   * and looked at afresh, so the first look reconciles them with ChatGPT: those whose message is outside the window are
   * inspected (LEFTOVER_CONFIRMATIONS of them) and closed when settled or gone, and one whose confirmation changed is
   * replaced by the request it is now. The run before it (a new session started on the room) has the
   * confirmations it had open here closed, so none stays open on a run nothing answers for; the new run opens them.
   */
  attach(runId: string): void {
    if (this.runId === runId) return
    const before = this.runId
    if (before) for (const id of this.opened.values()) this.hub.emit(before, { type: 'request.closed', providerRequestId: id })
    this.runId = runId
    this.lastAnswer = undefined
    this.forgetConfirmations()
    for (const r of this.options.openRequests?.(runId) ?? []) {
      if (r.kind !== 'approval') continue
      const id = messageOf(r.providerRequestId)
      // One message has one request open: an older row for it (left by a close that never landed) closes.
      const earlier = this.opened.get(id)
      if (earlier !== undefined) this.emit({ type: 'request.closed', providerRequestId: earlier })
      this.opened.set(id, r.providerRequestId)
      this.looked.delete(id)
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
    const link = await this.need()
    if (answer.kind !== 'approval' || answer.decision === 'acceptForSession') throw new Error('A dot confirmation is answered with Approve or Decline')
    if (runId !== this.runId) throw new RequestGoneError(DOT_OTHER_ROOM)
    const messageId = messageOf(requestId)
    let state: DotConfirmationState
    try {
      state = await this.unlessEnded(link.api.inspectConfirmation(link.room.id, messageId))
    } catch (err) {
      throw isGone(err) ? new RequestGoneError(DOT_CONFIRMATION_GONE) : err
    }
    if (this.link !== link || this.runId !== runId) {
      // Renewed on the same room and account, with this run attached again or about to be (adopt attaches it next).
      const renewed = this.link !== link && this.link !== null && (this.runId === runId || this.runId === null) && sameConnection(this.link, link)
      if (!renewed) throw new RequestGoneError(DOT_OTHER_ROOM)
      throw this.replaced(messageId, requestId) ? new RequestGoneError(DOT_CONFIRMATION_CHANGED) : new Error(DOT_CONNECTION_CHANGED)
    }
    if (!state.canRespond) {
      this.close(messageId)
      throw new RequestGoneError(DOT_CONFIRMATION_GONE)
    }
    const now = requestIdOf(messageId, state)
    if (now !== requestId) {
      // The card showed something else: nothing is sent, and the request it is now opens in its place, marked as changed
      // (unless a look opened it already).
      this.replace(messageId, now, state, true)
      throw new RequestGoneError(DOT_CONFIRMATION_CHANGED)
    }
    if (answer.decision === 'accept' && !state.acceptContent) throw new Error(DOT_ANSWER_IN_CHATGPT)
    try {
      await this.unlessEnded(link.api.answerConfirmation(link.room.id, messageId, state.fingerprint, answer.decision, state.acceptContent))
    } catch (err) {
      // A look replaced it while the answer was out: it can never be answered again, and the change has its own card.
      throw this.replaced(messageId, requestId) ? new RequestGoneError(DOT_CONFIRMATION_CHANGED) : err
    }
    // Answered: its message changes once ChatGPT settles it, and that version is looked at again. A request a look opened
    // for it meanwhile (its content changed) was not the one answered, and stays.
    if (this.link === link && this.opened.get(messageId) === requestId) this.close(messageId)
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

  private setTyping(typing: boolean): void {
    if (this.typing === typing) return
    this.typing = typing
    if (typing) {
      this.clearEnding()
      this.answered = false
      this.emit({ type: 'turn.started' })
    } else if (this.answered) {
      this.endTurn(true)
    } else {
      // Realtime says the typing stopped before the catch-up read the answer: the turn ends once it is mirrored (scan),
      // or with none once DOT_ENDING_MS passed.
      this.ending = this.clock.setTimeout(() => {
        this.ending = null
        this.endTurn(false)
      }, DOT_ENDING_MS)
      void this.scan()
    }
  }

  private clearEnding(): void {
    if (this.ending !== null) this.clock.clearTimeout(this.ending)
    this.ending = null
  }

  private endTurn(hadFinal: boolean): void {
    this.clearEnding()
    this.answered = false
    this.emit({ type: 'turn.completed', ...(hadFinal ? { hadFinal: true as const } : {}) })
  }

  /** A new answer of the dot's is mirrored: the turn typing has it; one waiting for it ends; else it is a turn of its own. */
  private heardAnswer(): void {
    if (this.typing) this.answered = true
    else if (this.ending !== null) this.endTurn(true)
    else {
      this.emit({ type: 'turn.started' })
      this.emit({ type: 'turn.completed', hadFinal: true })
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
    { stopped: () => !this.link },
  )

  /**
   * One look: the dot's newest answer, then the confirmations to reconcile: those in the newest CONFIRMATION_WINDOW
   * messages, and those open here from further back (an earlier launch's, LEFTOVER_CONFIRMATIONS of them). A settled one
   * closes; any other version not looked at yet is inspected, except one whose failed inspection waits out its backoff.
   * Only a confirmation open here needs the mirror by message id (still mirrored? how old?).
   */
  private async scanOnce(): Promise<void> {
    const link = this.link
    const runId = this.runId
    if (!link || !runId) return
    const [messages, members] = await Promise.all([link.mirror.read(), link.mirror.members()])
    if (this.link !== link || this.runId !== runId) return
    this.noteAnswer(messages, ownerTest(members))
    const byId = this.opened.size ? new Map(messages.map((m) => [m.id, m])) : null
    const mirrored = (id: string): DotMessage | undefined => byId?.get(id)
    // A request whose message was mirrored and is gone from it now was deleted: it can no longer be answered.
    for (const id of [...this.opened.keys()]) {
      if (mirrored(id)) this.seen.add(id)
      else if (this.seen.has(id)) this.close(id)
    }
    const recent = messages.slice(-CONFIRMATION_WINDOW)
    const inWindow = new Set(recent.map((m) => m.id))
    // One in the window whose newest version carries no confirmation any more was settled in ChatGPT.
    for (const m of recent) if (m.confirmation === undefined && this.opened.has(m.id)) this.close(m.id)
    // Further back: those older than the mirror first, then in room order; past the bound, the oldest close unread.
    const leftovers = [...this.opened.keys()]
      .filter((id) => !inWindow.has(id))
      .sort((a, b) => {
        const [ma, mb] = [mirrored(a), mirrored(b)]
        return ma && mb ? byRoomOrder(ma, mb) : ma ? 1 : mb ? -1 : 0
      })
    for (const id of leftovers.splice(0, Math.max(0, leftovers.length - LEFTOVER_CONFIRMATIONS))) this.close(id)
    const looks = [...recent.filter((m) => m.confirmation !== undefined).map((m) => ({ id: m.id, m })), ...leftovers.map((id) => ({ id, m: mirrored(id) }))]
    const asking: { id: string; version: string; m: DotMessage | undefined }[] = []
    const now = this.clock.now()
    for (const { id, m } of looks) {
      const version = m ? versionOf(m) : UNMIRRORED
      const last = this.looked.get(id)
      if (last?.version === version && now < last.nextAt) continue
      this.looked.set(id, { version, tries: last?.version === version ? last.tries : 0, nextAt: Infinity })
      // Settled, or no longer answerable: closed.
      if (m && m.confirmation !== undefined && !confirmationOpen(m.confirmation)) this.close(id)
      else asking.push({ id, version, m })
    }
    const states = await mapLimited(asking, CONFIRMATION_INSPECTS, ({ id }) =>
      link.api.inspectConfirmation(link.room.id, id).then(
        (state) => ({ state }),
        (err: unknown) => ({ err }),
      ),
    )
    if (this.link !== link || this.runId !== runId) return
    asking.forEach(({ id, version, m }, i) => {
      const read = states[i]!
      if ('err' in read && !isGone(read.err)) return this.inspectFailed(id, version, read.err)
      this.looked.set(id, { version, tries: 0, nextAt: Infinity })
      if ('err' in read || !read.state.canRespond) return this.close(id)
      if (m) this.seen.add(id)
      this.replace(id, requestIdOf(id, read.state), read.state)
    })
    this.armRetry()
  }

  /** Notes the dot's newest answer; a new one since the run last looked is heard (heardAnswer). The first look only notes. */
  private noteAnswer(messages: readonly DotMessage[], isOwner: (m: DotMessage) => boolean): void {
    const answer = messages.findLast((m) => m.authorId !== '' && !isOwner(m)) ?? null
    const before = this.lastAnswer
    // Newer in room order, not merely another: the newest answer deleted leaves an older one newest, which is not new.
    const heard = before !== undefined && answer !== null && (before === null || byRoomOrder(answer, before) > 0)
    if (before === undefined || heard) this.lastAnswer = answer
    if (heard) this.heardAnswer()
  }

  /**
   * An inspection that failed (a 503, a timeout) is tried again, DOT_INSPECT_TRIES times in all, each after a longer
   * wait that every look honours (scanOnce skips it until then); once none read, the thread says so, and the message is
   * looked at again only once it changes.
   */
  private inspectFailed(id: string, version: string, err: unknown): void {
    // The look set this version's entry, keeping its earlier tries.
    const tries = (this.looked.get(id)?.tries ?? 0) + 1
    if (tries >= DOT_INSPECT_TRIES) {
      this.looked.set(id, { version, tries, nextAt: Infinity })
      this.notice(`Orbit could not read a confirmation your dot asked for: ${errorMessage(err)}`)
      return
    }
    this.looked.set(id, { version, tries, nextAt: this.clock.now() + DOT_INSPECT_RETRY_MS * 2 ** (tries - 1) })
  }

  /**
   * One timer, for the soonest retry still outstanding across every confirmation, set again after each look: a retry
   * that read (or gave up) leaves the next one armed, so each is tried in a quiet room too.
   */
  private armRetry(): void {
    if (this.retryTimer !== null) this.clock.clearTimeout(this.retryTimer)
    this.retryTimer = null
    let nextAt = Infinity
    for (const look of this.looked.values()) nextAt = Math.min(nextAt, look.nextAt)
    if (!Number.isFinite(nextAt)) return
    this.retryTimer = this.clock.setTimeout(
      () => {
        this.retryTimer = null
        return this.scan()
      },
      Math.max(0, nextAt - this.clock.now()),
    )
  }

  /**
   * Opens `requestId`, message `id`'s confirmation as `state` has it, unless it already is open. One open for it before
   * (another content, or stored by an earlier launch) closes first, and its card says it changed (DOT_CONFIRMATION_CHANGED),
   * as does one replacing a request Chad answered (`changed`).
   */
  private replace(id: string, requestId: string, state: DotConfirmationState, changed = false): void {
    if (this.opened.get(id) === requestId) return
    const prompt = promptOf(state, changed || this.opened.has(id))
    this.close(id)
    this.opened.set(id, requestId)
    this.emit({ type: 'request.opened', providerRequestId: requestId, kind: 'approval', prompt })
  }

  /** Whether another request than `requestId` is open for message `id` (a look found its content changed). */
  private replaced(id: string, requestId: string): boolean {
    const open = this.opened.get(id)
    return open !== undefined && open !== requestId
  }

  /** Closes the request open here for message `id`, if any. */
  private close(id: string): void {
    const open = this.opened.get(id)
    if (open === undefined) return
    this.opened.delete(id)
    this.emit({ type: 'request.closed', providerRequestId: open })
  }
}
