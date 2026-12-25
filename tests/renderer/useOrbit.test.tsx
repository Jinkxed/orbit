import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { StartedNavigation, useOpensStarted, OPEN_STARTED_KEY } from '../../src/renderer/composer/send'
import { shareRows } from '../../src/renderer/state/shareRows'
import { keep, useOrbit } from '../../src/renderer/state/useOrbit'
import type { ChangeEvent } from '../../src/shared/types'
import { deferred } from '../deferred'
import { launching, outsideRow } from './helpers'
import type { SettingKey } from '../../src/shared/settingKeys'

afterEach(() => vi.restoreAllMocks())

/** A fixture bridge on the board with one outside session pinned, whose change broadcasts the test drives by hand. */
function setup() {
  const bridge = createFixtureBridge({
    outside: [outsideRow({ id: 'o1' })],
    board: { groups: [], groupOf: {}, pinned: ['claude:o1'] },
    settings: { 'ui.selected': 'board' },
  })
  const listeners: ((e: ChangeEvent) => void)[] = []
  bridge.onChange = (cb) => {
    listeners.push(cb)
    return () => listeners.splice(listeners.indexOf(cb), 1)
  }
  const fire = (e: ChangeEvent) => act(async () => listeners.forEach((cb) => cb(e)))
  return { bridge, fire }
}

