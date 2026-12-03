import { forwardRef, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import styles from './HoverTooltip.module.css'
import { cx, useRefs } from './internal'

export interface HoverTooltipProps extends Omit<HTMLAttributes<HTMLDivElement>, 'content'> {
  /** What the tooltip says. Without it the wrapper is a plain `div` with nothing to show. */
  content: ReactNode
  /** The trigger: anything, a control of its own included. */
  children: ReactNode
  /**
   * Whether the wrapper takes keyboard focus (and opens on it). Turn it off when another control already gives
   * keyboard users the same words. A focusable wrapper is a `group` unless `role` says otherwise: name it.
   */
  focusable?: boolean
  /** How long the pointer rests before it opens. Focus opens it at once. */
  hoverDelayMs?: number
}

/** Room between the trigger and the tooltip, and between the tooltip and the window's edge. */
const SPACE = 8

/**
 * A tooltip on hover and keyboard focus. It is portaled and fixed, so a scrolling or clipped parent never cuts it off:
 * under its trigger, or above it when the window has no room below, and kept inside the window sideways. Escape,
 * scrolling and resizing close it; it never takes focus.
 */
export const HoverTooltip = forwardRef<HTMLDivElement, HoverTooltipProps>(function HoverTooltip(
  { content, children, focusable = true, hoverDelayMs = 0, role, className, 'aria-label': label, 'aria-labelledby': labelledBy, ...props },
  ref,
) {
  const id = useId()
  const shown = content != null && content !== false
  const [open, setOpen] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const triggerRef = useRef<HTMLDivElement>(null)
  const tipRef = useRef<HTMLDivElement>(null)
  const refs = useRefs(triggerRef, ref)
  const [place, setPlace] = useState<{ top: number; left: number }>()

  const close = useCallback(() => {
    clearTimeout(timer.current)
    setWaiting(false)
    setOpen(false)
  }, [])

  const hover = () => {
    if (open) return
    clearTimeout(timer.current)
    if (hoverDelayMs <= 0) return setOpen(true)
    setWaiting(true)
    timer.current = setTimeout(() => {
      setWaiting(false)
      setOpen(true)
    }, hoverDelayMs)
  }

  useEffect(() => () => clearTimeout(timer.current), [])

  // Words that go away close it, so it never comes back on its own when they return.
  useEffect(() => {
    if (!shown) close()
  }, [shown, close])

  // Placed before paint, so it never flashes in the corner.
  useLayoutEffect(() => {
    if (!open || !shown) return setPlace(undefined)
    const trigger = triggerRef.current?.getBoundingClientRect()
    const tip = tipRef.current?.getBoundingClientRect()
    if (!trigger || !tip) return
    const below = trigger.bottom + SPACE
    const top = below + tip.height > window.innerHeight - SPACE ? trigger.top - SPACE - tip.height : below
    const left = Math.min(Math.max(trigger.left, SPACE), window.innerWidth - tip.width - SPACE)
    setPlace({ top, left })
  }, [open, shown])

  // A fixed tooltip would drift from a trigger that scrolls.
  useEffect(() => {
    if (!open && !waiting) return
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [open, waiting, close])

  // A name needs a role to be valid ARIA.
  const named = (r: string | undefined) => (r ? { 'aria-label': label, 'aria-labelledby': labelledBy } : {})

  if (!shown) {
    // Still tracks the pointer: a clipped label measures itself on entry, and its words then show on this same hover.
    return (
      <div {...props} {...named(role)} ref={ref} role={role} className={className} onMouseEnter={hover} onMouseLeave={close}>
        {children}
      </div>
    )
  }

  const triggerRole = role ?? (focusable ? 'group' : undefined)
  return (
    <div
      {...props}
      {...named(triggerRole)}
      ref={refs}
      role={triggerRole}
      className={cx(styles.trigger, className)}
      tabIndex={focusable ? 0 : undefined}
      aria-describedby={open ? id : undefined}
      onMouseEnter={hover}
      onMouseLeave={close}
      onFocus={() => {
        close()
        setOpen(true)
      }}
      onBlur={close}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        close()
      }}
    >
      {children}
      {open &&
        createPortal(
          <div ref={tipRef} id={id} role="tooltip" className={styles.tooltip} style={place ?? { visibility: 'hidden' }}>
            {content}
          </div>,
          document.body,
        )}
    </div>
  )
})
