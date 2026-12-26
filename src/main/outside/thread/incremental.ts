import { createHash, type Hash } from 'node:crypto'
import type { Stats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { blockedFolders } from '../../../shared/folderAccess'
import { replayTasks, type TaskCall, type TaskStep } from '../../../shared/taskList'
import { rememberThreadPrefix, sameItem } from '../../../shared/threadChanges'
import type { ParsedThread, ThreadItem } from '../../../shared/thread'
import { parseJsonObject } from '../../jsonl'
import { imageBudget, withKeptImages } from './imageBudget'
import { LineSplitter, streamCompressedLines, THREAD_IMAGE_CHARS, type RecordLine } from './recordLines'
import type { IncrementalThreadParser, ThreadRecord } from './tail'

// Read and hash asynchronously in fixed-size buffers. A single JSON line can exceed the buffer.
const READ_BYTES = 1024 * 1024
const LINE_BATCH = 512

export async function readThrough(handle: FileHandle, from: number, to: number, consume: (bytes: Buffer, at: number) => void, stopped?: () => boolean): Promise<boolean> {
  while (from < to) {
    if (stopped?.()) return false
    const bytes = Buffer.allocUnsafe(Math.min(READ_BYTES, to - from))
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, from)
    if (!bytesRead) return false
    consume(bytes.subarray(0, bytesRead), from)
    from += bytesRead
  }
  return true
}

/** File identity and growth do not distinguish an append from an in-place rewrite followed by an append. */
export async function verifiedBytes(handle: FileHandle, through: number): Promise<Hash | undefined> {
  const hash = createHash('sha256')
  if (await readThrough(handle, 0, through, bytes => hash.update(bytes))) return hash
}

function copyLast(item: ThreadItem): ThreadItem {
  return item.kind === 'tools' ? { ...item, calls: item.calls.slice() } : { ...item }
}

class Fold {
  private calls: TaskCall[] = []
  private taskIds = new Set<string>()
  private failures = new Set<string>()
  private blocked: string[] = []
  private tasks: TaskStep[] | null = null
  private tasksDirty = false
  private parsed?: Pick<ParsedThread, 'waiting' | 'ask' | 'answerComplete' | 'completedTurnId'>

  constructor(readonly parse: IncrementalThreadParser) {}

  consume(lines: RecordLine[], items: ThreadItem[], home: string): number {
    const start = items.length
    const parsed = this.parse(lines, items)
    for (let i = start; i < items.length; i++) {
      if (items[i]!.kind === 'user') {
        this.blocked = []
        break
      }
    }
    if (parsed.toolOutputs) {
      this.blocked = [...new Set([...this.blocked, ...blockedFolders(parsed.toolOutputs, home)])]
      delete parsed.toolOutputs
    }
    for (const id of parsed.failedCalls ?? []) {
      if (this.failures.has(id)) continue
      this.failures.add(id)
      if (this.taskIds.has(id)) this.tasksDirty = true
    }
    for (const call of parsed.taskCalls) {
      if (call.id !== null) this.taskIds.add(call.id)
      // Codex plans replace the whole list without a call id or a later failure.
      if (!this.taskIds.size && call.update.kind === 'replace') this.calls = []
      this.calls.push(call)
      this.tasksDirty = true
    }
    const { waiting, ask, answerComplete, completedTurnId } = parsed
    this.parsed = { waiting, ask, answerComplete, completedTurnId }
    return start
  }

  record(items: ThreadItem[]): ThreadRecord {
    if (this.tasksDirty) {
      this.tasks = replayTasks(this.calls.filter(call => call.id === null || !this.failures.has(call.id)))
      this.tasksDirty = false
    }
    const { waiting, ask, answerComplete, completedTurnId } = this.parsed ?? {}
    return {
      thread: { items, ...(waiting?.length ? { waiting } : {}), ...(ask ? { ask } : {}) },
      tasks: this.tasks,
      ...(this.blocked.length ? { blockedFolders: this.blocked } : {}),
      ...(answerComplete !== undefined ? { answerComplete } : {}),
      ...(completedTurnId ? { completedTurnId } : {}),
    }
  }
}

export interface ThreadCheckpoint {
  size: number
  end: number
  digest: string
  fold: Fold
  imageChars: number
}

type ImagePlan = Map<number, Set<number>>
interface PlannedImages { selected: ImagePlan; digest: string }

/** On overflow keep only image lengths during the first pass. A second streaming pass loads the selected images. */
class Images {
  private lengths = new Map<number, number[]>()
  overflow = false

  constructor(public chars = 0, private readonly selected?: ImagePlan) {}

  collect(items: ThreadItem[], from: number) {
    for (let i = from; i < items.length; i++) {
      const item = items[i]!
      if (item.kind !== 'user' || !item.images?.length) continue
      if (this.selected) {
        this.keep(items, i, item.images.filter((_, index) => this.selected!.get(i)?.has(index)))
        continue
      }
      const lengths = item.images.map(image => image.length)
      this.lengths.set(i, lengths)
      if (this.overflow) {
        this.keep(items, i, [])
        continue
      }
      for (const length of lengths) this.chars += length
      if (this.chars > THREAD_IMAGE_CHARS) {
        this.overflow = true
        for (const index of this.lengths.keys()) this.keep(items, index, [])
      }
    }
  }

