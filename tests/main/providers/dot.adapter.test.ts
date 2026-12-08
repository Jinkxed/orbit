// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CONFIRMATION_WINDOW,
  DOT_ANSWER_IN_CHATGPT,
  DOT_CANNOT_STOP,
  DOT_CONFIRMATION_CHANGED,
  DOT_CONNECTION_CHANGED,
  DOT_ENDING_MS,
  DOT_INSPECT_RETRY_MS,
  DOT_INSPECT_TRIES,
  DOT_NO_DOT,
  DOT_NOT_CONNECTED,
  DOT_NOT_CURRENT_RUN,
  DOT_OTHER_ROOM,
  DotAdapter,
  LEFTOVER_CONFIRMATIONS,
  messageOf,
  requestIdOf,
  type DotLink,
  type DotStoredRequest,
} from '../../../src/main/providers/dot/adapter'
import { DotConnectionEndedError } from '../../../src/main/providers/dot/client'
import { DotMirror } from '../../../src/main/providers/dot/mirror'
import type { DotSyncEvents } from '../../../src/main/providers/dot/sync'
import { type DotConfirmationState, DotError, type DotMessage, type DotRoom, type DotSend, type DotUpload } from '../../../src/main/providers/dot/types'
import { RequestGoneError, type NormalizedEvent, type RunConfig } from '../../../src/main/providers/types'
import { deferred } from '../../deferred'
import { waitUntil } from '../../processes'
import { handClock } from '../dot/handClock'

const ROOM: DotRoom = { id: 'room-1', dotMemberId: 'dot-member', ownerMemberId: 'owner-member' }
const ROOM2: DotRoom = { id: 'room-2', dotMemberId: 'dot-member-2', ownerMemberId: 'owner-member-2' }
const OWNER = { accountId: 'acct-1', userId: 'user-1' }
const OTHER = { accountId: 'acct-2', userId: 'user-2' }
const cfg = (over: Partial<RunConfig> = {}) => ({ runId: 'run-1', folder: '/tmp', model: 'dot', permissionProfile: 'auto', ...over }) as RunConfig
const at = (i: number) => new Date(Date.UTC(2026, 10, 1, 9, i)).toISOString()
const msg = (i: number, over: Partial<DotMessage> = {}): DotMessage => ({
  id: `m-${i}`,
  createdAt: at(i),
  authorId: i % 2 ? ROOM.dotMemberId : ROOM.ownerMemberId!,
  text: `message ${i}`,
  attachments: [],
  ...over,
})

/** A confirmation as the room carries it, pending unless said. */
const confirmation = (status = 'pending') => ({ status, params: { message: 'Send the draft to Sam?' } })
/** A confirmation's prompt as its card showed it: the state's, with its fingerprint. */
const shown = (s: DotConfirmationState) => ({
  dot: { ...(s.title ? { title: s.title } : {}), fingerprint: s.fingerprint, message: s.message, details: s.details, ...(s.acceptContent ? { acceptContent: s.acceptContent } : {}) },
})
const state = (over: Partial<DotConfirmationState> = {}): DotConfirmationState => ({
  fingerprint: 'fp-1',
  canRespond: true,
  title: 'Send email',
  message: 'Send the draft to Sam?',
  details: [{ label: 'To', value: 'sam@example.com' }],
  acceptContent: { confirmed: true },
  ...over,
})

/** ChatGPT's dot endpoints as the adapter uses them, recording every call; nothing leaves the test. */
class FakeApi {
  sends: { roomId: string; message: DotSend }[] = []
  uploads: { roomId: string; file: DotUpload }[] = []
  inspects: string[] = []
  answers: { messageId: string; fingerprint: string; decision: string; content: unknown }[] = []
  states = new Map<string, DotConfirmationState>()
  sendFails: Error | null = null
  answerFails: Error | null = null
  uploadFails: Error | null = null
  /** Inspections that fail before they answer, by message id: how many more times each fails. */
  inspectFails = new Map<string, number>()
  /** Posts held until it settles, and how many posts were made (held or not). */
  sendGate: Promise<void> | null = null
  sending = 0
  async send(roomId: string, message: DotSend): Promise<DotMessage> {
    this.sending++
    await this.sendGate
    if (this.sendFails) throw this.sendFails
    this.sends.push({ roomId, message })
    return { id: `sent-${this.sends.length}`, createdAt: at(100 + this.sends.length), authorId: ROOM.ownerMemberId!, text: message.text, attachments: [], requestId: message.requestId }
  }
  /** Uploads held until their promise settles, by file name. */
  uploadGates = new Map<string, Promise<void>>()
  async upload(roomId: string, file: DotUpload): Promise<{ fileId: string }> {
    this.uploads.push({ roomId, file })
    await this.uploadGates.get(file.name)
    if (this.uploadFails) throw this.uploadFails
    return { fileId: `file-${file.name}` }
  }
  /** Inspections held until their promise settles, by message id. */
  inspectGates = new Map<string, Promise<void>>()
  async inspectConfirmation(_roomId: string, messageId: string): Promise<DotConfirmationState> {
    this.inspects.push(messageId)
    await this.inspectGates.get(messageId)
    const fails = this.inspectFails.get(messageId) ?? 0
    if (fails > 0) {
      this.inspectFails.set(messageId, fails - 1)
      throw new Error('GET elicitation: HTTP 503')
    }
    const s = this.states.get(messageId)
    if (!s) throw new DotError('GET elicitation', 'Not Found', 404)
    return s
  }
  async answerConfirmation(_roomId: string, messageId: string, fingerprint: string, decision: 'accept' | 'decline', content?: unknown): Promise<void> {
    this.answers.push({ messageId, fingerprint, decision, content })
    if (this.answerFails) throw this.answerFails
  }
}

/** The sync as the adapter listens to it: tests say when the mirror changed and when the dot types. */
class FakeSync {
  isTyping = false
  private listeners = new Map<keyof DotSyncEvents, Set<(...args: never[]) => void>>()
  on<K extends keyof DotSyncEvents>(event: K, cb: DotSyncEvents[K]): () => void {
    const set = this.listeners.get(event) ?? new Set()
    this.listeners.set(event, set)
    set.add(cb)
    return () => set.delete(cb)
  }
  emit<K extends keyof DotSyncEvents>(event: K, ...args: Parameters<DotSyncEvents[K]>): void {
    for (const cb of this.listeners.get(event) ?? []) (cb as (...a: Parameters<DotSyncEvents[K]>) => void)(...args)
  }
  count(event: keyof DotSyncEvents): number {
    return this.listeners.get(event)?.size ?? 0
  }
}

let root: string
let api: FakeApi
let sync: FakeSync
let mirror: DotMirror
let dot: DotAdapter
let events: { runId: string; e: NormalizedEvent }[]
let hand: ReturnType<typeof handClock>
let logged: string[]

