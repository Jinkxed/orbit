import { parseForReceipt } from '../attachments'
import { toUSVString } from 'node:util'
import { cleanFileName, fileNames, MAX_ATTACHMENTS, MAX_MESSAGE_FILE_BYTES, type Attachment } from '../../shared/attachments'
import { PLUGIN_CONTEXT } from '../../shared/orbitContext'
import { authoredText } from '../../shared/search'
import { isRecord } from '../../shared/guards'
import { markdownTailBoundary, parseMarkdown, type Block } from '../../shared/parseMarkdown'

// Events are append-only. The first instruction lives separately on the run,
// including on old plugin drafts that predate the composerRequest field.
export const instructionColumn = 'CASE WHEN seq = 1 THEN (SELECT instruction FROM runs WHERE id = events.run_id) END AS first'
export function mobileText(event: Parameters<typeof authoredText>[0], first: unknown) {
  return authoredText(event, typeof first === 'string' ? first : undefined, PLUGIN_CONTEXT)
}

export const mobileAttachmentSupport = { attachments: true as const }

export function mobileMessage(text: unknown, raw: unknown) {
  if (typeof text !== 'string' || text.length > 1000 || /^[!/]/.test(text.trimStart()) || text.includes('\0')) return
  if (raw !== undefined && (!Array.isArray(raw) || raw.length > MAX_ATTACHMENTS || raw.some(file =>
    !isRecord(file) || Object.keys(file).some(key => !['mediaType', 'name', 'data'].includes(key)) ||
    (file.name !== undefined && (typeof file.name !== 'string' || file.name.length > 1024)) ||
    typeof file.data !== 'string' || file.data.length % 4 !== 0 ||
    file.data.length > Math.ceil(MAX_MESSAGE_FILE_BYTES / 3) * 4 || /[\r\n]/.test(file.data)))) return
  try {
    return parseForReceipt(text, raw)
  } catch {
    return
  }
}

// Leave the hash of older text-only operations intact across a host upgrade.
export const attachmentHashInput = (images: Attachment[]) => images.length ? [images] : []

const graphemes = new Intl.Segmenter()
const MAX_MESSAGE_CHARS = 6000

export function messageExcerpt(text: string, assistant: boolean) {
  text = toUSVString(text)
  if (text.length <= MAX_MESSAGE_CHARS) return { message: text, markdown: text }
  const marker = assistant ? '…\n\n' : '…'
  const cutoff = text.length - (MAX_MESSAGE_CHARS - marker.length)
  const segment = graphemes.segment(text).containing(cutoff)
  const start = segment && segment.index < cutoff ? segment.index + segment.segment.length : cutoff
  const boundary = assistant ? markdownTailBoundary(text, start, start + 500) : { start }
  const tail = text.slice(boundary.start)
  const fence = boundary.fence && boundary.fence.length <= MAX_MESSAGE_CHARS ? boundary.fence + '\n' : ''
  return {
    message: marker + tail,
    // Keep a clipped code block in code until its original closing fence.
    markdown: marker + fence + tail,
  }
}

export interface MessageDetail {
  files?: string[]
  images?: number
  markdown?: Block[]
}

export function messageDetail(role: string, text: string, raw: unknown): MessageDetail | null {
  if (role === 'user' && Array.isArray(raw) && raw.length) {
    const kinds = raw.filter(isRecord).filter(a => typeof a.mediaType === 'string').map(a =>
      ({ mediaType: String(a.mediaType), name: cleanFileName(a.name) }))
    const files = fileNames(kinds)
    return { files, images: kinds.length - files.length }
  }
  if (role !== 'assistant') return null
  // A ragged Markdown table can expand a small source into a large tree of empty cells.
  let width = 0
  let rows = 0
  for (const line of text.split('\n')) {
    const pipes = line.split('|').length - 1
    if (pipes) rows++
    width = Math.max(width, pipes + 1)
  }
  return width * rows <= 2048 ? { markdown: parseMarkdown(text, 32) } : null
}
