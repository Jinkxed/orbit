import { TooltipButton, VisuallyHidden } from '@orbit/design-system'
import { useRef } from 'react'
import { familyMembers, rowTitle } from '../../shared/outside'
import type { Placement, SessionFamily } from '../../shared/outside'
import type { OutsideRow } from '../../shared/types'
import { CardIcon } from '../board/status'
import { TicketMark } from '../board/TicketChip'
import { placementLook } from '../board/look'
import { TabTitle } from '../tabs/TabTitle'
import { rovingFocus } from '../tabs/rovingFocus'
import styles from './FamilyTabs.module.css'

export interface FamilyTabsProps {
  family: SessionFamily
  /** The row whose thread is on screen. */
  activeId: string
  onSelect(row: OutsideRow): void
  /**
   * A session just started in this card that the board has not listed yet: a working tab at the end until it is a
   * member, when its own tab takes the same place.
   */
  pending?: { id: string; title: string } | null
  /** Only the tabs' icons show, as the top tabs' labels say; each title is still its tab's name and tooltip. */
  iconOnly?: boolean
}

/** A pending tab reads as working: the session has just started. */
const PENDING: Placement = { column: 'working', unseen: false, done: false, background: 0 }

/** The element id of the thread under the tabs: the panel they control. */
const PANEL_ID = 'session-thread'
const tabId = (rowId: string): string => `${PANEL_ID}-tab-${rowId}`

/** The attributes that make the thread under the tabs their panel, labelled by the open session's tab. */
export const familyPanelProps = (activeId: string) => ({ id: PANEL_ID, role: 'tabpanel', 'aria-labelledby': tabId(activeId) }) as const

/**
 * A board card's sessions as tabs, in the pinned row over its thread: the session that started them first, then its side sessions at any
 * depth, each with its board status icon (working, waiting on Chad, new output). A tab keeps its place once shown, so
 * the strip does not reorder as sessions work; a new side session joins at the end. Arrow keys, Home and End move
 * focus between tabs; Enter or a click opens one.
 */
export function FamilyTabs({ family, activeId, onSelect, pending = null, iconOnly = false }: FamilyTabsProps) {
  // The top session's tab shows its own status, not the one a side session lifts the card to.
  const members: { row: Pick<OutsideRow, 'id' | 'title' | 'firstMessage'> & Partial<OutsideRow>; placement: Placement }[] = familyMembers(family)
  if (pending && !members.some((m) => m.row.id === pending.id)) {
    members.push({ row: { id: pending.id, title: pending.title, firstMessage: pending.title }, placement: PENDING })
  }
  // First-seen order: the top session, then side sessions in the order they first appeared here.
  const order = useRef<string[]>([])
  for (const m of members) if (!order.current.includes(m.row.id)) order.current.push(m.row.id)
  const byId = new Map(members.map((m) => [m.row.id, m]))
  const tabs = order.current.flatMap((id) => byId.get(id) ?? [])
  // With no tab for the open session, the first tab still takes focus from the keyboard.
  const focusId = tabs.some((t) => t.row.id === activeId) ? activeId : tabs[0]?.row.id

  return (
    <div role="tablist" aria-label="Sessions on this card" aria-orientation="horizontal" className={styles.list} onKeyDown={rovingFocus}>
      {tabs.map(({ row, placement }) => {
        const title = rowTitle(row)
        const active = row.id === activeId
        // A pending tab has no row yet: there is nothing to open but the session already on screen.
        const member = byId.get(row.id)!.placement !== PENDING
        // Its status read out after its title (CardIcon reads out new output itself).
        const { spoken } = placementLook(placement)
        return (
          <TooltipButton
            key={row.id}
            id={tabId(row.id)}
            role="tab"
            aria-controls={PANEL_ID}
            aria-selected={active}
            tabIndex={row.id === focusId ? 0 : -1}
            className={styles.tab}
            tooltip={title}
            onClick={() => !active && member && onSelect(row as OutsideRow)}
          >
            <CardIcon column={placement.column} unseen={placement.unseen} background={placement.background} jobs={placement.jobs} />
            {/* The tab is a button already: its tickets show read only, as on a pinned tab. A pending tab has none. */}
            <TicketMark tickets={(row as Partial<OutsideRow>).tickets} iconOnly={iconOnly} />
            <TabTitle title={title} emphasis={active} iconOnly={iconOnly} />
            {spoken && <VisuallyHidden>{`, ${spoken}`}</VisuallyHidden>}
          </TooltipButton>
        )
      })}
    </div>
  )
}