const link = (): DotLink => ({ api, identity: OWNER, room: ROOM, sync, mirror })
const ofType = <T extends NormalizedEvent['type']>(type: T) => events.filter((x) => x.e.type === type).map((x) => x.e as Extract<NormalizedEvent, { type: T }>)
/** The request id of message `id`'s confirmation as `s` has it. */
const rid = (id: string, s: DotConfirmationState = state()) => requestIdOf(id, s)
/** The messages the requests opened or closed are for. */
const msgsOf = (type: 'request.opened' | 'request.closed') => ofType(type).map((e) => messageOf(e.providerRequestId))

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'orbit-dot-adapter-'))
  api = new FakeApi()
  sync = new FakeSync()
  mirror = new DotMirror(root, ROOM.id)
  await mirror.markMembers(ROOM)
  hand = handClock()
  logged = []
  dot = new DotAdapter({ dataRoot: root, log: (m) => logged.push(m), clock: hand.clock })
  // Not connected, a message is refused at once here (the dot is off); the wait for a connection has its own tests.
  dot.setStatus({ state: 'off' })
  events = []
  dot.onEvent((runId, e) => events.push({ runId, e }))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('the dot adapter, not connected', () => {
  it('refuses every message, resume and answer with why, and says Stop cannot reach the dot', async () => {
    await expect(dot.start(cfg(), { text: 'Hi', images: [] })).rejects.toThrow(DOT_NOT_CONNECTED)
    await expect(dot.send('run-1', { text: 'Hi', images: [] })).rejects.toThrow(DOT_NOT_CONNECTED)
    await expect(dot.resume({ ...cfg(), nativeRef: ROOM.id })).rejects.toThrow(DOT_NOT_CONNECTED)
    await expect(dot.answer('run-1', 'm-1', { kind: 'approval', decision: 'accept' })).rejects.toThrow(DOT_NOT_CONNECTED)
    expect(await dot.interrupt()).toBe(DOT_CANNOT_STOP)
    await expect(dot.stop()).resolves.toBeUndefined()
    expect(api.sends).toEqual([])
  })
})

