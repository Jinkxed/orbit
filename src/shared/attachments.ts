import { isRecord } from './guards'
import { basename } from './text'

/** Image types Chad can attach to a message: the ones Claude and Codex both read and the thread shows inline. */
export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number]

/** A PDF: Claude reads it inline as a document; Codex gets its saved path (pdfLine) and reads it from disk. */
export const PDF_MEDIA_TYPE = 'application/pdf' as const

/** Every type Chad can attach to a message: the images, and PDFs. */
export const ATTACHMENT_MEDIA_TYPES = [...IMAGE_MEDIA_TYPES, PDF_MEDIA_TYPE] as const
export type AttachmentMediaType = (typeof ATTACHMENT_MEDIA_TYPES)[number]

/**
 * What a file attached to a message is: an image, or a PDF with its file name (cleanFileName), which the thread shows
 * and Claude reads as the document's title. Only a PDF carries a name.
 */
export type AttachmentKind = { mediaType: ImageMediaType } | { mediaType: typeof PDF_MEDIA_TYPE; name: string }

/** What an attachment is, alone: its type, and a PDF's name. */
export const attachmentKind = (a: AttachmentKind): AttachmentKind =>
  a.mediaType === PDF_MEDIA_TYPE ? { mediaType: a.mediaType, name: a.name } : { mediaType: a.mediaType }

/** A file attached to a message, as the renderer sends it: what it is, and its bytes as base64. */
export type Attachment = AttachmentKind & { data: string }

/** An attached file once main has saved it under Orbit's attachments folder: what a run's message records. */
export type StoredAttachment = AttachmentKind & {
  /** Absolute path of the saved copy (named by a uuid). */
  path: string
}

/** The largest image accepted, in bytes: the Claude API's per-image limit. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
/**
 * The most bytes of files one message carries, all of them together. Claude Code records a message's files inline as
 * base64 (4/3 their size) on one transcript line, and the thread reads a line whole only up to CUT_LINE_MAX (16 MB):
 * a message carrying more would vanish from the thread. Every later turn also resends them inside Claude's 128 MB
 * request.
 */
export const MAX_MESSAGE_FILE_BYTES = 10 * 1024 * 1024
/** The largest PDF accepted, in bytes: all a message's file budget. */
export const MAX_PDF_BYTES = MAX_MESSAGE_FILE_BYTES
/** The most files one message carries. */
export const MAX_ATTACHMENTS = 10

const mb = (bytes: number): number => bytes / (1024 * 1024)

/** Why a file cannot be attached, said the same way by the composer and by main. */
export const UNSUPPORTED_FILE = 'Only images (PNG, JPEG, GIF, WebP) and PDFs can be attached'
export const TOO_MANY_FILES = `At most ${MAX_ATTACHMENTS} files per message`
export const IMAGE_TOO_LARGE = `Images over ${mb(MAX_IMAGE_BYTES)} MB cannot be attached`
export const PDF_TOO_LARGE = `PDFs over ${mb(MAX_PDF_BYTES)} MB cannot be attached`
export const FILES_TOO_LARGE = `At most ${mb(MAX_MESSAGE_FILE_BYTES)} MB of files per message`
export const NOT_A_PDF = 'That file is not a PDF'
export const EMPTY_MESSAGE = 'Write a message or attach a file'

/** A message to an agent once main has saved its attachments: what every send path carries. */
export interface UserMessage {
  text: string
  /** The attached files, images and PDFs alike (the field keeps the name recorded messages already use). */
  images: StoredAttachment[]
}

/** `{ images }` when there are any, else nothing: how a recorded message or an IPC call leaves out "no attachments". */
export const withImages = <T>(images: readonly T[]): { images?: T[] } => (images.length ? { images: [...images] } : {})

/** The scheme main serves saved attached images over, by file name only: orbit-attachment://image/<file name>. */
export const ATTACHMENT_SCHEME = 'orbit-attachment'

/** Where the renderer loads a saved attached image from: its file name under the scheme's one host (main checks the name). */
export const attachmentUrl = (path: string): string => `${ATTACHMENT_SCHEME}://image/${encodeURIComponent(path.slice(path.lastIndexOf('/') + 1))}`

