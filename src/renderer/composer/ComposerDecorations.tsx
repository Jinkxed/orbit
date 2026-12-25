import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useCovered } from '../state/covered'
import type { ComposerEdit, ComposerMarkdown } from './composerMarkdown'
import type { TextareaGeometry } from './keys'
import styles from './SessionComposer.module.css'

interface Block {
  id: number
  kind: 'code' | 'quote' | 'heading' | 'rule'
  top: number
  bottom: number
}

/** Seek by visual position, then visit only lines that can paint in the viewport. */
export function visibleMarkdown(markdown: ComposerMarkdown, height: number, lineHeight: number, topOfLine: (index: number) => number): Block[] {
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
    const { kind, id, joins } = lines[i]!.decoration
    const end = topOfLine(i + 1)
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

function measure(box: TextareaGeometry, markdown: ComposerMarkdown) {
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
  return { blocks: visibleMarkdown(markdown, bounds.height, lineHeight, topOfLine), width }
}

/** Chrome paints and edits the actual text. The overlay only paints visible backgrounds and rules. */
export function ComposerDecorations({ boxRef, markdown, text }: {
  boxRef: RefObject<HTMLTextAreaElement>
  markdown: ComposerMarkdown
  text: string
}) {
  const covered = useCovered()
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
      const next = markdown.hasStyles ? measure(box, markdown) : null
      setVisible((old) => {
        if (old === next || (old && next && old.width === next.width && old.blocks.length === next.blocks.length &&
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
  useLayoutEffect(() => request.current?.(), [text])

  if (!visible?.blocks.length || covered) return null
  return (
    <div className={`${styles.markdownDraft} ${styles.visibleMarkdown}`} aria-hidden style={{ width: visible.width }}>
      {visible.blocks.map(({ id, kind, top, bottom }) => (
        <div key={id} data-markdown-block={kind} style={{ top, height: bottom - top }} />
      ))}
    </div>
  )
}