describe('the dot adapter, connected', () => {
  beforeEach(() => dot.connect(link()))

  it('starts by posting the first message into the room: the room is the native ref, and the post is no turn', async () => {
    const { nativeRef } = await dot.start(cfg(), { text: 'Plan my week', images: [] })
    expect(nativeRef).toBe(ROOM.id)
    expect(api.sends).toHaveLength(1)
    expect(api.sends[0]).toMatchObject({ roomId: ROOM.id, message: { text: 'Plan my week', fileIds: [] } })
    expect(events.map((x) => [x.runId, x.e.type])).toEqual([
      ['run-1', 'run.started'],
      ['run-1', 'turn.completed'],
    ])
    expect(ofType('run.started')[0]!.nativeRef).toBe(ROOM.id)
    // The sent message shows at once: the mirror has it before the sync reads it back.
    expect((await mirror.read()).map((m) => m.text)).toEqual(['Plan my week'])
  })

  it('gives every post a request id of its own, which the client also sends as its idempotency token', async () => {
    await dot.start(cfg(), { text: 'one', images: [] })
    await dot.send('run-1', { text: 'two', images: [] })
    const ids = api.sends.map((s) => s.message.requestId)
    expect(ids).toHaveLength(2)
    for (const id of ids) expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(new Set(ids).size).toBe(2)
  })

  it('uploads attached files first, by name (an image by its saved file name), then posts with their ids', async () => {
    const pdf = join(root, 'a1b2.pdf')
    const png = join(root, 'c3d4.png')
    writeFileSync(pdf, 'PDF bytes')
    writeFileSync(png, 'PNG bytes')
    // The first upload finishes last: the files still go in the message's order.
    const first = deferred()
    api.uploadGates.set('Agenda.pdf', first.promise)
    const started = dot.start(cfg(), {
      text: 'See attached',
      images: [
        { path: pdf, mediaType: 'application/pdf', name: 'Agenda.pdf' },
        { path: png, mediaType: 'image/png' },
      ],
    })
    // Side by side: both are uploading before the first is done.
    await waitUntil(() => expect(api.uploads).toHaveLength(2))
    first.resolve()
    await started
    const uploaded = api.uploads.map((u) => [u.roomId, u.file.name, u.file.mime, Buffer.from(u.file.bytes).toString()])
    expect(uploaded.sort()).toEqual([
      [ROOM.id, 'Agenda.pdf', 'application/pdf', 'PDF bytes'],
      [ROOM.id, 'c3d4.png', 'image/png', 'PNG bytes'],
    ])
    expect(api.sends[0]!.message.fileIds).toEqual(['file-Agenda.pdf', 'file-c3d4.png'])
  })

  it('posts nothing when an attached file cannot be read', async () => {
    await expect(dot.start(cfg(), { text: 'x', images: [{ path: join(root, 'gone.pdf'), mediaType: 'application/pdf', name: 'gone.pdf' }] })).rejects.toThrow(
      'An attached file could not be read',
    )
    expect(api.sends).toEqual([])
  })

  it('posts nothing once the send was stopped', async () => {
    const stop = new AbortController()
    stop.abort()
    await expect(dot.start(cfg(), { text: 'x', images: [] }, stop.signal)).rejects.toThrow('Stopping')
    expect(api.sends).toEqual([])
  })

  it('refuses a send to a run it is not attached to, and a resume of another room', async () => {
    await expect(dot.send('run-9', { text: 'x', images: [] })).rejects.toThrow(DOT_NOT_CONNECTED)
    await expect(dot.resume({ ...cfg(), nativeRef: 'room-old' })).rejects.toThrow(DOT_OTHER_ROOM)
    expect(api.sends).toEqual([])
  })

  it('resumes idempotently: the run is attached once, and sends go to it', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await dot.send('run-1', { text: 'again', images: [] })
    expect(api.sends.map((s) => s.message.text)).toEqual(['again'])
    expect(events.map((x) => [x.runId, x.e.type])).toEqual([['run-1', 'turn.completed']])
  })

  it('makes the dot typing the run turn: it ends with an answer once the answer is mirrored, which comes after the typing stops', async () => {
    await mirror.append([msg(0)])
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    sync.emit('typing', true)
    sync.emit('typing', true)
    // Realtime says the typing stopped before the catch-up has read the answer: no end yet, with or without one.
    sync.emit('typing', false)
    await waitUntil(() => expect(hand.pending()).toBe(1))
    expect(events.map((x) => x.e.type)).toEqual(['turn.started'])
    await mirror.append([msg(1, { text: 'Booked' })])
    sync.emit('changed')
    await waitUntil(() => expect(ofType('turn.completed')).toEqual([{ type: 'turn.completed', hadFinal: true }]))
    expect(events.map((x) => x.e.type)).toEqual(['turn.started', 'turn.completed'])
    expect(hand.pending()).toBe(0)
  })

  it('ends the turn with an answer at once when the answer was mirrored while the dot typed', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    sync.emit('typing', true)
    await mirror.append([msg(0), msg(1, { text: 'Booked', confirmation: confirmation() })])
    api.states.set('m-1', state())
    sync.emit('changed')
    // Mirrored mid-turn (its request opens in the same look), the answer is no turn of its own: the typing still runs it.
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
    expect(ofType('turn.completed')).toEqual([])
    sync.emit('typing', false)
    expect(ofType('turn.completed')).toEqual([{ type: 'turn.completed', hadFinal: true }])
    expect(ofType('turn.started')).toHaveLength(1)
  })

  it('completes a turn with no answer once none of the dot comes within the wait, and an older answer is none', async () => {
    await mirror.append([msg(0), msg(1, { text: 'An earlier answer' }), msg(2)])
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    sync.emit('typing', true)
    sync.emit('typing', false)
    await waitUntil(() => expect(hand.pending()).toBe(1))
    expect(ofType('turn.completed')).toEqual([])
    await hand.advance(DOT_ENDING_MS)
    expect(ofType('turn.completed')).toEqual([{ type: 'turn.completed' }])
  })

  it('after a post, an answer the dot gave before it is not this turn answer', async () => {
    await mirror.append([msg(0), msg(1, { text: 'Earlier' })])
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await dot.send('run-1', { text: 'more', images: [] })
    sync.emit('typing', true)
    sync.emit('typing', false)
    await waitUntil(() => expect(hand.pending()).toBe(1))
    await hand.advance(DOT_ENDING_MS)
    expect(ofType('turn.completed')).toEqual([{ type: 'turn.completed' }, { type: 'turn.completed' }])
  })

  it('while polling (no typing heard), a new answer of the dot mirrored is a turn with an answer, once', async () => {
    await mirror.append([msg(0, { confirmation: confirmation() })])
    api.states.set('m-0', state())
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    // The first look at the room has been: what it held then is no new answer.
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
    const turns = () => events.filter((x) => x.e.type.startsWith('turn.')).map((x) => x.e)
    expect(turns()).toEqual([])
    await mirror.append([msg(1, { text: 'Done while you were away' })])
    sync.emit('changed')
    await waitUntil(() => expect(turns()).toEqual([{ type: 'turn.started' }, { type: 'turn.completed', hadFinal: true }]))
    // The same answer read again (an edit) is no new turn: the look that read it opens the request after it.
    await mirror.append([msg(1, { text: 'Done, edited', updatedAt: at(70) }), msg(2, { confirmation: confirmation() })])
    api.states.set('m-2', state())
    sync.emit('changed')
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(2))
    expect(turns()).toHaveLength(2)
  })

  it('leaves the run working after a post while the dot is typing, until it stops and its answer comes', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    sync.emit('typing', true)
    await dot.send('run-1', { text: 'more', images: [] })
    expect(ofType('turn.completed')).toEqual([])
    sync.emit('typing', false)
    await mirror.append([msg(1, { text: 'Sure' })])
    sync.emit('changed')
    await waitUntil(() => expect(ofType('turn.completed')).toEqual([{ type: 'turn.completed', hadFinal: true }]))
  })

  it('opens an approval for a confirmation that can still be answered, with its title, message, rows and Approve content', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
    expect(ofType('request.opened')[0]).toEqual({
      type: 'request.opened',
      providerRequestId: rid('m-1'),
      kind: 'approval',
      prompt: {
        dot: { title: 'Send email', message: 'Send the draft to Sam?', details: [{ label: 'To', value: 'sam@example.com' }], fingerprint: 'fp-1', acceptContent: { confirmed: true } },
      },
    })
    // The same version is inspected once: the next look inspects only what is new.
    await mirror.append([msg(3, { confirmation: confirmation() })])
    api.states.set('m-3', state({ canRespond: false }))
    sync.emit('changed')
    await waitUntil(() => expect(api.inspects).toContain('m-3'))
    expect(api.inspects).toEqual(['m-1', 'm-3'])
  })

  it('inspects several confirmations side by side, at most four at once, and opens them in room order', async () => {
    const ids = [1, 3, 5, 7, 9, 11]
    await mirror.append(ids.map((i) => msg(i, { confirmation: confirmation() })))
    const held = deferred()
    for (const i of ids) {
      api.states.set(`m-${i}`, state())
      api.inspectGates.set(`m-${i}`, held.promise)
    }
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(api.inspects).toHaveLength(4))
    held.resolve()
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(ids.length))
    expect(msgsOf('request.opened')).toEqual(ids.map((i) => `m-${i}`))
  })

  it('closes it once the room shows it settled, and never opens one ChatGPT no longer takes', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() }), msg(3, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    api.states.set('m-3', state({ canRespond: false }))
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(api.inspects.sort()).toEqual(['m-1', 'm-3']))
    expect(msgsOf('request.opened')).toEqual(['m-1'])
    expect(ofType('request.closed')).toEqual([])
    await mirror.append([msg(1, { confirmation: confirmation('accepted'), updatedAt: at(50) })])
    sync.emit('changed')
    await waitUntil(() => expect(ofType('request.closed')).toEqual([{ type: 'request.closed', providerRequestId: rid('m-1') }]))
    // A settled confirmation is never inspected.
    expect(api.inspects.sort()).toEqual(['m-1', 'm-3'])
  })

  it('closes a request whose message was deleted', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
    await mirror.append([msg(1, { confirmation: confirmation(), deleted: true, updatedAt: at(60) })])
    sync.emit('changed')
    await waitUntil(() => expect(msgsOf('request.closed')).toEqual(['m-1']))
  })

  it('looks only at the newest messages for confirmations', async () => {
    const newest = 1 + CONFIRMATION_WINDOW
    await mirror.append([
      msg(1, { confirmation: confirmation() }),
      ...Array.from({ length: CONFIRMATION_WINDOW - 1 }, (_, i) => msg(2 + i)),
      msg(newest, { confirmation: confirmation() }),
    ])
    api.states.set(`m-${newest}`, state())
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
    expect(api.inspects).toEqual([`m-${newest}`])
  })

  it('answers a confirmation once with its fingerprint and Approve content, and never again by itself', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    api.states.set('m-1', state())
    await dot.answer('run-1', rid('m-1'), { kind: 'approval', decision: 'accept' })
    expect(api.answers).toEqual([{ messageId: 'm-1', fingerprint: 'fp-1', decision: 'accept', content: { confirmed: true } }])
    api.answerFails = new Error('POST elicitation/response: HTTP 500')
    await expect(dot.answer('run-1', rid('m-1'), { kind: 'approval', decision: 'decline' })).rejects.toThrow('HTTP 500')
    // The failed answer is not retried.
    expect(api.answers).toHaveLength(2)
    expect(api.answers[1]).toMatchObject({ decision: 'decline' })
  })

  it('refuses Approve on a confirmation a yes does not answer, and sends nothing', async () => {
    const { acceptContent: _, ...asks } = state()
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    api.states.set('m-1', asks)
    await expect(dot.answer('run-1', rid('m-1', asks), { kind: 'approval', decision: 'accept' })).rejects.toThrow(DOT_ANSWER_IN_CHATGPT)
    expect(api.answers).toEqual([])
    // Decline still answers it.
    await dot.answer('run-1', rid('m-1', asks), { kind: 'approval', decision: 'decline' })
    expect(api.answers).toMatchObject([{ decision: 'decline' }])
  })

  it('reads a confirmation ChatGPT no longer takes as gone, and refuses answers it never offers', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    api.states.set('m-1', state({ canRespond: false }))
    await expect(dot.answer('run-1', rid('m-1'), { kind: 'approval', decision: 'accept' })).rejects.toBeInstanceOf(RequestGoneError)
    await expect(dot.answer('run-1', rid('m-1'), { kind: 'approval', decision: 'acceptForSession' })).rejects.toThrow('Approve or Decline')
    await expect(dot.answer('run-1', rid('m-1'), { kind: 'question', answers: {} })).rejects.toThrow('Approve or Decline')
    expect(api.answers).toEqual([])
  })

  it('on disconnect closes what is open, ends a turn under way, stops listening, and refuses sends again', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
    sync.emit('typing', true)
    dot.disconnect('off')
    expect(ofType('request.closed')).toEqual([{ type: 'request.closed', providerRequestId: rid('m-1') }])
    expect(events.at(-1)!.e.type).toBe('turn.completed')
    expect(sync.count('changed') + sync.count('typing')).toBe(0)
    await expect(dot.send('run-1', { text: 'x', images: [] })).rejects.toThrow(DOT_NOT_CONNECTED)
  })
})

