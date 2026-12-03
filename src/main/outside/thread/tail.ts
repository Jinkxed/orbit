import { escapeRegExp } from '../../../shared/text'
import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { blockedFolders } from '../../../shared/folderAccess'
import { replayTasks, type TaskCall, type TaskStep } from '../../../shared/taskList'
import type { ParsedThread, Thread } from '../../../shared/thread'
import { isMissing } from '../../fsErrors'
import { NEWLINE, readWindow } from '../../providers/claude/history'

export { parseJsonObject } from '../../jsonl'

/** At most this much of a session's record is read for its thread: its tail. */
export const THREAD_TAIL_BYTES = 2 * 1024 * 1024
/**
 * A line the tail window starts inside is still read whole when this much or less of it lies before the window: a
 * message with an attached screenshot is one long line (its image inline), and cutting it would lose the message.
 */
export const CUT_LINE_MAX = 16 * 1024 * 1024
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
 * Read only: the whole lines of the last `maxBytes` of the record at `path`, each with its byte offset. When the
 * record is larger, the window's first line is read whole from where it starts if at most `cutLineMax` of it lies
 * before the window (a long line, such as a message with an image inline), else it is dropped as cut; `truncated`
 * says earlier lines were not read, and `from` is the byte the kept lines start at (everything before it was not
 * read). Null when the record does not exist.
 */
