import { createReadStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { pipeline } from 'node:stream'
import { createZstdDecompress } from 'node:zlib'
import { blockedFolders } from '../../../shared/folderAccess'
import { replayTasks, type TaskCall, type TaskStep } from '../../../shared/taskList'
import type { ParsedThread, Thread, ThreadItem } from '../../../shared/thread'
import { NEWLINE } from '../../byteLines'
import { isMissing } from '../../fsErrors'

export { parseJsonObject } from '../../jsonl'

/**
 * The live window of a session's record: its tail, parsed again on every read of its thread (everything before it is
 * folded: parsed once and kept). Folding leaves at least this much of the record in the window.
 */
export const THREAD_TAIL_BYTES = 2 * 1024 * 1024
/** Once the live window is larger than this, its older part is folded. */
export const THREAD_LIVE_MAX_BYTES = 2 * THREAD_TAIL_BYTES
/** At most this much of a record is read and folded at a time, so a large record is never held whole. */
export const FOLD_CHUNK_BYTES = 8 * 1024 * 1024
/** How far back the first step looks for a line's start; each further step looks twice as far, up to the last. */
const LINE_START_FIRST_CHUNK = 64 * 1024
const LINE_START_LAST_CHUNK = 1024 * 1024
export { oneLine, TOOL_SUMMARY_MAX } from '../../../shared/text'

/** One line of a record and the byte offset it starts at, which never changes as the record grows. */
export interface RecordLine {
  text: string
  offset: number
}

/** The non-empty lines of `buf` (which starts at byte `base` of the record) in [from, end), each with its offset. */
export function splitLines(buf: Buffer, base: number, from: number, end: number): RecordLine[] {
  const lines: RecordLine[] = []
  while (from < end) {
    const nl = buf.indexOf(NEWLINE, from)
    const stop = nl === -1 || nl > end ? end : nl
    if (stop > from) lines.push({ text: buf.subarray(from, stop).toString('utf8'), offset: base + from })
    from = stop + 1
  }
  return lines
}

/** Read only: bytes [start, end of file) of the open record, at most `maxBytes` of them, and the file's size. */
export async function readToEnd(
  handle: Awaited<ReturnType<typeof open>>,
  start: number,
  maxBytes = Infinity,
): Promise<{ buf: Buffer; size: number }> {
  const { size } = await handle.stat()
  const buf = Buffer.alloc(Math.max(0, Math.min(size - start, maxBytes)))
  if (buf.length) await handle.read(buf, 0, buf.length, start)
  return { buf, size }
}

/** Opens a record for reading; null when it does not exist. */
export async function openRecord(path: string): Promise<Awaited<ReturnType<typeof open>> | null> {
  try {
    return await open(path, 'r')
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
}

/**
 * Where the line holding byte `at` of the open record starts: just after the last newline before `at`, or 0. Null when
 * that is more than `max` bytes before `at`. Reads back in growing steps: a line usually starts close by.
 */
async function lineStart(handle: Awaited<ReturnType<typeof open>>, at: number, max: number): Promise<number | null> {
  // The newline ending the previous line may sit just before `at`: then none of the line lies before it.
  const floor = Math.max(0, at - max - 1)
  const buf = Buffer.allocUnsafe(Math.min(LINE_START_LAST_CHUNK, at - floor))
  for (let to = at, step = LINE_START_FIRST_CHUNK; to > floor; step = Math.min(step * 2, LINE_START_LAST_CHUNK)) {
    const from = Math.max(floor, to - step)
    const { bytesRead } = await handle.read(buf, 0, to - from, from)
    const nl = buf.subarray(0, bytesRead).lastIndexOf(NEWLINE)
    if (nl !== -1) return from + nl + 1
    to = from
  }
  return floor === 0 ? 0 : null
}

/**
 * Read only: the whole lines of the last `maxBytes` of the record at `path`, each with its byte offset; a line the
 * window starts inside is cut and dropped. `truncated` says earlier lines were not read, and `from` is the byte the
 * kept lines start at (everything before it was not read). Null when the record does not exist.
 */
export async function readTailLines(
  path: string,
  maxBytes = THREAD_TAIL_BYTES,
): Promise<{ lines: RecordLine[]; truncated: boolean; from: number } | null> {
  const handle = await openRecord(path)
  if (!handle) return null
  try {
    const { size } = await handle.stat()
    const windowStart = Math.max(0, size - maxBytes)
    const lineAt = await lineStart(handle, windowStart, 0)
    const start = lineAt ?? windowStart
    const { buf } = await readToEnd(handle, start)
    // From a line start every line is whole; else the window's first line is cut and is skipped.
    const skip = lineAt === null ? buf.indexOf(NEWLINE) + 1 || buf.length : 0
    const from = start + skip
    return { lines: splitLines(buf, start, skip, buf.length), truncated: from > 0, from }
  } finally {
    await handle.close()
  }
}

/**
 * Read only: where the record at `path` ends after its last whole line (the next line starts there); 0 when it has
 * none, or does not exist. Reads back from the end only as far as its last newline.
 */
export async function recordEnd(path: string): Promise<number> {
  const handle = await openRecord(path)
  if (!handle) return 0
  try {
    const { size } = await handle.stat()
    return (await lineStart(handle, size, size)) ?? 0
  } finally {
    await handle.close()
  }
}

/**
 * Read only: the whole lines the record at `path` gained from byte `from` (a line start) on, within `maxBytes` of it,
 * and where the next read starts: after the last whole line, so a line still being written (or cut by the cap) is read
 * whole next time. `partial`: the line still being written is read too, as far as it goes (and `next` is past it).
 * With the record's size. Null when the record does not exist.
 */
export async function readLinesFrom(
  path: string,
  from: number,
  maxBytes = Infinity,
  partial = false,
): Promise<{ lines: RecordLine[]; next: number; size: number } | null> {
  const handle = await openRecord(path)
  if (!handle) return null
  try {
    const { buf, size } = await readToEnd(handle, from, maxBytes)
    const end = partial ? buf.length : buf.lastIndexOf(NEWLINE) + 1
    return { lines: splitLines(buf, from, 0, end), next: from + end, size }
  } finally {
    await handle.close()
  }
}

/** The suffix a record its provider compressed carries after its own name (Codex: `.jsonl.zst`). */
export const COMPRESSED_SUFFIX = '.zst'

/**
 * A record its provider compressed once its session finished (Codex keeps older rollouts as `.jsonl.zst`): never written
 * again, and far larger once decompressed (one rollout measured 1.05 GB compressed, 1.99 GB decompressed, 2026-12-07),
 * so it is streamed through (streamCompressedLines), never held whole or read in windows.
 */
export const isCompressedRecord = (path: string): boolean => path.endsWith(COMPRESSED_SUFFIX)

/** How much a compressed record is read and decompressed at a time. */
const COMPRESSED_CHUNK_BYTES = 1 << 20

/**
 * Splits a record given chunk by chunk (push), its offsets counted from the first chunk's start, into its lines, handing
 * each non-empty one to `onLine`: a line not yet ended waits for its newline, or for `end` when it is the record's last.
 * Each chunk is searched for newlines from its own start only, and a line that spans chunks is kept as their pieces and
 * joined once, when it ends: the work is linear in the bytes however long a line is (a joined carry, searched again on
 * every chunk, measured 465 GB copied on a 1.99 GB record with a 14.9 MB line, 2026-12-07).
 */
export class LineSplitter {
  /** Where the line not yet ended starts: everything before it was split into whole lines. */
  next = 0
  /** That line's pieces, and how many bytes it has so far. */
  private pieces: Buffer[] = []
  private held = 0

  constructor(private readonly onLine: (line: RecordLine) => void) {}

  push(chunk: Buffer): void {
    const base = this.next + this.held
    const first = chunk.indexOf(NEWLINE)
    if (first === -1) {
      this.pieces.push(chunk)
      this.held += chunk.length
      return
    }
    // The line the earlier chunks began ends at this chunk's first newline; the chunk's own lines follow it.
    if (this.held + first > 0) this.onLine({ text: Buffer.concat([...this.pieces, chunk.subarray(0, first)]).toString('utf8'), offset: this.next })
    const last = chunk.lastIndexOf(NEWLINE)
    for (const line of splitLines(chunk, base, first + 1, last)) this.onLine(line)
    this.next = base + last + 1
    this.held = chunk.length - last - 1
    this.pieces = this.held > 0 ? [chunk.subarray(last + 1)] : []
  }

  /** The record ended: a last line with no newline is whole too, and `next` is past it, the record's length. */
  end(): void {
    if (this.held > 0) this.onLine({ text: Buffer.concat(this.pieces).toString('utf8'), offset: this.next })
    this.next += this.held
    this.held = 0
    this.pieces = []
  }
}

/**
 * Read only: the lines of the compressed record at `path`, from its start, each given to `onLine` as it is decompressed
 * (LineSplitter: offsets in decompressed bytes), and where its last line ends (`next`). The record is never written
 * again, so a last line with no newline is whole, and `next` is then the record's length. `stopped`, asked before each
 * chunk, ends the read early with the whole lines it read so far (`cut`). Null when the record does not exist.
 */
export async function streamCompressedLines(
  path: string,
  onLine: (line: RecordLine) => void,
  stopped: () => boolean = () => false,
): Promise<{ next: number; cut: boolean } | null> {
  const lines = new LineSplitter(onLine)
  const file = createReadStream(path, { highWaterMark: COMPRESSED_CHUNK_BYTES })
  // A pipeline, not pipe: a file that cannot be opened ends the decompression with its error, never leaves it waiting.
  const decompressed = pipeline(file, createZstdDecompress({ chunkSize: COMPRESSED_CHUNK_BYTES }), () => {})
  try {
    for await (const chunk of decompressed as AsyncIterable<Buffer>) {
      if (stopped()) {
        decompressed.destroy()
        file.destroy()
        return { next: lines.next, cut: true }
      }
      lines.push(chunk)
    }
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
  lines.end()
  return { next: lines.next, cut: false }
}

/** A record line's own id when it has one, else its byte offset: stable across re-reads either way. */
export const itemId = (own: unknown, line: RecordLine): string => (typeof own === 'string' && own ? own : `@${line.offset}`)

/** An ISO time stamp as recorded, or null when absent or not a time. */
export const isoAt = (value: unknown): string | null => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null)

/**
 * A provider's record lines as thread items and the calls that change its task list; pure but for the images a Gemini
 * record names by path, which its parser reads. `path`: the record's, when the thread is read from one.
 */
export type ThreadParser = (lines: RecordLine[], path?: string) => ParsedThread

/** A thread and the task list its record leaves (null when it made none). */
export interface ThreadRecord {
  /** Whether the last visible assistant message is a completed answer, when the record says. */
  answerComplete?: boolean
  completedTurnId?: string
  thread: Thread
  tasks: TaskStep[] | null
  /** Folders macOS kept the session's tools from since Chad's last message (ParsedThread.toolOutputs); absent if none. */
  blockedFolders?: string[]
}

const revisionOf = ({ dev, ino, size, mtimeMs, ctimeMs }: {
  dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number
}) => `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`

/** Outside records can advance twice in the same second. Use the file revision as well as provider activity. */
export async function recordRevision(path: string | null): Promise<string | undefined> {
  return path ? stat(path).then(revisionOf, () => undefined) : undefined
}

/** Record provenance follows the parsed snapshot without becoming part of its content. */
const revisions = new WeakMap<ThreadRecord, string>()
export const threadRecordRevision = (record: ThreadRecord | null): string | undefined =>
  record ? revisions.get(record) : undefined

/** How many records' last parsed thread is kept; the oldest read is dropped first. */
const THREAD_CACHE_MAX = 20

/**
 * How much image data a thread carries, newest images first; older ones are counted on their message (imagesOmitted).
 * A whole thread holds every image its record holds, inline (Claude, Codex) or named by path (Gemini).
 */
export const THREAD_IMAGE_CHARS = 16 * 1024 * 1024

/** `items` with their images kept newest first until `maxChars` of them; the rest counted as left out. */
export function boundImages(items: ThreadItem[], maxChars = THREAD_IMAGE_CHARS): ThreadItem[] {
  let left = maxChars
  let out: ThreadItem[] | null = null
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind !== 'user' || !item.images?.length) continue
    const kept: string[] = []
    for (const url of item.images) if (url.length <= left) (left -= url.length), kept.push(url)
    if (kept.length === item.images.length) continue
    const { images: _all, ...rest } = item
    out ??= [...items]
    out[i] = { ...rest, ...(kept.length > 0 ? { images: kept } : {}), imagesOmitted: (item.imagesOmitted ?? 0) + item.images.length - kept.length }
  }
  return out ?? items
}

