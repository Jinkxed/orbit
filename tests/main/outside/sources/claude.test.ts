// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readClaudeHistory } from '../../../../src/main/providers/claude/history'
import { isCoworkSessionWrite } from '../../../../src/main/cowork/paths'
import { ClaudeAppState, claudeSource } from '../../../../src/main/outside/sources/claude'
import { LiveSnapshot } from '../../../../src/main/outside/liveness'
import { readThread } from '../../../../src/main/outside/thread/tail'
import { runSourceContract } from './contract'

const FOLDER = '/Users/placeholder/fixture/project'
const line = (o: Record<string, unknown>) => JSON.stringify(o)

let root: string
let projects: string
let desktop: string
let cowork: string
let env: NodeJS.ProcessEnv

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-claude-source-'))
  projects = join(root, 'projects')
  desktop = join(root, 'claude-code-sessions')
  cowork = join(root, 'local-agent-mode-sessions')
  mkdirSync(join(projects, '-tmp-orbit-fixture-project'), { recursive: true })
  mkdirSync(join(desktop, 'acct', 'org'), { recursive: true })
  mkdirSync(join(cowork, 'acct', 'org'), { recursive: true })
  env = { CLAUDE_PROJECTS_DIR: projects, CLAUDE_DESKTOP_SESSIONS_DIR: desktop, CLAUDE_COWORK_SESSIONS_DIR: cowork }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const make = () => claudeSource({ env, readHistory: (ref) => readClaudeHistory(ref, env), live: async () => null })

function transcript(ref: string, activeAt: number): void {
  const path = join(projects, '-tmp-orbit-fixture-project', `${ref}.jsonl`)
  writeFileSync(
    path,
    `${line({ type: 'user', cwd: FOLDER, isSidechain: false, timestamp: '2026-11-25T12:00:01.000Z', message: { role: 'user', content: 'Placeholder prompt' } })}\n`,
  )
  const when = new Date(activeAt)
  utimesSync(path, when, when)
}

function desktopFile(name: string, body: Record<string, unknown>): void {
  writeFileSync(join(desktop, 'acct', 'org', `${name}.json`), JSON.stringify(body))
}

/**
 * A scheduled task's run as the desktop app records it: started at 1000, its turn ended at 2000, completed or (waiting)
 * blocked on Chad with nothing typed since.
 */
const scheduledRun = (taskId: string, { waiting = false } = {}): Record<string, unknown> => ({
  scheduledTaskId: taskId,
  createdAt: 1000,
  latestUserFrameAt: 1001,
  lastTurnEdgeAt: 2000,
  postTurnSummary: { status_category: waiting ? 'blocked' : 'completed', needs_action: waiting ? 'Placeholder ask' : '', status_detail: '', summarizes_uuid: 'u' },
})

runSourceContract('the Claude source', () => ({
  source: make(),
  fixture: { addSession: transcript, unknownRef: '99999999-9999-4999-8999-999999999999' },
}))

