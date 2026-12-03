import { forwardRef, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent, type MouseEvent } from 'react'
import { Dropdown, type DropdownHierarchy, type DropdownSize } from './Dropdown'
import styles from './DropdownSelect.module.css'
import { cx, useRefs } from './internal'
import { DropdownMenu, DropdownMenuList, MenuOption, useDropdown } from './Menu'

export interface DropdownSelectOption {
  value: string
  label: string
}

/** Native props and the ref go to the trigger; `className` goes to the wrapper around the trigger and its menu. */
export interface DropdownSelectProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'value' | 'onChange' | 'name' | 'className'> {
  /** What is chosen ("Model"): it names the list, and the trigger with the value ("Model: Opus"). */
  name: string
  options: readonly DropdownSelectOption[]
  value: string
  onValueChange: (value: string) => void
  hierarchy?: DropdownHierarchy
  size?: DropdownSize
  className?: string
}

/** Where a key moves the lit row in a list of `count`, or undefined for a key the list does not take. */
function travel(key: string, from: number, count: number): number | undefined {
  switch (key) {
    case 'ArrowDown':
      return Math.min(count - 1, from + 1)
    case 'ArrowUp':
      return Math.max(0, from - 1)
    case 'Home':
      return 0
    case 'End':
      return count - 1
    default:
      return undefined
  }
}

/**
 * One value from a short list: a Dropdown showing the value, and under it while open a listbox with the value
 * selected. The list takes focus as it opens. The arrows, Home and End move; Enter or Space chooses and closes;
 * Escape, Tab or a press outside closes, focus going back to the trigger (Tab moves on from it).
 */
export const DropdownSelect = forwardRef<HTMLButtonElement, DropdownSelectProps>(function DropdownSelect(
  { name, options, value, onValueChange, hierarchy = 'ghost', size = 'sm', className, onClick, onKeyDown, ...props },
  ref,
) {
  const menu = useDropdown()
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const found = options.findIndex((option) => option.value === value)
  // Opening starts on the value's row, or the first when the value is none of the options.
  const chosen = Math.max(0, found)
  const [lit, setLit] = useState(chosen)
  const rowId = (index: number) => `${listId}-${index}`

  // Focus moves into the list as it opens, so its keys work at once; the lit row stays in sight as they move it.
  useEffect(() => {
    if (menu.open) listRef.current?.focus()
  }, [menu.open])
  useEffect(() => {
    if (menu.open) document.getElementById(rowId(lit))?.scrollIntoView({ block: 'nearest' })
    // rowId is derived from listId, which never changes.
  }, [menu.open, lit])

  const openAtChoice = () => {
    setLit(chosen)
    menu.setOpen(true)
  }

  const commit = (index: number) => {
    const option = options[index]
    if (!option) return
    onValueChange(option.value)
    menu.close()
  }

  const pressTrigger = (event: MouseEvent<HTMLButtonElement>) => {
    onClick?.(event)
    if (event.defaultPrevented) return
    if (menu.open) menu.setOpen(false)
    else openAtChoice()
  }

  const keyOnTrigger = (event: KeyboardEvent<HTMLButtonElement>) => {
    onKeyDown?.(event)
    if (event.defaultPrevented || !['ArrowDown', 'ArrowUp'].includes(event.key)) return
    event.preventDefault()
    openAtChoice()
  }

  const keyInList = (event: KeyboardEvent) => {
    if (event.key === 'Tab') {
      menu.setOpen(false)
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      commit(lit)
      return
    }
    const next = travel(event.key, lit, options.length)
    if (next === undefined) return
    event.preventDefault()
    setLit(next)
  }

  // A value that is none of the options (stale, or not loaded yet) shows as no choice, never as the first option.
  const current = found >= 0 ? options[found]!.label : ''
  return (
    <div ref={menu.rootRef} className={cx(styles.root, className)}>
      <Dropdown
        ref={useRefs(menu.triggerRef, ref)}
        label={current}
        hierarchy={hierarchy}
        size={size}
        aria-label={`${name}: ${current}`}
        aria-haspopup="listbox"
        aria-expanded={menu.open}
        aria-controls={menu.open ? listId : undefined}
        {...props}
        onClick={pressTrigger}
        onKeyDown={keyOnTrigger}
      />
      {menu.open && (
        <DropdownMenu className={styles.menu} onKeyDown={menu.onMenuKeyDown}>
          <DropdownMenuList
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label={name}
            aria-activedescendant={rowId(lit)}
            tabIndex={-1}
            onKeyDown={keyInList}
          >
            {options.map((option, index) => (
              <MenuOption
                key={option.value}
                id={rowId(index)}
                label={option.label}
                selected={option.value === value}
                active={index === lit}
                onPointerEnter={() => setLit(index)}
                onClick={() => commit(index)}
              />
            ))}
          </DropdownMenuList>
        </DropdownMenu>
      )}
    </div>
  )
})
