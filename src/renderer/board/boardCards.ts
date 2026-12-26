import type { BoardCard } from '../../shared/board'
import type { BoardColumn } from '../../shared/outside'

export const sessionMenuId = (cardKey: string) => `session-actions-${cardKey}`
export const cardSelector = ({ cardKey }: { cardKey: string }) => `[data-card-key="${CSS.escape(cardKey)}"]`

/** Partition once for the four columns. Focus uses a card key, while a run can
 * pick up its native key mid-completion and still have the same row id. */
export function partitionCards(cards: BoardCard[]) {
  const columns: Record<BoardColumn, BoardCard[]> = { previous: [], recent: [], working: [], needs_you: [] }
  const byKey = new Map<string, BoardCard>()
  const byId = new Map<string, BoardCard>()
  for (const card of cards) {
    columns[card.column].push(card)
    byKey.set(card.key, card)
    if (card.kind === 'session') byId.set(card.family.row.id, card)
    else for (const family of card.members) byId.set(family.row.id, card)
  }
  return { columns, byKey, byId }
}