/**
 * A record's bytes [0, to) parsed once, `to` a line start (where a turn starts, when one could be found): its items, and
 * its task-list calls that did not fail there (a later failure still drops one, so none is dropped for a later list).
 */
interface Folded {
  to: number
  items: ThreadItem[]
  calls: TaskCall[]
}

const NOTHING_FOLDED: Folded = { to: 0, items: [], calls: [] }

/**
 * The last read of each record, by path, with the size, mtime and inode it was read at: its thread and task list, and
 * what was folded, which the next read keeps (a record only grows) so it parses only the rest.
 */
const parsedThreads = new Map<
  string,
  { size: number; ino: number; parse: ThreadParser; record: ThreadRecord; folded: Folded }
>()

/** The calls that did not fail. */
const succeeded = (calls: TaskCall[], failed: ReadonlySet<string>): TaskCall[] => calls.filter((c) => c.id === null || !failed.has(c.id))

/**
 * The index of the last of `lines` (after the first) that starts a turn: one that, parsed alone, is a message Chad sent.
 * Null when none does. Parser state (a message's text joined across lines, tool calls grouped) never crosses one.
 */
function lastTurnStart(lines: RecordLine[], parse: ThreadParser): number | null {
  for (let i = lines.length - 1; i > 0; i--) if (parse([lines[i]!]).items[0]?.kind === 'user') return i
  return null
}

