// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DOT_TOPIC, DotRealtime, type DotSignal, interpretFrame, SUBSCRIBE_FRAME } from '../../../../src/main/providers/dot/realtime'
import { waitUntil } from '../../../processes'
import { handClock } from '../../dot/handClock'
import { DOT_MEMBER, FakeChatgpt, OWNER_MEMBER, ROOM } from './fakes'

/** A frame as ChatGPT's socket sends it: one message envelope on the messaging topic. */
const frame = (type: string, payload: unknown, topic = DOT_TOPIC) => JSON.stringify([{ id: 9, type: 'message', topic_id: topic, payload: { type, payload } }])
const read = (f: string) => interpretFrame(f, ROOM, DOT_MEMBER)

describe('interpretFrame', () => {
  it('reads the subscription confirmed', () => {
    expect(read(JSON.stringify([{ id: 2, reply: { type: 'subscribe', topic_id: DOT_TOPIC } }]))).toEqual([{ kind: 'subscribed' }])
    expect(read(JSON.stringify([{ id: 2, reply: { type: 'subscribe', topic_id: 'other' } }]))).toEqual([])
  })

  it('reads a message added as a wake, ending typing when it is the dot`s', () => {
    expect(read(frame('calpico-message-add', { room_id: ROOM, message: { account_user_id: DOT_MEMBER } }))).toEqual([{ kind: 'typing', typing: false }, { kind: 'wake' }])
    expect(read(frame('calpico-message-add', { room_id: ROOM, message: { account_user_id: OWNER_MEMBER } }))).toEqual([{ kind: 'wake' }])
  })

  it('reads a message update or task association as that message changed', () => {
    expect(read(frame('calpico-message-update', { room_id: ROOM, message_id: 'm-1' }))).toEqual([{ kind: 'message', messageId: 'm-1' }])
    expect(read(frame('calpico-message-task-associated', { room_id: ROOM, message_id: 'm-1', task_id: 't-1' }))).toEqual([{ kind: 'message', messageId: 'm-1' }])
    expect(read(frame('calpico-message-update', { room_id: ROOM }))).toEqual([{ kind: 'wake' }])
  })

  it("reads the dot's heartbeat as typing, and ignores the owner's", () => {
    expect(read(frame('calpico-is-responding-heartbeat', { room_id: ROOM, source: { role: 'user', account_user_id: DOT_MEMBER } }))).toEqual([{ kind: 'typing', typing: true }])
    expect(read(frame('calpico-is-responding-heartbeat', { room_id: ROOM, typing: false, source: { account_user_id: DOT_MEMBER } }))).toEqual([{ kind: 'typing', typing: false }])
    expect(read(frame('calpico-is-responding-heartbeat', { room_id: ROOM, source: { account_user_id: OWNER_MEMBER } }))).toEqual([])
  })

  it('reads room changes and leaving, and nothing in a read receipt', () => {
    expect(read(frame('calpico-room-read-receipt', { room_id: ROOM, account_user_id: DOT_MEMBER, last_read_at: '2026-11-10T09:00:00Z' }))).toEqual([])
    expect(read(frame('calpico-room-update', { room: { id: ROOM } }))).toEqual([{ kind: 'room' }])
    expect(read(frame('calpico-room-metadata-update', { room_id: ROOM }))).toEqual([{ kind: 'room' }, { kind: 'wake' }])
    expect(read(frame('calpico-room-leave', { room_id: ROOM }))).toEqual([{ kind: 'room' }, { kind: 'wake' }])
    expect(read(frame('calpico-room-read', { room_id: ROOM }))).toEqual([])
    expect(read(frame('calpico-something-new', { room_id: ROOM }))).toEqual([{ kind: 'wake' }])
  })

  it('ignores other rooms, other topics, and frames that are not arrays of envelopes', () => {
    expect(read(frame('calpico-message-add', { room_id: 'room-other', message: { account_user_id: DOT_MEMBER } }))).toEqual([])
    expect(read(frame('calpico-room-update', { room: { id: 'room-other' } }))).toEqual([])
    expect(read(frame('calpico-is-responding-heartbeat', { room_id: 'room-other', source: { account_user_id: DOT_MEMBER } }))).toEqual([])
    expect(read(frame('calpico-message-add', { room_id: ROOM }, 'other-topic'))).toEqual([])
    expect(read('not json')).toEqual([])
    expect(read('{"type":"message"}')).toEqual([])
  })

  it('reads every envelope in a frame', () => {
    const two = JSON.stringify([
      { type: 'message', topic_id: DOT_TOPIC, payload: { type: 'calpico-message-add', payload: { room_id: ROOM, message: {} } } },
      { type: 'message', topic_id: DOT_TOPIC, payload: { type: 'calpico-message-update', payload: { room_id: ROOM, message_id: 'm-2' } } },
    ])
    expect(read(two)).toEqual([{ kind: 'wake' }, { kind: 'message', messageId: 'm-2' }])
  })
})

