// @vitest-environment node
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  parseJsonObject,
  readLinesFrom,
  readTailLines,
  readThread,
  readThreadRecord,
  recordEnd,
  splitLines,
  streamCompressedLines,
  COMPRESSED_SUFFIX,
  LineSplitter,
  FOLD_CHUNK_BYTES,
  THREAD_IMAGE_CHARS,
  THREAD_LIVE_MAX_BYTES,
  THREAD_TAIL_BYTES,
  type RecordLine,
} from '../../../../src/main/outside/thread/tail'
import type { ParsedThread, ThreadItem } from '../../../../src/shared/thread'
import { threadChanges } from '../../../../src/shared/threadChanges'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-thread-tail-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** Each line's text as a user item, counting how often it is called. */
const counting = () => {
  const parse = vi.fn((lines: RecordLine[], _path?: string): ParsedThread => ({
    items: lines.map((l): ThreadItem => ({ kind: 'user', id: `@${l.offset}`, text: l.text, at: null })),
    taskCalls: [],
  }))
  return parse
}

/** The text each user item of a thread holds, in order. */
const texts = (items: ThreadItem[] | undefined): string[] => (items ?? []).map((i) => (i.kind === 'user' ? i.text : ''))

describe('readThread', () => {
  it('returns the last parse of a record whose size and mtime are unchanged, without parsing again', async () => {
    const path = join(root, 'a.jsonl')
    writeFileSync(path, 'one\n')
    const parse = counting()
    const first = await readThread(path, parse)
    const second = await readThread(path, parse)
    expect(second).toBe(first)
    expect(parse).toHaveBeenCalledTimes(1)
  })

  it('parses again when the record grows or its mtime moves', async () => {
    const path = join(root, 'b.jsonl')
    writeFileSync(path, 'one\n')
    const parse = counting()
    await readThread(path, parse)
    appendFileSync(path, 'two\n')
    expect(texts((await readThread(path, parse))?.items)).toEqual(['one', 'two'])
    // Same size, new content: the moved mtime alone sends it back to the file.
    writeFileSync(path, 'uno\ndos\n')
    utimesSync(path, new Date(), new Date(Date.now() + 60_000))
    expect(texts((await readThread(path, parse))?.items)).toEqual(['uno', 'dos'])
    expect(parse).toHaveBeenCalledTimes(3)
  })

  it('a different parser does not take another parser’s cached thread', async () => {
    const path = join(root, 'c.jsonl')
    writeFileSync(path, 'one\n')
    await readThread(path, counting())
    const other = vi.fn((): ParsedThread => ({ items: [], taskCalls: [] }))
    expect(await readThread(path, other)).toEqual({ items: [] })
    expect(other).toHaveBeenCalledTimes(1)
  })

  it('is null once the record is gone, also after a cached read', async () => {
    const path = join(root, 'd.jsonl')
    writeFileSync(path, 'one\n')
    const parse = counting()
    await readThread(path, parse)
    rmSync(path)
    expect(await readThread(path, parse)).toBeNull()
  })

  it('keeps at most 20 records: the oldest read is parsed again', async () => {
    const parse = counting()
    const paths = Array.from({ length: 21 }, (_, i) => {
      const path = join(root, `r${i}.jsonl`)
      writeFileSync(path, `line ${i}\n`)
      return path
    })
    for (const path of paths) await readThread(path, parse)
    expect(parse).toHaveBeenCalledTimes(21)
    await readThread(paths[20]!, parse)
    expect(parse).toHaveBeenCalledTimes(21)
    await readThread(paths[0]!, parse)
    expect(parse).toHaveBeenCalledTimes(22)
  })
})

/** `count` lines of about 1 KB each, named `${name}-<n>`, joined with a newline after each. */
const kbLines = (name: string, count: number): string =>
  Array.from({ length: count }, (_, i) => `${name}-${i} ${'x'.repeat(1000)}\n`).join('')
/** What a parse of the whole record gives with the line-per-item parser: every line, in order. */
const allLines = (path: string): string[] => readFileSync(path, 'utf8').split('\n').filter(Boolean)
/** The lowest offset among the lines one parse call was given. */
const firstOffset = (lines: RecordLine[]): number => Math.min(...lines.map((l) => l.offset))
/** Where the live window starts: the last parse of a read is the window's. */
const windowStart = (parse: ReturnType<typeof counting>): number => firstOffset(parse.mock.calls.at(-1)![0])

