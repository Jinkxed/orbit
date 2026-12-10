import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { withShiftsPreview } from '../../src/renderer/fixtures/orbit.fixture'
import { useShift } from '../../src/renderer/shifts/useShifts'
import type { ShiftView } from '../../src/shared/shifts'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'

/** A bridge whose `shifts.get` answers with a fresh copy of what `current` holds, and whose changes the test sends. */
function shiftBridge(current: { shift: ShiftView | null }) {
  const listeners = new Set<(e: ChangeEvent) => void>()
  const get = vi.fn(async () => (current.shift ? structuredClone(current.shift) : null))
  const bridge = {
    onChange: (listener: (e: ChangeEvent) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    shifts: { get },
  } as unknown as Pick<OrbitBridge, 'onChange' | 'shifts'>
  const send = (e: ChangeEvent) => act(() => listeners.forEach((listener) => listener(e)))
  return { bridge, get, send }
}

const preview = (): ShiftView => withShiftsPreview({}, null).shifts![0]!

describe('useShift', () => {
  it('keeps the shift it has when a `shifts` change rereads the same one, and takes a changed one', async () => {
    const current = { shift: preview() }
    const { bridge, get, send } = shiftBridge(current)
    const { result } = renderHook(() => useShift(bridge, current.shift.id))
    await waitFor(() => expect(result.current).toMatchObject({ id: current.shift.id }))
    const first = result.current
    send({ kind: 'shifts' })
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2))
    // Read again: a copy that says the same, so nothing that shows it renders again.
    await act(async () => {})
    expect(result.current).toBe(first)
    current.shift = { ...current.shift, title: 'Renamed' }
    send({ kind: 'shifts' })
    await waitFor(() => expect(result.current).toMatchObject({ title: 'Renamed' }))
  })

  it('reads nothing while no id is set, and says no shift once a read of a gone id answers', async () => {
    const current: { shift: ShiftView | null } = { shift: null }
    const { bridge, get } = shiftBridge(current)
    const none = renderHook(() => useShift(bridge, null))
    expect(none.result.current).toBeUndefined()
    expect(get).not.toHaveBeenCalled()
    const gone = renderHook(() => useShift(bridge, 'gone'))
    await waitFor(() => expect(gone.result.current).toBeNull())
  })
})
