import { HEADING_RE, QUOTE_RE, RULE_RE, fenceOf, isClosingFence, leadingWhitespace, listItemOf, parseInline, startsNonHeadingBlock, type Inline } from '../../shared/parseMarkdown'
import { desktopTarget } from '../../shared/orbitLinks'

type BlockKind = 'code' | 'quote' | 'heading' | 'rule'
interface Run {
  kind: BlockKind | undefined
  text: string
}

/** The full link token, with UTF-16 offsets relative to the original line. */
export interface DraftLink {
  start: number
  end: number
  href: string
  label?: string
  continued?: boolean
}

interface Decoration extends Run {
  id: number
  joins: boolean
  links?: DraftLink[]
}

function plainLabel(nodes: Inline[]): string {
  return nodes.map((node) => {
    if ('v' in node) return node.v
    if ('c' in node) return plainLabel(node.c)
    return node.t === 'image' ? node.alt : ' '
  }).join('')
}

interface InlineContinuation {
  link?: Pick<DraftLink, 'href' | 'label'>
  lines: number
  end: number
}

function sameInline(a: InlineContinuation | undefined, b: InlineContinuation | undefined) {
  return a?.lines === b?.lines && a?.end === b?.end && a?.link?.href === b?.link?.href && a?.link?.label === b?.link?.label
}

/** A span can continue at the same quote depth, but never past a block boundary. */
function paragraph(line: string) {
  let depth = 0
  const list = listItemOf(line)
  if (list) line = list.text
  for (let quote = QUOTE_RE.exec(line); quote; quote = QUOTE_RE.exec(line)) {
    depth++
    line = line.slice(quote[0].length)
  }
  const heading = HEADING_RE.test(line)
  return { depth, heading, indent: list?.indent ?? 0, boundary: !!list || !line.trim() || heading || startsNonHeadingBlock(line) }
}

/** Only an unmatched opener needs a look ahead. Keep offsets relative to each source line. */
function continuedSpan(source: string, start: number, next: number, lastClose: number, opener: string) {
  const context = paragraph(opener)
  if (context.heading) return
  let offset: number | null = next
  const starts: number[] = []
  let end = start
  while (offset !== null && offset <= lastClose) {
    const row = sourceLine(source, offset)
    const current = paragraph(row.text.slice(Math.min(context.indent, leadingWhitespace(row.text))))
    if (current.depth !== context.depth || current.boundary) break
    starts.push(offset)
    end = offset + row.text.length
    offset = row.next
  }
  if (!starts.length) return
  let span: { start: number; continuation: InlineContinuation } | undefined
  const record = (open: number, close?: number, link?: InlineContinuation['link']) => {
    if (close === undefined || start + open >= next || start + close < next) return
    const last = start + close
    let line = starts.length - 1
    while (starts[line]! > last) line--
    span = { start: open, continuation: { lines: line + 1, end: last - starts[line]!, link } }
  }
  parseInline(source.slice(start, end), false, (open, close, href, label) => {
    if (label) record(open, close, desktopTarget(href) ? { href, label: plainLabel(label) || undefined } : undefined)
  }, record)
  return span
}

