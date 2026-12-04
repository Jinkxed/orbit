import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { blockedFolders } from '../../../shared/folderAccess'
import { replayTasks, type TaskCall, type TaskStep } from '../../../shared/taskList'
import type { ParsedThread, Thread, ThreadItem } from '../../../shared/thread'
import { isMissing } from '../../fsErrors'
import { NEWLINE } from '../../providers/claude/history'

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
  thread: Thread
  tasks: TaskStep[] | null
  /** Folders macOS kept the session's tools from since Chad's last message (ParsedThread.toolOutputs); absent if none. */
  blockedFolders?: string[]
}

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
  { size: number; mtimeMs: number; ino: number; parse: ThreadParser; record: ThreadRecord; folded: Folded }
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
 * `kept` brought forward until at most THREAD_LIVE_MAX_BYTES of the record (`size` bytes) lies past it; `kept` itself is
 * left as it was. The record is read FOLD_CHUNK_BYTES at a time up to THREAD_TAIL_BYTES short of its end (a line longer
 * than that is read whole), and each chunk is folded up to the last turn starting in it, or whole when none does. What
 * is folded keeps at most THREAD_IMAGE_CHARS of images, newest first. Null when the record is gone.
 */
async function foldForward(path: string, parse: ThreadParser, size: number, kept: Folded): Promise<Folded | null> {
  if (size - kept.to <= THREAD_LIVE_MAX_BYTES) return kept
  const limit = size - THREAD_TAIL_BYTES
  let items = [...kept.items]
  let { to, calls } = kept
  while (size - to > THREAD_LIVE_MAX_BYTES) {
    let budget = Math.min(FOLD_CHUNK_BYTES, limit - to)
    let read = await readLinesFrom(path, to, budget)
    while (read && read.lines.length === 0 && read.size > to + budget) read = await readLinesFrom(path, to, (budget *= 2))
    if (!read) return null
    // A line read whole past the budget may bring later lines with it: only those starting before the limit fold.
    const lines = read.lines.filter((l, i) => i === 0 || l.offset < limit)
    if (lines.length === 0) break
    const turn = lastTurnStart(lines, parse)
    const chunk = turn === null ? lines : lines.slice(0, turn)
    to = turn !== null ? lines[turn]!.offset : (read.lines[lines.length]?.offset ?? read.next)
    const parsed = parse(chunk, path)
    for (const item of parsed.items) items.push(item)
    items = boundImages(items)
    calls = succeeded([...calls, ...parsed.taskCalls], new Set(parsed.failedCalls))
  }
  return { to, items, calls }
}

/**
 * Read only: the thread of the record at `path`, the whole of it, and the task list its calls leave; null when it is
 * gone. All but its live window (its last THREAD_TAIL_BYTES to THREAD_LIVE_MAX_BYTES) is folded once (foldForward) and
 * kept, so a read parses only the window and what the record gained. The queued messages and the folders macOS kept
 * its tools from since Chad's last message (as `home` writes them) are the window's. A record whose size and mtime are
 * unchanged since its last read returns that read without reading it again. Reads of one record run one at a time, so
 * a read that comes while a large record is folded waits and keeps that fold rather than folding it again.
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
  let size: number
  let mtimeMs: number
  let ino: number
  try {
    ;({ size, mtimeMs, ino } = await stat(path))
  } catch (err) {
    if (!isMissing(err)) throw err
    parsedThreads.delete(path)
    return null
  }
  const cached = parsedThreads.get(path)
  parsedThreads.delete(path)
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.ino === ino && cached.parse === parse) {
    parsedThreads.set(path, cached)
    return cached.record
  }
  // Only the same file, grown, keeps what was folded: one replaced or rewritten in place (no larger) is read anew.
  const kept = cached?.parse === parse && cached.ino === ino && size > cached.size ? cached.folded : NOTHING_FOLDED
  const folded = await foldForward(path, parse, size, kept)
  const live = folded && (await readLinesFrom(path, folded.to, Infinity, true))
  if (!folded || !live) return null
  const parsed = parse(live.lines, path)
  const failed = new Set(parsed.failedCalls)
  const items = boundImages([...folded.items, ...parsed.items])
  const thread: Thread = { items, ...(parsed.waiting?.length ? { waiting: parsed.waiting } : {}), ...(parsed.ask ? { ask: parsed.ask } : {}) }
  const tasks = replayTasks([...succeeded(folded.calls, failed), ...succeeded(parsed.taskCalls, failed)])
  const blocked = blockedFolders(parsed.toolOutputs ?? [], home)
  const record: ThreadRecord = { thread, tasks, ...(blocked.length > 0 ? { blockedFolders: blocked } : {}) }
  // Stamped with the stat taken before the read: a write in between only makes the next call read again.
  parsedThreads.set(path, { size, mtimeMs, ino, parse, record, folded })
  if (parsedThreads.size > THREAD_CACHE_MAX) parsedThreads.delete(parsedThreads.keys().next().value!)
  return record
}

/** Read only: the thread of the record at `path` (readThreadRecord's), or null when it is gone. */
export async function readThread(path: string, parse: ThreadParser): Promise<Thread | null> {
  return (await readThreadRecord(path, parse))?.thread ?? null
}
