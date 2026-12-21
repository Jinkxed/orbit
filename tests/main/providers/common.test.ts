// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { collectStderr, EventHub, findOnPath, HEARTBEAT_MS, readLastLines, TAIL_MAX_BYTES, withStderr } from '../../../src/main/providers/common'
import type { NormalizedEvent } from '../../../src/main/providers/types'

describe('findOnPath', () => {
  let dir = ''
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = ''
  })

  /** Folders a, b, c under a temp dir, each made with the files given (mode per file). */
  function folders(files: Record<string, Record<string, number>>): string[] {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-path-')))
    return Object.entries(files).map(([name, entries]) => {
      const folder = join(dir, name)
      mkdirSync(folder)
      for (const [file, mode] of Object.entries(entries)) {
        writeFileSync(join(folder, file), '#!/bin/sh\n')
        chmodSync(join(folder, file), mode)
      }
      return folder
    })
  }

  it('takes the first executable on the PATH, in its order', () => {
    const [a, b] = folders({ a: { claude: 0o755 }, b: { claude: 0o755 } })
    expect(findOnPath('claude', [a, b].join(delimiter))).toBe(join(a!, 'claude'))
    expect(findOnPath('claude', [b, a].join(delimiter))).toBe(join(b!, 'claude'))
  })

  it('skips a file that is not executable, a folder of that name, and relative or empty PATH entries', () => {
    const [a, b, c] = folders({ a: { claude: 0o644 }, b: {}, c: { claude: 0o755 } })
    mkdirSync(join(b!, 'claude'))
    expect(findOnPath('claude', ['', '.', 'bin', a, b, c].join(delimiter))).toBe(join(c!, 'claude'))
  })

  it('is null when nothing on the PATH is that command, or the PATH is empty', () => {
    const [a] = folders({ a: { codex: 0o755 } })
    expect(findOnPath('claude', a)).toBeNull()
    expect(findOnPath('claude', '')).toBeNull()
  })

  it('never matches an alias or a shell function of that name: neither is on any PATH', () => {
    // A ~/.zshrc as zsh reads it, defining an alias and a function that a terminal runs like commands.
    const [home, bin] = folders({ home: {}, bin: { 'orbit-real': 0o755 } })
    writeFileSync(join(home!, '.zshrc'), `export PATH="${bin}:$PATH"\nalias orbit-alias-only='orbit-real --foo'\norbit-only-fn() { orbit-real "$@" }\n`)
    const kinds = execFileSync('/bin/zsh', ['-ic', 'whence -w orbit-alias-only orbit-only-fn orbit-real'], { encoding: 'utf8', env: { ...process.env, ZDOTDIR: home }, stdio: ['ignore', 'pipe', 'ignore'] })
    expect(kinds.trim().split('\n').slice(-3)).toEqual(['orbit-alias-only: alias', 'orbit-only-fn: function', 'orbit-real: command'])
    // That shell's PATH finds the binary, never the alias or the function.
    const path = [bin, process.env['PATH']].join(delimiter)
    expect(findOnPath('orbit-real', path)).toBe(join(bin!, 'orbit-real'))
    expect(findOnPath('orbit-alias-only', path)).toBeNull()
    expect(findOnPath('orbit-only-fn', path)).toBeNull()
  })
})

const flush = () => new Promise((r) => setImmediate(r))

describe('collectStderr', () => {
  it('joins partial lines, drops blanks, and flushes the last line on end', async () => {
    const stream = new PassThrough()
    const tail = collectStderr(stream)
    stream.write('first li')
    stream.write('ne\n\n   \nsecond\nlast without newline')
    await flush()
    expect(tail).toEqual(['first line', 'second'])
    stream.end()
    await flush()
    expect(tail).toEqual(['first line', 'second', 'last without newline'])
  })

  it('bounds a growing UTF-8 line and all collected lines including separators', async () => {
    const stream = new PassThrough()
    const tail = collectStderr(stream)
    stream.write('old\n')
    const chunk = Buffer.from('猫'.repeat(1000))
    for (let i = 0; i < 200; i++) stream.write(chunk)
    stream.write(' failed\n')
    expect(tail).toEqual(['猫'.repeat(Math.floor((TAIL_MAX_BYTES - 7) / 3)) + ' failed'])
    stream.end('a'.repeat(TAIL_MAX_BYTES / 2) + '\n' + 'b'.repeat(TAIL_MAX_BYTES / 2) + '\nlast error')
    await flush()
    expect(Buffer.byteLength(tail.join('\n'))).toBeLessThanOrEqual(TAIL_MAX_BYTES)
    expect(tail.at(-1)).toBe('last error')
  })

  it('joins a long unfinished line in linear total work', async () => {
    const stream = new PassThrough()
    const tail = collectStderr(stream)
    const chunk = 'z'.repeat(256)
    const count = 4096
    const join = Array.prototype.join
    let joined = 0
    const spy = vi.spyOn(Array.prototype, 'join').mockImplementation(function (this: string[], separator) {
      const result = join.call(this, separator)
      if (separator === '' && result.startsWith(chunk)) joined += result.length
      return result
    })
    try {
      for (let i = 0; i < count; i++) stream.write(chunk)
      stream.end('end')
      await flush()
    } finally {
      spy.mockRestore()
    }
    expect(joined).toBeGreaterThanOrEqual(chunk.length * count)
    expect(joined).toBeLessThanOrEqual(3 * chunk.length * count)
    expect(tail).toEqual(['z'.repeat(TAIL_MAX_BYTES - 3) + 'end'])
  })

  it('keeps only the last max lines', async () => {
    const stream = new PassThrough()
    const tail = collectStderr(stream, 3)
    stream.end('1\n2\n3\n4\n5\n')
    await flush()
    expect(tail).toEqual(['3', '4', '5'])
  })
})

