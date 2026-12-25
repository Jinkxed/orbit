import type { ShiftGroup, ShiftItem } from '../../shared/shifts'
import { useGroupDrag } from '../grouping/useGroupDrag'

export interface ShiftDragActions {
  group(name: string, itemIds: string[]): Promise<ShiftGroup>
  move(itemId: string, groupId: string | null): Promise<unknown>
  /** Runs a drop's action, showing its error (useAction's run). */
  run(work: () => Promise<unknown>): Promise<unknown>
  /** A drop made this group: its name opens for editing. */
  onGrouped(group: ShiftGroup): void
}

/** The type an item's drag carries; a drag without it (a task, a session card, a file from Finder) is never an item's. */
export const SHIFT_DRAG_TYPE = 'application/x-orbit-shift-item'

/** What a group made by a drop is called until it is renamed. */
export const NEW_GROUP_NAME = 'New group'

export function useShiftDrag({ group, move, run, onGrouped }: ShiftDragActions) {
  return useGroupDrag<ShiftItem>({
    type: SHIFT_DRAG_TYPE, run, key: item => item.id, groupOf: item => item.groupId,
    // Queued work runs in order, starting with the item dropped on.
    pair: async (a, b) => onGrouped(await group(NEW_GROUP_NAME, [b.id, a.id])),
    move: (item, id) => move(item.id, id),
  })
}