function draftLinks(source: string, start: number, row: ReturnType<typeof sourceLine>, inline?: InlineContinuation) {
  const links: DraftLink[] = []
  if (inline?.link) {
    links.push({ ...inline.link, continued: true, start: 0, end: inline.lines > 1 ? row.text.length : inline.end })
  }
  if (inline && inline.lines > 1) return { links: links.length ? links : undefined, inline: { ...inline, lines: inline.lines - 1 } }
  const offset = inline?.end ?? 0
  const line = row.text.slice(offset)
  const bracket = line.lastIndexOf('[') > line.lastIndexOf(']')
  if (!/orbit:\/\//i.test(line) && !line.includes('`') && !bracket) return { links: links.length ? links : undefined }

  let pending = false
  let lastClose = -1
  const nodes = parseInline(line, false, (start, end, href, label) => {
    if (!desktopTarget(href)) return
    const link: DraftLink = { start: offset + start, end: offset + end, href }
    const name = label && plainLabel(label)
    if (name && name !== href) link.label = name
    links.push(link)
  }, (open, end) => {
    if (end !== undefined) return
    pending = true
    if (row.next === null) return
    let after = open + 1
    while (line[after] === '`') after++
    lastClose = Math.max(lastClose, source.indexOf(line.slice(open, after), row.next))
  })

  // Only a literal opener can start a split label. A bracket in code or a completed link is data.
  if (bracket && nodes.some(node => node.t === 'text' && node.v.lastIndexOf('[') > node.v.lastIndexOf(']'))) {
    pending = true
    if (row.next !== null) lastClose = Math.max(lastClose, source.indexOf('](', row.next))
  }
  const span = lastClose === -1 || row.next === null
    ? undefined : continuedSpan(source, start + offset, row.next, lastClose, row.text)
  const visible = span ? links.filter((link) => link.end <= offset + span.start) : links
  if (span?.continuation.link) {
    visible.push({ ...span.continuation.link, start: offset + span.start, end: row.text.length })
  }
  return { links: visible.length ? visible : undefined, inline: span?.continuation, pending }
}

interface Indent {
  width: number
  parent: Indent | undefined
}

interface Context {
  fence: string | undefined
  indent: Indent | undefined
  listBodyBlank: boolean
  emptyLines: number
  quote?: Context
}

interface Line {
  start: number
  decoration: Decoration
  item: ReturnType<typeof listItemOf>
  inCode: boolean
  lookedAhead: boolean
  inline?: InlineContinuation
  pendingInline: boolean
  after: Context
}

const initial: Context = { fence: undefined, indent: undefined, listBodyBlank: false, emptyLines: 0 }
const newline = /\r\n?|\n/g

function sourceLine(text: string, start: number) {
  newline.lastIndex = start
  const match = newline.exec(text)
  return { text: text.slice(start, match?.index ?? text.length), next: match ? newline.lastIndex : null }
}

function sameContext(a: Context | undefined, b: Context | undefined): boolean {
  while (a !== b) {
    if (!a || !b || !sameBlockContext(a, b)) return false
    a = a.quote
    b = b.quote
  }
  return true
}

function sameBlockContext(a: Context, b: Context): boolean {
  if (a.fence !== b.fence || a.listBodyBlank !== b.listBodyBlank || a.emptyLines !== b.emptyLines) return false
  let left = a.indent
  let right = b.indent
  while (left !== right) {
    if (!left || !right || left.width !== right.width) return false
    left = left.parent
    right = right.parent
  }
  return true
}

function readBlockLine(syntax: string, before: Context, next: () => string) {
  let { fence, indent, listBodyBlank } = before
  const leading = indent ? leadingWhitespace(syntax) : 0
  if (indent) {
    // A blank belongs to the item continued on the next line. A dedent may close only a sublist.
    const blank = !syntax.trim()
    const width = blank ? leadingWhitespace(next()) : leading
    while (indent && width < indent.width) {
      const parent: Indent | undefined = indent.parent
      const content = syntax.slice(Math.min(width, parent?.width ?? 0))
      // Plain text can continue an item even without its indentation.
      if (!blank && !listBodyBlank && !HEADING_RE.test(content) && !startsNonHeadingBlock(content)) break
      indent = parent
      listBodyBlank = false // The parent still contains the child marker.
      fence = undefined
    }
    listBodyBlank = blank
  }
  const continuesCode = fence !== undefined
  let kind: BlockKind | undefined
  let item = null
  let quoted: string | undefined
  if (fence) {
    kind = 'code'
    if (isClosingFence(syntax, fence)) fence = undefined
  } else {
    const content = syntax.slice(Math.min(indent?.width ?? 0, leading))
    fence = fenceOf(content)?.mark
    kind = fence ? 'code' : lineMarker(content)
    if (!kind) {
      item = listItemOf(content)
    }
    let body = content
    for (let nested = item; nested; nested = listItemOf(body)) {
      indent = { width: (indent?.width ?? 0) + nested.indent, parent: indent }
      body = nested.text
      listBodyBlank = !body
      fence = fenceOf(body)?.mark
      if (fence) {
        kind = 'code'
        break
      }
    }
    if (kind === 'quote' || (!kind && item)) {
      const marker = QUOTE_RE.exec(body)
      if (marker) quoted = body.slice(marker[0].length)
    }
  }
  const after: Context = { fence, indent, listBodyBlank, emptyLines: syntax ? 0 : before.emptyLines + 1 }
  return {
    kind,
    joins: kind === 'code' ? continuesCode : kind !== 'heading' && kind !== 'rule',
    item: kind ? null : item,
    quoted,
    inCode: kind === 'code',
    after,
  }
}

/** Keep the outer decoration while following quoted block contexts to suppress links inside their code fences. */
function readLine(line: string, before: Context, next: () => string) {
  const nextSyntax = () => next().replace(/\t/g, '    ')
  const outer = readBlockLine(line.replace(/\t/g, '    '), before, nextSyntax)
  if (outer.quoted === undefined) return outer

  const indents: number[] = []
  const nextQuoted = () => {
    let content = nextSyntax()
    for (const width of indents) {
      content = content.slice(Math.min(width, leadingWhitespace(content)))
      const mark = QUOTE_RE.exec(content)
      if (!mark) return ''
      content = content.slice(mark[0].length)
    }
    return content
  }
  let current = outer
  while (current.quoted !== undefined) {
    indents.push(current.after.indent?.width ?? 0)
    before = current.after.indent === before.indent ? before.quote ?? initial : initial
    const inner = readBlockLine(current.quoted, before, nextQuoted)
    current.after.quote = inner.after
    current = inner
  }
  outer.inCode = current.inCode
  return outer
}

/** A textarea selection captured immediately before an input and paired with its resulting value. */
export interface ComposerEdit {
  before: string
  after: string
  start: number
  end: number
}

function sharedEdges(previous: string, next: string, edit?: ComposerEdit) {
  if (edit?.before === previous && edit.after === next) {
    const { start, end } = edit
    const suffix = previous.length - end
    // Validate each unchanged edge once. Chromium may replace text outside the selection (for example, autocorrect).
    if (start >= 0 && start <= end && suffix >= 0 && start <= next.length - suffix &&
      (!start || next.startsWith(previous.slice(0, start))) &&
      (!suffix || next.endsWith(previous.slice(end)))) return { prefix: start, suffix }
  }

  const limit = Math.min(previous.length, next.length)
  const sameLength = previous.length === next.length
  if (!sameLength) {
    const shorter = previous.length === limit ? previous : next
    const longer = shorter === previous ? next : previous
    // Keep appends and backspaces at the end on one native comparison.
    if (longer.startsWith(shorter)) return { prefix: limit, suffix: 0 }
  }
  let prefix = 0
  while (prefix < limit && previous.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++
  // On equal lengths the first mismatch is already established. Compare each remaining position at most once.
  const suffixLimit = limit - prefix - Number(sameLength)
  let suffix = 0
  while (suffix < suffixLimit &&
    previous.charCodeAt(previous.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)) suffix++
  return { prefix, suffix }
}

/** Per-composer line context, also used for Shift+Enter before the next paint has run. */
export class ComposerMarkdown {
  readonly lines: Line[] = []
  private source: string | null = null
  private styled = 0
  private nextId = 0

  get hasStyles() { return this.styled > 0 }

  /** Advance to the new source, returning the number of lines whose Markdown was read. */
  sync(text: string, edit?: ComposerEdit): number {
    const previous = this.source
    if (previous === text) return 0
    this.source = text
    const lines = this.lines
    const { prefix, suffix } = previous === null ? { prefix: 0, suffix: 0 } : sharedEdges(previous, text, edit)
    let from = this.lineAt(prefix)
    const oldLine = lines[from]
    if (previous !== null && oldLine && lines[from - 1]?.pendingInline) {
      const newLine = sourceLine(text, oldLine.start).text
      // Editing a delimiter or a paragraph boundary can change an earlier opener's match.
      const oldBlock = paragraph(oldLine.decoration.text)
      const newBlock = paragraph(newLine)
      const continuation = lines[from - 1]?.inline
      if (continuation?.link || newLine.includes('](') || (continuation?.lines === 1 && prefix < oldLine.start + continuation.end) ||
        /[`[\]\r\n()]/.test(previous.slice(prefix, previous.length - suffix)) ||
        /[`[\]\r\n()]/.test(text.slice(prefix, text.length - suffix)) ||
        leadingWhitespace(oldLine.decoration.text) !== leadingWhitespace(newLine) ||
        oldBlock.depth !== newBlock.depth || oldBlock.boundary !== newBlock.boundary) {
        while (lines[from - 1]?.pendingInline) from--
      }
    }
    const prior = lines[from - 1]
    // The preceding blank in a list looks ahead, and a bare CR may become the first half of CRLF.
    if (prior && (prior.lookedAhead || previous?.[lines[from]!.start - 1] === '\r')) from--
    const delta = text.length - (previous?.length ?? 0)
    let reuse = from
    let before = lines[from - 1]?.after ?? initial
    let inline = lines[from - 1]?.inline
    let pendingInline = lines[from - 1]?.pendingInline ?? false
    const changed: Line[] = []
    let offset: number | null = lines[from]?.start ?? 0
    while (offset !== null) {
      const start: number = offset
      const oldStart = start - delta
      if (start >= text.length - suffix) {
        while (reuse < lines.length && lines[reuse]!.start < oldStart) reuse++
        if (lines[reuse]?.start === oldStart && sameContext(before, lines[reuse - 1]?.after ?? initial) &&
          sameInline(inline, lines[reuse - 1]?.inline) &&
          pendingInline === (lines[reuse - 1]?.pendingInline ?? false)) break
      }
      const row = sourceLine(text, start)
      let lookedAhead = false
      const parsed = readLine(row.text, before, () => {
        lookedAhead = true
        return row.next === null ? '' : sourceLine(text, row.next).text
      })
      const old = start < prefix ? lines[from + changed.length] : undefined
      const { kind, joins, inCode } = parsed
      const previousInline = lines[from + changed.length - 1]?.inline
      const reusable = old?.inCode === inCode && old.decoration.text === row.text &&
        old.decoration.kind === kind && old.decoration.joins === joins && sameInline(inline, previousInline)
      const reuseLinks = reusable && !/[`[]/.test(row.text)
      const drafts = inCode || reuseLinks ? undefined : draftLinks(text, start, row, inline)
      const decoration = reuseLinks ? old.decoration
        : { id: this.nextId++, text: row.text, kind, joins, links: drafts?.links }
      inline = reuseLinks ? old.inline : drafts?.inline
      pendingInline = !inCode && (!!drafts?.pending || !!inline || (pendingInline && !paragraph(row.text).boundary))
      changed.push({ start, decoration, item: parsed.item, inCode, lookedAhead, inline, pendingInline, after: parsed.after })
      before = parsed.after
      offset = row.next
    }
    if (offset === null) reuse = lines.length
    for (let i = from; i < reuse; i++) {
      const { kind, links } = lines[i]!.decoration
      if (kind || links) this.styled--
    }
    for (const { decoration: { kind, links } } of changed) if (kind || links) this.styled++
    // The ordinary edit replaces the final entry in place. Splice the suffix only when line counts change.
    if (changed.length === reuse - from) {
      changed.forEach((row, i) => { lines[from + i] = row })
      if (delta) for (let i = reuse; i < lines.length; i++) lines[i]!.start += delta
    } else {
      const suffixLines = lines.slice(reuse)
      lines.length = from
      for (const row of changed) lines.push(row)
      for (const row of suffixLines) {
        row.start += delta
        lines.push(row)
      }
    }
    return changed.length
  }

  lineAt(offset: number): number {
    let low = 0
    let high = this.lines.length
    while (low + 1 < high) {
      const mid = (low + high) >>> 1
      if (this.lines[mid]!.start <= offset) low = mid
      else high = mid
    }
    return low
  }

  /** Mirror used by renderers without native textarea geometry. */
  runs(): Run[] | null {
    if (!this.hasStyles) return null
    const runs: Run[] = []
    for (const { decoration: { text, kind, joins } } of this.lines) {
      const previous = runs.at(-1)
      if (joins && previous && previous.kind === kind) previous.text += '\n' + text
      else runs.push({ kind, text })
    }
    return runs
  }
}

export function composerMarkdown(text: string): Run[] | null {
  const markdown = new ComposerMarkdown()
  markdown.sync(text)
  return markdown.runs()
}

/** The textarea supplies LF line breaks. With a selection, the browser replaces it with a normal newline. */
export function listLineBreak(text: string, caret: number, markdown = new ComposerMarkdown()) {
  const start = caret === 0 ? 0 : text.lastIndexOf('\n', caret - 1) + 1
  const line = sourceLine(text, start).text
  const end = start + line.length
  const indent = line.match(/^[ \t]*/)![0]
  if (!listItemOf(line.slice(indent.length))) return null

  markdown.sync(text)
  const item = markdown.lines[markdown.lineAt(start)]?.item
  if (!item) return null
  if (!item.text) return caret === end ? { start, text: '' } : null
  if (!text.slice(start + indent.length + item.marker.length, caret).trim()) return null

  const { marker } = item
  if (marker.length === 1) return { start: caret, text: `\n${indent}${marker} ` }
  const digits = marker.slice(0, -1)
  const number = String(Number(digits) + 1).padStart(digits.length, '0')
  const next = number + marker.at(-1)
  return listItemOf(next) ? { start: caret, text: `\n${indent}${next} ` } : null
}

function lineMarker(line: string): BlockKind | undefined {
  if (RULE_RE.test(line)) return 'rule'
  if (QUOTE_RE.test(line)) return 'quote'
  const heading = HEADING_RE.exec(line)?.[0]
  if (heading && heading.length < line.length) return 'heading'
}
