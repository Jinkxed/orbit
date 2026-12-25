import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { ATTACHMENT_SCHEME, IMAGE_MEDIA_TYPES, SAVED_FILE_PATTERN, attachmentExtension, attachmentKind, imageExtension, parseMessage } from '../shared/attachments'
import type { Attachment, ImageMediaType, StoredAttachment, UserMessage } from '../shared/attachments'
import { errorMessage } from '../shared/errors'
import { writeFileAtomic } from './fsAtomic'
import { attachmentsDir } from './paths'

/** A saved attachment's file name, whole: the uuid it was saved under (captured: its id) and the extension it kept, if any. */
const SAVED_NAME = new RegExp(`^${SAVED_FILE_PATTERN}$`)

/** The id of a saved attachment (the uuid in its file name), from its path or name; null for any other file. */
export const savedId = (path: string): string | null => SAVED_NAME.exec(basename(path))?.[1] ?? null

/** The ids of these saved attachments. */
export const savedIds = (files: readonly StoredAttachment[]): string[] => files.flatMap((f) => savedId(f.path) ?? [])

/** The image type a saved file's extension names, or null for any other extension. */
const mediaTypeOf = (ext: string): ImageMediaType | null => IMAGE_MEDIA_TYPES.find((t) => imageExtension(t) === ext) ?? null

/** A saved copy's file name: a uuid, and the extension its kind keeps (attachmentExtension), if any. */
const savedName = (a: Attachment): string => {
  const ext = attachmentExtension(a)
  return ext ? `${randomUUID()}.${ext}` : randomUUID()
}

/**
 * Saves files Chad attached to a message (images and any other file) under Orbit's attachments folder, one owner-only
 * file each, named by a uuid and written atomically, so every route the message takes (and a later Send again) reads the
 * same copies; a file keeps its name on the record. Rejects with why when any file cannot be saved: the message is then
 * not sent.
 */
export async function saveAttachments(images: readonly Attachment[]): Promise<StoredAttachment[]> {
  if (images.length === 0) return []
  const dir = attachmentsDir()
  const stored = images.map((image): StoredAttachment => ({ ...attachmentKind(image), path: join(dir, savedName(image)) }))
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const writes = await Promise.allSettled(images.map((image, i) => writeFileAtomic(stored[i]!.path, Buffer.from(image.data, 'base64'), 0o600)))
    const failed = writes.find((w) => w.status === 'rejected')
    if (failed) {
      // The ones that were written are removed: a message whose files cannot all be saved leaves none behind.
      await discardAttachments(stored.filter((_, i) => writes[i]!.status === 'fulfilled'))
      throw failed.reason
    }
    return stored
  } catch (err) {
    throw new Error(`An attached file could not be saved: ${errorMessage(err)}`)
  }
}

/** Saved attachments read back as their bytes in base64 (a file with its name), for a provider that takes them inline. Rejects with why when one cannot be read. */
export async function loadAttachments(images: readonly StoredAttachment[]): Promise<Attachment[]> {
  return Promise.all(
    images.map(async (image): Promise<Attachment> => {
      try {
        return { ...attachmentKind(image), data: (await readFile(image.path)).toString('base64') }
      } catch (err) {
        throw new Error(`An attached file could not be read: ${errorMessage(err)}`)
      }
    }),
  )
}

/** Where the orbit-attachment: scheme's URLs name a saved image: orbit-attachment://image/<file name>. */
const ATTACHMENT_HOST = 'image'

/**
 * The saved image file an orbit-attachment: URL asks for, by name, or null for any other URL: the scheme's one host,
 * no query or fragment, and a path that is one file name as saveAttachments names one (a uuid and a known image extension),
 * so nothing outside the attachments folder can be named. Reads nothing.
 */
export function requestedAttachment(url: string): { name: string; mediaType: ImageMediaType } | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== `${ATTACHMENT_SCHEME}:` || u.host !== ATTACHMENT_HOST || u.search || u.hash) return null
  return savedImage(u.pathname.slice(1))
}

