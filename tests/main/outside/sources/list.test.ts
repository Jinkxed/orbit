// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CLAUDE_HEAD_BYTES, readClaudeHead, readClaudeHistory } from '../../../../src/main/providers/claude/history'
import type { Thread } from '../../../../src/main/providers/codex/protocol/v2/Thread'
import type { ThreadListParams } from '../../../../src/main/providers/codex/protocol/v2/ThreadListParams'
import type { ThreadListResponse } from '../../../../src/main/providers/codex/protocol/v2/ThreadListResponse'
import { listClaudeSessions, readDesktopMetadata } from '../../../../src/main/outside/sources/claude'
import { listArchivedCodexIds, listCodexSessions } from '../../../../src/main/outside/sources/codex'
import { CODEX_MAX_PAGES, CODEX_PAGE_SIZE } from '../../../../src/main/providers/codex/pages'

const SESSIONS = {
  recent: 'fa241ef6-2160-48a7-a2ce-1a67b912eb4a',
  old: '9da0e855-db8b-48ff-a7d6-39c369dd683f',
  titled: '87c8e328-dc8f-4148-91cb-6b722fce4cac',
  noPrompt: 'f9d9d3ee-f808-4d7c-bed5-b8f94eb099dd',
  farPrompt: '854348b5-cbf5-4a73-91e2-eba1ed9b31d4',
  nearPrompt: 'c7cba65d-4441-424a-9bf5-7f02961e63f3',
}
const FOLDER = '/Users/placeholder/fixture/project'
const CURSOR = Date.parse('2026-11-20T00:00:00Z')
const AFTER = new Date('2026-11-25T12:00:00Z')
const BEFORE = new Date('2026-11-10T12:00:00Z')

const line = (o: Record<string, unknown>) => JSON.stringify(o)
const owner = (sessionId: string) => line({ type: 'session-owner', sessionId, accountUuid: 'x', organizationUuid: 'y' })
const attachment = () => line({ type: 'attachment', cwd: FOLDER, isSidechain: false, timestamp: '2026-11-25T12:00:00.000Z' })
const prompt = (text: string, extra: Record<string, unknown> = {}) =>
  line({ type: 'user', cwd: FOLDER, isSidechain: false, timestamp: '2026-11-25T12:00:01.000Z', message: { role: 'user', content: text }, ...extra })
const toolResult = () =>
  line({ type: 'user', cwd: FOLDER, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } })
const answer = (text: string) =>
  line({ type: 'assistant', cwd: FOLDER, message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } })
/** Non-prompt records (like the CLI's attachments) adding up to at least `bytes`. */
const padding = (bytes: number): string[] => {
  const one = line({ type: 'attachment', cwd: FOLDER, blob: 'x'.repeat(16 * 1024) })
  return Array.from({ length: Math.ceil(bytes / (one.length + 1)) }, () => one)
}

