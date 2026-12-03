import { useEffect, useState } from 'react'
import type { DragEvent, HTMLAttributes } from 'react'
import { GROUP_LABEL_MAX, groupCardKey } from '../../shared/board'
import type { BoardColumn } from '../../shared/outside'
import type { BoardGroup, OutsideRow } from '../../shared/types'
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
  a !== null && a === b ? folderName(a).slice(0, GROUP_LABEL_MAX) : 'New group'

/** The type a session card's drag carries; a drag without it (a tab, a file from Finder) is never a card's. */
export const CARD_DRAG_TYPE = 'application/x-orbit-card'
const carriesCard = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes(CARD_DRAG_TYPE)

const targetId = (t: DropTarget): string => (t.kind === 'session' ? t.row.cardKey : t.kind === 'group' ? groupCardKey(t.groupId) : `column:${t.column}`)

/**
 * Dragging session cards to group them (native HTML5 drag, like the goal tabs): a session card or a group member is
 * the source; a session card, a group card or a column's empty space is the target. Dropping on a session card groups
 * the two, on a group card joins it, on empty space takes a member out of its group. A card dropped on itself or its
 * own group does nothing, and its target never lights up. Only a drag carrying CARD_DRAG_TYPE is taken, and any drag's
 * end anywhere in the window lets go of the dragged card.
 */
export function useCardDrag({ group, join, leave, run, onGrouped }: CardDragActions) {
  const [dragged, setDragged] = useState<Dragged | null>(null)
  // The target the dragged card is over, lit while it would take the drop.
  const [over, setOver] = useState<string | null>(null)

  // What dropping `item` on `t` does; null when nothing.
  const actionFor = (item: Dragged, t: DropTarget): (() => Promise<unknown>) | null => {
    if (t.kind === 'session') {
      if (item.key === t.row.cardKey) return null
      return async () => {
        const made = await group([item.key, t.row.cardKey], defaultGroupLabel(item.folder, t.row.folder))
        if (made) onGrouped(made)
      }
    }
    if (t.kind === 'group') return item.groupId === t.groupId ? null : () => join(item.key, t.groupId)
    return item.groupId ? () => leave(item.key) : null
  }

  // A column takes a drop only on its own space, never on a card in it (a card that refuses passes the event up).
  const onCard = (e: DragEvent, t: DropTarget) => t.kind === 'column' && (e.target as Element).closest('li') !== null

  const end = () => {
    setDragged(null)
    setOver(null)
  }

  const live = dragged !== null
  useEffect(() => {
    if (!live) return
    window.addEventListener('dragend', end)
    return () => window.removeEventListener('dragend', end)
  }, [live]) // eslint-disable-line react-hooks/exhaustive-deps

  /** Makes a session card (or a group member) draggable. */
  const source = (row: OutsideRow, groupId: string | null): HTMLAttributes<HTMLElement> & { draggable: boolean } => ({
    draggable: true,
    onDragStart: (e) => {
      // A member row sits inside its group's card: the drag is the member's alone.
      e.stopPropagation()
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData(CARD_DRAG_TYPE, row.cardKey)
      }
      setDragged({ key: row.cardKey, groupId, folder: row.folder })
    },
    onDragEnd: end,
  })

  /** Makes a card or a column's space a drop target; `active` while a card held over it would be taken. */
  const target = (t: DropTarget): { active: boolean; props: HTMLAttributes<HTMLElement> } => {
    const id = targetId(t)
    return {
      active: over === id,
      props: {
        onDragOver: (e) => {
          if (!dragged || !carriesCard(e) || onCard(e, t) || !actionFor(dragged, t)) return
          e.preventDefault()
          e.stopPropagation()
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
          if (over !== id) setOver(id)
        },
        onDragLeave: (e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((o) => (o === id ? null : o))
        },
        onDrop: (e) => {
          if (onCard(e, t) || !carriesCard(e)) return
          e.preventDefault()
          e.stopPropagation()
          const action = dragged && actionFor(dragged, t)
          end()
          if (action) void run(action)
        },
      },
    }
  }

  return { source, target }
}
