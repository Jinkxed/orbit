import { TooltipButton, VisuallyHidden } from '@orbit/design-system'
import { Layers } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { DragEvent, KeyboardEvent, MouseEvent, ReactNode } from 'react'
import { CardIcon } from '../board/status'
import { TicketMark } from '../board/TicketChip'
import { placementLook } from '../board/look'
import { FamilyTabs } from '../thread/FamilyTabs'
import type { FamilyTabsProps } from '../thread/FamilyTabs'
import { moveTo } from './moveTo'
import type { PinnedTab } from './pinnedTabs'
import type { NavLabels } from '../views'
import { TabTitle } from './TabTitle'
import styles from './PinnedRow.module.css'
import { rovingFocus } from './rovingFocus'
import { TabMenu } from './TabMenu'

export interface PinnedRowProps {
  /** Pinned cards as tabs, in pin order. */
  pins: PinnedTab[]
  /** The card key of the pinned tab standing for what is on screen; null when none does. */
  selected: string | null
  /** A pinned tab was picked, by its card key. */
  onOpen(key: string): void
  /** Moves a pinned tab to just before another pinned tab (by card key), or to the end (null). */
  onMove(key: string, beforeKey: string | null): void
  /** Unpins a pinned tab's card, which removes the tab. */
  onUnpin(key: string): void
  /** In a thread of a card with sessions to tab between: that card, whose sessions show where it (or its group) is pinned. */
  card?: FamilyTabsProps
  /** At the row's far right, outside the tabs' scroller: what sits beside search, then search last. */
  end?: ReactNode
  /** The top tabs' labels: names, or only icons (each tab's name still its accessible name and tooltip). */
  labels?: NavLabels
}

const keyAt = (target: EventTarget): string | null =>
  (target as Element).closest?.('[role="tab"][data-pin]')?.getAttribute('data-pin') ?? null

/**
 * The second row of navigation, under the top strip in every view: Chad's pinned cards as tabs, in the order he pinned
 * them, with (in a thread) the sessions of the card on screen set off by dividers, and `end` (search and what sits
 * beside it) at the far right. A pinned card's sessions take its own tab's place, so it keeps where he pinned it and is
 * not shown twice; a pinned group stays, standing for the group around it, with its member's sessions right after it;
 * a card not pinned has its sessions after every pin. The pins before the sessions and those after are a tablist each.
 * The row is always drawn, for its end; the tabs scroll sideways in their own area when they do not fit. A tab opens
 * what its card would; dragging a tab or its menu's Move left and Move right reorders the pins, and Unpin removes one.
 * The leading tab (the dot's, first in pinnedTabs) stays first: it does not move, and no other tab moves before it.
 * Arrow keys, Home and End move focus between the pinned tabs.
 */