/**
 * Folds `lines` (whole lines from `folded.to` on) into `folded`: up to the last turn starting among them, or all of them
 * when none does (`end`: where the last of them ends). What is folded keeps at most THREAD_IMAGE_CHARS of images, newest
 * first. How many of `lines` it folded: at least one.
 */
function foldLines(folded: Folded, lines: RecordLine[], end: number, parse: ThreadParser, path: string): number {
  const turn = lastTurnStart(lines, parse)
  folded.to = turn === null ? end : lines[turn]!.offset
  const parsed = parse(turn === null ? lines : lines.slice(0, turn), path)
  for (const item of parsed.items) folded.items.push(item)
  folded.items = boundImages(folded.items)
  folded.calls = succeeded([...folded.calls, ...parsed.taskCalls], new Set(parsed.failedCalls))
  return turn ?? lines.length
}

/**
 * `kept` brought forward until at most THREAD_LIVE_MAX_BYTES of the record (`size` bytes) lies past it; `kept` itself is
 * left as it was. The record is read FOLD_CHUNK_BYTES at a time up to THREAD_TAIL_BYTES short of its end (a line longer
 * than that is read whole), and each chunk is folded (foldLines). Null when the record is gone.
 */
async function foldForward(path: string, parse: ThreadParser, size: number, kept: Folded): Promise<Folded | null> {
  if (size - kept.to <= THREAD_LIVE_MAX_BYTES) return kept
  const limit = size - THREAD_TAIL_BYTES
  const folded: Folded = { ...kept, items: [...kept.items] }
  while (size - folded.to > THREAD_LIVE_MAX_BYTES) {
    const { to } = folded
    let budget = Math.min(FOLD_CHUNK_BYTES, limit - to)
    let read = await readLinesFrom(path, to, budget)
    while (read && read.lines.length === 0 && read.size > to + budget) read = await readLinesFrom(path, to, (budget *= 2))
    if (!read) return null
    // A line read whole past the budget may bring later lines with it: only those starting before the limit fold.
    const lines = read.lines.filter((l, i) => i === 0 || l.offset < limit)
    if (lines.length === 0) break
    foldLines(folded, lines, read.lines[lines.length]?.offset ?? read.next, parse, path)
  }
  return folded
}