describe('useOrbit refresh', () => {
  it('keeps the link context callbacks stable as streamed steps change the board', async () => {
    const { bridge, fire } = setup()
    const open = vi.spyOn(bridge, 'openLink').mockRejectedValue(new Error('Cannot open this file'))
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    const { openLink, openExternal } = result.current
    bridge.sessions.list = vi.fn().mockResolvedValue([outsideRow({ id: 'new', kind: 'run' })])
    await fire({ kind: 'sessions', runIds: ['new'] })
    expect(result.current.sessionRows[0]?.id).toBe('new')
    expect(result.current.openLink).toBe(openLink)
    expect(result.current.openExternal).toBe(openExternal)
    await act(async () => openLink('src/main.ts', '/work'))
    expect(open).toHaveBeenCalledWith('src/main.ts', '/work')
    expect(result.current.error).toBe('Cannot open this file')
  })

  it.each(['before', 'after'])('uses the show snapshot when the old toolbar read fails %s showing', async (when) => {
    const { bridge, fire } = setup()
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.outside).toHaveLength(1))
    const before = deferred<never[]>()
    const fresh = outsideRow({ id: 'fresh' })
    vi.spyOn(bridge.outside, 'scan').mockResolvedValue(undefined)
    const list = vi.spyOn(bridge.outside, 'list').mockReturnValueOnce(before.promise).mockResolvedValue([fresh])
    const refresh = result.current.refreshRunningRows()
    await waitFor(() => expect(list).toHaveBeenCalledOnce())
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    await fire({ kind: 'outside', outsideIds: ['o1'] })
    if (when === 'before') await act(async () => before.reject(new Error('Old error')))
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await expect(refresh).resolves.toEqual([])
    expect(result.current.outside).toEqual([fresh])
    if (when === 'after') await act(async () => before.reject(new Error('Old error')))
    expect(result.current.error).toBeNull()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('keeps the post-show snapshot when a pre-hide list read finishes late', async () => {
    const { bridge, fire } = setup()
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.outside).toHaveLength(1))
    const before = deferred<never[]>()
    const fresh = outsideRow({ id: 'fresh' })
    const list = vi.spyOn(bridge.outside, 'list').mockReturnValueOnce(before.promise).mockResolvedValue([fresh])
    await fire({ kind: 'outside' })
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    await fire({ kind: 'outside' })
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(result.current.outside).toEqual([fresh])
    await act(async () => before.resolve([]))
    expect(result.current.outside).toEqual([fresh])
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('reads each list once when a parent change notifies both lists', async () => {
    const { bridge, fire } = setup()
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    bridge.sessions.list = vi.fn().mockResolvedValue([])
    bridge.outside.list = vi.fn().mockResolvedValue([])
    await fire({ kind: 'outside', pairedWithSessions: true })
    await fire({ kind: 'sessions' })
    expect(bridge.outside.list).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(bridge.sessions.list).toHaveBeenCalledExactlyOnceWith(undefined)
  })

  it('patches a named outside row without fetching the runs', async () => {
    const { bridge, fire } = setup()
    const a = outsideRow({ id: 'a' })
    const b = outsideRow({ id: 'b' })
    const moved = { ...a, title: 'New title' }
    bridge.outside.list = vi.fn().mockResolvedValueOnce([a, b]).mockResolvedValueOnce([moved])
    bridge.sessions.list = vi.fn().mockResolvedValue([])
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.outside).toEqual([a, b]))
    await fire({ kind: 'outside', outsideIds: ['a'] })
    expect(bridge.outside.list).toHaveBeenLastCalledWith(['a'])
    expect(bridge.sessions.list).toHaveBeenCalledTimes(1)
    expect(result.current.outside).toContainEqual(moved)
    expect(result.current.outside).toContain(b)
  })

  it('patches only changed runs, keeps untouched objects, and restores database order on a tie', async () => {
    const { bridge, fire } = setup()
    const run = (id: string, ms: number) => outsideRow({ kind: 'run', id, lastActivityAt: new Date(ms).toISOString() })
    const a = run('a', 1)
    const b = run('b', 2)
    const list = vi.fn().mockResolvedValueOnce([b, a]).mockResolvedValueOnce([run('a', 2)]).mockResolvedValueOnce([run('a', 2)])
      .mockResolvedValueOnce([run('a', 3), run('b', 2)])
    bridge.sessions.list = list
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.sessionRows).toEqual([b, a]))
    await fire({ kind: 'sessions', runIds: ['a'] })
    expect(list).toHaveBeenLastCalledWith(['a'])
    const rows = result.current.sessionRows
    expect(rows).toEqual([run('a', 2), b])
    expect(rows[1]).toBe(b)
    await fire({ kind: 'sessions', runIds: ['a'] })
    expect(result.current.sessionRows).toBe(rows)
    await fire({ kind: 'sessions', runIds: ['a', 'b'] })
    expect(result.current.sessionRows).toEqual([run('a', 3), b])
    expect(result.current.sessionRows[1]).toBe(b)
  })

  it('rereads untouched cards if a shift link expires during a patch', async () => {
    const { bridge, fire } = setup()
    const now = vi.spyOn(Date, 'now').mockReturnValue(100)
    const card = outsideRow({ id: 'a', kind: 'run' })
    const linked = { ...card, shift: { shiftRunId: 'shift', role: 'worker', label: 'Done', expiresAt: 101 } }
    const patch = deferred<never[]>()
    const list = vi.fn().mockResolvedValueOnce([linked]).mockReturnValueOnce(patch.promise).mockResolvedValue([card])
    bridge.sessions.list = list
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.sessionRows).toEqual([linked]))
    await fire({ kind: 'sessions', runIds: ['b'] })
    now.mockReturnValue(101)
    await act(async () => patch.resolve([]))
    expect(list.mock.calls).toEqual([[undefined], [['b']], [undefined]])
    expect(result.current.sessionRows).toEqual([card])
  })

  it('collects changes during a read and recovers with a full snapshot after a failure or an outside change', async () => {
    const { bridge, fire } = setup()
    const initial = deferred<never[]>()
    const patch = deferred<never[]>()
    const list = vi.fn().mockResolvedValue([]).mockReturnValueOnce(initial.promise).mockReturnValueOnce(patch.promise)
    bridge.sessions.list = list
    renderHook(() => useOrbit(bridge))
    await fire({ kind: 'sessions', runIds: ['a'] })
    await fire({ kind: 'sessions', runIds: ['a'], heartbeatIds: ['b'] })
    expect(list).toHaveBeenCalledTimes(1)
    await act(async () => initial.resolve([]))
    expect(list).toHaveBeenLastCalledWith(['a', 'b'])
    await fire({ kind: 'sessions', runIds: ['c'] })
    await act(async () => patch.reject(new Error('Read failed')))
    expect(list.mock.calls).toEqual([[undefined], [['a', 'b']], [undefined]])
    await fire({ kind: 'outside' })
    expect(list).toHaveBeenNthCalledWith(4, undefined)
  })

  it('only a visit clears alerts, even if a held reply moves the thread to another ref', async () => {
    const { bridge } = setup()
    const clear = vi.spyOn(bridge.sessions, 'clearNotices').mockResolvedValue(undefined)
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    await act(async () => result.current.viewSession({ type: 'outside', id: 'o1' }))
    const ref = { type: 'run' as const, id: 'r1' }
    await act(async () => result.current.select({ kind: 'session', ref }, null, { type: 'outside', id: 'o1' }))
    expect(clear).toHaveBeenCalledExactlyOnceWith({ type: 'outside', id: 'o1' })
    await act(async () => result.current.viewSession(ref))
    expect(clear).toHaveBeenLastCalledWith(ref)
  })

  it('an action error stays visible after the refresh that follows it', async () => {
    const { bridge, fire } = setup()
    bridge.board.pin = vi.fn().mockRejectedValue(new Error('Could not unpin the card'))
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    await act(async () => result.current.unpin('claude:o1'))
    expect(result.current.error).toBe('Could not unpin the card')
    // Later refreshes succeed; the error stays until the next action starts.
    await fire({ kind: 'outside' })
    await fire({ kind: 'board' })
    await act(async () => new Promise<void>((r) => setTimeout(r, 20)))
    expect(result.current.error).toBe('Could not unpin the card')
    // The next action clears it.
    bridge.board.pin = vi.fn().mockResolvedValue(undefined)
    await act(async () => result.current.unpin('claude:o1'))
    expect(result.current.error).toBeNull()
  })

  it('an action refreshes through the change broadcast it causes, not a refresh of its own', async () => {
    const { bridge, fire } = setup()
    const layout = vi.spyOn(bridge.board, 'layout')
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    await waitFor(() => expect(layout).toHaveBeenCalledTimes(1))
    await act(async () => result.current.movePin('claude:o1', null))
    // setup() holds the broadcasts back: until one fires, nothing reads the layout again.
    await act(async () => new Promise<void>((r) => setTimeout(r, 20)))
    expect(layout).toHaveBeenCalledTimes(1)
    await fire({ kind: 'board' })
    await waitFor(() => expect(layout).toHaveBeenCalledTimes(2))
  })

  it('reads no list on a timer: only broadcasts read the lists again', async () => {
    const intervals = vi.spyOn(window, 'setInterval')
    const { bridge } = setup()
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    await act(async () => new Promise<void>((r) => setTimeout(r, 20)))
    // waitFor polls every 50 ms; the hook itself starts no interval.
    expect(intervals.mock.calls.filter(([, ms]) => (ms ?? 0) >= 1_000)).toEqual([])
  })
})

