import type { KeyboardEvent } from 'react'

/**
 * A tablist's keydown that moves focus only, never the selection: Arrow Left and Right step between its tabs, wrapping,
 * Home and End go to the first and last. Keys pressed off a tab are left alone.
 */
export function rovingFocus(e: KeyboardEvent<HTMLElement>): void {
  const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'))
  const at = tabs.indexOf(document.activeElement as HTMLElement)
  if (at === -1) return
  const n = tabs.length
  const next =
    e.key === 'ArrowRight' ? (at + 1) % n
    : e.key === 'ArrowLeft' ? (at - 1 + n) % n
    : e.key === 'Home' ? 0
    : e.key === 'End' ? n - 1
    : -1
  if (next === -1) return
  e.preventDefault()
  tabs[next]?.focus()
}