export async function readTailLines(
  path: string,
  maxBytes = THREAD_TAIL_BYTES,
  cutLineMax = 0,
): Promise<{ lines: RecordLine[]; truncated: boolean; from: number } | null> {
  const handle = await openRecord(path)
  if (!handle) return null
  try {
    const { size } = await handle.stat()
    const windowStart = Math.max(0, size - maxBytes)
    const lineAt = await lineStart(handle, windowStart, cutLineMax)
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
 * whole next time. With the record's size. Null when the record does not exist.
 */
export async function readLinesFrom(
  path: string,
  from: number,
  maxBytes = Infinity,
): Promise<{ lines: RecordLine[]; next: number; size: number } | null> {
  const handle = await openRecord(path)
  if (!handle) return null
  try {
    const { buf, size } = await readToEnd(handle, from, maxBytes)
    const end = buf.lastIndexOf(NEWLINE) + 1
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
 * record names by path, which its parser reads. `path`: the record's, when the thread is read from one. `taskHints`:
 * text every line holding one of its task-list calls contains, so a scan for earlier calls parses only those lines
 * (none: no scan).
 */
export interface ThreadParser {
  (lines: RecordLine[], path?: string): ParsedThread
  taskHints?: readonly string[]
}

/** A thread and the task list its record leaves (null when it made none). */
export interface ThreadRecord {
  thread: Thread
  tasks: TaskStep[] | null
  /** Folders macOS kept the session's tools from since Chad's last message (ParsedThread.toolOutputs); absent if none. */
  blockedFolders?: string[]
}

/** How far back from a record's end, in all, its task list is looked for when the tail holds no whole list. */
export const TASK_SCAN_BYTES = 16 * 1024 * 1024

/** Task-list calls found before a record's tail, oldest first, with the byte span [from, to) they were read from. */
interface EarlierCalls {
  from: number
  to: number
  calls: { offset: number; call: TaskCall }[]
}

/** How many records' last parsed thread is kept; the oldest read is dropped first. */
const THREAD_CACHE_MAX = 20
/**
 * The last read of each record, by path, with the size and mtime it was read at: its thread and task list, and the
 * calls found before its tail, which the next read extends instead of reading again (a record only grows).
 */
const parsedThreads = new Map<string, { size: number; mtimeMs: number; parse: ThreadParser; record: ThreadRecord; earlier: EarlierCalls | null }>()

/** The calls that did not fail. */
const succeeded = <T extends { call: TaskCall }>(calls: T[], failed: ReadonlySet<string>): T[] =>
  calls.filter((c) => c.call.id === null || !failed.has(c.call.id))

/** The calls from the last whole list on (nothing before one matters), or all of them when there is none. */
function fromLastWholeList<T extends { call: TaskCall }>(calls: T[]): T[] {
  const at = calls.findLastIndex((c) => c.call.update.kind === 'replace')
  return at === -1 ? calls : calls.slice(at)
}

/** A pattern matching any of a parser's hints, for one pass over a window. */
const hintPattern = (hints: readonly string[]): RegExp => new RegExp(hints.map(escapeRegExp).join('|'), 'g')

/**
 * The lines of `body` (starting at byte `bodyStart` of the record) that contain a match of `hints`, each decoded alone,
 * in order. The window is searched as single-byte text, so match positions are byte positions; only matching lines are
 * decoded as UTF-8, and none when nothing matches.
 */
function hintedLines(body: Buffer, bodyStart: number, hints: RegExp): RecordLine[] {
  const lines: RecordLine[] = []
  const text = body.toString('latin1')
  hints.lastIndex = 0
  for (let m = hints.exec(text); m; m = hints.exec(text)) {
    const from = body.lastIndexOf(NEWLINE, m.index) + 1
    const nl = body.indexOf(NEWLINE, m.index)
    const to = nl === -1 ? body.length : nl
    lines.push({ text: body.subarray(from, to).toString('utf8'), offset: bodyStart + from })
    // On to the next line: a line with several hints is taken once.
    hints.lastIndex = to + 1
  }
  return lines
}

/**
 * Read only: the task-list calls in bytes [bottom, end) of the record (`end` a line start, `bottom` one too when
 * `bottomIsLine`), read backwards in THREAD_TAIL_BYTES windows until one holds a whole list that did not fail. Only
 * lines holding one of the parser's hints are decoded and parsed. Failed calls found are added to `failed` (a call's
 * result comes after it, so it is seen first going back) and their calls dropped. `reached` is where reading stopped.
 */
async function scanBack(
  path: string,
  parse: ThreadParser,
  bottom: number,
  end: number,
  bottomIsLine: boolean,
  failed: Set<string>,
): Promise<{ calls: EarlierCalls['calls']; reached: number }> {
  const calls: EarlierCalls['calls'] = []
  if (!parse.taskHints?.length || end <= bottom) return { calls, reached: Math.min(bottom, end) }
  const hints = hintPattern(parse.taskHints)
  const handle = await open(path, 'r')
  try {
    let carry: Buffer = Buffer.alloc(0)
    for (let to = end; to > bottom; ) {
      const start = Math.max(bottom, to - THREAD_TAIL_BYTES)
      const window = await readWindow(handle, start, to, carry, start === 0 || (bottomIsLine && start === bottom))
      carry = window.carry
      // Each hinted line is parsed alone, so each call keeps its line's offset.
      const parsed = hintedLines(window.body, window.bodyStart, hints).map((line) => ({ line, read: parse([line]) }))
      for (const { read } of parsed) for (const id of read.failedCalls ?? []) failed.add(id)
      const found = succeeded(
        parsed.flatMap(({ line, read }) => read.taskCalls.map((call) => ({ offset: line.offset, call }))),
        failed,
      )
      calls.unshift(...found)
      if (found.some((c) => c.call.update.kind === 'replace')) return { calls, reached: start }
      to = start
    }
  } finally {
    await handle.close()
  }
  return { calls, reached: bottom }
}

/**
 * The calls before byte `end` (where the tail's lines start) within TASK_SCAN_BYTES of the record's end (`size`),
 * reusing the last read's: only the gap since it is read. The last read stopped either at a whole list or at the
 * budget, so nothing older is read again; its calls now past the budget are dropped.
 */
async function earlierCalls(
  path: string,
  parse: ThreadParser,
  size: number,
  end: number,
  last: EarlierCalls | null,
  failed: Set<string>,
): Promise<EarlierCalls> {
  const floor = Math.max(0, size - TASK_SCAN_BYTES)
  const known = last && last.to <= end && last.to >= floor ? last : null
  if (!known) {
    const { calls, reached } = await scanBack(path, parse, floor, end, false, failed)
    return { from: reached, to: end, calls: fromLastWholeList(calls) }
  }
  const gap = await scanBack(path, parse, known.to, end, true, failed)
  const inBudget = succeeded(
    known.calls.filter((c) => c.offset >= floor),
    failed,
  )
  return { from: known.from, to: end, calls: fromLastWholeList([...inBudget, ...gap.calls]) }
}

/**
 * Read only: the thread of the record at `path`, parsed from its last THREAD_TAIL_BYTES, and the task list its calls
 * leave; null when it is gone. When the tail holds no whole list, the calls before it are looked for too, at most
 * TASK_SCAN_BYTES back (earlierCalls). The folders macOS kept its tools from since Chad's last message are found in the
 * main parse's tool outputs only, as `home` writes them. A record whose size and mtime are unchanged since its last read
 * returns that read without reading it again.
 */
export async function readThreadRecord(path: string, parse: ThreadParser, home: string = homedir()): Promise<ThreadRecord | null> {
  let size: number
  let mtimeMs: number
  try {
    ;({ size, mtimeMs } = await stat(path))
  } catch (err) {
    if (!isMissing(err)) throw err
    parsedThreads.delete(path)
    return null
  }
  const cached = parsedThreads.get(path)
  parsedThreads.delete(path)
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.parse === parse) {
    parsedThreads.set(path, cached)
    return cached.record
  }
  const tail = await readTailLines(path, THREAD_TAIL_BYTES, CUT_LINE_MAX)
  if (!tail) return null
  const parsed = parse(tail.lines, path)
  const failed = new Set(parsed.failedCalls)
  const taskCalls = parsed.taskCalls.filter((c) => c.id === null || !failed.has(c.id))
  const last = cached?.parse === parse ? cached.earlier : null
  const earlier =
    tail.truncated && !taskCalls.some((c) => c.update.kind === 'replace') ? await earlierCalls(path, parse, size, tail.from, last, failed) : last
  const before = earlier && earlier.to === tail.from ? succeeded(earlier.calls, failed).map((c) => c.call) : []
  const thread: Thread = { items: parsed.items, truncated: tail.truncated, ...(parsed.waiting?.length ? { waiting: parsed.waiting } : {}) }
  const blocked = blockedFolders(parsed.toolOutputs ?? [], home)
  const record: ThreadRecord = { thread, tasks: replayTasks([...before, ...taskCalls]), ...(blocked.length > 0 ? { blockedFolders: blocked } : {}) }
  // Stamped with the stat taken before the read: a write in between only makes the next call read again.
  parsedThreads.set(path, { size, mtimeMs, parse, record, earlier })
  if (parsedThreads.size > THREAD_CACHE_MAX) parsedThreads.delete(parsedThreads.keys().next().value!)
  return record
}

/** Read only: the thread of the record at `path` (readThreadRecord's), or null when it is gone. */
export async function readThread(path: string, parse: ThreadParser): Promise<Thread | null> {
  return (await readThreadRecord(path, parse))?.thread ?? null
}
