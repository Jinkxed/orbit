import { useEffect, useRef } from 'react'
import { MenuList } from '../MenuList'
import type { MenuItem } from '../MenuList'
import styles from './GoalTabs.module.css'

export type TabMenuItem = MenuItem

/** A context menu at the pointer (or under the tab, from the keyboard). Escape or a click outside closes it. */
export function TabMenu({
  x,
  y,
  label,
  items,
  onClose,
}: {
  x: number
  y: number
  label: string
  items: TabMenuItem[]
  onClose(): void
}) {
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) onClose()
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [onClose])

  return (
    <div ref={rootRef} className={styles.menuAnchor} style={{ left: x, top: y }}>
      <MenuList label={label} items={items} onClose={onClose} className={styles.menu} disabledClassName={styles.menuDisabled} />
    </div>
  )
}
