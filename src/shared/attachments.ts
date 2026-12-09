import { isRecord } from './guards'
import { basename } from './text'
import { slashMentions, type SlashCall } from './commands'

/** Image types that go to an agent inline: the ones Claude and Codex both read and the thread shows as pictures. */
export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number]

/** A PDF: Claude reads it inline as a document; Codex and Gemini get its saved path (fileLine) and read it from disk. */
export const PDF_MEDIA_TYPE = 'application/pdf' as const

/** The type a file carries when the system names none. */
const UNKNOWN_MEDIA_TYPE = 'application/octet-stream'

/**
 * What a file attached to a message is: one of the inline images, or any other file (a PDF, a spreadsheet, a log, an
 * image of another type) with its file name (cleanFileName), which the thread shows and the agent is told. Only an
 * inline image carries no name.
 */
export type AttachmentKind = { mediaType: ImageMediaType } | { mediaType: string; name: string }

export const isImageMediaType = (v: unknown): v is ImageMediaType => IMAGE_MEDIA_TYPES.includes(v as ImageMediaType)

/** A file that is not an inline image: it has a name, and goes to an agent by its saved path (or, a PDF to Claude, inline). */
export const isFile = <T extends AttachmentKind>(a: T): a is Extract<T, { name: string }> => !isImageMediaType(a.mediaType)
export const isPdf = <T extends AttachmentKind>(a: T): a is Extract<T, { name: string }> & { mediaType: typeof PDF_MEDIA_TYPE } => a.mediaType === PDF_MEDIA_TYPE

/** What an attachment is, alone: its type, and a file's name. */
export const attachmentKind = (a: AttachmentKind): AttachmentKind =>
  isFile(a) ? { mediaType: a.mediaType, name: a.name } : { mediaType: a.mediaType }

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
 * base64 (4/3 their size) on one transcript line, and every later turn resends them inside Claude's 128 MB request.
 */
export const MAX_MESSAGE_FILE_BYTES = 10 * 1024 * 1024
/** The largest file other than an image accepted, in bytes: all a message's file budget. */
export const MAX_FILE_BYTES = MAX_MESSAGE_FILE_BYTES
/** The most files one message carries. */
export const MAX_ATTACHMENTS = 10

const mb = (bytes: number): number => bytes / (1024 * 1024)

/** Why a file cannot be attached, said the same way by the composer and by main. */
export const UNREADABLE_FILE = 'An attached file could not be read'
export const TOO_MANY_FILES = `At most ${MAX_ATTACHMENTS} files per message`
export const IMAGE_TOO_LARGE = `Images over ${mb(MAX_IMAGE_BYTES)} MB cannot be attached`
export const FILE_TOO_LARGE = `Files over ${mb(MAX_FILE_BYTES)} MB cannot be attached`
export const FILES_TOO_LARGE = `At most ${mb(MAX_MESSAGE_FILE_BYTES)} MB of files per message`
export const NOT_A_PDF = 'That file is not a PDF'
export const EMPTY_MESSAGE = 'Write a message or attach a file'
/** Why Tasks refuses a file that is not an inline image: its session has no tools, so it reads only what arrives inline. */
export const TASKS_IMAGES_ONLY = 'Tasks reads only images: attach a PNG, JPEG, GIF or WebP file'

/** A message to an agent once main has saved its attachments: what every send path carries. */
export interface UserMessage {
  text: string
  /** The attached files, images and other files alike (the field keeps the name recorded messages already use). */
  images: StoredAttachment[]
  /**
   * The slash command Chad's typed text calls, set once where it enters main (against the `/` menu's list for the same
   * target) and recorded on the stored message, so Send again replays it as typed. Absent: text. Messages Orbit builds
   * itself (voice, a prepared first message) never carry one.
   */
  command?: SlashCall
  /**
   * The names Chad's typed text's `/name` words call anywhere in it (slashMentions, repeats kept), read where it enters
   * main before any context joins the text (carried shell output), and recorded with the command.
   * Candidates only: Codex hands over each that names one of its skills. Absent: none, or a message Orbit built.
   */
  mentions?: string[]
  /**
   * Orbit's id for posting it, for a provider that posts with one (the dot): its idempotency token, so Send again of a
   * post that may have landed reuses it and never posts twice. Set by the supervisor, never by the renderer.
   */
  requestId?: string
}

