import { useCallback, useMemo, type Ref } from 'react'
import { storedChoice } from '../../shared/models'
import { parseShiftSettings, SHIFT_SETTINGS_KEY, shiftModel, type ShiftItem, type ShiftRun, type ShiftSettings, type ShiftsState } from '../../shared/shifts'
import type { AgentChoice, ChangeEvent, OrbitBridge } from '../../shared/types'
import { useStartingChoice } from '../composer/send'
import { readHomeFolder } from '../composer/StartComposer'
import { useBridgeRead } from '../state/useBridgeRead'
import { keep } from '../state/useOrbit'

const shiftsChanged = (e: ChangeEvent) => e.kind === 'shifts'
const shiftSettingsChanged = (e: ChangeEvent) => e.kind === 'settings' && e.key === SHIFT_SETTINGS_KEY
/** Whether two reads say the same (keep's test), so a broadcast that changed nothing re-renders nothing. */
const same = <T>(a: T, b: T): boolean => keep(a, b) === a
/** A read of one run by its id (useShiftRun): the id it was for, and the run, null when no run has it. */
type RunRead = { id: string | null; run: ShiftRun | null }

/**
 * The Shifts page's state (groups, Queued, running and past runs), read at once and on each `shifts` change; null until the first read answers. A read that says what shows already keeps what it has.
 */
export function useShiftsState(bridge: Pick<OrbitBridge, 'onChange' | 'shifts'>, refreshRef?: Ref<() => Promise<void>>): ShiftsState | null {
  return useBridgeRead(bridge.onChange, bridge.shifts.state, shiftsChanged, { same, refreshRef })
}

/**
 * One run read by its id, at once and on each `shifts` change, while `id` is set: a brief the state's recent runs leave
 * out. Undefined until a read of that id answers (or with none set), null when no run has it. A read for another id
 * never answers for this one.
 */
export function useShiftRun(bridge: Pick<OrbitBridge, 'onChange' | 'shifts'>, id: string | null): ShiftRun | null | undefined {
  const read = useCallback(async (): Promise<RunRead> => ({ id, run: id ? await bridge.shifts.run(id) : null }), [bridge.shifts, id])
  const value = useBridgeRead(bridge.onChange, read, shiftsChanged, { same })
  return id && value?.id === id ? value.run : undefined
}

/** Settings > Shifts as stored, read at once and again whenever they are saved; null until the first read answers. */
export function useShiftSettings(settings: OrbitBridge['settings'], onChange: OrbitBridge['onChange']): ShiftSettings | null {
  const read = useCallback(async () => parseShiftSettings(await settings.get(SHIFT_SETTINGS_KEY)), [settings])
  return useBridgeRead(onChange, read, shiftSettingsChanged, { same })
}

/** A run by its id among the state's running and recent ones; undefined when the state does not hold it. */
export const findRun = (state: ShiftsState | null, id: string): ShiftRun | undefined => state?.active.find((r) => r.id === id) ?? state?.past.find((r) => r.id === id)

/** A stored model and effort (an item's own, or Settings > Shifts') as a choice: undefined for none, or for a model no longer offered. */
export const storedOf = (stored: { model: string | null; effort: string | null } | null): AgentChoice | undefined =>
  stored?.model ? storedChoice(stored.model, stored.effort) : undefined

/** No model of its own: what the add box's work starts on until a model is picked there. */
export const NO_MODEL: Pick<ShiftItem, 'model' | 'effort'> = { model: null, effort: null }

/**
 * What an item starts on, as its pickers show it: its own model, else the shift model (shiftModel), else what a new
 * session starts on. A model no longer offered is never shown as picked.
 */
export function useShiftChoice(item: Pick<ShiftItem, 'model' | 'effort'>, settings: Pick<ShiftSettings, 'model' | 'effort'>): AgentChoice {
  const starting = useStartingChoice()
  const { model, effort } = shiftModel(item, settings) ?? NO_MODEL
  return useMemo(() => storedOf({ model, effort }) ?? starting, [model, effort, starting])
}

/**
 * The folder work added to a shift runs in unless another is picked: Home's remembered one while it is among the
 * recent folders (`recent`, newest first), else the newest recent one; null with none.
 */
export const shiftFolderOf = (home: string | null, recent: readonly string[]): string | null =>
  home !== null && recent.includes(home) ? home : (recent[0] ?? null)

/** shiftFolderOf, read now: where Tell Tasks' Add to a shift puts work, its box having no folder of its own. */
export async function defaultShiftFolder(bridge: Pick<OrbitBridge, 'sessions' | 'settings'>): Promise<string | null> {
  const [home, recent] = await Promise.all([readHomeFolder(bridge.settings), bridge.sessions.folders()])
  return shiftFolderOf(home, recent)
}
