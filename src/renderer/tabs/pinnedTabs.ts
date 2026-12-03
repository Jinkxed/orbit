import { arrangeBoard, sessionToOpen } from '../../shared/board'
import type { BoardCard } from '../../shared/board'
import { rowTitle } from '../../shared/outside'
import type { SessionFamily } from '../../shared/outside'
import type { BoardLayout, Goal, OutsideRow } from '../../shared/types'
import { goalView, sessionView, viewKey } from '../views'
import type { View } from '../views'

/**
 * A pinned card as a tab: the card it stands for, what it shows, what a click opens and which views it stands for. A
 * goal shows as its goal tab; a session or a group shows its title (a group's label) with the status icon of its card.
 */
export interface PinnedTab {
  /** The card as the board arranges it; its key is the one BoardLayout.pinned holds. */
  card: BoardCard
  /** The goal's title, the session's title, or the group's label. */
  title: string
  /** The view a click opens; null for a group with no member waiting: the board, scrolled to the group's card. */
  opens: View | null
  /** The view keys that select this tab: the goal's, or the threads of the card's sessions and their side sessions. */
  selects: string[]
}

const rowView = (row: OutsideRow): View => sessionView({ type: row.kind, id: row.id })

function tabOf(card: BoardCard): PinnedTab {
  if (card.kind === 'goal') return { card, title: card.goal.title, opens: goalView(card.goal.id), selects: [card.goal.id] }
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
 * The pinned cards as tabs, in pin order. The cards come from arrangeBoard over the families the board shows (before
 * its host filter), so a card's status and waiting member match the board. A pinned key with no card (a session filed
 * under a goal, gone or now in a group; a group with no member on the board; a deleted goal) has no tab.
 */
export function pinnedTabs(goals: Goal[], families: SessionFamily[], layout: BoardLayout, now: number): PinnedTab[] {
  if (layout.pinned.length === 0) return []
  const cards = new Map(arrangeBoard(goals, families, layout, now).map((c) => [c.key, c]))
  return layout.pinned.flatMap((key) => {
    const card = cards.get(key)
    return card ? [tabOf(card)] : []
  })
}