/** The message with the `/name` words its text holds now (Chad's own words, before any context joins them). */
export function mentioned<T extends UserMessage>(message: T): T & Pick<UserMessage, 'mentions'> {
  const mentions = slashMentions(message.text)
  return mentions.length ? { ...message, mentions } : message
}

/** `{ images }` when there are any, else nothing: how a recorded message or an IPC call leaves out "no attachments". */
export const withImages = <T>(images: readonly T[]): { images?: T[] } => (images.length ? { images: [...images] } : {})

/**
 * `{ command, mentions }` for what a message calls (the command, the `/name` words), each only when there is one: how a
 * recorded message leaves out "text".
 */
export const withCommand = (message: Pick<UserMessage, 'command' | 'mentions'>): { command?: SlashCall; mentions?: string[] } => ({
  ...(message.command ? { command: message.command } : {}),
  ...(message.mentions?.length ? { mentions: message.mentions } : {}),
})

/** The scheme main serves saved attached images over, by file name only: orbit-attachment://image/<file name>. */
export const ATTACHMENT_SCHEME = 'orbit-attachment'

/** Where the renderer loads a saved attached image from: its file name under the scheme's one host (main checks the name). */
export const attachmentUrl = (path: string): string => `${ATTACHMENT_SCHEME}://image/${encodeURIComponent(path.slice(path.lastIndexOf('/') + 1))}`

const IMAGE_EXTENSIONS: Record<ImageMediaType, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }
/** The file extension a saved image of this type gets. */
export const imageExtension = (t: ImageMediaType): string => IMAGE_EXTENSIONS[t]

/** An extension a saved file keeps from its name: letters and digits only, at most 16 of them, saved lowercased. */
const SAVED_EXTENSION = '[a-z0-9]{1,16}'
const KEPT_EXTENSION = new RegExp(`\\.(${SAVED_EXTENSION})$`, 'i')

/**
 * A saved attachment's file name, as a pattern: the uuid it is saved under (the one capture group, its id) and the
 * extension it keeps, if any. The one definition of that name, read by savedIdsIn below (what a stored event names),
 * by main's savedId (the files the retention sweep lists) and by the file line that carries a saved path. The first two
 * must accept the same names: a file the sweep lists under a name the other cannot read would look unnamed.
 */
export const SAVED_FILE_PATTERN = `([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\\.${SAVED_EXTENSION})?`

/** The name of the folder saved attachments live in, under the data root: the one definition (main's attachmentsDir is built from it). */
export const ATTACHMENTS_FOLDER = 'attachments'
/** What every saved attachment's path contains, wherever the data root is or was: that folder's name between separators. */
export const SAVED_PATH_FRAGMENT = `/${ATTACHMENTS_FOLDER}/`
const SAVED_PATH = new RegExp(`${SAVED_PATH_FRAGMENT}${SAVED_FILE_PATTERN}`, 'g')

/**
 * The ids (the uuid a file is saved under) of the saved attachments a text names by path, under any data root; a bare
 * file name is not one. A text that names none costs one substring search.
 */
export function savedIdsIn(text: string): string[] {
  if (!text.includes(SAVED_PATH_FRAGMENT)) return []
  return Array.from(text.matchAll(SAVED_PATH), (m) => m[1]!)
}

/**
 * The extension a saved attachment gets, without its dot: an image's by its type, a PDF's `pdf`, any other file's from
 * its name (so an agent opening the saved copy sees what it is); empty when the name has none worth keeping.
 */
export function attachmentExtension(a: AttachmentKind): string {
  if (!isFile(a)) return imageExtension(a.mediaType)
  if (isPdf(a)) return 'pdf'
  return KEPT_EXTENSION.exec(a.name)?.[1]?.toLowerCase() ?? ''
}