describe('the dot adapter, review fixes', () => {
  beforeEach(() => dot.connect(link()))

  it('keeps what it looked at across a reconnect to the same room and account, inspecting again only what was open; another account looks at all', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() }), msg(2, { confirmation: confirmation() })])
    api.states.set('m-1', state({ canRespond: false }))
    api.states.set('m-2', state())
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
    expect([...api.inspects].sort()).toEqual(['m-1', 'm-2'])
    // The sync restarts on the same room and account: the card closed with the old connection opens again, and the
    // confirmation ChatGPT no longer takes is not asked about again.
    dot.connect(link())
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(2))
    expect(api.inspects.slice(2)).toEqual(['m-2'])
    // Another account: everything is looked at again.
    dot.connect({ ...link(), identity: OTHER })
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(3))
    expect([...api.inspects.slice(3)].sort()).toEqual(['m-1', 'm-2'])
  })

  it('refuses as gone an answer to a confirmation that changed since its card: posts nothing, and opens the change as another request', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
    const card = ofType('request.opened')[0]!.providerRequestId
    expect(card).toBe(rid('m-1'))
    // ChatGPT changed what it asks (a new recipient) before Chad pressed Approve on what he saw.
    const next = state({ fingerprint: 'fp-2', details: [{ label: 'To', value: 'pat@example.com' }] })
    api.states.set('m-1', next)
    const refused = dot.answer('run-1', card, { kind: 'approval', decision: 'accept' })
    await expect(refused).rejects.toBeInstanceOf(RequestGoneError)
    await expect(refused).rejects.toThrow(DOT_CONFIRMATION_CHANGED)
    expect(api.answers).toEqual([])
    // The card's request closes and the change opens as another request, marked as changed.
    expect(events.slice(-2).map((x) => x.e)).toEqual([
      { type: 'request.closed', providerRequestId: card },
      { type: 'request.opened', providerRequestId: rid('m-1', next), kind: 'approval', prompt: { dot: { title: 'Send email', ...shown(next).dot, changed: true } } },
    ])
    expect(rid('m-1', next)).not.toBe(card)
    // Approve on the new request answers it, with its fingerprint.
    await dot.answer('run-1', rid('m-1', next), { kind: 'approval', decision: 'accept' })
    expect(api.answers).toEqual([{ messageId: 'm-1', fingerprint: 'fp-2', decision: 'accept', content: { confirmed: true } }])
  })

  it('gives a confirmation whose words changed under the same fingerprint another request, so a click on the old words is refused', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
    const before = ofType('request.opened')[0]!.providerRequestId
    // ChatGPT rewrites the question under the same fingerprint; the room's message changes, and the request is replaced.
    api.states.set('m-1', state({ message: 'Send the draft to Sam and Pat?' }))
    await mirror.append([msg(1, { confirmation: confirmation(), updatedAt: at(50) })])
    sync.emit('changed')
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(2))
    const after = ofType('request.opened')[1]!.providerRequestId
    expect(after).not.toBe(before)
    expect(ofType('request.closed')).toEqual([{ type: 'request.closed', providerRequestId: before }])
    // And the adapter itself refuses the old words, sending nothing.
    await expect(dot.answer('run-1', before, { kind: 'approval', decision: 'accept' })).rejects.toThrow(DOT_CONFIRMATION_CHANGED)
    expect(api.answers).toEqual([])
    // Changed back to what was shown first, it is the first request again: the request is the words, nothing else.
    expect(rid('m-1', state())).toBe(before)
  })

  it('posts a message with the request id it carries (as its id and idempotency token), so Send again posts once', async () => {
    const started = await dot.start(cfg(), { text: 'first', images: [], requestId: 'req-start' })
    expect(started).toEqual({ nativeRef: ROOM.id })
    await dot.send('run-1', { text: 'again', images: [], requestId: 'req-9' })
    await dot.send('run-1', { text: 'again', images: [], requestId: 'req-9' })
    expect(api.sends.map((s) => s.message.requestId)).toEqual(['req-start', 'req-9', 'req-9'])
  })

  it('a look that replaces an open request marks the new card as changed', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
    expect(ofType('request.opened')[0]!.prompt).toEqual(shown(state()))
    const next = state({ details: [{ label: 'To', value: 'pat@example.com' }] })
    api.states.set('m-1', next)
    await mirror.append([msg(1, { confirmation: confirmation(), updatedAt: at(50) })])
    sync.emit('changed')
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(2))
    expect(ofType('request.opened')[1]).toEqual({ type: 'request.opened', providerRequestId: rid('m-1', next), kind: 'approval', prompt: { dot: { ...shown(next).dot, changed: true } } })
  })

  /**
   * Answers the first card of m-1 while a look opens its changed content as another request: the answer's POST waits
   * until the change is open. What the answer came to, and the events after the POST settled.
   */
  const answerWhileReplaced = async () => {
    await mirror.append([msg(1, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
    const posted = deferred()
    let reached = false
    const post = api.answerConfirmation.bind(api)
    api.answerConfirmation = async (...args) => {
      reached = true
      await posted.promise
      return post(...args)
    }
    const answering = dot.answer('run-1', rid('m-1'), { kind: 'approval', decision: 'accept' })
    await waitUntil(() => expect(reached).toBe(true))
    const next = state({ details: [{ label: 'To', value: 'pat@example.com' }] })
    api.states.set('m-1', next)
    await mirror.append([msg(1, { confirmation: confirmation(), updatedAt: at(50) })])
    sync.emit('changed')
    await waitUntil(() => expect(ofType('request.opened').at(-1)!.providerRequestId).toBe(rid('m-1', next)))
    const before = events.length
    posted.resolve()
    const outcome = await answering.then(
      () => null,
      (e: unknown) => e,
    )
    return { outcome, after: events.slice(before).map((x) => x.e) }
  }

  it('an answer sent while a look replaced its request leaves the change open: only the request answered closes', async () => {
    expect(await answerWhileReplaced()).toEqual({ outcome: null, after: [] })
    expect(api.answers).toMatchObject([{ messageId: 'm-1', fingerprint: 'fp-1', decision: 'accept' }])
  })

  it('an answer that fails after a look replaced its request is gone, so it is expired, never reopened beside the change', async () => {
    api.answerFails = new Error('POST elicitation/response: HTTP 500')
    const { outcome, after } = await answerWhileReplaced()
    expect(outcome).toBeInstanceOf(RequestGoneError)
    expect((outcome as Error).message).toBe(DOT_CONFIRMATION_CHANGED)
    expect(after).toEqual([])
  })

  it('a click on a card a look already replaced leaves the new request as it is, and closes it once ChatGPT no longer takes it', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
    // The confirmation changes and a look opens it as another request while the first card is still on screen.
    const next = state({ details: [{ label: 'To', value: 'pat@example.com' }] })
    api.states.set('m-1', next)
    await mirror.append([msg(1, { confirmation: confirmation(), updatedAt: at(50) })])
    sync.emit('changed')
    await waitUntil(() => expect(ofType('request.opened').map((e) => e.providerRequestId)).toEqual([rid('m-1'), rid('m-1', next)]))
    const before = events.length
    // A click on the first card: refused, and the request already open for the change is neither closed nor reopened.
    await expect(dot.answer('run-1', rid('m-1'), { kind: 'approval', decision: 'accept' })).rejects.toThrow(DOT_CONFIRMATION_CHANGED)
    expect(events.slice(before)).toEqual([])
    // Settled in ChatGPT by the time of another click on the first card: the open request closes too, never left open.
    api.states.set('m-1', { ...next, canRespond: false })
    await expect(dot.answer('run-1', rid('m-1'), { kind: 'approval', decision: 'accept' })).rejects.toBeInstanceOf(RequestGoneError)
    expect(events.slice(before).map((x) => x.e)).toEqual([{ type: 'request.closed', providerRequestId: rid('m-1', next) }])
    expect(api.answers).toEqual([])
  })

  it('refuses an answer to a request id that names no content (a bare message id)', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    api.states.set('m-1', state())
    await expect(dot.answer('run-1', 'm-1', { kind: 'approval', decision: 'decline' })).rejects.toThrow(DOT_CONFIRMATION_CHANGED)
    expect(api.answers).toEqual([])
  })

  it('tries a confirmation whose inspection failed again, bounded, and says so in the thread only once it gives up', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() }), msg(3, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    api.states.set('m-3', state())
    // m-1 fails once then reads; m-3 never reads.
    api.inspectFails.set('m-1', 1)
    api.inspectFails.set('m-3', 99)
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(hand.pending()).toBe(1))
    expect(api.inspects.sort()).toEqual(['m-1', 'm-3'])
    expect(ofType('notice')).toEqual([])
    let wait = DOT_INSPECT_RETRY_MS
    for (let tried = 1; tried < DOT_INSPECT_TRIES; tried++) {
      await hand.advance(wait)
      wait *= 2
      await waitUntil(() => expect(api.inspects.filter((id) => id === 'm-3')).toHaveLength(tried + 1))
      if (tried + 1 < DOT_INSPECT_TRIES) await waitUntil(() => expect(hand.pending()).toBe(1))
    }
    await waitUntil(() => expect(ofType('notice')).toHaveLength(1))
    expect(ofType('notice')[0]!.message).toContain('could not read a confirmation')
    expect(msgsOf('request.opened')).toEqual(['m-1'])
    expect(api.inspects.filter((id) => id === 'm-1')).toHaveLength(2)
    // Given up: no more tries until the message changes; the answer itself is never tried again by itself.
    expect(hand.pending()).toBe(0)
  })

  it('hands nothing of a new room to the run on the old room once it is disconnected', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    dot.disconnect('off')
    const before = events.length
    const other = new FakeSync()
    const room2 = { id: 'room-2', dotMemberId: 'dot-member', ownerMemberId: 'owner-member' }
    dot.connect({ api, identity: OWNER, room: room2, sync: other, mirror: new DotMirror(root, room2.id) })
    other.emit('typing', true)
    other.emit('typing', false)
    await expect(dot.send('run-1', { text: 'x', images: [] })).rejects.toThrow(DOT_NOT_CONNECTED)
    expect(events.slice(before)).toEqual([])
  })

  it('posts a message with a large file and a short reply after it in the order they were sent', async () => {
    const pdf = join(root, 'big.pdf')
    writeFileSync(pdf, 'PDF bytes')
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    const upload = deferred()
    api.uploadGates.set('Big.pdf', upload.promise)
    const first = dot.send('run-1', { text: 'the deck', images: [{ path: pdf, mediaType: 'application/pdf', name: 'Big.pdf' }] })
    const second = dot.send('run-1', { text: 'ok?', images: [] })
    await waitUntil(() => expect(api.uploads).toHaveLength(1))
    // The reply waits behind the upload (one post at a time per room): nothing posts before the first message does.
    expect(api.sending).toBe(0)
    upload.resolve()
    await Promise.all([first, second])
    expect(api.sends.map((s) => s.message.text)).toEqual(['the deck', 'ok?'])
  })

  it('sends a text with the request id it is given, every time (a retried update posts once)', async () => {
    await dot.postText('Update', 'req-7')
    await dot.postText('Update', 'req-7')
    expect(api.sends.map((s) => s.message.requestId)).toEqual(['req-7', 'req-7'])
  })

  it('a failed send rejects, and mirrors nothing', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    api.sendFails = new Error('POST messages: HTTP 500')
    await expect(dot.send('run-1', { text: 'x', images: [] })).rejects.toThrow('HTTP 500')
    expect(await mirror.read()).toEqual([])
    expect(ofType('turn.completed')).toEqual([])
  })

  it('a failed upload posts nothing', async () => {
    const pdf = join(root, 'a.pdf')
    writeFileSync(pdf, 'PDF')
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    api.uploadFails = new Error('POST files: HTTP 413')
    await expect(dot.send('run-1', { text: 'x', images: [{ path: pdf, mediaType: 'application/pdf', name: 'a.pdf' }] })).rejects.toThrow('HTTP 413')
    expect(api.sends).toEqual([])
  })

  it('a good send whose mirror write fails is logged, not thrown', async () => {
    const broken = { read: () => mirror.read(), members: () => mirror.members(), append: async () => Promise.reject(new Error('disk full')) }
    dot.connect({ api, identity: OWNER, room: ROOM, sync, mirror: broken })
    dot.attach('run-1')
    await expect(dot.send('run-1', { text: 'x', images: [] })).resolves.toBeUndefined()
    expect(api.sends).toHaveLength(1)
    expect(logged.some((m) => m.includes('disk full'))).toBe(true)
  })

  it('says each notice in the thread while a run is on the room (whoever says it decides how often), and none without one', async () => {
    expect(dot.notice('Tasks could not be read')).toBe(false)
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    expect(dot.notice('Tasks could not be read')).toBe(true)
    dot.notice('Tasks could not be read')
    dot.notice('Updates could not be sent')
    expect(ofType('notice').map((e) => e.message)).toEqual(['Tasks could not be read', 'Tasks could not be read', 'Updates could not be sent'])
  })

  it('lets go at quit without closing what is open or ending a turn', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
    sync.emit('typing', true)
    const before = events.length
    dot.letGo()
    dot.disconnect('off')
    expect(events.slice(before)).toEqual([])
    expect(sync.count('changed') + sync.count('typing')).toBe(0)
  })
})

