// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  type CodexAccount,
  DOT_CODEX_MISSING,
  DOT_NO_CODEX,
  DOT_RETRY_MAX_MS,
  DOT_RETRY_MS,
  DotService,
  type DotSyncWatch,
  type StartDotSync,
} from '../../../src/main/dot/service'
import type { DotSyncHealth } from '../../../src/main/providers/dot/sync'
import { DotError, type DotPrimary, type DotRoom, type DotStopReason } from '../../../src/main/providers/dot/types'
import { CallTimeoutError } from '../../../src/main/providers/codex/pages'
import { JsonRpcError } from '../../../src/main/providers/jsonrpc'
import { DOT_ENABLED_KEY, DOT_UPDATES_KEY, type DotStatus } from '../../../src/shared/dot'
import { deferred } from '../../deferred'
import { waitUntil } from '../../processes'
import { handClock } from './handClock'

const PIP: DotPrimary = { roomId: 'room-1', name: 'Pip', color: '#7a5cff' }
const ROOM: DotRoom = { id: 'room-1', dotMemberId: 'member-dot', ownerMemberId: 'member-me' }

/**
 * A sync that records its starts and stops, with its live and health events fired by hand on the last one
 * started; once stopped, it says nothing more (as DotSync's stop drops its listeners). Its initial read is done at once
 * unless `started` says otherwise.
 */
function fakeSync() {
  let events: DotSyncWatch | null = null
  const stop = vi.fn((_reason: DotStopReason) => {
    events = null
  })
  let started: () => Promise<void> = () => Promise.resolve()
  const start = vi.fn<StartDotSync>((_primary, room, e, account) => {
    events = e
    // Ended once its end is called, as DotConnection's is.
    let ended = false
    const end = (reason: DotStopReason) => {
      ended = true
      stop(reason)
    }
    return { connection: { identity: account, room, end, get ended() { return ended } }, started: started() }
  })
  return {
    start,
    stop,
    live: (on: boolean) => events?.live(on),
    health: (h: DotSyncHealth) => events?.health(h),
    /** How each start's initial read ends from now. */
    startWith: (next: () => Promise<void>) => (started = next),
  }
}

const ACCOUNT_1 = { accountId: 'acct-1', userId: 'user-1' }
const SIGNED_IN: CodexAccount = { state: 'signed-in', account: ACCOUNT_1 }

function setup({
  setting = null as string | null,
  account = async (): Promise<CodexAccount> => SIGNED_IN,
  primary = async (): Promise<DotPrimary | null> => PIP,
  room = async (_id: string): Promise<DotRoom> => ROOM,
} = {}) {
  const settings = new Map<string, string>()
  if (setting !== null) settings.set(DOT_ENABLED_KEY, setting)
  const sync = fakeSync()
  const seen: DotStatus[] = []
  const notices: string[] = []
  const hand = handClock()
  const api = { primary: vi.fn(primary), room: vi.fn(room) }
  const service: DotService = new DotService({
    getSetting: (key) => settings.get(key) ?? null,
    codexAccount: vi.fn(account),
    api,
    startSync: sync.start,
    broadcast: () => seen.push(service.status()),
    notice: (m) => notices.push(m),
    clock: hand.clock,
  })
  return { service, sync, settings, seen, api, notices, ...hand }
}

/** A failure that may pass by itself (ChatGPT answering 503). */
const passing = (what = 'GET tbo/primary') => new DotError(what, 'Service unavailable', 503)

