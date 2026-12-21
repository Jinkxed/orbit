import { isTextField } from './textField'

/**
 * Chromium can switch a clicked control or scroller to :focus-visible on Shift alone.
 * Keep focus for keyboard use. Capture across the whole window, including dialog portals.
 */
export function trackPointerFocus() {
  const mark = (event: MouseEvent) => {
    const active = document.activeElement
    if (!active || active === document.body || isTextField(active)) return
    // A click on a glyph or a line of text focuses its containing button or scroll region.
    if (event.target instanceof Node && active.contains(event.target)) {
      active.toggleAttribute('data-pointer-focus', event.detail > 0)
    }
  }
  const clear = (event: Event) => {
    if (event.target instanceof Element) event.target.removeAttribute('data-pointer-focus')
  }
  const key = (event: KeyboardEvent) => {
    if (event.key !== 'Shift' && !event.metaKey && !event.ctrlKey && !event.altKey) clear(event)
  }
  document.addEventListener('click', mark, true)
  document.addEventListener('keydown', key, true)
  document.addEventListener('blur', clear, true)
  return () => {
    document.removeEventListener('click', mark, true)
    document.removeEventListener('keydown', key, true)
    document.removeEventListener('blur', clear, true)
  }
}