describe('withStderr', () => {
  it('appends the tail only when there is one', () => {
    expect(withStderr('claude exited (code 1)', [])).toBe('claude exited (code 1)')
    expect(withStderr('claude exited (code 1)', ['a', 'b'])).toBe('claude exited (code 1). Last stderr:\na\nb')
  })
})

describe('EventHub', () => {
  afterEach(() => vi.useRealTimers())

  it('fans out events until unsubscribed', () => {
    const hub = new EventHub()
    const seen: string[] = []
    const off = hub.onEvent((runId, e) => seen.push(`${runId}:${e.type}`))
    hub.emit('r1', { type: 'turn.started' })
    off()
    hub.emit('r1', { type: 'turn.completed' })
    expect(seen).toEqual(['r1:turn.started'])
  })

  it('throttles heartbeats per run, and forget resets the clock', () => {
    vi.useFakeTimers({ now: 10_000 })
    const hub = new EventHub()
    const beats: string[] = []
    hub.onEvent((runId, e: NormalizedEvent) => e.type === 'heartbeat' && beats.push(runId))
    hub.heartbeat('a')
    hub.heartbeat('a')
    hub.heartbeat('b')
    expect(beats).toEqual(['a', 'b'])
    vi.advanceTimersByTime(HEARTBEAT_MS - 1)
    hub.heartbeat('a')
    expect(beats).toEqual(['a', 'b'])
    vi.advanceTimersByTime(1)
    hub.heartbeat('a')
    expect(beats).toEqual(['a', 'b', 'a'])
    hub.forget('b')
    hub.heartbeat('b')
    expect(beats).toEqual(['a', 'b', 'a', 'b'])
  })
})

describe('readLastLines', () => {
  it('reads the last non-blank lines of a file, from a byte offset on, and none of a missing file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-tail-'))
    try {
      const path = join(dir, 'log')
      writeFileSync(path, 'one\ntwo\n\n')
      const from = statSync(path).size
      writeFileSync(path, 'one\ntwo\n\nthree\n  \nfour\nfive')
      expect(readLastLines(path)).toEqual(['one', 'two', 'three', 'four', 'five'])
      expect(readLastLines(path, 2)).toEqual(['four', 'five'])
      expect(readLastLines(path, 20, from)).toEqual(['three', 'four', 'five'])
      expect(readLastLines(join(dir, 'missing'))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads no more than its byte bound from the end, leaving out a line that bound cuts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-tail-'))
    try {
      const path = join(dir, 'log')
      // Megabytes of older output, then the lines that matter.
      writeFileSync(path, `${'x'.repeat(100)}\n`.repeat(20_000) + 'near the end\nlast\n')
      expect(readLastLines(path, 2)).toEqual(['near the end', 'last'])
      expect(readLastLines(path, 3)).toEqual([`${'x'.repeat(100)}`, 'near the end', 'last'])
      // A bound inside a line: that line is cut, so it is left out.
      expect(readLastLines(path, 20, 0, 30)).toEqual(['near the end', 'last'])
      // A single line longer than the bound is never read whole.
      writeFileSync(path, 'y'.repeat(TAIL_MAX_BYTES * 3))
      expect(readLastLines(path)).toEqual([])
      // A bound that falls exactly on a line start keeps that line.
      writeFileSync(path, 'aaaa\nbbbb\n')
      expect(readLastLines(path, 20, 0, 5)).toEqual(['bbbb'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('counts only the lines `keep` accepts, scanning past the rest until it has them or reaches its bound', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-tail-'))
    try {
      const path = join(dir, 'log')
      // The lines that matter, then far more than TAIL_MAX_BYTES of noise that comes after them (lines of about 1 KB).
      const noise = `noise ${'n'.repeat(1100)}\n`
      writeFileSync(path, `${'é'.repeat(5000)}\nreal one\nreal two\n${noise.repeat(200)}`)
      const real = (l: string) => !l.startsWith('noise')
      expect(readLastLines(path, 2, 0, TAIL_MAX_BYTES * 8, real)).toEqual(['real one', 'real two'])
      // Its multibyte line, cut by many chunk boundaries, reads whole.
      expect(readLastLines(path, 3, 0, TAIL_MAX_BYTES * 8, real)).toEqual(['é'.repeat(5000), 'real one', 'real two'])
      // The plain tail of the same bytes holds no real line.
      expect(readLastLines(path, 2, 0, TAIL_MAX_BYTES, real)).toEqual([])
      // From a byte offset on: only what came after it.
      const from = statSync(path).size
      writeFileSync(path, `real three\n${noise}`, { flag: 'a' })
      expect(readLastLines(path, 5, from, TAIL_MAX_BYTES * 8, real)).toEqual(['real three'])
      // A file now shorter than the offset was cut since: what it holds did not come after the offset, so none of it.
      writeFileSync(path, `fresh\n${noise}`)
      expect(readLastLines(path, 5, from, TAIL_MAX_BYTES * 8, real)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
