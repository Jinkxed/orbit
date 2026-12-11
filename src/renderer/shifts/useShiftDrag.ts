import type { ShiftGroup, ShiftItem } from '../../shared/shifts'
import { useDragDrop } from '../state/useDragDrop'

/** Where a dragged item can be dropped: on an item in Queued, on a group card, or on the Queued list. */
export type ShiftDropTarget = { kind: 'item'; item: ShiftItem } | { kind: 'group'; group: ShiftGroup } | { kind: 'queued' }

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

const targetId = (t: ShiftDropTarget): string => (t.kind === 'item' ? `item:${t.item.id}` : t.kind === 'group' ? `group:${t.group.id}` : 'queued')

/**
 * Dragging queued work into groups (useDragDrop), as the Tasks page groups tasks (useTaskDrag): dropping an item on an
 * item in Queued makes a group of the two (the one dropped on first), on a group card moves it into that group, on the
 * Queued list takes it out of its group. A drop that would change nothing (an item on itself, on its own group, an item
 * in Queued on Queued) is refused, so its target never lights up and the event passes to the target around it: an item
 * in a group card hands it to the card. Items of a run are not dragged at all.
 */
export function useShiftDrag({ group, move, run, onGrouped }: ShiftDragActions) {
  const { source, target } = useDragDrop<ShiftItem, ShiftDropTarget>({
    type: SHIFT_DRAG_TYPE,
    targetId,
    run,
    actionFor: (item, t) => {
      if (t.kind === 'item') {
        if (item.id === t.item.id || t.item.groupId !== null) return null
        return async () => onGrouped(await group(NEW_GROUP_NAME, [t.item.id, item.id]))
      }
      if (t.kind === 'group') return item.groupId === t.group.id ? null : () => move(item.id, t.group.id)
      return item.groupId === null ? null : () => move(item.id, null)
    },
  })
  return {
    /** Makes a waiting item's row draggable. */
    source: (item: ShiftItem) => source(item, item.id),
    target,
  }
}
