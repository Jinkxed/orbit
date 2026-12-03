// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { isCheckThread, tidyCodexThreads, type TidyCaller } from '../../scripts/codex-tidy/tidy'
import type { Thread } from '../../src/main/providers/codex/protocol/v2/Thread'
import type { ThreadListParams } from '../../src/main/providers/codex/protocol/v2/ThreadListParams'

const ROOTS = ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders']

const thread = (id: string, originator: string | null, cwd: string) => ({ id, originator, cwd }) as Thread

/** A Codex connection over fixed pages of unarchived threads; records every list and archive call. */
class FakeCodex implements TidyCaller {
  lists: ThreadListParams[] = []
  archived: string[] = []
  failing = new Set<string>()
  constructor(private readonly pages: Thread[][]) {}
  async call<T>(method: string, params: unknown): Promise<T> {
    if (method !== 'thread/list') throw new Error(`unexpected ${method}`)
    const p = params as ThreadListParams
    this.lists.push(p)
    const at = p.cursor ? Number(p.cursor) : 0
    return { data: this.pages[at] ?? [], nextCursor: at + 1 < this.pages.length ? String(at + 1) : null } as T
  }
  async archive(id: string) {
    if (this.failing.has(id)) throw new Error('codex app-server did not respond to thread/archive within 30 s')
    this.archived.push(id)
  }
}

describe('isCheckThread', () => {
  it.each([
    ['orbit', '/private/var/folders/dz/x/T/orbit-bang-work-zI1nWI', true],
    ['orbit', '/private/tmp/claude-502/scratchpad/livee2e', true],
    ['acceptance', '/var/folders/dz/x/T/orbit-accept-B', true],
    ['orbit-acceptance', '/private/var/folders/dz/x/T/orbit-accept', true],
    ['orbit-voice-acceptance', '/private/tmp/voice', true],
    ['cockpit-probe', '/private/tmp/claude-502/scratchpad/cockpit-probe', true],
    ['orbit-probe', '/private/var/folders/dz/x/T/codex-session-probe', true],
    // No folder: never a check thread, wherever the tidy runs.
    ['orbit', '', false],
    ['orbit', '/tmp', true],
    // Chad's real work: Orbit's own runs in real folders, For You's folder, and anything the Codex app started.
    ['orbit', '/Users/chadupton/Documents/github/orbit', false],
    ['orbit', '/Users/chadupton/Library/Application Support/Orbit/Data/for-you', false],
    ['Codex Desktop', '/private/tmp/scratch', false],
    ['codex_exec', '/tmp/x', false],
    [null, '/tmp/x', false],
    // A folder whose name only starts like a temp root is not under it.
    ['orbit', '/tmpfiles/notes', false],
  ])('%s in %s: %s', (originator, cwd, expected) => {
    expect(isCheckThread(thread('t', originator, cwd), ROOTS)).toBe(expected)
  })
})

describe('the default temp roots', () => {
  it('count macOS per-user temp folders and /tmp even when TMPDIR points elsewhere (an agent sandbox)', () => {
    const before = process.env['TMPDIR']
    process.env['TMPDIR'] = '/private/tmp/claude-502/sandbox'
    try {
      expect(isCheckThread(thread('a', 'orbit', '/var/folders/dz/x/T/orbit-bang-work-1'))).toBe(true)
      expect(isCheckThread(thread('b', 'orbit', '/private/var/folders/dz/x/T/orbit-bang-work-2'))).toBe(true)
      expect(isCheckThread(thread('c', 'orbit', '/private/tmp/livee2e'))).toBe(true)
      expect(isCheckThread(thread('d', 'orbit', '/Users/chadupton/Library/Application Support/Orbit/Data/for-you'))).toBe(false)
    } finally {
      if (before === undefined) delete process.env['TMPDIR']
      else process.env['TMPDIR'] = before
    }
  })
})

describe('tidyCodexThreads', () => {
  it('pages through every unarchived thread and archives only the check threads', async () => {
    const codex = new FakeCodex([
      [thread('a', 'orbit', '/private/var/folders/T/orbit-bang-work-1'), thread('b', 'Codex Desktop', '/Users/c/project')],
      [thread('c', 'orbit', '/Users/c/Library/Application Support/Orbit/Data/for-you'), thread('d', 'acceptance', '/private/tmp/accept')],
    ])
    const result = await tidyCodexThreads(codex, ROOTS)
    // Codex's index alone, every source; archived threads are never listed, so nothing asks for them.
    expect(codex.lists).toEqual([
      { limit: 100, useStateDbOnly: true, cursor: null },
      { limit: 100, useStateDbOnly: true, cursor: '1' },
    ])
    expect(codex.archived).toEqual(['a', 'd'])
    expect(result.archived.map((t) => t.id)).toEqual(['a', 'd'])
    expect(result.failed).toEqual([])
  })

  it('one failed archive is reported and the rest still go', async () => {
    const codex = new FakeCodex([[thread('a', 'orbit', '/tmp/one'), thread('b', 'orbit', '/tmp/two')]])
    codex.failing.add('a')
    const result = await tidyCodexThreads(codex, ROOTS)
    expect(codex.archived).toEqual(['b'])
    expect(result.failed.map((f) => [f.thread.id, f.error])).toEqual([['a', 'codex app-server did not respond to thread/archive within 30 s']])
  })
})
