// @vitest-environment node
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeMovedOn } from '../../../src/main/approvals/claudeMovedOn'
import type { ForwardedRequest } from '../../../src/main/approvals/protocol'

let root: string
let path: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-moved-'))
  path = join(root, 's.jsonl')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const req = (over: Partial<ForwardedRequest> = {}): ForwardedRequest => ({
  provider: 'claude',
  wait: 1800,
  sessionId: 's',
  transcriptPath: path,
  cwd: null,
  tool: 'Bash',
  input: { command: 'npm test', description: 'Run tests' },
  suggestions: [],
  ...over,
})

const use = (id: string, input: unknown, name = 'Bash') => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })
const result = (id: string) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })
const write = (...lines: string[]) => writeFileSync(path, `${lines.join('\n')}\n`)

const once = (r: ForwardedRequest = req()) => claudeMovedOn(r)()

describe('claudeMovedOn', () => {
  it('has not moved on while the matching call has no result', async () => {
    write(use('t1', { description: 'Run tests', command: 'npm test' }))
    expect(await once()).toBe(false)
  })

  it('has moved on once the matching call (same input, any key order) has a result', async () => {
    write(use('t1', { description: 'Run tests', command: 'npm test' }))
    appendFileSync(path, `${result('t1')}\n`)
    expect(await once()).toBe(true)
  })

  it('a result for another call in the same batch is not this one moving on', async () => {
    write(use('t0', { file_path: '/a' }, 'Read'), use('t1', { command: 'npm test', description: 'Run tests' }), result('t0'))
    expect(await once()).toBe(false)
  })

  it('the same command run before and answered does not count for the newest call', async () => {
    write(use('t1', { command: 'npm test', description: 'Run tests' }), result('t1'), use('t2', { command: 'npm test', description: 'Run tests' }))
    expect(await once()).toBe(false)
  })

  it('a call not in the record yet has not moved on; a record that is gone has', async () => {
    write('not json', use('t9', { command: 'ls' }))
    expect(await once()).toBe(false)
    expect(await once(req({ transcriptPath: join(root, 'gone.jsonl') }))).toBe(true)
    expect(await once(req({ transcriptPath: null }))).toBe(false)
  })

  it('watching: later checks read only what was appended, and finds the call and its result as they arrive', async () => {
    write(use('t0', { file_path: '/a' }, 'Read'))
    const check = claudeMovedOn(req())
    expect(await check()).toBe(false)
    // The call itself shows after the request reached Orbit, then its result.
    appendFileSync(path, `${use('t1', { command: 'npm test', description: 'Run tests' })}\n`)
    expect(await check()).toBe(false)
    appendFileSync(path, `${result('t1')}\n`)
    expect(await check()).toBe(true)
  })

  it('watching: a file that did not change is not read again', async () => {
    write(use('t1', { command: 'npm test', description: 'Run tests' }))
    const check = claudeMovedOn(req())
    expect(await check()).toBe(false)
    // Replace the content in place at the same size: an unchanged size is not read again, so this is not seen.
    const text = readFileSync(path, 'utf8')
    writeFileSync(path, text.replace('"t1"', '"t9"'))
    expect(await check()).toBe(false)
    rmSync(path)
    expect(await check()).toBe(true)
  })
})
