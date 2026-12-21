/**
 * Characters that make text run other than it reads: they show nothing, or change how the rest shows. Every control
 * and format character (direction marks and overrides, zero-width characters, astral tag characters), line and
 * paragraph separators, and the Hangul fillers that render blank. Newline and tab are kept apart (visible() keeps them).
 */
const INVISIBLE_CLASS = '[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\u115F\\u1160\\u3164\\uFFA0]'
const INVISIBLE = new RegExp(INVISIBLE_CLASS, 'gu')
/** One invisible character other than newline and tab: what visible() writes out. */
const HIDDEN = new RegExp(`(?![\\n\\t])${INVISIBLE_CLASS}`, 'u')

/**
 * Untrusted text shown exactly as it would run: every character kept, except that invisible ones are written out as
 * \u{…} so none can hide or reorder what is shown. Rendered as text, never as markup.
 */
export function visible(text: string): string {
  return text.replace(INVISIBLE, (c) => (c === '\n' || c === '\t' ? c : `\\u{${c.codePointAt(0)!.toString(16)}}`))
}

/** Whether text holds a character visible() would write out: what shows is not what would run. */
export const hasHidden = (text: string): boolean => HIDDEN.test(text)
