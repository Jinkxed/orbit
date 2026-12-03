// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CODEX_ARCHIVED_CHECK, codexSource } from '../../../../src/main/outside/sources/codex'
import { readThread } from '../../../../src/main/outside/thread/tail'
import type { Thread } from '../../../../src/main/providers/codex/protocol/v2/Thread'
import type { ThreadListParams } from '../../../../src/main/providers/codex/protocol/v2/ThreadListParams'
import type { ThreadListResponse } from '../../../../src/main/providers/codex/protocol/v2/ThreadListResponse'
import { runSourceContract } from './contract'

const thread = (id: string, updatedAt: number): Thread =>
  ({
    sessionId: id,
    forkedFromId: null,
    parentThreadId: null,
    attachedToThreadId: null,
    environments: null,
    extra: null,
    canAcceptDirectInput: null,
    daybreakEnabled: null,
    daybreakProgramPropagationEnrolled: null,
    preview: 'Placeholder codex ask',
    ephemeral: false,
    section: null,
    sectionEnteredAt: null,
    projectId: null,
    historyMode: 'paginated',
    modelProvider: 'openai',
    model: null,
    reasoningEffort: null,
    createdAt: updatedAt - 60,
    recencyAt: updatedAt,
    status: { type: 'notLoaded' },
    path: null,
    cwd: '/Users/placeholder/fixture/project',
    cliVersion: '0.0.0',
    originator: 'codex-tui',
    source: 'cli',
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    turns: [],
    id,
    updatedAt,
  }) as Thread

/** A fake app-server client: one page of threads, newest first; archived checks answer from `archivedIds`. */
function fakeCodex(archivedIds: string[] = []) {
  const threads: Thread[] = []
  const calls: ThreadListParams[] = []
  return {
    threads,
    calls,
    async call<T>(_method: string, params: unknown): Promise<T> {
      const p = params as ThreadListParams
      calls.push(p)
      const data = p.archived
        ? threads.filter((t) => archivedIds.includes(t.id) && p.includedThreadIds?.includes(t.id))
        : [...threads].sort((a, b) => b.updatedAt - a.updatedAt)
      return { data, nextCursor: null, backwardsCursor: null, readStates: null } as ThreadListResponse as T
    },
  }
}

const make = (codex = fakeCodex()) =>
  codexSource({ codex, readHistory: async () => null, env: { CODEX_HOME: '/tmp/orbit-codex-home' } })

runSourceContract('the Codex source', () => {
  const codex = fakeCodex()
  return {
    source: make(codex),
    fixture: { addSession: (ref, activeAt) => void codex.threads.push(thread(ref, Math.floor(activeAt / 1000))), unknownRef: '019a0000-0000-7000-8000-0000000000ff' },
  }
})

describe('codexSource', () => {
  it('a sub-agent thread names its parent thread; any other names none', async () => {
    const codex = fakeCodex()
    codex.threads.push({ ...thread('child', 2_000), parentThreadId: 'parent' }, thread('parent', 1_000))
    const listed = await make(codex).list(0, {})
    expect(listed.map((s) => [s.nativeRef, s.parentRef])).toEqual([
      ['child', 'parent'],
      ['parent', null],
    ])
  })

  it("a thread's first message leaves out the PDF lines Orbit sent ahead of the text, or is its first PDF's name when they are all of it", async () => {
    const codex = fakeCodex()
    const line = (name: string, n: number) => `Attached PDF "${name}": /o/attachments/0b0c9a1e-4d6b-4b8a-9f00-00000000000${n}.pdf`
    codex.threads.push(
      { ...thread('with-text', 3_000), preview: `${line('Q3.pdf', 1)}\n\nCompare these` },
      { ...thread('pdf-only', 2_000), preview: `${line('memo.pdf', 2)}\n${line('b.pdf', 3)}` },
      { ...thread('plain', 1_000), preview: `Quote:\n${line('x.pdf', 4)}` },
    )
    const listed = await make(codex).list(0, {})
    expect(listed.map((s) => s.firstMessage)).toEqual(['Compare these', 'memo.pdf', `Quote:\n${line('x.pdf', 4)}`])
  })

  it('archived returns only archived ids among the newest 100', async () => {
    const ids = Array.from({ length: CODEX_ARCHIVED_CHECK + 5 }, (_, i) => `019a0000-0000-7000-8000-${String(i).padStart(12, '0')}`)
    const codex = fakeCodex([ids[0]!, ids[CODEX_ARCHIVED_CHECK + 1]!])
    ids.forEach((id) => codex.threads.push(thread(id, 1000)))
    const archived = await make(codex).archived!(ids)
    expect(archived).toEqual(new Set([ids[0]]))
    expect(codex.calls[0]!.includedThreadIds).toHaveLength(CODEX_ARCHIVED_CHECK)
  })

  it('a ref with path characters has no open target', () => {
    const source = make()
    expect(source.open({ nativeRef: '../etc/passwd', desktopSessionId: null })).toEqual({ url: null, resume: null })
    expect(source.open({ nativeRef: 'abc-123', desktopSessionId: null })).toEqual({ url: 'codex://threads/abc-123', resume: 'codex resume abc-123' })
  })

  it('has no app state, watches the sessions folder, and caps a cursor to the whole second', () => {
    const source = make()
    expect(source.appState).toBeUndefined()
    expect(source.folders()).toEqual(['/tmp/orbit-codex-home/sessions'])
    expect(source.cursorCap(5999)).toBe(5000)
  })

  it('reads CODEX_HOME when its paths are used, not when it is built (the launch builds it before adopting the terminal’s)', () => {
    const env: NodeJS.ProcessEnv = {}
    const source = codexSource({ codex: fakeCodex(), readHistory: async () => null, env })
    env['CODEX_HOME'] = '/terminal/codex'
    expect(source.appTitles!.file()).toBe('/terminal/codex/session_index.jsonl')
    expect(source.folders()).toEqual(['/terminal/codex/sessions'])
  })
})

describe('codexSource thread', () => {
  it('reads a thread from its rollout under the sessions folder, and names the rollout as its record', async () => {
    const home = mkdtempSync(join(tmpdir(), 'orbit-codex-source-'))
    try {
      const id = '019a0000-0000-7000-8000-000000000042'
      const day = join(home, 'sessions', '2026', '11', '30')
      mkdirSync(day, { recursive: true })
      const path = join(day, `rollout-2026-11-30T10-00-00-${id}.jsonl`)
      const user = { type: 'response_item', timestamp: '2026-11-30T10:00:01.000Z', payload: { type: 'message', id: 'm-1', role: 'user', content: [{ type: 'input_text', text: 'Placeholder ask' }] } }
      writeFileSync(path, JSON.stringify(user) + '\n')
      const source = codexSource({ codex: fakeCodex(), readHistory: async () => null, env: { CODEX_HOME: home } })
      expect(await source.recordPath(id)).toBe(path)
      expect(await readThread(path, source.parseThread)).toEqual({ truncated: false, items: [{ kind: 'user', id: 'm-1', text: 'Placeholder ask', at: '2026-11-30T10:00:01.000Z' }] })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
