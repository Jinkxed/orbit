import { Button, DropdownMenu, Text, VisuallyHidden, useDropdown } from '@orbit/design-system'
import { ArrowUpRight, Globe, Layers, Pin } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { DragEvent, MouseEvent, ReactNode } from 'react'
import type { SitePin } from '../../shared/siteGroups'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'
import { useAction } from '../state/useAction'
import { useBridgeRead } from '../state/useBridgeRead'
import { CardIcon } from '../board/status'
import { TicketMark } from '../board/TicketChip'
import { placementLook } from '../board/look'
import { moveTo } from './moveTo'
import type { PinnedTab } from './pinnedTabs'
import { TabTitle } from './TabTitle'
import styles from './PinnedRow.module.css'
import { rovingFocus } from './rovingFocus'
import { TabMenu } from './TabMenu'

export interface PinnedRowProps {
  bridge: Pick<OrbitBridge, 'sites' | 'onChange'>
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
  start?: ReactNode
  trail?: ReactNode
  end?: ReactNode
  blocked?: boolean
}

const keyAt = (target: EventTarget): string | null =>
  (target as Element).closest?.('[role="tab"][data-pin]')?.getAttribute('data-pin') ?? null

/** Pins stay in their own dropdown so the path can use the whole row. */
export function PinnedRow({ start, trail, end, blocked, ...props }: PinnedRowProps) {
  const { open, setOpen, close, rootRef, triggerRef, onMenuKeyDown } = useDropdown()
  const waiting = props.pins.filter(({ card }) => card.column === 'needs_you').length
  useEffect(() => {
    if (blocked) return setOpen(false)
    const key = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'p' ||
          e.defaultPrevented || e.isComposing || document.querySelector('[role="dialog"]')) return
      e.preventDefault()
      if (open) close()
      else setOpen(true)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [blocked, open, close, setOpen])
  return (
    <div className={styles.bar}>
      <div ref={rootRef} className={styles.anchor} onKeyDown={onMenuKeyDown}>
        <Button
          ref={triggerRef}
          hierarchy="ghost"
          size="sm"
          iconOnly
          startIcon={<Pin />}
          aria-label="Pins"
          aria-description={waiting ? `${waiting} ${waiting === 1 ? 'pin needs' : 'pins need'} attention` : undefined}
          aria-expanded={open}
          title="Pins (⌘P)"
          onClick={() => setOpen(!open)}
        />
        {waiting > 0 && <span className={styles.badge} aria-hidden>{waiting}</span>}
        {open && <PinList {...props} close={close} />}
      </div>
      {start}
      {trail}
      {end && <div className={styles.end}>{end}</div>}
    </div>
  )
}

const sitesChanged = (e: ChangeEvent) => e.kind === 'sites' || (e.kind === 'siteGroups' && e.pinKey !== undefined)
const failedRead: SitePin[] = []

