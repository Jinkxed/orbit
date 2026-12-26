import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useCovered } from '../state/covered'
import { inertWhen } from '../inert'
import { InlineOrbitLink } from '../links/InlineOrbitLink'
import type { ComposerEdit, ComposerMarkdown, DraftLink } from './composerMarkdown'
import type { TextareaGeometry } from './keys'
import styles from './SessionComposer.module.css'

interface Block {
  id: number
  kind: 'code' | 'quote' | 'heading' | 'rule'
  top: number
  bottom: number
}

/** Seek by visual position, then visit only lines that can paint in the viewport. */
export function visibleMarkdown(
  markdown: ComposerMarkdown, height: number, lineHeight: number, topOfLine: (index: number) => number,
  onLinks?: (start: number, links: DraftLink[], top: number, bottom: number) => void,
): Block[] {
  const { lines } = markdown
  let low = 0
  let high = lines.length
  while (low + 1 < high) {
    const mid = (low + high) >>> 1
    if (topOfLine(mid) <= 0) low = mid
    else high = mid
  }

  const blocks: Block[] = []
  let top = topOfLine(low)
  for (let i = low; i < lines.length && top < height; i++) {
    const { start, decoration: { kind, id, joins, links } } = lines[i]!
    const end = topOfLine(i + 1)
    if (end > 0 && links) onLinks?.(start, links, top, end)
    if (kind && end > 0) {
      const block = blocks.at(-1)
      const bottom = Math.min(end, height + lineHeight)
      if (block?.kind === kind && joins && block.bottom === top) block.bottom = bottom
      else blocks.push({ id, kind, top: Math.max(top, -lineHeight), bottom })
    }
    top = end
  }
  return blocks
}

function lowerBound(low: number, high: number, before: (index: number) => boolean) {
  while (low < high) {
    const mid = (low + high) >>> 1
    if (before(mid)) low = mid + 1
    else high = mid
  }
  return low
}