describe('DotService', () => {
  it('starts off, before anything has been decided', () => {
    expect(setup().service.status()).toEqual({ state: 'off' })
  })

  it('unset with Codex signed in: looks, finds the dot, starts its sync and is ready with its name, room and color', async () => {
    const { service, sync, settings, seen } = setup()
    const status = await service.refresh()
    expect(status).toEqual({ state: 'ready', name: 'Pip', roomId: 'room-1', color: '#7a5cff' })
    expect(service.status()).toEqual(status)
    expect(seen.map((s) => s.state)).toEqual(['looking', 'ready'])
    expect(sync.start).toHaveBeenCalledExactlyOnceWith(PIP, ROOM, expect.anything(), ACCOUNT_1)
    // Unset stays unset: it already reads as on.
    expect(settings.has(DOT_ENABLED_KEY)).toBe(false)
  })

  it('a dot with no color has none in its status', async () => {
    const { service } = setup({ primary: async () => ({ ...PIP, color: undefined }) })
    expect(await service.refresh()).toEqual({ state: 'ready', name: 'Pip', roomId: 'room-1' })
  })

  it('turned off: off, without asking Codex or ChatGPT anything', async () => {
    const { service, api, sync } = setup({ setting: 'off' })
    expect(await service.refresh()).toEqual({ state: 'off' })
    expect(api.primary).not.toHaveBeenCalled()
    expect(sync.start).not.toHaveBeenCalled()
  })

  it('unset with no Codex sign-in: off, not an error (most installs never use the dot)', async () => {
    const { service, api } = setup({ account: async () => ({ state: 'signed-out' }) })
    expect(await service.refresh()).toEqual({ state: 'off' })
    expect(api.primary).not.toHaveBeenCalled()
  })

  it('turned on with no Codex sign-in: an error that says Codex is not signed in', async () => {
    const { service, api } = setup({ setting: 'on', account: async () => ({ state: 'signed-out' }) })
    expect(await service.refresh()).toEqual({ state: 'error', error: DOT_NO_CODEX })
    expect(api.primary).not.toHaveBeenCalled()
  })

  it('a Codex check that fails is an error naming it', async () => {
    const { service } = setup({ account: async () => Promise.reject(new Error('app-server exited (code 1)')) })
    expect(await service.refresh()).toEqual({ state: 'error', error: 'Could not check the Codex sign-in: app-server exited (code 1)' })
  })

  it('an account with no dot: none, and no sync', async () => {
    const { service, sync, seen } = setup({ primary: async () => null })
    expect(await service.refresh()).toEqual({ state: 'none' })
    expect(seen.map((s) => s.state)).toEqual(['looking', 'none'])
    expect(sync.start).not.toHaveBeenCalled()
  })

  it("ChatGPT failing the lookup is an error with ChatGPT's reason", async () => {
    const { service, sync } = setup({ primary: async () => Promise.reject(new Error("tbo/primary: ChatGPT didn't answer (HTTP 503)")) })
    expect(await service.refresh()).toEqual({ state: 'error', error: "Could not find your dot: tbo/primary: ChatGPT didn't answer (HTTP 503)" })
    expect(sync.start).not.toHaveBeenCalled()
  })

  it("the room failing to read is an error naming the dot's conversation, and no sync starts", async () => {
    const { service, sync } = setup({ room: async () => Promise.reject(new Error('messaging/rooms: unrecognised shape')) })
    expect(await service.refresh()).toEqual({ state: 'error', error: "Could not open Pip's conversation: messaging/rooms: unrecognised shape" })
    expect(sync.start).not.toHaveBeenCalled()
  })

  it('a sync that throws as it starts is an error naming it', async () => {
    const { service, sync } = setup()
    sync.start.mockImplementation(() => {
      throw new Error('no mirror folder')
    })
    expect(await service.refresh()).toEqual({ state: 'error', error: 'Could not start syncing Pip: no mirror folder' })
  })

  it('a value that is not an Error still shows as the reason', async () => {
    const { service } = setup({ primary: async () => Promise.reject('socket hang up') })
    expect(await service.refresh()).toEqual({ state: 'error', error: 'Could not find your dot: socket hang up' })
  })

  it('switching off stops the sync and shows off', async () => {
    const { service, sync, settings } = setup()
    await service.refresh()
    settings.set(DOT_ENABLED_KEY, 'off')
    service.onSettingChanged(DOT_ENABLED_KEY)
    await vi.waitFor(() => expect(service.status()).toEqual({ state: 'off' }))
    expect(sync.stop).toHaveBeenCalledOnce()
  })

  it('another setting changes nothing', async () => {
    const { service, api } = setup()
    service.onSettingChanged(DOT_UPDATES_KEY)
    await Promise.resolve()
    expect(api.primary).not.toHaveBeenCalled()
    expect(service.status()).toEqual({ state: 'off' })
  })

  it('switching off while the lookup is on its way: the lookup lands on nothing, and no sync starts', async () => {
    const lookup = deferred<DotPrimary | null>()
    const { service, sync, settings } = setup({ primary: () => lookup.promise })
    const first = service.refresh()
    await vi.waitFor(() => expect(service.status().state).toBe('looking'))
    settings.set(DOT_ENABLED_KEY, 'off')
    expect(await service.refresh()).toEqual({ state: 'off' })
    lookup.resolve(PIP)
    expect(await first).toEqual({ state: 'off' })
    expect(service.status()).toEqual({ state: 'off' })
    expect(sync.start).not.toHaveBeenCalled()
  })

  it('a lookup that fails after a newer decision does not replace it', async () => {
    const lookup = deferred<DotPrimary | null>()
    const { service, settings } = setup({ primary: () => lookup.promise })
    const first = service.refresh()
    await vi.waitFor(() => expect(service.status().state).toBe('looking'))
    settings.set(DOT_ENABLED_KEY, 'off')
    await service.refresh()
    lookup.reject(new Error('HTTP 500'))
    await first
    expect(service.status()).toEqual({ state: 'off' })
  })

  it('a refresh on the same room keeps the sync running; a new room restarts it', async () => {
    let room = ROOM
    const { service, sync } = setup({ primary: async () => ({ ...PIP, roomId: room.id }), room: async () => room })
    await service.refresh()
    await service.refresh()
    expect(sync.start).toHaveBeenCalledOnce()
    expect(sync.stop).not.toHaveBeenCalled()
    room = { ...ROOM, id: 'room-2' }
    expect(await service.refresh()).toMatchObject({ roomId: 'room-2' })
    expect(sync.stop).toHaveBeenCalledOnce()
    expect(sync.start).toHaveBeenCalledTimes(2)
  })

  it('says why it stops the sync: replaced by another room or account, failed on an error, off when turned off, gone or quitting', async () => {
    let room = ROOM
    let found: DotPrimary | null = PIP
    let refused = false
    let who = ACCOUNT_1
    const { service, sync, settings } = setup({
      account: async () => ({ state: 'signed-in', account: who }),
      primary: async () => (refused ? Promise.reject(new DotError('GET tbo/primary', 'Forbidden', 403)) : found && { ...found, roomId: room.id }),
      room: async () => room,
    })
    const reasons = () => sync.stop.mock.calls.map(([reason]) => reason)
    await service.refresh()
    room = { ...ROOM, id: 'room-2' }
    await service.refresh()
    who = { accountId: 'acct-2', userId: 'user-2' }
    await service.refresh()
    expect(reasons()).toEqual(['replaced', 'replaced'])
    refused = true
    expect((await service.refresh()).state).toBe('error')
    refused = false
    await service.refresh()
    found = null
    expect((await service.refresh()).state).toBe('none')
    found = PIP
    await service.refresh()
    settings.set(DOT_ENABLED_KEY, 'off')
    expect(await service.refresh()).toEqual({ state: 'off' })
    settings.delete(DOT_ENABLED_KEY)
    await service.refresh()
    service.dispose()
    expect(reasons()).toEqual(['replaced', 'replaced', 'failed', 'off', 'off', 'off'])
  })

  it('losing the dot (none, or a failure) stops its sync', async () => {
    let found: DotPrimary | null = PIP
    const { service, sync } = setup({ primary: async () => found })
    await service.refresh()
    found = null
    expect((await service.refresh()).state).toBe('none')
    expect(sync.stop).toHaveBeenCalledOnce()
  })

  it("says whether the sync's socket is live, and keeps saying it across a refresh", async () => {
    const { service, sync } = setup()
    await service.refresh()
    sync.live(true)
    expect(service.status()).toEqual({ state: 'ready', name: 'Pip', roomId: 'room-1', color: '#7a5cff', live: true })
    sync.live(false)
    expect(service.status()).toMatchObject({ live: false })
    expect(await service.refresh()).toMatchObject({ live: false })
  })

  it("the sync's new part failing is a warning on the ready dot (it keeps syncing), gone once its health no longer names it; going live alone does not clear it", async () => {
    const { service, sync } = setup()
    await service.refresh()
    sync.health({ new: 'messages: HTTP 503' })
    expect(service.status()).toEqual({ state: 'ready', name: 'Pip', roomId: 'room-1', color: '#7a5cff', warning: "The dot's conversation stopped updating: messages: HTTP 503" })
    sync.live(true)
    expect(service.status()).toMatchObject({ state: 'ready', live: true, warning: "The dot's conversation stopped updating: messages: HTTP 503" })
    sync.health({})
    expect(service.status()).toEqual({ state: 'ready', name: 'Pip', roomId: 'room-1', color: '#7a5cff', live: true })
  })

  it('a backfill that stopped says older messages could not all be loaded, not that the conversation stopped updating', async () => {
    const { service, sync } = setup()
    await service.refresh()
    sync.health({ older: { message: 'messages: paging back gave the same page again, so the backfill stopped', lasting: true } })
    expect(service.status()).toMatchObject({
      state: 'ready',
      warning: "Older messages in the dot's conversation could not all be loaded: messages: paging back gave the same page again, so the backfill stopped",
    })
  })

  it('one warning per part: a lasting older part stays while the new part comes and goes, each said once', async () => {
    const { service, sync, notices } = setup()
    await service.refresh()
    const stopped = { message: 'messages: paging back gave the same page again, so the backfill stopped', lasting: true }
    const older = "Older messages in the dot's conversation could not all be loaded: messages: paging back gave the same page again, so the backfill stopped"
    const newer = "The dot's conversation stopped updating: messages: HTTP 503"
    sync.health({ older: stopped })
    sync.health({ older: stopped, new: 'messages: HTTP 503' })
    expect(service.status()).toMatchObject({ warning: `${older}\n${newer}` })
    sync.health({ older: stopped })
    // The room is current again: its warning goes; the backfill's, which will not be tried again, stays.
    expect(service.status()).toMatchObject({ state: 'ready', warning: older })
    expect(notices).toEqual([older, newer])
  })

  it('an older part that may pass goes once the health no longer names it, and a new message for a part is said again', async () => {
    const { service, sync, notices } = setup()
    await service.refresh()
    sync.health({ older: { message: 'messages: HTTP 503', lasting: false } })
    expect(service.status()).toMatchObject({ warning: "Older messages in the dot's conversation could not all be loaded: messages: HTTP 503" })
    sync.health({ older: { message: 'messages: HTTP 502', lasting: false } })
    expect(service.status()).toMatchObject({ warning: "Older messages in the dot's conversation could not all be loaded: messages: HTTP 502" })
    sync.health({})
    expect(service.status()).not.toHaveProperty('warning')
    expect(notices).toEqual([
      "Older messages in the dot's conversation could not all be loaded: messages: HTTP 503",
      "Older messages in the dot's conversation could not all be loaded: messages: HTTP 502",
    ])
  })

  it('what the sync says is failing before its initial read is done shows once the dot is ready', async () => {
    const { service, sync, notices } = setup()
    const read = deferred<void>()
    sync.startWith(() => read.promise)
    const refreshing = service.refresh()
    await waitUntil(() => expect(sync.start).toHaveBeenCalledOnce())
    sync.health({ older: { message: 'messages: HTTP 503', lasting: false } })
    expect(service.status().state).toBe('looking')
    expect(notices).toEqual([])
    read.resolve()
    expect(await refreshing).toMatchObject({ state: 'ready', warning: "Older messages in the dot's conversation could not all be loaded: messages: HTTP 503" })
    expect(notices).toEqual(["Older messages in the dot's conversation could not all be loaded: messages: HTTP 503"])
  })

  it('a stopped sync is not heard from', async () => {
    const { service, sync, settings } = setup()
    await service.refresh()
    settings.set(DOT_ENABLED_KEY, 'off')
    await service.refresh()
    sync.health({ new: 'late' })
    sync.live(true)
    expect(service.status()).toEqual({ state: 'off' })
  })

  it('Try again after a failure finds the dot', async () => {
    let fail = true
    const { service } = setup({ primary: async () => (fail ? Promise.reject(new Error('HTTP 503')) : PIP) })
    expect((await service.refresh()).state).toBe('error')
    fail = false
    expect((await service.refresh()).state).toBe('ready')
  })

  it('dispose stops the sync, and it is not heard from after', async () => {
    const { service, sync, seen } = setup()
    await service.refresh()
    service.dispose()
    expect(sync.stop).toHaveBeenCalledOnce()
    const told = seen.length
    sync.health({ new: 'late' })
    expect(seen).toHaveLength(told)
  })

  it('tells the windows only when the status changed', async () => {
    const { service, sync, seen } = setup()
    await service.refresh()
    sync.live(true)
    const told = seen.length
    sync.live(true)
    await service.refresh()
    // The refresh keeps the running dot showing (no looking, which would empty the board), and the repeated live is nothing.
    expect(seen.slice(told)).toEqual([])
  })
})

