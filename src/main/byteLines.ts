import type { FileHandle } from 'node:fs/promises'

/** The newline byte records are split on. */
export const NEWLINE = 0x0a

/**
 * Bytes [start, end) followed by `carry` (the cut head of the chunk after it), split where its whole lines begin:
 * `body` holds whole lines from byte `bodyStart` on, and `carry` is the first line, cut when start is past 0 (unless
 * `lineStart` says start is a line start), handed back for the chunk before.
 */
export async function readWindow(
  handle: FileHandle,
  start: number,
  end: number,
  carry: Buffer,
  lineStart = start === 0,
): Promise<{ body: Buffer; bodyStart: number; carry: Buffer }> {
  const buf = Buffer.allocUnsafe(end - start)
  const { bytesRead } = await handle.read(buf, 0, buf.length, start)
  const read = buf.subarray(0, bytesRead)
  const all = carry.length ? Buffer.concat([read, carry]) : read
  if (lineStart) return { body: all, bodyStart: start, carry: Buffer.alloc(0) }
  const nl = all.indexOf(NEWLINE)
  if (nl === -1) return { body: Buffer.alloc(0), bodyStart: end, carry: all }
  return { body: all.subarray(nl + 1), bodyStart: start + nl + 1, carry: all.subarray(0, nl) }
}