/**
 * The compressed record at `path` (isCompressedRecord) folded as it is decompressed (streamCompressedLines), as
 * foldForward folds a plain one but without its size known: once more than THREAD_LIVE_MAX_BYTES of lines wait past
 * what is folded, those within FOLD_CHUNK_BYTES of it and THREAD_TAIL_BYTES short of the newest line fold (foldLines),
 * and the lines left at the end are its live window, its last line with them though no newline ends it (the record is
 * final). Read whole in one go, as it is never written again; only the window and a line still being joined are held.
 * Null when the record is gone.
 */
async function foldCompressed(path: string, parse: ThreadParser): Promise<{ folded: Folded; live: RecordLine[] } | null> {
  const folded: Folded = { to: 0, items: [], calls: [] }
  let live: RecordLine[] = []
  const read = await streamCompressedLines(path, (line) => {
    live.push(line)
    while (line.offset - folded.to > THREAD_LIVE_MAX_BYTES) {
      const limit = Math.min(folded.to + FOLD_CHUNK_BYTES, line.offset - THREAD_TAIL_BYTES)
      const end = live.findIndex((l, i) => i > 0 && l.offset >= limit)
      if (end === -1) return
      live = live.slice(foldLines(folded, live.slice(0, end), live[end]!.offset, parse, path))
    }
  })
  return read && { folded, live }
}

