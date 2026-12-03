import { useRef, useState } from 'react'
import type { ChangeEvent, KeyboardEvent } from 'react'

/**
 * Text edited in place: begin() opens the field on `value`; Enter or leaving the field saves the trimmed text when it is
 * not empty and has changed, Escape cancels. The first of Enter, Escape or blur ends it, so a blur after Enter saves
 * nothing twice. onEnd runs each time the field closes, saved or not.
 */
export function useInlineEdit(value: string, onSave: (text: string) => void, onEnd?: () => void) {
  const [draft, setDraft] = useState<string | null>(null)
  // Set while the field is open.
  const editing = useRef(false)
  const begin = () => {
    editing.current = true
    setDraft(value)
  }
  const finish = (save: boolean) => {
    if (!editing.current) return
    editing.current = false
    const text = (draft ?? '').trim()
    setDraft(null)
    onEnd?.()
    if (save && text && text !== value) onSave(text)
  }
  return {
    /** The field is open. */
    editing: draft !== null,
    begin,
    /** The field's value and handlers. */
    inputProps: {
      value: draft ?? '',
      autoFocus: true,
      onChange: (e: ChangeEvent<HTMLInputElement>) => setDraft(e.target.value),
      onBlur: () => finish(true),
      onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') finish(true)
        if (e.key === 'Escape') {
          e.stopPropagation()
          finish(false)
        }
      },
    },
  }
}
