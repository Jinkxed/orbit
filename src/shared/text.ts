import { cap } from './untrusted'

/** `n` with the word for one or many: "1 file", "3 files". */
export const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** The non-empty parts as paragraphs: joined by a blank line, empty parts left out. */
export const joinParagraphs = (...parts: string[]): string => parts.filter(Boolean).join('\n\n')

/** The text with its first letter in capitals. */
export const capitalize = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

/** `s` as a regular expression that matches it literally. */
export const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The last segment of a path, split on either slash. */
export const basename = (path: string): string => path.split(/[\\/]/).pop() ?? path

/** A tool target (and the like) is shown on one line of at most this many characters. */
export const TOOL_SUMMARY_MAX = 200

/** Text as one line (whitespace collapsed), cut to `max` characters (code points) with an ellipsis; empty when none. */
export function oneLine(text: string | null, max = TOOL_SUMMARY_MAX): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim()
  return Array.from(flat).length <= max ? flat : cap(flat, max - 1)
}

/** A short line of text (a job's name, a step's text) is at most this many characters. */
export const TEXT_LINE_MAX = 120

/** Text as a short line: oneLine within TEXT_LINE_MAX characters; null when it is not text or is empty. */
export const textLine = (text: unknown): string | null => (typeof text === 'string' && oneLine(text, TEXT_LINE_MAX)) || null

/** A search query as its words: every one must match, anywhere, for a result. The goal index and session search share it. */
export const searchTerms = (query: string): string[] => query.split(/\s+/).filter(Boolean)
