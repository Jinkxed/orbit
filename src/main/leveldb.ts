import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMissing } from './fsErrors'

/**
 * A read-only LevelDB reader, enough to read what Chromium keeps in one (the page's local storage) from main, with no
 * native module: the live value of every key the folder's tables and logs hold. Format:
 * https://github.com/google/leveldb/blob/main/doc/table_format.md and log_format.md.
 */

class Cursor {
  pos = 0
  constructor(readonly buf: Buffer) {}
  get done(): boolean {
    return this.pos >= this.buf.length
  }
  byte(): number {
    if (this.pos >= this.buf.length) throw new Error('leveldb: read past the end')
    return this.buf[this.pos++]!
  }
  varint(): number {
    let result = 0
    for (let shift = 0; shift < 50; shift += 7) {
      const b = this.byte()
      result += (b & 0x7f) * 2 ** shift
      if (!(b & 0x80)) return result
    }
    throw new Error('leveldb: varint too long')
  }
  take(n: number): Buffer {
    if (n < 0 || this.pos + n > this.buf.length) throw new Error('leveldb: read past the end')
    return this.buf.subarray(this.pos, (this.pos += n))
  }
  /** A varint length, then that many bytes. */
  sized(): Buffer {
    return this.take(this.varint())
  }
}

/** Decompresses a Snappy block (https://github.com/google/snappy/blob/main/format_description.txt). */
export function unsnappy(src: Buffer): Buffer {
  const c = new Cursor(src)
  const out = Buffer.alloc(c.varint())
  let o = 0
  while (!c.done) {
    const tag = c.byte()
    let n: number
    let offset = 0
    switch (tag & 3) {
      case 0: {
        n = tag >> 2
        if (n >= 60) n = c.take(n - 59).readUIntLE(0, n - 59)
        n += 1
        if (o + n > out.length) throw new Error('snappy: literal past the end')
        c.take(n).copy(out, o)
        o += n
        continue
      }
      case 1:
        n = ((tag >> 2) & 7) + 4
        offset = ((tag >> 5) << 8) | c.byte()
        break
      case 2:
        n = (tag >> 2) + 1
        offset = c.take(2).readUInt16LE(0)
        break
      default:
        n = (tag >> 2) + 1
        offset = c.take(4).readUInt32LE(0)
    }
    if (offset === 0 || offset > o || o + n > out.length) throw new Error('snappy: copy out of range')
    // Byte by byte: a copy may overlap what it writes (a run).
    for (let i = 0; i < n; i++, o++) out[o] = out[o - offset]!
  }
  if (o !== out.length) throw new Error('snappy: shorter than its stated length')
  return out
}

const CRC32C = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

/** CRC-32C of `parts`, masked as LevelDB stores it. */
export function maskedCrc32c(...parts: Buffer[]): number {
  let crc = 0xffffffff
  for (const part of parts) for (const b of part) crc = CRC32C[(crc ^ b) & 0xff]! ^ (crc >>> 8)
  crc = (crc ^ 0xffffffff) >>> 0
  return ((((crc >>> 15) | (crc << 17)) >>> 0) + 0xa282ead8) >>> 0
}

/** The keys and values of one block (prefix-compressed entries, then restart points). */
function blockEntries(block: Buffer): [Buffer, Buffer][] {
  if (block.length < 4) throw new Error('leveldb: block too short')
  const end = block.length - 4 - 4 * block.readUInt32LE(block.length - 4)
  if (end < 0) throw new Error('leveldb: bad restart count')
  const c = new Cursor(block.subarray(0, end))
  const entries: [Buffer, Buffer][] = []
  let key = Buffer.alloc(0)
  while (!c.done) {
    const shared = c.varint()
    const unshared = c.varint()
    const valueLength = c.varint()
    if (shared > key.length) throw new Error('leveldb: bad shared key length')
    key = Buffer.concat([key.subarray(0, shared), c.take(unshared)])
    entries.push([key, c.take(valueLength)])
  }
  return entries
}

/** The block a handle (offset and size) names in a table, decompressed. */
function readBlock(table: Buffer, handle: Cursor): Buffer {
  const offset = handle.varint()
  const size = handle.varint()
  if (offset + size + 5 > table.length) throw new Error('leveldb: block past the end of its table')
  const data = table.subarray(offset, offset + size)
  const type = table[offset + size]
  if (type === 0) return data
  if (type === 1) return unsnappy(data)
  throw new Error(`leveldb: compression ${type} is not supported`)
}

const TABLE_MAGIC = Buffer.from('57fb808b247547db', 'hex')