/**
 * Read only: the thread of the record at `path`, the whole of it, and the task list its calls leave; null when it is
 * gone. All but its live window (its last THREAD_TAIL_BYTES to THREAD_LIVE_MAX_BYTES) is folded once (foldForward) and
 * kept, so a read parses only the window and what the record gained. A compressed record (isCompressedRecord) is never
 * written again: it is decompressed and folded whole (foldCompressed), once while its file is unchanged. The queued
 * messages and the folders macOS kept its tools from since Chad's last message (as `home` writes them) are the
 * window's. A record whose size and mtime are unchanged since its last read returns that read without reading it again.
 * Reads of one record run one at a time, so a read that comes while a large record is folded waits and keeps that fold
 * rather than folding it again.
 */
export function readThreadRecord(path: string, parse: ThreadParser, home: string = homedir()): Promise<ThreadRecord | null> {
  const read = (reading.get(path) ?? Promise.resolve(null)).catch(() => null).then(() => readOnce(path, parse, home))
  reading.set(path, read)
  const settled = (): void => {
    if (reading.get(path) === read) reading.delete(path)
  }
  read.then(settled, settled)
  return read
}

/** Each record's read under way, the last one asked for: the next read of that record waits for it. */
const reading = new Map<string, Promise<ThreadRecord | null>>()

async function readOnce(path: string, parse: ThreadParser, home: string): Promise<ThreadRecord | null> {
  let info
  try {
    info = await stat(path)
  } catch (err) {
    if (!isMissing(err)) throw err
    parsedThreads.delete(path)
    return null
  }
  const { size, ino } = info
  const revision = revisionOf(info)
  const cached = parsedThreads.get(path)
  parsedThreads.delete(path)
  if (cached && revisions.get(cached.record) === revision && cached.parse === parse) {
    parsedThreads.set(path, cached)
    return cached.record
  }
  let read: { folded: Folded; live: RecordLine[] } | null
  if (isCompressedRecord(path)) read = await foldCompressed(path, parse)
  else {
    // Only the same file, grown, keeps what was folded: one replaced or rewritten in place (no larger) is read anew.
    const kept = cached?.parse === parse && cached.ino === ino && size > cached.size ? cached.folded : NOTHING_FOLDED
    const folded = await foldForward(path, parse, size, kept)
    const live = folded && (await readLinesFrom(path, folded.to, Infinity, true))
    read = folded && live && { folded, live: live.lines }
  }
  if (!read) return null
  const { folded } = read
  const parsed = parse(read.live, path)
  const failed = new Set(parsed.failedCalls)
  const items = boundImages([...folded.items, ...parsed.items])
  const thread: Thread = { items, ...(parsed.waiting?.length ? { waiting: parsed.waiting } : {}), ...(parsed.ask ? { ask: parsed.ask } : {}) }
  const tasks = replayTasks([...succeeded(folded.calls, failed), ...succeeded(parsed.taskCalls, failed)])
  const blocked = blockedFolders(parsed.toolOutputs ?? [], home)
  const record: ThreadRecord = { thread, tasks, ...(blocked.length > 0 ? { blockedFolders: blocked } : {}) }
  if (parsed.completedTurnId) record.completedTurnId = parsed.completedTurnId
  if (parsed.answerComplete !== undefined) record.answerComplete = parsed.answerComplete
  // A write during parsing leaves the snapshot unstamped and makes the next call read it again.
  if (await recordRevision(path) === revision) revisions.set(record, revision)
  parsedThreads.set(path, { size, ino, parse, record, folded })
  if (parsedThreads.size > THREAD_CACHE_MAX) parsedThreads.delete(parsedThreads.keys().next().value!)
  return record
}

/** Read only: the thread of the record at `path` (readThreadRecord's), or null when it is gone. */
export async function readThread(path: string, parse: ThreadParser): Promise<Thread | null> {
  return (await readThreadRecord(path, parse))?.thread ?? null
}
