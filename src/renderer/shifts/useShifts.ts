import { useCallback } from 'react'
import type { DetectedAgents } from '../../shared/agents'
import type { ShiftItemView, ShiftView } from '../../shared/shifts'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'
import { useBridgeRead } from '../state/useBridgeRead'
import { keep } from '../state/useOrbit'

const shiftsChanged = (e: ChangeEvent) => e.kind === 'shifts'
/** Whether two reads say the same (keep's test), so a `shifts` broadcast that changed nothing re-renders nothing. */
const sameShifts = (a: ShiftView[], b: ShiftView[]): boolean => keep(a, b) === a
/** A read of one shift by its id (useShift): the id it was for, and the shift, null when no shift has it. */
type ShiftRead = { id: string | null; shift: ShiftView | null }
/** Whether two reads of one shift say the same: the same id, and no shift in both or the same shift. */
const sameShift = (a: ShiftRead, b: ShiftRead): boolean =>
  a.id === b.id && (a.shift === null || b.shift === null ? a.shift === b.shift : sameShifts([a.shift], [b.shift]))

/**
 * Every shift, newest first, read at once and on each `shifts` change; null until the first read answers. A read that
 * says what shows already keeps the list it has.
 */
export function useShifts(bridge: Pick<OrbitBridge, 'onChange' | 'shifts'>): ShiftView[] | null {
  return useBridgeRead(bridge.onChange, bridge.shifts.list, shiftsChanged, { same: sameShifts })
}

/**
 * One shift read by its id, at once and on each `shifts` change, while `id` is set: the one picked when the list leaves it
 * out. Undefined until a read of that id answers (or with none set), null when no shift has it. A read for another id
 * never answers for this one.
 */
export function useShift(bridge: Pick<OrbitBridge, 'onChange' | 'shifts'>, id: string | null): ShiftView | null | undefined {
  const read = useCallback(async (): Promise<ShiftRead> => ({ id, shift: id ? await bridge.shifts.get(id) : null }), [bridge.shifts, id])
  const value = useBridgeRead(bridge.onChange, read, shiftsChanged, { same: sameShift })
  return id && value?.id === id ? value.shift : undefined
}

/**
 * Whether shift work can start: only Codex runs workers, so it needs Codex found and not hidden (a hidden provider reads
 * as missing). A detection that failed ('unknown') still offers it: confirming then says why it cannot start. Unknown
 * until detection answers, and hidden meanwhile, so no entry point shows and then goes.
 */
export const shiftsCanStart = (detected: DetectedAgents | null): boolean => detected !== null && detected.codex !== 'missing'

/** The shift and item a link points at, in the list read; null when it is not there (yet). */
export function findItem(shifts: readonly ShiftView[] | null, itemId: string): { shift: ShiftView; item: ShiftItemView } | null {
  for (const shift of shifts ?? []) {
    const item = shift.items.find((i) => i.id === itemId)
    if (item) return { shift, item }
  }
  return null
}

