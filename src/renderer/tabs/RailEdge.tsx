import { useEffect, useRef } from 'react'
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react'
import { flushSync } from 'react-dom'
import styles from './NavTabs.module.css'
import { RAIL_ICONS, RAIL_MAX, RAIL_MIN, RAIL_STEP, clampRailWidth, railAt } from './railSize'

/**
 * The left rail's right edge, a window splitter: dragging it sizes the named rail between RAIL_MIN and RAIL_MAX, and
 * pulling it far enough in folds the rail to its icons (railAt); pulling a folded rail's edge out unfolds it at the
 * dragged width. The width is drawn on the rail directly while it moves, as the terminal's edge does, so a drag
 * re-renders the tabs only when it folds or unfolds them (`onPreview`, null once it ends); only the end is saved. From
 * the keyboard, the arrows step the width and fold at the narrow end or unfold from it; Enter folds or unfolds; Home
 * folds and End widens it all the way.
 */
export function RailEdge({
  folded,
  width,
  onPreview,
  onWidth,
  onFold,
}: {
  folded: boolean
  width: number
  onPreview(folded: boolean | null): void
  onWidth(width: number): void
  onFold(folded: boolean): void
}) {
  const drag = useRef<{ rail: HTMLElement; pointerId: number; from: number; start: number; at: number | null | undefined } | null>(null)
  // A rail gone mid-drag (the layout went back to the top strip) leaves no preview behind on the tabs that stay.
  useEffect(
    () => () => {
      if (drag.current) onPreview(null)
    },
    [], // eslint-disable-line react-hooks/exhaustive-deps
  )

  /** Applies where a drag or a key left the rail (null: folded), saving only what changed. */
  const settle = (at: number | null) => {
    if (at === null) {
      if (!folded) onFold(true)
      return
    }
    if (at !== width) onWidth(at)
    if (folded) onFold(false)
  }

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const rail = e.currentTarget.closest('nav')
    if (e.button !== 0 || drag.current || !rail) return
    e.preventDefault()
    e.currentTarget.focus({ preventScroll: true })
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { rail, pointerId: e.pointerId, from: e.clientX, start: folded ? RAIL_ICONS : width, at: undefined }
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d || d.pointerId !== e.pointerId) return
    const at = railAt(d.start + e.clientX - d.from)
    const wasFolded = d.at === undefined ? folded : d.at === null
    d.at = at
    // Folding or unfolding changes what the tabs show: rendered now, so the width drawn next is not overwritten.
    if ((at === null) !== wasFolded) flushSync(() => onPreview(at === null))
    if (at !== null) d.rail.style.width = `${at}px`
  }

  const end = (e: ReactPointerEvent<HTMLDivElement>, keep: boolean) => {
    const d = drag.current
    if (!d || d.pointerId !== e.pointerId) return
    drag.current = null
    // A cancelled drag that drew a width goes back to the one the rail renders with. Otherwise React draws the end:
    // a kept width is what was drawn, and a fold was rendered when the drag crossed into it.
    if (!keep && typeof d.at === 'number') d.rail.style.width = `${folded ? RAIL_ICONS : width}px`
    onPreview(null)
    // A press let go without moving changes nothing.
    if (keep && d.at !== undefined) settle(d.at)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (drag.current) return
    let at: number | null
    switch (e.key) {
      case 'Enter':
        at = folded ? width : null
        break
      case 'ArrowRight':
        at = folded ? width : clampRailWidth(width + RAIL_STEP)
        break
      case 'ArrowLeft':
        if (folded) return
        at = width <= RAIL_MIN ? null : clampRailWidth(width - RAIL_STEP)
        break
      // A splitter's ends: folded, and the widest.
      case 'Home':
        at = null
        break
      case 'End':
        at = RAIL_MAX
        break
      default:
        return
    }
    e.preventDefault()
    settle(at)
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize left nav"
      aria-valuemin={RAIL_ICONS}
      aria-valuemax={RAIL_MAX}
      aria-valuenow={folded ? RAIL_ICONS : width}
      tabIndex={0}
      className={styles.edge}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => end(e, true)}
      onPointerCancel={(e) => end(e, false)}
      // Capture lost with no pointerup (the window lost the pointer) ends the drag, so later hovers move nothing; after
      // a pointerup it finds the drag already over.
      onLostPointerCapture={(e) => end(e, false)}
      onKeyDown={onKeyDown}
    />
  )
}
