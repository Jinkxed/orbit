// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DotClient } from '../../../../src/main/providers/dot/client'
import { DotMirror } from '../../../../src/main/providers/dot/mirror'
import { DOT_TOPIC, DotRealtime } from '../../../../src/main/providers/dot/realtime'
import { type DotConnect, DotSync, type DotSyncHealth, type DotSyncOptions } from '../../../../src/main/providers/dot/sync'
import type { DotRoom } from '../../../../src/main/providers/dot/types'
import { deferred } from '../../../deferred'
import { waitUntil } from '../../../processes'
import { handClock } from '../../dot/handClock'
import { DOT_MEMBER, FakeChatgpt, fakeTokens, OWNER_MEMBER, rawMessage, ROOM } from './fakes'

const room: DotRoom = { id: ROOM, dotMemberId: DOT_MEMBER, ownerMemberId: OWNER_MEMBER }
const MESSAGES = `messaging/rooms/${ROOM}/messages`

let server: FakeChatgpt
let root: string
let client: DotClient
let syncs: DotSync[]

beforeEach(async () => {
  server = await FakeChatgpt.start()
  server.messages = Array.from({ length: 70 }, (_, i) => rawMessage(i))
  root = mkdtempSync(join(tmpdir(), 'orbit-dot-sync-'))
  client = new DotClient({ tokens: fakeTokens(), version: '1.0.0', apiBase: server.apiBase, tasksBase: server.tasksBase })
  syncs = []
})

afterEach(async () => {
  for (const s of syncs) s.stop()
  await server.close()
  rmSync(root, { recursive: true, force: true })
})

/** A socket that never connects or says anything: the sync's REST side alone. */
const noSocket: DotConnect = () => ({ close() {} })

/** ChatGPT's socket as the fake serves it, with test timings. */
const fakeSocket: DotConnect = (c) => {
  const socket = new DotRealtime({ ...c, url: () => client.realtimeUrl(), host: '127.0.0.1', allowPlain: true, backoffMs: 10, maxBackoffMs: 20 })
  socket.start()
  return socket
}

/** A sync on the fake, recording what it emits. */
function sync(over: Partial<DotSyncOptions> = {}) {
  const mirror = new DotMirror(root, ROOM)
  const s = new DotSync({ api: client, mirror, connect: noSocket, backfillPauseMs: 1, ...over })
  syncs.push(s)
  const seen = { changed: 0, typing: [] as boolean[], live: [] as boolean[], health: [] as DotSyncHealth[] }
  s.on('changed', () => seen.changed++)
  s.on('typing', (t) => seen.typing.push(t))
  s.on('live', (l) => seen.live.push(l))
  s.on('health', (h) => seen.health.push(h))
  return { s, mirror, seen }
}

/** The health snapshot naming only a failure of the new part, with ChatGPT's `detail`. */
const failingNew = (detail: string): DotSyncHealth => ({ new: `GET messaging/rooms/{room}/messages: ${detail}` })
const STOPPED_BACKFILL = 'GET messaging/rooms/{room}/messages: paging back gave the same page again, so the backfill stopped'

/** The cursor of each page request, in order: "newest", "before:<id>", "after:<id>" or "around:<id>". */
const cursors = () =>
  server.calls(MESSAGES).map((r) => {
    for (const k of ['before', 'after', 'around']) if (r.query.has(k)) return `${k}:${r.query.get(k)}`
    return 'newest'
  })

const ids = async (mirror: DotMirror) => (await mirror.read()).map((m) => m.id)
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `m-${String(from + i).padStart(4, '0')}`)

