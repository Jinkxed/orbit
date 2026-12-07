import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import { useOrbit } from '../../src/renderer/state/useOrbit'
import { AGENTS, BOARD, FOR_YOU, goalView, sessionView, SITES, viewFromKey, viewKey } from '../../src/renderer/views'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'
import { goal } from './helpers'

describe('views', () => {
  it('a view and its stored key round trip, and an empty key is the board', () => {
    for (const v of [BOARD, FOR_YOU, AGENTS, SITES, goalView('g1')]) expect(viewFromKey(viewKey(v))).toEqual(v)
    expect([viewKey(BOARD), viewKey(FOR_YOU), viewKey(AGENTS), viewKey(SITES), viewKey(goalView('g1'))]).toEqual(['board', 'for-you', 'agents', 'sites', 'g1'])
    expect(viewFromKey(null)).toEqual(BOARD)
    expect(viewFromKey('')).toEqual(BOARD)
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
    const bridge = createFixtureBridge({ goals: [goal({ id: 'g1', title: 'Pricing model' }), goal({ id: 'shut', title: 'Closed', tabOpen: false })] })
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
    await act(() => result.current.select(goalView('g1')))
    expect(result.current.intent).toBeNull()
    expect(result.current.view).toEqual(goalView('g1'))
    expect(await bridge.settings.get('ui.selected')).toBe('g1')

    // An intent is for the view it came with: one that does not show (no such goal, so the board does) never sees it.
    await act(() => result.current.select(goalView('gone'), { voice: { said: 'draft the release notes' } }))
    expect(result.current.view).toEqual(BOARD)
    expect(result.current.intent).toBeNull()
    const started = sessionView({ type: 'run', id: 'r-1' })
    await act(() => result.current.select(started, { voice: { said: 'draft the release notes' } }))
    expect(result.current.view).toEqual(started)
    expect(result.current.intent).toEqual({ voice: { said: 'draft the release notes' } })

    // Selecting a goal whose tab is closed opens the tab.
    await act(() => result.current.select(goalView('shut')))
    await waitFor(() => expect(result.current.view).toEqual(goalView('shut')))
    await act(() => result.current.select(BOARD))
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

  it('useOrbit reads standing agents only while Agents shows: once on arriving (a fetch if stale), then on each broadcast', async () => {
    const standing = { agents: [], problems: [{ source: 'codex-app' as const, message: 'no rrule column' }] }
    const bridge = createFixtureBridge({ standing })
    const changed = handBroadcasts(bridge)
    const list = vi.spyOn(bridge.standing, 'list')
    const refresh = vi.spyOn(bridge.standing, 'refresh')
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.view).toEqual(BOARD)
    expect(result.current.standing).toBeNull()
    expect(list).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()

    await act(() => result.current.select(AGENTS))
    expect(result.current.view).toEqual(AGENTS)
    expect(await bridge.settings.get('ui.selected')).toBe('agents')
    await waitFor(() => expect(result.current.standing).toEqual(standing))
    // Arriving lists once and asks for a fetch only if the last one is stale; a refresh answers no list of its own.
    expect(list).toHaveBeenCalledTimes(1)
    expect(refresh.mock.calls).toEqual([[false]])
    const held = result.current.standing

    // A broadcast reads the list again; with nothing changed the list held stays, so nothing re-renders.
    await changed()
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    expect(result.current.standing).toBe(held)
    // What a broadcast reads replaces what is held.
    list.mockResolvedValueOnce({ agents: [], problems: [] })
    await changed()
    await waitFor(() => expect(result.current.standing).toEqual({ agents: [], problems: [] }))

    // Refresh forces the fetch, then reads the list once itself: main broadcasts only a change, and a read that failed
    // must not stay on screen.
    await act(() => result.current.refreshStanding())
    expect(refresh.mock.calls).toEqual([[false], [true]])
    expect(list).toHaveBeenCalledTimes(4)

    // Away from the tab, broadcasts read nothing; the list held stays for the next arrival.
    const before = result.current.standing
    await act(() => result.current.select(BOARD))
    await changed()
    expect(list).toHaveBeenCalledTimes(4)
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
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // The first forced refresh hangs; a second goes out anyway and answers.
    let first!: Promise<unknown>
    act(() => void (first = result.current.refreshStanding()))
    await act(() => result.current.refreshStanding())
    expect(refresh.mock.calls).toEqual([[false], [true], [true]])
    // The hung one, stopped by main, settles last: its failure is not news.
    await act(async () => {
      hang(new Error('stopped by a newer refresh'))
      await first
    })
    expect(result.current.standingErrors).toEqual([])
  })
})
