// @vitest-environment node
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseJsonObject, readLinesFrom, readTailLines, readThread, recordEnd, type RecordLine } from '../../../../src/main/outside/thread/tail'
import type { ParsedThread, ThreadItem } from '../../../../src/shared/thread'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-thread-tail-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** Each line's text as a user item, counting how often it is called. */
const counting = () => {
  const parse = vi.fn((lines: RecordLine[]): ParsedThread => ({
    items: lines.map((l): ThreadItem => ({ kind: 'user', id: `@${l.offset}`, text: l.text, at: null })),
    taskCalls: [],
  }))
  return parse
}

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
    expect((await readThread(path, parse))!.items.map((i) => (i.kind === 'user' ? i.text : ''))).toEqual(['one', 'two'])
    // Same size, new content: the moved mtime alone sends it back to the file.
    writeFileSync(path, 'uno\ndos\n')
    utimesSync(path, new Date(), new Date(Date.now() + 60_000))
    expect((await readThread(path, parse))!.items.map((i) => (i.kind === 'user' ? i.text : ''))).toEqual(['uno', 'dos'])
    expect(parse).toHaveBeenCalledTimes(3)
  })

  it('a different parser does not take another parser’s cached thread', async () => {
    const path = join(root, 'c.jsonl')
    writeFileSync(path, 'one\n')
    await readThread(path, counting())
    const other = vi.fn((): ParsedThread => ({ items: [], taskCalls: [] }))
    expect(await readThread(path, other)).toEqual({ items: [], truncated: false })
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
  it('reads a line the window starts inside whole when it is long, such as a message with an image inline', async () => {
    const path = join(root, 'long.jsonl')
    const long = `image:${'A'.repeat(300)}`
    writeFileSync(path, `first\n${long}\nlast\n`)
    // A 100-byte window starts inside the long line.
    const tail = await readTailLines(path, 100, 1000)
    expect(tail!.lines.map((l) => l.text)).toEqual([long, 'last'])
    expect(tail!.from).toBe('first\n'.length)
    expect(tail!.truncated).toBe(true)
  })

  it('drops a cut line that reaches further back than the limit', async () => {
    const path = join(root, 'huge.jsonl')
    writeFileSync(path, `first\nimage:${'A'.repeat(300)}\nlast\n`)
    const tail = await readTailLines(path, 100, 50)
    expect(tail!.lines.map((l) => l.text)).toEqual(['last'])
    expect(tail!.truncated).toBe(true)
  })

  it('by default drops a cut long line, so small polling windows never read back into it', async () => {
    const path = join(root, 'poll.jsonl')
    writeFileSync(path, `first\nimage:${'A'.repeat(300)}\nlast\n`)
    const tail = await readTailLines(path, 100)
    expect(tail!.lines.map((l) => l.text)).toEqual(['last'])
    expect(tail!.from).toBe(`first\nimage:${'A'.repeat(300)}\n`.length)
  })

  it('keeps a whole first line when the window starts exactly where it starts', async () => {
    const path = join(root, 'exact.jsonl')
    writeFileSync(path, 'aaaa\nbbbb\ncccc\n')
    const tail = await readTailLines(path, 10, 0)
    expect(tail!.lines.map((l) => l.text)).toEqual(['bbbb', 'cccc'])
    expect(tail!.from).toBe(5)
  })

  it('reads from the record start when the cut line is the first line', async () => {
    const path = join(root, 'start.jsonl')
    const long = 'B'.repeat(200)
    writeFileSync(path, `${long}\nend\n`)
    const tail = await readTailLines(path, 50, 1000)
    expect(tail!.lines.map((l) => l.text)).toEqual([long, 'end'])
    expect(tail!.truncated).toBe(false)
  })
})