describe('DotSync', () => {
  it('mirrors a 70-message room fully: the newest page, then older pages back to an empty one', async () => {
    const { s, mirror, seen } = sync()
    await s.start(room)
    expect(await ids(mirror)).toEqual(range(38, 70))
    await waitUntil(async () => expect(await mirror.roomStart()).toBe('m-0000'))
    expect(await ids(mirror)).toEqual(range(0, 70))
    expect(cursors()).toEqual(['newest', 'before:m-0038', 'before:m-0006', 'before:m-0000'])
    expect(seen.changed).toBe(3)
    expect(seen.health).toEqual([])
  })

  it('stops a later backfill at the first page it already has, once the room start is known', async () => {
    const first = sync()
    await first.s.start(room)
    await waitUntil(async () => expect(await first.mirror.roomStart()).toBe('m-0000'))
    first.s.stop()
    server.requests = []
    server.messages.push(rawMessage(70))
    const second = sync()
    await second.s.start(room)
    await waitUntil(() => expect(cursors()).toEqual(['newest', 'before:m-0039']))
    await second.s.backfill()
    expect(cursors()).toEqual(['newest', 'before:m-0039'])
    expect(await ids(second.mirror)).toEqual(range(0, 71))
  })

  it('catches up on a wake with only the messages after the newest it has', async () => {
    const { s, mirror, seen } = sync()
    await s.start(room)
    await s.backfill()
    server.requests = []
    const changedBefore = seen.changed
    server.messages.push(rawMessage(70), rawMessage(71), rawMessage(72))
    await s.wake()
    expect(cursors()).toEqual(['after:m-0069'])
    expect(server.calls(MESSAGES)[0]?.query.get('limit')).toBe('32')
    expect(await ids(mirror)).toEqual(range(0, 73))
    expect(seen.changed).toBe(changedBefore + 1)
  })

  it('pages forward through a long gap until a short page', async () => {
    const { s, mirror } = sync()
    await s.start(room)
    await s.backfill()
    server.requests = []
    for (let i = 70; i < 110; i++) server.messages.push(rawMessage(i))
    await s.wake()
    expect(cursors()).toEqual(['after:m-0069', 'after:m-0101'])
    expect(await ids(mirror)).toEqual(range(0, 110))
  })

  it('reads a changed message again by the page around it', async () => {
    const { s, mirror } = sync({ connect: fakeSocket })
    await s.start(room)
    await waitUntil(() => expect(server.sockets.size).toBe(1))
    server.messages[60] = rawMessage(60, { content: { text: 'edited', attachments: [] }, updated_at: '2026-11-03T00:00:00.000Z', task_id: 'task-1' })
    server.push([{ type: 'message', topic_id: DOT_TOPIC, payload: { type: 'calpico-message-task-associated', payload: { room_id: ROOM, message_id: 'm-0060', task_id: 'task-1' } } }])
    await waitUntil(async () => expect((await mirror.read()).find((m) => m.id === 'm-0060')).toMatchObject({ text: 'edited', taskId: 'task-1' }))
    expect(cursors()).toContain('around:m-0060')
  })

  it("wakes on the socket's signals, and says when the dot types", async () => {
    const { s, mirror, seen } = sync({ connect: fakeSocket })
    await s.start(room)
    await waitUntil(() => expect(seen.live).toEqual([true]))
    await s.backfill()
    server.messages.push(rawMessage(70))
    server.push([{ type: 'message', topic_id: DOT_TOPIC, payload: { type: 'calpico-is-responding-heartbeat', payload: { room_id: ROOM, source: { account_user_id: DOT_MEMBER } } } }])
    await waitUntil(() => expect(seen.typing).toEqual([true]))
    expect(s.isTyping).toBe(true)
    server.push([{ type: 'message', topic_id: DOT_TOPIC, payload: { type: 'calpico-message-add', payload: { room_id: ROOM, message: { account_user_id: DOT_MEMBER } } } }])
    await waitUntil(async () => expect(await ids(mirror)).toContain('m-0070'))
    expect(seen.typing).toEqual([true, false])
  })

  it('says when the room or the dot changed, so the dot is looked up again, and records which member is the dot', async () => {
    const { s, mirror, seen } = sync({ connect: fakeSocket })
    let rooms = 0
    s.on('room', () => rooms++)
    await s.start(room)
    expect(await mirror.members()).toEqual({ dot: DOT_MEMBER, owner: OWNER_MEMBER })
    await waitUntil(() => expect(seen.live).toEqual([true]))
    server.push([{ type: 'message', topic_id: DOT_TOPIC, payload: { type: 'calpico-room-update', payload: { room: { id: ROOM } } } }])
    await waitUntil(() => expect(rooms).toBe(1))
  })

  it('stops typing once the heartbeats stop', async () => {
    const { s, seen } = sync({ connect: fakeSocket, typingMs: 20 })
    await s.start(room)
    await waitUntil(() => expect(seen.live).toEqual([true]))
    server.push([{ type: 'message', topic_id: DOT_TOPIC, payload: { type: 'calpico-is-responding-heartbeat', payload: { room_id: ROOM, source: { account_user_id: DOT_MEMBER } } } }])
    await waitUntil(() => expect(seen.typing).toEqual([true, false]))
  })

  it('polls while the socket is down, says live false then true on reconnect', async () => {
    const { s, mirror, seen } = sync({ connect: fakeSocket, pollMs: 20 })
    await s.start(room)
    await waitUntil(() => expect(seen.live).toEqual([true]))
    await s.backfill()
    server.accepting = false
    server.dropSockets()
    await waitUntil(() => expect(seen.live).toEqual([true, false]))
    expect(s.isLive).toBe(false)
    server.requests = []
    server.messages.push(rawMessage(70))
    // A poll catches up without the socket.
    await waitUntil(async () => expect(await ids(mirror)).toContain('m-0070'))
    expect(cursors()).toContain('after:m-0069')
    // Socket retries and message polls run on independent timers. Either can arrive first.
    await waitUntil(() => expect(server.calls('celsius/ws/user').length).toBeGreaterThan(0))
    server.accepting = true
    await waitUntil(() => expect(seen.live).toEqual([true, false, true]))
    expect(seen.health).toEqual([])
  })

  it('polls when the socket never comes up at all', async () => {
    server.accepting = false
    const { s, mirror, seen } = sync({ connect: fakeSocket, pollMs: 20 })
    await s.start(room)
    await waitUntil(() => expect(seen.live).toEqual([false]))
    server.messages.push(rawMessage(70))
    await waitUntil(async () => expect(await ids(mirror)).toContain('m-0070'))
  })

  it('says a failed catch-up as the new part failing, naming the endpoint, and keeps going', async () => {
    const { s, mirror, seen } = sync()
    await s.start(room)
    await s.backfill()
    server.answer = (r) => (r.query.has('after') ? { status: 500, json: { detail: 'Upstream failure' } } : undefined)
    await s.wake()
    expect(seen.health).toEqual([failingNew('Upstream failure')])
    expect(seen.health.at(-1)).toEqual(failingNew('Upstream failure'))
    server.answer = null
    server.messages.push(rawMessage(70))
    await s.wake()
    expect(await ids(mirror)).toContain('m-0070')
    expect(seen.health).toEqual([failingNew('Upstream failure'), {}])
  })

  it('says a failed backfill as the older part failing (not lasting), resumes it on the next wake, and clears it once the run gets there', async () => {
    server.answer = (r) => (r.query.get('before') === 'm-0006' ? { status: 502, json: { detail: 'Bad gateway' } } : undefined)
    const { s, mirror, seen } = sync()
    await s.start(room)
    const older = { older: { message: 'GET messaging/rooms/{room}/messages: Bad gateway', lasting: false } }
    await waitUntil(() => expect(seen.health).toEqual([older]))
    expect(await mirror.roomStart()).toBeNull()
    server.answer = null
    await s.wake()
    await waitUntil(async () => expect(await mirror.roomStart()).toBe('m-0000'))
    expect(await ids(mirror)).toEqual(range(0, 70))
    await waitUntil(() => expect(seen.health).toEqual([older, {}]))
  })

  it('rejects start when the newest page cannot be read', async () => {
    server.answer = () => ({ status: 403, json: { detail: 'Forbidden' } })
    const { s } = sync()
    await expect(s.start(room)).rejects.toThrow('GET messaging/rooms/{room}/messages: Forbidden')
  })

  it('stops everything on stop: the backfill pause, the socket, the polling', async () => {
    const { s, seen } = sync({ connect: fakeSocket, backfillPauseMs: 60_000, pollMs: 20 })
    await s.start(room)
    const backward = () => cursors().filter((c) => !c.startsWith('after:'))
    await waitUntil(() => expect(backward()).toEqual(['newest', 'before:m-0038']))
    await waitUntil(() => expect(seen.live).toEqual([true]))
    s.stop()
    await waitUntil(() => expect(server.sockets.size).toBe(0))
    await s.backfill()
    await s.wake()
    expect(backward()).toEqual(['newest', 'before:m-0038'])
    expect(seen.live).toEqual([true])
    expect(seen.health).toEqual([])
  })
})