describe('DotService: a sync that cannot start (item 1)', () => {
  it('shows ready only once the initial read is done; a start whose read fails is stopped, an error, and the next refresh starts it again', async () => {
    const { service, sync } = setup()
    const read = deferred<void>()
    sync.startWith(() => read.promise)
    const refreshing = service.refresh()
    await waitUntil(() => expect(sync.start).toHaveBeenCalledOnce())
    expect(service.status().state).toBe('looking')
    read.reject(new DotError('GET messaging/rooms/{room}/messages', 'Forbidden', 403))
    expect(await refreshing).toEqual({ state: 'error', error: 'Could not start syncing Pip: GET messaging/rooms/{room}/messages: Forbidden' })
    expect(sync.stop).toHaveBeenCalledOnce()
    // Try again: a new start on the same room, not the dead one.
    sync.startWith(() => Promise.resolve())
    expect(await service.refresh()).toMatchObject({ state: 'ready', roomId: 'room-1' })
    expect(sync.start).toHaveBeenCalledTimes(2)
  })

  it('a refresh meanwhile waits on the same initial read, and never shows ready before it', async () => {
    const { service, sync } = setup()
    const read = deferred<void>()
    sync.startWith(() => read.promise)
    const first = service.refresh()
    await waitUntil(() => expect(sync.start).toHaveBeenCalledOnce())
    const second = service.refresh()
    await waitUntil(() => expect(service.status().state).toBe('looking'))
    read.reject(new Error('EACCES'))
    expect(await second).toMatchObject({ state: 'error' })
    await first
    expect(service.status().state).toBe('error')
    expect(sync.start).toHaveBeenCalledOnce()
    expect(sync.stop).toHaveBeenCalledOnce()
  })
})

