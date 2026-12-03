// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { lineSplitter } from '../../src/main/lines'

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
