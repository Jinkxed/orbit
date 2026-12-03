import { Check } from 'lucide-react'
import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import styles from './InputControlItem.module.css'
import { chooseByKey, useRefs, cx, type Named } from './internal'

export type InputControlItemVariant = 'radio' | 'checkbox'
export type InputControlItemState = 'enabled' | 'selected' | 'disabled'

/**
 * A radio or checkbox row named by its `label`; the caller owns `state` and changes it in `onToggle`. Native props
 * and the ref go to the row, which carries the role. Radio rows of one choice go in a `RadioGroup`, which gives them
 * one tab stop and the arrow keys; any other row is a tab stop of its own.
 */
export interface InputControlItemProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'onToggle'> {
  label: ReactNode
  variant?: InputControlItemVariant
  state?: InputControlItemState
  /** Disables the row whatever its state, so a `selected` row can be checked and locked at once. */
  disabled?: boolean
  /** On a click, Space or Enter. */
  onToggle?: () => void
}

/** A grouped radio row tells its group to settle the tab stop again when it mounts, changes or goes. */
const TabStopSync = createContext<(() => void) | null>(null)

export const InputControlItem = forwardRef<HTMLDivElement, InputControlItemProps>(function InputControlItem(
  { label, variant = 'radio', state = 'enabled', disabled: locked = false, onToggle, className, onClick, onKeyDown, ...props },
  ref,
) {
  const checked = state === 'selected'
  const disabled = locked || state === 'disabled'
  const sync = useContext(TabStopSync)
  const grouped = variant === 'radio' && sync !== null

  useLayoutEffect(() => {
    if (!grouped) return
    sync()
    return sync
  }, [grouped, sync, checked, disabled])

  const click = (event: MouseEvent<HTMLDivElement>) => {
    // Like a disabled native control, a disabled row answers nothing.
    if (disabled) return
    onClick?.(event)
    if (!event.defaultPrevented) onToggle?.()
  }

  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return
    onKeyDown?.(event)
    // Some input sources report the space bar's key as '' rather than ' '; its code is reliable.
    const pressed = event.code === 'Space' || event.key === ' ' || event.key === 'Enter'
    if (event.defaultPrevented || !pressed) return
    event.preventDefault()
    onToggle?.()
  }

  return (
    <div
      ref={ref}
      {...props}
      className={cx(styles.row, className)}
      data-variant={variant}
      data-state={disabled ? 'disabled' : state}
      role={variant}
      tabIndex={grouped || disabled ? -1 : 0}
      aria-checked={checked}
      aria-disabled={disabled}
      onClick={click}
      onKeyDown={key}
    >
      <span className={styles.target}>
        <span className={styles.mark} data-checked={checked || undefined}>
          {checked && (variant === 'checkbox' ? <Check className={styles.tick} strokeWidth={3} aria-hidden /> : <span className={styles.dot} aria-hidden />)}
        </span>
      </span>
      <span className={styles.label}>{label}</span>
    </div>
  )
})

export type RadioGroupProps = Omit<HTMLAttributes<HTMLDivElement>, 'aria-label' | 'aria-labelledby'> & Named

const enabled = (radio: HTMLElement) => radio.getAttribute('aria-disabled') !== 'true'

/**
 * Radio rows as one radio group, which must be named. One tab stop: the checked row, else the first enabled one. The
 * arrows move focus and the choice through the enabled rows and wrap; Home and End go to the ends. Moving the choice
 * clicks the row, so its handlers run as for a pointer.
 */
export const RadioGroup = forwardRef<HTMLDivElement, RadioGroupProps>(function RadioGroup({ onKeyDown, children, ...props }, ref) {
  const own = useRef<HTMLDivElement>(null)
  const refs = useRefs(own, ref)

  const radios = useCallback(() => {
    const group = own.current
    if (!group) return []
    return [...group.querySelectorAll<HTMLElement>('[role="radio"]')].filter((radio) => radio.closest('[role="radiogroup"]') === group)
  }, [])

  // The tab stop is set on the DOM: only the group sees every row however deeply they nest, and React never resets
  // the attribute, since the rows' own tabIndex prop stays -1.
  const settle = useCallback(() => {
    const all = radios()
    const live = all.filter(enabled)
    const stop = live.find((radio) => radio.getAttribute('aria-checked') === 'true') ?? live[0]
    for (const radio of all) radio.tabIndex = radio === stop ? 0 : -1
  }, [radios])

  // Rows ask often (each mounts, changes and unmounts); settle once per batch. The group's own layout effect runs
  // after its rows' in a commit, and a row that changes alone is settled in a microtask.
  const asked = useRef(false)
  const flush = useCallback(() => {
    if (!asked.current) return
    asked.current = false
    settle()
  }, [settle])
  const ask = useCallback(() => {
    if (asked.current) return
    asked.current = true
    queueMicrotask(flush)
  }, [flush])

  useLayoutEffect(() => {
    asked.current = true
    flush()
  }, [children, flush])

  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event)
    chooseByKey(event, { items: radios(), isEnabled: enabled, onChoose: (to) => to.getAttribute('aria-checked') !== 'true' && to.click() })
  }

  return (
    <TabStopSync.Provider value={ask}>
      <div ref={refs} {...props} role="radiogroup" onKeyDown={key}>
        {children}
      </div>
    </TabStopSync.Provider>
  )
})
