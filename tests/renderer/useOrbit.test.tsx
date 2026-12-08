import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { keep, useOrbit } from '../../src/renderer/state/useOrbit'
import type { ChangeEvent } from '../../src/shared/types'
import { launching, outsideRow } from './helpers'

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
    // waitFor polls every 50 ms; the hook itself starts no interval (the old minute refresh of goals is gone).
    expect(intervals.mock.calls.filter(([, ms]) => (ms ?? 0) >= 1_000)).toEqual([])
  })
})

describe('useOrbit stored selection', () => {
  it('a stored selection holding a former goal id opens on the board, ready without reading any goals', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'g-pricing-model' } })
    // The bridge has no goals to read: the hook must not reach for them.
    expect('goals' in bridge).toBe(false)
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
    bridge.settings.get = vi.fn((key: string) => (key === 'ui.selected' ? new Promise<string | null>((r) => (answer = r)) : stored(key)))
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
    bridge.settings.get = vi.fn((key: string) => (key === 'ui.selected' ? Promise.reject(new Error('The database is locked')) : stored(key)))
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
