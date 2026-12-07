import { isTextField } from './textField'

/** How long a scroller's bar stays visible after its last scroll by the user. */
export const SCROLLBAR_LINGER_MS = 900
/** How long after a wheel, key or touch event a scroll still counts as the user's (momentum and smooth scrolls). */
export const USER_SCROLL_MS = 500

/** Keys that scroll the page when no field takes them. */
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' '])

/**
 * Scrollbars show only while the user scrolls their element, the way macOS overlay scrollbars do. Where macOS already
 * draws overlay bars nothing changes. Where it draws classic bars (a mouse attached, or "Show scroll bars: Always"),
 * `data-scrollbars="classic"` on <html> turns on app.css's styled bars, whose thumb shows only on a scroller marked
 * `data-scrolling`, or while the thumb is hovered or held. One capture listener sees every element's scroll (scroll
 * events do not bubble) and marks the scroller when the user moved it: a wheel or touch inside it, or a scrolling key
 * outside a text field, just before the scroll, or a press held on the scroller itself (dragging its thumb). Scrolls
 * the app makes itself (a thread following new output) mark nothing. The mark stays until the user has left the
 * scroller still for SCROLLBAR_LINGER_MS; a gesture costs one mark, one unmark and about one timer per linger, however
 * many frames it scrolls. Returns the cleanup.
 */
export function showScrollbarsWhileScrolling(): () => void {
  const root = document.documentElement
  const lastScroll = new Map<Element, number>()
  let lastInput = -Infinity
  /** Where the last wheel or touch landed: only a scroller holding it is the user's; null (a key) stands for any. */
  let inputTarget: Node | null = null
  /** What a held press is on: a scroller's own bar is pressed on the scroller itself. */
  let pressed: EventTarget | null = null
  let stopped = false

  // The system's own bar, measured on a probe app.css leaves unstyled; the setting can change while Orbit runs.
  const measure = () => {
    const probe = document.createElement('div')
    probe.setAttribute('data-scrollbar-probe', '')
    probe.style.cssText = 'position:absolute;top:-200px;width:100px;height:100px;overflow:scroll;visibility:hidden'
    document.body.appendChild(probe)
    if (probe.offsetWidth > probe.clientWidth) root.dataset.scrollbars = 'classic'
    else delete root.dataset.scrollbars
    probe.remove()
  }
  const onInput = (event: Event) => {
    if (event.type === 'keydown' && (!SCROLL_KEYS.has((event as KeyboardEvent).key) || isTextField(event.target))) return
    lastInput = performance.now()
    inputTarget = event.type === 'keydown' ? null : (event.target as Node)
  }
  const onPointer = (event: Event) => {
    if (event.type === 'pointerdown') pressed = event.target
    else if (event.type !== 'pointermove' || (event as PointerEvent).buttons === 0) {
      // Released, cancelled, or the window lost focus; a move with no button down covers a release never seen here.
      pressed = null
    }
  }
  const settle = (el: Element) => {
    if (stopped) return
    const left = (lastScroll.get(el) ?? 0) + SCROLLBAR_LINGER_MS - performance.now()
    if (left > 0) return void setTimeout(settle, left, el)
    lastScroll.delete(el)
    el.removeAttribute('data-scrolling')
  }
  const onScroll = (event: Event) => {
    const el = event.target
    const now = performance.now()
    if (!(el instanceof Element)) return
    const dragged = pressed === el
    if (!dragged && (now - lastInput > USER_SCROLL_MS || (inputTarget && !el.contains(inputTarget)))) return
    if (!lastScroll.has(el)) {
      el.setAttribute('data-scrolling', '')
      setTimeout(settle, SCROLLBAR_LINGER_MS, el)
    }
    lastScroll.set(el, now)
  }

  // Document listeners capture, to see every element's events; window ones do not, so they hear only the window's own
  // focus and blur (a capture listener on window also gets every element's).
  const listeners: [EventTarget, string, (event: Event) => void][] = [
    [document, 'scroll', onScroll],
    [document, 'wheel', onInput],
    [document, 'touchmove', onInput],
    [document, 'keydown', onInput],
    [document, 'pointerdown', onPointer],
    [document, 'pointerup', onPointer],
    [document, 'pointercancel', onPointer],
    [document, 'pointermove', onPointer],
    [window, 'blur', onPointer],
    [window, 'focus', measure],
  ]
  for (const [target, type, fn] of listeners) {
    target.addEventListener(type, fn, { capture: target === document, passive: true })
  }
  measure()
  return () => {
    stopped = true
    for (const [target, type, fn] of listeners) target.removeEventListener(type, fn, { capture: target === document })
    for (const el of lastScroll.keys()) el.removeAttribute('data-scrolling')
    lastScroll.clear()
    delete root.dataset.scrollbars
  }
}