describe('DotService: failures that pass (items 3 and 13)', () => {
  it('a lookup that fails in passing keeps a running sync on its room, and says so as a warning until a refresh works', async () => {
    let fail = false
    const { service, sync } = setup({ primary: async () => (fail ? Promise.reject(passing()) : PIP) })
    await service.refresh()
    fail = true
    expect(await service.refresh()).toMatchObject({ state: 'ready', roomId: 'room-1', warning: 'Could not find your dot: GET tbo/primary: Service unavailable' })
    expect(sync.stop).not.toHaveBeenCalled()
    fail = false
    expect(await service.refresh()).toEqual({ state: 'ready', name: 'Pip', roomId: 'room-1', color: '#7a5cff' })
    expect(sync.start).toHaveBeenCalledOnce()
  })

  it('a failure that does not pass (a refusal) loses the dot and stops its sync', async () => {
    let fail = false
    const { service, sync } = setup({ room: async () => (fail ? Promise.reject(new DotError('GET messaging/rooms/{room}', 'Forbidden', 403)) : ROOM) })
    await service.refresh()
    fail = true
    expect(await service.refresh()).toMatchObject({ state: 'error' })
    expect(sync.stop).toHaveBeenCalledOnce()
  })

  it('an error retries on its own, waiting 30 s and doubling to 10 minutes, and the wait starts over once it works', async () => {
    let fail = true
    const { service, api, dueIn, advance } = setup({ primary: async () => (fail ? Promise.reject(new Error('offline')) : PIP) })
    await service.refresh()
    const waits: number[] = []
    for (let i = 0; i < 7; i++) {
      waits.push(dueIn())
      await advance(dueIn())
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 20, 20].map((n) => n * DOT_RETRY_MS))
    expect(DOT_RETRY_MAX_MS).toBe(20 * DOT_RETRY_MS)
    expect(api.primary).toHaveBeenCalledTimes(8)
    fail = false
    await advance(dueIn())
    expect(service.status().state).toBe('ready')
    expect(dueIn()).toBe(Infinity)
    fail = true
    settingsChange(service)
    await waitUntil(() => expect(service.status().state).toBe('error'))
    expect(dueIn()).toBe(DOT_RETRY_MS)
  })

  it('Codex briefly missing with the dot turned on is an error that says so (and retries), never a silent off', async () => {
    let missing = true
    const { service, dueIn, advance } = setup({ setting: 'on', account: async () => (missing ? { state: 'missing' } : SIGNED_IN) })
    expect(await service.refresh()).toEqual({ state: 'error', error: DOT_CODEX_MISSING })
    missing = false
    await advance(dueIn())
    expect(service.status().state).toBe('ready')
  })

  it('Codex missing while the dot syncs is said, even with the setting unset; unset with nothing running it is off', async () => {
    let missing = false
    const { service } = setup({ account: async () => (missing ? { state: 'missing' } : SIGNED_IN) })
    await service.refresh()
    missing = true
    expect(await service.refresh()).toEqual({ state: 'error', error: DOT_CODEX_MISSING })
    const fresh = setup({ account: async () => ({ state: 'missing' }) })
    expect(await fresh.service.refresh()).toEqual({ state: 'off' })
  })
})

