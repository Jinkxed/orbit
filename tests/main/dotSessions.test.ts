// @vitest-environment node
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FolderChecks } from '../../src/main/folderGrant'
import { dbPath, scratchRoot } from '../../src/main/paths'
import { DOT_CONNECTION_CHANGED, DOT_NOT_CONNECTED, DotAdapter, type DotLink } from '../../src/main/providers/dot/adapter'
import { DotMirror } from '../../src/main/providers/dot/mirror'
import { dotSource } from '../../src/main/providers/dot/source'
import type { DotSyncEvents } from '../../src/main/providers/dot/sync'
import type { DotConfirmationState, DotMessage, DotSend } from '../../src/main/providers/dot/types'
import { FakeAdapter } from '../../src/main/providers/fake'
import { DOT_NO_PARENT, RecordedReplyError, replyToSession, sessionFolder, sessionThread, SHELL_NOT_HERE, startSession, type SessionsDeps } from '../../src/main/sessions'
import { boardLayout } from '../../src/main/store/board'
import { openDb } from '../../src/main/store/db'
import { getPending, getRun, listEventsForRun, listOpenPendingForRun } from '../../src/main/store/runs'
import { NotSentError, RunSupervisor } from '../../src/main/supervisor'
import { isRecorded } from '../../src/main/attachments'
import { ATTACHMENTS_FOLDER } from '../../src/shared/attachments'
import { deferred } from '../deferred'
import type { TerminalManager } from '../../src/main/terminal/manager'
import { SessionTerminals } from '../../src/main/terminal/sessionTerminals'
import { TERMINAL_NOT_LOCAL } from '../../src/shared/terminal'
import { SCRATCH } from '../../src/shared/thread'
import { waitUntil } from '../processes'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='
const ROOM = { id: 'room-1', dotMemberId: 'dot-member', ownerMemberId: 'owner-member' }
const OWNER = { accountId: 'acct-1', userId: 'user-1' }
const answering: FolderChecks = { blocks: async () => false, opened: () => false, pending: () => false, whenSettled: () => {} }

let root: string
let db: DatabaseSync
let sends: DotSend[]
let dot: DotAdapter
let sup: RunSupervisor
let deps: SessionsDeps
let ready: { roomId: string; name: string } | null
let mirror: DotMirror
let sync: FakeSync
let api: DotLink['api']
let sendFails: Error | null
let states: Map<string, DotConfirmationState>
let answers: { messageId: string; fingerprint: string; decision: string }[]
let boardChanges: number
/** What the supervisor does as it broadcasts a change (a test makes it throw). */
let onBroadcast: () => void

/** The sync as the adapter listens to it: tests say when the mirror changed. */
class FakeSync {
  isTyping = false
  private listeners = new Map<string, Set<(...args: never[]) => void>>()
  on<K extends keyof DotSyncEvents>(event: K, cb: DotSyncEvents[K]): () => void {
    const set = this.listeners.get(event) ?? new Set()
    this.listeners.set(event, set)
    set.add(cb)
    return () => set.delete(cb)
  }
  changed(): void {
    for (const cb of this.listeners.get('changed') ?? []) (cb as () => void)()
  }
  typing(on: boolean): void {
    this.isTyping = on
    for (const cb of this.listeners.get('typing') ?? []) (cb as (typing: boolean) => void)(on)
  }
}

const confirmationState = (over: Partial<DotConfirmationState> = {}): DotConfirmationState => ({
  fingerprint: 'fp-1',
  canRespond: true,
  title: 'Send email',
  message: 'Send the draft to Sam?',
  details: [{ label: 'To', value: 'sam@example.com' }],
  acceptContent: { confirmed: true },
  ...over,
})