describe('readThread on a record larger than its live window', () => {
  const tailLines = Math.ceil(THREAD_TAIL_BYTES / 1024)

  it('shows every line, the ones folded before the live window included', async () => {
    const path = join(root, 'big.jsonl')
    writeFileSync(path, kbLines('old', tailLines * 3))
    const parse = counting()
    expect(texts((await readThread(path, parse))?.items)).toEqual(allLines(path))
    expect(windowStart(parse)).toBeGreaterThan(0)
  })

  it('never parses a folded line again as the record grows, within its window or past it', async () => {
    const path = join(root, 'grows.jsonl')
    writeFileSync(path, kbLines('old', tailLines * 3))
    const parse = counting()
    await readThread(path, parse)
    const folded = windowStart(parse)
    appendFileSync(path, kbLines('new', 10))
    parse.mockClear()
    expect(texts((await readThread(path, parse))?.items)).toEqual(allLines(path))
    for (const [lines] of parse.mock.calls) expect(firstOffset(lines)).toBeGreaterThanOrEqual(folded)
    // Past its cap the window's older part is folded: still nothing folded before is parsed again.
    appendFileSync(path, kbLines('more', Math.ceil(THREAD_LIVE_MAX_BYTES / 1024)))
    parse.mockClear()
    expect(texts((await readThread(path, parse))?.items)).toEqual(allLines(path))
    for (const [lines] of parse.mock.calls) expect(firstOffset(lines)).toBeGreaterThanOrEqual(folded)
    expect(windowStart(parse)).toBeGreaterThan(folded)
  })

  it('skips comparing a verified fold and invalidates it after a rewrite followed by growth', async () => {
    const path = join(root, 'verified.jsonl')
    const contents = kbLines('old', tailLines * 3)
    writeFileSync(path, contents)
    const parse = counting()
    const first = (await readThread(path, parse))!.items
    const firstItem = first[0]
    const read = vi.fn(() => firstItem)
    Object.defineProperty(first, 0, { get: read })
    const extra = kbLines('new', 1)
    appendFileSync(path, extra)
    const second = (await readThread(path, parse))!.items
    expect(threadChanges(first, second)).toMatchObject({ prefix: first.length, items: [second.at(-1)] })
    expect(read).not.toHaveBeenCalled()
    writeFileSync(path, 'edited' + contents.slice(6) + extra + extra)
    const rewritten = (await readThread(path, parse))!.items
    expect(texts(rewritten)[0]).toMatch(/^edited/)
    expect(threadChanges(second, rewritten).prefix).toBe(0)
  })

  it('reads and parses a large record a chunk at a time, never all of it at once', async () => {
    const path = join(root, 'chunks.jsonl')
    writeFileSync(path, kbLines('old', Math.ceil((FOLD_CHUNK_BYTES * 2.5) / 1024)))
    const parse = counting()
    expect(texts((await readThread(path, parse))?.items)).toEqual(allLines(path))
    const bytes = parse.mock.calls.map(([lines]) => lines.reduce((n, l) => n + Buffer.byteLength(l.text) + 1, 0))
    expect(Math.max(...bytes)).toBeLessThanOrEqual(FOLD_CHUNK_BYTES)
    // Every stretch is parsed with the record's path (what a Gemini record's images load by); a turn probe is not.
    for (const [lines, at] of parse.mock.calls) expect(at).toBe(lines.length > 1 ? path : undefined)
  })

  it('reads a line longer than a chunk whole (a message with an image inline), still leaving the live window its tail', async () => {
    const path = join(root, 'long.jsonl')
    const long = `image:${'A'.repeat(FOLD_CHUNK_BYTES + 1000)}`
    // Reading the long line whole brings the lines after it too: those past the window's edge are not folded.
    writeFileSync(path, `first\n${long}\n${kbLines('old', Math.ceil(tailLines * 1.5))}`)
    const parse = counting()
    expect(texts((await readThread(path, parse))?.items)).toEqual(allLines(path))
    const live = parse.mock.calls.at(-1)![0]
    expect(live.reduce((n, l) => n + Buffer.byteLength(l.text) + 1, 0)).toBeGreaterThanOrEqual(THREAD_TAIL_BYTES - 2048)
  })

  it('reads a record replaced by another, larger file anew, keeping nothing it folded', async () => {
    const path = join(root, 'replaced.jsonl')
    writeFileSync(path, kbLines('old', tailLines * 3))
    const parse = counting()
    await readThread(path, parse)
    rmSync(path)
    writeFileSync(path, kbLines('neu', tailLines * 4))
    const thread = await readThread(path, parse)
    expect(texts(thread?.items)).toEqual(allLines(path))
    expect(texts(thread?.items).some((t) => t.startsWith('old-'))).toBe(false)
  })

  it('a read asked for while a large record is folded waits for that fold and keeps it', async () => {
    const path = join(root, 'together.jsonl')
    writeFileSync(path, kbLines('old', Math.ceil((FOLD_CHUNK_BYTES * 1.5) / 1024)))
    const parse = counting()
    const [first, second] = await Promise.all([readThread(path, parse), readThread(path, parse)])
    expect(second).toBe(first)
    // The record's first chunk was parsed once, not once per read.
    expect(parse.mock.calls.filter(([lines]) => lines.length > 1 && lines[0]!.offset === 0)).toHaveLength(1)
  })

  it('carries at most THREAD_IMAGE_CHARS of images, newest first, counting the older ones on their messages', async () => {
    const path = join(root, 'images.jsonl')
    const image = (n: number) => `data:image/png;base64,${String(n).repeat(7 * 1024 * 1024)}`
    // One message per line, each with one image of about 7M characters: the newest two fit the budget.
    writeFileSync(path, [1, 2, 3].map((n) => `shot ${n}\n`).join(''))
    const withImage = vi.fn(
      (lines: RecordLine[]): ParsedThread => ({
        items: lines.map((l): ThreadItem => ({ kind: 'user', id: `@${l.offset}`, text: l.text, at: null, images: [image(Number(l.text.at(-1)))] })),
        taskCalls: [],
      }),
    )
    const items = (await readThread(path, withImage))!.items
    expect(items.map((i) => (i.kind === 'user' ? [i.images?.length ?? 0, i.imagesOmitted ?? 0] : null))).toEqual([
      [0, 1],
      [1, 0],
      [1, 0],
    ])
    expect(THREAD_IMAGE_CHARS).toBeLessThan(3 * image(1).length)
  })

  it('reads a record rewritten in place (no larger, mtime moved) anew, keeping nothing it folded', async () => {
    const path = join(root, 'rewritten.jsonl')
    writeFileSync(path, kbLines('old', tailLines * 3))
    const parse = counting()
    await readThread(path, parse)
    writeFileSync(path, kbLines('neu', tailLines * 3))
    utimesSync(path, new Date(), new Date(Date.now() + 60_000))
    const thread = await readThread(path, parse)
    expect(texts(thread?.items)).toEqual(allLines(path))
    expect(texts(thread?.items).some((t) => t.startsWith('old-'))).toBe(false)
  })
})