describe('DotService: account changes (item 4)', () => {
  it('another account or person signed in to Codex stops the sync and looks again, even on a room of the same id', async () => {
    let account = SIGNED_IN
    const { service, sync } = setup({ account: async () => account })
    await service.refresh()
    await service.refresh()
    expect(sync.start).toHaveBeenCalledOnce()
    account = { state: 'signed-in', account: { accountId: 'acct-1', userId: 'user-2' } }
    expect(await service.refresh()).toMatchObject({ state: 'ready' })
    expect(sync.stop).toHaveBeenCalledOnce()
    expect(sync.start).toHaveBeenCalledTimes(2)
  })
})

describe('DotService: a sign-in change', () => {
  it('with the same account and person signed in and the sync up, looks nothing up again; with another, it does', async () => {
    let account = SIGNED_IN
    const { service, api, sync } = setup({ account: async () => account })
    await service.refresh()
    expect(api.primary).toHaveBeenCalledOnce()
    expect(await service.refresh('sign-in')).toEqual({ state: 'ready', name: 'Pip', roomId: 'room-1', color: '#7a5cff' })
    expect(api.primary).toHaveBeenCalledOnce()
    expect(api.room).toHaveBeenCalledOnce()
    // Try again (or a room change) looks it up whatever stands.
    await service.refresh()
    expect(api.primary).toHaveBeenCalledTimes(2)
    account = { state: 'signed-in', account: { accountId: 'acct-1', userId: 'user-2' } }
    expect(await service.refresh('sign-in')).toMatchObject({ state: 'ready' })
    expect(api.primary).toHaveBeenCalledTimes(3)
    expect(sync.start).toHaveBeenCalledTimes(2)
  })

  it('a lookup that failed in passing is looked up again on a sign-in change, so its warning can clear', async () => {
    let fail = false
    const { service, api, notices } = setup({ primary: async () => (fail ? Promise.reject(passing()) : PIP) })
    await service.refresh()
    fail = true
    await service.refresh()
    // The warning is said in the thread once.
    expect(notices).toEqual(['Could not find your dot: GET tbo/primary: Service unavailable'])
    fail = false
    expect(await service.refresh('sign-in')).not.toHaveProperty('warning')
    expect(api.primary).toHaveBeenCalledTimes(3)
  })

  it('an error retried and failing the same way is said once, though the dot was looked for in between', async () => {
    const { service, notices, dueIn, advance } = setup({ primary: async () => Promise.reject(new Error('offline')) })
    await service.refresh()
    await advance(dueIn())
    await advance(dueIn())
    expect(notices).toEqual(['Could not find your dot: offline'])
  })
})