/** A socket stand-in the test drives: says live or down, and passes signals, when told. */
function manualSocket() {
  let link: Parameters<DotConnect>[0] | null = null
  const connect: DotConnect = (c) => {
    link = c
    return { close() {} }
  }
  return {
    connect,
    live: (on: boolean) => link!.onLive(on),
    signal: (s: Parameters<Parameters<DotConnect>[0]['onSignal']>[0]) => link!.onSignal(s),
  }
}

describe('DotSync: the forward cursor', () => {
  it('catches up from the last page it read, so a message sent meanwhile (mirrored at once) never hides one before it', async () => {
    const { s, mirror } = sync()
    await s.start(room)
    await s.backfill()
    // Someone else's message lands, then Orbit's own send, which the adapter mirrors before any catch-up.
    server.messages.push(rawMessage(70), rawMessage(71, { account_user_id: OWNER_MEMBER, request_id: 'req-own' }))
    const [own] = await client.messages(ROOM, { after: 'm-0070', limit: 1 })
    await mirror.append([own!])
    server.requests = []
    await s.wake()
    expect(cursors()).toEqual(['after:m-0069'])
    expect(await ids(mirror)).toEqual(range(0, 72))
  })

  it('stops a catch-up when a full page brings nothing new and the cursor would not move (deleted messages)', async () => {
    const { s } = sync()
    await s.start(room)
    await s.backfill()
    let afters = 0
    // ChatGPT answers the same full page of messages Orbit has, however often it is asked.
    server.answer = (r) => {
      if (!r.query.has('after')) return undefined
      return ++afters > 10 ? { status: 200, json: { items: [] } } : { status: 200, json: { items: server.messages.slice(38, 70) } }
    }
    await s.wake()
    expect(afters).toBe(1)
  })

  it('stops a backfill that pages back to the same page, and says so, rather than asking again every 500 ms', async () => {
    let befores = 0
    // A `before` page that ignores its cursor: the newest page again, whose oldest message is the cursor itself.
    server.answer = (r) => {
      if (!r.query.has('before')) return undefined
      return ++befores > 10 ? { status: 200, json: { items: [] } } : { status: 200, json: { items: server.messages.slice(38, 70) } }
    }
    const { s, mirror, seen } = sync()
    await s.start(room)
    await s.backfill()
    expect(befores).toBe(1)
    const lasting = { older: { message: STOPPED_BACKFILL, lasting: true } }
    expect(seen.health).toEqual([lasting])
    expect(await mirror.roomStart()).toBeNull()
    // Neither a wake nor asking for the backfill starts it again this launch, or clears what it said.
    await s.wake()
    await s.backfill()
    expect(befores).toBe(1)
    expect(seen.health.at(-1)).toEqual(lasting)
    expect(seen.health).toEqual([lasting])
  })
})