/** The dot asks, in its room, for a confirmation (message `id`) whose state is `state`. */
async function dotAsks(id: string, state: DotConfirmationState): Promise<void> {
  states.set(id, state)
  await mirror.append([{ id, createdAt: new Date(Date.UTC(2026, 10, 1, 10)).toISOString(), authorId: ROOM.dotMemberId, text: 'May I?', attachments: [], confirmation: { status: 'pending' } }])
  sync.changed()
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'orbit-dot-sessions-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  sends = []
  sendFails = null
  states = new Map()
  answers = []
  boardChanges = 0
  onBroadcast = () => {}
  mirror = new DotMirror(root, ROOM.id)
  await mirror.markMembers(ROOM)
  sync = new FakeSync()
  api = {
    async send(_room: string, message: DotSend): Promise<DotMessage> {
      if (sendFails) throw sendFails
      sends.push(message)
      return { id: `sent-${sends.length}`, createdAt: new Date(Date.UTC(2026, 10, 1, 9, sends.length)).toISOString(), authorId: ROOM.ownerMemberId, text: message.text, attachments: [], requestId: message.requestId }
    },
    upload: async () => ({ fileId: 'f' }),
    inspectConfirmation: async (_room: string, id: string) => states.get(id) ?? Promise.reject(new Error('none')),
    answerConfirmation: async (_room: string, messageId: string, fingerprint: string, decision: string) => void answers.push({ messageId, fingerprint, decision }),
  }
  dot = new DotAdapter({ dataRoot: root, log: () => {} })
  dot.connect({ api, identity: OWNER, room: ROOM, sync, mirror })
  sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot }, () => onBroadcast())
  ready = { roomId: ROOM.id, name: 'Pip' }
  deps = {
    db,
    supervisor: sup,
    sources: [dotSource({ dataRoot: root, readHistory: (ref) => dot.readHistory(ref) })],
    home: root,
    log: () => {},
    folderChecks: answering,
    dot: () => ready,
    boardChanged: () => void boardChanges++,
  }
})

afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const newDot = (text: string, over: Record<string, unknown> = {}) => ({ provider: 'dot', model: 'dot', effort: null, fast: false, folder: SCRATCH, permissionProfile: 'auto', text, ...over })
const runCount = () => (db.prepare("SELECT count(*) AS n FROM runs WHERE provider = 'dot'").get() as { n: number }).n

