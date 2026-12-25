import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream'
import { createZstdDecompress } from 'node:zlib'
import { NEWLINE } from '../../byteLines'
import { isMissing } from '../../fsErrors'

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
    const partial = this.partial()
    if (partial) this.onLine(partial)
    this.next += this.held
    this.held = 0
    this.pieces = []
  }

  partial(): RecordLine | undefined {
    if (this.held) return { text: Buffer.concat(this.pieces).toString('utf8'), offset: this.next }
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

/**
 * How much image data a thread carries, newest images first; older ones are counted on their message (imagesOmitted).
 * A whole thread holds every image its record holds, inline (Claude, Codex) or named by path (Gemini).
 */
export const THREAD_IMAGE_CHARS = 16 * 1024 * 1024
