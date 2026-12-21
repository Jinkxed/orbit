// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { readLevelDb, unsnappy } from '../../src/main/leveldb'
import { batch, internal, log, snappyLiteral, table } from './leveldbFiles'

const dirs: string[] = []
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
function db(files: Record<string, Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-leveldb-'))
  dirs.push(dir)
  for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data)
  return dir
}
/** readLevelDb that fails the test on any file it leaves out. */
const read = (dir: string) => readLevelDb(dir, (name, err) => expect.fail(`${name} left out: ${String(err)}`))
const asText = (m: Map<string, Buffer>) => Object.fromEntries([...m].map(([k, v]) => [k, v.toString('latin1')]))

describe('snappy', () => {
  it('decodes literals, short and long copies, and runs that overlap what they write', () => {
    // "abcd", then copy 4 from 4 back (1-byte offset), then a run: copy 8 from 1 back (2-byte offset).
    const stream = Buffer.from([17, 3 << 2, 0x61, 0x62, 0x63, 0x64, 0b000_000_01, 4, (8 - 1) << 2 | 2, 1, 0, 0 << 2, 0x7a])
    expect(unsnappy(stream).toString()).toBe('abcdabcdddddddddz')
    const long = Buffer.alloc(300, 'x')
    expect(unsnappy(snappyLiteral(long)).equals(long)).toBe(true)
  })

  it('refuses a copy from before the start, and a stream shorter than it says', () => {
    expect(() => unsnappy(Buffer.from([4, 0b000_000_01, 9]))).toThrow('copy out of range')
    expect(() => unsnappy(Buffer.from([9, 0 << 2, 0x61]))).toThrow('shorter')
  })
})

describe('readLevelDb', () => {
  it('reads a log: puts, a deletion, and a record split across blocks', () => {
    const big = 'y'.repeat(70_000)
    const dir = db({ '000003.log': log([batch(1, [['a', '1'], ['b', '2']]), batch(3, [['a', null], ['c', big]]), batch(5, [['d', '4']])]) })
    expect(asText(read(dir))).toEqual({ b: '2', c: big, d: '4' })
  })

  it('drops a record whose checksum fails, as LevelDB does a torn write', () => {
    const dir = db({ '000003.log': log([batch(1, [['a', '1']]), batch(2, [['a', 'torn']])], [1]) })
    expect(asText(read(dir))).toEqual({ a: '1' })
  })

  it('reads tables, plain and snappy blocks, and keeps the newest version of each key across files', () => {
    const dir = db({
      '000005.ldb': table([
        [[internal('a', 1, 1), Buffer.from('old a')], [internal('b', 2, 1), Buffer.from('b')]],
        [[internal('c', 30, 1), Buffer.from('c')], [internal('cc', 4, 1), Buffer.from('cc')]],
      ]),
      // Read after the first table, but its 'c' is older: the sequence number decides, not the file order.
      '000008.ldb': table([[[internal('a', 10, 1), Buffer.from('new a')], [internal('b', 11, 0), Buffer.alloc(0)], [internal('c', 12, 1), Buffer.from('older c')]]]),
      '000009.log': log([batch(20, [['cc', 'from the log']])]),
      'MANIFEST-000007': Buffer.from('not read'),
      CURRENT: Buffer.from('MANIFEST-000007\n'),
    })
    expect(asText(read(dir))).toEqual({ a: 'new a', c: 'c', cc: 'from the log' })
  })

  it('is empty for a folder that does not exist', () => {
    expect(read(join(tmpdir(), 'orbit-no-such-leveldb', 'leveldb')).size).toBe(0)
  })

  it('leaves out, and reports, a file it cannot parse, keeping what the other files hold', () => {
    const unsupported = table([[[internal('a', 50, 1), Buffer.from('in a block it cannot read')]]])
    // The data block's compression byte, just after the block: one this reader does not know.
    unsupported[unsupported.indexOf(Buffer.from('in a block it cannot read')) + 'in a block it cannot read'.length + 8] = 7
    const dir = db({
      '000005.ldb': table([[[internal('a', 1, 1), Buffer.from('kept')]]]),
      '000006.ldb': Buffer.from('not a table'),
      '000007.ldb': unsupported,
      // Its later deletion of 'b' would count only with all of its file: half a file counts for nothing.
      '000008.log': log([batch(9, [['b', null]]), Buffer.concat([batch(10, []).subarray(0, 8), Buffer.from([1, 0, 0, 0, 5])])]),
      '000009.log': log([batch(2, [['b', 'two']])]),
    })
    mkdirSync(join(dir, 'sub.ldb'))
    const skipped = vi.fn()
    expect(asText(readLevelDb(dir, skipped))).toEqual({ a: 'kept', b: 'two' })
    expect(skipped.mock.calls.map(([name, err]) => [name, String(err)]).sort()).toEqual([
      ['000006.ldb', 'Error: leveldb: not a table'],
      ['000007.ldb', 'Error: leveldb: compression 7 is not supported'],
      ['000008.log', 'Error: leveldb: read past the end'],
      ['sub.ldb', expect.stringContaining('EISDIR')],
    ])
  })
})
