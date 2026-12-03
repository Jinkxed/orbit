// @vitest-environment node
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { codexIndexPath, readCodexIndex } from '../../../src/main/outside/codexIndex'

const A = '019a0000-0000-7000-8000-00000000000a'
const B = '019a0000-0000-7000-8000-00000000000b'

/** One session_index.jsonl line, as Codex appends it. */
const naming = (id: string, name: string): string => `${JSON.stringify({ id, thread_name: name, updated_at: '2026-12-01T20:36:25.937801Z' })}\n`

let home: string
let path: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'orbit-codex-index-'))
  path = codexIndexPath({ CODEX_HOME: home })
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('readCodexIndex', () => {
  it('lives at $CODEX_HOME/session_index.jsonl', () => {
    expect(path).toBe(join(home, 'session_index.jsonl'))
  })

  it('reads the whole file from 0, the last name per thread winning, and resumes past the last line', async () => {
    writeFileSync(path, naming(A, 'First name') + naming(B, 'Other thread') + naming(A, 'Second name'))
    const read = await readCodexIndex(path, 0)
    expect([...read.titles]).toEqual([
      [A, 'Second name'],
      [B, 'Other thread'],
    ])
    expect(read.next).toBe(statSync(path).size)
    expect(read.malformed).toBe(0)
  })

  it('a read from a stored offset sees only the lines appended since', async () => {
    writeFileSync(path, naming(A, 'First name') + naming(B, 'Other thread'))
    const first = await readCodexIndex(path, 0)
    appendFileSync(path, naming(A, 'Renamed in Codex'))
    const second = await readCodexIndex(path, first.next)
    expect([...second.titles]).toEqual([[A, 'Renamed in Codex']])
    expect(second.next).toBe(statSync(path).size)
    // Nothing appended since: nothing read, and the offset stays.
    expect(await readCodexIndex(path, second.next)).toEqual({ titles: new Map(), next: second.next, malformed: 0 })
  })

  it('a file shorter than the stored offset is read again from 0', async () => {
    writeFileSync(path, naming(A, 'First name') + naming(B, 'Other thread') + naming(A, 'Second name'))
    const { next } = await readCodexIndex(path, 0)
    writeFileSync(path, naming(B, 'After a rewrite'))
    const read = await readCodexIndex(path, next)
    expect([...read.titles]).toEqual([[B, 'After a rewrite']])
    expect(read.next).toBe(statSync(path).size)
  })

  it('a line still being written waits for the next read', async () => {
    const whole = naming(A, 'First name')
    const partial = naming(B, 'Being written')
    writeFileSync(path, whole + partial.slice(0, 20))
    const first = await readCodexIndex(path, 0)
    expect([...first.titles]).toEqual([[A, 'First name']])
    expect(first.next).toBe(Buffer.byteLength(whole))
    appendFileSync(path, partial.slice(20))
    const second = await readCodexIndex(path, first.next)
    expect([...second.titles]).toEqual([[B, 'Being written']])
  })

  it('counts offsets in bytes, so names past multi-byte characters resume at the right line', async () => {
    writeFileSync(path, naming(A, 'Café plan, ünïcode'))
    const first = await readCodexIndex(path, 0)
    expect(first.next).toBe(statSync(path).size)
    appendFileSync(path, naming(B, 'Next'))
    expect([...(await readCodexIndex(path, first.next)).titles]).toEqual([[B, 'Next']])
  })

  it('skips and counts lines that are not a naming', async () => {
    writeFileSync(path, `not json\n${JSON.stringify({ id: A })}\n${JSON.stringify({ thread_name: 'No id' })}\n\n${naming(B, 'Kept')}`)
    const read = await readCodexIndex(path, 0)
    expect([...read.titles]).toEqual([[B, 'Kept']])
    expect(read.malformed).toBe(3)
  })

  it('a missing file names nothing and reads from 0 next time', async () => {
    expect(await readCodexIndex(path, 512)).toEqual({ titles: new Map(), next: 0, malformed: 0 })
  })
})
