import { Button, DropdownMenu, DropdownMenuList, HoverTooltip, MenuOption, type useDropdown } from '@orbit/design-system'
import { MoreHorizontal, MoreVertical } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import dialogStyles from './dialog.module.css'
import styles from './MenuList.module.css'

export interface MenuItem {
  /** Distinguish contributions from different plugins with the same label. */
  key?: string
  /** Its text, and its name while `content` shows instead. */
  label: string
  /** What the row shows in place of its label (marks, a second line); `label` stays its name. */
  content?: ReactNode
  /** What the item does: read to the keyboard, and shown on hover unless `content` already shows it. */
  tooltip?: string
  disabled?: boolean
  /** Set on every item of a menu that picks one value: the current one is checked (menuitemradio), and active first. */
  selected?: boolean
  onSelect(): void
}

/**
 * A menu of actions that takes focus when it opens: arrow keys move, Enter or Space picks, Escape or Tab closes. The
 * list owns focus (aria-activedescendant), so rows take none. Where it sits and what closes it on a click outside are
 * the caller's.
 */
export function MenuList({
  label,
  items,
  onClose,
  className,
  disabledClassName,
  footer,
}: {
  label: string
  items: MenuItem[]
  onClose(): void
  className?: string
  disabledClassName?: string
  footer?: ReactNode
}) {
  const id = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const enabled = items.map((item, i) => (item.disabled ? -1 : i)).filter((i) => i >= 0)
  const current = items.findIndex((item) => item.selected && !item.disabled)
  const [active, setActive] = useState(current >= 0 ? current : (enabled[0] ?? 0))

  useEffect(() => listRef.current?.focus(), [])

  // Focus stays on the list, so arrow keys alone do not scroll a tall menu to the active row.
  const activeId = `${id}-${active}`
  useEffect(() => {
    const list = listRef.current
    if (list && list.scrollHeight > list.clientHeight) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest', container: 'nearest' } as ScrollIntoViewOptions)
  }, [activeId])

  const pick = (i: number) => {
    const item = items[i]
    if (!item || item.disabled) return
    onClose()
    item.onSelect()
  }

  const onKeyDown = (event: KeyboardEvent) => {
    const at = enabled.indexOf(active)
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActive(enabled[(at + 1) % enabled.length] ?? active)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActive(enabled[(at - 1 + enabled.length) % enabled.length] ?? active)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      pick(active)
    }
  }

  return (
    <DropdownMenu className={className}>
      <DropdownMenuList ref={listRef} role="menu" aria-label={label} tabIndex={-1} onKeyDown={onKeyDown} aria-activedescendant={activeId}>
        {items.map((item, i) => {
          const option = (
            <MenuOption
              key={item.key ?? item.label}
              id={`${id}-${i}`}
              role={item.selected === undefined ? 'menuitem' : 'menuitemradio'}
              aria-checked={item.selected}
              selected={item.selected}
              aria-disabled={item.disabled || undefined}
              label={item.content ?? item.label}
              aria-label={item.content ? item.label : undefined}
              active={i === active}
              aria-description={item.tooltip}
              className={[styles.fill, item.disabled && disabledClassName].filter(Boolean).join(' ')}
              onPointerMove={() => !item.disabled && i !== active && setActive(i)}
              onClick={() => pick(i)}
            />
          )
          // Hover-only: the list owns focus, so the row's tooltip never takes it; aria-description carries it to the keyboard.
          return item.tooltip && !item.content ? (
            <HoverTooltip key={item.key ?? item.label} content={item.tooltip} focusable={false} fill>
              {option}
            </HoverTooltip>
          ) : (
            option
          )
        })}
      </DropdownMenuList>
      {footer}
    </DropdownMenu>
  )
}

/**
 * A quiet "..." button and its menu, named for `text`; a pick or a click outside closes it. A row passes styles.more so
 * it shows on the row's hover or focus (and while its menu is open), always in the tab order and the accessibility tree.
 */
export function MoreMenu({
  text,
  label,
  items,
  dropdown,
  triggerId,
  compact = false,
  feedback,
  className,
}: {
  text: string
  label: string
  items: MenuItem[]
  triggerId?: string
  compact?: boolean
  feedback?: ReactNode
  dropdown: ReturnType<typeof useDropdown<HTMLButtonElement>>
  className?: string
}) {
  const { open, setOpen, close, rootRef, triggerRef } = dropdown
  return (
    <div ref={rootRef} className={className ? `${dialogStyles.menuRoot} ${className}` : dialogStyles.menuRoot} data-open={open || undefined}>
      {/* The button names itself to keyboard and screen-reader users; the tooltip is for the pointer. */}
      <HoverTooltip content="More" focusable={false}>
        <Button
          ref={triggerRef}
          id={triggerId}
          hierarchy="ghost"
          size="xs"
          iconOnly
          startIcon={compact ? <MoreVertical /> : <MoreHorizontal />}
          className={styles.moreButton}
          aria-label={`More actions for ${text}`}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        />
      </HoverTooltip>
      {!open && feedback}
      {/* Keyed by its label, so Move to's choices mount as a new menu that takes focus. */}
      {open && <MenuList key={label} label={label} items={items} onClose={close} className={compact ? `${styles.menu} ${styles.compact}` : styles.menu} />}
    </div>
  )
}