describe('the dot adapter, before it connects', () => {
  const waiting = () => new DotAdapter({ dataRoot: root, log: () => {}, clock: hand.clock })

  it('holds a message while the dot is looked for, with no timer, and sends it once the dot connects', async () => {
    const early = waiting()
    const sent = early.resume({ ...cfg(), nativeRef: ROOM.id }).then(() => early.send('run-1', { text: 'hi', images: [] }))
    early.setStatus({ state: 'looking' })
    // No clock decides: no timer is set, and a minute on nothing has gone (there is nowhere to send it yet).
    expect(hand.pending()).toBe(0)
    await hand.advance(60_000)
    expect(api.sending).toBe(0)
    // It was still waiting, not refused: once the dot connects, it goes (a refusal would reject here).
    early.connect(link())
    await sent
    expect(api.sends.map((s) => s.message.text)).toEqual(['hi'])
  })

  it('refuses a waiting message at once with why when the lookup settles without a dot', async () => {
    const none = waiting()
    const refused = none.send('run-1', { text: 'never', images: [] })
    none.setStatus({ state: 'looking' })
    none.setStatus({ state: 'none' })
    await expect(refused).rejects.toThrow(DOT_NO_DOT)
    // Settled, a new message is refused without waiting.
    await expect(none.postText('update')).rejects.toThrow(DOT_NO_DOT)
    const failed = waiting()
    const both = [failed.send('run-1', { text: 'a', images: [] }), failed.answer('run-1', 'm-1', { kind: 'approval', decision: 'decline' })]
    failed.setStatus({ state: 'error', error: 'ChatGPT is down' })
    for (const p of both) await expect(p).rejects.toThrow('ChatGPT is down')
    const off = waiting()
    const offSend = off.start(cfg(), { text: 'b', images: [] })
    off.setStatus({ state: 'off' })
    await expect(offSend).rejects.toThrow(DOT_NOT_CONNECTED)
    expect(api.sends).toEqual([])
  })

  it('ends the wait when the message is stopped', async () => {
    const early = waiting()
    const stop = new AbortController()
    const sent = early.start(cfg(), { text: 'x', images: [] }, stop.signal)
    stop.abort()
    await expect(sent).rejects.toThrow('Stopping')
    early.connect(link())
    expect(api.sends).toEqual([])
  })
})

