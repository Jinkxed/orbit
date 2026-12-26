import type { Stats } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { blockedFolders } from '../../../shared/folderAccess'
import { replayTasks, type TaskCall, type TaskStep } from '../../../shared/taskList'
import type { ParsedThread, Thread, ThreadItem } from '../../../shared/thread'
import { rememberThreadPrefix } from '../../../shared/threadChanges'
import { NEWLINE } from '../../byteLines'
import { isMissing } from '../../fsErrors'
import { imageBudget, withKeptImages } from './imageBudget'
import { splitLines, streamCompressedLines, THREAD_IMAGE_CHARS, type RecordLine } from './recordLines'
import { readIncrementalCompressed, readIncrementalRecord, verifiedBytes, type ThreadCheckpoint } from './incremental'

export { LineSplitter, splitLines, streamCompressedLines, THREAD_IMAGE_CHARS, type RecordLine } from './recordLines'
export { parseJsonObject } from '../../jsonl'

/**
 * The live window for a parser without a checkpoint. Folding leaves at least this much of the record in the window.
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

/** A record line's own id when it has one, else its byte offset: stable across re-reads either way. */
export const itemId = (own: unknown, line: RecordLine): string => (typeof own === 'string' && own ? own : `@${line.offset}`)

/** An ISO time stamp as recorded, or null when absent or not a time. */
export const isoAt = (value: unknown): string | null => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null)

/**
 * A provider's record lines as thread items and the calls that change its task list; pure but for the images a Gemini
 * record names by path, which its parser reads. `path`: the record's, when the thread is read from one.
 */
export type ThreadParser = ((lines: RecordLine[], path?: string) => ParsedThread) & {
  incremental?: (path?: string) => IncrementalThreadParser
}
/** Consume whole lines, retaining provider state. May mutate only the last existing item and append new items. */
export type IncrementalThreadParser = (lines: RecordLine[], items: ThreadItem[]) => ParsedThread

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

