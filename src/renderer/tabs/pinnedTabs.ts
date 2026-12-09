import { arrangeBoard, sessionToOpen } from '../../shared/board'
import type { BoardCard } from '../../shared/board'
import { rowTitle } from '../../shared/outside'
import type { SessionFamily } from '../../shared/outside'
import type { BoardLayout, OutsideRow } from '../../shared/types'
import { sessionView, viewKey } from '../views'
import type { View } from '../views'

/**
 * A pinned card as a tab: the card it stands for, what it shows, what a click opens and which views it stands for. A
 * session or a group shows its title (a group's label) with the status icon of its card.
 */
export interface PinnedTab {
  /** The card as the board arranges it; its key is the one BoardLayout.pinned holds. */
  card: BoardCard
  /** The session's title, or the group's label. */
  title: string
  /** The view a click opens; null for a group with no member waiting: the board, scrolled to the group's card. */
  opens: View | null
  /** The view keys that select this tab: the threads of the card's sessions and their side sessions. */
  selects: string[]
}

const rowView = (row: OutsideRow): View => sessionView({ type: row.kind, id: row.id })

function tabOf(card: BoardCard): PinnedTab {
  const opens = sessionToOpen(card)
  const families = card.kind === 'session' ? [card.family] : card.members
  return {
    card,
    title: card.kind === 'session' ? rowTitle(card.family.row) : card.group.label,
    opens: opens && rowView(opens),
    selects: families.flatMap((f) => [f.row, ...f.children.map((c) => c.row)]).map((row) => viewKey(rowView(row))),
  }
}

/**
 * The pinned cards as tabs: the leading card's (the dot's) first, as its card leads its column, then the rest in pin
 * order. The cards come from arrangeBoard over the families the board shows (before its host filter), so a card's
 * status and waiting member match the board. A pinned key with no card (a session gone or now in a group; a group with
 * no member on the board) has no tab.
 */
export function pinnedTabs(families: SessionFamily[], layout: BoardLayout): PinnedTab[] {
  if (layout.pinned.length === 0) return []
  const cards = new Map(arrangeBoard(families, layout).map((c) => [c.key, c]))
  const tabs = layout.pinned.flatMap((key) => {
    const card = cards.get(key)
    return card ? [tabOf(card)] : []
  })
  return [...tabs.filter((t) => t.card.lead), ...tabs.filter((t) => !t.card.lead)]
}