/** The largest file of this type accepted, and why a larger one is refused. */
export const sizeLimit = (t: string): { bytes: number; reason: string } =>
  isImageMediaType(t) ? { bytes: MAX_IMAGE_BYTES, reason: IMAGE_TOO_LARGE } : { bytes: MAX_FILE_BYTES, reason: FILE_TOO_LARGE }

/** What a PDF is called when its file name is unknown or unusable. */
export const PDF_FALLBACK_NAME = 'Attached PDF'
/** What any other file is called when its file name is unknown or unusable. */
export const FILE_FALLBACK_NAME = 'Attached file'

/** What a file without a usable name is called: a PDF as one, anything else as a file. */
const fallbackName = (mediaType: string): string => (mediaType === PDF_MEDIA_TYPE ? PDF_FALLBACK_NAME : FILE_FALLBACK_NAME)

/** What a message of files and no text is called until it has a title of its own. */
export const IMAGE_ONLY_TITLE = 'Attached image'

/** The names of the files (all but the inline images) among a message's attachments, in order. */
export const fileNames = (files: readonly AttachmentKind[]): string[] => files.flatMap((f) => (isFile(f) ? [f.name] : []))

/** A title for a message's files when it has no text: its first file's name, else IMAGE_ONLY_TITLE; empty without files. */
export const attachmentsTitle = (files: readonly AttachmentKind[] = []): string => fileNames(files)[0] ?? (files.length > 0 ? IMAGE_ONLY_TITLE : '')

/**
 * A file name as it may be recorded and shown: its last path segment, control characters dropped, trimmed, at most 255
 * characters (code points); `fallback` when nothing is left.
 */
export function cleanFileName(name: unknown, fallback: string = FILE_FALLBACK_NAME): string {
  if (typeof name !== 'string') return fallback
  // eslint-disable-next-line no-control-regex
  const clean = Array.from(basename(name).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()).slice(0, 255).join('')
  return clean || fallback
}

/** How a fileLine starts. Lines Orbit wrote before any file could be attached said `Attached PDF `; they still read. */
const FILE_LINE_PREFIX = 'Attached file '
const OLD_PDF_LINE_PREFIX = 'Attached PDF '

/**
 * The line that carries a saved file to an agent that reads it from disk (any file to Codex, Gemini or a Claude inbox;
 * any but a PDF to a Claude session): its name and saved path. The lines go as one block where parseFileLines looks for
 * them: at the start of a message, at the end of an inbox reply.
 */
export const fileLine = (file: { path: string; name: string }): string => `${FILE_LINE_PREFIX}${JSON.stringify(file.name)}: ${file.path}`

/** The fileLine of each file (inline images left out) among these saved attachments, one per line, in order; empty without files. */
export const fileLines = (files: readonly StoredAttachment[]): string => files.flatMap((f) => (isFile(f) ? [fileLine(f)] : [])).join('\n')

/**
 * A message's text as an agent that takes these files by path gets it: their file lines first, then a blank line and the
 * text; textWithoutFileLines reads it back.
 */
export const withFileLines = (text: string, files: readonly StoredAttachment[]): string => [fileLines(files), text].filter(Boolean).join('\n\n')

/**
 * A fileLine (or an old PDF one): the path is a saved attachment's (a uuid-named file, with a kept extension, lowercased,
 * or none, in an attachments folder).
 */
const FILE_LINE = new RegExp(
  `^Attached (?:PDF|file) ("(?:[^"\\\\]|\\\\.)*"): (/.*/${ATTACHMENTS_FOLDER}/${SAVED_FILE_PATTERN})$`,
)

/** The name a fileLine carries, or null for any other line. */
function fileLineName(line: string): string | null {
  const m = FILE_LINE.exec(line)
  if (!m) return null
  try {
    return cleanFileName(JSON.parse(m[1]!))
  } catch {
    return null
  }
}