describe('useOrbit stored selection', () => {
  it('shares the open preference, retrying failures and dropping it on a relevant setting change', async () => {
    const bridge = createFixtureBridge({ settings: { [OPEN_STARTED_KEY]: 'stay' } })
    const { result } = renderHook(() => useOpensStarted(bridge))
    const read = vi.spyOn(bridge.settings, 'get').mockRejectedValueOnce(new Error('Read failed'))
    expect(result.current({ said: 'Speak' })).toBe(true)
    expect(read).not.toHaveBeenCalled()
    await expect(result.current()).rejects.toThrow('Read failed')
    expect(await result.current()).toBe(false)
    await bridge.settings.set('ui.layout', 'left')
    expect(await result.current()).toBe(false)
    expect(read).toHaveBeenCalledTimes(2)
    await bridge.settings.set(OPEN_STARTED_KEY, 'open')
    expect(await result.current()).toBe(true)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('hands voice to the acknowledged run even when a view save fails and starts normally stay on Home', async () => {
    const bridge = createFixtureBridge({ settings: { 'composer.openStarted': 'stay' } })
    const save = deferred()
    const voice = { said: 'Read the release draft' }
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    vi.spyOn(bridge.settings, 'set').mockImplementation(() => save.promise)
    let started: StartedNavigation | undefined
    await act(async () => {
      started = await result.current.startSession({
        provider: 'claude', model: 'claude-opus-5-5', fast: false, effort: null,
        folder: 'scratch', permissionProfile: 'auto', text: voice.said,
      }, voice)
    })
    expect(started).toBeInstanceOf(StartedNavigation)
    const view = result.current.view
    expect(view).toMatchObject({ kind: 'session', ref: { type: 'run' } })
    expect(result.current.intent?.voice).toEqual(voice)
    await act(async () => {
      save.reject(new Error('synthetic save failure'))
      await started!.settled
    })
    expect(result.current.view).toBe(view)
    expect(result.current.intent?.voice).toEqual(voice)
    expect(result.current.error).toContain('synthetic save failure')
    expect(await bridge.sessions.list()).toHaveLength(1)
  })

  it('a stored selection that names no view opens on the board, ready', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'g-pricing-model' } })
    const get = vi.spyOn(bridge.settings, 'get')
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(get).toHaveBeenCalledWith('ui.selected')
    expect(result.current.view).toEqual({ kind: 'board' })
    expect(result.current.awaitsLaunch).toBe(false)
    expect(result.current.error).toBeNull()
  })

  it('a stored session opens on its thread', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'session:run:r1' } })
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.view).toEqual({ kind: 'session', ref: { type: 'run', id: 'r1' } })
  })

  it('is not ready until the stored selection is read, so the shell never shows the board first', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'agents' } })
    let answer!: (v: string | null) => void
    const stored = bridge.settings.get
    bridge.settings.get = vi.fn((key: SettingKey) => (key === 'ui.selected' ? new Promise<string | null>((r) => (answer = r)) : stored(key)))
    const { result } = renderHook(() => useOrbit(bridge))
    await act(async () => new Promise<void>((r) => setTimeout(r, 20)))
    expect(result.current.ready).toBe(false)
    await act(async () => answer('agents'))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.view).toEqual({ kind: 'agents' })
  })

  it('a stored selection that cannot be read still opens the shell on the board, with its error', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'agents' } })
    const stored = bridge.settings.get
    bridge.settings.get = vi.fn((key: SettingKey) => (key === 'ui.selected' ? Promise.reject(new Error('The database is locked')) : stored(key)))
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.error).toBe('The database is locked')
    expect(result.current.view).toEqual({ kind: 'board' })
  })
})

