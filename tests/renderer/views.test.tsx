import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import { useOrbit } from '../../src/renderer/state/useOrbit'
import { BOARD, FOR_YOU, goalView, sessionView, viewFromKey, viewKey } from '../../src/renderer/views'
import { goal } from './helpers'

describe('views', () => {
  it('a view and its stored key round trip, and an empty key is the board', () => {
    for (const v of [BOARD, FOR_YOU, goalView('g1')]) expect(viewFromKey(viewKey(v))).toEqual(v)
    expect([viewKey(BOARD), viewKey(FOR_YOU), viewKey(goalView('g1'))]).toEqual(['board', 'for-you', 'g1'])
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
})