describe('the dot adapter across a connection change', () => {
  beforeEach(() => dot.connect(link()))

  it('sends nothing of a post that waited in the queue or uploaded while the connection changed, to either room', async () => {
    const pdf = join(root, 'big.pdf')
    writeFileSync(pdf, 'PDF bytes')
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    const upload = deferred()
    api.uploadGates.set('Big.pdf', upload.promise)
    const uploading = dot.send('run-1', { text: 'the deck', images: [{ path: pdf, mediaType: 'application/pdf', name: 'Big.pdf' }] })
    const queued = dot.send('run-1', { text: 'ok?', images: [] })
    await waitUntil(() => expect(api.uploads).toHaveLength(1))
    // Codex was signed in to another account: the service connects that account's dot.
    const otherApi = new FakeApi()
    dot.connect({ api: otherApi, identity: OTHER, room: ROOM2, sync: new FakeSync(), mirror: new DotMirror(root, ROOM2.id) })
    upload.resolve()
    await expect(uploading).rejects.toThrow(DOT_CONNECTION_CHANGED)
    await expect(queued).rejects.toThrow(DOT_CONNECTION_CHANGED)
    expect(api.sends).toEqual([])
    expect(otherApi.sends).toEqual([])
    expect(otherApi.uploads).toEqual([])
  })

  it('attaches no run to a replacement room when a start answers after the connection changed', async () => {
    const posted = deferred()
    api.sendGate = posted.promise
    const started = dot.start(cfg(), { text: 'Plan my week', images: [] })
    await waitUntil(() => expect(api.sending).toBe(1))
    const otherSync = new FakeSync()
    dot.connect({ api: new FakeApi(), identity: OTHER, room: ROOM2, sync: otherSync, mirror: new DotMirror(root, ROOM2.id) })
    posted.resolve()
    // It posted to the room it was started on: that is its native ref, and its run is told so.
    expect(await started).toEqual({ nativeRef: ROOM.id })
    expect(api.sends).toHaveLength(1)
    expect(ofType('run.started')).toEqual([{ type: 'run.started', nativeRef: ROOM.id }])
    // The new room's dot is not the run's: its typing reaches nothing, and the run cannot send into it.
    const before = events.length
    otherSync.emit('typing', true)
    expect(events.slice(before)).toEqual([])
    await expect(dot.send('run-1', { text: 'x', images: [] })).rejects.toThrow(DOT_NOT_CONNECTED)
  })

  it('still attaches the run when the connection was renewed on the same room and account', async () => {
    const posted = deferred()
    api.sendGate = posted.promise
    const started = dot.start(cfg(), { text: 'Plan my week', images: [] })
    await waitUntil(() => expect(api.sending).toBe(1))
    const renewed = new FakeSync()
    dot.connect({ api, identity: { ...OWNER }, room: ROOM, sync: renewed, mirror })
    posted.resolve()
    await started
    renewed.emit('typing', true)
    expect(ofType('turn.started')).toHaveLength(1)
    api.sendGate = null
    await dot.send('run-1', { text: 'more', images: [] })
    expect(api.sends.map((s) => s.message.text)).toEqual(['Plan my week', 'more'])
  })

  it('refuses as gone an answer from a run that is not the attached one, asking ChatGPT nothing', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    api.states.set('m-1', state())
    await expect(dot.answer('run-9', rid('m-1'), { kind: 'approval', decision: 'accept' })).rejects.toBeInstanceOf(RequestGoneError)
    expect(api.inspects).toEqual([])
    expect(api.answers).toEqual([])
  })

  it('refuses as gone an answer whose connection changed while it inspected, answering nothing', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    api.states.set('m-1', state())
    const held = deferred()
    api.inspectGates.set('m-1', held.promise)
    const answering = dot.answer('run-1', rid('m-1'), { kind: 'approval', decision: 'accept' })
    await waitUntil(() => expect(api.inspects).toEqual(['m-1']))
    const otherApi = new FakeApi()
    dot.connect({ api: otherApi, identity: OTHER, room: ROOM2, sync: new FakeSync(), mirror: new DotMirror(root, ROOM2.id) })
    held.resolve()
    await expect(answering).rejects.toBeInstanceOf(RequestGoneError)
    expect(api.answers).toEqual([])
    expect(otherApi.answers).toEqual([])
  })

  it('refuses, without expiring it, an answer whose inspection came back after the same room reconnected', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    api.states.set('m-1', state())
    const held = deferred()
    api.inspectGates.set('m-1', held.promise)
    const answering = dot.answer('run-1', rid('m-1'), { kind: 'approval', decision: 'accept' })
    await waitUntil(() => expect(api.inspects).toEqual(['m-1']))
    // The same room and account reconnect, and the run is attached again: the request is the new connection's now.
    dot.connect({ api, identity: { ...OWNER }, room: ROOM, sync: new FakeSync(), mirror })
    dot.attach('run-1')
    held.resolve()
    const err = await answering.then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(RequestGoneError)
    expect((err as Error).message).toBe(DOT_CONNECTION_CHANGED)
    expect(api.answers).toEqual([])
  })

  it('says the connection changed when its client ended under a post that was already on its way', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    api.sendFails = new DotConnectionEndedError('POST messaging/rooms/{room}/messages')
    await expect(dot.send('run-1', { text: 'x', images: [] })).rejects.toThrow(DOT_CONNECTION_CHANGED)
  })

  it('refuses as changed an answer to a confirmation whose words changed under the same fingerprint', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    const card = rid('m-1')
    for (const over of [{ title: 'Send it' }, { message: 'Send the draft to Pat?' }, { details: [{ label: 'To', value: 'pat@example.com' }] }, { acceptContent: { approved: true } }]) {
      api.states.set('m-1', state(over))
      await expect(dot.answer('run-1', card, { kind: 'approval', decision: 'accept' })).rejects.toThrow(DOT_CONFIRMATION_CHANGED)
      expect(ofType('request.opened').at(-1)).toEqual({ type: 'request.opened', providerRequestId: rid('m-1', state(over)), kind: 'approval', prompt: { dot: { ...shown(state(over)).dot, changed: true } } })
    }
    expect(api.answers).toEqual([])
    // The same words in another key order are the same request.
    const reordered: DotConfirmationState = { acceptContent: { confirmed: true }, details: [{ value: 'sam@example.com', label: 'To' }], message: 'Send the draft to Sam?', fingerprint: 'fp-1', title: 'Send email', canRespond: true }
    api.states.set('m-1', reordered)
    await dot.answer('run-1', card, { kind: 'approval', decision: 'accept' })
    expect(api.answers).toHaveLength(1)
  })
})

describe('the dot adapter, one record per connection and run', () => {
  beforeEach(() => dot.connect(link()))

  it('inspects again, after a reconnect to the same room and account, a confirmation whose inspection was out when its connection failed', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    const held = deferred()
    api.inspectGates.set('m-1', held.promise)
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(api.inspects).toEqual(['m-1']))
    dot.disconnect('failed')
    dot.connect(link())
    held.resolve()
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    // The look that was out came to nothing: the reconnect asks again, and the card opens.
    await waitUntil(() => expect(ofType('request.opened').map((e) => e.providerRequestId)).toEqual([requestIdOf('m-1', state())]))
    expect(api.inspects).toEqual(['m-1', 'm-1'])
  })

  it('ends the turn under way for a run let go when another run attaches, so it is not left working', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    sync.emit('typing', true)
    expect(events).toEqual([{ runId: 'run-1', e: { type: 'turn.started' } }])
    dot.attach('run-2')
    expect(events.filter((x) => x.runId === 'run-1').map((x) => x.e)).toEqual([{ type: 'turn.started' }, { type: 'turn.completed' }])
    // The typing is the new run's from now: its end reaches run-2 alone.
    sync.emit('typing', false)
    hand.advance(DOT_ENDING_MS)
    expect(events.filter((x) => x.runId === 'run-1')).toHaveLength(2)
    expect(events.filter((x) => x.runId === 'run-2').map((x) => x.e)).toEqual([{ type: 'turn.completed' }])
  })

  it('ends, for the run let go alone, a turn still waiting on its answer when another run attaches', async () => {
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    sync.emit('typing', true)
    sync.emit('typing', false)
    dot.attach('run-2')
    expect(events.filter((x) => x.runId === 'run-1').map((x) => x.e)).toEqual([{ type: 'turn.started' }, { type: 'turn.completed' }])
    // Its wait for the answer ended with it: nothing reaches the new run.
    hand.advance(DOT_ENDING_MS)
    expect(events.filter((x) => x.runId === 'run-2')).toEqual([])
  })

  it('lets go only of the connection named: one that already gave way to another changes nothing', async () => {
    const first = link()
    dot.connect(first)
    const second = { ...link(), sync: new FakeSync() }
    dot.connect(second)
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    second.sync.emit('typing', true)
    dot.disconnect('off', first)
    // Still connected: the turn goes on, and the run still sends.
    expect(ofType('turn.completed')).toEqual([])
    await dot.send('run-1', { text: 'still here', images: [] })
    expect(api.sends.map((s) => s.message.text)).toEqual(['still here'])
    dot.disconnect('off', second)
    expect(ofType('turn.completed')).toHaveLength(1)
    await expect(dot.send('run-1', { text: 'gone', images: [] })).rejects.toThrow(DOT_NOT_CONNECTED)
  })
})