describe('claudeSource', () => {
  it('appState reads postTurnSummary and turnWrapUp', async () => {
    desktopFile('local_x', {
      sessionId: 'local_x',
      cliSessionId: 'fa241ef6-2160-48a7-a2ce-1a67b912eb4a',
      postTurnSummary: { status_category: 'blocked', needs_action: 'Reply to the vendor', status_detail: '', summarizes_uuid: 'u1' },
      turnWrapUp: { description: 'Shipped the fix' },
    })
    const state = (await make().appState!()).get('fa241ef6-2160-48a7-a2ce-1a67b912eb4a')
    expect(state).toMatchObject({
      desktopSessionId: 'local_x',
      summary: { category: 'blocked', needsAction: 'Reply to the vendor', detail: null, turnRef: 'u1' },
      wrapUp: 'Shipped the fix',
    })
  })

  it('a turn that ended blocked or needing Chad waits on him until he replies', async () => {
    const ref = (n: number) => `0000000${n}-aaaa-4aaa-8aaa-00000000000${n}`
    // Blocked by the app's post-turn summary, nothing typed since the turn ended: waiting on Chad.
    desktopFile('local_b1', { sessionId: 'local_b1', cliSessionId: ref(1), lastTurnEdgeAt: 2000, latestUserFrameAt: 1000,
      postTurnSummary: { status_category: 'blocked', needs_action: 'say go to restart Docker', status_detail: '', summarizes_uuid: 'u' } })
    // Wrap-up that names something Chad must do: waiting on him too.
    desktopFile('local_b2', { sessionId: 'local_b2', cliSessionId: ref(2), lastTurnEdgeAt: 2000, latestUserFrameAt: 1000,
      turnWrapUp: { description: 'Done', needsUser: 'Share the folder with Greg' } })
    // Blocked, but Chad has typed since: no longer waiting.
    desktopFile('local_b3', { sessionId: 'local_b3', cliSessionId: ref(3), lastTurnEdgeAt: 2000, latestUserFrameAt: 3000,
      postTurnSummary: { status_category: 'blocked', needs_action: 'pick one', status_detail: '', summarizes_uuid: 'u' } })
    // Completed or ready for review, nothing asked: not waiting.
    desktopFile('local_b4', { sessionId: 'local_b4', cliSessionId: ref(4), lastTurnEdgeAt: 2000, latestUserFrameAt: 1000,
      postTurnSummary: { status_category: 'review_ready', needs_action: '', status_detail: 'PR open', summarizes_uuid: 'u' },
      turnWrapUp: { description: 'Opened the PR' } })
    const state = await make().appState!()
    expect([1, 2, 3, 4].map((n) => state.get(ref(n))?.awaitingPerson)).toEqual([true, true, false, false])
  })

  it('appState leaves summary and wrapUp null when the app wrote neither', async () => {
    desktopFile('local_y', { sessionId: 'local_y', cliSessionId: 'c7cba65d-4441-424a-9bf5-7f02961e63f3', postTurnSummary: null, turnWrapUp: { description: '' } })
    expect((await make().appState!()).get('c7cba65d-4441-424a-9bf5-7f02961e63f3')).toMatchObject({ summary: null, wrapUp: null })
  })

  it('a side session names its parent by the CLI session id the parent desktop file maps to', async () => {
    const parent = '1a000000-0000-4000-8000-000000000001'
    const child = '1a000000-0000-4000-8000-000000000002'
    const orphan = '1a000000-0000-4000-8000-000000000003'
    desktopFile('local_parent', { sessionId: 'local_parent', cliSessionId: parent })
    desktopFile('local_child', {
      sessionId: 'local_child',
      cliSessionId: child,
      spawnedFrom: { sessionId: 'local_parent', taskId: 'task_1', title: 'Placeholder child', sideSession: true, name: 'child' },
    })
    desktopFile('local_orphan', { sessionId: 'local_orphan', cliSessionId: orphan, spawnedFrom: { sessionId: 'local_gone' } })
    transcript(parent, 1_000)
    transcript(child, 1_000)
    const source = make()
    const state = await source.appState!()
    expect(state.get(child)?.parentRef).toBe(parent)
    expect(state.get(parent)?.parentRef).toBeNull()
    expect(state.get(orphan)?.parentRef).toBeNull()
    const listed = await source.list(0, { appState: state })
    expect(listed.find((s) => s.nativeRef === child)?.parentRef).toBe(parent)
    expect(listed.find((s) => s.nativeRef === parent)?.parentRef).toBeNull()
  })

  it('a desktop session opens by url, a terminal session by resume command', () => {
    const source = make()
    expect(source.open({ nativeRef: 'abc', desktopSessionId: 'local_x', startedIn: null })).toEqual({
      url: 'claude://code/continue?session=local_x',
      resume: 'claude --resume abc',
    })
    expect(source.open({ nativeRef: 'abc', desktopSessionId: null, startedIn: null })).toEqual({ url: null, resume: 'claude --resume abc' })
    expect(source.open({ nativeRef: '../../etc?x=1', desktopSessionId: null, startedIn: null })).toEqual({ url: null, resume: null })
  })

  // claude://resume is what Claude Code's /desktop opens; the app imports the session by it, sdk-cli ones included.
  it("a run's session the app does not have opens by the resume link that hands it over; one the app has, by its own id", () => {
    const source = make()
    expect(source.open({ nativeRef: 'a09dcc73-1270-47b1-9c5d-d2a9ef697aa2', desktopSessionId: null, startedIn: null, ofRun: true })).toEqual({
      url: 'claude://resume?session=a09dcc73-1270-47b1-9c5d-d2a9ef697aa2',
      resume: 'claude --resume a09dcc73-1270-47b1-9c5d-d2a9ef697aa2',
    })
    expect(source.open({ nativeRef: 'abc', desktopSessionId: 'local_x', startedIn: null, ofRun: true }).url).toBe('claude://code/continue?session=local_x')
    expect(source.open({ nativeRef: '../../etc?x=1', desktopSessionId: null, startedIn: null, ofRun: true })).toEqual({ url: null, resume: null })
  })

  it("archived is the asked refs the desktop app has archived, or as a scheduled task's run that does not wait on Chad", async () => {
    const [archived, scheduled, open, unknown, waiting] = [
      '1a000000-0000-4000-8000-000000000001',
      '1a000000-0000-4000-8000-000000000002',
      '1a000000-0000-4000-8000-000000000003',
      '1a000000-0000-4000-8000-000000000004',
      '1a000000-0000-4000-8000-000000000005',
    ]
    desktopFile('local_a', { sessionId: 'local_a', cliSessionId: archived, isArchived: true })
    desktopFile('local_b', { sessionId: 'local_b', cliSessionId: scheduled, scheduledTaskId: 'task-1' })
    desktopFile('local_c', { sessionId: 'local_c', cliSessionId: open, isArchived: false, scheduledTaskId: '' })
    desktopFile('local_w', { sessionId: 'local_w', cliSessionId: waiting, ...scheduledRun('task-1', { waiting: true }) })
    const source = make()
    expect(await source.archived!([archived, scheduled, open, unknown, waiting])).toEqual(new Set([archived, scheduled]))
    // Only refs asked about: an archived session not asked about is not returned.
    expect(await source.archived!([open, unknown])).toEqual(new Set())
    // Once the waiting run stops waiting (Chad replied in the app), it is a quiet run again: archived.
    desktopFile('local_w', { sessionId: 'local_w', cliSessionId: waiting, ...scheduledRun('task-1', { waiting: true }), latestUserFrameAt: 3000 })
    utimesSync(join(desktop, 'acct', 'org', 'local_w.json'), new Date(), new Date(Date.now() + 5_000))
    expect(await source.archived!([waiting])).toEqual(new Set([waiting]))
  })

  it("archived judges from the scan's app state when it is given one, reading nothing again", async () => {
    const [archived, quiet] = ['1a000000-0000-4000-8000-000000000011', '1a000000-0000-4000-8000-000000000012']
    // On disk neither is archived; the scan's app state (read moments before) says one is and the other is a quiet run.
    desktopFile('local_a', { sessionId: 'local_a', cliSessionId: archived, isArchived: false })
    const source = make()
    const state = await source.appState!()
    state.set(archived, { ...state.get(archived)!, archived: true })
    state.set(quiet, { ...state.get(archived)!, archived: false, scheduledTaskId: 'task-1', scheduled: true, awaitingPerson: false })
    expect(await source.archived!([archived, quiet], state)).toEqual(new Set([archived, quiet]))
    expect(await source.archived!([archived, quiet])).toEqual(new Set())
  })

  it("reads a scheduled run's task id, start and whether its turn is open", async () => {
    const [ended, open, untimed] = ['1d000000-0000-4000-8000-000000000001', '1d000000-0000-4000-8000-000000000002', '1d000000-0000-4000-8000-000000000003']
    desktopFile('local_e', { sessionId: 'local_e', cliSessionId: ended, ...scheduledRun('task-1') })
    desktopFile('local_o', { sessionId: 'local_o', cliSessionId: open, scheduledTaskId: 'task-1', latestUserFrameAt: 1500 })
    desktopFile('local_u', { sessionId: 'local_u', cliSessionId: untimed })
    const state = await make().appState!()
    expect(state.get(ended)).toMatchObject({ scheduledTaskId: 'task-1', scheduled: true, startedAt: 1000, turnOpen: false })
    expect(state.get(open)).toMatchObject({ scheduledTaskId: 'task-1', scheduled: true, startedAt: 1500, turnOpen: true })
    expect(state.get(untimed)).toMatchObject({ scheduledTaskId: null, scheduled: false, startedAt: null, turnOpen: false })
  })

  it('lists a scheduled run as scheduled only while it does not wait on Chad', async () => {
    const [quiet, waiting] = ['1e000000-0000-4000-8000-000000000001', '1e000000-0000-4000-8000-000000000002']
    desktopFile('local_q', { sessionId: 'local_q', cliSessionId: quiet, ...scheduledRun('task-1') })
    desktopFile('local_w', { sessionId: 'local_w', cliSessionId: waiting, ...scheduledRun('task-1', { waiting: true }) })
    transcript(quiet, 5_000)
    transcript(waiting, 5_000)
    const source = make()
    const byRef = new Map((await source.list(0, { appState: await source.appState!() })).map((s) => [s.nativeRef, s]))
    expect(byRef.get(quiet)?.scheduled).toBe(true)
    expect(byRef.get(waiting)?.scheduled).toBe(false)
  })

  it("lists a scheduled run waiting on Chad though its transcript is older than since; a quiet one or a plain session that old is not", async () => {
    const [waiting, quiet, plain] = ['1f000000-0000-4000-8000-000000000001', '1f000000-0000-4000-8000-000000000002', '1f000000-0000-4000-8000-000000000003']
    desktopFile('local_w', { sessionId: 'local_w', cliSessionId: waiting, ...scheduledRun('task-1', { waiting: true }) })
    desktopFile('local_q', { sessionId: 'local_q', cliSessionId: quiet, ...scheduledRun('task-1') })
    for (const ref of [waiting, quiet, plain]) transcript(ref, 5_000)
    const source = make()
    // With the scan's app state, and without it (read here).
    for (const ctx of [{ appState: await source.appState!() }, {}]) {
      const listed = await source.list(60_000, ctx)
      expect(listed.map((s) => [s.nativeRef, s.lastActivityAt, s.scheduled])).toEqual([[waiting, 5_000, false]])
    }
  })

  it('says whether a Claude process runs for each desktop session, and unknown when the process list cannot be read', async () => {
    const [alive, gone] = ['1b000000-0000-4000-8000-000000000001', '1b000000-0000-4000-8000-000000000002']
    desktopFile('local_alive', { sessionId: 'local_alive', cliSessionId: alive })
    desktopFile('local_gone', { sessionId: 'local_gone', cliSessionId: gone })
    // The desktop sessions the app knows are what the live read is asked about (the ps fallback looks only for those).
    let asked: string[] = []
    const state = await claudeSource({ env, readHistory: async () => null, live: async (ids) => ((asked = ids), new LiveSnapshot(new Map(), new Set(['local_alive']))) }).appState!()
    expect(asked.sort()).toEqual(['local_alive', 'local_gone'])
    expect(state.get(alive)?.hostRunning).toBe(true)
    expect(state.get(gone)?.hostRunning).toBe(false)
    const unknown = await claudeSource({ env, readHistory: async () => null, live: async () => null }).appState!()
    expect(unknown.get(alive)?.hostRunning).toBeNull()
    // A registry record says so by the session's own id, whatever its desktop id.
    const holder = { pid: 101, sessionId: gone, hostSessionId: null, socketPath: null, peerProtocol: 1, kind: 'interactive', procStart: null, verified: true }
    const registered = await claudeSource({ env, readHistory: async () => null, live: async () => new LiveSnapshot(new Map([[gone, holder]])) }).appState!()
    expect(registered.get(gone)?.hostRunning).toBe(true)
    expect(registered.get(alive)?.hostRunning).toBe(false)
  })

  it('lists an SDK entry point as excluded, and a cli entry point as started in a terminal', async () => {
    const write = (ref: string, entrypoint: string) => {
      const path = join(projects, '-tmp-orbit-fixture-project', `${ref}.jsonl`)
      writeFileSync(path, `${line({ type: 'user', cwd: FOLDER, entrypoint, isSidechain: false, message: { role: 'user', content: 'Placeholder prompt' } })}\n`)
    }
    write('2b000000-0000-4000-8000-000000000001', 'sdk-py')
    write('2b000000-0000-4000-8000-000000000002', 'cli')
    write('2b000000-0000-4000-8000-000000000003', 'claude-desktop')
    const byRef = new Map((await make().list(0, {})).map((s) => [s.nativeRef, s]))
    expect(byRef.get('2b000000-0000-4000-8000-000000000001')).toMatchObject({ excluded: 'sdk entry point', startedIn: 'claude' })
    expect(byRef.get('2b000000-0000-4000-8000-000000000002')).toMatchObject({ excluded: null, startedIn: 'terminal' })
    expect(byRef.get('2b000000-0000-4000-8000-000000000003')).toMatchObject({ excluded: null, startedIn: 'claude' })
  })

  it('watches the projects, desktop sessions and Cowork folders, and caps a cursor one second behind the listing start', () => {
    const source = make()
    expect(source.folders()).toEqual([projects, desktop, { path: cowork, accepts: isCoworkSessionWrite }])
    expect(source.cursorCap(5000)).toBe(4000)
  })

  it("takes only Cowork's session records, scheduled tasks and transcripts as a change, never its other files", () => {
    for (const rel of ['acct/org/local_ab-1.json', 'acct/org/scheduled-tasks.json', 'acct/org/local_ab-1/.claude/projects/-sessions-vm/abc.jsonl']) {
      expect(isCoworkSessionWrite(rel)).toBe(true)
    }
    for (const rel of [
      'acct/org/local_ab-1/outputs/report.md',
      'acct/org/local_ab-1/.claude/backups/x.json',
      'acct/org/local_ab-1/audit.jsonl',
      'acct/org/cowork_plugins/installed_plugins.json',
      'acct/org/todos.json',
      'acct/local_ab-1.json',
    ]) {
      expect(isCoworkSessionWrite(rel)).toBe(false)
    }
  })

  it('reads a session thread from its transcript, and names the transcript as its record', async () => {
    const ref = '2c000000-0000-4000-8000-000000000001'
    const path = join(projects, '-tmp-orbit-fixture-project', `${ref}.jsonl`)
    writeFileSync(
      path,
      [
        line({ type: 'user', uuid: 'u-1', timestamp: '2026-11-25T12:00:01.000Z', message: { role: 'user', content: 'Placeholder prompt' } }),
        line({ type: 'assistant', uuid: 'a-1', timestamp: '2026-11-25T12:00:02.000Z', message: { id: 'm-1', content: [{ type: 'text', text: 'Placeholder answer' }] } }),
      ].join('\n') + '\n',
    )
    const source = make()
    expect(await source.recordPath(ref)).toBe(path)
    expect(await readThread(path, source.parseThread)).toEqual({
      items: [
        { kind: 'user', id: 'u-1', text: 'Placeholder prompt', at: '2026-11-25T12:00:01.000Z' },
        { kind: 'assistant', id: 'a-1', text: 'Placeholder answer', at: '2026-11-25T12:00:02.000Z' },
      ],
    })
  })
})

