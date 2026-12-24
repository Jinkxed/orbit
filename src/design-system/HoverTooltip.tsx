import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type DragEvent,
  type FocusEvent,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import styles from './HoverTooltip.module.css'
import { cx, useRefs } from './internal'

export interface HoverTooltipProps extends Omit<HTMLAttributes<HTMLElement>, 'content'> {
  /** What the tooltip says. Without it the wrapper is a plain `div` (a `span` when inline) with nothing to show. */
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
  /**
   * The trigger flows inside a line of text: a `span` that sits among words, such as a chip in a sentence, rather than a
   * `div` of its own.
   */
  inline?: boolean
  /**
   * The trigger is as wide as its parent gives it, rather than as wide as its content. For a trigger around something
   * that spans its parent: a menu row, a bar, a label cut short to fit.
   */
  fill?: boolean
}

/** Room between the trigger and the tooltip, and between the tooltip and the window's edge. */
const SPACE = 8

export interface HoverTooltipOptions {
  /** Prefer the space to the left for controls stacked along the right edge. */
  placement?: 'auto' | 'left'
  /** Reposition an open tooltip when its trigger moves within a list. */
  triggerIndex?: number
  /** How long the pointer rests before it opens. Focus opens it at once. */
  hoverDelayMs?: number
  /**
   * Whether the trigger is described by the tooltip while it shows (`aria-describedby`). Turn it off when the trigger's
   * name already says the same words, so they are not read twice.
   */
  describes?: boolean
  /**
   * Whether the trigger takes focus. A trigger that does not (a label, a glyph) gets only the pointer's handlers, so
   * there is nothing to pick out of `trigger`; its words should be in its accessible name.
   */
  focus?: boolean
  /**
   * Opens on hover even while `content` is empty, so words that arrive during the hover (a label that measures itself as
   * clipped on entry) show at once. Otherwise an empty trigger does nothing at all.
   */
  armWhenEmpty?: boolean
}

/** What a hover-only trigger takes: the pointer's handlers and the ref the tooltip is placed by. */
export interface PointerTrigger<T extends HTMLElement> {
  ref: RefObject<T>
  onMouseEnter(): void
  onMouseLeave(): void
  /** A drag carries the pointer away without a mouseleave: the tooltip closes as it starts. */
  onDragStart(): void
}

/** What a focusable trigger takes as well: keyboard focus opens it, Escape while it shows closes it. */
export interface FocusTrigger<T extends HTMLElement> extends PointerTrigger<T> {
  'aria-describedby': string | undefined
  onFocus(event: FocusEvent<T>): void
  onBlur(): void
  onKeyDown(event: KeyboardEvent): void
}

export interface HoverTooltipState<Trigger> {
  trigger: Trigger
  /** Whether there are words to show at all. */
  shown: boolean
  close(): void
  /** The portaled tooltip while it shows; render it anywhere. */
  tooltip: ReactNode
}

/**
 * A tooltip's behavior for a trigger of the caller's own: spread `trigger` on it (its ref included) and render `tooltip`
 * anywhere. For an element that must stay a direct child of its parent (a tab in a tablist), which the HoverTooltip
 * wrapper would not be. Opens on hover and, with `focus`, on keyboard focus (not a click's, or the window's coming
 * back); Escape while it shows, blur, leaving, dragging, scrolling and resizing close it.
 */