function measure(box: TextareaGeometry, markdown: ComposerMarkdown, source: string) {
  const bounds = box.getBoundingClientRect()
  const css = getComputedStyle(box)
  const lineHeight = Number.parseFloat(css.lineHeight)
  const width = box.clientWidth
  if (!bounds.height || !width || !lineHeight) return null

  const caretTop = (start: number, end = start) => {
    const range = box.createValueRange!(start, end)
    const rect = range.getBoundingClientRect()
    range.disconnect()
    return rect.top - bounds.top - (lineHeight - rect.height) / 2
  }
  const { lines } = markdown
  const bottomOfLine = (index: number) => {
    const line = lines[index]!
    return caretTop(line.start + line.decoration.text.length) + lineHeight
  }
  const topOfLine = (index: number): number => {
    if (index === lines.length) return topOrBottomOfLast()
    const line = lines[index]!
    if (line.decoration.text) return caretTop(line.start, line.start + 1)
    // Chromium ranges on consecutive newlines report the preceding glyph. Empty lines have known height.
    const blanks = line.after.emptyLines
    const anchor = index - blanks
    return (anchor >= 0 ? bottomOfLine(anchor) : Number.parseFloat(css.paddingTop) - box.scrollTop) + (blanks - 1) * lineHeight
  }
  const topOrBottomOfLast = () => {
    const last = lines.length - 1
    return lines[last]!.decoration.text ? bottomOfLine(last) : topOfLine(last) + lineHeight
  }
  const marks: { left: number; top: number; width: number; height: number }[] = []
  const links = new Map<string, DraftLink>()
  const glyphTop = (i: number) => caretTop(i, i + 1)
  const paintLink = (start: number, end: number, link: DraftLink) => {
    const range = box.createValueRange!(start, end)
    for (const rect of Array.from(range.getClientRects?.() ?? [range.getBoundingClientRect()])) {
      if (!rect.width || rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue
      marks.push({ left: rect.left - bounds.left, top: rect.top - bounds.top, width: rect.width, height: rect.height })
      if (!links.has(link.href)) links.set(link.href, link)
    }
    range.disconnect()
  }
  const blocks = visibleMarkdown(markdown, bounds.height, lineHeight, topOfLine, (start, tokens, top, bottom) => {
    // A single logical line can wrap across hundreds of screens. Seek its first visible token too.
    const first = top < 0 ? lowerBound(0, tokens.length, i =>
      glyphTop(start + tokens[i]!.end - 1) + lineHeight <= 0) : 0
    for (let i = first; i < tokens.length; i++) {
      const link = tokens[i]!
      let from = start + link.start
      let to = start + link.end
      if (bottom > bounds.height && glyphTop(from) >= bounds.height) break
      // Clip the range itself so a very long label returns only its visible rectangles.
      if (top < 0 && i === first && glyphTop(from) + lineHeight <= 0) {
        from = lowerBound(from, to, at => glyphTop(at) + lineHeight <= 0)
      }
      if (bottom > bounds.height && glyphTop(to - 1) >= bounds.height) {
        to = lowerBound(from, to, at => glyphTop(at) < bounds.height)
      }
      if (from < to) paintLink(from, to, link)
    }
  })
  return { blocks, width, marks, links: [...links.values()], source: links.size ? source : null }
}

/** Chrome paints and edits the actual text. The overlay only paints visible backgrounds and rules. */
export function ComposerDecorations({ boxRef, markdown, text }: {
  boxRef: RefObject<HTMLTextAreaElement>
  markdown: ComposerMarkdown
  text: string
}) {
  const covered = useCovered()
  const source = useRef(text)
  const [visible, setVisible] = useState<ReturnType<typeof measure>>(null)
  const request = useRef<() => void>()
  useEffect(() => {
    const box: TextareaGeometry | null = boxRef.current
    if (!box?.createValueRange || covered) return
    let frame: number | undefined
    let task: ReturnType<typeof setTimeout> | undefined
    let selection: Omit<ComposerEdit, 'after'> | undefined
    let edit: ComposerEdit | undefined
    const beforeInput = (event: InputEvent) => {
      selection = event.inputType === 'insertText' && !event.isComposing
        ? { before: box.value, start: box.selectionStart, end: box.selectionEnd }
        : undefined
    }
    const afterInput = (event: Event) => {
      const input = event as InputEvent
      edit = selection && input.inputType === 'insertText' && !input.isComposing
        ? { ...selection, after: box.value }
        : undefined
      selection = undefined
    }
    const paint = () => {
      task = undefined
      if (document.hidden) return
      markdown.sync(box.value, edit)
      edit = undefined
      const next = markdown.hasStyles ? measure(box, markdown, source.current) : null
      setVisible((old) => {
        if (old === next || (old && next && old.width === next.width && old.source === next.source &&
          old.links.length === next.links.length && old.links.every((l, i) => l === next.links[i]) &&
          old.marks.length === next.marks.length && old.marks.every((m, i) => {
            const n = next.marks[i]!
            return m.left === n.left && m.top === n.top && m.width === n.width && m.height === n.height
          }) && old.blocks.length === next.blocks.length &&
          old.blocks.every((block, i) => {
            const updated = next.blocks[i]!
            return block.id === updated.id && block.top === updated.top && block.bottom === updated.bottom
          }))) return old
        return next
      })
    }
    const schedule = () => {
      if (frame !== undefined || task !== undefined || document.hidden) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        // Let the textarea lay out and scroll itself before reading its glyph positions.
        task = setTimeout(paint, 0)
      })
    }
    request.current = schedule
    const resize = new ResizeObserver(schedule)
    resize.observe(box)
    box.addEventListener('beforeinput', beforeInput)
    box.addEventListener('input', afterInput)
    box.addEventListener('scroll', schedule, { passive: true })
    document.addEventListener('visibilitychange', schedule)
    document.fonts?.addEventListener('loadingdone', schedule)
    schedule()
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      clearTimeout(task)
      resize.disconnect()
      box.removeEventListener('beforeinput', beforeInput)
      box.removeEventListener('input', afterInput)
      box.removeEventListener('scroll', schedule)
      document.removeEventListener('visibilitychange', schedule)
      document.fonts?.removeEventListener('loadingdone', schedule)
      request.current = undefined
    }
  }, [boxRef, markdown, covered])
  useLayoutEffect(() => {
    source.current = text
    request.current?.()
  }, [text])

  if (!visible || covered || !text || (!visible.blocks.length && !visible.links.length)) return null
  return (
    <>
      <div className={`${styles.markdownDraft} ${styles.visibleMarkdown}`} aria-hidden style={{ width: visible.width }}>
        {visible.blocks.map(({ id, kind, top, bottom }) => (
          <div key={id} data-markdown-block={kind} style={{ top, height: bottom - top }} />
        ))}
        {visible.marks.map((rect, i) => <span className={styles.linkMark} key={i} style={rect} />)}
      </div>
      <DraftPreviews links={visible.links} stale={visible.source !== text} />
    </>
  )
}

export function DraftPreviews({ links, stale = false }: { links: DraftLink[]; stale?: boolean }) {
  if (!links.length) return null
  return (
    <div className={styles.linkPreviews} {...inertWhen(stale)} role="group" aria-label="Orbit links in draft">
      {links.map(({ href, label }) => <InlineOrbitLink key={href} href={href}>{label}</InlineOrbitLink>)}
    </div>
  )
}
