/**
 * A small Markdown reader for an agent's messages: the GitHub-flavoured subset Claude and Codex write (headings,
 * paragraphs, bullet and numbered lists, block quotes, fenced code, tables, rules; bold, italic, strikethrough, code
 * spans, links), plus the one piece of HTML they write, a `<details>` block with its `<summary>`. It yields a tree the
 * thread view renders as React elements, so no HTML in a message is ever run: every other tag shows as its text.
 * Hand-written on purpose: Orbit takes no Markdown dependency, and this subset is what the two agents produce.
 */
import { basename } from './text'
import { httpUrl, linkKind } from './urls'

export type Inline =
  | { t: 'text'; v: string }
  /** `title`: a Codex file citation's full path inside a link's label, shown on hover; its `v` is the file's name. */
  | { t: 'code'; v: string; title?: string }
  | { t: 'strong' | 'em' | 'del'; c: Inline[] }
  | { t: 'link'; href: string; c: Inline[] }
  /** `![alt](src)`: the thread shows a local image (isLocalImageHref) as a thumbnail, any other as a link to it. */
  | { t: 'image'; src: string; alt: string }
  | { t: 'br' }

export type Align = 'left' | 'center' | 'right' | null

export type Block =
  | { t: 'p'; c: Inline[] }
  | { t: 'h'; level: number; c: Inline[] }
  | { t: 'code'; lang: string; v: string }
  | { t: 'list'; ordered: boolean; start: number; items: Block[][] }
  | { t: 'quote'; c: Block[] }
  | { t: 'hr' }
  | { t: 'table'; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  /** A `<details>` block: its `<summary>` line (empty without one), its body (Markdown), and whether it starts open. */
  | { t: 'details'; open: boolean; summary: Inline[]; c: Block[] }

const FENCE_MARK_RE = /^ {0,3}(`{3,}|~{3,})/

/** A whole fenced code block, its fences included; an unclosed one runs to the end of the text. */
export const FENCED_BLOCK = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^`~\S]*(?:\n|$)|$(?![\s\S]))/gm
/** Read the marker and info string separately so an invalid suffix cannot backtrack over both. */
export function fenceOf(line: string) {
  const prefix = FENCE_MARK_RE.exec(line)
  if (!prefix || line.includes('`', prefix[0].length)) return null
  const info = line.slice(prefix[0].length).trimStart()
  return { mark: prefix[1]!, lang: /^\S*/.exec(info)![0] }
}