describe('DotSync: recovery and polling', () => {
  it('says the new part failing once, and clears it once a whole round works, and only then', async () => {
    const { s, seen } = sync()
    await s.start(room)
    await s.backfill()
    await s.wake()
    expect(seen.health).toEqual([])
    server.answer = (r) => (r.query.has('after') ? { status: 503, json: { detail: 'Busy' } } : undefined)
    await s.wake()
    await s.wake()
    // The same failure again changes nothing: said once.
    expect(seen.health).toEqual([failingNew('Busy')])
    server.answer = null
    await s.wake()
    expect(seen.health).toEqual([failingNew('Busy'), {}])
    await s.wake()
    expect(seen.health).toEqual([failingNew('Busy'), {}])
  })

  it('a failed re-read is said; one that works mirrors the change, and the next round, not the re-read alone, clears it', async () => {
    const socket = manualSocket()
    const { s, mirror, seen } = sync({ connect: socket.connect })
    await s.start(room)
    await s.backfill()
    server.messages[60] = rawMessage(60, { content: { text: 'edited', attachments: [] }, updated_at: '2026-11-03T00:00:00.000Z' })
    server.answer = (r) => (r.query.has('around') ? { status: 500, json: { detail: 'Upstream failure' } } : undefined)
    socket.signal({ kind: 'message', messageId: 'm-0060' })
    await waitUntil(() => expect(seen.health).toEqual([failingNew('Upstream failure')]))
    server.answer = null
    socket.signal({ kind: 'message', messageId: 'm-0060' })
    await waitUntil(async () => expect((await mirror.read()).find((m) => m.id === 'm-0060')?.text).toBe('edited'))
    expect(seen.health.at(-1)).toEqual(failingNew('Upstream failure'))
    server.requests = []
    await s.wake()
    // The re-read worked, so the round has none waiting: it catches up and clears.
    expect(cursors()).toEqual(['after:m-0069'])
    expect(seen.health).toEqual([failingNew('Upstream failure'), {}])
  })

  it('polls while down: catches up, then re-reads the newest page for changes to recent messages', async () => {
    const { clock, advance } = handClock()
    const socket = manualSocket()
    const { s, mirror } = sync({ connect: socket.connect, clock, pollMs: 1000, backfillPauseMs: 0 })
    await s.start(room)
    await s.backfill()
    socket.live(false)
    server.requests = []
    server.messages[69] = rawMessage(69, { content: { text: 'edited late', attachments: [] }, updated_at: '2026-11-03T00:00:00.000Z' })
    await advance(1000)
    await waitUntil(async () => expect((await mirror.read()).find((m) => m.id === 'm-0069')?.text).toBe('edited late'))
    expect(cursors()).toEqual(['after:m-0069', 'newest'])
  })

  it('rechecks the newest page when a manual poll arrives during the previous request', async () => {
    const { s } = sync({ backfillPauseMs: 0 })
    await s.start(room)
    await s.backfill()
    const held = deferred()
    const requested = deferred()
    const messages = client.messages.bind(client)
    client.messages = async (id, query) => {
      if (!query.after) {
        requested.resolve()
        await held.promise
      }
      return messages(id, query)
    }
    server.requests = []
    const first = s.poll()
    await requested.promise
    const second = s.poll()
    held.resolve()
    await Promise.all([first, second])
    expect(cursors()).toEqual(['after:m-0069', 'newest', 'after:m-0069', 'newest'])
  })

  it('stops polling once the socket is back, and polls again when it drops', async () => {
    const { clock, advance, pending } = handClock()
    const socket = manualSocket()
    const { s } = sync({ connect: socket.connect, clock, pollMs: 1000, backfillPauseMs: 0 })
    await s.start(room)
    await s.backfill()
    socket.live(false)
    expect(pending()).toBe(1)
    socket.live(true)
    expect(pending()).toBe(0)
    server.requests = []
    await advance(5000)
    expect(cursors()).toEqual([])
    socket.live(false)
    await advance(1000)
    await waitUntil(() => expect(cursors()).toEqual(['after:m-0069', 'newest']))
  })

  it('stop while polling ends the polling', async () => {
    const { clock, advance, pending } = handClock()
    const socket = manualSocket()
    const { s } = sync({ connect: socket.connect, clock, pollMs: 1000, backfillPauseMs: 0 })
    await s.start(room)
    await s.backfill()
    socket.live(false)
    s.stop()
    expect(pending()).toBe(0)
    server.requests = []
    await advance(5000)
    expect(cursors()).toEqual([])
  })

  it('a poll under way when the socket comes back and drops again never leaves two polling chains', async () => {
    const { clock, advance, pending } = handClock()
    const socket = manualSocket()
    const { s } = sync({ connect: socket.connect, clock, pollMs: 1000, backfillPauseMs: 0 })
    await s.start(room)
    await s.backfill()
    socket.live(false)
    let flapped = false
    // While the poll's first read is out, the socket comes back and drops again: a new chain starts.
    server.answer = () => {
      if (!flapped) {
        flapped = true
        socket.live(true)
        socket.live(false)
      }
      return undefined
    }
    await advance(1000)
    await waitUntil(() => expect(flapped).toBe(true))
    expect(pending()).toBe(1)
    // And it stays one: each later poll sets the next alone.
    server.requests = []
    await advance(3000)
    expect(cursors()).toEqual(['after:m-0069', 'newest', 'after:m-0069', 'newest', 'after:m-0069', 'newest'])
    expect(pending()).toBe(1)
  })
})