describe('parseJsonObject', () => {
  it('parses a JSON object and refuses anything else', () => {
    expect(parseJsonObject('{"a":1}')).toEqual({ a: 1 })
    for (const bad of ['{"a":', '42', '"s"', 'null', '', 7, undefined]) expect(parseJsonObject(bad)).toBeNull()
  })
})

describe('readLinesFrom', () => {
  it('reads the whole lines appended since an offset, leaving a line still being written for the next read', async () => {
    const path = join(root, 'b.jsonl')
    writeFileSync(path, 'old\n')
    expect(await readLinesFrom(path, 4)).toEqual({ lines: [], next: 4, size: 4 })
    appendFileSync(path, 'first\nsec')
    const one = await readLinesFrom(path, 4)
    expect(one).toEqual({ lines: [{ text: 'first', offset: 4 }], next: 10, size: 13 })
    appendFileSync(path, 'ond\n')
    expect(await readLinesFrom(path, one!.next)).toEqual({ lines: [{ text: 'second', offset: 10 }], next: 17, size: 17 })
    expect(await readLinesFrom(join(root, 'missing.jsonl'), 0)).toBeNull()
  })

  it('reads at most maxBytes, ending at the last whole line inside them', async () => {
    const path = join(root, 'c.jsonl')
    writeFileSync(path, 'one\ntwo\nthree\n')
    expect(await readLinesFrom(path, 0, 9)).toEqual({ lines: [{ text: 'one', offset: 0 }, { text: 'two', offset: 4 }], next: 8, size: 14 })
    expect(await readLinesFrom(path, 8, 3)).toEqual({ lines: [], next: 8, size: 14 })
  })

  it('partial: reads the line still being written too, as far as it goes', async () => {
    const path = join(root, 'partial.jsonl')
    writeFileSync(path, 'one\ntw')
    expect(await readLinesFrom(path, 0, Infinity, true)).toEqual({ lines: [{ text: 'one', offset: 0 }, { text: 'tw', offset: 4 }], next: 6, size: 6 })
  })
})