describe('listClaudeSessions', () => {
  let root: string
  let projects: string
  let desktop: string
  let env: NodeJS.ProcessEnv

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orbit-outside-'))
    projects = join(root, 'projects')
    desktop = join(root, 'claude-code-sessions')
    mkdirSync(join(projects, '-tmp-orbit-fixture-project'), { recursive: true })
    env = { CLAUDE_PROJECTS_DIR: projects, CLAUDE_DESKTOP_SESSIONS_DIR: desktop, CLAUDE_COWORK_SESSIONS_DIR: join(root, 'no-cowork') }
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  function transcript(session: string, lines: string[], mtime: Date = AFTER): void {
    const path = join(projects, '-tmp-orbit-fixture-project', `${session}.jsonl`)
    writeFileSync(path, `${lines.join('\n')}\n`)
    utimesSync(path, mtime, mtime)
  }

  function desktopMeta(cliSessionId: string, meta: Record<string, unknown>): void {
    const dir = join(desktop, '11111111-aaaa-4bbb-8ccc-000000000001', '22222222-aaaa-4bbb-8ccc-000000000002')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `local_${cliSessionId.slice(0, 8)}.json`), JSON.stringify({ sessionId: `local_${cliSessionId}`, cliSessionId, ...meta }))
  }

  it('lists claude transcripts since a cursor with folder and first message', async () => {
    transcript(SESSIONS.recent, [owner(SESSIONS.recent), attachment(), toolResult(), prompt('Placeholder first ask'), answer('Placeholder answer'), prompt('Placeholder second ask')])
    transcript(SESSIONS.old, [owner(SESSIONS.old), prompt('Placeholder old ask')], BEFORE)
    // A subagent transcript in the session's folder is part of that session, never its own.
    mkdirSync(join(projects, '-tmp-orbit-fixture-project', SESSIONS.recent, 'subagents'), { recursive: true })
    writeFileSync(join(projects, '-tmp-orbit-fixture-project', SESSIONS.recent, 'subagents', 'agent-1.jsonl'), `${prompt('Placeholder subagent ask')}\n`)

    const sessions = await listClaudeSessions(CURSOR, { env })

    expect(sessions).toEqual([
      {
        provider: 'claude',
        nativeRef: SESSIONS.recent,
        folder: FOLDER,
        title: null,
        firstMessage: 'Placeholder first ask',
        lastActivityAt: AFTER.getTime(),
        // No entry point recorded: not excluded, and started in the Claude app.
        startedIn: 'claude',
        excluded: null,
        // The transcript's first timestamp.
        startedAt: Date.parse('2026-11-25T12:00:00.000Z'),
        archived: false,
        scheduled: false,
        parentRef: null,
      },
    ])
  })

  it('lists a transcript whose mtime equals the cursor', async () => {
    transcript(SESSIONS.recent, [owner(SESSIONS.recent), prompt('Placeholder boundary ask')], AFTER)
    expect((await listClaudeSessions(AFTER.getTime(), { env })).map((s) => s.nativeRef)).toEqual([SESSIONS.recent])
    expect(await listClaudeSessions(AFTER.getTime() + 1000, { env })).toEqual([])
  })

  it('skips a transcript removed between its stat and its head read', async () => {
    transcript(SESSIONS.recent, [owner(SESSIONS.recent), prompt('Placeholder first ask')])
    transcript(SESSIONS.titled, [owner(SESSIONS.titled), prompt('Placeholder second ask')])
    const paths = [SESSIONS.recent, SESSIONS.titled].map((id) => join(projects, '-tmp-orbit-fixture-project', `${id}.jsonl`))
    let removed: string | null = null
    // After the first head read, the other transcript (already stat'ed) goes away.
    const sessions = await listClaudeSessions(CURSOR, {
      env,
      onFile: (path) => {
        if (removed) return
        removed = paths.find((p) => p !== path)!
        rmSync(removed)
      },
    })
    expect(sessions).toHaveLength(1)
    expect(paths).toContain(removed)
    expect(join(projects, '-tmp-orbit-fixture-project', `${sessions[0]!.nativeRef}.jsonl`)).not.toBe(removed)
  })

  it('reads a desktop metadata file again only when its mtime changes', async () => {
    desktopMeta(SESSIONS.titled, { cwd: FOLDER, title: 'Placeholder first title', isArchived: false })
    const file = join(desktop, '11111111-aaaa-4bbb-8ccc-000000000001', '22222222-aaaa-4bbb-8ccc-000000000002', `local_${SESSIONS.titled.slice(0, 8)}.json`)
    utimesSync(file, BEFORE, BEFORE)
    expect((await readDesktopMetadata(env)).get(SESSIONS.titled)).toMatchObject({
      title: 'Placeholder first title',
      archived: false,
      // The desktop's own id, which its claude://code links take.
      desktopSessionId: `local_${SESSIONS.titled}`,
    })

    // Same mtime: the cached read stands. A new mtime: the file is read again (now archived).
    desktopMeta(SESSIONS.titled, { cwd: FOLDER, title: 'Placeholder second title', isArchived: true })
    utimesSync(file, BEFORE, BEFORE)
    expect((await readDesktopMetadata(env)).get(SESSIONS.titled)).toMatchObject({ title: 'Placeholder first title', archived: false })
    utimesSync(file, AFTER, AFTER)
    expect((await readDesktopMetadata(env)).get(SESSIONS.titled)).toMatchObject({ title: 'Placeholder second title', archived: true })

    // A removed file drops out.
    rmSync(file)
    expect((await readDesktopMetadata(env)).has(SESSIONS.titled)).toBe(false)
  })

  it('carries the exclusion its entry point gives, and the archived and scheduled flags the watcher excludes on', async () => {
    transcript(SESSIONS.recent, [owner(SESSIONS.recent), prompt('Placeholder desktop ask', { entrypoint: 'claude-desktop' })])
    transcript(SESSIONS.titled, [owner(SESSIONS.titled), prompt('Placeholder automation ask', { entrypoint: 'sdk-py' })])
    desktopMeta(SESSIONS.recent, { cwd: FOLDER, title: 'Placeholder title', isArchived: true, scheduledTaskId: 'placeholder-task' })
    desktopMeta(SESSIONS.titled, { cwd: FOLDER, title: 'Placeholder title', isArchived: false })

    const byRef = new Map((await listClaudeSessions(CURSOR, { env })).map((s) => [s.nativeRef, s]))

    expect(byRef.get(SESSIONS.recent)).toMatchObject({ excluded: null, startedIn: 'claude', archived: true, scheduled: true })
    expect(byRef.get(SESSIONS.titled)).toMatchObject({ excluded: 'sdk entry point', archived: false, scheduled: false })
  })

  it('skips and logs a transcript it cannot read, listing the rest', async () => {
    transcript(SESSIONS.recent, [owner(SESSIONS.recent), prompt('Placeholder readable ask')])
    transcript(SESSIONS.titled, [owner(SESSIONS.titled), prompt('Placeholder unreadable ask')])
    const locked = join(projects, '-tmp-orbit-fixture-project', `${SESSIONS.titled}.jsonl`)
    chmodSync(locked, 0o000)
    const logs: string[] = []
    try {
      const sessions = await listClaudeSessions(CURSOR, { env, log: (m) => logs.push(m) })
      expect(sessions.map((s) => s.nativeRef)).toEqual([SESSIONS.recent])
    } finally {
      chmodSync(locked, 0o644)
    }
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain(SESSIONS.titled)
    expect(logs[0]).toContain('EACCES')
  })

  it('lists nothing when there is no projects folder', async () => {
    rmSync(projects, { recursive: true })
    expect(await listClaudeSessions(CURSOR, { env })).toEqual([])
  })

  it('uses desktop metadata title when present', async () => {
    transcript(SESSIONS.titled, [owner(SESSIONS.titled), prompt('Placeholder titled ask')])
    transcript(SESSIONS.recent, [owner(SESSIONS.recent), prompt('Placeholder untitled ask')])
    desktopMeta(SESSIONS.titled, { cwd: FOLDER, title: 'Placeholder desktop title', titleSource: 'auto', lastActivityAt: AFTER.getTime() })
    // A metadata file that is not JSON is skipped, not fatal.
    writeFileSync(join(desktop, 'local_broken.json'), '{ not json')

    const sessions = await listClaudeSessions(CURSOR, { env })

    const byRef = new Map(sessions.map((s) => [s.nativeRef, s]))
    expect(byRef.get(SESSIONS.titled)?.title).toBe('Placeholder desktop title')
    expect(byRef.get(SESSIONS.recent)?.title).toBeNull()
  })

  it('takes the folder from desktop metadata when the transcript head names none', async () => {
    transcript(SESSIONS.titled, [owner(SESSIONS.titled), line({ type: 'user', message: { role: 'user', content: 'Placeholder ask' } })])
    desktopMeta(SESSIONS.titled, { cwd: '/Users/placeholder/fixture/desktop-folder', title: 'Placeholder title' })

    const [session] = await listClaudeSessions(CURSOR, { env })

    expect(session?.folder).toBe('/Users/placeholder/fixture/desktop-folder')
  })

  it('skips ephemeral threads and sessions without a user message', async () => {
    transcript(SESSIONS.noPrompt, [
      owner(SESSIONS.noPrompt),
      attachment(),
      toolResult(),
      prompt('Placeholder reminder', { isMeta: true }),
      prompt('Placeholder task notification', { promptSource: 'system' }),
      prompt('Placeholder sidechain ask', { isSidechain: true }),
      prompt('[Request interrupted by user]'),
      answer('Placeholder answer'),
    ])
    transcript(SESSIONS.recent, [owner(SESSIONS.recent), prompt('Placeholder real ask')])

    const sessions = await listClaudeSessions(CURSOR, { env })

    expect(sessions.map((s) => s.nativeRef)).toEqual([SESSIONS.recent])
  })

  it('reads at most the first 256 KB for the first message', async () => {
    expect(CLAUDE_HEAD_BYTES).toBe(256 * 1024)
    // The first prompt starts past the head: the session reads as having none, so it is not listed.
    transcript(SESSIONS.farPrompt, [owner(SESSIONS.farPrompt), ...padding(CLAUDE_HEAD_BYTES), prompt('Placeholder far ask')])
    // The first prompt ends inside the head, followed by megabytes the reader never needs.
    const head = [owner(SESSIONS.nearPrompt), ...padding(CLAUDE_HEAD_BYTES - 40 * 1024), prompt('Placeholder near ask')]
    transcript(SESSIONS.nearPrompt, [...head, ...padding(4 * 1024 * 1024)])

    const sessions = await listClaudeSessions(CURSOR, { env })

    expect(sessions.map((s) => [s.nativeRef, s.firstMessage])).toEqual([[SESSIONS.nearPrompt, 'Placeholder near ask']])
  })

  it('reads a complete last line without a trailing newline, and lists a first prompt of images only', async () => {
    const path = join(projects, '-tmp-orbit-fixture-project', `${SESSIONS.recent}.jsonl`)
    writeFileSync(path, [owner(SESSIONS.recent), attachment(), prompt('Placeholder unterminated ask')].join('\n'))
    utimesSync(path, AFTER, AFTER)
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }
    transcript(SESSIONS.titled, [owner(SESSIONS.titled), prompt('', { message: { role: 'user', content: [image] } })])

    const sessions = await listClaudeSessions(CURSOR, { env })

    expect(new Map(sessions.map((s) => [s.nativeRef, s.firstMessage]))).toEqual(
      new Map([
        [SESSIONS.recent, 'Placeholder unterminated ask'],
        [SESSIONS.titled, 'Pasted image'],
      ]),
    )
  })

  it('marks a head final only when growth cannot change it', async () => {
    const path = (ref: string) => join(projects, '-tmp-orbit-fixture-project', `${ref}.jsonl`)
    // A prompt found: final.
    transcript(SESSIONS.recent, [owner(SESSIONS.recent), prompt('Placeholder ask')])
    // No prompt, and the file is shorter than the head: a prompt may still be written.
    transcript(SESSIONS.old, [owner(SESSIONS.old), attachment()])
    // No prompt in the head, and the line it cuts is complete: a prompt after it starts past the head, so never counts.
    transcript(SESSIONS.farPrompt, [owner(SESSIONS.farPrompt), ...padding(CLAUDE_HEAD_BYTES), prompt('Placeholder far ask')])
    // No prompt in the head, and the line it cuts runs to the end of the file: it may be a prompt still being written.
    const long = line({ type: 'attachment', cwd: FOLDER, blob: 'x'.repeat(CLAUDE_HEAD_BYTES * 2) })
    const open = join(projects, '-tmp-orbit-fixture-project', `${SESSIONS.noPrompt}.jsonl`)
    writeFileSync(open, [owner(SESSIONS.noPrompt), long].join('\n'))

    const heads = await Promise.all([SESSIONS.recent, SESSIONS.old, SESSIONS.farPrompt, SESSIONS.noPrompt].map((r) => readClaudeHead(path(r))))

    expect(heads.map((h) => [h.firstMessage, h.final])).toEqual([
      ['Placeholder ask', true],
      [null, false],
      [null, true],
      [null, false],
    ])
  })

  it('starts a history turn at a prompt of images only', async () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }
    transcript(SESSIONS.recent, [
      owner(SESSIONS.recent),
      prompt('Placeholder first ask'),
      answer('Placeholder first answer'),
      prompt('', { message: { role: 'user', content: [image] } }),
      answer('Placeholder image answer'),
    ])

    const history = await readClaudeHistory(SESSIONS.recent, env)

    expect(history?.turns.map((t) => [t.userText, t.assistantFinal])).toEqual([
      ['Placeholder first ask', 'Placeholder first answer'],
      ['Pasted image', 'Placeholder image answer'],
    ])
  })

  it('keeps a found first prompt while the transcript grows, and reads it again when it shrinks', async () => {
    transcript(SESSIONS.recent, [owner(SESSIONS.recent), prompt('Placeholder first ask'), answer('Placeholder answer')])
    expect((await listClaudeSessions(CURSOR, { env })).map((s) => s.firstMessage)).toEqual(['Placeholder first ask'])

    // Grown (appended to): the head is unchanged, so the prompt found before stands without a read.
    transcript(SESSIONS.recent, [owner(SESSIONS.recent), prompt('Placeholder other ask'), answer('Placeholder answer'), answer('Placeholder more')])
    expect((await listClaudeSessions(CURSOR, { env })).map((s) => s.firstMessage)).toEqual(['Placeholder first ask'])

    // Smaller than when read: the file was replaced, so its head is read again.
    transcript(SESSIONS.recent, [owner(SESSIONS.recent), prompt('Placeholder new')])
    expect((await listClaudeSessions(CURSOR, { env })).map((s) => s.firstMessage)).toEqual(['Placeholder new'])
  })

  it('reads a first prompt whole when it starts in the head and its pasted images run past it', async () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(600 * 1024) } }
    const withImages = prompt('', { message: { role: 'user', content: [image, image, { type: 'text', text: 'Placeholder ask with screenshots' }] } })
    transcript(SESSIONS.recent, [owner(SESSIONS.recent), attachment(), withImages, answer('Placeholder answer')])
    // A prompt cut by the end of the file (still being written) is not read as one.
    transcript(SESSIONS.titled, [owner(SESSIONS.titled), attachment(), withImages.slice(0, CLAUDE_HEAD_BYTES + 1024)])

    const sessions = await listClaudeSessions(CURSOR, { env })

    expect(sessions.map((s) => [s.nativeRef, s.firstMessage, s.folder])).toEqual([
      [SESSIONS.recent, 'Placeholder ask with screenshots', FOLDER],
    ])
  })
})

