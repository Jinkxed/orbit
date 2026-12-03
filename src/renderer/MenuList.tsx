import { DropdownMenu, DropdownMenuList, HoverTooltip, MenuOption } from '@orbit/design-system'
import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { Goal } from '../shared/types'
import styles from './MenuList.module.css'

export interface MenuItem {
  label: string
  /** What the item does, shown on hover. */
  tooltip?: string
  disabled?: boolean
  onSelect(): void
}

/** One item per goal that is not done, by title; picking one passes its id. */
export function openGoalItems(goals: Goal[], onPick: (goalId: string) => void): MenuItem[] {
  return goals.filter((g) => g.status !== 'done').map((g) => ({ label: g.title, onSelect: () => onPick(g.id) }))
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
}: {
  label: string
  items: MenuItem[]
  onClose(): void
  className?: string
  disabledClassName?: string
}) {
  const id = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const enabled = items.map((item, i) => (item.disabled ? -1 : i)).filter((i) => i >= 0)
  const [active, setActive] = useState(enabled[0] ?? 0)

  useEffect(() => listRef.current?.focus(), [])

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
      <DropdownMenuList ref={listRef} role="menu" aria-label={label} tabIndex={-1} onKeyDown={onKeyDown} aria-activedescendant={`${id}-${active}`}>
        {items.map((item, i) => {
          const option = (
            <MenuOption
              key={item.label}
              id={`${id}-${i}`}
              role="menuitem"
              aria-disabled={item.disabled || undefined}
              label={item.label}
              active={i === active}
              aria-description={item.tooltip}
              className={[styles.fill, item.disabled && disabledClassName].filter(Boolean).join(' ')}
              onPointerEnter={() => !item.disabled && setActive(i)}
              onClick={() => pick(i)}
            />
          )
          // Hover-only: the list owns focus, so the row's tooltip never takes it; aria-description carries it to the keyboard.
          return item.tooltip ? (
            <HoverTooltip key={item.label} content={item.tooltip} focusable={false}>
              {option}
            </HoverTooltip>
          ) : (
            option
          )
        })}
      </DropdownMenuList>
    </DropdownMenu>
  )
}