describe('requestIdOf', () => {
  it('is the message id and a revision of everything its card shows, so any change, under the same fingerprint or not, is another request', () => {
    const id = requestIdOf('m-1', state())
    expect(id).toMatch(/^m-1#[0-9a-f]{64}$/)
    for (const over of [
      { fingerprint: 'fp-2' },
      { title: 'Send mail' },
      { title: undefined },
      { message: 'Send it now?' },
      { details: [{ label: 'To', value: 'pat@example.com' }] },
      { acceptContent: { confirmed: true, to: 'pat' } },
      { acceptContent: undefined },
    ]) {
      expect(requestIdOf('m-1', state(over))).not.toBe(id)
    }
    // What a card does not show is no part of it.
    expect(requestIdOf('m-1', state({ canRespond: false }))).toBe(id)
    expect(requestIdOf('m-2', state())).not.toBe(id)
  })
})

describe('the dot adapter, inspection backoff', () => {
  beforeEach(() => dot.connect(link()))

  it('waits out the backoff of a failed inspection however often the room changes meanwhile', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    api.inspectFails.set('m-1', 99)
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(hand.pending()).toBe(1))
    expect(api.inspects).toEqual(['m-1'])
    /**
     * The room changes just before the wait is up: a new confirmation comes, which that look inspects. Once it opened,
     * the look is over, and the failed one, which the same look would have asked with it, was not asked again.
     */
    const changeWithin = async (id: number) => {
      await mirror.append([msg(id, { confirmation: confirmation() })])
      api.states.set(`m-${id}`, state())
      sync.emit('changed')
      await waitUntil(() => expect(msgsOf('request.opened')).toContain(`m-${id}`))
    }
    await hand.advance(DOT_INSPECT_RETRY_MS - 1)
    await changeWithin(3)
    expect(api.inspects.filter((id) => id === 'm-1')).toHaveLength(1)
    await hand.advance(1)
    await waitUntil(() => expect(api.inspects.filter((id) => id === 'm-1')).toHaveLength(2))
    // Its second wait is twice the first, still honoured by every look.
    await hand.advance(2 * DOT_INSPECT_RETRY_MS - 1)
    await changeWithin(5)
    expect(api.inspects.filter((id) => id === 'm-1')).toHaveLength(2)
    await hand.advance(1)
    await waitUntil(() => expect(ofType('notice')).toHaveLength(1))
    expect(api.inspects.filter((id) => id === 'm-1')).toHaveLength(DOT_INSPECT_TRIES)
  })

  it('in a quiet room, tries again each failed inspection when its own wait is up, whichever failed first', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    api.inspectFails.set('m-1', 1)
    await dot.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(hand.pending()).toBe(1))
    // A second confirmation comes 2 s later and fails too: its retry is due 2 s after the first's.
    await hand.advance(2_000)
    await mirror.append([msg(3, { confirmation: confirmation() })])
    api.states.set('m-3', state())
    api.inspectFails.set('m-3', 1)
    sync.emit('changed')
    await waitUntil(() => expect(api.inspects).toEqual(['m-1', 'm-3']))
    await waitUntil(() => expect(api.inspectFails.get('m-3')).toBe(0))
    // The first's retry reads it; nothing else changes in the room, and the second's retry is still armed.
    await hand.advance(DOT_INSPECT_RETRY_MS - 2_000)
    await waitUntil(() => expect(msgsOf('request.opened')).toEqual(['m-1']))
    expect(hand.pending()).toBe(1)
    expect(hand.dueIn()).toBe(2_000)
    await hand.advance(2_000)
    await waitUntil(() => expect(msgsOf('request.opened')).toEqual(['m-1', 'm-3']))
    expect(hand.pending()).toBe(0)
  })
})

describe('the dot adapter, confirmations left open by an earlier launch', () => {
  /** The rows still open for each run, as the store keeps them. */
  let stored: Map<string, DotStoredRequest[]>
  let fresh: DotAdapter

  beforeEach(() => {
    stored = new Map()
    fresh = new DotAdapter({ dataRoot: root, log: () => {}, clock: hand.clock, openRequests: (runId) => stored.get(runId) ?? [] })
    events = []
    fresh.onEvent((runId, e) => events.push({ runId, e }))
    fresh.connect(link())
  })

  /** A row stored for message `id`'s confirmation as `s` had it; with no state, one stored before request ids carried a revision. */
  const open = (id: string, s?: DotConfirmationState): DotStoredRequest => ({ providerRequestId: s ? rid(id, s) : id, kind: 'approval' })
  /**
   * The room changes with a new confirmation, which the next look inspects and opens: once it opened, that look is over,
   * so what else it inspected is in api.inspects.
   */
  const probe = async (i: number) => {
    await mirror.append([msg(i, { confirmation: confirmation() })])
    api.states.set(`m-${i}`, state())
    sync.emit('changed')
    await waitUntil(() => expect(msgsOf('request.opened')).toContain(`m-${i}`))
  }
  const inspectedBesides = (probed: string) => api.inspects.filter((id) => id !== probed)

  it('inspects the ones outside the window, closing those settled or gone and keeping those still asked', async () => {
    // m-1 is mirrored but long out of the window; m-old and m-gone predate the mirror.
    await mirror.append([msg(1, { confirmation: confirmation() }), ...Array.from({ length: CONFIRMATION_WINDOW }, (_, i) => msg(2 + i))])
    api.states.set('m-1', state())
    api.states.set('m-old', state({ fingerprint: 'fp-old', canRespond: false }))
    stored.set('run-1', [open('m-1', state()), open('m-old', state({ fingerprint: 'fp-old' })), open('m-gone', state())])
    await fresh.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(api.inspects.sort()).toEqual(['m-1', 'm-gone', 'm-old']))
    await waitUntil(() => expect(msgsOf('request.closed').sort()).toEqual(['m-gone', 'm-old']))
    // m-1 still asks the same: its card stays as it is.
    expect(ofType('request.opened')).toEqual([])
    // Looked at once, not on every change of the room.
    await probe(60)
    expect(inspectedBesides('m-60')).toHaveLength(3)
    // Settled later in ChatGPT, it closes.
    await mirror.append([msg(1, { confirmation: confirmation('accepted'), updatedAt: at(80) })])
    sync.emit('changed')
    await waitUntil(() => expect(msgsOf('request.closed')).toContain('m-1'))
  })

  it('keeps one request per message: an older stored row for the same message closes', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    stored.set('run-1', [open('m-1'), open('m-1', state())])
    await fresh.resume({ ...cfg(), nativeRef: ROOM.id })
    expect(ofType('request.closed')).toEqual([{ type: 'request.closed', providerRequestId: 'm-1' }])
    await waitUntil(() => expect(api.inspects).toEqual(['m-1']))
    // The one kept still asks the same: no new card.
    expect(ofType('request.opened')).toEqual([])
  })

  it('inspects a bounded number of them, closing the oldest past the bound', async () => {
    const ids = Array.from({ length: LEFTOVER_CONFIRMATIONS + 3 }, (_, i) => `m-old-${i}`)
    for (const id of ids) api.states.set(id, state())
    stored.set(
      'run-1',
      ids.map((id) => open(id, state())),
    )
    await fresh.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(api.inspects).toHaveLength(LEFTOVER_CONFIRMATIONS))
    expect(msgsOf('request.closed')).toEqual(ids.slice(0, 3))
    // A later look inspects none of them again.
    await probe(1)
    expect(inspectedBesides('m-1')).toHaveLength(LEFTOVER_CONFIRMATIONS)
  })

  it('replaces a card whose confirmation changed while Orbit was closed, and keeps one that did not', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() }), msg(3, { confirmation: confirmation() })])
    const now = state({ fingerprint: 'fp-2', details: [{ label: 'To', value: 'pat@example.com' }] })
    api.states.set('m-1', now)
    api.states.set('m-3', state())
    stored.set('run-1', [open('m-1', state()), open('m-3', state())])
    await fresh.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(api.inspects.sort()).toEqual(['m-1', 'm-3']))
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
    // The stored request closes, and the confirmation as it is now opens as another.
    expect(events.map((x) => [x.e.type, 'providerRequestId' in x.e ? x.e.providerRequestId : null])).toEqual([
      ['request.closed', rid('m-1')],
      ['request.opened', rid('m-1', now)],
    ])
    // Its card says it changed: Chad may have seen the stored one.
    expect(ofType('request.opened')[0]!.prompt).toEqual({ dot: { ...shown(now).dot, changed: true } })
  })

  it('replaces a card whose words changed under the same fingerprint, and one stored before request ids carried a revision', async () => {
    await mirror.append([msg(1, { confirmation: confirmation() }), msg(3, { confirmation: confirmation() })])
    api.states.set('m-1', state({ message: 'Send the final draft to Sam?' }))
    api.states.set('m-3', state())
    stored.set('run-1', [open('m-1', state()), open('m-3')])
    await fresh.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(msgsOf('request.opened').sort()).toEqual(['m-1', 'm-3']))
    expect(msgsOf('request.closed').sort()).toEqual(['m-1', 'm-3'])
  })
})

