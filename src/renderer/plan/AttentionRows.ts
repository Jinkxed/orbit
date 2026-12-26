import { pinnedOnBoard } from '../../shared/board'
import { familyMembers, rowTitle, type PlacedSession, type Placement, type SessionFamily } from '../../shared/outside'
import type { BoardLayout, OutsideRow, StatusKind } from '../../shared/types'

export type AttentionTab = 'needs_you' | 'working' | 'recent' | 'pinned'

export type AttentionItem = PlacedSession & { parentTitle: string | null; pinned: boolean }

type AttentionFamily = { key: string; at: number; rows: Record<AttentionTab, AttentionItem[]> }

/** The board replaces only changed families. Reuse the rest without walking their side sessions. */
export function attentionByFamily(layout: BoardLayout): (family: SessionFamily) => AttentionFamily {
  const isPinned = pinnedOnBoard(layout)
  const cache = new WeakMap<SessionFamily, AttentionFamily>()
  return (family) => {
    const stored = cache.get(family)
    if (stored) return stored

    const rows: AttentionFamily['rows'] = { needs_you: [], working: [], recent: [], pinned: [] }
    const title = rowTitle(family.row)
    for (const member of familyMembers(family)) {
      const { row, placement } = member
      const pinned = isPinned(row)
      const item = { ...member, parentTitle: row === family.row ? null : title, pinned }
      switch (placement.column) {
        case 'needs_you':
          if (row === family.waitingOn) rows.needs_you.unshift(item)
          else rows.needs_you.push(item)
          break
        case 'working':
          rows.working.push(item)
          break
        case 'recent':
          rows.recent.push(item)
          break
        case 'previous':
          if (placement.done) rows.recent.push(item)
          break
      }
      if (pinned) rows.pinned.push(item)
    }
    const section = { key: family.row.cardKey, at: family.at, rows }
    cache.set(family, section)
    return section
  }
}

export function attentionStatus(row: OutsideRow, placement: Placement): { status: StatusKind; label?: string } {
  if (placement.column === 'needs_you') return { status: 'needs_you' }
  if (placement.column === 'working') return { status: 'working', label: placement.background ? 'Working in background' : undefined }
  if (placement.done) return { status: 'done' }
  // The board exposes an unseen result and completion, while reading the actual reply belongs to the import action.
  if (placement.unseen && row.lastTurn === 'completed') return { status: 'ready_to_review', label: 'Final reply' }
  return { status: 'ready', label: 'Idle' }
}
