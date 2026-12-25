import { HEADING_RE, QUOTE_RE, RULE_RE, fenceOf, isClosingFence, leadingWhitespace, listItemOf, startsNonHeadingBlock } from '../../shared/parseMarkdown'

type BlockKind = 'code' | 'quote' | 'heading' | 'rule'
interface Run {
  kind: BlockKind | undefined
  text: string
}

interface Decoration extends Run {
  id: number
  joins: boolean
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
}

interface Line {
  start: number
  decoration: Decoration
  item: ReturnType<typeof listItemOf>
  after: Context
}

const initial: Context = { fence: undefined, indent: undefined, listBodyBlank: false, emptyLines: 0 }
const newline = /\r\n?|\n/g

function sourceLine(text: string, start: number) {
  newline.lastIndex = start
  const match = newline.exec(text)
  return { text: text.slice(start, match?.index ?? text.length), next: match ? newline.lastIndex : null }
}

function sameContext(a: Context, b: Context): boolean {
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

function readLine(line: string, before: Context, next: () => string) {
  let { fence, indent, listBodyBlank } = before
  const syntax = line.replace(/\t/g, '    ')
  const leading = indent ? leadingWhitespace(syntax) : 0
  if (indent) {
    // A blank belongs to the item continued on the next line. A dedent may close only a sublist.
    const blank = !syntax.trim()
    const width = blank ? leadingWhitespace(next().replace(/\t/g, '    ')) : leading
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
  if (fence) {
    kind = 'code'
    if (isClosingFence(syntax, fence)) fence = undefined
  } else {
    const content = syntax.slice(Math.min(indent?.width ?? 0, leading))
    fence = fenceOf(content)?.mark
    kind = fence ? 'code' : lineMarker(content)
    if (!kind) {
      item = listItemOf(content)
      if (item) {
        indent = { width: (indent?.width ?? 0) + item.indent, parent: indent }
        listBodyBlank = !item.text
        fence = fenceOf(item.text)?.mark
        if (fence) kind = 'code'
      }
    }
  }
  return {
    kind,
    joins: kind === 'code' ? continuesCode : kind !== 'heading' && kind !== 'rule',
    item: kind ? null : item,
    after: { fence, indent, listBodyBlank, emptyLines: line ? 0 : before.emptyLines + 1 },
  }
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
    const prior = lines[from - 1]
    // The preceding blank in a list looks ahead, and a bare CR may become the first half of CRLF.
    if (prior && ((lines[from - 2]?.after.indent && !prior.decoration.text.trim()) ||
      previous?.[lines[from]!.start - 1] === '\r')) from--
    const delta = text.length - (previous?.length ?? 0)
    let reuse = from
    let before = lines[from - 1]?.after ?? initial
    const changed: Line[] = []
    let offset: number | null = lines[from]?.start ?? 0
    while (offset !== null) {
      const start: number = offset
      const oldStart = start - delta
      if (start >= text.length - suffix) {
        while (reuse < lines.length && lines[reuse]!.start < oldStart) reuse++
        if (lines[reuse]?.start === oldStart && sameContext(before, lines[reuse - 1]?.after ?? initial)) break
      }
      const row = sourceLine(text, start)
      const parsed = readLine(row.text, before, () => row.next === null ? '' : sourceLine(text, row.next).text)
      const old = start < prefix ? lines[from + changed.length]?.decoration : undefined
      const { kind, joins } = parsed
      const decoration = old && old.text === row.text && old.kind === kind && old.joins === joins
        ? old : { id: this.nextId++, text: row.text, kind, joins }
      changed.push({ start, decoration, item: parsed.item, after: parsed.after })
      before = parsed.after
      offset = row.next
    }
    if (offset === null) reuse = lines.length
    for (let i = from; i < reuse; i++) if (lines[i]!.decoration.kind) this.styled--
    for (const row of changed) if (row.decoration.kind) this.styled++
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