describe('DotSync: round 2', () => {
  it('pages forward past a full page it already has (mirrored by another path), up to a short page', async () => {
    const { s, mirror } = sync()
    await s.start(room)
    await s.backfill()
    for (let i = 70; i < 110; i++) server.messages.push(rawMessage(i))
    // The first page after the cursor is already mirrored (Orbit's own sends, mirrored as they went out).
    await mirror.append(await client.messages(ROOM, { after: 'm-0069', limit: 32 }))
    server.requests = []
    await s.wake()
    expect(cursors()).toEqual(['after:m-0069', 'after:m-0101'])
    expect(await ids(mirror)).toEqual(range(0, 110))
  })

  it('a poll round whose catch-up fails keeps the warning though its newest page works; the next clean round clears it', async () => {
    const { clock, advance } = handClock()
    const socket = manualSocket()
    const { s, seen } = sync({ connect: socket.connect, clock, pollMs: 1000, backfillPauseMs: 0 })
    await s.start(room)
    await s.backfill()
    // More than a page came: the newest page no longer holds the cursor (m-0069).
    for (let i = 70; i < 110; i++) server.messages.push(rawMessage(i))
    server.answer = (r) => (r.query.has('after') ? { status: 503, json: { detail: 'Busy' } } : undefined)
    socket.live(false)
    server.requests = []
    await advance(1000)
    expect(cursors()).toEqual(['after:m-0069', 'newest'])
    expect(seen.health).toEqual([failingNew('Busy')])
    server.answer = null
    await s.wake()
    expect(seen.health).toEqual([failingNew('Busy'), {}])
  })

  it('a newest page that holds the cursor still leaves a failed catch-up said until the next poll round works (one round later)', async () => {
    const { clock, advance } = handClock()
    const socket = manualSocket()
    const { s, seen } = sync({ connect: socket.connect, clock, pollMs: 1000, backfillPauseMs: 0 })
    await s.start(room)
    await s.backfill()
    server.answer = (r) => (r.query.has('after') ? { status: 503, json: { detail: 'Busy' } } : undefined)
    socket.live(false)
    // The poll's catch-up fails; its newest page (m-0038 to m-0069) holds the cursor, but the round failed.
    await advance(1000)
    expect(seen.health).toEqual([failingNew('Busy')])
    server.answer = null
    server.requests = []
    await advance(1000)
    expect(cursors()).toEqual(['after:m-0069', 'newest'])
    expect(seen.health).toEqual([failingNew('Busy'), {}])
  })

  it('a re-read ChatGPT refuses (a 4xx) is said once and dropped: it starts a round that clears it, and is never tried again', async () => {
    const socket = manualSocket()
    const { s, seen } = sync({ connect: socket.connect })
    await s.start(room)
    await s.backfill()
    server.answer = (r) => (r.query.has('around') ? { status: 404, json: { detail: 'Message not found' } } : undefined)
    server.requests = []
    // The socket is up and the room quiet: no wake comes, yet the warning goes.
    socket.signal({ kind: 'message', messageId: 'm-0040' })
    await waitUntil(() => expect(seen.health).toEqual([failingNew('Message not found'), {}]))
    expect(cursors()).toEqual(['around:m-0040', 'after:m-0069'])
    server.requests = []
    await s.wake()
    await s.wake()
    expect(cursors()).toEqual(['after:m-0069', 'after:m-0069'])
    expect(seen.health).toEqual([failingNew('Message not found'), {}])
  })

  it('a re-read whose mirror write fails is tried again in the next round, not dropped', async () => {
    const socket = manualSocket()
    let failWrite = true
    const mirror = new DotMirror(root, ROOM)
    const append = mirror.append.bind(mirror)
    mirror.append = async (messages) => {
      if (failWrite && messages.some((m) => m.text === 'edited')) {
        failWrite = false
        throw new Error('disk full')
      }
      return append(messages)
    }
    const { s, seen } = sync({ connect: socket.connect, mirror })
    await s.start(room)
    await s.backfill()
    server.messages[60] = rawMessage(60, { content: { text: 'edited', attachments: [] }, updated_at: '2026-11-03T00:00:00.000Z' })
    socket.signal({ kind: 'message', messageId: 'm-0060' })
    await waitUntil(() => expect(seen.health).toEqual([{ new: 'dot sync: disk full' }]))
    server.requests = []
    await s.wake()
    expect(cursors()).toEqual(['after:m-0069', 'around:m-0060'])
    expect((await mirror.read()).find((m) => m.id === 'm-0060')?.text).toBe('edited')
    expect(seen.health).toEqual([{ new: 'dot sync: disk full' }, {}])
  })

  it("a page read before a message changed never stands in for that message's re-read", async () => {
    const { clock, advance } = handClock()
    const socket = manualSocket()
    const { s, mirror, seen } = sync({ connect: socket.connect, clock, pollMs: 1000, backfillPauseMs: 0 })
    await s.start(room)
    await s.backfill()
    const stale = server.messages.slice(38, 70)
    server.messages[40] = rawMessage(40, { content: { text: 'edited', attachments: [] }, updated_at: '2026-11-03T00:00:00.000Z' })
    // The re-read fails in a way that may pass, and the poll's newest page is one read before the change (m-0040 as it was).
    server.answer = (r) => {
      if (r.query.has('around')) return { status: 500, json: { detail: 'Upstream failure' } }
      if (!['before', 'after'].some((k) => r.query.has(k))) return { status: 200, json: { items: stale } }
      return undefined
    }
    socket.signal({ kind: 'message', messageId: 'm-0040' })
    await waitUntil(() => expect(seen.health).toEqual([failingNew('Upstream failure')]))
    socket.live(false)
    await advance(1000)
    server.answer = null
    server.requests = []
    await advance(1000)
    expect(cursors()).toEqual(['after:m-0069', 'around:m-0040', 'newest'])
    expect((await mirror.read()).find((m) => m.id === 'm-0040')?.text).toBe('edited')
    expect(seen.health).toEqual([failingNew('Upstream failure'), {}])
  })

  it('a newest page whose mirror write fails stays due: the next round reads it again', async () => {
    const { clock, advance } = handClock()
    const socket = manualSocket()
    let failWrite = false
    const mirror = new DotMirror(root, ROOM)
    const append = mirror.append.bind(mirror)
    mirror.append = async (messages) => {
      if (failWrite && messages.some((m) => m.id === 'm-0038')) {
        failWrite = false
        throw new Error('disk full')
      }
      return append(messages)
    }
    const { s, seen } = sync({ connect: socket.connect, mirror, clock, pollMs: 1000, backfillPauseMs: 0 })
    await s.start(room)
    await s.backfill()
    failWrite = true
    socket.live(false)
    await advance(1000)
    expect(seen.health).toEqual([{ new: 'dot sync: disk full' }])
    // The socket is back: its first round reads the newest page again, though no poll asks for it.
    socket.live(true)
    server.requests = []
    await s.wake()
    expect(cursors()).toEqual(['after:m-0069', 'newest'])
    expect(seen.health).toEqual([{ new: 'dot sync: disk full' }, {}])
  })

  it('a re-read that may pass is tried again in each round, and holds the warning until it works', async () => {
    const socket = manualSocket()
    const { s, mirror, seen } = sync({ connect: socket.connect })
    await s.start(room)
    await s.backfill()
    server.messages[40] = rawMessage(40, { content: { text: 'edited', attachments: [] }, updated_at: '2026-11-03T00:00:00.000Z' })
    server.answer = (r) => (r.query.has('around') ? { status: 500, json: { detail: 'Upstream failure' } } : undefined)
    socket.signal({ kind: 'message', messageId: 'm-0040' })
    await waitUntil(() => expect(seen.health).toEqual([failingNew('Upstream failure')]))
    // Another message lands and is caught up: the round's re-read still fails, so it clears nothing.
    server.messages.push(rawMessage(70))
    server.requests = []
    await s.wake()
    expect(cursors()).toEqual(['after:m-0069', 'around:m-0040'])
    expect(await ids(mirror)).toContain('m-0070')
    expect(seen.health.at(-1)).toEqual(failingNew('Upstream failure'))
    server.answer = null
    await s.wake()
    expect((await mirror.read()).find((m) => m.id === 'm-0040')?.text).toBe('edited')
    expect(seen.health).toEqual([failingNew('Upstream failure'), {}])
  })
})

