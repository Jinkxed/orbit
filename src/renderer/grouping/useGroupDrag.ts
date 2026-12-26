import { useCallback, type DragEvent } from 'react'
import { fitGroupLabel } from '../../shared/board'
import { folderName } from '../../shared/folders'
import { useDragDrop } from '../state/useDragDrop'

export const defaultGroupLabel = (a: string | null, b: string | null): string =>
  a !== null && a === b ? fitGroupLabel(folderName(a)) : 'New group'

/** A card that refuses a drop must not turn it into a drop on the surrounding section. */
export const onCard = (event: DragEvent) => (event.target as Element).closest('li') !== null

type Target<Item, Group> =
  | { kind: 'item'; item: Item; copy: boolean }
  | { kind: 'group'; group: Group }
  | { kind: 'section'; id: string }

interface Options<Item, Group> {
  type: string
  key(item: Item): string
  groupOf(item: Item): string | null
  pair(source: Item, target: Item): Promise<unknown>
  move(item: Item, groupId: string | null): Promise<unknown>
  run(work: () => Promise<unknown>): Promise<unknown>
  accepts?(item: Item, target: Target<Item, Group>): boolean
  refusesSection?(event: DragEvent): boolean
}

/** Only standalone items are targets. A member drags independently but passes drops to its group.
 * Pages supply their own persistence, naming and any restrictions on which items can mix. */
export function useGroupDrag<Item, Group extends { id: string } = { id: string }>({
  type, key, groupOf, pair, move, run, accepts, refusesSection,
}: Options<Item, Group>) {
  const { source, target, dragging } = useDragDrop<Item, Target<Item, Group>>({
    type, run,
    targetId: t => t.kind === 'item' ? (t.copy ? 'copy:' : 'item:') + key(t.item) : t.kind === 'group' ? 'group:' + t.group.id : 'section:' + t.id,
    refuses: (event, t) => t.kind === 'section' && !!refusesSection?.(event),
    actionFor: (item, t) => {
      if (accepts && !accepts(item, t)) return null
      if (t.kind === 'item') return key(item) === key(t.item) ? null : () => pair(item, t.item)
      const to = t.kind === 'group' ? t.group.id : null
      return groupOf(item) === to ? null : () => move(item, to)
    },
  })
  return {
    dragging,
    source: useCallback((item: Item) => source(item, key(item)), [source, key]),
    // A second visible copy shares the item identity, but only the hovered row lights up.
    item: (item: Item, copy = false) => target({ kind: 'item', item, copy }),
    group: (group: Group) => target({ kind: 'group', group }),
    section: (id: string) => target({ kind: 'section', id }),
  }
}
