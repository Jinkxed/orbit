import { Button, HoverTooltip, useDropdown } from '@orbit/design-system'
import { Plus } from 'lucide-react'
import dialogStyles from '../dialog.module.css'
import { MenuList } from '../MenuList'
import type { MenuItem } from '../MenuList'
import styles from './GoalTabs.module.css'

/** One plus beside search: "New Todo" and "New Goal". Where each lands is the caller's. */
export function NewMenu({
  onNewGoal,
  onNewTodo,
  align,
}: {
  onNewGoal(): void
  onNewTodo(): void
  /** Which edge of the plus the popup lines up with: the rail's plus is at the window's left edge, the strip's at the right. */
  align: 'left' | 'right'
}) {
  const { open, setOpen, close, rootRef, triggerRef } = useDropdown()
  const items: MenuItem[] = [
    { label: 'New Todo', tooltip: 'A follow-up to come back to, added to your For You list', onSelect: onNewTodo },
    { label: 'New Goal', tooltip: 'A tab for one outcome, with its own folder and the sessions working toward it', onSelect: onNewGoal },
  ]
  return (
    <div ref={rootRef} className={dialogStyles.menuRoot}>
      <HoverTooltip content="New" focusable={false}>
        <Button
          ref={triggerRef}
          hierarchy="ghost"
          size="sm"
          iconOnly
          startIcon={<Plus />}
          aria-label="New"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        />
      </HoverTooltip>
      {open && <MenuList label="New" items={items} onClose={close} className={align === 'left' ? styles.newMenuLeft : styles.newMenuRight} />}
    </div>
  )
}