const EXTENSIONS: Record<AttachmentMediaType, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'application/pdf': 'pdf' }
/** The file extension a saved attachment of this type gets. */
export const attachmentExtension = (t: AttachmentMediaType): string => EXTENSIONS[t]

export const isImageMediaType = (v: unknown): v is ImageMediaType => IMAGE_MEDIA_TYPES.includes(v as ImageMediaType)
export const isAttachmentMediaType = (v: unknown): v is AttachmentMediaType => ATTACHMENT_MEDIA_TYPES.includes(v as AttachmentMediaType)
export const isPdf = <T extends { mediaType: string }>(a: T): a is Extract<T, { mediaType: typeof PDF_MEDIA_TYPE }> => a.mediaType === PDF_MEDIA_TYPE

/** The largest file of this type accepted, and why a larger one is refused. */
export const sizeLimit = (t: AttachmentMediaType): { bytes: number; reason: string } =>
  t === PDF_MEDIA_TYPE ? { bytes: MAX_PDF_BYTES, reason: PDF_TOO_LARGE } : { bytes: MAX_IMAGE_BYTES, reason: IMAGE_TOO_LARGE }

/** What a PDF is called when its file name is unknown or unusable. */
export const PDF_FALLBACK_NAME = 'Attached PDF'

/** What a message of files and no text is called until it has a title of its own. */
export const IMAGE_ONLY_TITLE = 'Attached image'

/** The names of the PDFs among a message's files, in order. */
export const pdfNames = (files: readonly AttachmentKind[]): string[] => files.flatMap((f) => (isPdf(f) ? [f.name] : []))

/** A title for a message's files when it has no text: its first PDF's name, else IMAGE_ONLY_TITLE; empty without files. */
export const attachmentsTitle = (files: readonly AttachmentKind[] = []): string => pdfNames(files)[0] ?? (files.length > 0 ? IMAGE_ONLY_TITLE : '')

/**
 * A file name as it may be recorded and shown: its last path segment, control characters dropped, trimmed, at most 255
 * characters (code points); PDF_FALLBACK_NAME when nothing is left.
 */
export function cleanFileName(name: unknown): string {
  if (typeof name !== 'string') return PDF_FALLBACK_NAME
  // eslint-disable-next-line no-control-regex
  const clean = Array.from(basename(name).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()).slice(0, 255).join('')
  return clean || PDF_FALLBACK_NAME
}

const PDF_LINE_PREFIX = 'Attached PDF '

/**
 * The line that carries a saved PDF to an agent that takes only text (Codex, a Claude inbox): its name and saved path,
 * for the agent to open. The lines go as one block where parsePdfLines looks for them: at the start of a Codex message,
 * at the end of an inbox reply.
 */
export const pdfLine = (pdf: { path: string; name: string }): string => `${PDF_LINE_PREFIX}${JSON.stringify(pdf.name)}: ${pdf.path}`

/** The pdfLine of each PDF among a message's saved files, one per line, in order; empty without PDFs. */
export const pdfLines = (files: readonly StoredAttachment[]): string => files.flatMap((f) => (isPdf(f) ? [pdfLine(f)] : [])).join('\n')

/**
 * A message's text as an agent that takes PDFs only by path gets it (Codex, Gemini): its PDF lines first, then a blank
 * line and the text; textWithoutPdfLines reads it back.
 */
export const withPdfLines = ({ text, images }: UserMessage): string => [pdfLines(images), text].filter(Boolean).join('\n\n')

/** A pdfLine: the path is a saved attachment's (a uuid-named .pdf in an attachments folder). */
const PDF_LINE = /^Attached PDF ("(?:[^"\\]|\\.)*"): (\/.*\/attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf)$/

/** The name a pdfLine carries, or null for any other line. */
function pdfLineName(line: string): string | null {
  const m = PDF_LINE.exec(line)
  if (!m) return null
  try {
    return cleanFileName(JSON.parse(m[1]!))
  } catch {
    return null
  }
}