describe('the dot adapter, review round 4', () => {
  /** The dot's run on each room now, as the store says (dotRunOf). */
  let current: string | null
  let one: DotAdapter

  beforeEach(() => {
    current = 'run-1'
    one = new DotAdapter({ dataRoot: root, log: () => {}, clock: hand.clock, currentRun: (roomId) => (roomId === ROOM.id ? current : null) })
    one.setStatus({ state: 'off' })
    events = []
    one.onEvent((runId, e) => events.push({ runId, e }))
    one.connect(link())
  })

  /** Resumes run-1 with confirmation m-1 open on it. */
  const asking = async () => {
    await mirror.append([msg(1, { confirmation: confirmation() })])
    api.states.set('m-1', state())
    await one.resume({ ...cfg(), nativeRef: ROOM.id })
    await waitUntil(() => expect(ofType('request.opened')).toHaveLength(1))
  }
  const typesOf = (runId: string) => events.filter((x) => x.runId === runId).map((x) => x.e.type)

  it("refuses to resume a run that is not the dot's run on its room, leaving that run's typing and confirmations with it", async () => {
    await asking()
    await expect(one.resume({ ...cfg({ runId: 'run-old' }), nativeRef: ROOM.id })).rejects.toThrow(DOT_NOT_CURRENT_RUN)
    sync.emit('typing', true)
    expect(events.map((x) => [x.runId, x.e.type])).toEqual([
      ['run-1', 'request.opened'],
      ['run-1', 'turn.started'],
    ])
    await one.send('run-1', { text: 'still here', images: [] })
    await expect(one.send('run-old', { text: 'x', images: [] })).rejects.toThrow(DOT_NOT_CONNECTED)
    expect(api.sends.map((s) => s.message.text)).toEqual(['still here'])
  })

  it('a new run on the room closes, on the run before it, the confirmations it stops tracking, and opens them on the new one', async () => {
    await asking()
    current = 'run-2'
    one.attach('run-2')
    expect(events.filter((x) => x.e.type === 'request.closed')).toEqual([{ runId: 'run-1', e: { type: 'request.closed', providerRequestId: rid('m-1') } }])
    await waitUntil(() => expect(typesOf('run-2')).toEqual(['request.opened']))
  })

  it('a stop for a failure keeps the confirmations open (the next attach reconciles them) and ends a turn under way', async () => {
    await asking()
    sync.emit('typing', true)
    one.disconnect('failed')
    expect(ofType('request.closed')).toEqual([])
    expect(events.at(-1)!.e.type).toBe('turn.completed')
    expect(sync.count('changed') + sync.count('typing')).toBe(0)
    await expect(one.send('run-1', { text: 'x', images: [] })).rejects.toThrow(DOT_NOT_CONNECTED)
  })

  it('a stop for the dot turned off, or replaced by another room or account, closes the confirmations', async () => {
    for (const reason of ['off', 'replaced'] as const) {
      events = []
      one.connect(link())
      await asking()
      one.disconnect(reason)
      expect(msgsOf('request.closed')).toEqual(['m-1'])
    }
  })

  it('closes an open request whose message, still in the window, no longer carries a confirmation', async () => {
    await asking()
    await mirror.append([msg(1, { updatedAt: at(50) })])
    sync.emit('changed')
    await waitUntil(() => expect(msgsOf('request.closed')).toEqual(['m-1']))
    expect(api.inspects).toEqual(['m-1'])
  })

  it('refuses an answer to a changed confirmation as gone, so the supervisor expires the card it came from', async () => {
    await asking()
    api.states.set('m-1', state({ fingerprint: 'fp-2' }))
    await expect(one.answer('run-1', rid('m-1'), { kind: 'approval', decision: 'accept' })).rejects.toBeInstanceOf(RequestGoneError)
  })
})

describe('the dot adapter history', () => {
  it('reads the room from its mirror: the last turn from Chad to the dot, never waiting on him', async () => {
    await mirror.append([msg(0), msg(1), msg(2), msg(3, { text: 'Done: booked' }), msg(4, { text: 'edited', updatedAt: at(90) })])
    const history = await dot.readHistory(ROOM.id)
    expect(history).toMatchObject({ precision: 'ms', awaitingUser: false, model: 'dot', lastActivityAt: at(90) })
    expect(history!.turns).toEqual([{ userText: 'edited', status: 'completed', assistantFinal: null, startedAt: at(4), endedAt: at(4), lastAt: at(90) }])
    expect(history!.jobs).toBeUndefined()
  })

  it('has the dot answer as the turn final once it spoke after Chad', async () => {
    await mirror.append([msg(0), msg(1, { text: 'Sure' })])
    expect((await dot.readHistory(ROOM.id))!.turns[0]).toMatchObject({ userText: 'message 0', assistantFinal: 'Sure', startedAt: at(0), endedAt: at(1) })
  })

  it('is null for a room with no mirror, and never writes one', async () => {
    expect(await dot.readHistory('room-none')).toBeNull()
    await expect(dot.readHistory('../escape')).rejects.toThrow('Not a dot room id')
  })
})