describe('listCodexSessions', () => {
  const thread = (over: Partial<Thread> & { id: string; updatedAt: number }): Thread =>
    ({
      sessionId: over.id,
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
      createdAt: over.updatedAt - 60,
      recencyAt: over.updatedAt,
      status: { type: 'notLoaded' },
      path: null,
      cwd: FOLDER,
      cliVersion: '0.0.0',
      originator: 'codex-tui',
      source: 'cli',
      threadSource: null,
      agentNickname: null,
      agentRole: null,
      gitInfo: null,
      name: null,
      turns: [],
      ...over,
    }) as Thread

  /** A fake app-server client: answers thread/list from `pages`, keyed by the cursor it was given. */
  function fakeCodex(pages: Record<string, ThreadListResponse>) {
    const calls: { method: string; params: ThreadListParams }[] = []
    return {
      calls,
      async call<T>(method: string, params: unknown): Promise<T> {
        const p = params as ThreadListParams
        calls.push({ method, params: p })
        const page = pages[p.cursor ?? 'first']
        if (!page) throw new Error(`unexpected cursor ${p.cursor}`)
        return page as T
      },
    }
  }

  const sec = (d: Date) => Math.floor(d.getTime() / 1000)
  const ids = {
    a: '019a0000-0000-7000-8000-00000000000a',
    b: '019a0000-0000-7000-8000-00000000000b',
    c: '019a0000-0000-7000-8000-00000000000c',
    d: '019a0000-0000-7000-8000-00000000000d',
  }

  it('lists codex threads since a cursor', async () => {
    const codex = fakeCodex({
      first: { data: [thread({ id: ids.a, updatedAt: sec(AFTER), name: 'Placeholder thread name' })], nextCursor: 'p2', backwardsCursor: null, readStates: null },
      p2: {
        data: [
          thread({ id: ids.b, updatedAt: sec(AFTER) - 3600, preview: 'Placeholder second ask', cwd: '/Users/placeholder/fixture/other' }),
          thread({ id: ids.c, updatedAt: sec(BEFORE) }),
        ],
        nextCursor: 'p3',
        backwardsCursor: null,
        readStates: null,
      },
    })

    const sessions = await listCodexSessions(codex, CURSOR)

    expect(sessions).toEqual([
      { provider: 'codex', nativeRef: ids.a, folder: FOLDER, title: 'Placeholder thread name', firstMessage: 'Placeholder codex ask', lastActivityAt: sec(AFTER) * 1000, startedAt: (sec(AFTER) - 60) * 1000, startedIn: 'terminal', excluded: null, parentRef: null },
      { provider: 'codex', nativeRef: ids.b, folder: '/Users/placeholder/fixture/other', title: null, firstMessage: 'Placeholder second ask', lastActivityAt: (sec(AFTER) - 3600) * 1000, startedAt: (sec(AFTER) - 3660) * 1000, startedIn: 'terminal', excluded: null, parentRef: null },
    ])
    // Newest first in pages of 50, interactive sources only, from the state database alone (the rollout-scanning
    // listing drops threads an agent started, a ChatGPT dot's among them); paging stops at the first thread older than
    // the cursor.
    expect(codex.calls.map((c) => c.method)).toEqual(['thread/list', 'thread/list'])
    const listed = { limit: CODEX_PAGE_SIZE, sortKey: 'updated_at', sortDirection: 'desc', sourceKinds: ['cli', 'vscode'], useStateDbOnly: true }
    expect(codex.calls.map((c) => c.params)).toEqual([
      { ...listed, cursor: null },
      { ...listed, cursor: 'p2' },
    ])
    expect(CODEX_PAGE_SIZE).toBe(50)
  })

  it('restricts the codex listing to ORBIT_OUTSIDE_CODEX_CWD folders when set, and not otherwise', async () => {
    const page = (): ThreadListResponse => ({ data: [thread({ id: ids.a, updatedAt: sec(AFTER) })], nextCursor: null, backwardsCursor: null, readStates: null })
    const scoped = fakeCodex({ first: page() })
    await listCodexSessions(scoped, CURSOR, { ORBIT_OUTSIDE_CODEX_CWD: ['/Users/placeholder/fixture/a', '', '/Users/placeholder/fixture/b'].join(delimiter) })
    expect(scoped.calls[0]!.params.cwd).toEqual(['/Users/placeholder/fixture/a', '/Users/placeholder/fixture/b'])

    const open = fakeCodex({ first: page() })
    await listCodexSessions(open, CURSOR, {})
    expect(open.calls[0]!.params).not.toHaveProperty('cwd')
  })

  it('skips ephemeral threads and sessions without a user message', async () => {
    const codex = fakeCodex({
      first: {
        data: [
          thread({ id: ids.a, updatedAt: sec(AFTER), ephemeral: true }),
          thread({ id: ids.b, updatedAt: sec(AFTER), preview: '' }),
          thread({ id: ids.c, updatedAt: sec(AFTER), preview: '   ' }),
          thread({ id: ids.d, updatedAt: sec(AFTER) }),
        ],
        nextCursor: null,
        backwardsCursor: null,
        readStates: null,
      },
    })

    const sessions = await listCodexSessions(codex, CURSOR)

    expect(sessions.map((s) => s.nativeRef)).toEqual([ids.d])
  })

  it('lists a thread updated in the cursor second, comparing whole seconds', async () => {
    const at = sec(AFTER)
    const page = (): ThreadListResponse => ({
      data: [thread({ id: ids.a, updatedAt: at }), thread({ id: ids.b, updatedAt: at - 1 })],
      nextCursor: null,
      backwardsCursor: null,
      readStates: null,
    })
    // The cursor at exactly the thread's update, and later within the same second: both list it.
    expect((await listCodexSessions(fakeCodex({ first: page() }), at * 1000)).map((s) => s.nativeRef)).toEqual([ids.a])
    expect((await listCodexSessions(fakeCodex({ first: page() }), at * 1000 + 999)).map((s) => s.nativeRef)).toEqual([ids.a])
    expect(await listCodexSessions(fakeCodex({ first: page() }), (at + 1) * 1000)).toEqual([])
  })

  it('lists Orbit\'s own and non-interactive threads as excluded, by originator and source kind', async () => {
    const codex = fakeCodex({
      first: {
        data: [
          thread({ id: ids.a, updatedAt: sec(AFTER), originator: 'orbit', source: 'vscode' }),
          thread({ id: ids.b, updatedAt: sec(AFTER), originator: null, source: { subAgent: 'review' } as Thread['source'] }),
        ],
        nextCursor: null,
        backwardsCursor: null,
        readStates: null,
      },
    })

    const sessions = await listCodexSessions(codex, CURSOR)

    expect(sessions.map((s) => [s.excluded, s.startedIn])).toEqual([
      ['orbit thread', 'codex_app'],
      ['non-interactive source', 'codex_app'],
    ])
  })

  it('stops paging on a repeated cursor and after CODEX_MAX_PAGES pages', async () => {
    expect(CODEX_MAX_PAGES).toBe(200)
    const page = (id: string, nextCursor: string | null): ThreadListResponse => ({
      data: [thread({ id, updatedAt: sec(AFTER) })],
      nextCursor,
      backwardsCursor: null,
      readStates: null,
    })
    // The server hands back the cursor it was given: the second page is not asked for again.
    const looping = fakeCodex({ first: page(ids.a, 'same'), same: page(ids.b, 'same') })
    expect((await listCodexSessions(looping, CURSOR)).map((s) => s.nativeRef)).toEqual([ids.a, ids.b])
    expect(looping.calls).toHaveLength(2)

    // Ever-new cursors: at most CODEX_MAX_PAGES calls.
    let n = 0
    const endless = {
      async call<T>(): Promise<T> {
        n++
        return page(ids.c, `c${n}`) as T
      },
    }
    await listCodexSessions(endless, CURSOR)
    expect(n).toBe(CODEX_MAX_PAGES)
  })

  it('asks which of the given threads are archived in one call', async () => {
    const codex = fakeCodex({ first: { data: [thread({ id: ids.b, updatedAt: sec(AFTER) })], nextCursor: 'more', backwardsCursor: null, readStates: null } })

    expect(await listArchivedCodexIds(codex, [ids.a, ids.b])).toEqual(new Set([ids.b]))
    expect(await listArchivedCodexIds(codex, [])).toEqual(new Set())

    expect(codex.calls).toHaveLength(1)
    expect(codex.calls[0]!.params).toMatchObject({ archived: true, includedThreadIds: [ids.a, ids.b], limit: 2 })
  })
})
