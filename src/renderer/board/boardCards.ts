import type { BoardCard } from '../../shared/board'
import type { BoardColumn } from '../../shared/outside'

export const sessionMenuId = (cardKey: string) => `session-actions-${cardKey}`
export const cardSelector = ({ cardKey }: { cardKey: string }) => `[data-card-key="${CSS.escape(cardKey)}"]`

export const recentSection = (card: BoardCard) =>
  card.column !== 'recent' || card.lead ? null : card.unseen ? 'Unread' : card.pinned ? 'Pinned' : 'Viewed'

/** Partition once for the four columns. Focus uses a card key, while a run can
 * pick up its native key mid-completion and still have the same row id. */
export function partitionCards(cards: BoardCard[]) {
  const columns: Record<BoardColumn, BoardCard[]> = { previous: [], recent: [], working: [], needs_you: [] }
  const recent: Record<'Unread' | 'Pinned' | 'Viewed', BoardCard[]> = { Unread: [], Pinned: [], Viewed: [] }
  const byKey = new Map<string, BoardCard>()
  const byId = new Map<string, BoardCard>()
  for (const card of cards) {
    const section = recentSection(card)
    if (section) recent[section].push(card)
    else columns[card.column].push(card)
    byKey.set(card.key, card)
    if (card.kind === 'session') byId.set(card.family.row.id, card)
    else for (const family of card.members) byId.set(family.row.id, card)
  }
  const recentCount = columns.recent.length + recent.Unread.length + recent.Pinned.length + recent.Viewed.length
  return { columns, recent, recentCount, byKey, byId }
}