/** Whether the text has a line at its `start` or `end` that begins as a fileLine: the cheap check before any split. */
function mayHaveFileLine(text: string, at: 'start' | 'end'): boolean {
  const from = at === 'start' ? 0 : text.lastIndexOf('\n') + 1
  return text.startsWith(FILE_LINE_PREFIX, from) || text.startsWith(OLD_PDF_LINE_PREFIX, from)
}

/**
 * A recorded message's text without the block of fileLine lines Orbit put at its `start` (a session's message) or `end`
 * (an inbox reply), and the names of the files those lines carried, in order. Lines of that shape anywhere else are
 * Chad's text.
 */
export function parseFileLines(text: string, at: 'start' | 'end'): { text: string; files: string[] } {
  // Nearly every message carries none: skip the split for those.
  if (!mayHaveFileLine(text, at)) return { text, files: [] }
  const lines = text.split('\n')
  const ordered = at === 'start' ? lines : [...lines].reverse()
  const files: string[] = []
  for (const line of ordered) {
    const name = fileLineName(line)
    if (name === null) break
    files.push(name)
  }
  if (files.length === 0) return { text, files }
  const rest = at === 'start' ? lines.slice(files.length) : lines.slice(0, lines.length - files.length)
  return { text: rest.join('\n').trim(), files: at === 'start' ? files : files.reverse() }
}

/**
 * A message's text parts as Chad typed them: each without the block of file lines at its start (Orbit sends them ahead
 * of the text in its one part), joined; and the names those lines carried, in order.
 */
export function textWithoutFileLines(parts: readonly string[]): { text: string; files: string[] } {
  const read = parts.map((p) => parseFileLines(p, 'start'))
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

/** Base64 as a data URL carries it; empty for an empty file. */
const BASE64 = /^(?:[A-Za-z0-9+/]+={0,2})?$/

/** A PDF's bytes start `%PDF-`, which base64 encodes as these characters whatever follows. */
const PDF_SIGNATURE_BASE64 = 'JVBERi0'

/** A media type as `type/subtype`, the way a browser names one; nothing else is recorded. */
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i

/**
 * What a picked or pasted file is, from its system type and file name: an inline image, or a file with its name. A type
 * the system gave that is not one fit to record (none, or with parameters) is sent as UNKNOWN_MEDIA_TYPE.
 */
export function kindOf(file: { type: string; name: unknown }): AttachmentKind {
  const mediaType = MEDIA_TYPE.test(file.type) ? file.type : UNKNOWN_MEDIA_TYPE
  return isImageMediaType(mediaType) ? { mediaType } : { mediaType, name: cleanFileName(file.name, fallbackName(mediaType)) }
}

/**
 * The files an IPC call carries, checked: absent means none; anything else must be a list of at most MAX_ATTACHMENTS
 * files, each with a media type and valid base64, within its type's size limit and all within MAX_MESSAGE_FILE_BYTES, a
 * PDF starting as one does. A file keeps its name (cleanFileName); an inline image keeps none. Throws with the reason
 * otherwise.
 */
export function parseAttachments(v: unknown): Attachment[] {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) throw new Error('Attachments must be a list')
  if (v.length > MAX_ATTACHMENTS) throw new Error(TOO_MANY_FILES)
  const files = v.map((i: unknown): Attachment => {
    if (!isRecord(i)) throw new Error(UNREADABLE_FILE)
    const { mediaType, data, name } = i
    if (typeof mediaType !== 'string' || !MEDIA_TYPE.test(mediaType) || typeof data !== 'string' || !BASE64.test(data)) throw new Error(UNREADABLE_FILE)
    // An empty file attaches (an empty .env, say); an image with no bytes is none.
    if (!data && isImageMediaType(mediaType)) throw new Error(UNREADABLE_FILE)
    const limit = sizeLimit(mediaType)
    if (base64Bytes(data) > limit.bytes) throw new Error(limit.reason)
    if (mediaType === PDF_MEDIA_TYPE && !data.startsWith(PDF_SIGNATURE_BASE64)) throw new Error(NOT_A_PDF)
    // The type passed MEDIA_TYPE, so it stands as given: an inline image keeps no name, any other file its own.
    return { ...kindOf({ type: mediaType, name }), data }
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