describe('DotService: disposed (item 11)', () => {
  it('after dispose nothing refreshes or starts: no lookups, no retry, no setting change heard', async () => {
    const { service, api, settings, pending, sync } = setup({ primary: async () => Promise.reject(new Error('offline')) })
    await service.refresh()
    expect(pending()).toBe(1)
    service.dispose()
    expect(pending()).toBe(0)
    const before = service.status()
    expect(await service.refresh()).toBe(before)
    settings.set(DOT_ENABLED_KEY, 'on')
    service.onSettingChanged(DOT_ENABLED_KEY)
    expect(api.primary).toHaveBeenCalledOnce()
    expect(sync.start).not.toHaveBeenCalled()
  })

  it('a refresh under way when disposed starts no sync', async () => {
    const lookup = deferred<DotPrimary | null>()
    const { service, sync } = setup({ primary: () => lookup.promise })
    const refreshing = service.refresh()
    await waitUntil(() => expect(service.status().state).toBe('looking'))
    service.dispose()
    lookup.resolve(PIP)
    await refreshing
    expect(sync.start).not.toHaveBeenCalled()
  })
})

describe('DotService: notices in the thread and live (item 12)', () => {
  it("says a sync failure and a sign-in failure in the dot's thread once while it lasts, and again after it cleared", async () => {
    let signedIn = true
    const { service, sync, notices } = setup({ account: async () => (signedIn ? SIGNED_IN : Promise.reject(new DotError('Codex sign-in', 'Codex gave no ChatGPT token'))) })
    await service.refresh()
    sync.health({ new: 'HTTP 503' })
    // Another part changing leaves this one's message as it was: not said again.
    sync.health({ new: 'HTTP 503', older: { message: 'HTTP 502', lasting: false } })
    expect(notices).toEqual(["The dot's conversation stopped updating: HTTP 503", "Older messages in the dot's conversation could not all be loaded: HTTP 502"])
    sync.health({})
    sync.health({ new: 'HTTP 503' })
    expect(notices).toHaveLength(3)
    expect(notices[2]).toBe("The dot's conversation stopped updating: HTTP 503")
    signedIn = false
    await service.refresh()
    await service.refresh()
    expect(notices.slice(3)).toEqual(['Could not check the Codex sign-in: Codex sign-in: Codex gave no ChatGPT token'])
  })

  it('broadcasts each change of live, so the card can say live or polling', async () => {
    const { service, sync, seen } = setup()
    await service.refresh()
    const told = seen.length
    sync.live(false)
    sync.live(true)
    expect(seen.slice(told).map((s) => (s.state === 'ready' ? s.live : null))).toEqual([false, true])
  })
})

