import { DropdownMenu, Text, useDropdown } from '@orbit/design-system'
import { useEffect, useRef } from 'react'
import { familyMembers } from '../../shared/outside'
import type { SessionFamily } from '../../shared/outside'
import type { OutsideRow } from '../../shared/types'
import { SideRows, sideCount } from '../board/SessionCard'
import { useAction } from '../state/useAction'
import sideStyles from '../board/sideSessions.module.css'
import dialogStyles from '../dialog.module.css'
import styles from './SideSessionsLink.module.css'

/** How long the pointer rests on the link before its list opens, and how long it may be off it before the list closes. */
const OPEN_MS = 250
const CLOSE_MS = 200

export interface SideSessionsLinkProps {
  family: SessionFamily
  /** The session on screen: left out of the list. */
  activeId: string
  now: number
  /** Opens a session's thread in Orbit. */
  onView(row: OutsideRow): void
  /** Opens a session in its app (the row's out-arrow). */
  onOpen(id: string): void
  /** Marks one listed session done, or not: only that session, as its check on the card does. */
  onSetDone(row: OutsideRow, done: boolean): Promise<unknown>
}

/**
 * "+N side sessions" beside the open session's title in the top strip, for a card with side sessions (nothing for one
 * without). Resting the pointer on it opens a list of the card's other sessions, as the board card lists them (status,
 * title, age, the out-arrow to its app, and its own done check, lit green once done); leaving closes it. A click keeps
 * it open until a press outside or Escape. On a side session the list starts with the top session, so the card's whole
 * family is one hop away. Picking a title opens that thread.
 */
export function SideSessionsLink({ family, activeId, now, onView, onOpen, onSetDone }: SideSessionsLinkProps) {
  const menu = useDropdown()
  const { run, busy, error } = useAction()
  // Opened by a click: it stays when the pointer leaves. Every opening sets it, so a stale value never matters.
  const kept = useRef(false)
  const timer = useRef<number | undefined>(undefined)
  const clear = () => window.clearTimeout(timer.current)
  useEffect(() => clear, [])

  if (family.children.length === 0) return null
  const others = familyMembers(family).filter((m) => m.row.id !== activeId)
  const name = sideCount(family.children.length)

  return (
    <div
      ref={menu.rootRef}
      className={`${dialogStyles.menuRoot} ${styles.root}`}
      onPointerEnter={() => {
        clear()
        if (menu.open) return
        timer.current = window.setTimeout(() => {
          kept.current = false
          menu.setOpen(true)
        }, OPEN_MS)
      }}
      onPointerLeave={() => {
        clear()
        if (!kept.current) timer.current = window.setTimeout(() => menu.setOpen(false), CLOSE_MS)
      }}
      onKeyDown={menu.onMenuKeyDown}
    >
      <button
        ref={menu.triggerRef}
        type="button"
        className={styles.link}
        aria-expanded={menu.open}
        aria-label={`${name}: show them`}
        onClick={() => {
          clear()
          if (menu.open && kept.current) menu.setOpen(false)
          else {
            kept.current = true
            menu.setOpen(true)
          }
        }}
      >
        <Text variant="body-sm" tone="inherit" as="span">
          +{name}
        </Text>
      </button>
      {menu.open && (
        <DropdownMenu className={styles.panel}>
          <ul aria-label="Sessions on this card" className={sideStyles.list}>
            <SideRows
              rows={others}
              now={now}
              busy={busy}
              onView={(row) => {
                menu.setOpen(false)
                onView(row)
              }}
              onOpen={onOpen}
              onSetDone={(row, done) => {
                // Marking keeps the list open as a click on the link does, so a failure stays in view to read.
                kept.current = true
                void run(() => onSetDone(row, done))
              }}
            />
          </ul>
          {error && (
            <Text variant="body-sm" tone="system-destructive" role="alert">
              {error}
            </Text>
          )}
        </DropdownMenu>
      )}
    </div>
  )
}
