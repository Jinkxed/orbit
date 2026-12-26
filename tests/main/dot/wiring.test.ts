// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DotUpdatesClock } from '../../../src/main/clock'
import { DOT_UPDATES_FLOOR_MS, DOT_UPDATES_HEADER, DOT_UPDATES_QUIET_MS } from '../../../src/main/dot/updates'
import { DOT_CODEX_MISSING } from '../../../src/main/dot/service'
import type { DotSync, DotSyncEvents } from '../../../src/main/providers/dot/sync'
import type { DotAccountApi } from '../../../src/main/dot/connection'
import { DOT_ROOM_REFRESH_MS, DOT_UPDATES_CHECK_MS, looksForDot, wireDot } from '../../../src/main/dot/wiring'
import { dbPath } from '../../../src/main/paths'
import type { DotLink } from '../../../src/main/providers/dot/adapter'
import { type DotTokens, DotTokenSource } from '../../../src/main/providers/dot/auth'
import { DotMirror } from '../../../src/main/providers/dot/mirror'
import { type DotApi, DotError, type DotMessage, type DotStopReason } from '../../../src/main/providers/dot/types'
import { openDb } from '../../../src/main/store/db'
import { closeTodo, createTodo, updateTodo } from '../../../src/main/store/todos'
import { createRun, openPending, setNativeRef } from '../../../src/main/store/runs'
import { titleOf } from '../../../src/main/store/sessionTitles'
import { setSetting } from '../../../src/main/store/settings'
import { parseCardKey } from '../../../src/shared/board'
import { DOT_ENABLED_KEY, DOT_UPDATES_KEY, type DotStatus } from '../../../src/shared/dot'
import type { ChangeEvent, OutsideRow } from '../../../src/shared/types'
import { waitUntil } from '../../processes'
import { fakeJwt, fakeTokens } from '../providers/dot/fakes'
import { handClock } from './handClock'

const ROOM = 'room-1'
const message = (i: number): DotMessage => ({ id: `m-${i}`, createdAt: new Date(Date.UTC(2026, 10, 1, 9, i)).toISOString(), authorId: i % 2 ? 'dot-member' : 'owner-member', text: `m${i}`, attachments: [] })

/** A message of the dot's that only starts task `taskId` (an attachment of kind thread), as ChatGPT carries one. */
const taskMessage = (i: number, taskId: string): DotMessage => ({ ...message(i), authorId: 'dot-member', text: '', attachments: [{ kind: 'thread', threadId: taskId }] })

/**
 * ChatGPT's read endpoints with one dot and a room (two messages unless given); the socket's URL never answers, so the
 * sync polls. Bound to an account, it is itself (calls as anyone are the same here).
 */
const api = (room: DotMessage[] = [message(0), message(1)]): DotAccountApi => ({
  boundTo() {
    return this
  },
  primary: async () => ({ roomId: ROOM, name: 'Pip' }),
  room: async () => ({ id: ROOM, dotMemberId: 'dot-member', ownerMemberId: 'owner-member' }),
  messages: async (_room, q) => (q.before || q.after ? [] : room),
  send: () => Promise.reject(new Error('no sends in tests')),
  upload: () => Promise.reject(new Error('no uploads in tests')),
  inspectConfirmation: () => Promise.reject(new Error('none')),
  answerConfirmation: () => Promise.reject(new Error('none')),
  realtimeUrl: () => Promise.reject(new Error('no socket in tests')),
  task: () => Promise.reject(new Error('none')),
})

let root: string
let db: DatabaseSync
let links: DotLink[]
let attached: string[]
let disconnects: DotStopReason[]
/** The connection each disconnect named. */
let disconnected: (DotLink | undefined)[]
let events: ChangeEvent[]
let wired: ReturnType<typeof wireDot>[]
let posted: string[]
let notices: string[]
let logged: string[]
let standingReads: number
let order: string[]
let postIds: (string | undefined)[]
let statuses: DotStatus[]

/** What the sync handed to the adapter says, as if from ChatGPT (its own emit). */
const syncSays = (event: keyof DotSyncEvents, ...args: unknown[]): void => (links.at(-1)!.sync as unknown as { emit(e: string, ...a: unknown[]): void }).emit(event, ...args)

