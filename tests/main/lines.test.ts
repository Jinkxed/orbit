// @vitest-environment node
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { lineSplitter, readLines } from '../../src/main/lines'

describe('lineSplitter', () => {
  it('calls back once per complete line, joining a line split across chunks, and skips blank lines', () => {
    const lines: string[] = []
    const split = lineSplitter((l) => lines.push(l))
    split('{"a":1}\n\n   \n{"b":')
    expect(lines).toEqual(['{"a":1}'])
    split('2')
    split('}\n{"c":3}\n')
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}'])
  })

  it('holds a character split across buffer chunks until its rest arrives', () => {
    const lines: string[] = []
    const split = lineSplitter((l) => lines.push(l))
    const bytes = Buffer.from('é\n')
    split(bytes.subarray(0, 1))
    split(bytes.subarray(1))
    expect(lines).toEqual(['é'])
  })

  it('flush hands over a final line with no newline, once, and nothing when only blanks are left', () => {
    const lines: string[] = []
    const split = lineSplitter((l) => lines.push(l))
    split('done\nla')
    split('st')
    split.flush()
    split.flush()
    expect(lines).toEqual(['done', 'last'])
    split('  ')
    split.flush()
    expect(lines).toEqual(['done', 'last'])
  })
})

describe('readLines', () => {
  it('splits at newlines only, keeping U+2028 and U+2029 inside a line, flushes the last line, and ends once', async () => {
    const input = new PassThrough()
    const lines: string[] = []
    let ends = 0
    readLines(input, (l) => lines.push(l), () => ends++)
    input.write('{"a":"x\u2028y"}\n{"b":')
    input.end('"z\u2029"}')
    await new Promise((r) => input.once('close', r))
    expect(lines).toEqual(['{"a":"x\u2028y"}', '{"b":"z\u2029"}'])
    expect(ends).toBe(1)
  })

  it('reads a line that \\r\\n ends without its \\r', async () => {
    const input = new PassThrough()
    const lines: string[] = []
    readLines(input, (l) => lines.push(l))
    input.end('{"a":1}\r\n{"b":2}\r\n')
    await new Promise((r) => input.once('close', r))
    expect(lines).toEqual(['{"a":1}', '{"b":2}'])
  })
})