/** A file name as saveAttachments names one, with the image type its extension names; null for any other name. */
function savedImage(name: string): { name: string; mediaType: ImageMediaType } | null {
  const mediaType = SAVED_NAME.test(name) ? mediaTypeOf(extname(name).slice(1)) : null
  return mediaType ? { name, mediaType } : null
}

/** The attachments folder with symlinks resolved, read once per folder (it moves only with ORBIT_HOME). */
let realFolder: { dir: string; real: string } | null = null
async function realAttachmentsDir(): Promise<string> {
  const dir = attachmentsDir()
  if (realFolder?.dir !== dir) realFolder = { dir, real: await realpath(dir) }
  return realFolder.real
}

/**
 * Serves the orbit-attachment: scheme: the saved image a URL names (requestedAttachment), as its bytes with its type,
 * only when the name resolves (symlinks followed) to a regular file directly inside the attachments folder that is
 * itself named as a saved image. Anything else, or a file that cannot be read, is a 404: nothing else on disk is ever
 * read through it.
 */
export async function serveAttachment(request: Request): Promise<Response> {
  const asked = requestedAttachment(request.url)
  if (!asked) return new Response(null, { status: 404 })
  try {
    const dir = await realAttachmentsDir()
    const real = await realpath(join(dir, asked.name))
    const saved = savedImage(basename(real))
    if (dirname(real) !== dir || !saved || !(await stat(real)).isFile()) return new Response(null, { status: 404 })
    return new Response(await readFile(real), { headers: { 'Content-Type': saved.mediaType } })
  } catch {
    return new Response(null, { status: 404 })
  }
}

// A phone request needs the normalized payload for its receipt before Start can save it.
// Only this process can supply that exact, immutable array. A copy or a different text is new input.
const validated = new WeakMap<Attachment[], string>()

export function parseForReceipt(text: unknown, images: unknown) {
  const message = parseMessage(text, images)
  for (const file of message.images) Object.freeze(file)
  Object.freeze(message.images)
  validated.set(message.images, message.text)
  return message
}

/**
 * A message as an IPC call carries it, accepted: checked (parseMessage, the one empty-message rule) and its attachments
 * saved (saveAttachments). Rejects with why, having saved nothing, when either fails.
 */
export async function acceptMessage(text: unknown, images: unknown): Promise<UserMessage> {
  const message = Array.isArray(images) && typeof text === 'string' && validated.get(images) === text
    ? { text, images } : parseMessage(text, images)
  return { text: message.text, images: await saveAttachments(message.images) }
}

/** A saved attachment's size in bytes; 0 when it is gone (its send then fails reading it, with why). */
export function savedBytes(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/** Removes saved attachments nothing will read: a file already gone is fine, and one that cannot be removed is logged. */
export async function discardAttachments(images: readonly StoredAttachment[], log: (message: string) => void = console.warn): Promise<void> {
  await Promise.all(
    images.map((i) =>
      rm(i.path, { force: true }).catch((err: unknown) => log(`[orbit] a saved attachment could not be removed: ${errorMessage(err)}`)),
    ),
  )
}

/** The refusals of sends whose message was recorded first (markRecorded). */
const recordedRefusals = new WeakSet<object>()

/** Marks `err`, a send's refusal, as one that came after the message was recorded (a run's log, or a session's history, may name its files). Answers `err`. */
export function markRecorded(err: unknown): unknown {
  if (typeof err === 'object' && err !== null) recordedRefusals.add(err)
  return err
}

/** A send's refusal that came after its message was recorded (markRecorded), so the message's files stay with that record. */
export const isRecorded = (err: unknown): boolean => typeof err === 'object' && err !== null && recordedRefusals.has(err)

/**
 * Sends a message whose attachments were just saved (acceptMessage). When the send is refused before anything recorded the
 * message, its saved attachments are removed, so a refused send leaves none behind, and the refusal stands. `recorded`
 * says a refusal came after the message was recorded (a run's log shows it), so its attachments stay with that record.
 */
export async function sendOrDiscard<T>(message: UserMessage, send: () => Promise<T>, recorded: (err: unknown) => boolean = () => false): Promise<T> {
  try {
    return await send()
  } catch (err) {
    if (!recorded(err)) await discardAttachments(message.images)
    throw err
  }
}