/**
 * A recorded message's text without the block of pdfLine lines Orbit put at its `start` (Codex) or `end` (an inbox
 * reply), and the names of the PDFs those lines carried, in order. Lines of that shape anywhere else are Chad's text.
 */
export function parsePdfLines(text: string, at: 'start' | 'end'): { text: string; files: string[] } {
  // Nearly every message carries none: skip the split for those.
  if (!text.includes(PDF_LINE_PREFIX)) return { text, files: [] }
  const lines = text.split('\n')
  const ordered = at === 'start' ? lines : [...lines].reverse()
  const files: string[] = []
  for (const line of ordered) {
    const name = pdfLineName(line)
    if (name === null) break
    files.push(name)
  }
  if (files.length === 0) return { text, files }
  const rest = at === 'start' ? lines.slice(files.length) : lines.slice(0, lines.length - files.length)
  return { text: rest.join('\n').trim(), files: at === 'start' ? files : files.reverse() }
}

/**
 * A Codex message's text parts as Chad typed them: each without the block of PDF lines at its start (Orbit sends them
 * ahead of the text in its one part), joined; and the names those lines carried, in order.
 */
export function textWithoutPdfLines(parts: readonly string[]): { text: string; files: string[] } {
  const read = parts.map((p) => parsePdfLines(p, 'start'))
  return { text: read.flatMap((r) => (r.text ? [r.text] : [])).join('\n').trim(), files: read.flatMap((r) => r.files) }
}

/**
 * Holds one message's files to its limits: at most MAX_ATTACHMENTS of them, at most MAX_MESSAGE_FILE_BYTES all
 * together (`sizes` in bytes). Throws with the reason otherwise.
 */
export function checkMessageFiles(sizes: readonly number[]): void {
  if (sizes.length > MAX_ATTACHMENTS) throw new Error(TOO_MANY_FILES)
  if (sizes.reduce((n, s) => n + s, 0) > MAX_MESSAGE_FILE_BYTES) throw new Error(FILES_TOO_LARGE)
}

/** Bytes a base64 payload decodes to (padding aware). */
export const base64Bytes = (b64: string): number => Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0)

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/** A PDF's bytes start `%PDF-`, which base64 encodes as these characters whatever follows. */
const PDF_SIGNATURE_BASE64 = 'JVBERi0'

/**
 * The files an IPC call carries, checked: absent means none; anything else must be a list of at most MAX_ATTACHMENTS
 * files of a known type, valid base64, each within its type's size limit and all within MAX_MESSAGE_FILE_BYTES, a PDF
 * starting as one does. A PDF keeps its file name (cleanFileName); an image keeps none. Throws with the reason otherwise.
 */
export function parseAttachments(v: unknown): Attachment[] {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) throw new Error('Attachments must be a list')
  if (v.length > MAX_ATTACHMENTS) throw new Error(TOO_MANY_FILES)
  const files = v.map((i: unknown): Attachment => {
    if (!isRecord(i) || !isAttachmentMediaType(i['mediaType'])) throw new Error(UNSUPPORTED_FILE)
    const mediaType = i['mediaType']
    const data = i['data']
    if (typeof data !== 'string' || !BASE64.test(data)) throw new Error('An attached file could not be read')
    const limit = sizeLimit(mediaType)
    if (base64Bytes(data) > limit.bytes) throw new Error(limit.reason)
    if (mediaType !== PDF_MEDIA_TYPE) return { mediaType, data }
    if (!data.startsWith(PDF_SIGNATURE_BASE64)) throw new Error(NOT_A_PDF)
    return { mediaType, data, name: cleanFileName(i['name']) }
  })
  checkMessageFiles(files.map((f) => base64Bytes(f.data)))
  return files
}

/** A message as an IPC call carries it, checked: text, and attachments that may stand in for it. Throws with the reason. */
export function parseMessage(text: unknown, images: unknown): { text: string; images: Attachment[] } {
  if (typeof text !== 'string') throw new Error(EMPTY_MESSAGE)
  const parsed = parseAttachments(images)
  if (!text.trim() && parsed.length === 0) throw new Error(EMPTY_MESSAGE)
  return { text, images: parsed }
}