export function useHoverTooltip<T extends HTMLElement>(content: ReactNode, options: HoverTooltipOptions & { focus: false }): HoverTooltipState<PointerTrigger<T>>
export function useHoverTooltip<T extends HTMLElement>(content: ReactNode, options?: HoverTooltipOptions): HoverTooltipState<FocusTrigger<T>>
export function useHoverTooltip<T extends HTMLElement>(
  content: ReactNode,
  { hoverDelayMs = 0, describes = true, focus = true, armWhenEmpty = false, placement, triggerIndex }: HoverTooltipOptions = {},
): HoverTooltipState<PointerTrigger<T> | FocusTrigger<T>> {
  const id = useId()
  const shown = content != null && content !== false
  const [open, setOpen] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const triggerRef = useRef<T>(null)
  const tipRef = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<{ top: number; left: number }>()

  const close = useCallback(() => {
    clearTimeout(timer.current)
    // In one render with the rest: a tooltip that closes needs no second pass to forget where it was.
    setWaiting(false)
    setOpen(false)
    setPlace(undefined)
  }, [])

  const hover = () => {
    if (open || (!shown && !armWhenEmpty)) return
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

  const visible = open && shown

  // Placed before paint, so it never flashes in the corner; placed again when its words change while it shows.
  useLayoutEffect(() => {
    if (!visible) return
    const trigger = triggerRef.current?.getBoundingClientRect()
    const tip = tipRef.current?.getBoundingClientRect()
    if (!trigger || !tip) return
    if (placement === 'left' && trigger.left >= tip.width + 2 * SPACE) {
      const center = trigger.top + (trigger.height - tip.height) / 2
      setPlace({ left: trigger.left - SPACE - tip.width, top: Math.max(SPACE, Math.min(center, window.innerHeight - tip.height - SPACE)) })
      return
    }
    const below = trigger.bottom + SPACE
    const top = below + tip.height > window.innerHeight - SPACE ? trigger.top - SPACE - tip.height : below
    const left = Math.min(Math.max(trigger.left, SPACE), window.innerWidth - tip.width - SPACE)
    setPlace({ top, left })
  }, [visible, content, placement, triggerIndex])

  // A fixed tooltip would drift from a trigger that scrolls; listened for only while one shows or is about to.
  useEffect(() => {
    if (!visible && !waiting) return
    // Only an ancestor can scroll the trigger away. Streaming captions and threads scroll independently.
    const scrolled = (event: Event) => {
      if (!(event.target instanceof Node) || event.target.contains(triggerRef.current)) close()
    }
    window.addEventListener('scroll', scrolled, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('scroll', scrolled, true)
      window.removeEventListener('resize', close)
    }
  }, [visible, waiting, close])

  const pointer: PointerTrigger<T> = { ref: triggerRef, onMouseEnter: hover, onMouseLeave: close, onDragStart: close }
  const trigger: PointerTrigger<T> | FocusTrigger<T> = focus
    ? {
        ...pointer,
        'aria-describedby': visible && describes ? id : undefined,
        onFocus: (event: FocusEvent<T>) => {
          close()
          // Keyboard focus only: a click, or the window taking focus back, puts focus on the trigger without the
          // pointer resting there, and a tooltip that came up then would only be in the way.
          if (shown && event.currentTarget.matches(':focus-visible')) setOpen(true)
        },
        onBlur: close,
        onKeyDown: (event: KeyboardEvent) => {
          // Escape is the tooltip's only while it shows; otherwise it goes on to whatever listens above.
          if (event.key !== 'Escape' || !visible) return
          event.stopPropagation()
          close()
        },
      }
    : pointer

  return {
    trigger,
    shown,
    close,
    tooltip: visible
      ? createPortal(
          <div ref={tipRef} id={id} role="tooltip" className={styles.tooltip} style={place ?? { visibility: 'hidden' }}>
            {content}
          </div>,
          document.body,
        )
      : null,
  }
}

/** Runs the caller's handler, then the tooltip's: neither replaces the other. */
const both =
  <E,>(own: ((event: E) => void) | undefined, tip: ((event: E) => void) | undefined) =>
  (event: E) => {
    own?.(event)
    tip?.(event)
  }

export interface TooltipButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> {
  /** The tooltip's words; none, no tooltip. */
  tooltip?: string
  /**
   * Whether the tooltip also describes the button. Off by default: a tab's tooltip repeats its name (an icon tab's, or
   * a title cut to fit). Turn it on when the tooltip adds words the name lacks.
   */
  describes?: boolean
}

/**
 * A bare button (no styling of its own) that is its own trigger for the tooltip, for a control that must stay a direct
 * child of its parent: a tab in a tablist, whose highlight and arrow keys find it there. Elsewhere, wrap a control in
 * HoverTooltip. The caller's own pointer, focus and key handlers and ref still run alongside the tooltip's.
 */
export const TooltipButton = forwardRef<HTMLButtonElement, TooltipButtonProps>(function TooltipButton(
  {
    tooltip,
    describes = false,
    children,
    'aria-describedby': describedBy,
    onMouseEnter,
    onMouseLeave,
    onDragStart,
    onFocus,
    onBlur,
    onKeyDown,
    ...props
  },
  ref,
) {
  const { trigger, tooltip: tip } = useHoverTooltip<HTMLButtonElement>(tooltip, { describes })
  const refs = useRefs(trigger.ref, ref)
  // The caller's own description stays, with the tooltip's after it while it shows.
  const description = [describedBy, trigger['aria-describedby']].filter(Boolean).join(' ') || undefined
  return (
    <button
      type="button"
      {...props}
      ref={refs}
      aria-describedby={description}
      onMouseEnter={both<MouseEvent<HTMLButtonElement>>(onMouseEnter, trigger.onMouseEnter)}
      onMouseLeave={both<MouseEvent<HTMLButtonElement>>(onMouseLeave, trigger.onMouseLeave)}
      onDragStart={both<DragEvent<HTMLButtonElement>>(onDragStart, trigger.onDragStart)}
      onFocus={both<FocusEvent<HTMLButtonElement>>(onFocus, trigger.onFocus)}
      onBlur={both<FocusEvent<HTMLButtonElement>>(onBlur, trigger.onBlur)}
      onKeyDown={both<KeyboardEvent<HTMLButtonElement>>(onKeyDown, trigger.onKeyDown)}
    >
      {children}
      {tip}
    </button>
  )
})

/**
 * A tooltip on hover and keyboard focus, around any trigger. It is portaled and fixed, so a scrolling or clipped parent
 * never cuts it off: under its trigger, or above it when the window has no room below, and kept inside the window
 * sideways. Escape, scrolling and resizing close it; it never takes focus.
 */
export const HoverTooltip = forwardRef<HTMLElement, HoverTooltipProps>(function HoverTooltip(
  { content, children, focusable = true, hoverDelayMs = 0, inline = false, fill = false, role, className, 'aria-label': label, 'aria-labelledby': labelledBy, ...props },
  ref,
) {
  // Armed while empty: a clipped label measures itself on entry, and its words then show on this same hover.
  const { trigger, tooltip, shown, close } = useHoverTooltip<HTMLElement>(content, { hoverDelayMs, armWhenEmpty: true })
  const refs = useRefs(trigger.ref, ref)
  const Trigger = inline ? 'span' : 'div'

  // A name needs a role to be valid ARIA.
  const named = (r: string | undefined) => (r ? { 'aria-label': label, 'aria-labelledby': labelledBy } : {})
  // The same size with words to show or none, so a trigger whose words come and go never resizes on hover.
  const classes = cx(styles.trigger, inline && styles.inline, fill && styles.fill, className)

  if (!shown) {
    return (
      <Trigger {...props} {...named(role)} ref={refs} role={role} className={classes} onMouseEnter={trigger.onMouseEnter} onMouseLeave={trigger.onMouseLeave}>
        {children}
      </Trigger>
    )
  }

  const triggerRole = role ?? (focusable ? 'group' : undefined)
  return (
    <Trigger
      {...props}
      {...named(triggerRole)}
      {...trigger}
      ref={refs}
      role={triggerRole}
      className={classes}
      tabIndex={focusable ? 0 : undefined}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        // The wrapper keeps Escape whenever it has focus, open or not.
        event.stopPropagation()
        close()
      }}
    >
      {children}
      {tooltip}
    </Trigger>
  )
})
