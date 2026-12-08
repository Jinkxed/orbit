import type { DragEvent } from 'react'
import { fitGroupLabel, groupCardKey } from '../../shared/board'
import type { BoardColumn } from '../../shared/outside'
import type { BoardGroup, OutsideRow } from '../../shared/types'
import { useDragDrop } from '../state/useDragDrop'
import { folderName } from './folders'

/** The session card being dragged: its key, the group it is in (null when none) and its folder. */
interface Dragged {
  key: string
  groupId: string | null
  folder: string | null
}

/** Where a session card can be dropped: on a session card of its own, on a group card, or on a column's empty space. */
export type DropTarget = { kind: 'session'; row: OutsideRow } | { kind: 'group'; groupId: string } | { kind: 'column'; column: BoardColumn }

export interface CardDragActions {
  group(cardKeys: string[], label: string): Promise<BoardGroup | void>
  join(cardKey: string, groupId: string): Promise<unknown>
  leave(cardKey: string): Promise<unknown>
  /** Runs a drop's action, showing its error (useAction's run). */
  run(work: () => Promise<unknown>): Promise<unknown>
  /** A drop made this group: its label opens for editing. */
  onGrouped(group: BoardGroup): void
}

/** A new group's label: the folder both sessions share, else "New group". */
export const defaultGroupLabel = (a: string | null, b: string | null): string =>
  a !== null && a === b ? fitGroupLabel(folderName(a)) : 'New group'

/** The type a session card's drag carries; a drag without it (a tab, a file from Finder) is never a card's. */
export const CARD_DRAG_TYPE = 'application/x-orbit-card'

const targetId = (t: DropTarget): string => (t.kind === 'session' ? t.row.cardKey : t.kind === 'group' ? groupCardKey(t.groupId) : `column:${t.column}`)

// A column takes a drop only on its own space, never on a card in it (a card that refuses passes the event up).
const onCard = (e: DragEvent, t: DropTarget) => t.kind === 'column' && (e.target as Element).closest('li') !== null

/**
 * Dragging session cards to group them (useDragDrop): a session card or a group member is the source; a session card,
 * a group card or a column's empty space is the target. Dropping on a session card groups the two, on a group card
 * joins it, on empty space takes a member out of its group. A card dropped on itself or its own group does nothing, and
 * its target never lights up. The Tasks tab groups tasks the same way (useTaskDrag).
 */
export function useCardDrag({ group, join, leave, run, onGrouped }: CardDragActions) {
  const { source, target } = useDragDrop<Dragged, DropTarget>({
    type: CARD_DRAG_TYPE,
    targetId,
    refuses: onCard,
    run,
    actionFor: (item, t) => {
      if (t.kind === 'session') {
        if (item.key === t.row.cardKey) return null
        return async () => {
          const made = await group([item.key, t.row.cardKey], defaultGroupLabel(item.folder, t.row.folder))
          if (made) onGrouped(made)
        }
      }
      if (t.kind === 'group') return item.groupId === t.groupId ? null : () => join(item.key, t.groupId)
      return item.groupId ? () => leave(item.key) : null
    },
  })
  return {
    /** Makes a session card (or a group member) draggable. */
    source: (row: OutsideRow, groupId: string | null) => source({ key: row.cardKey, groupId, folder: row.folder }, row.cardKey),
    target,
  }
}