  private keep(items: ThreadItem[], i: number, kept: string[]) {
    const item = items[i]!
    if (item.kind !== 'user' || !item.images) return
    if (this.selected) for (const image of kept) this.chars += image.length
    items[i] = withKeptImages(item, kept)
  }

  plan(): ImagePlan {
    const fits = imageBudget(THREAD_IMAGE_CHARS)
    const selected: ImagePlan = new Map()
    for (const [i, lengths] of Array.from(this.lengths).reverse()) {
      for (const [index, length] of lengths.entries()) {
        if (!fits(length)) continue
        let kept = selected.get(i)
        if (!kept) selected.set(i, kept = new Set())
        kept.add(index)
      }
    }
    return selected
  }
}

const batches = (consume: (lines: RecordLine[]) => void) => {
  let lines: RecordLine[] = []
  let chars = 0
  function flush() {
    if (lines.length) consume(lines)
    lines = []
    chars = 0
  }
  function push(line: RecordLine) {
    lines.push(line)
    chars += line.text.length
    if (lines.length === LINE_BATCH || chars >= READ_BYTES) flush()
  }
  return { push, flush }
}

export async function readIncrementalRecord(
  handle: FileHandle, info: Stats, create: () => IncrementalThreadParser, home: string,
  previous?: { checkpoint: ThreadCheckpoint; record: ThreadRecord },
  planned?: PlannedImages,
): Promise<{ record: ThreadRecord; digest: string; checkpoint?: ThreadCheckpoint } | null> {
  const { size } = info
  let hash: Hash | undefined
  if (previous && size > previous.checkpoint.size) {
    hash = await verifiedBytes(handle, previous.checkpoint.end)
    if (hash?.copy().digest('hex') !== previous.checkpoint.digest) hash = undefined
  }
  if (!hash) previous = undefined
  hash ??= createHash('sha256')

  const saved = previous?.checkpoint
  const before = previous?.record.thread.items
  const tail = before?.at(-1)
  const items = tail ? [copyLast(tail)] : []
  const fold = saved?.fold ?? new Fold(create())
  const images = new Images(saved?.imageChars, planned?.selected)
  const batch = batches(lines => images.collect(items, fold.consume(lines, items, home)))
  const start = saved?.end ?? 0
  const splitter = new LineSplitter(line => batch.push(start ? { ...line, offset: start + line.offset } : line))
  // Hash exactly the bytes passed to the parser, including a pending line if it later ends.
  const trailing: Buffer[] = []
  if (!await readThrough(handle, start, size, (bytes, at) => {
    splitter.push(bytes)
    const complete = Math.max(0, start + splitter.next - at)
    if (complete) {
      for (const part of trailing) hash.update(part)
      trailing.length = 0
      hash.update(bytes.subarray(0, complete))
    }
    if (complete < bytes.length) trailing.push(bytes.subarray(complete))
  })) return null
  const end = start + splitter.next
  const checkpointDigest = hash.copy().digest('hex')
  for (const part of trailing) hash.update(part)
  const digest = trailing.length ? hash.digest('hex') : checkpointDigest
  if (planned && planned.digest !== digest) return null

  // A syntactically complete last line is visible even before its newline. Its parser state cannot be committed.
  const pending = splitter.partial()
  const preview = !!pending && !!parseJsonObject(pending.text)
  if (preview) batch.push({ ...pending, offset: end })
  batch.flush()

  if (images.overflow) {
    // A new large image can displace a larger retained one and let a previously omitted small one fit.
    items.length = 0
    return readIncrementalRecord(handle, info, create, home, undefined, saved ? undefined : { selected: images.plan(), digest })
  }
  const sameTail = !!tail && sameItem(tail, items[0]!)
  const suffix = sameTail ? items.slice(1) : items
  const prefix = (before?.length ?? 0) - Number(!!tail && !sameTail)
  let complete = items
  if (before) {
    if (prefix === before.length && !suffix.length) complete = before
    else {
      complete = before.slice(0, prefix)
      for (const item of suffix) complete.push(item)
    }
  }
  if (before) rememberThreadPrefix(before, complete, prefix)
  return {
    record: fold.record(complete),
    digest,
    ...(!preview && { checkpoint: { size, end, digest: checkpointDigest, fold, imageChars: images.chars } }),
  }
}

export async function readIncrementalCompressed(path: string, create: () => IncrementalThreadParser, home: string, selected?: ImagePlan): Promise<ThreadRecord | null> {
  const fold = new Fold(create())
  const items: ThreadItem[] = []
  const images = new Images(0, selected)
  const batch = batches(lines => images.collect(items, fold.consume(lines, items, home)))
  if (!await streamCompressedLines(path, batch.push)) return null
  batch.flush()
  if (!images.overflow) return fold.record(items)
  items.length = 0
  return readIncrementalCompressed(path, create, home, images.plan())
}