export function PinnedRow({ pins: allPins, selected, onOpen, onMove, onUnpin, card, end, labels = 'text' }: PinnedRowProps) {
  const iconOnly = labels === 'icons'
  const [menu, setMenu] = useState<{ key: string; x: number; y: number } | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  // The pinned tab being dragged; while there is one, the row holds still (its data-dragging, PinnedRow.module.css).
  const dragging = useRef<string | null>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  const drag = (key: string | null) => {
    dragging.current = key
    rowRef.current?.toggleAttribute('data-dragging', key !== null)
  }
  const cardId = card?.family.row.id
  const cardAt = allPins.findIndex((p) => p.card.kind === 'session' && p.card.family.row.id === cardId)
  const pins = cardAt === -1 ? allPins : allPins.toSpliced(cardAt, 1)
  const groupAt = pins.findIndex((p) => p.card.kind === 'group' && p.card.members.some((f) => f.row.id === cardId))
  const split = cardAt !== -1 ? cardAt : groupAt !== -1 ? groupAt + 1 : pins.length
  const before = pins.slice(0, split)
  const after = pins.slice(split)
  const keys = pins.map((p) => p.card.key)
  // Moves count the card on screen's own pin, so its sessions are one place to step over, as on the board.
  const allKeys = allPins.map((p) => p.card.key)
  // The leading tabs (the dot's), first in allPins: they never move, and nothing moves before them.
  const leads = allPins.filter((p) => p.card.lead).length
  const leading = (key: string) => allKeys.indexOf(key) < leads
  /** Puts the pinned tab `key` at index `to` of every pin, never before a leading tab: before the pin that then follows it, or last. */
  const move = (key: string, to: number) => {
    if (leading(key)) return
    const moved = moveTo(allKeys, key, Math.max(to, leads))
    onMove(key, moved[moved.indexOf(key) + 1] ?? null)
  }

  // The row scrolls when its tabs do not fit: the open tab is always brought into view, when it opens, when the pins
  // reorder around it and when the labels change width. With a pinned group selected too, the card's open session is
  // the one: it comes after the group's tab, so last. `container`: only the row scrolls (Chromium 140+).
  const order = keys.join('\n')
  useEffect(() => {
    const open = rowRef.current?.querySelectorAll('[role="tab"][aria-selected="true"]')
    open?.[open.length - 1]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest', container: 'nearest' } as ScrollIntoViewOptions)
  }, [selected, card?.activeId, order, labels])

  // A pin that leaves the row while dragged takes its dragend with it (a detached tab's events never reach the row).
  useEffect(() => {
    if (dragging.current !== null && !keys.includes(dragging.current)) drag(null)
  }, [order]) // eslint-disable-line react-hooks/exhaustive-deps

  const handlers = {
    onContextMenu: (e: MouseEvent) => {
      const key = keyAt(e.target)
      if (!key) return
      e.preventDefault()
      const tab = (e.target as Element).closest('[role="tab"]')!.getBoundingClientRect()
      // A keyboard-opened menu has no pointer position; it opens under the tab.
      const fromKeyboard = e.clientX === 0 && e.clientY === 0
      setMenu({ key, x: fromKeyboard ? tab.left : e.clientX, y: fromKeyboard ? tab.bottom : e.clientY })
    },
    onDragStart: (e: DragEvent) => {
      drag(keyAt(e.target))
      if (dragging.current) e.dataTransfer.effectAllowed = 'move'
    },
    onDragOver: (e: DragEvent) => {
      if (dragging.current && keyAt(e.target)) e.preventDefault()
    },
    onDrop: (e: DragEvent) => {
      const target = keyAt(e.target)
      const from = dragging.current
      drag(null)
      if (!from || !target || from === target) return
      e.preventDefault()
      move(from, allKeys.indexOf(target))
    },
    // A drag let go anywhere else ends here too, so a later drag from outside the row moves no pin.
    onDragEnd: () => drag(null),
  }

  // A menu whose pin has left the row (unpinned, or its card is on screen) closes, so it never reopens on its own.
  const menuShown = menu !== null && keys.includes(menu.key)
  useEffect(() => {
    if (menu && !menuShown) setMenu(null)
  }, [menu, menuShown])

  const menuPin = menu ? pins.find((p) => p.card.key === menu.key) : undefined
  const menuIndex = menuPin ? allKeys.indexOf(menuPin.card.key) : -1

  // Arrow keys, Home and End move among every pinned tab, across the card's sessions between the two lists.
  const pinFocus = (e: KeyboardEvent<HTMLElement>) =>
    rovingFocus(e, () => Array.from(rowRef.current?.querySelectorAll<HTMLElement>('[role="tab"][data-pin]') ?? []))

  /** A run of pinned tabs as a tablist (none when empty), one keyboard stop: its selected tab, or its first. */
  const pinList = (list: PinnedTab[], label: string) => {
    if (list.length === 0) return null
    const stop = list.find((p) => p.card.key === selected)?.card.key ?? list[0].card.key
    return (
      <div role="tablist" aria-label={label} aria-orientation="horizontal" className={styles.list} onKeyDown={pinFocus} {...handlers}>
        {list.map((p) => {
          const key = p.card.key
          const active = key === selected
          return (
            <TooltipButton
              key={key}
              role="tab"
              data-pin={key}
              aria-selected={active}
              tabIndex={key === stop ? 0 : -1}
              draggable={!p.card.lead}
              className={styles.tab}
              tooltip={p.title}
              onClick={() => onOpen(key)}
            >
              <PinnedFace tab={p} active={active} iconOnly={iconOnly} />
            </TooltipButton>
          )
        })}
      </div>
    )
  }

  return (
    <div className={styles.bar} data-labels={labels}>
      <div ref={rowRef} className={styles.row}>
        {pinList(before, 'Pinned')}
        {card && (
          <>
            {before.length > 0 && <span aria-hidden className={styles.divider} />}
            {/* A tab keeps its place while Chad moves within one card's sessions; another card starts afresh. */}
            <FamilyTabs key={card.family.row.id} {...card} iconOnly={iconOnly} />
            {after.length > 0 && <span aria-hidden className={styles.divider} />}
          </>
        )}
        {pinList(after, before.length > 0 ? 'More pinned' : 'Pinned')}
      </div>
      {end}
      {menu && menuPin && (
        <TabMenu
          x={menu.x}
          y={menu.y}
          label={`${menuPin.title} tab`}
          onClose={closeMenu}
          items={[
            { label: 'Move left', disabled: menuIndex <= leads, onSelect: () => move(menuPin.card.key, menuIndex - 1) },
            { label: 'Move right', disabled: menuIndex < leads || menuIndex === allKeys.length - 1, onSelect: () => move(menuPin.card.key, menuIndex + 1) },
            { label: 'Unpin', onSelect: () => onUnpin(menuPin.card.key) },
          ]}
        />
      )}
    </div>
  )
}

/**
 * A pinned tab's face: a session its status icon and title; a group its status icon, the group mark and its label. Its
 * status is read out after its title. Icon only, the title is kept for the tab's accessible name but not shown.
 */
function PinnedFace({ tab, active, iconOnly }: { tab: PinnedTab; active: boolean; iconOnly: boolean }) {
  const { card } = tab
  // CardIcon reads out new output itself.
  const { spoken } = placementLook(card)
  return (
    <>
      <CardIcon column={card.column} unseen={card.unseen} background={card.background} jobs={card.jobs} />
      {card.kind === 'group' && <Layers size={14} aria-hidden className={styles.groupMark} />}
      {/* Read only: the tab is the button. */}
      {card.kind === 'session' && <TicketMark tickets={card.family.row.tickets} iconOnly={iconOnly} />}
      <TabTitle title={tab.title} emphasis={active} iconOnly={iconOnly} />
      {spoken && <VisuallyHidden>{`, ${spoken}`}</VisuallyHidden>}
    </>
  )
}
