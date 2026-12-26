import type { KeyboardEvent } from 'react'
import { listLineBreak, type ComposerMarkdown } from './composerMarkdown'

/** An input method (pinyin, kana) is composing: Enter confirms and the arrows pick its candidate, so those keys are its own. */
export const composing = (e: KeyboardEvent): boolean => e.nativeEvent.isComposing || e.keyCode === 229

export function continueList(box: HTMLTextAreaElement, markdown?: ComposerMarkdown): boolean {
  const { selectionStart: caret, selectionEnd, selectionDirection } = box
  if (caret !== selectionEnd) return false
  const edit = listLineBreak(box.value, caret, markdown)
  if (!edit) return false

  // Chromium applies these commands as undoable edits and fires input, keeping the draft in sync.
  if (edit.text) {
    if (!box.ownerDocument.execCommand('insertText', false, edit.text)) return false
    revealListItem(box)
    return true
  }
  box.setSelectionRange(edit.start, caret)
  if (box.ownerDocument.execCommand('delete')) return true
  box.setSelectionRange(caret, caret, selectionDirection)
  return false
}

// Chromium inserts the marker without scrolling to it. Its value ranges measure the
// caret even on wrapped lines, but aren't in TypeScript's DOM declarations yet.
export type TextareaGeometry = HTMLTextAreaElement & {
  createValueRange?(start: number, end: number): { getBoundingClientRect(): DOMRect; getClientRects?(): DOMRectList; disconnect(): void }
}

function revealListItem(box: TextareaGeometry) {
  const overflow = box.scrollHeight - box.clientHeight
  if (overflow <= 0) return
  const at = box.selectionEnd
  if (at === box.value.length) {
    box.scrollTop = overflow
    return
  }

  // Text follows the edit. Reveal just the new line, keeping the surrounding draft in view.
  const range = box.createValueRange?.(at, at)
  if (!range) return
  const caret = range.getBoundingClientRect()
  range.disconnect()
  const bounds = box.getBoundingClientRect()
  const style = getComputedStyle(box)
  const inset = parseFloat(style.paddingTop) + (parseFloat(style.lineHeight) - caret.height) / 2
  if (caret.bottom + inset > bounds.bottom) box.scrollTop += caret.bottom + inset - bounds.bottom
  else if (caret.top - inset < bounds.top) box.scrollTop += caret.top - inset - bounds.top
}
