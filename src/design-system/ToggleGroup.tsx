import { forwardRef, useRef, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react'
import { Icon } from './Icon'
import { chooseByKey, cx, useRefs, type Named } from './internal'
import { useSlidingHighlight } from './slide'
import styles from './ToggleGroup.module.css'

export interface ToggleGroupItem {
  value: string
  label: ReactNode
  icon?: ReactNode
  disabled?: boolean
}

export type ToggleGroupProps = Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'defaultValue' | 'aria-label' | 'aria-labelledby'> &
  Named & {
    items: readonly ToggleGroupItem[]
    value: string
    onValueChange?: (value: string) => void
  }

/**
 * One choice of a few, side by side in an outlined pill: a radio group, which must be named. It switches something in
 * place and owns no panels. One tab stop; the arrow keys move the choice and wrap, Home and End go to the ends, and
 * pressing the chosen item again keeps it. The chosen item's fill glides to the next one chosen. Each item carries
 * its value as `data-value`, `data-state` (`on` or `off`) and `data-active` when chosen. Native props and the ref go to
 * the group.
 */
export const ToggleGroup = forwardRef<HTMLDivElement, ToggleGroupProps>(function ToggleGroup({ items, value, onValueChange, className, onKeyDown, ...props }, ref) {
  const group = useRef<HTMLDivElement>(null)
  const highlight = useRef<HTMLSpanElement>(null)
  const refs = useRefs(group, ref)
  useSlidingHighlight(group, highlight, value)

  const open = items.filter((item) => !item.disabled).map((item) => item.value)
  const tabStop = open.includes(value) ? value : open[0]
  // Pressing the chosen item again keeps it: a choice always stays.
  const choose = (next: string) => {
    if (next !== value) onValueChange?.(next)
  }

  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event)
    chooseByKey(event, { items: '[role="radio"]', onChoose: (item) => choose(item.dataset.value!) })
  }

  return (
    <div ref={refs} {...props} role="radiogroup" className={cx(styles.group, className)} onKeyDown={keys}>
      <span ref={highlight} className={styles.highlight} aria-hidden />
      {items.map((item) => {
        const chosen = item.value === value
        return (
          <button
            key={item.value}
            type="button"
            role="radio"
            aria-checked={chosen}
            className={styles.item}
            data-value={item.value}
            data-state={chosen ? 'on' : 'off'}
            data-active={chosen || undefined}
            data-disabled={item.disabled ? '' : undefined}
            disabled={item.disabled}
            tabIndex={item.value === tabStop ? 0 : -1}
            onClick={() => choose(item.value)}
          >
            {item.icon != null && <Icon icon={item.icon} size="xs" />}
            <span>{item.label}</span>
          </button>
        )
      })}
    </div>
  )
})
