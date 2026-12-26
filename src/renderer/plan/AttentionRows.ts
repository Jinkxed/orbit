import { groupCardKey, keepPlaces, sessionPinKey } from '../../shared/board'
import { familyMembers, rowTitle, type PlacedSession, type SessionFamily } from '../../shared/outside'
import type { BoardLayout } from '../../shared/types'

export type AttentionTab = 'needs_you' | 'working' | 'recent' | 'pinned'

export type AttentionItem = PlacedSession & { parentTitle?: string; pinned: boolean; pinKey: string; pinTitle?: string }

type AttentionFamily = Record<AttentionTab, AttentionItem[]>
export type SideCardOrder = Map<string, AttentionFamily>

/** The board replaces only changed families. Reuse the rest without walking their side sessions. */
export function attentionByFamily(layout: BoardLayout, previous: { current: SideCardOrder }): (family: SessionFamily) => AttentionFamily {
  const pins = new Set(layout.pinned)
  const groups = new Map(layout.groups.map(group => [groupCardKey(group.id), group.label]))
  const cache = new WeakMap<SessionFamily, AttentionFamily>()
  return (family) => {
    const stored = cache.get(family)
    if (stored) return stored

    const rows: AttentionFamily = { needs_you: [], working: [], recent: [], pinned: [] }
    const title = rowTitle(family.row)
    for (const member of familyMembers(family)) {
      const { row, placement } = member
      const pinKey = sessionPinKey(layout, row, pins)
      const pinned = pins.has(pinKey) || pins.has(row.cardKey)
      const item = { ...member, parentTitle: row === family.row ? undefined : title, pinned, pinKey, pinTitle: groups.get(pinKey) }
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
    // On Home, children are activity-sorted inside one card. When they are cards
    // themselves, hold their places with the same rule Home uses for group members.
    const before = previous.current.get(family.row.cardKey)
    if (before) {
      for (const tab of ['working', 'needs_you', 'pinned'] as const) {
        if (rows[tab].length > 1) rows[tab] = keepPlaces(before[tab], rows[tab], item => item.row.cardKey)
      }
    }
    cache.set(family, rows)
    return rows
  }
}