interface WireOptions {
  allowed?: boolean
  codex?: string | null | (() => string | null)
  tokens?: ReturnType<typeof fakeTokens>
  /** A token source of the test's own, given the hook the wiring passes it. */
  tokenSource?: (onAccountChange: () => void) => DotTokens
  api?: DotAccountApi
  rows?: () => OutsideRow[]
  post?: (text: string) => Promise<void>
  clock?: DotUpdatesClock
  /** What the adapter does on connect, past recording it. */
  connect?: (l: DotLink) => void
}

const wire = (over: WireOptions = {}) => {
  const w = wireDot({
    db,
    adapter: {
      connect: (l) => {
        links.push(l)
        over.connect?.(l)
      },
      disconnect: (reason, link) => {
        disconnects.push(reason)
        disconnected.push(link)
        order.push('disconnect')
      },
      attach: (id) => attached.push(id),
      postText: async (text, requestId) => {
        await (over.post ?? (async () => {}))(text)
        posted.push(text)
        postIds.push(requestId)
      },
      notice: (m) => {
        notices.push(m)
        return true
      },
      letGo: () => order.push('letGo'),
      setStatus: (s) => statuses.push(s),
    },
    codexBinary: async () => (over.codex === undefined ? '/fake/codex' : typeof over.codex === 'function' ? over.codex() : over.codex),
    // The sign-in comes from the test's tokens: Codex is never asked.
    codex: { call: () => Promise.reject(new Error('no Codex in tests')) },
    version: '0.0.0-test',
    dataRoot: root,
    broadcast: (e) => events.push(e),
    allowed: over.allowed ?? true,
    // The rows as the board gives them: one of a task the dot named this launch is its own work (dotTaskIds).
    rows: () =>
      (over.rows?.() ?? []).map((r) => {
        const card = parseCardKey(r.cardKey)
        return card?.kind === 'session' && w.taskIds().has(card.nativeRef) ? { ...r, dotTask: true as const } : r
      }),
    standingChanged: () => standingReads++,
    api: over.api ?? api(),
    tokens: over.tokenSource ?? (() => over.tokens ?? fakeTokens()),
    log: (m) => logged.push(m),
    ...(over.clock ? { clock: over.clock } : {}),
  })
  wired.push(w)
  return w
}

/** A board row of a Claude session, as the updates read it. */
const boardRow = (id: string, needsYou: boolean): OutsideRow => ({
  id,
  kind: 'outside',
  provider: 'claude',
  title: `Session ${id}`,
  sync: null,
  firstMessage: '',
  folder: '~',
  extraFolders: [],
  lastActivityAt: '2026-11-01T12:00:00.000Z',
  lastTurn: 'completed',
  recordActivityAt: null,
  processRunning: null,
  opensIn: null,
  resumeCommand: null,
  needsYou,
  seenAt: null,
  markedDoneAt: null,
  parentId: null,
  cardKey: `claude:${id}`,
})

const dotRun = () => {
  const run = createRun(db, { instruction: 'hi', provider: 'dot', model: 'dot', effort: null, permissionProfile: 'auto', folder: root })
  setNativeRef(db, run.id, ROOM)
  return run
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-dot-wiring-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  links = []
  attached = []
  disconnects = []
  disconnected = []
  events = []
  wired = []
  posted = []
  notices = []
  logged = []
  standingReads = 0
  order = []
  postIds = []
  statuses = []
})