describe("useOrbit and main's launch", () => {
  const WORKTREE = '~/codex-elsewhere/worktrees/9a1c/app'

  /**
   * A board whose lists answer one way while main launches and another once it has: a run the last quit left working
   * that the launch settled, and a session whose worktree is named by `.git` until CODEX_HOME is in. `over` is the
   * launch having finished in main.
   */
  function board(selected = 'board') {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': selected } })
    const state = { over: false }
    const lists = {
      outside: vi.fn(async () => [outsideRow({ id: 'o1', folder: WORKTREE, worktree: { name: state.over ? '9a1c' : 'app', path: WORKTREE } })]),
      sessions: vi.fn(async () => [outsideRow({ id: 'r1', kind: 'run', provider: 'codex', lastTurn: state.over ? 'interrupted' : 'in_progress' })]),
      todos: vi.spyOn(bridge.todos, 'list'),
      layout: vi.spyOn(bridge.board, 'layout'),
    }
    bridge.outside.list = lists.outside
    bridge.sessions.list = lists.sessions
    const calls = () => Object.fromEntries(Object.entries(lists).map(([name, spy]) => [name, spy.mock.calls.length]))
    return { bridge, state, calls }
  }
  const settle = () => act(async () => new Promise<void>((r) => setTimeout(r, 20)))

  it('shows the lists as the last quit left them, then reads every one again when the launch finishes', async () => {
    const { bridge, state, calls } = board()
    const launch = launching(bridge)
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    await waitFor(() => expect(result.current.sessionRows).toHaveLength(1))
    expect(result.current.launched).toBe(false)
    expect(result.current.sessionRows[0]!.lastTurn).toBe('in_progress')
    expect(result.current.outside[0]!.worktree).toEqual({ name: 'app', path: WORKTREE })
    await settle()
    expect(calls()).toEqual({ outside: 1, sessions: 1, todos: 1, layout: 1 })

    state.over = true
    await act(async () => launch.finish())
    await waitFor(() => expect(result.current.launched).toBe(true))
    // Main's events at the end of the launch read every early list again: what it settled replaces what the quit left.
    await waitFor(() => expect(result.current.sessionRows[0]!.lastTurn).toBe('interrupted'))
    await waitFor(() => expect(result.current.outside[0]!.worktree).toEqual({ name: '9a1c', path: WORKTREE }))
    await settle()
    expect(calls()).toEqual({ outside: 2, sessions: 2, todos: 2, layout: 2 })
    expect(result.current.error).toBeNull()
  })

  it('a session open at launch stays behind the checking line until the launch finishes', async () => {
    const { bridge } = board('session:run:r1')
    const launch = launching(bridge)
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.view).toEqual({ kind: 'session', ref: { type: 'run', id: 'r1' } })
    expect(result.current.awaitsLaunch).toBe(true)
    await settle()
    expect(result.current.awaitsLaunch).toBe(true)
    await act(async () => launch.finish())
    await waitFor(() => expect(result.current.launched).toBe(true))
    expect(result.current.awaitsLaunch).toBe(false)
  })

  it('the board, Tasks, Agents and Sites never wait behind the checking line', async () => {
    for (const selected of ['board', 'for-you', 'agents', 'sites']) {
      const { bridge } = board(selected)
      launching(bridge)
      const { result, unmount } = renderHook(() => useOrbit(bridge))
      await waitFor(() => expect(result.current.ready).toBe(true))
      expect(result.current.view.kind).toBe(selected)
      expect(result.current.launched).toBe(false)
      expect(result.current.awaitsLaunch).toBe(false)
      unmount()
    }
  })

  it('a session picked on the early board shows at once, behind the checking line; the write follows when main answers', async () => {
    const { bridge } = board()
    const launch = launching(bridge)
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.view).toEqual({ kind: 'board' })

    let picked!: Promise<void>
    act(() => {
      picked = result.current.select({ kind: 'session', ref: { type: 'outside', id: 'o1' } })
    })
    // No answer from main yet: the session is on screen, behind the checking line, and the stored view is unchanged.
    expect(result.current.view).toEqual({ kind: 'session', ref: { type: 'outside', id: 'o1' } })
    expect(result.current.opened).toBe(true)
    expect(result.current.awaitsLaunch).toBe(true)
    expect(await bridge.settings.get('ui.selected')).toBe('board')

    await act(async () => launch.finish())
    await act(async () => picked)
    expect(await bridge.settings.get('ui.selected')).toBe('session:outside:o1')
    expect(result.current.awaitsLaunch).toBe(false)
  })

  it('reads the lists once when the launch was already over (a window opened later)', async () => {
    const { bridge, calls } = board()
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.launched).toBe(true))
    await waitFor(() => expect(result.current.sessionRows).toHaveLength(1))
    await settle()
    expect(calls()).toEqual({ outside: 1, sessions: 1, todos: 1, layout: 1 })
  })

  it('a first sessions read that fails still opens the shell, with its error', async () => {
    const { bridge } = board()
    bridge.sessions.list = vi.fn().mockRejectedValue(new Error('The database is locked'))
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    await waitFor(() => expect(result.current.error).toBe('The database is locked'))
    expect(result.current.sessionRows).toEqual([])
  })

  it('a launch that fails keeps its reason on screen and reads the lists again: what it settled before it failed shows', async () => {
    const { bridge, state, calls } = board()
    const launch = launching(bridge)
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.sessionRows).toHaveLength(1))
    expect(result.current.sessionRows[0]!.lastTurn).toBe('in_progress')
    // The check settled this run, then threw.
    state.over = true
    await act(async () => launch.fail('Orbit could not check the runs from last time'))
    await waitFor(() => expect(result.current.error).toBe('Orbit could not check the runs from last time'))
    await waitFor(() => expect(result.current.sessionRows[0]!.lastTurn).toBe('interrupted'))
    await settle()
    expect(result.current.launched).toBe(false)
    expect(calls()).toEqual({ outside: 2, sessions: 2, todos: 2, layout: 2 })
    // Later refreshes succeed; the launch's reason stays.
    expect(result.current.error).toBe('Orbit could not check the runs from last time')
  })

  it('after a launch that fails the board shows, whatever view was stored: nothing else can be read', async () => {
    const { bridge } = board('session:run:r1')
    const launch = launching(bridge)
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.view).toEqual({ kind: 'session', ref: { type: 'run', id: 'r1' } })
    expect(result.current.awaitsLaunch).toBe(true)
    await act(async () => launch.fail('Orbit could not check the runs from last time'))
    await waitFor(() => expect(result.current.error).toBe('Orbit could not check the runs from last time'))
    await settle()
    expect(result.current.view).toEqual({ kind: 'board' })
    expect(result.current.awaitsLaunch).toBe(false)
  })
})

