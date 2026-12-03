import { fireEvent } from '@testing-library/react'
import { vi } from 'vitest'

/**
 * What an element's design-system tooltip says on hover, or null when it has none: hovers it, reads the open tooltip,
 * and leaves it closed again. Hovering mounts and unmounts the tooltip, so never call it inside Testing Library's
 * `waitFor`: each try changes the DOM, which wakes `waitFor` for another try at once, and the loop never yields to the
 * timers that would end it. Wait with `pollUntil` instead.
 */
export function tooltipOf(el: Element): string | null {
  fireEvent.mouseEnter(el)
  const tip = document.querySelector('[role="tooltip"]')?.textContent ?? null
  fireEvent.mouseLeave(el)
  return tip
}

/** Retries `check` on an interval (never on DOM changes) until it passes or a second goes by: safe around `tooltipOf`. */
export const pollUntil = (check: () => void) => vi.waitFor(check, { timeout: 1000, interval: 20 })