afterEach(() => {
  for (const w of wired) w.dispose()
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

describe('looksForDot', () => {
  it('looks on the real data root, or when asked, and never on a data root of its own', () => {
    expect(looksForDot({})).toBe(true)
    expect(looksForDot({ ORBIT_HOME: '/tmp/x' })).toBe(false)
    expect(looksForDot({ ORBIT_HOME: '/tmp/x', ORBIT_DOT: '1' })).toBe(true)
  })
})

describe('wireDot', () => {
  it('reads as off, asking nothing, in a launch that may not look for the dot', async () => {
    setSetting(db, DOT_ENABLED_KEY, 'on')
    const { service } = wire({ allowed: false })
    expect(await service.refresh()).toEqual({ state: 'off' })
    expect(links).toEqual([])
  })

  it('reads as off with no Codex installed while the setting is unset', async () => {
    const { service } = wire({ codex: null })
    expect(await service.refresh()).toEqual({ state: 'off' })
    expect(links).toEqual([])
  })

  it('once ready, mirrors the room, hands it to the adapter, and takes back the dot run already on it', async () => {
    const run = dotRun()
    const { service } = wire()
    expect(await service.refresh()).toMatchObject({ state: 'ready', name: 'Pip', roomId: ROOM })
    expect(events).toContainEqual({ kind: 'dot' })
    expect(links.map((l) => l.room.id)).toEqual([ROOM])
    expect(attached).toEqual([run.id])
    expect(titleOf(db, 'dot', ROOM)?.title).toBe('Pip')
    // The sync mirrors the room into the data root, with which member is the dot.
    // A fresh mirror each look: one keeps what it read first.
    await waitUntil(async () => expect((await new DotMirror(root, ROOM).read()).map((m) => m.id)).toEqual(['m-0', 'm-1']))
    expect(await new DotMirror(root, ROOM).members()).toEqual({ dot: 'dot-member', owner: 'owner-member' })
    // Turned off: the adapter lets the room go.
    setSetting(db, DOT_ENABLED_KEY, 'off')
    expect(await service.refresh()).toEqual({ state: 'off' })
    expect(disconnects).toEqual(['off'])
  })

  it("makes a connection's calls (lookup, sync, adapter) through the client bound to the account it was found for", async () => {
    const tokens = fakeTokens()
    const unbound: string[] = []
    const bound: { as: string; call: string }[] = []
    const base = api()
    const tracked = (as: string | null): DotApi =>
      Object.fromEntries(
        Object.entries(base)
          .filter(([k]) => k !== 'boundTo')
          .map(([k, fn]) => [k, (...a: unknown[]) => (as === null ? unbound.push(k) : bound.push({ as, call: k }), (fn as (...x: unknown[]) => unknown)(...a))]),
      ) as unknown as DotApi
    const client: DotAccountApi = { ...tracked(null), boundTo: (a) => tracked(`${a.accountId}/${a.userId}`) }
    const w = wire({ tokens, api: client })
    await w.service.refresh()
    const me = `${tokens.account}/${tokens.user}`
    expect(unbound).toEqual([])
    expect(new Set(bound.map((b) => b.as))).toEqual(new Set([me]))
    expect(bound.map((b) => b.call)).toEqual(expect.arrayContaining(['primary', 'room', 'messages']))
    expect(links[0]!.identity).toEqual({ accountId: tokens.account, userId: tokens.user })
    // The adapter's own calls go through the bound client too.
    await links[0]!.api.inspectConfirmation(ROOM, 'm-0').catch(() => {})
    expect(bound.at(-1)).toEqual({ as: me, call: 'inspectConfirmation' })
  })

  it("ends a connection's bound client when the connection is stopped or replaced, so nothing waiting on it is sent", async () => {
    const tokens = fakeTokens()
    const clients: { as: string; ended: boolean }[] = []
    const base = api()
    const client: DotAccountApi = {
      ...base,
      boundTo: (a, signal) => {
        // Ended once the connection it was bound to ended (its signal aborted); a lookup's client is bound to none.
        clients.push({ as: `${a.accountId}/${a.userId}`, get ended() { return signal?.aborted ?? false } })
        return base
      },
    }
    const w = wire({ tokens, api: client })
    await w.service.refresh()
    // The connection's client is the one handed to the adapter; the lookups' are each their own.
    const first = clients.at(-1)!
    expect(first.ended).toBe(false)
    // Someone else signs in: the first connection is replaced, and its client ended.
    tokens.user = 'user-other'
    w.accountChanged()
    await waitUntil(() => expect(links).toHaveLength(2))
    expect(first.ended).toBe(true)
    // The adapter is told which connection ended: the very object it was handed.
    expect(disconnected).toHaveLength(1)
    expect(disconnected[0]).toBe(links[0])
    const second = clients.at(-1)!
    expect(second.as).toBe(`${tokens.account}/user-other`)
    expect(second.ended).toBe(false)
    // Turned off: the running connection's client ends too.
    setSetting(db, DOT_ENABLED_KEY, 'off')
    await w.service.refresh()
    expect(second.ended).toBe(true)
  })

  it('ends a connection whose start failed before the service held it, so its client sends nothing', async () => {
    const signals: AbortSignal[] = []
    const base = api()
    const client: DotAccountApi = { ...base, boundTo: (_a, signal) => (signal && signals.push(signal), base) }
    const w = wire({
      api: client,
      connect: () => {
        throw new Error('the adapter could not take it')
      },
    })
    expect(await w.service.refresh()).toEqual({ state: 'error', error: 'Could not start syncing Pip: the adapter could not take it' })
    expect(signals).toHaveLength(1)
    expect(signals[0]!.aborted).toBe(true)
    expect(disconnects).toEqual(['failed'])
    expect(w.board()).toBeNull()
  })

  it('a token read that finds someone else signed in looks the dot up again for them', async () => {
    let user = 'user-owner'
    let source: DotTokenSource | null = null
    const w = wire({
      tokenSource: (onAccountChange) =>
        (source = new DotTokenSource(
          async () => ({ authMethod: 'chatgpt', authToken: fakeJwt({ auth: { chatgpt_account_id: 'acct-1', chatgpt_user_id: user } }) }),
          Date.now,
          onAccountChange,
        )),
    })
    await w.service.refresh()
    expect(w.service.destination().account).toEqual({ accountId: 'acct-1', userId: 'user-owner' })
    user = 'user-other'
    // A call's refresh after a 401 reads the other person's token: that call fails, and the dot is looked up for them.
    await expect(source!.get(true)).rejects.toThrow('different ChatGPT account')
    await waitUntil(() => expect(w.service.destination().account).toEqual({ accountId: 'acct-1', userId: 'user-other' }))
    await waitUntil(() => expect(links).toHaveLength(2))
    expect(links[1]!.identity).toEqual({ accountId: 'acct-1', userId: 'user-other' })
  })

  it('tells the adapter every status a lookup settles on, an unchanged off included, so a waiting message is refused at once', async () => {
    const w = wire()
    await w.service.refresh()
    expect(statuses.map((s) => s.state)).toEqual(['looking', 'ready', 'ready'])
    setSetting(db, DOT_ENABLED_KEY, 'off')
    await w.service.refresh()
    await w.service.refresh()
    expect(statuses.slice(-3).map((s) => s.state)).toEqual(['off', 'off', 'off'])
  })

  it('attaches no run when the room has none yet', async () => {
    const { service } = wire()
    expect(await service.refresh()).toMatchObject({ state: 'ready' })
    expect(links).toHaveLength(1)
    expect(attached).toEqual([])
  })
})

describe('wireDot: failing and coming back', () => {
  it("a sync whose initial read fails is an error, stopped (the adapter lets the room go), and Try again starts it afresh", async () => {
    let refuse = true
    const w = wire({ api: { ...api(), messages: async (_room, q) => (refuse ? Promise.reject(new DotError('GET messaging/rooms/{room}/messages', 'Forbidden', 403)) : q.before || q.after ? [] : [message(0)]) } })
    expect(await w.service.refresh()).toEqual({ state: 'error', error: 'Could not start syncing Pip: GET messaging/rooms/{room}/messages: Forbidden' })
    expect(disconnects).toEqual(['failed'])
    expect(w.board()).toBeNull()
    // Said in the thread, and logged.
    expect(notices).toEqual(['Could not start syncing Pip: GET messaging/rooms/{room}/messages: Forbidden'])
    refuse = false
    expect(await w.service.refresh()).toMatchObject({ state: 'ready', roomId: ROOM })
    expect(links).toHaveLength(2)
    await waitUntil(async () => expect((await new DotMirror(root, ROOM).read()).map((m) => m.id)).toEqual(['m-0']))
  })

  it('a room change from the socket looks the dot up again once, DOT_ROOM_REFRESH_MS after the first of a burst', async () => {
    const { clock, advance } = handClock()
    let lookups = 0
    const w = wire({ clock, api: { ...api(), primary: async () => (lookups++, { roomId: ROOM, name: 'Pip' }) } })
    await w.service.refresh()
    for (let i = 0; i < 3; i++) syncSays('room')
    await advance(DOT_ROOM_REFRESH_MS - 1)
    expect(lookups).toBe(1)
    await advance(1)
    expect(lookups).toBe(2)
    await advance(DOT_ROOM_REFRESH_MS * 3)
    expect(lookups).toBe(2)
  })

  it("the sync's health reaches the service: a failed round is said in the thread and shown as a warning, gone once a round works; the board stays", async () => {
    let busy = false
    const room = [message(0), message(1)]
    const w = wire({
      api: {
        ...api(),
        messages: async (_room, q) => {
          if (busy && q.after) throw new DotError('GET messaging/rooms/{room}/messages', 'Service unavailable', 503)
          return q.before || q.after ? [] : room
        },
      },
    })
    await w.service.refresh()
    // The real sync the wiring made (the adapter's link types it narrower).
    const sync = links.at(-1)!.sync as DotSync
    busy = true
    await sync.wake()
    const said = "The dot's conversation stopped updating: GET messaging/rooms/{room}/messages: Service unavailable"
    expect(w.service.status()).toMatchObject({ state: 'ready', warning: said })
    expect(w.board()).not.toBeNull()
    expect(notices).toEqual([said])
    expect(logged).toEqual([`[orbit] ${said}`])
    busy = false
    await sync.wake()
    expect(w.service.status()).not.toHaveProperty('warning')
    expect(notices).toEqual([said])
  })

  it('Codex signed in as someone else: a sign-in change stops the sync and looks again for their dot', async () => {
    const tokens = fakeTokens()
    const w = wire({ tokens })
    await w.service.refresh()
    expect(links).toHaveLength(1)
    tokens.user = 'user-other'
    w.accountChanged()
    await waitUntil(() => expect(links).toHaveLength(2))
    expect(disconnects).toEqual(['replaced'])
    await waitUntil(() => expect(w.service.status()).toMatchObject({ state: 'ready' }))
  })

  it('Codex not found with the dot turned on is said, not a silent off', async () => {
    setSetting(db, DOT_ENABLED_KEY, 'on')
    const w = wire({ codex: null })
    expect(await w.service.refresh()).toEqual({ state: 'error', error: DOT_CODEX_MISSING })
    expect(notices).toEqual([DOT_CODEX_MISSING])
  })

  it('the board is told when the dot becomes ready on its room and when it goes, so it re-reads its fold and jobs', async () => {
    const w = wire()
    await w.service.refresh()
    expect(events).toEqual(expect.arrayContaining([{ kind: 'outside', pairedWithSessions: true }, { kind: 'sessions' }]))
    events = []
    // A change that leaves the board as it was (live, say) tells the dot's readers only.
    syncSays('live', true)
    expect(events).toEqual([{ kind: 'dot' }])
    events = []
    setSetting(db, DOT_ENABLED_KEY, 'off')
    await w.service.refresh()
    expect(events).toEqual([{ kind: 'dot' }, { kind: 'outside', pairedWithSessions: true }, { kind: 'sessions' }])
  })

  it('dispose has the adapter let go before the sync stops, so quitting closes no confirmation', async () => {
    const w = wire()
    await w.service.refresh()
    w.dispose()
    expect(order).toEqual(['letGo', 'disconnect'])
    // Nothing starts after: a setting change or a sign-in change is not heard.
    setSetting(db, DOT_ENABLED_KEY, 'on')
    w.onSettingChanged(DOT_ENABLED_KEY)
    w.accountChanged()
    expect(links).toHaveLength(1)
  })
})

describe("wireDot: the dot's tasks and its Agents entry", () => {
  it('manual refresh rechecks live tasks before the next poll', async () => {
    let done = false
    const { clock } = handClock()
    const w = wire({
      clock,
      api: { ...api([message(0), taskMessage(1, 'task-1')]), task: async (id) => ({ id, title: 'Task', status: done ? 'done' : 'running', updatedAt: message(3).createdAt }) },
    })
    await w.service.refresh()
    await waitUntil(() => expect(w.board()?.jobs).toHaveLength(1))
    done = true
    await w.standing.manualRefresh!(new AbortController().signal)
    expect(w.board()?.jobs).toEqual([])
    expect((await w.standing.read())[0]!.state).toBe('idle')
  })

  it('follows the tasks the room names: running ones are jobs on the board, and the Agents entry runs', async () => {
    const run = dotRun()
    const statuses: Record<string, 'running' | 'done'> = { 'task-1': 'running', 'task-2': 'done' }
    const { clock } = handClock()
    const w = wire({
      clock,
      api: { ...api([message(0), taskMessage(1, 'task-1'), taskMessage(2, 'task-2')]), task: async (id) => ({ id, title: `Task ${id}`, status: statuses[id]!, updatedAt: message(3).createdAt }) },
    })
    expect(w.board()).toBeNull()
    await w.service.refresh()
    await waitUntil(() => expect(w.board()?.jobs.map((j) => j.id)).toEqual(['task-1']))
    expect([...w.board()!.taskIds].sort()).toEqual(['task-1', 'task-2'])
    expect(w.board()!.jobs[0]).toMatchObject({ kind: 'agent', name: 'Task task-1', startedAt: message(1).createdAt })
    // The board's sessions and the Codex threads that fold under the dot are told.
    expect(events).toContainEqual({ kind: 'sessions' })
    expect(events).toContainEqual({ kind: 'outside', pairedWithSessions: true })
    const [agent] = await w.standing.read()
    expect(agent).toMatchObject({ key: `dot:${ROOM}`, source: 'dot', provider: 'dot', name: 'Pip', state: 'running', session: { type: 'run', id: run.id }, opens: true })
    expect(agent!.lastRun).toMatchObject({ result: 'running', at: message(1).createdAt })
    // A confirmation waiting outranks the running task.
    openPending(db, run.id, { providerRequestId: 'm-1', kind: 'approval', prompt: null })
    expect((await w.standing.read())[0]!.state).toBe('needs-you')
    // The dot turned off: no board, no Agents entry.
    setSetting(db, DOT_ENABLED_KEY, 'off')
    await w.service.refresh()
    expect(w.board()).toBeNull()
    expect(await w.standing.read()).toEqual([])
  })

  it('says a failed task read in the log, in the thread and in Experimental, until reads work again', async () => {
    const { clock, advance } = handClock()
    let fail = true
    const w = wire({
      clock,
      api: {
        ...api([taskMessage(0, 'task-1')]),
        task: async (id) => {
          if (fail) throw new Error('GET v1/threads/{thread}: HTTP 503')
          return { id, status: 'running', updatedAt: message(1).createdAt }
        },
      },
    })
    await w.service.refresh()
    const said = 'Orbit could not read a task your dot started: GET v1/threads/{thread}: HTTP 503'
    await waitUntil(() => expect(w.service.status()).toMatchObject({ warning: said }))
    expect(notices).toEqual([said])
    expect(logged).toEqual([`[orbit] ${said}`])
    fail = false
    await advance(10 * 60_000)
    await waitUntil(() => expect(w.service.status()).not.toHaveProperty('warning'))
    expect(w.board()?.jobs.map((j) => j.id)).toEqual(['task-1'])
  })
})

describe("wireDot: Orbit's updates to the dot", () => {
  it('reads the board on board and dot changes, and posts the batch into the room through the adapter', async () => {
    const { clock, advance } = handClock()
    let rows = [boardRow('a', false)]
    let reads = 0
    const w = wire({
      clock,
      rows: () => {
        reads++
        return rows
      },
    })
    // Not ready yet: the board is not even read.
    w.onChange({ kind: 'outside' })
    await advance(DOT_UPDATES_CHECK_MS)
    expect(reads).toBe(0)
    await w.service.refresh()
    // The status broadcast is a 'dot' change: the first read records where sessions stand.
    w.onChange({ kind: 'dot' })
    await advance(DOT_UPDATES_CHECK_MS)
    expect(reads).toBe(1)
    w.onChange({ kind: 'outside', outsideIds: ['a'], listOnly: true, seenOnly: true })
    await advance(DOT_UPDATES_CHECK_MS)
    expect(reads).toBe(1)
    // A burst of changes is read once, DOT_UPDATES_CHECK_MS after its first.
    rows = [boardRow('a', true)]
    w.onChange({ kind: 'sessions' })
    w.onChange({ kind: 'outside' })
    await advance(DOT_UPDATES_CHECK_MS - 1)
    expect(reads).toBe(1)
    await advance(1)
    expect(reads).toBe(2)
    // Changes that are not the board's or the tasks' are not read for.
    w.onChange({ kind: 'standing' })
    await advance(DOT_UPDATES_CHECK_MS)
    expect(reads).toBe(2)
    await advance(DOT_UPDATES_QUIET_MS)
    expect(posted).toEqual([`${DOT_UPDATES_HEADER}\nNeeds you: "Session a" (Claude)`])
  })

  it('reads on a todos change, and posts a new agent task (not a yours one) into the room', async () => {
    const { clock, advance } = handClock()
    const w = wire({ clock })
    await w.service.refresh()
    w.onChange({ kind: 'dot' })
    await advance(DOT_UPDATES_CHECK_MS)
    createTodo(db, { text: 'Yours to do', kind: 'yours', by: 'chad', origin: 'manual' })
    createTodo(db, { text: 'Rename the settings page', kind: 'agent', by: 'chad', origin: 'manual' })
    w.onChange({ kind: 'todos' })
    await advance(DOT_UPDATES_CHECK_MS)
    await advance(DOT_UPDATES_QUIET_MS)
    expect(posted).toEqual([`${DOT_UPDATES_HEADER}\nAgent work: "Rename the settings page"`])
  })

  it('posts a new agent task made in the same millisecond as the previous read', async () => {
    const { clock, advance } = handClock()
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 8, 12) })
    try {
      const w = wire({ clock })
      await w.service.refresh()
      w.onChange({ kind: 'dot' })
      await advance(DOT_UPDATES_CHECK_MS)
      // The read and the insert share Date.now(): the task is still new.
      createTodo(db, { text: 'Same tick work', kind: 'agent', by: 'chad', origin: 'manual' })
      w.onChange({ kind: 'todos' })
      await advance(DOT_UPDATES_CHECK_MS)
      await advance(DOT_UPDATES_QUIET_MS)
      expect(posted).toEqual([`${DOT_UPDATES_HEADER}\nAgent work: "Same tick work"`])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads the queued agent tasks again at the post: one closed since is not sent, one edited goes with its new text', async () => {
    const { clock, advance } = handClock()
    const w = wire({ clock })
    await w.service.refresh()
    w.onChange({ kind: 'dot' })
    await advance(DOT_UPDATES_CHECK_MS)
    const gone = createTodo(db, { text: 'Closed before the post', kind: 'agent', by: 'chad', origin: 'manual' })
    const edited = createTodo(db, { text: 'First wording', kind: 'agent', by: 'chad', origin: 'manual' })
    w.onChange({ kind: 'todos' })
    await advance(DOT_UPDATES_CHECK_MS)
    // Changed just before the post, with no read in between.
    closeTodo(db, gone.id, 'chad', 'closed')
    updateTodo(db, edited.id, { text: 'Second wording' }, 'chad')
    await advance(DOT_UPDATES_QUIET_MS)
    expect(posted).toEqual([`${DOT_UPDATES_HEADER}\nAgent work: "Second wording"`])
  })

  it('posts nothing for a task made before the last read that became agent work since (the relabel)', async () => {
    const { clock, advance } = handClock()
    const w = wire({ clock })
    await w.service.refresh()
    const old = createTodo(db, { text: 'Made before the read', kind: 'yours', by: 'chad', origin: 'manual' })
    w.onChange({ kind: 'dot' })
    await advance(DOT_UPDATES_CHECK_MS)
    updateTodo(db, old.id, { kind: 'agent' }, 'for_you')
    w.onChange({ kind: 'todos' })
    await advance(DOT_UPDATES_CHECK_MS)
    await advance(DOT_UPDATES_QUIET_MS + DOT_UPDATES_FLOOR_MS)
    expect(posted).toEqual([])
  })

  it("drops what was queued for one account's dot when someone else signs in to Codex, and never posts a line of the dot's own tasks", async () => {
    const { clock, advance } = handClock()
    const task = (needsYou: boolean): OutsideRow => ({ ...boardRow('task-1', needsYou), provider: 'codex', cardKey: 'codex:task-1' })
    let rows = [boardRow('a', false), task(false)]
    const tokens = fakeTokens()
    const w = wire({ clock, tokens, rows: () => rows, api: { ...api([message(0), taskMessage(1, 'task-1')]), task: async (id) => ({ id, status: 'running', updatedAt: message(2).createdAt }) } })
    await w.service.refresh()
    await waitUntil(() => expect([...(w.board()?.taskIds ?? [])]).toEqual(['task-1']))
    w.onChange({ kind: 'dot' })
    await advance(DOT_UPDATES_CHECK_MS)
    rows = [boardRow('a', true), task(true)]
    w.onChange({ kind: 'outside' })
    await advance(DOT_UPDATES_CHECK_MS)
    // Someone else signs in: their dot is looked up (the same fake room), and the line queued for the first goes.
    tokens.user = 'user-other'
    w.accountChanged()
    await waitUntil(() => expect(links).toHaveLength(2))
    await waitUntil(() => expect(w.service.status()).toMatchObject({ state: 'ready' }))
    w.onChange({ kind: 'dot' })
    await advance(DOT_UPDATES_CHECK_MS + DOT_UPDATES_QUIET_MS)
    expect(posted).toEqual([])
    // The new account's board moves on: only that is posted, and the dot's task never is.
    rows = [boardRow('a', true), boardRow('b', true), task(true)]
    w.onChange({ kind: 'outside' })
    await advance(DOT_UPDATES_CHECK_MS + DOT_UPDATES_QUIET_MS)
    expect(posted).toEqual([`${DOT_UPDATES_HEADER}\nNeeds you: "Session b" (Claude)`])
  })

  it("knows the dot's tasks found while updates were off, after its room was dropped, and never posts a line of them", async () => {
    const { clock, advance } = handClock()
    setSetting(db, DOT_UPDATES_KEY, 'off')
    const task = (needsYou: boolean): OutsideRow => ({ ...boardRow('task-1', needsYou), provider: 'codex', cardKey: 'codex:task-1' })
    let rows = [boardRow('a', false), task(false)]
    let refuse = false
    const base = api([message(0), taskMessage(1, 'task-1')])
    const w = wire({
      clock,
      rows: () => rows,
      api: {
        ...base,
        primary: async () => (refuse ? Promise.reject(new DotError('GET tbo/primary', 'Forbidden', 403)) : { roomId: ROOM, name: 'Pip' }),
        task: async (id) => ({ id, status: 'running', updatedAt: message(2).createdAt }),
      },
    })
    await w.service.refresh()
    await waitUntil(() => expect([...(w.board()?.taskIds ?? [])]).toEqual(['task-1']))
    // The lookup fails for good: the room is dropped, and the board has no tasks of the dot's now.
    refuse = true
    expect(await w.service.refresh()).toMatchObject({ state: 'error' })
    expect(w.board()).toBeNull()
    // Updates turned on only now: the dot's task is still known as its own.
    setSetting(db, DOT_UPDATES_KEY, 'on')
    w.onSettingChanged(DOT_UPDATES_KEY)
    rows = [boardRow('a', true), task(true)]
    w.onChange({ kind: 'outside' })
    await advance(DOT_UPDATES_CHECK_MS)
    // The dot is back on the same room, and the batch goes out before anything reads the board again.
    refuse = false
    expect(await w.service.refresh()).toMatchObject({ state: 'ready' })
    await advance(DOT_UPDATES_QUIET_MS)
    expect(posted).toEqual([`${DOT_UPDATES_HEADER}\nNeeds you: "Session a" (Claude)`])
  })

  it("reads the dot's Agents entry again on its own changes and its run's, never on another session's", async () => {
    const w = wire()
    await w.service.refresh()
    // The sync mirroring the room's newest page is a change of the dot's own.
    await waitUntil(() => expect(standingReads).toBeGreaterThan(0))
    let seen = standingReads
    w.onChange({ kind: 'outside' })
    expect(standingReads).toBe(seen)
    w.onChange({ kind: 'dot' })
    expect(standingReads).toBe(++seen)
    // Its run appeared; then a sessions change that leaves its run as it was reads nothing.
    const run = dotRun()
    w.onChange({ kind: 'sessions' })
    expect(standingReads).toBe(++seen)
    w.onChange({ kind: 'sessions' })
    expect(standingReads).toBe(seen)
    // A confirmation waiting on its run is.
    openPending(db, run.id, { providerRequestId: 'm-1', kind: 'approval', prompt: null })
    w.onChange({ kind: 'sessions' })
    expect(standingReads).toBe(++seen)
  })

  it('turned off in Settings, reads nothing; a failed post is said, and cleared by the next that goes out', async () => {
    const { clock, advance } = handClock()
    let rows = [boardRow('a', false)]
    let reads = 0
    let fail = true
    const w = wire({
      clock,
      rows: () => {
        reads++
        return rows
      },
      post: async () => {
        if (fail) throw new Error('POST messaging/rooms/{room}/messages: HTTP 500')
      },
    })
    await w.service.refresh()
    setSetting(db, DOT_UPDATES_KEY, 'off')
    w.onSettingChanged(DOT_UPDATES_KEY)
    w.onChange({ kind: 'outside' })
    await advance(DOT_UPDATES_CHECK_MS)
    expect(reads).toBe(0)
    setSetting(db, DOT_UPDATES_KEY, 'on')
    w.onSettingChanged(DOT_UPDATES_KEY)
    expect(reads).toBe(1)
    rows = [boardRow('a', true)]
    w.onChange({ kind: 'outside' })
    await advance(DOT_UPDATES_CHECK_MS + DOT_UPDATES_QUIET_MS)
    const said = 'Orbit could not send your dot an update: POST messaging/rooms/{room}/messages: HTTP 500'
    expect(w.service.status()).toMatchObject({ warning: said })
    expect(notices).toEqual([said])
    expect(logged).toEqual([`[orbit] ${said}`])
    fail = false
    await advance(30 * 60_000)
    expect(posted).toHaveLength(1)
    expect(w.service.status()).not.toHaveProperty('warning')
  })
})
