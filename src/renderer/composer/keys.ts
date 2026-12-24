import type { KeyboardEvent } from 'react'
import { listLineBreak } from './composerMarkdown'

/** An input method (pinyin, kana) is composing: Enter confirms and the arrows pick its candidate, so those keys are its own. */
export const composing = (e: KeyboardEvent): boolean => e.nativeEvent.isComposing || e.keyCode === 229

export function continueList(box: HTMLTextAreaElement): boolean {
  const { selectionStart: caret, selectionEnd, selectionDirection } = box
  if (caret !== selectionEnd) return false
  const edit = listLineBreak(box.value, caret)
  if (!edit) return false

  // Chromium applies these commands as undoable edits and fires input, keeping the draft in sync.
  if (edit.text) return box.ownerDocument.execCommand('insertText', false, edit.text)
  box.setSelectionRange(edit.start, caret)
  if (box.ownerDocument.execCommand('delete')) return true
  box.setSelectionRange(caret, caret, selectionDirection)
  return false
}