describe('DotRealtime', () => {
  let server: FakeChatgpt
  let socket: DotRealtime | null
  let signals: DotSignal[]
  let lives: [boolean, string | undefined][]
  let urlReads: number

  beforeEach(async () => {
    server = await FakeChatgpt.start()
    socket = null
    signals = []
    lives = []
    urlReads = 0
  })

  afterEach(async () => {
    socket?.close()
    await server.close()
  })

  const open = (over: Partial<ConstructorParameters<typeof DotRealtime>[0]> = {}) => {
    socket = new DotRealtime({
      url: async () => {
        urlReads++
        return server.wsUrl
      },
      roomId: ROOM,
      dotMemberId: DOT_MEMBER,
      onSignal: (s) => signals.push(s),
      onLive: (live, reason) => lives.push([live, reason]),
      host: '127.0.0.1',
      allowPlain: true,
      backoffMs: 10,
      maxBackoffMs: 40,
      userAgent: 'Orbit/1.2.3',
      ...over,
    })
    socket.start()
    return socket
  }

  it('connects, subscribes, says live, and passes signals on', async () => {
    open()
    await waitUntil(() => expect(lives).toEqual([[true, undefined]]))
    expect(server.received).toEqual([SUBSCRIBE_FRAME])
    expect(JSON.parse(SUBSCRIBE_FRAME)).toEqual([
      { id: 1, command: { type: 'connect', presence: { type: 'presence', state: 'background' } } },
      { id: 2, command: { type: 'subscribe', topic_id: 'calpico-chatgpt-messaging' } },
    ])
    server.push([{ type: 'message', topic_id: DOT_TOPIC, payload: { type: 'calpico-is-responding-heartbeat', payload: { room_id: ROOM, source: { account_user_id: DOT_MEMBER } } } }])
    await waitUntil(() => expect(signals).toEqual([{ kind: 'subscribed' }, { kind: 'typing', typing: true }]))
  })

  it('pings while connected', async () => {
    open({ pingMs: 20 })
    await waitUntil(() => expect(server.pings).toBeGreaterThanOrEqual(2))
    expect(lives).toEqual([[true, undefined]])
  })

  it('says down when the socket drops, and reconnects with a fresh URL', async () => {
    open()
    await waitUntil(() => expect(lives).toEqual([[true, undefined]]))
    server.dropSockets()
    await waitUntil(() => expect(lives.map(([l]) => l)).toEqual([true, false, true]))
    expect(urlReads).toBe(2)
    expect(server.received).toEqual([SUBSCRIBE_FRAME, SUBSCRIBE_FRAME])
  })

  it('keeps retrying while the server refuses, then comes back', async () => {
    server.accepting = false
    open()
    await waitUntil(() => expect(urlReads).toBeGreaterThanOrEqual(3))
    expect(lives).toHaveLength(1)
    expect(lives[0]?.[0]).toBe(false)
    expect(lives[0]?.[1]).toMatch(/^realtime: /)
    server.accepting = true
    await waitUntil(() => expect(lives.map(([l]) => l)).toEqual([false, true]))
  })

  it('drops a socket whose subscription is never confirmed', async () => {
    server.confirmSubscribe = false
    open({ answerMs: 30 })
    await waitUntil(() => expect(server.received.length).toBeGreaterThanOrEqual(2))
    expect(lives).toEqual([[false, 'realtime: the subscription went unanswered']])
  })

  it('refuses a socket URL on another host or a plain scheme', async () => {
    open({ url: async () => 'wss://evil.example/ws', host: 'ws.chatgpt.com', allowPlain: false })
    await waitUntil(() => expect(lives).toEqual([[false, 'realtime: unexpected socket address wss://evil.example']]))
    socket?.close()
    lives = []
    open({ url: async () => 'ws://ws.chatgpt.com/ws', host: 'ws.chatgpt.com', allowPlain: false })
    await waitUntil(() => expect(lives).toEqual([[false, 'realtime: unexpected socket address ws://ws.chatgpt.com']]))
    expect(server.received).toEqual([])
  })

  it('a socket URL the socket library refuses (a fragment) goes through the retry path, caught, and says down', async () => {
    const { clock, pending } = handClock()
    open({ url: async () => `${server.wsUrl}#frag`, clock })
    await waitUntil(() => expect(lives).toEqual([[false, 'realtime: The URL contains a fragment identifier']]))
    // The retry waits on its backoff.
    expect(pending()).toBe(1)
  })

  it('a second subscription reply starts no second ping chain', async () => {
    const { clock, pending } = handClock()
    open({ clock })
    await waitUntil(() => expect(lives).toEqual([[true, undefined]]))
    expect(pending()).toBe(1)
    server.push([{ id: 2, reply: { type: 'subscribe', topic_id: DOT_TOPIC } }])
    await waitUntil(() => expect(signals.filter((s) => s.kind === 'subscribed')).toHaveLength(2))
    expect(pending()).toBe(1)
  })

  it('drops a socket whose ping goes unanswered, and connects again', async () => {
    const { clock, advance } = handClock()
    server.answerPings = false
    open({ clock, pingMs: 1000, answerMs: 500 })
    await waitUntil(() => expect(lives).toEqual([[true, undefined]]))
    await advance(1000)
    await waitUntil(() => expect(server.pings).toBe(1))
    await advance(500)
    expect(lives).toEqual([
      [true, undefined],
      [false, 'realtime: a ping went unanswered'],
    ])
    server.answerPings = true
    await advance(10)
    await waitUntil(() => expect(lives.map(([l]) => l)).toEqual([true, false, true]))
  })

  it('backs off doubling up to its cap while the URL fails, and starts over once subscribed', async () => {
    const { clock, advance, dueIn } = handClock()
    let failing = true
    open({
      clock,
      backoffMs: 10,
      maxBackoffMs: 40,
      url: async () => {
        urlReads++
        if (failing) throw new Error('GET celsius/ws/user: HTTP 503')
        return server.wsUrl
      },
    })
    const waits: number[] = []
    for (let i = 0; i < 5; i++) {
      await waitUntil(() => expect(urlReads).toBe(i + 1))
      waits.push(dueIn())
      if (i < 4) await advance(dueIn())
    }
    expect(waits).toEqual([10, 20, 40, 40, 40])
    failing = false
    await advance(dueIn())
    await waitUntil(() => expect(lives.at(-1)).toEqual([true, undefined]))
    server.dropSockets()
    await waitUntil(() => expect(lives.at(-1)?.[0]).toBe(false))
    expect(dueIn()).toBe(10)
  })

  it('a close while a retry waits ends it', async () => {
    const { clock, advance, pending } = handClock()
    open({ clock, url: () => Promise.reject(new Error('down')) })
    await waitUntil(() => expect(pending()).toBe(1))
    socket?.close()
    expect(pending()).toBe(0)
    await advance(60_000)
    expect(lives).toEqual([[false, 'realtime: down']])
  })

  it('stops for good on close', async () => {
    open()
    await waitUntil(() => expect(lives).toEqual([[true, undefined]]))
    socket?.close()
    await waitUntil(() => expect(server.sockets.size).toBe(0))
    expect(lives).toEqual([[true, undefined]])
    expect(urlReads).toBe(1)
  })
})