/** The setting written again, as Settings does: the dot is decided again. */
const settingsChange = (service: DotService) => service.onSettingChanged(DOT_ENABLED_KEY)

describe('DotService.warn', () => {
  it('shows what failed in a part while ready, one line each, broadcast only on a change, and drops it once the dot stops', async () => {
    const { service, settings, seen } = setup()
    service.warn('tasks', 'Tasks broke')
    // Not ready yet: nothing shows (and nothing is broadcast).
    expect(seen).toEqual([])
    await service.refresh()
    expect(service.status()).toMatchObject({ warning: 'Tasks broke' })
    service.warn('updates', 'Updates broke')
    expect(service.status()).toMatchObject({ warning: 'Tasks broke\nUpdates broke' })
    const told = seen.length
    service.warn('updates', 'Updates broke')
    expect(seen).toHaveLength(told)
    service.warn('tasks', null)
    expect(service.status()).toEqual({ state: 'ready', name: 'Pip', roomId: 'room-1', color: '#7a5cff', warning: 'Updates broke' })
    // Turned off: the parts stop, and what they said goes with them.
    settings.set(DOT_ENABLED_KEY, 'off')
    await service.refresh()
    settings.set(DOT_ENABLED_KEY, 'on')
    expect(await service.refresh()).not.toHaveProperty('warning')
  })
})

