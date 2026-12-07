import { useLayoutEffect, useRef } from 'react'

/**
 * Puts text in a box with the caret at a given place: the returned `show(el, value, at)` sets the text through `setText`
 * and places the caret once it renders, before the next key can arrive (so held keys keep going). The same text renders
 * nothing new, so then the caret is placed at once.
 */
export function useCaretAfter(setText: (text: string) => void) {
  const caret = useRef<{ el: HTMLTextAreaElement; at: number } | null>(null)
  useLayoutEffect(() => {
    if (!caret.current) return
    caret.current.el.setSelectionRange(caret.current.at, caret.current.at)
    caret.current = null
  })
  return (el: HTMLTextAreaElement, value: string, at: number) => {
    if (value === el.value) return el.setSelectionRange(at, at)
    caret.current = { el, at }
    setText(value)
  }
}