describe('shareRows', () => {
  const a = { id: 'a', jobs: [{ name: 'Build' }] }
  const b = { id: 'b', jobs: [] }
  const held = [a, b]

  it('keeps the list for equal snapshots and replaces only rows whose content changed', () => {
    expect(shareRows(held, structuredClone(held))).toBe(held)
    const next = structuredClone(held)
    next[0]!.jobs[0]!.name = 'Check'
    const rows = shareRows(held, next)
    expect(rows[0]).toBe(next[0])
    expect(rows[1]).toBe(b)
    expect(shareRows([{ id: 'a', n: null }], [{ id: 'a', n: NaN }])[0]!.n).toBeNaN()
  })

  it('follows ids through reorders, additions and removals', () => {
    const added = { id: 'c', jobs: [] }
    const reordered = shareRows(held, structuredClone([b, a]))
    expect(reordered[0]).toBe(b)
    expect(reordered[1]).toBe(a)
    const longer = shareRows(held, [added, ...structuredClone(held)])
    expect(longer[0]).toBe(added)
    expect(longer[1]).toBe(a)
    expect(longer[2]).toBe(b)
    const shorter = shareRows(held, [structuredClone(b)])
    expect(shorter).toHaveLength(1)
    expect(shorter[0]).toBe(b)
    expect(shareRows(held, [])).toEqual([])
  })
})

describe('keep', () => {
  it('returns the held rows when the new ones are equal, else the new ones', () => {
    const held = [{ id: 'a', n: 1 }]
    expect(keep(held, [{ id: 'a', n: 1 }])).toBe(held)
    const changed = [{ id: 'a', n: 2 }]
    expect(keep(held, changed)).toBe(changed)
    const first = [{ id: 'a' }]
    expect(keep(undefined, first)).toBe(first)
  })
})

it('a late reply updates only its own history entry after leaving the session', async () => {
  const { bridge } = setup()
  const { result } = renderHook(() => useOrbit(bridge))
  await waitFor(() => expect(result.current.ready).toBe(true))
  const from = { type: 'outside' as const, id: 'o1' }
  await act(async () => result.current.viewSession(from))
  await act(async () => result.current.select({ kind: 'board' }))
  await act(async () => result.current.select({ kind: 'session', ref: { type: 'run', id: 'r1' } }, null, from))
  expect(result.current.view.kind).toBe('board')
  expect(await bridge.settings.get('ui.selected')).toBe('board')
})
