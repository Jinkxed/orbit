import { parseMarkdown } from '../thread/parseMarkdown'
import type { Block, Inline } from '../thread/parseMarkdown'

/** A spoken reply holds at most this many characters before the closing line, cut at a word boundary. */
export const SPOKEN_MAX = 300
/** How many sentences of a reply are spoken. */
export const SPOKEN_SENTENCES = 2
/** Said after a spoken reply when part of the answer was left out. */
export const REST_ON_SCREEN = 'The rest is on screen.'
/** Said when nothing of an answer can be spoken (it was all code or tables). */
export const ANSWER_ON_SCREEN = 'The answer is on screen.'

const ENDS_SENTENCE = /[.!?:;]["')\]]*$/
/** A task list item's box: `[ ]` or `[x]`. */
const TASK_BOX = /^\[[ xX]\]\s+/
/** Raw HTML the thread shows as text: comments and tags. */
const HTML = /<!--[\s\S]*?-->|<\/?[A-Za-z][^>]*>/g

/**
 * The short version of an answer that turn-by-turn voice speaks, read with the thread's own Markdown parser: code
 * blocks and tables left out, a heading or list item read as its own sentence, links as their text (bare URLs, images
 * and HTML left out), whitespace collapsed, then the first two sentences cut to about 300 characters at a word
 * boundary. "The rest is on screen." follows only when something was left out. Empty text gives ''.
 */
export function spokenSummary(markdown: string): string {
  if (!markdown.trim()) return ''
  const parts: string[] = []
  let cut = walk(parseMarkdown(markdown), false, parts)
  const text = parts.join(' ').replace(/\s+/g, ' ').trim()
  if (!text) return cut ? ANSWER_ON_SCREEN : ''

  let spoken = joinSentences(text, SPOKEN_SENTENCES)
  if (spoken.length < text.length) cut = true
  if (spoken.length > SPOKEN_MAX) {
    cut = true
    const room = spoken.slice(0, SPOKEN_MAX + 1)
    const space = room.lastIndexOf(' ')
    spoken = (space > 0 ? room.slice(0, space) : spoken.slice(0, SPOKEN_MAX)).replace(/[\s,;:(\-]+$/, '')
  }
  if (!cut) return spoken
  return `${ENDS_SENTENCE.test(spoken) ? spoken : `${spoken}.`} ${REST_ON_SCREEN}`
}

/**
 * The speakable text of blocks into `out`; true when something was left out (code, a table, a collapsible block's
 * body). A paragraph inside a list item (`inItem`) reads as a sentence, like a heading.
 */
function walk(blocks: Block[], inItem: boolean, out: string[]): boolean {
  let cut = false
  for (const block of blocks) {
    if (block.t === 'code' || block.t === 'table') cut = true
    else if (block.t === 'h') out.push(sentence(inlineText(block.c)))
    else if (block.t === 'p') out.push(inItem ? sentence(inlineText(block.c).replace(TASK_BOX, '')) : inlineText(block.c))
    else if (block.t === 'quote') cut = walk(block.c, inItem, out) || cut
    else if (block.t === 'list') for (const item of block.items) cut = walk(item, true, out) || cut
    // A collapsible block reads as its summary line, when it has one, then its body when it shows open; a folded body
    // stays on screen.
    else if (block.t === 'details') {
      out.push(sentence(inlineText(block.summary)))
      if (block.open) cut = walk(block.c, inItem, out) || cut
      else if (block.c.length > 0) cut = true
    }
  }
  return cut
}

/** Inline nodes as their words: links as their text, while bare URLs, images and HTML say nothing. */
function inlineText(nodes: Inline[]): string {
  let text = ''
  for (const node of nodes) {
    if (node.t === 'text') text += node.v.replace(HTML, ' ')
    else if (node.t === 'code') text += node.v
    else if (node.t === 'br') text += ' '
    else if (node.t !== 'link') text += inlineText(node.c)
    // An image is a link with a `!` before it.
    else if (text.endsWith('!')) text = text.slice(0, -1)
    else if (!isBareUrl(node)) text += inlineText(node.c)
  }
  return text
}

const isBareUrl = (link: Extract<Inline, { t: 'link' }>): boolean =>
  link.c.length === 1 && link.c[0]!.t === 'text' && link.c[0]!.v === link.href

/** A line that stands alone, ending as a sentence when it does not already. */
function sentence(line: string): string {
  const trimmed = line.trim()
  return !trimmed || ENDS_SENTENCE.test(trimmed) ? trimmed : `${trimmed}.`
}

/** The text up to the end of its `n`th sentence (a `.`, `!` or `?` followed by a space or the end), or all of it. */
function joinSentences(text: string, n: number): string {
  const end = /[.!?]+["')\]]*(?=\s|$)/g
  let found = 0
  for (let m = end.exec(text); m; m = end.exec(text)) {
    if (++found === n) return text.slice(0, m.index + m[0].length)
  }
  return text
}