/** Every internal key and value of a table file (.ldb, or .sst from older LevelDB). */
function tableEntries(table: Buffer): [Buffer, Buffer][] {
  if (table.length < 48 || !table.subarray(table.length - 8).equals(TABLE_MAGIC)) throw new Error('leveldb: not a table')
  const footer = new Cursor(table.subarray(table.length - 48))
  footer.varint()
  footer.varint() // the metaindex block, which holds only filters
  return blockEntries(readBlock(table, footer)).flatMap(([, handle]) => blockEntries(readBlock(table, new Cursor(handle))))
}

const LOG_BLOCK = 32768
const enum Fragment {
  Full = 1,
  First = 2,
  Middle = 3,
  Last = 4,
}

/** The records of a log file, its fragments joined; a fragment whose checksum fails (a torn write) drops its record. */
function logRecords(log: Buffer): Buffer[] {
  const records: Buffer[] = []
  let pending: Buffer[] | null = null
  for (let block = 0; block < log.length; block += LOG_BLOCK) {
    const end = Math.min(block + LOG_BLOCK, log.length)
    for (let p = block; p + 7 <= end; ) {
      const length = log.readUInt16LE(p + 4)
      const type = log[p + 6]!
      if (type === 0 || p + 7 + length > end) break
      const data = log.subarray(p + 7, p + 7 + length)
      const intact = log.readUInt32LE(p) === maskedCrc32c(log.subarray(p + 6, p + 7), data)
      p += 7 + length
      if (!intact) {
        pending = null
        continue
      }
      if (type === Fragment.Full) records.push(data)
      else if (type === Fragment.First) pending = [data]
      else if (type === Fragment.Middle) pending?.push(data)
      else if (type === Fragment.Last && pending) {
        records.push(Buffer.concat([...pending, data]))
        pending = null
      }
    }
  }
  return records
}

interface Version {
  seq: bigint
  /** Null for a deletion. */
  value: Buffer | null
}

/** Each key a write batch puts or deletes, at its sequence number. */
function batchEntries(record: Buffer, put: (key: Buffer, version: Version) => void): void {
  if (record.length < 12) throw new Error('leveldb: write batch too short')
  const seq = record.readBigUInt64LE(0)
  const count = record.readUInt32LE(8)
  const c = new Cursor(record.subarray(12))
  for (let i = 0; i < count; i++) {
    const tag = c.byte()
    const key = c.sized()
    if (tag === 1) put(key, { seq: seq + BigInt(i), value: c.sized() })
    else if (tag === 0) put(key, { seq: seq + BigInt(i), value: null })
    else throw new Error(`leveldb: unknown write batch tag ${tag}`)
  }
}

/**
 * The live value of every key in the LevelDB at `dir`, from all its tables and logs, the latest version of each key
 * winning (sequence numbers are global) and deleted keys left out. An empty map when the folder does not exist.
 * Files LevelDB has finished with are removed as it compacts, so every file there is read; one it left behind holds
 * only older versions. A file that cannot be read or parsed is left out and passed to `skipped`, so the rest still
 * counts; a folder that cannot be listed throws.
 */
export function readLevelDb(dir: string, skipped: (name: string, err: unknown) => void): Map<string, Buffer> {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (err) {
    if (isMissing(err)) return new Map()
    throw err
  }
  const latest = new Map<string, Version>()
  for (const name of names) {
    const table = /\.(ldb|sst)$/.test(name)
    if (!table && !name.endsWith('.log')) continue
    // A file's versions count only once all of it parsed: half a file could hide a later deletion.
    const versions: [Buffer, Version][] = []
    const put = (key: Buffer, version: Version): void => void versions.push([key, version])
    try {
      const data = readFileSync(join(dir, name))
      if (table) {
        for (const [internal, value] of tableEntries(data)) {
          if (internal.length < 8) throw new Error('leveldb: internal key too short')
          const tag = internal.readBigUInt64LE(internal.length - 8)
          put(internal.subarray(0, internal.length - 8), { seq: tag >> 8n, value: (tag & 0xffn) === 1n ? value : null })
        }
      } else for (const record of logRecords(data)) batchEntries(record, put)
    } catch (err) {
      skipped(name, err)
      continue
    }
    for (const [key, version] of versions) {
      const id = key.toString('latin1')
      const seen = latest.get(id)
      if (!seen || seen.seq < version.seq) latest.set(id, version)
    }
  }
  const live = new Map<string, Buffer>()
  for (const [id, { value }] of latest) if (value) live.set(id, value)
  return live
}