describe('recordEnd', () => {
  it('finds where the last whole line ends reading only the tail of a large record', async () => {
    const path = join(root, 'big.jsonl')
    const line = `${'x'.repeat(1023)}\n`
    writeFileSync(path, line.repeat(16 * 1024) + 'half a line')
    const size = 16 * 1024 * 1024 + 'half a line'.length
    const probe = await open(path, 'r')
    const proto = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => Promise<{ bytesRead: number }> }
    await probe.close()
    let bytes = 0
    const original = proto.read
    const spy = vi.spyOn(proto, 'read').mockImplementation(async function (this: unknown, ...args: unknown[]) {
      const r = await original.apply(this, args)
      bytes += r.bytesRead
      return r
    })
    try {
      expect(await recordEnd(path)).toBe(16 * 1024 * 1024)
    } finally {
      spy.mockRestore()
    }
    expect(bytes).toBeLessThanOrEqual(64 * 1024)
    expect(size).toBeGreaterThan(bytes * 100)
    expect(await recordEnd(join(root, 'none.jsonl'))).toBe(0)
    writeFileSync(join(root, 'one.jsonl'), 'no newline yet')
    expect(await recordEnd(join(root, 'one.jsonl'))).toBe(0)
  })
})

describe('readTailLines', () => {
  it('drops a cut long line, so small polling windows never read back into it', async () => {
    const path = join(root, 'poll.jsonl')
    writeFileSync(path, `first\nimage:${'A'.repeat(300)}\nlast\n`)
    const tail = await readTailLines(path, 100)
    expect(tail!.lines.map((l) => l.text)).toEqual(['last'])
    expect(tail!.from).toBe(`first\nimage:${'A'.repeat(300)}\n`.length)
  })

  it('keeps a whole first line when the window starts exactly where it starts', async () => {
    const path = join(root, 'exact.jsonl')
    writeFileSync(path, 'aaaa\nbbbb\ncccc\n')
    const tail = await readTailLines(path, 10)
    expect(tail!.lines.map((l) => l.text)).toEqual(['bbbb', 'cccc'])
    expect(tail!.from).toBe(5)
  })
})

describe('streamCompressedLines', () => {
  /** A compressed record of `lines`, each ended by a newline unless `unended` (its last line has none). */
  const compressed = (lines: string[], unended = false): string => {
    const path = join(root, 'rollout.jsonl.zst')
    writeFileSync(path, zstdCompressSync(Buffer.from(lines.join('\n') + (unended ? '' : '\n'))))
    return path
  }
  const read = async (path: string) => {
    const lines: RecordLine[] = []
    const end = await streamCompressedLines(path, (line) => lines.push(line))
    return { lines, end }
  }

  it('gives every whole line with its decompressed offset, and where the last one ends', async () => {
    const path = compressed(['first', 'second line', 'third'])
    expect(await read(path)).toEqual({
      lines: [
        { text: 'first', offset: 0 },
        { text: 'second line', offset: 6 },
        { text: 'third', offset: 18 },
      ],
      end: { next: 24, cut: false },
    })
  })

  it('gives a last line with no newline whole, as the record is never written again, and ends past it', async () => {
    const path = compressed(['first', 'last not ended'], true)
    expect(await read(path)).toEqual({
      lines: [
        { text: 'first', offset: 0 },
        { text: 'last not ended', offset: 6 },
      ],
      end: { next: 20, cut: false },
    })
  })

  it('reads a line that spans many decompressed chunks whole', async () => {
    const long = 'x'.repeat(3 * 1024 * 1024)
    const path = compressed(['a', long, 'b'])
    const { lines, end } = await read(path)
    expect(lines.map((l) => [l.offset, l.text.length])).toEqual([
      [0, 1],
      [2, long.length],
      [3 + long.length, 1],
    ])
    expect(end).toEqual({ next: 5 + long.length, cut: false })
  })

  it('is null for a record that does not exist', async () => {
    expect(await read(join(root, 'gone.jsonl.zst'))).toEqual({ lines: [], end: null })
  })

  it('ends once stopped, with the whole lines it read so far, cut short', async () => {
    // About 3 MB decompressed: several chunks, so the read is asked between them.
    const all = Array.from({ length: 3000 }, (_, i) => `line-${i} ${'y'.repeat(1000)}`)
    const path = compressed(all)
    const lines: RecordLine[] = []
    const end = await streamCompressedLines(path, (line) => lines.push(line), () => lines.length > 0)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.length).toBeLessThan(all.length)
    expect(lines.map((l) => l.text)).toEqual(all.slice(0, lines.length))
    expect(end).toEqual({ next: lines.at(-1)!.offset + Buffer.byteLength(lines.at(-1)!.text) + 1, cut: true })
  })
})