describe('DotSync: recovery once the room is current', () => {
  /** A newest-page read: no cursor at all. */
  const isNewest = (r: { query: URLSearchParams }) => !['before', 'after', 'around'].some((k) => r.query.has(k))

  it('a failed newest-page read stays due: the first round once the socket is back reads it again, and clears', async () => {
    const { clock, advance } = handClock()
    const socket = manualSocket()
    const { s, seen } = sync({ connect: socket.connect, clock, pollMs: 1000, backfillPauseMs: 0 })
    await s.start(room)
    await s.backfill()
    socket.live(false)
    // The poll's catch-up works; its newest-page read fails.
    server.answer = (r) => (isNewest(r) ? { status: 503, json: { detail: 'Busy' } } : undefined)
    await advance(1000)
    expect(seen.health).toEqual([failingNew('Busy')])
    // The socket comes back (no more polls): its first round reads the newest page again, which works now.
    server.answer = null
    socket.live(true)
    server.requests = []
    socket.signal({ kind: 'subscribed' })
    await waitUntil(() => expect(seen.health).toEqual([failingNew('Busy'), {}]))
    expect(cursors()).toEqual(['after:m-0069', 'newest'])
    // Once current, a round reads no newest page again.
    server.requests = []
    await s.wake()
    expect(cursors()).toEqual(['after:m-0069'])
  })

  it('a backfill stopped for the launch stays said as lasting, and never holds back the new part clearing', async () => {
    const socket = manualSocket()
    const { s, seen } = sync({ connect: socket.connect })
    // A `before` page that ignores its cursor: the backfill stops for this launch.
    server.answer = (r) => (r.query.has('before') ? { status: 200, json: { items: server.messages.slice(38, 70) } } : undefined)
    await s.start(room)
    await s.backfill()
    const older = { message: STOPPED_BACKFILL, lasting: true }
    expect(seen.health).toEqual([{ older }])
    // A catch-up fails, then works: the room is current again, whatever became of the backfill.
    server.answer = (r) => (r.query.has('after') ? { status: 503, json: { detail: 'Busy' } } : undefined)
    await s.wake()
    expect(seen.health.at(-1)).toEqual({ older, ...failingNew('Busy') })
    server.answer = null
    await s.wake()
    expect(seen.health).toEqual([{ older }, { older, ...failingNew('Busy') }, { older }])
  })
})