export const HEADING_RE = /^ {0,3}(#{1,6})(?=\s|$)/
// Strip closing hashes separately. Matching two optional whitespace suffixes can backtrack
// over every pair of spaces in the middle of a long heading.
function headingOf(line: string) {
  const match = HEADING_RE.exec(line)
  if (!match) return null
  const title = line.slice(match[0].length).trim().replace(/\s#+$/, '').trimEnd()
  return /[\u2028\u2029]/.test(title) ? null : { level: match[1]!.length, title }
}
export const RULE_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/
export const QUOTE_RE = /^ {0,3}> ?/
const ITEM_PREFIX_RE = /^( {0,3})([-*+]|\d{1,9}[.)])(?:\s+|$)/
interface ListItem {
  marker: string
  indent: number
  text: string
}

export function listItemOf(line: string): ListItem | null {
  const prefix = ITEM_PREFIX_RE.exec(line)
  if (!prefix) return null
  // Check the item text after consuming separator whitespace, without retrying shorter separators on failure.
  const text = line.slice(prefix[0].length)
  if (/[\r\n\u2028\u2029]/.test(text)) return null
  // Orbit allows continuations and sublists two spaces deeper than the marker.
  return { marker: prefix[2]!, indent: prefix[1]!.length + 2, text }
}
/** A table's delimiter row: dashes between pipes, with at least one pipe. */
const DELIMITER_RE = /^(?=[^|]*\|)\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/
const BLANK_RE = /^\s*$/
/**
 * A Codex app directive alone on its line (`::browser-complete{title="Opened draft in Chrome"}`), which the Codex app
 * draws as its own element rather than text.
 */
const DIRECTIVE_RE = /^\s*::[\w-]+\{(.*)\}\s*$/
/**
 * A `<details>` opening tag at a line's start, bare or `open` (no other attribute), alone or followed by its
 * `<summary>`, and the rest of its line. A sentence that starts with the tag opens nothing.
 */
const DETAILS_RE = /^ {0,3}<details(\s+open(?:=(?:""|''|"open"|'open'))?)?\s*>(\s*(?:<summary>.*)?)$/i
/** A `</details>` on a line of its own, indented as an opening tag may be. */
const DETAILS_CLOSE_RE = /^ {0,3}<\/details>\s*$/i
/** A `</details>` ending a one-line block's opening line. */
const DETAILS_END_RE = /<\/details>\s*$/i
/** A `<summary>` (on one line or over several), and what follows it on its last line. */
const SUMMARY_RE = /^\s*<summary>([\s\S]*?)<\/summary>(.*)$/i
/** Lines that open a block and so end a paragraph (a `<details>` tag, opening or closing, as in CommonMark). */
const BLOCK_STARTS = [RULE_RE, QUOTE_RE, DIRECTIVE_RE, DETAILS_RE, DETAILS_CLOSE_RE]
/** How deep `<details>` blocks nest; an opening tag deeper still reads as text, and so does the closing tag it pairs with. */
const MAX_DETAILS_DEPTH = 16
/** How many lines a `<summary>` may run over; GitHub's own form takes three. */
const MAX_SUMMARY_LINES = 8

/** A message's Markdown as blocks. */
export function parseMarkdown(source: string, maxDepth = Infinity): Block[] {
  return parseBlocks(source.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'), 0, maxDepth)
}

/** A nearby block boundary for a bounded excerpt, or the current fence when the cut stays inside it. */
export function markdownTailBoundary(source: string, cutoff: number, limit: number): { start: number; fence?: string } {
  let fence: string | undefined
  let continuation: string | undefined
  let startsBlock = true
  for (const line of source.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    const index = line.index
    if (index > limit) break
    const content = line[0].trimEnd()
    if (index <= cutoff && index + line[0].length > cutoff) continuation = fence
    if (fence) {
      if (isClosingFence(content, fence)) {
        fence = undefined
        startsBlock = true
      }
      continue
    }
    if (BLANK_RE.test(content)) {
      startsBlock = true
      continue
    }
    const marker = fenceOf(content)?.mark
    if (index >= cutoff && (startsBlock || marker || headingOf(content))) return { start: index }
    fence = marker
    startsBlock = false
  }
  return { start: cutoff, fence: continuation }
}

/** A `<details>` block still open: what it will hold starts at `out[at]`; `written` is its tag as written. */
interface OpenDetails {
  open: boolean
  summary: Inline[]
  written: string[]
  at: number
}

/**
 * Lines as blocks. A `<details>` tag is read in the same walk as every other block, so it pairs with the `</details>`
 * at its own level (a list item's or a quote's tags pair inside it) in one pass: the opening tag starts collecting the
 * blocks after it, the closing tag folds them into a details block, and a tag that never closes (a reply still
 * streaming, or one that forgot to) reads as text with the blocks after it, rather than hiding the rest of the message.
 * Every caller hands it lines of its own, which a summary's line is rewritten in.
 */
function parseBlocks(lines: string[], detailsDepth: number, maxDepth: number): Block[] {
  const out: Block[] = []
  const opened: OpenDetails[] = []
  /** Opening tags past the depth cap, read as text: as many closing tags read as text too. */
  let skipped = 0
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (BLANK_RE.test(line)) {
      i++
      continue
    }

    const level = detailsDepth + opened.length
    const remainingDepth = maxDepth - opened.length
    let tag = DETAILS_RE.exec(line)
    if (tag && (level >= MAX_DETAILS_DEPTH || remainingDepth <= 0)) {
      skipped++
      tag = null
    }
    if (tag) {
      const rest = tag[2]!
      const oneLine = rest.replace(DETAILS_END_RE, '')
      if (oneLine !== rest) {
        const { summary, tail } = readSummary([oneLine], 0, oneLine)
        const c = BLANK_RE.test(tail) ? [] : parseBlocks([tail], level + 1, remainingDepth - 1)
        out.push({ t: 'details', open: Boolean(tag[1]), summary, c })
        i++
        continue
      }
      const { summary, end, tail } = readSummary(lines, i, rest)
      const last = lines[end]!
      opened.push({ open: Boolean(tag[1]), summary, written: [...lines.slice(i, end), last.slice(0, last.length - tail.length)], at: out.length })
      // What follows the summary on its line is the body's first line.
      lines[end] = tail
      i = end
      continue
    }

    if (DETAILS_CLOSE_RE.test(line)) {
      if (skipped > 0) skipped--
      else if (opened.length > 0) {
        const { open, summary, at } = opened.pop()!
        out.push({ t: 'details', open, summary, c: out.splice(at) })
        i++
        continue
      }
    }

    const fence = fenceOf(line)
    if (fence) {
      const body: string[] = []
      i++
      while (i < lines.length && !isClosingFence(lines[i]!, fence.mark)) body.push(lines[i++]!)
      i++ // the closing fence, or past the end when it never closes
      out.push({ t: 'code', lang: fence.lang, v: body.join('\n') })
      continue
    }

    const heading = headingOf(line)
    if (heading) {
      out.push({ t: 'h', level: heading.level, c: parseInline(heading.title) })
      i++
      continue
    }

    if (RULE_RE.test(line)) {
      out.push({ t: 'hr' })
      i++
      continue
    }

    if (remainingDepth > 0 && QUOTE_RE.test(line)) {
      const body: string[] = []
      while (i < lines.length && QUOTE_RE.test(lines[i]!)) body.push(lines[i++]!.replace(QUOTE_RE, ''))
      out.push({ t: 'quote', c: parseBlocks(body, 0, remainingDepth - 1) })
      continue
    }

    const directive = DIRECTIVE_RE.exec(line)
    if (directive) {
      // Its title and body (a review comment's finding), when it has them, read as lines of the message; the rest of its
      // markup never shows.
      const a = attributesOf(directive[1]!)
      for (const v of [a.title, a.body]) if (v?.trim()) out.push({ t: 'p', c: parseInline(v.replace(/\\n/g, '\n').trim()) })
      i++
      continue
    }

    const item = remainingDepth > 0 ? listItemOf(line) : null
    if (item) {
      i = parseList(lines, i, out, remainingDepth - 1, item)
      continue
    }

    if (line.includes('|') && DELIMITER_RE.test(lines[i + 1] ?? '')) {
      i = parseTable(lines, i, out)
      continue
    }

    const para: string[] = []
    while (i < lines.length && !BLANK_RE.test(lines[i]!) && (para.length === 0 || !startsBlock(lines, i))) para.push(lines[i++]!)
    out.push(paragraph(para))
  }
  // A tag still open reads as its text, in front of what it would have held; the innermost first, so each still finds
  // its place.
  for (let d = opened.pop(); d; d = opened.pop()) out.splice(d.at, 0, paragraph(d.written))
  return out
}

const paragraph = (lines: string[]): Block => ({ t: 'p', c: parseInline(lines.map((l) => l.trim()).join('\n')) })

export function isClosingFence(line: string, mark: string): boolean {
  const trimmed = line.trim()
  return trimmed.length >= mark.length && trimmed[0] === mark[0] && /^(`+|~+)$/.test(trimmed)
}

/** Whether line i opens a block that ends a paragraph. */
function startsBlock(lines: string[], i: number): boolean {
  const line = lines[i]!
  return startsNonHeadingBlock(line) || headingOf(line) !== null
}

export function startsNonHeadingBlock(line: string): boolean {
  return BLOCK_STARTS.some((re) => re.test(line)) || fenceOf(line) !== null || listItemOf(line) !== null
}

/** One list from line i, its items parsed as blocks; returns the line after it. */
function parseList(lines: string[], i: number, out: Block[], maxDepth: number, item: ListItem): number {
  const ordered = /\d/.test(item.marker)
  const start = ordered ? Number.parseInt(item.marker, 10) : 1
  const items: Block[][] = []
  let current: ListItem | null = item
  while (current && /\d/.test(current.marker) === ordered) {
    const { indent, text } = current
    const body = [text]
    i++
    while (i < lines.length) {
      const next = lines[i]!
      if (BLANK_RE.test(next)) {
        // A blank line keeps the item open only when an indented line follows it.
        const after = lines[i + 1]
        if (after === undefined || leadingWhitespace(after) < indent) break
        body.push('')
        i++
        continue
      }
      if (leadingWhitespace(next) >= indent) body.push(next.slice(indent))
      else if (!startsBlock(lines, i) && body.length > 0 && !BLANK_RE.test(body.at(-1)!)) body.push(next.trim()) // a lazy continuation
      else break
      i++
    }
    items.push(parseBlocks(body, 0, maxDepth))
    // A blank line between items keeps the list going.
    if (i < lines.length && BLANK_RE.test(lines[i]!) && i + 1 < lines.length && listItemOf(lines[i + 1]!)) i++
    current = i < lines.length ? listItemOf(lines[i]!) : null
  }
  out.push({ t: 'list', ordered, start, items })
  return i
}

/**
 * The summary of a block whose tag is at line i, `rest` following the tag there: a `<summary>` starting `rest`, or the
 * next line with words when `rest` has none, and closing within a few lines and before a blank one. Its words, the line
 * it ends on (i when it has none), and what follows it there.
 */
function readSummary(lines: string[], i: number, rest: string): { summary: Inline[]; end: number; tail: string } {
  const text = (k: number) => (k === i ? rest : lines[k]!)
  const none = { summary: [], end: i, tail: rest }
  let first = i
  if (BLANK_RE.test(rest)) {
    do first++
    while (first < lines.length && BLANK_RE.test(lines[first]!))
  }
  if (first >= lines.length || !/^\s*<summary>/i.test(text(first))) return none
  const stop = Math.min(lines.length, first + MAX_SUMMARY_LINES)
  let last = first
  while (last < stop && !BLANK_RE.test(text(last)) && !/<\/summary>/i.test(text(last))) last++
  if (last >= stop || BLANK_RE.test(text(last))) return none
  const m = SUMMARY_RE.exec([text(first), ...lines.slice(first + 1, last + 1)].join('\n'))!
  return { summary: parseInline(m[1]!.trim()), end: last, tail: m[2]! }
}

export const leadingWhitespace = (line: string): number => line.length - line.trimStart().length

/** A table from its header row at line i; returns the line after it. */
function parseTable(lines: string[], i: number, out: Block[]): number {
  const head = cells(lines[i]!)
  const align = cells(lines[i + 1]!).map((c): Align => {
    const l = c.startsWith(':')
    const r = c.endsWith(':')
    return l && r ? 'center' : r ? 'right' : l ? 'left' : null
  })
  i += 2
  const rows: Inline[][][] = []
  while (i < lines.length && lines[i]!.includes('|') && !BLANK_RE.test(lines[i]!)) {
    const row = cells(lines[i++]!)
    rows.push(head.map((_, k) => parseInline(row[k] ?? '')))
  }
  out.push({ t: 'table', align: head.map((_, k) => align[k] ?? null), head: head.map((h) => parseInline(h)), rows })
  return i
}

/** A table row's cells, trimmed; an escaped pipe stays in its cell. */
function cells(row: string): string[] {
  let s = row.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'))
}

/**
 * A web, `file:` or `orbit:` URL from the sticky position it is matched at; main decides what a `file:` one opens
 * (openLink), and an `orbit:` one must name a supported destination (linkKind). A new scheme here also needs its
 * first letters in URL_START and its colon in parseInline's check.
 */
const URL_SOURCE = String.raw`(?:https?|file|orbit):\/\/[^\s<>]+`
const URL_AT = new RegExp(URL_SOURCE, 'iy')
const AUTOLINK_AT = new RegExp(`<(${URL_SOURCE})>`, 'iy')
/** The letters a bare URL_AT URL starts with. */
const URL_START = 'hHfFoO'
const ESCAPABLE = '\\`*_{}[]()#+-.!|~<>'
/** The characters where inline syntax can start; everything else is plain text. */
const SPECIAL = new Set(['\\', '\n', '`', '<', '!', '[', ...URL_START, '~', '*', '_', ':'])
/** A Codex file citation: `:codex-file-citation{` then `key="value"` attributes (`\"` is a quote), then `}`. */
const FILE_CITATION_AT = /:codex-file-citation\{((?:\s*[\w-]+="(?:[^"\\]|\\.)*")*)\s*\}/y
const ATTRIBUTE_RE = /([\w-]+)="((?:[^"\\]|\\.)*)"/g

/** The regex's match at exactly i, or null. */
function matchAt(re: RegExp, s: string, i: number): RegExpExecArray | null {
  re.lastIndex = i
  return re.exec(s)
}

/** The backtick run at i and where its closing run starts (-1 when it never closes). */
function codeSpan(s: string, i: number): { run: number; close: number } {
  let j = i
  while (s[j] === '`') j++
  const run = j - i
  return { run, close: s.indexOf('`'.repeat(run), j) }
}

const urlLink = (href: string): Inline => ({ t: 'link', href, c: [{ t: 'text', v: href }] })
const isOrbitLink = (href: string): boolean => {
  const kind = linkKind(href)
  return kind === 'session' || kind === 'orbit-object'
}

/** Keep unrecognized Orbit URLs in the text. */
const linksTo = (href: string): boolean => !/^orbit:/i.test(href) || isOrbitLink(href)

/** A directive's quoted `key="value"` attributes (`\"` is a quote); an unquoted one (`start=10`) is skipped. */
const attributesOf = (attributes: string): Record<string, string | undefined> =>
  Object.fromEntries([...attributes.matchAll(ATTRIBUTE_RE)].map((m) => [m[1]!, m[2]!.replace(/\\"/g, '"')]))

/**
 * A file citation from its attributes: its path, and its label (the path's last segment, then any sheet and range; a
 * web page's host, since a URL's last segment is no name).
 */
function citedFile(attributes: string): { path: string; label: string } | null {
  const a = attributesOf(attributes)
  const path = a.path?.trim()
  if (!path) return null
  const name = httpUrl(path)?.hostname || basename(path.replace(/[\\/]+$/, '')) || path
  const where = [a.sheet, a.range].filter(Boolean).join(' ')
  return { path, label: where ? `${name} · ${where}` : name }
}

/** Offsets cover the whole link token in the original inline source. Only explicit links have a label. */
type InlineLinkVisitor = (start: number, end: number, href: string, label?: Inline[]) => void
type InlineCodeVisitor = (start: number, end?: number) => void

/**
 * Inline Markdown as a tree. A newline inside a paragraph is a soft break (a space), two spaces or a backslash before
 * it a hard one. Inside a link's label (`inLink`) nothing becomes a link again, so links never nest.
 */
export function parseInline(s: string, inLink = false, onLink?: InlineLinkVisitor, onCode?: InlineCodeVisitor): Inline[] {
  return readInline(s, inLink, onLink, 0, onCode)
}

function readInline(s: string, inLink: boolean, onLink: InlineLinkVisitor | undefined, offset: number, onCode?: InlineCodeVisitor): Inline[] {
  const out: Inline[] = []
  let text = ''
  let runStart = 0
  /** Delimiters known to have no close from a position on, so a stray `*` scans the rest only once. */
  const unclosed = new Map<string, number>()
  const flush = (to: number) => {
    text += s.slice(runStart, to)
    if (text) out.push({ t: 'text', v: text })
    text = ''
  }
  const push = (node: Inline, from: number, next: number, explicit = false) => {
    flush(from)
    out.push(node)
    if (onLink && node.t === 'link') onLink(offset + from, offset + next, node.href, explicit ? node.c : undefined)
    runStart = next
    return next
  }
  /** The closing delimiter for mark after `from`, remembering a miss. */
  const close = (from: number, mark: string): number => {
    const known = unclosed.get(mark)
    if (known !== undefined && known <= from) return -1
    const end = closing(s, from, mark)
    if (end === -1) unclosed.set(mark, from)
    return end
  }

  let i = 0
  while (i < s.length) {
    const ch = s[i]!
    if (!SPECIAL.has(ch)) {
      i++
      continue
    }

    if (ch === '\\' && i + 1 < s.length) {
      if (s[i + 1] === '\n') {
        i = push({ t: 'br' }, i, i + 2)
        continue
      }
      if (ESCAPABLE.includes(s[i + 1]!)) {
        text += s.slice(runStart, i) + s[i + 1]
        i = runStart = i + 2
        continue
      }
    }

    if (ch === '\n') {
      text += s.slice(runStart, i)
      runStart = i + 1
      if (text.endsWith('  ')) {
        text = text.trimEnd()
        i = push({ t: 'br' }, i + 1, i + 1)
      } else {
        text = text.trimEnd() + ' '
        i++
      }
      continue
    }

    if (ch === '`') {
      const { run, close: end } = codeSpan(s, i)
      onCode?.(offset + i, end === -1 ? undefined : offset + end + run)
      if (end !== -1) {
        let v = s.slice(i + run, end).replace(/\n/g, ' ')
        if (v.length > 1 && v.startsWith(' ') && v.endsWith(' ') && v.trim()) v = v.slice(1, -1)
        // Agents also quote Orbit links in inline code.
        i = push(!inLink && /^orbit:/i.test(v.trimStart()) && isOrbitLink(v) ? urlLink(v.trim()) : { t: 'code', v }, i, end + run)
        continue
      }
      i += run
      continue
    }

    if (ch === '<' && !inLink) {
      const auto = matchAt(AUTOLINK_AT, s, i)
      if (auto && linksTo(auto[1]!)) {
        i = push(urlLink(auto[1]!), i, i + auto[0].length)
        continue
      }
    }

    if (ch === ':') {
      const citation = matchAt(FILE_CITATION_AT, s, i)
      const file = citation && citedFile(citation[1]!)
      if (file) {
        // A cited file or page opens like any link; inside a link's label it is the name alone.
        const name: Inline = { t: 'code', v: file.label }
        i = push(inLink ? { ...name, title: file.path } : { t: 'link', href: file.path, c: [name] }, i, i + citation[0].length)
        continue
      }
    }

    if (ch === '!' && s[i + 1] === '[' && !inLink) {
      const image = readLink(s, i + 1)
      if (image) {
        i = push({ t: 'image', src: image.href, alt: image.label.trim() }, i, image.end)
        continue
      }
    }

    if (ch === '[' && !inLink) {
      const link = readLink(s, i)
      if (link) {
        i = push({ t: 'link', href: link.href, c: parseInline(link.label, true) }, i, link.end, true)
        continue
      }
    }

    // The scheme's colon (`http:`, `file:`, `https:`, `orbit:`) first: most words starting with an h or f end the test there.
    if (URL_START.includes(ch) && (s[i + 4] === ':' || s[i + 5] === ':') && !inLink && !/[\w/]/.test(s[i - 1] ?? '')) {
      const url = matchAt(URL_AT, s, i)
      const href = url && trimUrl(url[0])
      if (href && linksTo(href)) {
        i = push(urlLink(href), i, i + href.length)
        continue
      }
    }

    if (ch === '~' && s[i + 1] === '~') {
      const end = close(i + 2, '~~')
      if (end !== -1) {
        i = push({ t: 'del', c: readInline(s.slice(i + 2, end), inLink, onLink, offset + i + 2, onCode) }, i, end + 2)
        continue
      }
    }

    if (ch === '*' || ch === '_') {
      const double = s[i + 1] === ch
      const mark = double ? ch + ch : ch
      const open = i + mark.length
      // Underscores inside a word (snake_case) are not emphasis.
      const wordUnderscore = ch === '_' && /\w/.test(s[i - 1] ?? '')
      if (!wordUnderscore && open < s.length && !/\s/.test(s[open]!)) {
        const end = close(open, mark)
        if (end !== -1 && !(ch === '_' && /\w/.test(s[end + mark.length] ?? ''))) {
          i = push({ t: double ? 'strong' : 'em', c: readInline(s.slice(open, end), inLink, onLink, offset + open, onCode) }, i, end + mark.length)
          continue
        }
      }
      i += mark.length
      continue
    }

    i++
  }
  flush(s.length)
  return out
}

/**
 * Where a closing delimiter is: the first `mark` from `from` with no space before it, skipping code spans; a single
 * `*` or `_` skips doubled ones. -1 when there is none.
 */
function closing(s: string, from: number, mark: string): number {
  for (let j = from + 1; j <= s.length - mark.length; j++) {
    if (s[j] === '`') {
      const span = codeSpan(s, j)
      if (span.close !== -1) {
        j = span.close + span.run - 1
        continue
      }
    }
    if (s.startsWith(mark, j) && !/\s/.test(s[j - 1]!)) {
      if (mark.length === 1 && (s[j + 1] === mark || s[j - 1] === mark)) {
        j++
        continue
      }
      return j
    }
  }
  return -1
}

/** A `[label](href)` link at i: its label, href and the index after it; null when the text there is not one. */
function readLink(s: string, i: number): { label: string; href: string; end: number } | null {
  let depth = 0
  let j = i
  for (; j < s.length; j++) {
    if (s[j] === '\\') {
      j++
      continue
    }
    if (s[j] === '[') depth++
    else if (s[j] === ']' && --depth === 0) break
  }
  if (j >= s.length || s[j + 1] !== '(') return null
  let parens = 0
  let k = j + 1
  for (; k < s.length; k++) {
    if (s[k] === '(') parens++
    else if (s[k] === ')' && --parens === 0) break
    else if (s[k] === '\n') return null
  }
  if (k >= s.length) return null
  const target = s.slice(j + 2, k).trim()
  const href = (/^<([^>]*)>/.exec(target)?.[1] ?? target.split(/\s+/)[0] ?? '').trim()
  return { label: s.slice(i + 1, j), href, end: k + 1 }
}

const TRAILING_PUNCTUATION = '.,;:!?\'"*'

/** A bare URL without the punctuation that ends the sentence around it, or a closing paren it did not open. */
function trimUrl(url: string): string {
  let opens = 0
  let closes = 0
  for (const c of url) {
    if (c === '(') opens++
    else if (c === ')') closes++
  }
  let end = url.length
  while (end > 0) {
    const c = url[end - 1]!
    if (TRAILING_PUNCTUATION.includes(c) || ('”’»'.includes(c) && /^orbit:/i.test(url))) end--
    else if (c === ')' && closes > opens) {
      closes--
      end--
    } else break
  }
  return url.slice(0, end)
}

/**
 * Links a message opens (linkKind): a web link in the browser, a supported orbit:// link in Orbit and a local file, a
 * relative one only when the message has a folder to find it in. Another scheme (mailto:, an app's own) and an in-page
 * `#anchor` show as text.
 */
export const isOpenableHref = (href: string, hasFolder: boolean): boolean => {
  const kind = linkKind(href)
  return kind === 'web' || kind === 'session' || kind === 'orbit-object' || kind === 'file' || (kind === 'relative' && hasFolder)
}