describe('DotService: round 2', () => {
  it('a Codex call that got no answer (a timeout, the app-server connection dropping in an update) keeps a running sync, as a warning', async () => {
    let fail: unknown = null
    const { service, sync } = setup({ account: async () => (fail ? Promise.reject(fail) : SIGNED_IN) })
    await service.refresh()
    fail = new CallTimeoutError('getAuthStatus had no answer within 30 s')
    expect(await service.refresh()).toMatchObject({ state: 'ready', roomId: 'room-1', warning: 'Could not check the Codex sign-in: getAuthStatus had no answer within 30 s' })
    fail = new Error('codex app-server connection closed')
    expect(await service.refresh()).toMatchObject({ state: 'ready', warning: 'Could not check the Codex sign-in: codex app-server connection closed' })
    fail = new Error('codex app-server closed its output')
    expect(await service.refresh()).toMatchObject({ state: 'ready', warning: 'Could not check the Codex sign-in: codex app-server closed its output' })
    fail = new Error('codex app-server exited (code 1)')
    expect(await service.refresh()).toMatchObject({ state: 'ready', warning: 'Could not check the Codex sign-in: codex app-server exited (code 1)' })
    expect(sync.stop).not.toHaveBeenCalled()
    // Codex answering with an error is no passing failure: the dot is lost.
    fail = new JsonRpcError(-32601, 'method not found')
    expect(await service.refresh()).toMatchObject({ state: 'error' })
    expect(sync.stop).toHaveBeenCalledOnce()
  })

  it('a Codex call that got no answer with no sync up is an error, as before', async () => {
    const { service } = setup({ account: async () => Promise.reject(new CallTimeoutError('getAuthStatus had no answer within 30 s')) })
    expect(await service.refresh()).toEqual({ state: 'error', error: 'Could not check the Codex sign-in: getAuthStatus had no answer within 30 s' })
  })

  it('a lookup that finds another room stops the old sync at once, even when the new room then fails to read in passing', async () => {
    let primary = PIP
    let roomFails = false
    const { service, sync } = setup({
      primary: async () => primary,
      room: async (id) => (roomFails ? Promise.reject(passing('GET messaging/rooms/{room}')) : { ...ROOM, id }),
    })
    await service.refresh()
    primary = { ...PIP, roomId: 'room-2' }
    roomFails = true
    expect(await service.refresh()).toEqual({ state: 'error', error: "Could not open Pip's conversation: GET messaging/rooms/{room}: Service unavailable" })
    expect(sync.stop).toHaveBeenCalledOnce()
    expect(service.destination().roomId).toBeNull()
    roomFails = false
    expect(await service.refresh()).toMatchObject({ state: 'ready', roomId: 'room-2' })
    expect(sync.start).toHaveBeenLastCalledWith(primary, { ...ROOM, id: 'room-2' }, expect.anything(), ACCOUNT_1)
  })

  it("says a failure in the dot's thread before its sync stops, while the dot's run is still attached", async () => {
    let fail = false
    const { service, sync, notices } = setup({ room: async () => (fail ? Promise.reject(new DotError('GET messaging/rooms/{room}', 'Forbidden', 403)) : ROOM) })
    await service.refresh()
    const heardAtStop: string[][] = []
    sync.stop.mockImplementation(() => void heardAtStop.push([...notices]))
    fail = true
    await service.refresh()
    expect(heardAtStop).toEqual([["Could not open Pip's conversation: GET messaging/rooms/{room}: Forbidden"]])
  })

  it("names where Orbit's updates go: the account Codex is signed in as and the room synced; unknown parts are null", async () => {
    let account: CodexAccount = SIGNED_IN
    let fail = false
    const { service } = setup({ account: async () => account, primary: async () => (fail ? Promise.reject(new Error('offline')) : PIP) })
    expect(service.destination()).toEqual({ account: null, roomId: null })
    await service.refresh()
    expect(service.destination()).toEqual({ account: ACCOUNT_1, roomId: 'room-1' })
    // Someone else signs in and their lookup fails: their account is known, no room is.
    account = { state: 'signed-in', account: { accountId: 'acct-2', userId: 'user-2' } }
    fail = true
    await service.refresh()
    expect(service.destination()).toEqual({ account: { accountId: 'acct-2', userId: 'user-2' }, roomId: null })
  })
})
