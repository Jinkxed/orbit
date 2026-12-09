// @vitest-environment node
import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CODEX_ARCHIVED_CHECK, codexSource, codexSubagentSpans, DOT_ROLLOUT_MISS_MS, SUBAGENT_CODEX_SOURCES } from '../../../../src/main/outside/sources/codex'
import { COMPRESSED_SUFFIX, readThread } from '../../../../src/main/outside/thread/tail'
import { rolloutThreadSource } from '../../../../src/main/providers/codex/rollout'
import type { Thread } from '../../../../src/main/providers/codex/protocol/v2/Thread'
import type { ThreadListParams } from '../../../../src/main/providers/codex/protocol/v2/ThreadListParams'
import type { ThreadListResponse } from '../../../../src/main/providers/codex/protocol/v2/ThreadListResponse'
import { runSourceContract } from './contract'
import { DOT_PARENT_REF, DOT_THREAD_SOURCE } from '../../../../src/shared/dot'

/** Every folder readdir was asked to list, so a test can count the walks of the rollout folders. */
const listed = vi.hoisted(() => [] as string[])
vi.mock('node:fs/promises', async (actual) => {
  const fsp = await actual<typeof import('node:fs/promises')>()
  const readdir = ((dir: string, ...rest: unknown[]) => {
    listed.push(String(dir))
    return (fsp.readdir as (...a: unknown[]) => unknown)(dir, ...rest)
  }) as typeof fsp.readdir
  return { ...fsp, readdir, default: { ...fsp, readdir } }
})

