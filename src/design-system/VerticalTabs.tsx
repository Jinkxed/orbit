import { forwardRef, useRef, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react'
import { chooseByKey, cx, useRefs, type Named } from './internal'
import { useSlidingHighlight } from './slide'
import { Text } from './Text'
import styles from './VerticalTabs.module.css'

export interface VerticalTabsItem {
  value: string
  label: ReactNode
  /** A line under the label about what the tab holds; a string reads quiet and is cut to one line. */
  summary?: ReactNode
  /** The tab's tooltip, for a label that does not say its name (an icon). */
  title?: string
  /** The panel the tab shows, for `aria-controls`. */
  panelId?: string
  disabled?: boolean
}

export type VerticalTabsProps = Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'defaultValue' | 'aria-label' | 'aria-labelledby'> &
  Named & {
    items: readonly VerticalTabsItem[]
    value: string
    onValueChange?: (value: string) => void
  }

/**
 * A column of tabs, edge to edge and square, that switches what the area beside it shows: a tablist, which must be
 * named. The chosen tab takes a tint that glides to the next one chosen, and a heavier label. One tab stop; the arrow
 * keys move the choice and wrap, Home and End go to the ends. Each tab carries its value as `data-value`. Native
 * props and the ref go to the tablist.
 */
export const VerticalTabs = forwardRef<HTMLDivElement, VerticalTabsProps>(function VerticalTabs(
  { items, value, onValueChange, className, onKeyDown, ...props },
  ref,
) {
  const list = useRef<HTMLDivElement>(null)
  const highlight = useRef<HTMLSpanElement>(null)
  const refs = useRefs(list, ref)
  useSlidingHighlight(list, highlight, value)

  const open = items.filter((item) => !item.disabled).map((item) => item.value)
  const tabStop = open.includes(value) ? value : open[0]

  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event)
    chooseByKey(event, { items: '[role="tab"]', onChoose: (tab) => tab.dataset.value !== value && onValueChange?.(tab.dataset.value!) })
  }

  return (
    <div ref={refs} {...props} className={cx(styles.tabs, className)} role="tablist" aria-orientation="vertical" onKeyDown={keys}>
      <span ref={highlight} className={styles.highlight} aria-hidden />
      {items.map((item) => {
        const chosen = item.value === value
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            className={styles.tab}
            title={item.title}
            data-value={item.value}
            aria-selected={chosen}
            aria-controls={item.panelId}
            disabled={item.disabled}
            tabIndex={item.value === tabStop ? 0 : -1}
            onClick={() => {
              // Like the arrow keys and ToggleGroup: choosing the chosen tab changes nothing.
              if (!chosen) onValueChange?.(item.value)
            }}
          >
            <Text variant={chosen ? 'body-emphasis-sm' : 'body-sm'} tone="inherit">
              {item.label}
            </Text>
            {typeof item.summary === 'string' ? (
              <Text variant="body-xs" tone="tertiary" className={styles.line}>
                {item.summary}
              </Text>
            ) : (
              item.summary != null && <span className={styles.summary}>{item.summary}</span>
            )}
          </button>
        )
      })}
    </div>
  )
})
