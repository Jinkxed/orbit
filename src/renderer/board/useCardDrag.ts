import { groupIdOf } from '../../shared/board'
import type { BoardGroup, BoardLayout, OutsideRow } from '../../shared/types'
import { defaultGroupLabel, useGroupDrag } from '../grouping/useGroupDrag'

export interface CardDragActions {
  layout: BoardLayout
  group(cardKeys: string[], label: string): Promise<BoardGroup | void>
  join(cardKey: string, groupId: string): Promise<unknown>
  leave(cardKey: string): Promise<unknown>
  /** Runs a drop's action, showing its error (useAction's run). */
  run(work: () => Promise<unknown>): Promise<unknown>
  /** A drop made this group: its label opens for editing. */
  onGrouped(group: BoardGroup): void
}

/** The type a session card's drag carries; a drag without it (a tab, a file from Finder) is never a card's. */
export const CARD_DRAG_TYPE = 'application/x-orbit-card'

export function useCardDrag({ layout, group, join, leave, run, onGrouped }: CardDragActions) {
  return useGroupDrag<Pick<OutsideRow, 'cardKey' | 'folder'>>({
    type: CARD_DRAG_TYPE, run, key: row => row.cardKey,
    groupOf: row => groupIdOf(layout, row.cardKey),
    // Section headings are list items too, but only cards own their drops.
    refusesSection: event => !!(event.target as Element).closest('[data-card-key]'),
    pair: async (a, b) => {
      const made = await group([a.cardKey, b.cardKey], defaultGroupLabel(a.folder, b.folder))
      if (made) onGrouped(made)
    },
    move: (row, id) => id === null ? leave(row.cardKey) : join(row.cardKey, id),
  })
}