/** How many times the `sessions` folder under `home` has been listed: once per walk of the rollout folders. */
const walks = (home: string) => listed.filter((dir) => dir === join(home, 'sessions')).length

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
  it('lists under version 3, so an install that listed before relists the first-scan window: the agent-started threads the old listing missed, and the dot marker on threads a dot created', () => {
    expect(make().listingVersion).toBe(3)
  })

  it('a thread a ChatGPT dot created names the dot as its parent', async () => {
    const codex = fakeCodex()
    codex.threads.push({ ...thread('made-by-dot', 2_000), threadSource: DOT_THREAD_SOURCE }, { ...thread('typed', 1_000), threadSource: 'user' })
    const listed = await make(codex).list(0, {})
    expect(listed.map((s) => [s.nativeRef, s.parentRef])).toEqual([
      ['made-by-dot', DOT_PARENT_REF],
      ['typed', null],
    ])
  })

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
  it("a ChatGPT-app thread whose rollout says a dot created it names the dot as its parent (thread/list leaves threadSource out)", async () => {
    const home = mkdtempSync(join(tmpdir(), 'orbit-codex-source-'))
    try {
      const day = join(home, 'sessions', '2026', '12', '07')
      mkdirSync(day, { recursive: true })
      const meta = (id: string, threadSource: string) =>
        JSON.stringify({ type: 'session_meta', payload: { id, originator: 'Codex Desktop', source: 'vscode', thread_source: threadSource, base_instructions: 'x'.repeat(40_000) } }) + '\n'
      const dotMade = '019a0000-0000-7000-8000-0000000000d1'
      const typed = '019a0000-0000-7000-8000-0000000000d2'
      writeFileSync(join(day, `rollout-2026-12-07T15-18-49-${dotMade}.jsonl`), meta(dotMade, DOT_THREAD_SOURCE))
      writeFileSync(join(day, `rollout-2026-12-07T15-19-49-${typed}.jsonl`), meta(typed, 'user'))
      const codex = fakeCodex()
      codex.threads.push({ ...thread(dotMade, 3_000), originator: 'Codex Desktop' }, { ...thread(typed, 2_000), originator: 'Codex Desktop' })
      const listed = await codexSource({ codex, readHistory: async () => null, env: { CODEX_HOME: home } }).list(0, {})
      expect(listed.map((s) => [s.nativeRef, s.parentRef])).toEqual([
        [dotMade, DOT_PARENT_REF],
        [typed, null],
      ])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("reads a ChatGPT-app thread's rollout for its source once: a second listing of the source keeps the answer without reading it again", async () => {
    const home = mkdtempSync(join(tmpdir(), 'orbit-codex-source-'))
    try {
      const day = join(home, 'sessions', '2026', '12', '07')
      mkdirSync(day, { recursive: true })
      const meta = (id: string, threadSource: string) =>
        JSON.stringify({ type: 'session_meta', payload: { id, originator: 'Codex Desktop', source: 'vscode', thread_source: threadSource } }) + '\n'
      const dotMade = '019a0000-0000-7000-8000-0000000000d3'
      const typed = '019a0000-0000-7000-8000-0000000000d4'
      const dotRollout = join(day, `rollout-2026-12-07T15-18-49-${dotMade}.jsonl`)
      const typedRollout = join(day, `rollout-2026-12-07T15-19-49-${typed}.jsonl`)
      writeFileSync(dotRollout, meta(dotMade, DOT_THREAD_SOURCE))
      writeFileSync(typedRollout, meta(typed, 'user'))
      const codex = fakeCodex()
      codex.threads.push({ ...thread(dotMade, 3_000), originator: 'Codex Desktop' }, { ...thread(typed, 2_000), originator: 'Codex Desktop' })
      const env = { CODEX_HOME: home }
      const source = codexSource({ codex, readHistory: async () => null, env })
      const parents = async (s = source) => (await s.list(0, {})).map((x) => [x.nativeRef, x.parentRef])
      const expected = [
        [dotMade, DOT_PARENT_REF],
        [typed, null],
      ]
      expect(await parents()).toEqual(expected)
      // Each rollout now says the opposite: only answers kept from the first listing still give the first answers.
      writeFileSync(dotRollout, meta(dotMade, 'user'))
      writeFileSync(typedRollout, meta(typed, DOT_THREAD_SOURCE))
      expect(await parents()).toEqual(expected)
      // Another source keeps none of this one's answers: it reads the rollouts as they are now.
      expect(await parents(codexSource({ codex, readHistory: async () => null, env }))).toEqual([
        [dotMade, null],
        [typed, DOT_PARENT_REF],
      ])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("walks the rollout folders once for a listing of ChatGPT-app threads whose rollouts are compressed, reads a listed thread's own path without looking for it, and a second listing walks nothing", async () => {
    const home = mkdtempSync(join(tmpdir(), 'orbit-codex-source-'))
    try {
      const day = join(home, 'sessions', '2026', '12', '07')
      mkdirSync(day, { recursive: true })
      const meta = (id: string) => JSON.stringify({ type: 'session_meta', payload: { id, thread_source: DOT_THREAD_SOURCE } }) + '\n'
      const codex = fakeCodex()
      // Compressed rollouts, a dot's even: each would have to be decompressed to tell, so none is taken for a dot's.
      const compressed = Array.from({ length: 6 }, (_, i) => `019a0000-0000-7000-8000-0000000001${String(i).padStart(2, '0')}`)
      compressed.forEach((id, i) => {
        writeFileSync(join(day, `rollout-2026-12-07T15-18-49-${id}.jsonl.zst`), meta(id))
        codex.threads.push({ ...thread(id, 2_000 + i), originator: 'Codex Desktop' })
      })
      // A thread whose rollout the listing names, outside the folders: it is read where the listing says.
      const pathed = '019a0000-0000-7000-8000-0000000001aa'
      const own = join(home, `rollout-2026-12-07T15-18-49-${pathed}.jsonl`)
      writeFileSync(own, meta(pathed))
      codex.threads.push({ ...thread(pathed, 3_000), originator: 'Codex Desktop', path: own })
      const source = codexSource({ codex, readHistory: async () => null, env: { CODEX_HOME: home } })
      const first = await source.list(0, {})
      expect(first.map((s) => [s.nativeRef, s.parentRef])).toEqual([[pathed, DOT_PARENT_REF], ...[...compressed].reverse().map((id) => [id, null])])
      expect(walks(home)).toBe(1)
      expect(await source.list(0, {})).toEqual(first)
      expect(walks(home)).toBe(1)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('a ChatGPT-app thread with no rollout yet is looked for again only once DOT_ROLLOUT_MISS_MS passed (one walk for a listing), and named once it is found', async () => {
    const home = mkdtempSync(join(tmpdir(), 'orbit-codex-source-'))
    try {
      const day = join(home, 'sessions', '2026', '12', '07')
      mkdirSync(day, { recursive: true })
      const id = '019a0000-0000-7000-8000-0000000001bb'
      const codex = fakeCodex()
      // Two threads with no rollout: one listing still walks the folders once for both.
      codex.threads.push({ ...thread(id, 2_000), originator: 'Codex Desktop' }, { ...thread('019a0000-0000-7000-8000-0000000001bc', 1_000), originator: 'Codex Desktop' })
      let now = 1_000_000
      const source = codexSource({ codex, readHistory: async () => null, env: { CODEX_HOME: home }, now: () => now })
      expect((await source.list(0, {})).map((s) => s.parentRef)).toEqual([null, null])
      expect(walks(home)).toBe(1)
      // The listings meanwhile (every few seconds) walk nothing: the miss is remembered.
      now += DOT_ROLLOUT_MISS_MS - 1
      expect((await source.list(0, {})).map((s) => s.parentRef)).toEqual([null, null])
      expect(walks(home)).toBe(1)
      // Its rollout is written: once the miss is old, the next listing finds it and reads that a dot made it.
      writeFileSync(join(day, `rollout-2026-12-07T15-18-49-${id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id, thread_source: DOT_THREAD_SOURCE } }) + '\n')
      now += 1
      expect((await source.list(0, {})).map((s) => s.parentRef)).toEqual([DOT_PARENT_REF, null])
      expect(walks(home)).toBe(2)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('a ChatGPT-app thread listed by the .jsonl path of a rollout since compressed beside it is decided from that, with no walk', async () => {
    const home = mkdtempSync(join(tmpdir(), 'orbit-codex-source-'))
    try {
      const day = join(home, 'sessions', '2026', '12', '07')
      mkdirSync(day, { recursive: true })
      const id = '019a0000-0000-7000-8000-0000000001dd'
      const listedPath = join(day, `rollout-2026-12-07T15-18-49-${id}.jsonl`)
      writeFileSync(listedPath + COMPRESSED_SUFFIX, JSON.stringify({ type: 'session_meta', payload: { id, thread_source: DOT_THREAD_SOURCE } }) + '\n')
      const codex = fakeCodex()
      codex.threads.push({ ...thread(id, 2_000), originator: 'Codex Desktop', path: listedPath })
      const source = codexSource({ codex, readHistory: async () => null, env: { CODEX_HOME: home } })
      // Compressed, it would have to be decompressed to tell: decided as not a dot's, found beside the listed path.
      expect((await source.list(0, {})).map((s) => s.parentRef)).toEqual([null])
      expect(walks(home)).toBe(0)
      expect((await source.list(0, {})).map((s) => s.parentRef)).toEqual([null])
      expect(walks(home)).toBe(0)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('a ChatGPT-app thread whose listed rollout path is stale (the file moved) is found where it is now', async () => {
    const home = mkdtempSync(join(tmpdir(), 'orbit-codex-source-'))
    try {
      const archived = join(home, 'archived_sessions')
      mkdirSync(archived, { recursive: true })
      mkdirSync(join(home, 'sessions'), { recursive: true })
      const id = '019a0000-0000-7000-8000-0000000001cc'
      const name = `rollout-2026-12-07T15-18-49-${id}.jsonl`
      writeFileSync(join(archived, name), JSON.stringify({ type: 'session_meta', payload: { id, thread_source: DOT_THREAD_SOURCE } }) + '\n')
      const codex = fakeCodex()
      codex.threads.push({ ...thread(id, 2_000), originator: 'Codex Desktop', path: join(home, 'sessions', '2026', '12', '07', name) })
      const source = codexSource({ codex, readHistory: async () => null, env: { CODEX_HOME: home } })
      expect((await source.list(0, {})).map((s) => s.parentRef)).toEqual([DOT_PARENT_REF])
      // Decided: a later listing neither reads nor walks again.
      expect(await source.list(0, {})).toHaveLength(1)
      expect(walks(home)).toBe(1)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('a ChatGPT-app thread whose source could not be read (its first line not yet whole) is read again by the next listing', async () => {
    const home = mkdtempSync(join(tmpdir(), 'orbit-codex-source-'))
    try {
      const day = join(home, 'sessions', '2026', '12', '07')
      mkdirSync(day, { recursive: true })
      const dotMade = '019a0000-0000-7000-8000-0000000000d5'
      const rollout = join(day, `rollout-2026-12-07T15-18-49-${dotMade}.jsonl`)
      writeFileSync(rollout, '{"type":"session_meta","payload":{"thread_so')
      const codex = fakeCodex()
      codex.threads.push({ ...thread(dotMade, 3_000), originator: 'Codex Desktop' })
      const source = codexSource({ codex, readHistory: async () => null, env: { CODEX_HOME: home } })
      expect((await source.list(0, {})).map((s) => s.parentRef)).toEqual([null])
      writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id: dotMade, thread_source: DOT_THREAD_SOURCE } }) + '\n')
      // Read again where it was found, with no second walk.
      expect((await source.list(0, {})).map((s) => s.parentRef)).toEqual([DOT_PARENT_REF])
      expect(walks(home)).toBe(1)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('a ChatGPT-app thread whose first line runs past the read limit is decided as not the dot\'s, and never read again', async () => {
    const home = mkdtempSync(join(tmpdir(), 'orbit-codex-source-'))
    try {
      const day = join(home, 'sessions', '2026', '12', '07')
      mkdirSync(day, { recursive: true })
      const id = '019a0000-0000-7000-8000-0000000000d6'
      const rollout = join(day, `rollout-2026-12-07T15-18-49-${id}.jsonl`)
      writeFileSync(rollout, `${JSON.stringify({ payload: { base_instructions: 'x'.repeat(1 << 20), thread_source: DOT_THREAD_SOURCE } })}\n`)
      const codex = fakeCodex()
      codex.threads.push({ ...thread(id, 3_000), originator: 'Codex Desktop' })
      let now = 1_000_000
      const source = codexSource({ codex, readHistory: async () => null, env: { CODEX_HOME: home }, now: () => now })
      expect((await source.list(0, {})).map((s) => s.parentRef)).toEqual([null])
      // Decided: a short first line written since is never read, however long after.
      writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id, thread_source: DOT_THREAD_SOURCE } }) + '\n')
      now += DOT_ROLLOUT_MISS_MS
      expect((await source.list(0, {})).map((s) => s.parentRef)).toEqual([null])
      expect(walks(home)).toBe(1)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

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
      expect(await readThread(path, source.parseThread)).toEqual({ items: [{ kind: 'user', id: 'm-1', text: 'Placeholder ask', at: '2026-11-30T10:00:01.000Z' }] })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('codexSource subRecords', () => {
  const OWN = '/codex/sessions/2026/12/01/rollout-2026-12-01T09-00-00-session.jsonl'
  const rollout = (id: string) => `/codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-${id}.jsonl`
  const spawned = (id: string, parent: string | null, path: string | null = rollout(id)): Thread => ({
    ...thread(id, 1_000),
    source: { subAgent: 'review' },
    parentThreadId: parent,
    path,
  })

  /**
   * A fake app-server answering a descendants listing with `threads`, two to a page: the unarchived ones unless asked
   * for archived ones (`archived: true`), which are `archived` alone, as thread/list does.
   */
  function descendants(threads: Thread[], archived: Thread[] = []) {
    const calls: ThreadListParams[] = []
    const codex = {
      async call<T>(_method: string, params: unknown): Promise<T> {
        const p = params as ThreadListParams
        calls.push(p)
        const listed = p.archived ? archived : threads
        const start = p.cursor ? Number(p.cursor) : 0
        const next = start + 2 < listed.length ? String(start + 2) : null
        return { data: listed.slice(start, start + 2), nextCursor: next, backwardsCursor: null, readStates: null } as ThreadListResponse as T
      },
    }
    return { calls, source: make(codex as unknown as ReturnType<typeof fakeCodex>) }
  }

  it("lists the session's sub-agent rollouts across pages, sorted, without its own or a thread with no rollout", async () => {
    const { calls, source } = descendants([
      spawned('sub-b', 'session'),
      spawned('sub-a', 'session'),
      spawned('sub-none', 'session', null),
      spawned('sub-own', 'session', OWN),
      // A sub-agent's own sub-agent, at depth two.
      spawned('sub-c', 'sub-a'),
    ])
    expect(await source.subRecords!(OWN, 'session')).toEqual([rollout('sub-a'), rollout('sub-b'), rollout('sub-c')])
    // The unarchived threads over three pages, the archived ones (none) on one.
    expect(calls.filter((c) => !c.archived).map((c) => c.cursor)).toEqual([null, '2', '4'])
    expect(calls.filter((c) => c.archived).map((c) => c.cursor)).toEqual([null])
    for (const c of calls) {
      expect(c.ancestorThreadId).toBe('session')
      expect(c.sourceKinds).toEqual(SUBAGENT_CODEX_SOURCES)
      expect(c.sourceKinds).not.toContain('cli')
      expect(c.sourceKinds).not.toContain('vscode')
    }
  })

  it('leaves out the sub-agents of a descendant that is not a sub-agent (it has its own card), at any depth, and keeps one with no parent named', async () => {
    const { source } = descendants([
      // Under an interactive thread the session started: that thread's work, not this session's.
      spawned('side-sub', 'side-session'),
      spawned('side-sub-child', 'side-sub'),
      spawned('sub-a', 'session'),
      spawned('orphan', null),
    ])
    expect(await source.subRecords!(OWN, 'session')).toEqual([rollout('orphan'), rollout('sub-a')])
  })

  it("lists an archived session's archived sub-agents beside its unarchived ones, each rollout once, the lineage taken across both", async () => {
    const { calls, source } = descendants(
      [spawned('sub-a', 'session'), spawned('sub-both', 'session'), spawned('sub-under-archived', 'sub-arch')],
      [spawned('sub-arch', 'session'), spawned('sub-both', 'session'), spawned('arch-child', 'sub-arch'), spawned('arch-side', 'side-session')],
    )
    expect(await source.subRecords!(OWN, 'session')).toEqual([rollout('arch-child'), rollout('sub-a'), rollout('sub-arch'), rollout('sub-both'), rollout('sub-under-archived')])
    // The archived listing has the same filters as the other.
    const [open, archived] = [calls.find((c) => !c.archived)!, calls.find((c) => c.archived)!]
    expect(open.archived).toBe(false)
    expect(archived).toEqual({ ...open, archived: true })
  })

  it('lists none when the session spawned none', async () => {
    expect(await descendants([]).source.subRecords!(OWN, 'session')).toEqual([])
  })
})

describe('rolloutThreadSource', () => {
  const withDir = async (fn: (dir: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-codex-thread-source-'))
    try {
      await fn(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('reads the source from a first line longer than one read chunk, and nothing past it', () =>
    withDir(async (dir) => {
      const path = join(dir, 'rollout.jsonl')
      const first = JSON.stringify({ type: 'session_meta', payload: { base_instructions: 'x'.repeat(200_000), thread_source: DOT_THREAD_SOURCE } })
      writeFileSync(path, `${first}\nnot json\n`)
      expect(await rolloutThreadSource(path)).toBe(DOT_THREAD_SOURCE)
    }))

  it('reads a first line with no newline after it whole', () =>
    withDir(async (dir) => {
      const path = join(dir, 'rollout.jsonl')
      writeFileSync(path, JSON.stringify({ payload: { thread_source: 'user' } }))
      expect(await rolloutThreadSource(path)).toBe('user')
    }))

  it('is null when the first line names no source', () =>
    withDir(async (dir) => {
      const path = join(dir, 'rollout.jsonl')
      writeFileSync(path, `${JSON.stringify({ type: 'session_meta', payload: { id: 'x' } })}\n`)
      expect(await rolloutThreadSource(path)).toBeNull()
    }))

  it('is null for a first line that runs past the read limit: it can never be told, so it names none', () =>
    withDir(async (dir) => {
      const long = join(dir, 'long.jsonl')
      writeFileSync(long, `${JSON.stringify({ payload: { base_instructions: 'x'.repeat(1 << 20), thread_source: DOT_THREAD_SOURCE } })}\n`)
      expect(await rolloutThreadSource(long)).toBeNull()
    }))

  it('is unknown for a first line that is not JSON, a compressed rollout, and a missing one', () =>
    withDir(async (dir) => {
      const broken = join(dir, 'broken.jsonl')
      writeFileSync(broken, '{"payload":{"thread_source":"user"\n{}\n')
      const compressed = join(dir, 'rollout.jsonl.zst')
      writeFileSync(compressed, `${JSON.stringify({ payload: { thread_source: DOT_THREAD_SOURCE } })}\n`)
      expect(await rolloutThreadSource(broken)).toBeUndefined()
      expect(await rolloutThreadSource(compressed)).toBeUndefined()
      expect(await rolloutThreadSource(join(dir, 'gone.jsonl'))).toBeUndefined()
    }))
})

describe('codexSubagentSpans', () => {
  const lifecycle = (type: string, time: string) => JSON.stringify({ timestamp: time, type: 'event_msg', payload: { type } })

  it("gives the turns of the session's sub-agent rollouts written since the time asked, leaving out compressed ones", async () => {
    const home = mkdtempSync(join(tmpdir(), 'orbit-codex-spans-'))
    try {
      const folder = join(home, 'sessions', '2026', '12', '01')
      mkdirSync(folder, { recursive: true })
      const file = (id: string, lines: string[], written: number, suffix = '') => {
        const path = join(folder, `rollout-2026-12-01T09-00-00-${id}.jsonl${suffix}`)
        writeFileSync(path, lines.join('\n') + '\n')
        utimesSync(path, new Date(written), new Date(written))
        return path
      }
      const since = Date.parse('2026-12-01T00:00:00.000Z')
      file('session', [lifecycle('task_started', '2026-12-01T09:00:00.000Z'), lifecycle('task_complete', '2026-12-01T09:10:00.000Z')], since + 1)
      const fresh = file('sub-a', [lifecycle('task_started', '2026-12-01T09:05:00.000Z'), lifecycle('task_complete', '2026-12-01T09:40:00.000Z')], since + 2)
      const old = file('sub-old', [lifecycle('task_started', '2026-11-20T09:00:00.000Z'), lifecycle('task_complete', '2026-11-20T10:00:00.000Z')], since - 1)
      // Codex lists a compressed rollout by the plain path its state keeps.
      const packed = file('sub-zst', [], since + 3, COMPRESSED_SUFFIX).slice(0, -COMPRESSED_SUFFIX.length)
      const children = [fresh, old, packed].map((path, i) => ({ ...thread(`sub-${i}`, 1_000), source: { subAgent: 'review' }, parentThreadId: 'session', path }))
      let failing = false
      const codex = {
        async call<T>(_method: string, params: unknown): Promise<T> {
          if (failing) throw new Error('no app-server')
          const listed = (params as ThreadListParams).archived ? [] : children
          return { data: listed, nextCursor: null, backwardsCursor: null, readStates: null } as ThreadListResponse as T
        },
      }
      const read = () => codexSubagentSpans(codex as never, 'session', since, { CODEX_HOME: home })
      const subA = { id: 'rollout-2026-12-01T09-00-00-sub-a.jsonl@2026-12-01T09:05:00.000Z', startedAt: '2026-12-01T09:05:00.000Z', endedAt: '2026-12-01T09:40:00.000Z', ownRecord: true }

      expect(await read()).toEqual([subA])
      // Once Codex compressed a rollout read before, its turns as read then still count, never streamed again.
      renameSync(fresh, fresh + COMPRESSED_SUFFIX)
      expect(await read()).toEqual([subA])
      // A listing that fails throws, so the hours scan reads the session again rather than mark it read without them.
      failing = true
      await expect(read()).rejects.toThrow('no app-server')
      // A session with no rollout has none.
      expect(await codexSubagentSpans(codex as never, 'missing', since, { CODEX_HOME: home })).toEqual([])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