describe('claudeSource approval signals', () => {
  const DESKTOP_REF = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const TERMINAL_REF = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const NOW = Date.now()
  let signals: string
  beforeEach(() => {
    signals = join(root, 'orbit', 'signals', 'claude')
  })
  const makeWithSignals = () => claudeSource({ env, signalsDir: signals, readHistory: (ref) => readClaudeHistory(ref, env), live: async () => null })
  const transcriptPath = (ref: string) => join(projects, '-tmp-orbit-fixture-project', `${ref}.jsonl`)
  function marker(ref: string, at: number, transcript = transcriptPath(ref)): void {
    mkdirSync(signals, { recursive: true })
    writeFileSync(join(signals, `${ref}.json`), JSON.stringify({ session_id: ref, transcript_path: transcript, at }))
  }
  const markerExists = (ref: string) => existsSync(join(signals, `${ref}.json`))

  it('a marker newer than the transcript makes a desktop session await Chad, keeping its desktop fields', async () => {
    transcript(DESKTOP_REF, NOW - 10_000)
    desktopFile('local_d', { sessionId: 'local_d', cliSessionId: DESKTOP_REF, title: 'Desktop one', lastFocusedAt: 42 })
    marker(DESKTOP_REF, NOW - 4_000)
    const state = (await makeWithSignals().appState!()).get(DESKTOP_REF)
    expect(state).toMatchObject({ awaitingPerson: true, desktopSessionId: 'local_d', title: 'Desktop one', lastFocusedAt: 42 })
  })

  it('a marker newer than the transcript makes a terminal session await Chad', async () => {
    transcript(TERMINAL_REF, NOW - 10_000)
    marker(TERMINAL_REF, NOW - 4_000)
    expect((await makeWithSignals().appState!()).get(TERMINAL_REF)).toEqual({
      title: null,
      desktopSessionId: null,
      lastFocusedAt: null,
      awaitingPerson: true,
      cwd: null,
      archived: false,
      scheduledTaskId: null,
      scheduled: false,
      startedAt: null,
      turnOpen: false,
      summary: null,
      wrapUp: null,
      parentRef: null,
      // Liveness reaches a terminal session the hook saw too (unknown here: no live read).
      hostRunning: null,
    })
  })

  it('a marker older than the transcript (approved or denied since) does not await Chad', async () => {
    transcript(DESKTOP_REF, NOW - 1_000)
    desktopFile('local_d', { sessionId: 'local_d', cliSessionId: DESKTOP_REF })
    marker(DESKTOP_REF, NOW - 4_000)
    transcript(TERMINAL_REF, NOW - 1_000)
    marker(TERMINAL_REF, NOW - 4_000)
    const state = await makeWithSignals().appState!()
    expect(state.get(DESKTOP_REF)).toMatchObject({ awaitingPerson: false, desktopSessionId: 'local_d' })
    expect(state.get(TERMINAL_REF)?.awaitingPerson).toBe(false)
    expect(markerExists(DESKTOP_REF)).toBe(true)
  })

  it("a scheduled run held on a tool approval waits on Chad: it is not archived, and is listed as not scheduled", async () => {
    transcript(DESKTOP_REF, NOW - 10_000)
    desktopFile('local_d', { sessionId: 'local_d', cliSessionId: DESKTOP_REF, ...scheduledRun('task-1') })
    const source = makeWithSignals()
    expect(await source.archived!([DESKTOP_REF])).toEqual(new Set([DESKTOP_REF]))
    marker(DESKTOP_REF, NOW - 4_000)
    expect(await source.archived!([DESKTOP_REF])).toEqual(new Set())
    const listed = await source.list(NOW, { appState: await source.appState!() })
    expect(listed.map((s) => [s.nativeRef, s.scheduled])).toEqual([[DESKTOP_REF, false]])
  })

  it("a desktop session already awaiting Chad stays so whatever its marker says", async () => {
    transcript(DESKTOP_REF, NOW - 1_000)
    desktopFile('local_d', { sessionId: 'local_d', cliSessionId: DESKTOP_REF, interruptedAwaitingPerson: true, interruptedByQuitAt: 5 })
    marker(DESKTOP_REF, NOW - 4_000)
    expect((await makeWithSignals().appState!()).get(DESKTOP_REF)?.awaitingPerson).toBe(true)
  })

  it('keeps a marker it cannot read now, and reads it again once it can', async () => {
    transcript(TERMINAL_REF, NOW - 10_000)
    marker(TERMINAL_REF, NOW - 4_000)
    const path = join(signals, `${TERMINAL_REF}.json`)
    chmodSync(path, 0o000)
    try {
      expect((await makeWithSignals().appState!()).has(TERMINAL_REF)).toBe(false)
      expect(markerExists(TERMINAL_REF)).toBe(true)
    } finally {
      chmodSync(path, 0o644)
    }
    expect((await makeWithSignals().appState!()).get(TERMINAL_REF)?.awaitingPerson).toBe(true)
  })

  it('deletes a marker over 24 h old (clearing the wait) and one whose transcript is gone', async () => {
    transcript(TERMINAL_REF, NOW - 30 * 3_600_000)
    marker(TERMINAL_REF, NOW - 25 * 3_600_000)
    const gone = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    marker(gone, NOW - 1_000)
    const state = await makeWithSignals().appState!()
    expect(markerExists(TERMINAL_REF)).toBe(false)
    expect(markerExists(gone)).toBe(false)
    expect(state.get(TERMINAL_REF)?.awaitingPerson).toBe(false)
    expect(state.has(gone)).toBe(false)
  })

  it('leaves the marker cache alone: a later scan without the marker reads the desktop state as it is', async () => {
    transcript(DESKTOP_REF, NOW - 10_000)
    desktopFile('local_d', { sessionId: 'local_d', cliSessionId: DESKTOP_REF })
    marker(DESKTOP_REF, NOW - 4_000)
    const source = makeWithSignals()
    expect((await source.appState!()).get(DESKTOP_REF)?.awaitingPerson).toBe(true)
    rmSync(join(signals, `${DESKTOP_REF}.json`))
    expect((await source.appState!()).get(DESKTOP_REF)?.awaitingPerson).toBe(false)
  })

  it('watches the signals dir too, without creating it (launch does)', () => {
    expect(makeWithSignals().folders()).toEqual([projects, desktop, { path: cowork, accepts: isCoworkSessionWrite }, signals])
    expect(existsSync(signals)).toBe(false)
  })

  it('reads no waits when the signals dir is missing', async () => {
    desktopFile('local_d', { sessionId: 'local_d', cliSessionId: DESKTOP_REF })
    expect((await makeWithSignals().appState!()).get(DESKTOP_REF)?.awaitingPerson).toBe(false)
  })

  it('drops a file that is not a marker', async () => {
    mkdirSync(signals, { recursive: true })
    writeFileSync(join(signals, `${DESKTOP_REF}.json`), JSON.stringify({ session_id: TERMINAL_REF, transcript_path: '/x', at: 1 }))
    writeFileSync(join(signals, `${TERMINAL_REF}.json`), 'not json')
    expect((await makeWithSignals().appState!()).size).toBe(0)
    expect(markerExists(DESKTOP_REF)).toBe(false)
    expect(markerExists(TERMINAL_REF)).toBe(false)
  })
})

