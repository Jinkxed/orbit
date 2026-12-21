/** LevelDB files built by hand, as tests of the reader (src/main/leveldb.ts) need them. */
import { maskedCrc32c } from '../../src/main/leveldb'

const varint = (n: number): Buffer => {
  const out: number[] = []
  for (; n >= 0x80; n = Math.floor(n / 128)) out.push((n & 0x7f) | 0x80)
  out.push(n)
  return Buffer.from(out)
}
const sized = (b: Buffer): Buffer => Buffer.concat([varint(b.length), b])
const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n)
  return b
}

/** A write batch: sequence number, then puts (a value) and deletions (null). */
export function batch(seq: number, ops: [string, string | null][]): Buffer {
  const head = Buffer.alloc(12)
  head.writeBigUInt64LE(BigInt(seq))
  head.writeUInt32LE(ops.length, 8)
  const body = ops.map(([k, v]) => (v === null ? Buffer.concat([Buffer.from([0]), sized(Buffer.from(k, 'latin1'))]) : Buffer.concat([Buffer.from([1]), sized(Buffer.from(k, 'latin1')), sized(Buffer.from(v, 'latin1'))])))
  return Buffer.concat([head, ...body])
}

/** A log file of `records`, each split into fragments as LevelDB writes them across 32 KiB blocks. */
export function log(records: Buffer[], corrupt: number[] = []): Buffer {
  const parts: Buffer[] = []
  let used = 0
  records.forEach((record, r) => {
    let rest = record
    let first = true
    do {
      const left = 32768 - (used % 32768)
      if (left < 7) {
        parts.push(Buffer.alloc(left))
        used += left
        continue
      }
      const take = Math.min(rest.length, left - 7)
      const last = take === rest.length
      const type = first && last ? 1 : first ? 2 : last ? 4 : 3
      const data = rest.subarray(0, take)
      const header = Buffer.alloc(7)
      header.writeUInt32LE((maskedCrc32c(Buffer.from([type]), data) ^ (corrupt.includes(r) ? 1 : 0)) >>> 0)
      header.writeUInt16LE(take, 4)
      header[6] = type
      parts.push(header, data)
      used += 7 + take
      rest = rest.subarray(take)
      first = false
    } while (rest.length)
  })
  return Buffer.concat(parts)
}

/** An internal key: the user key, then its sequence number and type (1 a value, 0 a deletion). */
export function internal(key: string, seq: number, type: 0 | 1): Buffer {
  const tag = Buffer.alloc(8)
  tag.writeBigUInt64LE((BigInt(seq) << 8n) | BigInt(type))
  return Buffer.concat([Buffer.from(key, 'latin1'), tag])
}

/** A block of sorted entries, each key prefix-compressed against the one before, with one restart point. */
function block(entries: [Buffer, Buffer][]): Buffer {
  let prev: Buffer = Buffer.alloc(0)
  const body = entries.map(([k, v]) => {
    let shared = 0
    while (shared < prev.length && shared < k.length && prev[shared] === k[shared]) shared++
    prev = k
    return Buffer.concat([varint(shared), varint(k.length - shared), varint(v.length), k.subarray(shared), v])
  })
  return Buffer.concat([...body, u32(0), u32(1)])
}

/** A snappy stream that is all literals (valid, if not smaller). */
export const snappyLiteral = (data: Buffer): Buffer => {
  const n = data.length - 1
  const tag = n < 60 ? Buffer.from([n << 2]) : Buffer.from([61 << 2, n & 0xff, n >> 8])
  return Buffer.concat([varint(data.length), tag, data])
}

/** A table with one data block per group of entries, the odd ones snappy-compressed. */
export function table(groups: [Buffer, Buffer][][]): Buffer {
  const parts: Buffer[] = []
  let offset = 0
  const index: [Buffer, Buffer][] = []
  groups.forEach((entries, i) => {
    const raw = block(entries)
    const data = i % 2 ? snappyLiteral(raw) : raw
    parts.push(data, Buffer.from([i % 2]), u32(0))
    index.push([entries[entries.length - 1]![0], Buffer.concat([varint(offset), varint(data.length)])])
    offset += data.length + 5
  })
  const indexBlock = block(index)
  const handles = Buffer.concat([varint(0), varint(0), varint(offset), varint(indexBlock.length)])
  const footer = Buffer.concat([handles, Buffer.alloc(40 - handles.length), Buffer.from('57fb808b247547db', 'hex')])
  return Buffer.concat([...parts, indexBlock, Buffer.from([0]), u32(0), footer])
}
