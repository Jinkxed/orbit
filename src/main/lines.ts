import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

/** A chunk handler that calls its line callback for each complete line; `flush` hands over a final partial line. */
export interface LineSplitter {
  (chunk: Buffer | string): void
  /** Calls the line callback with what is left after the last newline, if it is not blank. */
  flush(): void
}

/** Keep a UTF-8 suffix without starting in the middle of a character. */
function suffix(text: string, limit: number): string {
  const bytes = Buffer.from(text)
  let start = bytes.length - limit
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++
  return bytes.toString('utf8', start)
}

/**
 * Splits a stream's chunks into lines for `onLine`, skipping blank ones. A partial line (and a character split across
 * chunks) is held until the rest arrives; each chunk is searched for newlines once, and a line that spans chunks is
 * joined once, when its newline comes. With a byte limit, keep only the end of a long line, trimming
 * unfinished lines in batches so an endless line costs bounded space and linear work.
 */
export function lineSplitter(onLine: (line: string) => void, maxBytes?: number): LineSplitter {
  const decoder = new StringDecoder('utf8')
  let partial: string[] = []
  let size = 0
  const take = (tail: string) => {
    let line = tail
    if (partial.length) {
      partial.push(tail)
      line = partial.join('')
      partial = []
      size = 0
    }
    if (maxBytes !== undefined && Buffer.byteLength(line) > maxBytes) line = suffix(line, maxBytes)
    if (line.trim()) onLine(line)
  }
  const split = (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let start = 0
    for (let nl = text.indexOf('\n'); nl !== -1; nl = text.indexOf('\n', start)) {
      const tail = text.slice(start, nl)
      start = nl + 1
      take(tail)
    }
    if (start === text.length) return
    const rest = text.slice(start)
    partial.push(rest)
    if (maxBytes !== undefined) {
      size += Buffer.byteLength(rest)
      if (size > 2 * maxBytes) {
        partial = [suffix(partial.join(''), maxBytes)]
        size = Buffer.byteLength(partial[0]!)
      }
    }
  }
  return Object.assign(split, { flush: () => take(decoder.end()) })
}

/**
 * Calls `onLine` for each non-blank line `input` carries (without its `\r` when `\r\n` ends it), the last one also when
 * no newline ends it, then `onEnd` once
 * the stream ends or closes. Lines split at `\n` only: node:readline also splits at U+2028 and U+2029, which JSON
 * leaves unescaped inside strings, so a JSON message holding one was cut into pieces that do not parse and lost.
 */
export function readLines(input: Readable, onLine: (line: string) => void, onEnd?: () => void): void {
  // A \r\n ends a line as a \n does.
  const split = lineSplitter((line) => onLine(line.endsWith('\r') ? line.slice(0, -1) : line))
  let ended = false
  const end = () => {
    if (ended) return
    ended = true
    split.flush()
    onEnd?.()
  }
  input.on('data', split)
  input.once('end', end)
  input.once('close', end)
}
