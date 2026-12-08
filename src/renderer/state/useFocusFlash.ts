import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'

/** How long a flashed element stays marked; matches the flash in app.css. */
export const FLASH_MS = 1600

/**
 * Scrolls to the element a focus points at (found under `root` by `selector`) and flashes it for a moment: data-flash,
 * styled in app.css. An element no longer shown is let go quietly. onFocused runs as each focus arrives, so it is shown
 * once; a new focus object flashes again.
 */
export function useFocusFlash<T>(
  root: RefObject<HTMLElement | null>,
  selector: (focus: T) => string,
  focus: T | null | undefined,
  onFocused?: () => void,
) {
  const flash = useRef<{ el: HTMLElement; timer: ReturnType<typeof setTimeout> } | null>(null)
  const clear = () => {
    if (!flash.current) return
    clearTimeout(flash.current.timer)
    flash.current.el.removeAttribute('data-flash')
    flash.current = null
  }
  useEffect(() => {
    if (!focus) return
    onFocused?.()
    const el = root.current?.querySelector<HTMLElement>(selector(focus))
    if (!el) return
    clear()
    el.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    el.setAttribute('data-flash', '')
    flash.current = { el, timer: setTimeout(clear, FLASH_MS) }
    // The selector and onFocused are read as each focus arrives; a new callback alone does not show it again.
  }, [focus, root]) // eslint-disable-line react-hooks/exhaustive-deps
  // The flash belongs to the view; leaving it ends the flash.
  useEffect(() => clear, [])
}

/** A row to land on in a tab (a search result picked): its key there. A new object lands again. */
export interface LandOn {
  key: string
}

/** The row a landing finds: the element under the tab's root marked `data-land-key` with its key. */
const landSelector = (focus: LandOn) => `[data-land-key="${CSS.escape(focus.key)}"]`

/**
 * Lands on the row `focus` names: scrolls to it and flashes it (useFocusFlash) once the tab's list is `ready` (read),
 * so it waits on a first read; a row the read does not list is let go. A tab reveals what hides the row (a folded
 * section, a filter) in the render that draws it, so it is there to find.
 */
export function useLandOn(root: RefObject<HTMLElement | null>, focus: LandOn | null | undefined, ready: boolean, onFocused?: () => void) {
  useFocusFlash(root, landSelector, ready ? focus : null, onFocused)
}