describe('a session with the dot', () => {
  it.each([
    { change: 'account', images: [] },
    { change: 'room', images: [] },
    { change: 'account', images: [{ mediaType: 'image/png', data: PNG }] },
    { change: 'room', images: [{ mediaType: 'image/png', data: PNG }] },
  ])('refuses a changed $change after accepting a first message with files $images', async ({ change, images }) => {
    const originalUpload = vi.spyOn(api, 'upload')
    const nextApi = { ...api, upload: vi.fn(api.upload), send: vi.fn(api.send) }
    const room = change === 'room' ? { ...ROOM, id: 'replacement-room' } : ROOM
    const identity = change === 'account' ? { ...OWNER, accountId: 'replacement-account' } : OWNER
    const pending = startSession(deps, newDot('Keep this draft', { images }))
    dot.connect({ api: nextApi, identity, room, sync: new FakeSync(), mirror })
    ready = { roomId: room.id, name: 'Replacement' }

    await expect(pending).rejects.toThrow(DOT_CONNECTION_CHANGED)
    expect(originalUpload).not.toHaveBeenCalled()
    expect(nextApi.upload).not.toHaveBeenCalled()
    expect(nextApi.send).not.toHaveBeenCalled()
    expect(sends).toEqual([])
    expect(runCount()).toBe(0)
    expect(boardLayout(db).pinned).toEqual([])
    const saved = join(root, ATTACHMENTS_FOLDER)
    expect(existsSync(saved) ? readdirSync(saved) : []).toEqual([])
  })

  it('rechecks the captured account after creating the run and retains the refused message and its file', async () => {
    const oldUpload = vi.spyOn(api, 'upload')
    const nextApi = { ...api, upload: vi.fn(api.upload), send: vi.fn(api.send) }
    onBroadcast = () => {
      onBroadcast = () => {}
      dot.connect({ api: nextApi, identity: { ...OWNER, userId: 'replacement-person' }, room: ROOM, sync: new FakeSync(), mirror })
      ready = { roomId: ROOM.id, name: 'Replacement' }
    }
    const pending = startSession(deps, newDot('Keep the file', { images: [{ mediaType: 'image/png', data: PNG }] }))
    await expect(pending).rejects.toThrow(DOT_CONNECTION_CHANGED)
    await expect(pending.catch(isRecorded)).resolves.toBe(true)
    expect(oldUpload).not.toHaveBeenCalled()
    expect(nextApi.upload).not.toHaveBeenCalled()
    expect(nextApi.send).not.toHaveBeenCalled()
    expect(sends).toEqual([])
    expect(runCount()).toBe(1)
    const { id } = db.prepare("SELECT id FROM runs WHERE provider = 'dot'").get() as { id: string }
    expect(getRun(db, id)).toMatchObject({ status: 'failed', nativeRef: null })
    expect(listEventsForRun(db, id)).toEqual([
      expect.objectContaining({ type: 'message', text: 'Keep the file', images: [expect.objectContaining({ mediaType: 'image/png' })] }),
      expect.objectContaining({ type: 'delivery.uncertain', resend: 'none' }),
    ])
    expect(readdirSync(join(root, ATTACHMENTS_FOLDER))).toHaveLength(1)
    expect(boardChanges).toBe(0)
    expect(boardLayout(db).pinned).toEqual([])
  })

  it('allows a renewed connection to the same account and room before dispatch', async () => {
    const renewed = { ...api, upload: vi.fn(api.upload), send: vi.fn(api.send) }
    const pending = startSession(deps, newDot('One post', { images: [{ mediaType: 'image/png', data: PNG }] }))
    dot.connect({ api: renewed, identity: { ...OWNER }, room: { ...ROOM }, sync: new FakeSync(), mirror })
    const run = await pending
    expect(run.nativeRef).toBe(ROOM.id)
    expect(renewed.upload).toHaveBeenCalledExactlyOnceWith(ROOM.id, expect.objectContaining({ mime: 'image/png' }))
    expect(renewed.send).toHaveBeenCalledExactlyOnceWith(ROOM.id, expect.objectContaining({ fileIds: ['f'], text: 'One post' }))
    expect(runCount()).toBe(1)
    expect(boardLayout(db).pinned).toEqual([`dot:${ROOM.id}`])
    expect(boardChanges).toBe(1)
  })

  it('associates an acknowledged post with its original room without pinning a replacement account', async () => {
    const posting = deferred()
    const finish = deferred()
    const originalSend = api.send
    api.send = async (roomId, message) => {
      posting.resolve()
      await finish.promise
      return originalSend(roomId, message)
    }
    const nextApi = { ...api, send: vi.fn(api.send) }
    const pending = startSession(deps, newDot('First post'))
    await posting.promise
    dot.connect({ api: nextApi, identity: { ...OWNER, accountId: 'replacement-account' }, room: ROOM, sync: new FakeSync(), mirror })
    ready = { roomId: ROOM.id, name: 'Replacement' }
    finish.resolve()
    const run = await pending
    expect(run.nativeRef).toBe(ROOM.id)
    expect(nextApi.send).not.toHaveBeenCalled()
    expect(sends.map((message) => message.text)).toEqual(['First post'])
    expect(boardLayout(db).pinned).toEqual([])
    expect(boardChanges).toBe(0)
  })

  it('starts the dot run once, pinned and named after the dot, with no folder; the next start continues it', async () => {
    const first = await startSession(deps, newDot('Plan my week'))
    expect(first).toMatchObject({ provider: 'dot', nativeRef: ROOM.id, status: 'idle', folder: '' })
    expect(boardLayout(db).pinned).toEqual([`dot:${ROOM.id}`])
    const second = await startSession(deps, newDot('And book lunch'))
    expect(second.id).toBe(first.id)
    expect(first.continued).toBeUndefined()
    expect(second.continued).toBe(true)
    expect(runCount()).toBe(1)
    expect(sends.map((s) => s.text)).toEqual(['Plan my week', 'And book lunch'])
    // Still one pin, and no Scratch folder: the dot runs nowhere on this Mac.
    expect(boardLayout(db).pinned).toEqual([`dot:${ROOM.id}`])
    expect(existsSync(scratchRoot()) ? readdirSync(scratchRoot()) : []).toEqual([])
    const thread = await sessionThread(deps, { type: 'run', id: first.id })
    expect(thread).toMatchObject({ title: 'Pip', folder: null, stoppable: false, shell: false })
    // No shell command runs beside it: its output would post into the dot's conversation.
    expect(() => sessionFolder(deps, { type: 'run', id: first.id })).toThrow(SHELL_NOT_HERE)
    expect(thread.thread?.items.map((i) => [i.kind, (i as { text: string }).text])).toEqual([
      ['user', 'Plan my week'],
      ['user', 'And book lunch'],
    ])
  })

  it('makes one run of two starts made together', async () => {
    const [a, b] = await Promise.all([startSession(deps, newDot('one')), startSession(deps, newDot('two'))])
    expect(a.id).toBe(b.id)
    expect(runCount()).toBe(1)
    expect(sends.map((s) => s.text)).toEqual(['one', 'two'])
  })

  it('is refused while the dot is not ready, and under another session, writing nothing', async () => {
    ready = null
    await expect(startSession(deps, newDot('hi'))).rejects.toThrow(DOT_NOT_CONNECTED)
    ready = { roomId: ROOM.id, name: 'Pip' }
    await expect(startSession(deps, newDot('hi', { parent: { ref: { type: 'run', id: 'r1' }, fork: false } }))).rejects.toThrow(DOT_NO_PARENT)
    expect(runCount()).toBe(0)
    expect(sends).toEqual([])
  })

  it('starts a new run when the dot has a new room, leaving the old one as it was', async () => {
    const old = await startSession(deps, newDot('first'))
    db.prepare('UPDATE runs SET native_ref = ? WHERE id = ?').run('room-old', old.id)
    const next = await startSession(deps, newDot('second'))
    expect(next.id).not.toBe(old.id)
    expect(runCount()).toBe(2)
  })

  it('tells the windows the board changed once the new run is pinned, so an open board shows the pin', async () => {
    await startSession(deps, newDot('Plan my week'))
    expect(boardLayout(db).pinned).toEqual([`dot:${ROOM.id}`])
    expect(boardChanges).toBe(1)
    // Continuing it pins nothing new.
    await startSession(deps, newDot('More'))
    expect(boardChanges).toBe(1)
  })

  it('a send that fails says the message was not sent, so a reply keeps its files and Send again sends it once', async () => {
    const run = await startSession(deps, newDot('Plan my week'))
    sendFails = new Error('POST messages: HTTP 503')
    const refused = sup.continueRun(run.id, { text: 'and lunch', images: [] })
    await expect(refused).rejects.toThrow('HTTP 503')
    // The log shows the message, then that it was not sent: never as sent.
    expect(listEventsForRun(db, run.id).map((e) => e.type).slice(-2)).toEqual(['message', 'delivery.uncertain'])
    await expect(refused).rejects.toBeInstanceOf(NotSentError)
    // A reply from the thread is refused as recorded, so the files its record names stay.
    await expect(replyToSession(deps, { type: 'run', id: run.id }, { text: 'and dinner', images: [], shells: [] })).rejects.toBeInstanceOf(RecordedReplyError)
    // So is a new session's message that continues the dot's run: its image stays with the record.
    const before = listEventsForRun(db, run.id).length
    await expect(startSession(deps, newDot('see this', { images: [{ mediaType: 'image/png', data: PNG }] }))).rejects.toThrow('HTTP 503')
    const sent = listEventsForRun(db, run.id).slice(before).find((e) => e.type === 'message') as { images?: { path: string }[] } | undefined
    expect(sent?.images).toHaveLength(1)
    expect(existsSync(sent!.images![0]!.path)).toBe(true)
    // Send again goes once: the message the record shows is posted, and recorded once more as the one that went.
    sendFails = null
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(sends.map((s) => s.text)).toEqual(['Plan my week', 'see this'])
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: false })
    expect(sends).toHaveLength(2)
  })

  it('Send again resends the message that failed, with its own files and post id, not a later one that went', async () => {
    const run = await startSession(deps, newDot('Plan my week'))
    // A's post is held, then fails as if its answer was lost; B, sent meanwhile, waits behind it and goes.
    const postA = deferred<DotMessage>()
    const attempts: DotSend[] = []
    const send = api.send
    api.send = async (room, message) => {
      attempts.push(message)
      if (message.text === 'A') return postA.promise
      return send(room, message)
    }
    // A goes as a new session's message that continues the dot's run, so its image is saved as any reply's.
    const a = startSession(deps, newDot('A', { images: [{ mediaType: 'image/png', data: PNG }] }))
    await waitUntil(() => expect(attempts.map((m) => m.text)).toEqual(['A']))
    const b = sup.continueRun(run.id, { text: 'B', images: [] })
    await waitUntil(() => expect(listEventsForRun(db, run.id).filter((e) => e.type === 'message' && e.role === 'user').map((e) => (e as { text: string }).text)).toEqual(['Plan my week', 'A', 'B']))
    postA.reject(new Error('POST messages: socket hang up'))
    await expect(a).rejects.toBeInstanceOf(NotSentError)
    await b
    expect(sends.map((s) => s.text)).toEqual(['Plan my week', 'B'])
    const recordedA = listEventsForRun(db, run.id).find((e) => e.type === 'message' && e.text === 'A') as { images?: { path: string }[] }
    // Send again posts A, with A's file and A's first post id (so a post that did land is not posted twice), never B.
    api.send = send
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(sends.map((s) => s.text)).toEqual(['Plan my week', 'B', 'A'])
    expect(sends.at(-1)).toMatchObject({ requestId: attempts[0]!.requestId, fileIds: ['f'] })
    const resent = listEventsForRun(db, run.id).filter((e) => e.type === 'message' && e.text === 'A').at(-1) as { images?: { path: string }[] }
    expect(resent.images?.map((i) => i.path)).toEqual(recordedA.images?.map((i) => i.path))
  })

  it("shows a message that was not sent in the dot's thread, with its files, until Send again or Dismiss settles it", async () => {
    const run = await startSession(deps, newDot('Plan my week'))
    sendFails = new Error('POST messages: HTTP 503')
    await expect(startSession(deps, newDot('see this', { images: [{ mediaType: 'image/png', data: PNG }] }))).rejects.toThrow('HTTP 503')
    const failed = await sessionThread(deps, { type: 'run', id: run.id })
    const uncertainSeq = listEventsForRun(db, run.id).length
    expect(failed.delivery).toEqual({ seq: uncertainSeq, text: 'see this', images: [expect.objectContaining({ mediaType: 'image/png' })], canResend: true })
    // A choice made on another delivery than the one open now does nothing.
    expect(await sup.resolveDelivery(run.id, 'dismiss', uncertainSeq - 1)).toEqual({ ok: false })
    expect((await sessionThread(deps, { type: 'run', id: run.id })).delivery).toBeDefined()
    sendFails = null
    expect(await sup.resolveDelivery(run.id, 'resend', uncertainSeq)).toEqual({ ok: true })
    expect((await sessionThread(deps, { type: 'run', id: run.id })).delivery).toBeUndefined()
  })

  it('two sends that both fail leave the run as it was before the first', async () => {
    const run = await startSession(deps, newDot('Plan my week'))
    expect(getRun(db, run.id)?.status).toBe('idle')
    const posts: ReturnType<typeof deferred<DotMessage>>[] = []
    api.send = () => {
      const post = deferred<DotMessage>()
      posts.push(post)
      return post.promise
    }
    const s1 = sup.continueRun(run.id, { text: 'one', images: [] })
    await waitUntil(() => expect(posts).toHaveLength(1))
    const s2 = sup.continueRun(run.id, { text: 'two', images: [] })
    await waitUntil(() => expect(listEventsForRun(db, run.id).filter((e) => e.type === 'message' && e.role === 'user')).toHaveLength(3))
    posts[0]!.reject(new Error('POST messages: HTTP 503'))
    await expect(s1).rejects.toBeInstanceOf(NotSentError)
    // The second is still on its way: the run reads running until it settles.
    expect(getRun(db, run.id)?.status).toBe('running')
    await waitUntil(() => expect(posts).toHaveLength(2))
    posts[1]!.reject(new Error('POST messages: HTTP 503'))
    await expect(s2).rejects.toBeInstanceOf(NotSentError)
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', error: null })
  })

  it('a send that fails puts the run back only while nothing the dot did since moved it', async () => {
    const run = await startSession(deps, newDot('Plan my week'))
    expect(getRun(db, run.id)?.status).toBe('idle')
    // The dot starts typing while the message is on its way, then the post fails: its turn runs on.
    api.send = async () => {
      sync.typing(true)
      throw new Error('POST messages: HTTP 503')
    }
    await expect(sup.continueRun(run.id, { text: 'and lunch', images: [] })).rejects.toThrow('HTTP 503')
    expect(getRun(db, run.id)?.status).toBe('running')
  })

  it('a send that fails leaves the run as it was, so what the dot does next still reaches it', async () => {
    const run = await startSession(deps, newDot('Plan my week'))
    sendFails = new Error('POST messages: HTTP 503')
    await expect(sup.continueRun(run.id, { text: 'and lunch', images: [] })).rejects.toThrow('HTTP 503')
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', error: null })
    // A confirmation the dot asks for afterwards opens on the run.
    await dotAsks('m-ask', confirmationState())
    await waitUntil(() => expect(listOpenPendingForRun(db, run.id)).toHaveLength(1))
    // And the next send goes.
    sendFails = null
    await sup.continueRun(run.id, { text: 'and lunch', images: [] })
    expect(sends.map((s) => s.text)).toEqual(['Plan my week', 'and lunch'])
  })

  it('a send that fails as it reopens the run still settles, so a later failed send puts the run back as it was', async () => {
    const run = await startSession(deps, newDot('Plan my week'))
    expect(getRun(db, run.id)?.status).toBe('idle')
    // The broadcast right after the send reopened the run throws, once.
    let failed = false
    onBroadcast = () => {
      if (failed || getRun(db, run.id)?.status !== 'running') return
      failed = true
      throw new Error('broadcast failed')
    }
    const first = sup.continueRun(run.id, { text: 'one', images: [] })
    await expect(first).rejects.toThrow('broadcast failed')
    // Refused after the run recorded it: its log says it was not sent, and its files would stay.
    expect(await first.catch(isRecorded)).toBe(true)
    expect(listEventsForRun(db, run.id).map((e) => e.type).slice(-2)).toEqual(['message', 'delivery.uncertain'])
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', error: null })
    // Nothing of that send is left on its way: the next one that fails puts the run back too.
    sendFails = new Error('POST messages: HTTP 503')
    await expect(sup.continueRun(run.id, { text: 'two', images: [] })).rejects.toBeInstanceOf(NotSentError)
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', error: null })
  })

  it('stores the id each message to the dot was posted with, its first message included', async () => {
    const run = await startSession(deps, newDot('Plan my week'))
    await sup.continueRun(run.id, { text: 'and lunch', images: [] })
    const posted = listEventsForRun(db, run.id).flatMap((e) => (e.type === 'message' && e.role === 'user' ? [e.requestId] : []))
    expect(posted).toEqual(sends.map((s) => s.requestId))
    expect(new Set(posted).size).toBe(2)
    expect(posted.every((id) => typeof id === 'string' && id.length > 0)).toBe(true)
  })

  it('answers the confirmation its card showed, and expires a click on one that changed since, opening the change as a new card', async () => {
    const run = await startSession(deps, newDot('Email Sam'))
    await dotAsks('m-ask', confirmationState())
    await waitUntil(() => expect(listOpenPendingForRun(db, run.id)).toHaveLength(1))
    const [card] = listOpenPendingForRun(db, run.id)
    states.set('m-ask', confirmationState({ fingerprint: 'fp-2', details: [{ label: 'To', value: 'pat@example.com' }] }))
    // Changed on ChatGPT's side before Orbit looked again: the click finds it changed, sends nothing, and its card expires.
    let broadcasts = 0
    onBroadcast = () => void broadcasts++
    expect(await sup.answer(card!.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: false, reason: 'expired' })
    expect(broadcasts).toBeGreaterThan(0)
    expect(answers).toEqual([])
    expect(getPending(db, card!.id)?.state).toBe('expired')
    // The change is another request, on its own card, marked as changed.
    const [again] = listOpenPendingForRun(db, run.id)
    expect(again!.id).not.toBe(card!.id)
    expect(again).toMatchObject({ state: 'open', prompt: { dot: { fingerprint: 'fp-2', changed: true, details: [{ label: 'To', value: 'pat@example.com' }] } } })
    expect(await sup.answer(again!.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: true })
    expect(answers).toEqual([{ messageId: 'm-ask', fingerprint: 'fp-2', decision: 'accept' }])
    // A second click on the first card answers nothing.
    expect(await sup.answer(card!.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: false, reason: 'expired' })
    expect(answers).toHaveLength(1)
  })

  it('a click on a card Orbit already replaced with the changed confirmation is already answered, asking ChatGPT nothing', async () => {
    const run = await startSession(deps, newDot('Email Sam'))
    await dotAsks('m-ask', confirmationState())
    await waitUntil(() => expect(listOpenPendingForRun(db, run.id)).toHaveLength(1))
    const [card] = listOpenPendingForRun(db, run.id)
    // ChatGPT changes it, and Orbit opens the change as a new request while a window still shows the first card.
    states.set('m-ask', confirmationState({ fingerprint: 'fp-2', details: [{ label: 'To', value: 'pat@example.com' }] }))
    await mirror.append([{ id: 'm-ask', createdAt: new Date(Date.UTC(2026, 10, 1, 10)).toISOString(), updatedAt: new Date(Date.UTC(2026, 10, 1, 11)).toISOString(), authorId: ROOM.dotMemberId, text: 'May I?', attachments: [], confirmation: { status: 'pending' } }])
    sync.changed()
    await waitUntil(() => expect(listOpenPendingForRun(db, run.id)[0]?.prompt).toMatchObject({ dot: { fingerprint: 'fp-2' } }))
    let inspected = 0
    const inspect = api.inspectConfirmation
    api.inspectConfirmation = async (room, id) => (inspected++, inspect(room, id))
    expect(await sup.answer(card!.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: false, reason: 'already_answered' })
    expect(inspected).toBe(0)
    expect(answers).toEqual([])
    const [fresh] = listOpenPendingForRun(db, run.id)
    expect(fresh!.id).not.toBe(card!.id)
    expect(await sup.answer(fresh!.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: true })
    expect(answers).toEqual([{ messageId: 'm-ask', fingerprint: 'fp-2', decision: 'accept' }])
  })

  it('a confirmation that changed under the same fingerprint is another request: the first card answers nothing, the new one answers the change', async () => {
    const run = await startSession(deps, newDot('Email Sam'))
    await dotAsks('m-ask', confirmationState())
    await waitUntil(() => expect(listOpenPendingForRun(db, run.id)).toHaveLength(1))
    const [card] = listOpenPendingForRun(db, run.id)
    // ChatGPT changes who it sends to, keeping its fingerprint.
    states.set('m-ask', confirmationState({ details: [{ label: 'To', value: 'pat@example.com' }] }))
    await mirror.append([{ id: 'm-ask', createdAt: new Date(Date.UTC(2026, 10, 1, 10)).toISOString(), updatedAt: new Date(Date.UTC(2026, 10, 1, 11)).toISOString(), authorId: ROOM.dotMemberId, text: 'May I?', attachments: [], confirmation: { status: 'pending' } }])
    sync.changed()
    await waitUntil(() => expect(listOpenPendingForRun(db, run.id)[0]?.prompt).toMatchObject({ dot: { fingerprint: 'fp-1', details: [{ value: 'pat@example.com' }] } }))
    expect(await sup.answer(card!.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: false, reason: 'already_answered' })
    expect(answers).toEqual([])
    const [fresh] = listOpenPendingForRun(db, run.id)
    expect(fresh!.id).not.toBe(card!.id)
    expect(await sup.answer(fresh!.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: true })
    expect(answers).toEqual([{ messageId: 'm-ask', fingerprint: 'fp-1', decision: 'accept' }])
  })

  it('a same-fingerprint change found only at the click expires that card and opens the change, so the answer never goes to content not shown', async () => {
    const run = await startSession(deps, newDot('Email Sam'))
    await dotAsks('m-ask', confirmationState())
    await waitUntil(() => expect(listOpenPendingForRun(db, run.id)).toHaveLength(1))
    const [card] = listOpenPendingForRun(db, run.id)
    states.set('m-ask', confirmationState({ details: [{ label: 'To', value: 'pat@example.com' }] }))
    expect(await sup.answer(card!.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: false, reason: 'expired' })
    expect(answers).toEqual([])
    const [fresh] = listOpenPendingForRun(db, run.id)
    expect(fresh).toMatchObject({ prompt: { dot: { fingerprint: 'fp-1', changed: true, details: [{ value: 'pat@example.com' }] } } })
    expect(fresh!.id).not.toBe(card!.id)
  })

  it('keeps its open confirmations across a quit, and the next launch finds the same row again', async () => {
    const run = await startSession(deps, newDot('Email Sam'))
    await dotAsks('m-ask', confirmationState())
    await waitUntil(() => expect(listOpenPendingForRun(db, run.id)).toHaveLength(1))
    const [before] = listOpenPendingForRun(db, run.id)
    dot.letGo()
    dot.disconnect('off')
    expect(listOpenPendingForRun(db, run.id)).toEqual([before])
    // The next launch: a new adapter on the same room, the run attached as the wiring does.
    const next = new DotAdapter({ dataRoot: root, log: () => {} })
    const sup2 = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: next }, () => {})
    let inspected = 0
    next.connect({ api: { ...api, inspectConfirmation: async (room, id) => (inspected++, api.inspectConfirmation(room, id)) }, identity: OWNER, room: ROOM, sync: new FakeSync(), mirror })
    next.attach(run.id)
    await waitUntil(() => expect(inspected).toBe(1))
    expect(listOpenPendingForRun(db, run.id)).toEqual([before])
    void sup2
  })

  it('after a restart, a run mid-turn is idle (the dot runs on in the cloud), never interrupted, and its confirmations stay', async () => {
    const run = await startSession(deps, newDot('Plan my week'))
    await dotAsks('m-ask', confirmationState())
    await waitUntil(() => expect(listOpenPendingForRun(db, run.id)).toHaveLength(1))
    db.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(run.id)
    const sup2 = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new DotAdapter({ dataRoot: root }) }, () => {})
    await sup2.reconcileAfterRestart()
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', error: null })
    expect(listOpenPendingForRun(db, run.id)).toHaveLength(1)
  })

  it('after a restart, a dot run that never reached its room is interrupted, as any start cut short, never left idle', async () => {
    const run = await startSession(deps, newDot('Plan my week'))
    db.prepare("UPDATE runs SET status = 'starting', native_ref = NULL WHERE id = ?").run(run.id)
    const sup2 = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new DotAdapter({ dataRoot: root }) }, () => {})
    await sup2.reconcileAfterRestart()
    expect(getRun(db, run.id)?.status).toBe('interrupted')
  })

  it('a reply sent before the dot connected at launch waits for it, then goes', async () => {
    const run = await startSession(deps, newDot('Plan my week'))
    dot.letGo()
    const late = new DotAdapter({ dataRoot: root, log: () => {} })
    const sup2 = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: late }, () => {})
    const reply = sup2.continueRun(run.id, { text: 'early', images: [] })
    await waitUntil(() => expect(getRun(db, run.id)?.status).toBe('running'))
    late.connect({ api, identity: OWNER, room: ROOM, sync: new FakeSync(), mirror })
    await reply
    expect(sends.map((s) => s.text)).toEqual(['Plan my week', 'early'])
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', error: null })
  })

  it('opens no terminal for the dot: it runs nowhere on this Mac', async () => {
    const run = await startSession(deps, newDot('Plan my week'))
    await expect(sup.openTerminal(run.id)).rejects.toThrow(TERMINAL_NOT_LOCAL)
    const opened: unknown[] = []
    const terminals = { find: () => undefined, open: (...args: unknown[]) => opened.push(args) } as unknown as TerminalManager
    const panel = new SessionTerminals({ db, supervisor: sup, terminals })
    await expect(panel.open({ type: 'run', id: run.id }, 'agent', { cols: 80, rows: 24 })).rejects.toThrow(TERMINAL_NOT_LOCAL)
    expect(opened).toEqual([])
  })
})
