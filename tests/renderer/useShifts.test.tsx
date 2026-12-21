import { createRef } from 'react'
import { deferred } from '../deferred'
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { withShiftsPreview } from '../../src/renderer/fixtures/orbit.fixture'
import { useShiftRun, useShiftSettings, useShiftsState } from '../../src/renderer/shifts/useShifts'
import { SHIFT_SETTINGS_KEY, type ShiftRun, type ShiftsState } from '../../src/shared/shifts'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'

/** A bridge whose shifts and settings reads answer with fresh copies of what `current` holds, and whose changes the test sends. */
function shiftBridge(current: { run: ShiftRun | null; state?: ShiftsState; settings?: string | null }) {
  const listeners = new Set<(e: ChangeEvent) => void>()
  const run = vi.fn(async () => (current.run ? structuredClone(current.run) : null))
  const state = vi.fn(async () => structuredClone(current.state!))
  const get = vi.fn(async () => current.settings ?? null)
  const bridge = {
    onChange: (listener: (e: ChangeEvent) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    shifts: { run, state },
    settings: { get, set: vi.fn() },
  } as unknown as Pick<OrbitBridge, 'onChange' | 'shifts' | 'settings'>
  const send = (e: ChangeEvent) => act(() => listeners.forEach((listener) => listener(e)))
  return { bridge, run, state, get, send }
}

const preview = (): ShiftRun => withShiftsPreview({}, null).shifts!.runs[1]!

describe('useShiftRun', () => {
  it('keeps the run it has when a `shifts` change rereads the same one, and takes a changed one', async () => {
    const current = { run: preview() }
    const { bridge, run, send } = shiftBridge(current)
    const { result } = renderHook(() => useShiftRun(bridge, current.run.id))
    await waitFor(() => expect(result.current).toMatchObject({ id: current.run.id }))
    const first = result.current
    send({ kind: 'shifts' })
    await waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    // Read again: a copy that says the same, so nothing that shows it renders again.
    await act(async () => {})
    expect(result.current).toBe(first)
    current.run = { ...current.run, stopped: true }
    send({ kind: 'shifts' })
    await waitFor(() => expect(result.current).toMatchObject({ stopped: true }))
  })

  it('reads nothing while no id is set, and says no run once a read of a gone id answers', async () => {
    const { bridge, run } = shiftBridge({ run: null })
    const none = renderHook(() => useShiftRun(bridge, null))
    expect(none.result.current).toBeUndefined()
    await act(async () => {})
    expect(run).not.toHaveBeenCalled()
    const gone = renderHook(() => useShiftRun(bridge, 'gone'))
    await waitFor(() => expect(gone.result.current).toBeNull())
    expect(run).toHaveBeenCalledWith('gone')
  })
})

describe('useShiftsState', () => {
  it('manual refresh follows a newer broadcast and reports its failure', async () => {
    const { bridge, state, send } = shiftBridge({ run: null })
    const refresh = createRef<() => Promise<void>>()
    renderHook(() => useShiftsState(bridge, refresh))
    const stale = deferred<ShiftsState>()
    state.mockReturnValueOnce(stale.promise).mockRejectedValueOnce(new Error('offline'))
    const pending = refresh.current!()
    send({ kind: 'shifts' })
    await expect(pending).rejects.toThrow('offline')
    stale.reject(new Error('late'))
  })

  it('reads the state at once and again on each `shifts` change, and on no other', async () => {
    const shifts = withShiftsPreview({}, null).shifts!
    const current = { run: null, state: { groups: [], queued: [], active: [], past: shifts.runs.slice(1) } as ShiftsState }
    const { bridge, state, send } = shiftBridge(current)
    const { result } = renderHook(() => useShiftsState(bridge))
    await waitFor(() => expect(result.current?.past).toHaveLength(2))
    send({ kind: 'sessions' })
    await act(async () => {})
    expect(state).toHaveBeenCalledTimes(1)
    current.state = { ...current.state, active: [shifts.runs[0]!] }
    send({ kind: 'shifts' })
    await waitFor(() => expect(result.current?.active.map((r) => r.id)).toEqual(['run-audit']))
  })
})

describe('useShiftSettings', () => {
  it('parses what is stored, and reads it again when Settings > Shifts is saved, not when another setting is', async () => {
    const current = { run: null, settings: null as string | null }
    const { bridge, get, send } = shiftBridge(current)
    const { result } = renderHook(() => useShiftSettings(bridge.settings, bridge.onChange))
    await waitFor(() => expect(result.current).toMatchObject({ nightTime: '01:00', nightDays: [0, 1, 2, 3, 4, 5, 6], model: null, keepAwake: true }))
    send({ kind: 'settings', key: 'schedule' })
    await act(async () => {})
    expect(get).toHaveBeenCalledTimes(1)
    current.settings = JSON.stringify({ nightTime: '02:30', nightDays: [1, 2, 3, 4, 5] })
    send({ kind: 'settings', key: SHIFT_SETTINGS_KEY })
    await waitFor(() => expect(result.current).toMatchObject({ nightTime: '02:30', nightDays: [1, 2, 3, 4, 5] }))
  })
})
