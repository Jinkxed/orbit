import type { KeyboardEvent } from 'react'

/** An input method (pinyin, kana) is composing: Enter confirms and the arrows pick its candidate, so those keys are its own. */
export const composing = (e: KeyboardEvent): boolean => e.nativeEvent.isComposing || e.keyCode === 229