function PinList({ bridge, pins, selected, onOpen, onMove, onUnpin, close }: PinnedRowProps & { close(): void }) {
  // Only the open menu needs site shortcuts. The hub resolves current links without refreshing providers.
  const sites = useBridgeRead(bridge.onChange, bridge.sites.pins, sitesChanged, { retryFallback: failedRead })
  const action = useAction()
  const [menu, setMenu] = useState<{ site: boolean; key: string; x: number; y: number } | null>(null)
  const closeMenu = useCallback(() => {
    setMenu(null)
    rowRef.current?.querySelector<HTMLElement>('[role="tab"][tabindex="0"]')?.focus()
  }, [])
  // The pinned tab being dragged; while there is one, the row holds still (its data-dragging, PinnedRow.module.css).
  const dragging = useRef<string | null>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  const drag = (key: string | null) => {
    dragging.current = key
    rowRef.current?.toggleAttribute('data-dragging', key !== null)
  }
  const keys = pins.map((p) => p.card.key)
  // The leading tabs (the dot's) never move, and nothing moves before them.
  const leads = pins.filter((p) => p.card.lead).length
  const leading = (key: string) => keys.indexOf(key) < leads
  /** Moves the pin within the displayed stops and saves it before the stop that follows it, or last. */
  const move = (key: string, to: number) => {
    if (leading(key)) return
    const moved = moveTo(keys, key, Math.max(to, leads))
    onMove(key, moved[moved.indexOf(key) + 1] ?? null)
  }

  const order = [...keys, ...(sites ?? []).map(s => s.pinKey)].join('\n')
  useEffect(() => {
    const row = rowRef.current
    if (!row) return
    const active = row.querySelector<HTMLElement>('[role="tab"][tabindex="0"]')
    if (row === document.activeElement || !row.contains(document.activeElement)) (active ?? row).focus({ preventScroll: true })
    if (selected) active?.scrollIntoView?.({ block: 'nearest', container: 'nearest' } as ScrollIntoViewOptions)
  }, [selected, order])

  // A pin that leaves the row while dragged takes its dragend with it (a detached tab's events never reach the row).
  useEffect(() => {
    if (dragging.current !== null && !keys.includes(dragging.current)) drag(null)
  }, [order]) // eslint-disable-line react-hooks/exhaustive-deps

  const handlers = {
    onContextMenu: (e: MouseEvent) => {
      const target = (e.target as Element).closest<HTMLElement>('[role="tab"]')
      const key = target?.dataset.pin ?? target?.dataset.sitePin
      if (!target || !key) return
      e.preventDefault()
      const tab = target.getBoundingClientRect()
      // A keyboard-opened menu has no pointer position; it opens under the tab.
      const fromKeyboard = e.clientX === 0 && e.clientY === 0
      setMenu({ key, site: !!target.dataset.sitePin, x: Math.min(fromKeyboard ? tab.left : e.clientX, window.innerWidth - 220), y: Math.min(fromKeyboard ? tab.bottom : e.clientY, window.innerHeight - 160) })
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
      move(from, keys.indexOf(target))
    },
    // A drag let go anywhere else ends here too, so a later drag from outside the row moves no pin.
    onDragEnd: () => drag(null),
  }

  // A menu whose pin has left the row closes, so it never reopens on its own.
  const menuSite = menu?.site && sites?.find(s => s.pinKey === menu.key)
  const menuPin = menu && !menu.site ? pins.find(p => p.card.key === menu.key) : undefined
  const menuShown = Boolean(menuSite || menuPin)
  useEffect(() => {
    if (menu && !menuShown) setMenu(null)
  }, [menu, menuShown])

  const menuIndex = menuPin ? keys.indexOf(menuPin.card.key) : -1

  // One keyboard stop: the selected tab, or the first.
  const stop = pins.find((p) => p.card.key === selected)?.card.key ?? pins[0]?.card.key

  return (
    <>
      <DropdownMenu className={styles.dropdown} onKeyDown={(e) => {
        if (e.key === 'Tab') close()
      }}>
        <div className={styles.heading}>
          <Text as="span" variant="body-emphasis-sm">Pinned</Text>
          <Text as="span" variant="body-xs" tone="tertiary">⌘P</Text>
        </div>
        <div ref={rowRef} className={styles.row} tabIndex={-1}>
          {sites === failedRead && <Text as="p" variant="body-sm" role="alert">Couldn’t load pinned sites.</Text>}
          {action.error && <Text as="p" variant="body-sm" tone="system-destructive" role="alert">{action.error}</Text>}
          {!pins.length && sites !== failedRead && !sites?.length && (
            <Text as="p" variant="body-sm" tone="tertiary" className={styles.empty}>{sites ? 'No pins yet' : 'Loading pins…'}</Text>
          )}
          {(pins.length > 0 || !!sites?.length) && (
            <div role="tablist" aria-label="Pinned" aria-orientation="vertical" className={styles.list} onKeyDown={rovingFocus} {...handlers}>
              {pins.map((p) => {
                const key = p.card.key
                const active = key === selected
                return (
                  <button
                    key={key}
                    role="tab"
                    data-pin={key}
                    aria-selected={active}
                    tabIndex={key === stop ? 0 : -1}
                    draggable={!p.card.lead}
                    className={styles.tab}
                    title={p.title}
                    onClick={() => { close(); onOpen(key) }}
                  >
                    <PinnedFace tab={p} active={active} />
                  </button>
                )
              })}
              {sites?.map((site, index) => (
                <button
                  key={`site:${site.pinKey}`}
                  role="tab"
                  data-site-pin={site.pinKey}
                  aria-selected={false}
                  aria-description={site.url}
                  tabIndex={!stop && index === 0 ? 0 : -1}
                  className={styles.tab}
                  title={site.url}
                  onClick={async () => {
                    if (await action.run(() => bridge.sites.open(site.key)) && rowRef.current) close()
                  }}
                >
                  <Globe size={14} aria-hidden />
                  <TabTitle title={site.title} emphasis={false} iconOnly={false} />
                  <ArrowUpRight size={14} aria-hidden className={styles.external} />
                </button>
              ))}
            </div>
          )}
        </div>
      </DropdownMenu>
      {menu && menuSite && (
        <TabMenu
          x={menu.x}
          y={menu.y}
          label={`${menuSite.title} site`}
          onClose={closeMenu}
          items={[{ label: 'Unpin', onSelect: () => void action.run(() => bridge.sites.pin(menuSite.pinKey, false)) }]}
        />
      )}
      {menu && menuPin && (
        <TabMenu
          x={menu.x}
          y={menu.y}
          label={`${menuPin.title} tab`}
          onClose={closeMenu}
          items={[
            { label: 'Move up', disabled: menuIndex <= leads, onSelect: () => move(menuPin.card.key, menuIndex - 1) },
            { label: 'Move down', disabled: menuIndex < leads || menuIndex === keys.length - 1, onSelect: () => move(menuPin.card.key, menuIndex + 1) },
            { label: 'Unpin', onSelect: () => onUnpin(menuPin.card.key) },
          ]}
        />
      )}
    </>
  )
}

/**
 * A pinned tab's face: a session its status icon and title; a group its status icon, the group mark and its label. Its
 * status is read out after its title.
 */
function PinnedFace({ tab, active }: { tab: PinnedTab; active: boolean }) {
  const { card } = tab
  const row = card.kind === 'group' ? null : card.kind === 'child' ? card.row : card.family.row
  // CardIcon reads out new output itself.
  const { spoken } = placementLook(card)
  return (
    <>
      <CardIcon column={card.column} unseen={card.unseen} background={card.background} jobs={card.jobs} />
      {card.kind === 'group' && <Layers size={14} aria-hidden className={styles.groupMark} />}
      {/* Read only: the tab is the button. */}
      {row && <TicketMark tickets={row.tickets} />}
      <TabTitle title={tab.title} emphasis={active} iconOnly={false} />
      {spoken && <VisuallyHidden>{`, ${spoken}`}</VisuallyHidden>}
    </>
  )
}