describe('claudeSource: Cowork sessions', () => {
  const VM = 'placeholder-vm-name'
  const SELECTED = '/Users/placeholder/fixture/selected'

  /** A Cowork record (`local_<id>.json`) as the Claude app writes it; `over` replaces fields. */
  function coworkRecord(id: string, cliSessionId: string, over: Record<string, unknown> = {}): void {
    writeFileSync(
      join(cowork, 'acct', 'org', `local_${id}.json`),
      JSON.stringify({
        sessionId: `local_${id}`,
        cliSessionId,
        title: 'Placeholder Cowork task',
        createdAt: 1_790_000_000_000,
        lastActivityAt: 1_790_000_100_000,
        isArchived: false,
        userSelectedFolders: [SELECTED, '/Users/placeholder/fixture/other'],
        vmProcessName: VM,
        cwd: `/sessions/${VM}`,
        systemPrompt: 'Placeholder system prompt',
        ...over,
      }),
    )
  }

  /** Its transcript, in the session's own folder, as the VM's Claude Code writes it; returns its path. */
  function coworkTranscript(id: string, cliSessionId: string, activeAt = 5000): string {
    const dir = join(cowork, 'acct', 'org', `local_${id}`, '.claude', 'projects', `-sessions-${VM}`)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${cliSessionId}.jsonl`)
    writeFileSync(
      path,
      [
        line({ type: 'user', uuid: 'u-1', cwd: `/sessions/${VM}`, entrypoint: 'local-agent', isSidechain: false, timestamp: '2026-11-25T12:00:01.000Z', message: { role: 'user', content: 'Placeholder Cowork prompt' } }),
        line({ type: 'assistant', uuid: 'a-1', timestamp: '2026-11-25T12:00:02.000Z', message: { id: 'm-1', content: [{ type: 'text', text: 'Placeholder Cowork answer' }] } }),
      ].join('\n') + '\n',
    )
    utimesSync(path, new Date(activeAt), new Date(activeAt))
    return path
  }

  const REF = '3c000000-0000-4000-8000-000000000001'

  it('lists under a new listing version, so an install that listed before Cowork lists the first-scan window once more', () => {
    // Version 2's cursor is past every Cowork transcript older than it, and version 3's past every one in the Claude app's
    // current layout (it found none); version 4 starts without one.
    expect(make().listingVersion).toBe(4)
  })

  it('lists a Cowork session read from its transcript in place: started in Cowork, in its first selected folder, with its title', async () => {
    coworkRecord('cw1', REF)
    coworkTranscript('cw1', REF)
    expect(await make().list(0, {})).toEqual([
      {
        provider: 'claude',
        nativeRef: REF,
        folder: SELECTED,
        title: 'Placeholder Cowork task',
        firstMessage: 'Placeholder Cowork prompt',
        lastActivityAt: 5000,
        startedAt: Date.parse('2026-11-25T12:00:01.000Z'),
        startedIn: 'cowork',
        excluded: null,
        archived: false,
        scheduled: false,
        parentRef: null,
      },
    ])
  })

  it('lists one with no selected folder in none (never the VM path), and an archived one as archived', async () => {
    coworkRecord('cw1', REF, { userSelectedFolders: [], isArchived: true })
    coworkTranscript('cw1', REF)
    expect(await make().list(0, {})).toMatchObject([{ nativeRef: REF, folder: null, archived: true }])
  })

  it('skips a record without a transcript, one that is not JSON, and a transcript older than since', async () => {
    coworkRecord('cw1', REF)
    coworkRecord('cw2', '3c000000-0000-4000-8000-000000000002')
    writeFileSync(join(cowork, 'acct', 'org', 'local_cw3.json'), '{not json')
    const source = make()
    expect(await source.list(0, {})).toEqual([])
    coworkTranscript('cw1', REF, 5000)
    expect((await source.list(0, {})).map((s) => s.nativeRef)).toEqual([REF])
    expect(await source.list(6000, {})).toEqual([])
  })

  it("lists a scheduled task's run as quiet (scheduled), whether by its session type or its task id, and archives it", async () => {
    const byType = '3c000000-0000-4000-8000-000000000002'
    const byTask = '3c000000-0000-4000-8000-000000000003'
    coworkRecord('cw1', REF)
    coworkRecord('cw2', byType, { sessionType: 'scheduled' })
    coworkRecord('cw3', byTask, { scheduledTaskId: 'placeholder-task' })
    for (const [id, ref] of [['cw1', REF], ['cw2', byType], ['cw3', byTask]] as const) coworkTranscript(id, ref)
    const source = make()
    const byRef = new Map((await source.list(0, {})).map((s) => [s.nativeRef, s.scheduled]))
    expect(byRef).toEqual(new Map([[REF, false], [byType, true], [byTask, true]]))
    expect(await source.archived!([REF, byType, byTask])).toEqual(new Set([byType, byTask]))
  })

  it("gives a Cowork session app state in Cowork's own map, with its own desktop id and no process check", async () => {
    coworkRecord('cw1', REF, { scheduledTaskId: 'placeholder-task' })
    coworkTranscript('cw1', REF)
    const live = vi.fn(async () => null)
    const source = claudeSource({ env, readHistory: (ref) => readClaudeHistory(ref, env), live })
    const all = await source.appState!()
    expect(all).toBeInstanceOf(ClaudeAppState)
    const scanned = all as ClaudeAppState
    expect(scanned.desktop.has(REF)).toBe(false)
    expect(scanned.cowork.get(REF)).toBe(all.get(REF))
    const state = all.get(REF)
    expect(state).toMatchObject({ desktopSessionId: 'local_cw1', title: 'Placeholder Cowork task', cwd: SELECTED, scheduledTaskId: 'placeholder-task', startedAt: 1_790_000_000_000 })
    expect(state?.hostRunning).toBeUndefined()
    expect(live).toHaveBeenCalledWith([])
  })

  it('keeps Cowork apart from the desktop app when both use the same local id: each session keeps its own, and no parent crosses over', async () => {
    const code = '3c000000-0000-4000-8000-00000000000c'
    const parent = '3c000000-0000-4000-8000-00000000000d'
    desktopFile('local_same', { sessionId: 'local_same', cliSessionId: code, title: 'Code session', spawnedFrom: { sessionId: 'local_parent' } })
    coworkRecord('same', REF)
    coworkRecord('parent', parent)
    coworkTranscript('same', REF)
    transcript(code, 5000)
    const source = make()
    const state = await source.appState!()
    expect(state.get(code)).toMatchObject({ desktopSessionId: 'local_same', title: 'Code session', parentRef: null })
    const parts = state as ClaudeAppState
    expect([...parts.desktop.keys()]).toEqual([code])
    expect([...parts.cowork.keys()].sort()).toEqual([REF, parent])
    expect(state.get(REF)).toMatchObject({ desktopSessionId: 'local_same' })
    const listed = new Map((await source.list(0, { appState: state })).map((s) => [s.nativeRef, s]))
    expect(listed.get(code)).toMatchObject({ startedIn: 'claude', title: 'Code session', parentRef: null })
    expect(listed.get(REF)).toMatchObject({ startedIn: 'cowork', title: 'Placeholder Cowork task' })
  })

  it('the desktop app wins a CLI session id both name, and lists that session once', async () => {
    desktopFile('local_code', { sessionId: 'local_code', cliSessionId: REF, title: 'Code session' })
    transcript(REF, 5000)
    coworkRecord('cw1', REF)
    coworkTranscript('cw1', REF)
    const source = make()
    const state = await source.appState!()
    expect(state.get(REF)).toMatchObject({ desktopSessionId: 'local_code', title: 'Code session' })
    expect(await source.list(0, { appState: state })).toMatchObject([{ nativeRef: REF, startedIn: 'claude', title: 'Code session' }])
  })

  it('a Cowork session opens in Cowork by its own id and resumes nowhere in place', () => {
    const source = make()
    expect(source.open({ nativeRef: REF, desktopSessionId: 'local_cw1', startedIn: 'cowork' })).toEqual({ url: 'claude://cowork/local_cw1', resume: null })
    expect(source.open({ nativeRef: REF, desktopSessionId: 'local_cw1', startedIn: 'claude' }).url).toBe('claude://code/continue?session=local_cw1')
  })

  it('reads a Cowork session thread and history from its transcript in place', async () => {
    coworkRecord('cw1', REF)
    const path = coworkTranscript('cw1', REF)
    const source = make()
    expect(await source.recordPath(REF)).toBe(path)
    expect((await readThread(path, source.parseThread))?.items.map((i) => i.kind)).toEqual(['user', 'assistant'])
    const history = await source.readHistory(REF)
    expect(history?.turns.at(-1)).toMatchObject({ userText: 'Placeholder Cowork prompt' })
    expect(await source.recordPath('3c000000-0000-4000-8000-0000000000ff')).toBeNull()
  })
})
