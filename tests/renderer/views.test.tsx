import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { useOrbit } from '../../src/renderer/state/useOrbit'
import { AGENTS, BOARD, FOR_YOU, hasComposer, sessionView, shiftRunView, SHIFTS, SITES, viewFromKey, viewKey } from '../../src/renderer/views'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'
import type { StandingList } from '../../src/shared/standing'
import { deferred } from '../deferred'

describe('views', () => {
  it('a view and its stored key round trip, and an empty key is the board', () => {
    for (const v of [BOARD, FOR_YOU, AGENTS, SITES]) expect(viewFromKey(viewKey(v))).toEqual(v)
    expect([viewKey(BOARD), viewKey(FOR_YOU), viewKey(AGENTS), viewKey(SITES)]).toEqual(['board', 'for-you', 'agents', 'sites'])
    expect(viewFromKey(null)).toEqual(BOARD)
    expect(viewFromKey('')).toEqual(BOARD)
  })

  it('a view keeps a composer on Home, Tasks, a thread and the Shifts queue, but not on a run’s brief, Agents or Sites', () => {
    expect([BOARD, FOR_YOU, sessionView({ type: 'run', id: 'r1' }), SHIFTS].map(hasComposer)).toEqual([true, true, true, true])
    expect([shiftRunView('run-1'), AGENTS, SITES].map(hasComposer)).toEqual([false, false, false])
  })

  it('a stored key that names no view is the board', () => {
    for (const key of ['g1', 'old-view-7f3a', 'pricing-model', 'Board', 'session']) expect(viewFromKey(key)).toEqual(BOARD)
  })

  it('useOrbit opens the board when the stored view names no view', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'g1' } })
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.view).toEqual(BOARD)
    expect(result.current.opened).toBe(false)
  })

  it('a session view round trips as session:<outside|run>:<id>; a malformed one is the board', () => {
    const outside = sessionView({ type: 'outside', id: 'abc:1' })
    const run = sessionView({ type: 'run', id: 'r-9' })
    expect(viewKey(outside)).toBe('session:outside:abc:1')
    expect(viewKey(run)).toBe('session:run:r-9')
    for (const v of [outside, run]) expect(viewFromKey(viewKey(v))).toEqual(v)
    expect(viewFromKey('session:nope:1')).toEqual(BOARD)
  })

  it('useOrbit exposes the view, persists its key, and carries an intent once', async () => {
    const bridge = createFixtureBridge()
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.view).toEqual(BOARD)

    await act(() => result.current.select(FOR_YOU, { voice: { said: 'plan the week' } }))
    expect(result.current.view).toEqual(FOR_YOU)
    expect(result.current.intent).toEqual({ voice: { said: 'plan the week' } })
    expect(await bridge.settings.get('ui.selected')).toBe('for-you')
    act(() => result.current.consumeIntent())
    expect(result.current.intent).toBeNull()

    // A navigation without an intent clears one not yet spent.
    await act(() => result.current.select(FOR_YOU, { voice: { said: 'plan the week' } }))
    await act(() => result.current.select(AGENTS))
    expect(result.current.intent).toBeNull()
    expect(result.current.view).toEqual(AGENTS)
    expect(await bridge.settings.get('ui.selected')).toBe('agents')

    // An intent is for the view it came with, and shows there.
    const started = sessionView({ type: 'run', id: 'r-1' })
    await act(() => result.current.select(started, { voice: { said: 'draft the release notes' } }))
    expect(result.current.view).toEqual(started)
    expect(result.current.intent).toEqual({ voice: { said: 'draft the release notes' } })
    await act(() => result.current.select(BOARD))
    expect(result.current.intent).toBeNull()
    expect(await bridge.settings.get('ui.selected')).toBe('board')
  })

  /** A fixture bridge whose change broadcasts the test sends by hand, so the hook's reads are only its own. */
  function handBroadcasts(bridge: OrbitBridge) {
    const listeners: ((e: ChangeEvent) => void)[] = []
    bridge.onChange = (cb) => {
      listeners.push(cb)
      return () => listeners.splice(listeners.indexOf(cb), 1)
    }
    return () => act(async () => listeners.forEach((cb) => cb({ kind: 'standing' })))
  }

  it('useOrbit reads standing agents on every view: what main holds at once, the list on each broadcast; arriving at Agents lists and fetches if stale', async () => {
    const standing = { agents: [], problems: [{ source: 'codex-app' as const, message: 'no rrule column' }] }
    const bridge = createFixtureBridge({ standing })
    const changed = handBroadcasts(bridge)
    const list = vi.spyOn(bridge.standing, 'list')
    const heldRead = vi.spyOn(bridge.standing, 'held')
    const refresh = vi.spyOn(bridge.standing, 'refresh')
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.view).toEqual(BOARD)
    // On Home: only what main holds, which reads no store, and no fetch.
    await waitFor(() => expect(result.current.standing).toEqual(standing))
    expect(heldRead).toHaveBeenCalledTimes(1)
    expect(list).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    // A broadcast on Home reads the list, still with no fetch.
    await changed()
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    expect(refresh).not.toHaveBeenCalled()

    await act(() => result.current.select(AGENTS))
    expect(result.current.view).toEqual(AGENTS)
    expect(await bridge.settings.get('ui.selected')).toBe('agents')
    // Arriving lists once and asks for a fetch only if the last one is stale; a refresh answers no list of its own.
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    expect(refresh.mock.calls).toEqual([[false]])
    const held = result.current.standing

    // A broadcast reads the list again; with nothing changed the list held stays, so nothing re-renders.
    await changed()
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3))
    expect(result.current.standing).toBe(held)
    // What a broadcast reads replaces what is held.
    list.mockResolvedValueOnce({ agents: [], problems: [] })
    await changed()
    await waitFor(() => expect(result.current.standing).toEqual({ agents: [], problems: [] }))

    // Refresh forces the fetch, then reads the list once itself: main broadcasts only a change, and a read that failed
    // must not stay on screen.
    await act(() => result.current.refreshStanding())
    expect(refresh.mock.calls).toEqual([[false], [true]])
    expect(list).toHaveBeenCalledTimes(5)

    // Away from the tab, a broadcast still reads the list (the tab's count) and fetches nothing; an unchanged list
    // keeps what is held.
    const before = result.current.standing
    await act(() => result.current.select(BOARD))
    await changed()
    await waitFor(() => expect(list).toHaveBeenCalledTimes(6))
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(result.current.standing).toBe(before)
  })

  it('a forced refresh that goes through clears an earlier failure, though the list did not change', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'agents' } })
    handBroadcasts(bridge)
    const refresh = vi.spyOn(bridge.standing, 'refresh').mockRejectedValueOnce(new Error('codex cloud list failed'))
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.standingErrors).toEqual(['codex cloud list failed']))
    refresh.mockResolvedValueOnce(undefined)
    await act(() => result.current.refreshStanding())
    expect(result.current.standingErrors).toEqual([])
  })

  it('useOrbit keeps why a refresh failed through reads that succeed, until a refresh succeeds', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'agents' } })
    const changed = handBroadcasts(bridge)
    const list = vi.spyOn(bridge.standing, 'list')
    const refresh = vi.spyOn(bridge.standing, 'refresh').mockRejectedValue(new Error('codex cloud list failed'))
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.standingErrors).toEqual(['codex cloud list failed']))
    expect(refresh).toHaveBeenCalledWith(false)
    // A forced refresh that fails again says so again, and resolves: the tab's button stops spinning.
    await act(() => result.current.refreshStanding())
    expect(refresh).toHaveBeenLastCalledWith(true)
    expect(result.current.standingErrors).toEqual(['codex cloud list failed'])
    // A read that goes through is no news about the fetch: its failure stays.
    const reads = list.mock.calls.length
    await changed()
    await waitFor(() => expect(list.mock.calls.length).toBe(reads + 1))
    expect(result.current.standing).toEqual({ agents: [], problems: [] })
    expect(result.current.standingErrors).toEqual(['codex cloud list failed'])
    refresh.mockResolvedValueOnce(undefined)
    await act(() => result.current.refreshStanding())
    expect(result.current.standingErrors).toEqual([])
  })

  it('a list that answers after the arriving refresh failed keeps the refresh’s failure, and a failed read keeps its own', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'agents' } })
    const changed = handBroadcasts(bridge)
    // The list answers only when the test says so, after the refresh has already failed.
    let answer!: (l: { agents: []; problems: [] }) => void
    const list = vi.spyOn(bridge.standing, 'list').mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    // What main holds never answers here: the list alone sets what shows.
    vi.spyOn(bridge.standing, 'held').mockReturnValue(new Promise(() => {}))
    vi.spyOn(bridge.standing, 'refresh').mockRejectedValueOnce(new Error('codex cloud list failed'))
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.standingErrors).toEqual(['codex cloud list failed']))
    expect(result.current.standing).toBeNull()
    await act(async () => answer({ agents: [], problems: [] }))
    expect(result.current.standing).toEqual({ agents: [], problems: [] })
    expect(result.current.standingErrors).toEqual(['codex cloud list failed'])
    // A read that fails shows beside it; the next read that goes through clears only its own.
    list.mockRejectedValueOnce(new Error('standing store unreadable'))
    await changed()
    await waitFor(() => expect(result.current.standingErrors).toEqual(['codex cloud list failed', 'standing store unreadable']))
    await changed()
    await waitFor(() => expect(result.current.standingErrors).toEqual(['codex cloud list failed']))
  })

  it('a forced refresh replaces one still running: only the latest request’s outcome shows', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'agents' } })
    handBroadcasts(bridge)
    let hang!: (err: Error) => void
    const refresh = vi
      .spyOn(bridge.standing, 'refresh')
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise((_, reject) => (hang = reject)))
      .mockResolvedValueOnce(undefined)
    const list = vi.spyOn(bridge.standing, 'list')
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // The first forced refresh hangs; a second goes out anyway and answers.
    let first!: Promise<unknown>
    act(() => void (first = result.current.refreshStanding()))
    await act(() => result.current.refreshStanding())
    expect(refresh.mock.calls).toEqual([[false], [true], [true]])
    const reads = list.mock.calls.length
    // The hung one, stopped by main, settles last: its failure is not news.
    await act(async () => {
      hang(new Error('stopped by a newer refresh'))
      await first
    })
    expect(result.current.standingErrors).toEqual([])
    expect(list).toHaveBeenCalledTimes(reads)
  })

  it('keeps the newest standing list when a pre-refresh read answers late', async () => {
    const bridge = createFixtureBridge()
    const changed = handBroadcasts(bridge)
    const oldRead = deferred<StandingList>()
    const list = vi.spyOn(bridge.standing, 'list')
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.standing).not.toBeNull())
    list.mockReturnValueOnce(oldRead.promise)
    await changed()
    await act(() => result.current.refreshStanding())
    const fresh = result.current.standing
    await act(async () => oldRead.resolve({ agents: [], problems: [{ source: 'codex-app', message: 'Old result' }] }))
    expect(result.current.standing).toBe(fresh)
  })
})