export const revisionOf = ({ dev, ino, size, mtimeMs, ctimeMs }: {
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

/** `items` with their images kept newest first until `maxChars` of them; the rest counted as left out. */
export function boundImages(items: ThreadItem[], maxChars = THREAD_IMAGE_CHARS): ThreadItem[] {
  const fits = imageBudget(maxChars)
  let out: ThreadItem[] | null = null
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind !== 'user' || !item.images?.length) continue
    const kept = item.images.filter(url => fits(url.length))
    if (kept.length === item.images.length) continue
    out ??= [...items]
    out[i] = withKeptImages(item, kept)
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
  /** A later image may reduce the visible budget at or after this row. */
  firstImage?: number
}

const NOTHING_FOLDED: Folded = { to: 0, items: [], calls: [] }

/**
 * The last read of each record, by path, with the size, mtime and inode it was read at: its thread and task list, and
 * what was folded, which the next read keeps (a record only grows) so it parses only the rest.
 */
const parsedThreads = new Map<
  string,
  { size: number; dev: number; ino: number; parse: ThreadParser; home: string; record: ThreadRecord; fallback?: ThreadRecord;
    folded?: Folded; foldedDigest?: string; checkpoint?: ThreadCheckpoint }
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
  for (const item of parsed.items) {
    if (folded.firstImage === undefined && item.kind === 'user' && item.images?.length) folded.firstImage = folded.items.length
    folded.items.push(item)
  }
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
 * Read the whole thread and its task list, or null when its record is gone. Stateful parsers advance from the last
 * complete line after verifying the earlier bytes. Other parsers can reuse their verified fold and parse the live
 * window. Compressed records stream through the parser. An unchanged revision returns the cached view without
 * reading its lines. Reads of the same record run in order so concurrent requests share the checkpoint.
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
  let info: Stats
  try {
    info = await stat(path)
  } catch (err) {
    if (!isMissing(err)) throw err
    parsedThreads.delete(path)
    return null
  }
  const { size, dev, ino } = info
  const revision = revisionOf(info)
  const cached = parsedThreads.get(path)
  parsedThreads.delete(path)
  const sameSource = cached?.parse === parse && cached.home === home && cached.dev === dev && cached.ino === ino
  if (sameSource && revisions.get(cached.record) === revision) {
    parsedThreads.set(path, cached)
    return cached.record
  }
  type CachedState = { fallback?: ThreadRecord; folded?: Folded; foldedDigest?: string; checkpoint?: ThreadCheckpoint }
  function save(record: ThreadRecord, state: CachedState, at: Stats, verified?: string) {
    if (verified) revisions.set(record, verified)
    parsedThreads.set(path, { size: at.size, dev: at.dev, ino: at.ino, parse, home, record, ...state })
    if (parsedThreads.size > THREAD_CACHE_MAX) parsedThreads.delete(parsedThreads.keys().next().value!)
    return record
  }
  async function keep(record: ThreadRecord, state: CachedState, at = info) {
    // A write during parsing makes the next call reconcile. Keep showing the last coherent view if there is one.
    const readRevision = revisionOf(at)
    if (await recordRevision(path) === readRevision) {
      return save(record, state, at, readRevision)
    } else if (sameSource && revisions.has(cached.record)) return cached.record
    return record
  }
  const compressed = isCompressedRecord(path)
  if (parse.incremental) {
    const incremental = parse.incremental.bind(null, path)
    if (compressed) {
      const record = await readIncrementalCompressed(path, incremental, home)
      return record && keep(record, {})
    }
    const handle = await openRecord(path)
    if (!handle) return null
    try {
      const at = await handle.stat()
      const previous = sameSource && cached.dev === at.dev && cached.ino === at.ino && cached.checkpoint &&
        { checkpoint: cached.checkpoint, record: cached.record }
      const result = await readIncrementalRecord(handle, at, incremental, home, previous || undefined)
      const coherent = sameSource ? cached.fallback ?? (revisions.has(cached.record) ? cached.record : null) : null
      // A raced read may mutate its parser checkpoint. Keep the last verified view separately, even
      // when a partial final line or a rewrite leaves no checkpoint safe to advance.
      const retry = () => {
        if (result?.checkpoint) save(result.record, { checkpoint: result.checkpoint, fallback: coherent ?? undefined }, at)
        else if (coherent) save(coherent, {}, at)
        return coherent
      }
      if (!result) return retry()
      const state = { checkpoint: result.checkpoint }
      const captured = revisionOf(at)
      const current = await stat(path).catch(() => undefined)
      if (!current) return retry()
      const currentRevision = revisionOf(current)
      if (currentRevision === captured) return save(result.record, state, at, captured)
      if (current.dev !== at.dev || current.ino !== at.ino || current.size <= at.size) return retry()
      // Growth alone proves nothing. Re-read the exact snapshot before publishing it at its captured revision.
      if ((await verifiedBytes(handle, at.size))?.digest('hex') !== result.digest) return retry()
      if (await recordRevision(path) === currentRevision) return save(result.record, state, at, captured)
      // The verification itself raced another change. Keep one candidate for the next digest check, unstamped.
      return retry()
    } finally {
      await handle.close()
    }
  }
  let read: { folded: Folded; live: RecordLine[] } | null
  let foldedDigest: string | undefined
  let stableItems = 0
  if (compressed) read = await foldCompressed(path, parse)
  else {
    const handle = await openRecord(path)
    if (!handle) return null
    try {
      const old = sameSource && size > cached.size ? cached.folded : undefined
      let kept = NOTHING_FOLDED
      if (old?.to && cached?.foldedDigest && cached.foldedDigest === (await verifiedBytes(handle, old.to))?.digest('hex')) {
        kept = old
        stableItems = old.firstImage ?? old.items.length
      }
      const folded = await foldForward(path, parse, size, kept)
      const live = folded && (await readLinesFrom(path, folded.to, Infinity, true))
      read = folded && live && { folded, live: live.lines }
      if (folded?.to) foldedDigest = folded === kept ? cached?.foldedDigest : (await verifiedBytes(handle, folded.to))?.digest('hex')
    } finally {
      await handle.close()
    }
  }
  if (!read) return null
  const { folded } = read
  const parsed = parse(read.live, path)
  const failed = new Set(parsed.failedCalls)
  const items = boundImages([...folded.items, ...parsed.items])
  if (cached && stableItems) rememberThreadPrefix(cached.record.thread.items, items, stableItems)
  const thread: Thread = { items, ...(parsed.waiting?.length ? { waiting: parsed.waiting } : {}), ...(parsed.ask ? { ask: parsed.ask } : {}) }
  const tasks = replayTasks([...succeeded(folded.calls, failed), ...succeeded(parsed.taskCalls, failed)])
  const blocked = blockedFolders(parsed.toolOutputs ?? [], home)
  const record: ThreadRecord = { thread, tasks, ...(blocked.length > 0 ? { blockedFolders: blocked } : {}) }
  if (parsed.completedTurnId) record.completedTurnId = parsed.completedTurnId
  if (parsed.answerComplete !== undefined) record.answerComplete = parsed.answerComplete
  return keep(record, { folded, foldedDigest })
}

/** Read only: the thread of the record at `path` (readThreadRecord's), or null when it is gone. */
export async function readThread(path: string, parse: ThreadParser): Promise<Thread | null> {
  return (await readThreadRecord(path, parse))?.thread ?? null
}
