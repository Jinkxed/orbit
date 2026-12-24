import { HEADING_RE, QUOTE_RE, RULE_RE, fenceOf, isClosingFence, leadingWhitespace, listItemOf, startsNonHeadingBlock } from '../../shared/parseMarkdown'

type BlockKind = 'code' | 'quote' | 'heading' | 'rule'
interface Run {
  kind: BlockKind | undefined
  text: string
}

/** Decoration runs preserve the source and its line breaks for textarea wrapping. */
export function composerMarkdown(text: string): Run[] | null {
  const runs: Run[] = []
  let styled = false
  for (const { line, kind, continuesCode } of markdownLines(text)) {
    styled ||= kind !== undefined
    const previous = runs.at(-1)
    const joins = kind === 'code' ? continuesCode : kind !== 'heading' && kind !== 'rule'
    if (joins && previous && previous.kind === kind) previous.text += '\n' + line
    else runs.push({ kind, text: line })
  }
  return styled ? runs : null
}

function* markdownLines(text: string) {
  let fence: string | undefined
  const listIndents: number[] = []
  let listBodyBlank = false

  const lines = text.split(/\r\n?|\n/)
  for (const [index, line] of lines.entries()) {
    const syntax = line.replace(/\t/g, '    ')
    let listIndent = listIndents.at(-1) ?? 0
    const leading = listIndent ? leadingWhitespace(syntax) : 0
    if (listIndent) {
      // A blank belongs to the item continued on the next line. A dedent may close only a sublist.
      const blank = !syntax.trim()
      const indent = blank ? leadingWhitespace((lines[index + 1] ?? '').replace(/\t/g, '    ')) : leading
      while (indent < listIndent) {
        const parent = listIndents.at(-2) ?? 0
        const content = syntax.slice(Math.min(indent, parent))
        // Plain text can continue an item even without its indentation.
        if (!blank && !listBodyBlank && !HEADING_RE.test(content) && !startsNonHeadingBlock(content)) break
        listIndents.pop()
        listIndent = parent
        listBodyBlank = false // The parent contains the child marker even when the child has no text.
        fence = undefined
      }
      listBodyBlank = blank
    }
    const continuesCode = Boolean(fence)
    let kind: BlockKind | undefined
    let item = null
    if (fence) {
      kind = 'code'
      if (isClosingFence(syntax, fence)) fence = undefined
    } else {
      const content = syntax.slice(Math.min(listIndent, leading))
      fence = fenceOf(content)?.mark
      kind = fence ? 'code' : lineMarker(content)
      if (!kind) {
        item = listItemOf(content)
        if (item) {
          listIndents.push(listIndent + item.indent)
          listBodyBlank = !item.text
          fence = fenceOf(item.text)?.mark
          if (fence) kind = 'code'
        }
      }
    }

    yield { line, kind, continuesCode, item: kind ? null : item }
  }
}

/** The textarea supplies LF line breaks. With a selection, the browser replaces it with a normal newline. */
export function listLineBreak(text: string, caret: number) {
  const start = caret === 0 ? 0 : text.lastIndexOf('\n', caret - 1) + 1
  const newline = text.indexOf('\n', caret)
  const end = newline === -1 ? text.length : newline
  const line = text.slice(start, end)
  const indent = line.match(/^[ \t]*/)![0]
  if (!listItemOf(line.slice(indent.length))) return null

  // Use the same list and fence context as the decorations, including fences inside list items.
  let item = null
  for (const entry of markdownLines(text.slice(0, end))) item = entry.item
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