describe('LineSplitter', () => {
  /** `text` pushed `size` bytes at a time: its lines and where the last whole one ends, then both once it is ended. */
  const split = (text: Buffer, size: number) => {
    const lines: RecordLine[] = []
    const splitter = new LineSplitter((line) => lines.push(line))
    for (let at = 0; at < text.length; at += size) splitter.push(text.subarray(at, at + size))
    const pushed = { lines: [...lines], next: splitter.next }
    splitter.end()
    return { pushed, ended: { lines, next: splitter.next } }
  }

  it('gives the lines splitLines gives, whatever the chunk size, and a last line with no newline once ended', () => {
    // An empty line, a two-byte and a three-byte character that chunks can cut, and a last line not ended.
    const text = Buffer.from('a\n\nbb\nccc\ndddd\né€ end\nlast not ended')
    const end = text.lastIndexOf(0x0a) + 1
    for (const size of [1, 2, 3, 5, 8, 64]) {
      expect(split(text, size)).toEqual({
        pushed: { lines: splitLines(text, 0, 0, end), next: end },
        ended: { lines: splitLines(text, 0, 0, text.length), next: text.length },
      })
    }
    // Ended after its last newline, nothing more is given.
    expect(split(text.subarray(0, end), 3).ended).toEqual({ lines: splitLines(text, 0, 0, end), next: end })
  })

  it('joins a 20 MB line pushed 1 KiB at a time once, whole and at its offset, as the lines around it', () => {
    // Joined anew on every chunk (and searched again from its start), this line would be copied about 200 GB.
    const long = 'z'.repeat(20 * 1024 * 1024)
    const text = Buffer.from(`head\n${long}\ntail\n`)
    const { lines, next } = split(text, 1024).pushed
    expect(lines.map((l) => [l.offset, l.text.length])).toEqual([
      [0, 4],
      [5, long.length],
      [6 + long.length, 4],
    ])
    expect(lines[1]!.text === long).toBe(true)
    expect([lines[0]!.text, lines[2]!.text]).toEqual(['head', 'tail'])
    expect(next).toBe(text.length)
  })
})

describe('readThreadRecord on a compressed record', () => {
  /** The same text as a plain record and as a compressed one (its path with COMPRESSED_SUFFIX). */
  const both = (name: string, text: string) => {
    const plain = join(root, `${name}.jsonl`)
    writeFileSync(plain, text)
    writeFileSync(plain + COMPRESSED_SUFFIX, zstdCompressSync(Buffer.from(text)))
    return { plain, compressed: plain + COMPRESSED_SUFFIX }
  }

  it('reads the same thread and task list as the same lines in a plain record', async () => {
    const { plain, compressed } = both('small', 'one\ntwo\n\nthree\n')
    const record = await readThreadRecord(compressed, counting())
    expect(texts(record?.thread.items)).toEqual(['one', 'two', 'three'])
    expect(record).toEqual(await readThreadRecord(plain, counting()))
  })

  it('reads a last line with no newline, as a plain record reads the line still being written', async () => {
    const { plain, compressed } = both('unended', 'one\ntwo')
    const record = await readThreadRecord(compressed, counting())
    expect(texts(record?.thread.items)).toEqual(['one', 'two'])
    expect(record).toEqual(await readThreadRecord(plain, counting()))
  })

  it('folds a record larger than its live window a chunk at a time, as a plain one, never parsing it whole', async () => {
    const { plain, compressed } = both('large', kbLines('old', Math.ceil((FOLD_CHUNK_BYTES * 2.5) / 1024)))
    const parse = counting()
    const record = await readThreadRecord(compressed, parse)
    expect(texts(record?.thread.items)).toEqual(allLines(plain))
    expect(record).toEqual(await readThreadRecord(plain, counting()))
    const bytes = parse.mock.calls.map(([lines]) => lines.reduce((n, l) => n + Buffer.byteLength(l.text) + 1, 0))
    expect(Math.max(...bytes)).toBeLessThanOrEqual(FOLD_CHUNK_BYTES)
    // The live window is the record's tail, as a plain record's is.
    expect(windowStart(parse)).toBeGreaterThan(0)
    expect(statSync(plain).size - windowStart(parse)).toBeGreaterThanOrEqual(THREAD_TAIL_BYTES)
  })

  it('is decompressed once while its file is unchanged, and is null once it is gone', async () => {
    const { compressed } = both('cached', 'one\n')
    const parse = counting()
    const first = await readThreadRecord(compressed, parse)
    expect(await readThreadRecord(compressed, parse)).toBe(first)
    expect(parse).toHaveBeenCalledTimes(1)
    rmSync(compressed)
    expect(await readThreadRecord(compressed, parse)).toBeNull()
  })
})
