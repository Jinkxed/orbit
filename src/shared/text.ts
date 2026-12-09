import { cap } from './untrusted'

/** `n` with the word for one or many: "1 file", "3 files". */
export const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** The non-empty parts as paragraphs: joined by a blank line, empty parts left out. */
export const joinParagraphs = (...parts: string[]): string => parts.filter(Boolean).join('\n\n')

/** The text with its first letter in capitals. */
export const capitalize = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

/** `s` as a regular expression that matches it literally. */
export const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The lines of `text` with anything on them, trimmed. A line a CLI redrew in place (a progress line, each frame after a
 * carriage return) is its last frame, as a terminal would show it.
 */
const filledLines = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => (l.split('\r').findLast((frame) => frame.trim()) ?? '').trim())
    .filter(Boolean)

/** The first line of `text` with anything on it, trimmed; null when none has. */
export const firstLine = (text: string): string | null => filledLines(text)[0] ?? null

/** The last line of `text` with anything on it, trimmed; null when none has. */
export const lastLine = (text: string): string | null => filledLines(text).at(-1) ?? null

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

/** A thinking headline is at most this many characters: a glance, not a paragraph. */
export const THOUGHT_MAX = 90

/**
 * What an agent's thinking is about, as one short headline: the bold heading it opens with when it has one (Codex's
 * reasoning summaries and Gemini's thoughts open with `**Checking the layout**`), else its first sentence of its
 * first line, without Markdown's emphasis and code marks, within THOUGHT_MAX characters. A sentence ends only where
 * the next one starts with a capital, so "e.g. the cache" stays whole; a code fence line is no headline. Null when it
 * says nothing.
 */
export function thoughtHeadline(text: unknown): string | null {
  if (typeof text !== 'string') return null
  const first = filledLines(text).find((l) => !l.startsWith('```'))
  if (!first) return null
  const heading = /^\*\*([^*]+)\*\*$/.exec(first)?.[1] ?? /^#{1,6}\s+(.+)$/.exec(first)?.[1]
  const line = heading ?? first.split(/(?<=[.!?])\s+(?=\p{Lu})/u)[0]!
  // Read no further than a headline can reach, so a long line never costs the mark regex more than that (it is lazy).
  return oneLine(unmarked(line.slice(0, 4 * THOUGHT_MAX)).replace(/[.:]+$/, ''), THOUGHT_MAX) || null
}

/**
 * A line without Markdown's paired marks: `**bold**`, `__bold__`, `` `code` ``, and `*emphasis*` or `_emphasis_` around
 * words. Lone marks are the agent's own words and stay: NODE_ENV, *.tsx.
 */
const unmarked = (line: string): string =>
  line
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|[\s(])(\*\*|__|\*|_)(?=\S)(.+?)(?<=\S)\2(?=$|[\s)]|[.,:;!?](?:\s|$))/g, '$1$3')

/** The headline (thoughtHeadline) of the newest of `texts` that has one, the newest last; null when none does. */
export const newestHeadline = (texts: readonly unknown[]): string | null => texts.map(thoughtHeadline).findLast((h) => h !== null) ?? null

/**
 * A bold heading that is a whole line of a thought (`**Checking the layout**`): a section's title. A bold label opening
 * a longer line (`**Note:** the cache is stale`) is that line's words, not a heading.
 */
export const THOUGHT_HEADING = /(?:^|\n)[ \t]*\*\*([^*\r\n]+)\*\*[ \t]*\r?(?=\n|$)/g

/** The headlines of a thought's sections (its line-opening bold headings), oldest first; none when it has no heading. */
export const sectionHeadlines = (text: string): string[] => [...text.matchAll(THOUGHT_HEADING)].flatMap((m) => headingHeadline(m) ?? [])

/** The headline of a THOUGHT_HEADING match: its heading's words. */
export const headingHeadline = (match: RegExpMatchArray): string | null => thoughtHeadline(`**${match[1]}**`)

/**
 * What a thought is about now: its newest section's headline when it has sections (a later section supersedes an
 * earlier one, as Codex's newest summary section does), else its headline (thoughtHeadline). Null when it says nothing.
 */
export const latestHeadline = (text: unknown): string | null =>
  typeof text === 'string' ? (sectionHeadlines(text).at(-1) ?? thoughtHeadline(text)) : null

/** A search query as its words: every one must match, anywhere, for a result (session search). */
export const searchTerms = (query: string): string[] => query.split(/\s+/).filter(Boolean)
