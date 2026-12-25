// @vitest-environment node
import { McpProgress } from '../../../src/main/providers/mcpProgress'
import { CAPABILITY_NOTICE, protectQuotedNotice } from '../../../src/shared/orbitContext'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as detached from '../../../src/main/detached'
import { CodexAdapter } from '../../../src/main/providers/codex/adapter'
import { CODEX_INITIALIZE, codexServerSocket, ensureCodexServer, readCodexServerRecord, stopCodexServer } from '../../../src/main/providers/codex/server'
import { connectWsLines, type WsLines } from '../../../src/main/providers/codex/wsLines'
import { JsonRpcClient } from '../../../src/main/providers/jsonrpc'
import type { NormalizedEvent, RunConfig } from '../../../src/main/providers/types'
import { noSkills } from './fakeAppServer'
import { killAll, shortOrbitHome, waitUntil } from '../../processes'
import { fakeCodexBin } from '../../fixtures/nodeLauncher'

const FAKE = fakeCodexBin()
const ARGS = ['app-server', '--enable', 'default_mode_request_user_input']
const ENV = { FAKE_CODEX_VERSION: '1.0.0' }

type Json = Record<string, unknown>

let home = ''
const started = new Set<number>()
const adapters: CodexAdapter[] = []
const controls: { rpc: JsonRpcClient; lines: WsLines }[] = []

// One server for the file: each test scripts threads of its own on it, so no test waits on a server start.
beforeAll(async () => {
  home = shortOrbitHome()
  process.env['ORBIT_HOME'] = home
  // The new home has no server to adopt. A system-wide scan here can stall on unrelated processes mid-exec.
  const scan = vi.spyOn(detached, 'processesMatching').mockResolvedValueOnce([])
  try {
    started.add((await ensureCodexServer({ bin: FAKE, args: ARGS, env: ENV })).pid)
  } finally {
    scan.mockRestore()
  }
})

afterEach(async () => {
  for (const a of adapters.splice(0)) await a.dispose()
  for (const c of controls.splice(0)) {
    c.rpc.close(new Error('test over'))
    c.lines.close()
  }
})

afterAll(async () => {
  await stopCodexServer()
  await killAll(started)
  started.clear()
  rmSync(home, { recursive: true, force: true })
  delete process.env['ORBIT_HOME']
})

/** The test's own connection to the fake server, which scripts its threads. */
async function control(): Promise<(method: string, params: Json) => Promise<unknown>> {
  const lines = await connectWsLines(codexServerSocket())
  const rpc = new JsonRpcClient(lines.stdout, lines.stdin, 'fake codex')
  controls.push({ rpc, lines })
  await rpc.request('initialize', CODEX_INITIALIZE)
  return (method, params) => rpc.request(method, params)
}

const user = (id: string, text = 'go') => ({ type: 'userMessage', id, clientId: null, content: [{ type: 'text', text, text_elements: [] }] })
const cmd = (id: string, status = 'completed') => ({ type: 'commandExecution', id, command: `/bin/zsh -lc 'sleep 25'`, status })
const said = (id: string, text: string, phase: string | null) => ({
  type: 'agentMessage', id, text, phase, moderation: null, memoryCitation: null, delivery: null, questions: null,
})
const turn = (id: string, status: string, items: unknown[]) => ({
  id, rootTurnId: null, items, itemsView: 'full', status, error: null, startedAt: 1, completedAt: status === 'inProgress' ? null : 2, durationMs: null,
})
const idle = { type: 'idle' }
const active = (flags: string[] = []) => ({ type: 'active', activeFlags: flags })

const cfg = (runId: string, nativeRef: string): RunConfig & { nativeRef: string } => ({
  runId, nativeRef, folder: '/tmp/orbit-test-folder', model: 'gpt-6.1-terra', permissionProfile: 'auto',
})

/** The file's one server outlives each adapter's quit: no watcher starts, and the server is not stopped. */
const KEEP_SERVER = { watch: async () => true, busyThreads: async () => null, stopServer: async () => {}, leave: () => {} }

/** The Codex item ids among events, and the turn ids of their turn.started, as storedItemIds reads them from the store. */
const itemIds = (events: readonly NormalizedEvent[]): string[] =>
  events.flatMap((e) => {
    const { itemId, turnId } = e as { itemId?: string; turnId?: string }
    return itemId ? [itemId] : e.type === 'turn.started' && turnId ? [turnId] : []
  })

/** The text of the last user message among events, as lastUserTurn reads it from the store. */
const lastUser = (events: readonly NormalizedEvent[]): string | null =>
  events.findLast((e): e is Extract<NormalizedEvent, { type: 'message' }> => e.type === 'message' && e.role === 'user')?.text ?? null

/**
 * An adapter as a newly launched Orbit has one, reading each run's stored events from `stored`, and when its last user
 * message was stored from `sentAt` (ISO; none given: unknown).
 */
function launch(stored: Record<string, NormalizedEvent[]> = {}, sentAt: Record<string, string> = {}) {
  const mcpProgress = new McpProgress(() => {})
  const adapter = new CodexAdapter({ injectSkills: noSkills, mcpProgress,
    binPath: FAKE,
    env: ENV,
    serverSteps: KEEP_SERVER,
    storedItemIds: (runId) => itemIds(stored[runId] ?? []),
    lastUserTurn: (runId) => ({ lastUserText: lastUser(stored[runId] ?? []), lastUserAt: sentAt[runId] ?? null }),
  })
  adapters.push(adapter)
  const events: { runId: string; e: NormalizedEvent }[] = []
  adapter.onEvent((runId, e) => {
    if (e.type !== 'heartbeat') events.push({ runId, e })
  })
  const of = (runId: string) => events.filter((x) => x.runId === runId && x.e.type !== 'request.connectorReset').map((x) => x.e)
  return { adapter, events, of, mcpProgress }
}

/** A turn.started as the adapter emits it, with the optional turnId the store keeps for the replay. */
const turnStarted = (turnId: string) => ({ type: 'turn.started', turnId }) as NormalizedEvent

/** Events as a reattach emits them: each marked replayed. */
const replayed = (events: NormalizedEvent[]): NormalizedEvent[] => events.map((e) => ({ ...e, replayed: true }))

const waitFor = (pred: () => boolean) => waitUntil(() => expect(pred()).toBe(true))

/** A Codex reasoning item with its summary sections. */
const reasoning = (id: string, summary: string[]) => ({ type: 'reasoning', id, summary, content: [] })

describe('CodexAdapter.reattach', () => {
  it.each(['', '\n\n'])('reattaches without duplicating a stored answer for a quoted capability notice (%j)', async separator => {
    const text = 'Inspect.' + separator + CAPABILITY_NOTICE
    const fake = await control()
    const id = separator ? 'quoted-separated' : 'quoted-adjacent'
    await fake('fake/thread', { thread: { id, status: idle, turns: [
      turn('finished', 'completed', [user('ask', protectQuotedNotice({ text }).text), said('answer', 'Finished', 'final_answer')]),
    ] } })
    const { adapter, of } = launch({ [id]: [
      { type: 'message', role: 'user', text, final: true },
      { type: 'message', role: 'assistant', text: 'Finished', final: true, itemId: 'answer' },
    ] })
    await expect(adapter.reattach(cfg(id, id))).resolves.toBe('replayed')
    expect(of(id).filter(e => e.type === 'message')).toEqual([])
    expect(of(id)).toContainEqual(expect.objectContaining({ type: 'turn.completed', turnId: 'finished' }))
  })

  it('a turn that finished while Orbit was closed lands with its final message, each item once, and the run ends idle', async () => {
    const fake = await control()
    await fake('fake/thread', {
      thread: {
        id: 't-done',
        status: idle,
        turns: [
          turn('turn-0', 'completed', [user('u-0'), said('msg-0', 'Earlier answer', 'final_answer')]),
          turn('turn-1', 'completed', [user('u-1'), cmd('exec-1'), said('msg-1', 'Running it', 'commentary'), said('msg-2', 'FINISHED', 'final_answer')]),
        ],
      },
    })
    // Orbit stored the first turn and saw the command start before it quit.
    const stored: NormalizedEvent[] = [
      { type: 'message', role: 'assistant', text: 'Earlier answer', final: true, itemId: 'msg-0' },
      { type: 'turn.completed' },
      { type: 'turn.started' },
      { type: 'tool.started', name: 'command', summary: 'sleep 25', itemId: 'exec-1' },
    ]
    const first = launch({ 'run-1': stored })
    await expect(first.adapter.reattach(cfg('run-1', 't-done'))).resolves.toBe('replayed')
    expect(first.of('run-1')).toEqual(replayed([
      { type: 'message', role: 'assistant', text: 'Running it', final: false, itemId: 'msg-1' },
      { type: 'message', role: 'assistant', text: 'FINISHED', final: true, itemId: 'msg-2' },
      { type: 'turn.completed', turnId: 'turn-1', completedAt: '1970-01-01T00:00:02.000Z' } as NormalizedEvent,
    ]))
    expect(first.adapter.activeThreads()).toEqual([])
    await first.adapter.dispose()

    // Once stored, a later reattach emits none of those items again.
    const second = launch({ 'run-1': [...stored, ...first.of('run-1')] })
    await second.adapter.reattach(cfg('run-1', 't-done'))
    expect(second.of('run-1').filter((e) => e.type === 'message')).toEqual([])
  })

  it('a turn that starts and ends while the history is read after the resume shows its start and end once', async () => {
    const fake = await control()
    const done = turn('turn-1', 'completed', [user('u-1'), said('msg-1', 'DONE', 'final_answer')])
    await fake('fake/thread', {
      thread: { id: 't-race', status: idle, turns: [turn('turn-0', 'completed', [user('u-0'), said('msg-0', 'Earlier', 'final_answer')]), done] },
      // Sent right behind the resume, so they arrive while the turns are read a page at a time, held until the replay.
      afterResume: [
        { method: 'turn/started', params: { threadId: 't-race', turn: { ...done, status: 'inProgress', items: [] } } },
        { method: 'turn/completed', params: { threadId: 't-race', turn: done } },
      ],
    })
    const stored: NormalizedEvent[] = [{ type: 'message', role: 'assistant', text: 'Earlier', final: true, itemId: 'msg-0' }, { type: 'turn.completed' }]
    const { adapter, of } = launch({ 'run-race': stored })
    await expect(adapter.reattach(cfg('run-race', 't-race'))).resolves.toBe('replayed')
    await new Promise((r) => setTimeout(r, 50))
    expect(of('run-race').map((e) => e.type)).toEqual(['turn.started', 'message', 'turn.completed'])
  })

  it('resumes progress for an already recorded MCP start without adding it again', async () => {
    const fake = await control()
    const threadId = 't-progress'
    const turnId = 'turn-live'
    const item = { type: 'mcpToolCall', server: 'demo', tool: 'scan', status: 'inProgress', id: 'scan-1' }
    await fake('fake/thread', {
      thread: { id: threadId, status: active(), turns: [turn(turnId, 'inProgress', [user('u'), item])] },
      afterResume: [{ method: 'item/mcpToolCall/progress', params: { threadId, turnId, itemId: item.id, message: 'Resumed scan' } }],
    })
    const { adapter, of, mcpProgress } = launch({
      live: [{ type: 'tool.started', name: 'demo.scan', summary: '', itemId: item.id }],
    })
    await expect(adapter.reattach(cfg('live', threadId))).resolves.toBe('attached')
    await waitFor(() => mcpProgress.current('live')?.summary === 'Resumed scan')
    expect(of('live')).toEqual([])
    await fake('fake/emit', { threadId, message: { method: 'turn/completed', params: { threadId, turn: turn(turnId, 'completed', []) } } })
    await waitFor(() => of('live').some(e => e.type === 'turn.completed'))
    expect(mcpProgress.current('live')).toBeNull()
  })

  it('a turn still running is taken back and keeps streaming, the items that follow the resume after the replayed ones', async () => {
    const fake = await control()
    const note = (method: string, item: unknown) => ({ method, params: { threadId: 't-run', turnId: 'turn-1', item } })
    await fake('fake/thread', {
      thread: { id: 't-run', status: active(), turns: [turn('turn-1', 'inProgress', [{ ...user('item-1'), clientId: 'prompt-1' }, cmd('exec-1', 'inProgress')])] },
      afterResume: [note('item/completed', cmd('exec-1')), note('item/started', cmd('exec-2', 'inProgress'))],
    })
    const { adapter, of } = launch()
    await expect(adapter.reattach(cfg('run-2', 't-run'))).resolves.toBe('attached')
    expect(adapter.activeThreads().map((t) => t.threadId)).toEqual(['t-run'])
    await waitFor(() => of('run-2').length === 2)
    expect(of('run-2').map((e) => (e as { itemId?: string }).itemId)).toEqual(['exec-1', 'exec-2'])

    await fake('fake/emit', { threadId: 't-run', message: note('item/completed', said('msg-9', 'FINISHED', 'final_answer')) })
    await fake('fake/emit', { threadId: 't-run', message: { method: 'turn/completed', params: { threadId: 't-run', turn: turn('turn-1', 'completed', []) } } })
    await waitFor(() => of('run-2').some((e) => e.type === 'turn.completed'))
    expect(of('run-2').slice(2)).toEqual([
      { type: 'message', role: 'assistant', text: 'FINISHED', final: true, itemId: 'msg-9' },
      { type: 'turn.completed', turnId: 'turn-1', requestId: 'prompt-1' },
    ])
    expect(adapter.activeThreads()).toEqual([])
  })

  it("a reattach shows the running turn's thought, never a finished turn's, and a thought it replayed is not emitted again", async () => {
    const fake = await control()
    const note = (method: string, item: unknown) => ({ method, params: { threadId: 't-think', turnId: 'turn-1', item } })
    await fake('fake/thread', {
      thread: {
        id: 't-think',
        status: active(),
        turns: [
          turn('turn-0', 'completed', [user('u-0'), reasoning('rs-0', ['**An old thought**']), said('msg-0', 'Earlier answer', 'final_answer')]),
          turn('turn-1', 'inProgress', [user('u-1'), reasoning('rs-1', ['**Reading the board code**'])]),
        ],
      },
      afterResume: [note('item/completed', reasoning('rs-1', ['**Reading the board code**']))],
    })
    // Orbit stored the first turn's prompt before it quit.
    const { adapter, of } = launch({ 'run-think': [{ type: 'message', role: 'user', text: 'go', final: true, itemId: 'u-0' }] })
    await expect(adapter.reattach(cfg('run-think', 't-think'))).resolves.toBe('attached')
    await fake('fake/emit', { threadId: 't-think', message: note('item/completed', reasoning('rs-2', ['**Running the tests**'])) })
    await waitFor(() => of('run-think').some((e) => e.type === 'thought' && e.itemId === 'rs-2'))
    expect(of('run-think').filter((e) => e.type === 'thought')).toEqual([
      { type: 'thought', text: 'Reading the board code', itemId: 'rs-1', replayed: true },
      { type: 'thought', text: 'Running the tests', itemId: 'rs-2' },
    ])
  })

  it("a reasoning item still running at a reattach says its newer summary when it completes", async () => {
    const fake = await control()
    const note = (method: string, item: unknown) => ({ method, params: { threadId: 't-newer', turnId: 'turn-1', item } })
    await fake('fake/thread', {
      thread: { id: 't-newer', status: active(), turns: [turn('turn-1', 'inProgress', [user('u-1'), reasoning('rs-1', ['**Reading the board code**'])])] },
      afterResume: [note('item/completed', reasoning('rs-1', ['**Reading the board code**', '**Planning the query**']))],
    })
    const { adapter, of } = launch({ 'run-newer': [] })
    await expect(adapter.reattach(cfg('run-newer', 't-newer'))).resolves.toBe('attached')
    await waitFor(() => of('run-newer').filter((e) => e.type === 'thought').length === 2)
    expect(of('run-newer').filter((e) => e.type === 'thought')).toEqual([
      { type: 'thought', text: 'Reading the board code', itemId: 'rs-1', replayed: true },
      { type: 'thought', text: 'Planning the query', itemId: 'rs-1' },
    ])
  })

  it('a reasoning item Orbit stored before a second reattach still says its newer summary when it completes', async () => {
    const fake = await control()
    const note = (item: unknown) => ({ method: 'item/completed', params: { threadId: 't-again', turnId: 'turn-1', item } })
    // The snapshot has moved on past what Orbit stored, and the completion says the same as the snapshot.
    const now = reasoning('rs-1', ['**Reading the board code**', '**Planning the query**'])
    await fake('fake/thread', {
      thread: { id: 't-again', status: active(), turns: [turn('turn-1', 'inProgress', [user('u-1'), now])] },
      afterResume: [note(reasoning('rs-1', ['**Reading the board code**', '**Planning the query**', '**Writing the index**']))],
    })
    // The first reattach stored the item's older thought.
    const { adapter, of } = launch({ 'run-again': [{ type: 'thought', text: 'Reading the board code', itemId: 'rs-1' }] })
    await expect(adapter.reattach(cfg('run-again', 't-again'))).resolves.toBe('attached')
    await waitFor(() => of('run-again').some((e) => e.type === 'thought'))
    expect(of('run-again').some((e) => e.type === 'thought' && e.replayed)).toBe(false)
    // Not replayed (Orbit stored it, and what came after it), so its completion is what says the newer summary.
    expect(of('run-again').filter((e) => e.type === 'thought')).toEqual([{ type: 'thought', text: 'Writing the index', itemId: 'rs-1' }])
  })

  it('a stored reasoning item with stored text after it is not replayed, so its thought never lands after that text', async () => {
    const fake = await control()
    await fake('fake/thread', {
      thread: {
        id: 't-stale',
        status: active(),
        turns: [turn('turn-1', 'inProgress', [user('u-1'), reasoning('rs-1', ['**Reading the code**']), said('msg-1', 'Reading it now.', 'commentary'), said('msg-2', 'Found it.', 'commentary')])],
      },
    })
    const { adapter, of } = launch({
      'run-stale': [
        { type: 'message', role: 'user', text: 'go', final: true, itemId: 'u-1' },
        { type: 'thought', text: 'Reading the code', itemId: 'rs-1' },
        { type: 'message', role: 'assistant', text: 'Reading it now.', final: false, itemId: 'msg-1' },
      ],
    })
    await expect(adapter.reattach(cfg('run-stale', 't-stale'))).resolves.toBe('attached')
    await fake('fake/emit', { threadId: 't-stale', message: { method: 'item/completed', params: { threadId: 't-stale', turnId: 'turn-1', item: said('msg-2', 'Found it.', 'commentary') } } })
    await waitFor(() => of('run-stale').some((e) => e.type === 'message' && e.text === 'Found it.'))
    expect(of('run-stale').filter((e) => e.type === 'thought')).toEqual([])
  })

  it("a running turn's last answer is emitted once: from the stream when it completes there, else from the snapshot at the turn's end", async () => {
    const fake = await control()
    const end = (threadId: string) => ({ method: 'turn/completed', params: { threadId, turn: turn('turn-1', 'completed', []) } })
    for (const id of ['t-streamed', 't-done-before']) {
      await fake('fake/thread', {
        thread: { id, status: active(), turns: [turn('turn-1', 'inProgress', [user('u'), said('msg-3', 'DON', 'final_answer')])] },
      })
    }
    const { adapter, of } = launch()
    await adapter.reattach(cfg('run-s', 't-streamed'))
    await adapter.reattach(cfg('run-d', 't-done-before'))
    expect(of('run-s')).toEqual([])

    const done = { method: 'item/completed', params: { threadId: 't-streamed', turnId: 'turn-1', item: said('msg-3', 'DONE', 'final_answer') } }
    await fake('fake/emit', { threadId: 't-streamed', message: done })
    await fake('fake/emit', { threadId: 't-streamed', message: end('t-streamed') })
    await fake('fake/emit', { threadId: 't-done-before', message: end('t-done-before') })
    await waitFor(() => of('run-s').length === 2 && of('run-d').length === 2)
    expect(of('run-s')).toEqual([{ type: 'message', role: 'assistant', text: 'DONE', final: true, itemId: 'msg-3' }, { type: 'turn.completed', turnId: 'turn-1' }])
    expect(of('run-d')).toEqual([{ type: 'message', role: 'assistant', text: 'DON', final: true, itemId: 'msg-3' }, { type: 'turn.completed', turnId: 'turn-1' }])
  })

  it('a replayed approval leaves one open card, across resends and launches, and the answer goes to the current request id', async () => {
    const fake = await control()
    const params = { threadId: 't-ask', turnId: 'turn-1', itemId: 'exec-2', command: `/bin/zsh -lc 'touch approved.txt'`, startedAtMs: 1 }
    const { ids } = (await fake('fake/thread', {
      thread: { id: 't-ask', status: active(['waitingOnApproval']), turns: [turn('turn-1', 'inProgress', [user('u')])] },
      pending: [{ method: 'item/commandExecution/requestApproval', params }],
    })) as { ids: number[] }
    const opened = (of: (r: string) => NormalizedEvent[]) =>
      of('run-3').filter((e): e is Extract<NormalizedEvent, { type: 'request.opened' }> => e.type === 'request.opened')

    const first = launch()
    await expect(first.adapter.reattach(cfg('run-3', 't-ask'))).resolves.toBe('attached')
    await waitFor(() => opened(first.of).length === 1)
    const calls = (await fake('fake/log', {})) as { method: string; params: Json }[]
    expect(calls).toContainEqual(expect.objectContaining({
      method: 'thread/resume', params: expect.objectContaining({
        threadId: 't-ask', approvalsReviewer: 'auto_review', approvalPolicy: 'on-request', sandbox: 'workspace-write',
      }),
    }))
    expect(calls).toContainEqual(expect.objectContaining({
      method: 'turn/settings/update', params: { threadId: 't-ask', turnId: 'turn-1', approvalsReviewer: 'auto_review' },
    }))
    // The server sends it again on the same connection (a second resume does): still one card.
    await fake('fake/redeliver', { threadId: 't-ask' })
    await first.adapter.call('fake/echo', {})
    expect(opened(first.of)).toHaveLength(1)
    const key = opened(first.of)[0]!.providerRequestId
    expect(key).toBe('t-ask:exec-2')
    await first.adapter.dispose()

    // The next launch takes it back under the same id, so the stored request keeps its one row.
    const second = launch()
    await second.adapter.reattach(cfg('run-3', 't-ask'))
    await waitFor(() => opened(second.of).length === 1)
    expect(opened(second.of)[0]!.providerRequestId).toBe(key)

    // Delivered again under a new JSON-RPC id: the answer goes to that one.
    await fake('fake/redeliver', { threadId: 't-ask', newIds: true })
    await second.adapter.call('fake/echo', {})
    expect(opened(second.of)).toHaveLength(1)
    await second.adapter.answer('run-3', key, { kind: 'approval', decision: 'accept' })
    await waitFor(() => second.of('run-3').some((e) => e.type === 'request.closed'))
    expect(second.of('run-3').find((e) => e.type === 'request.closed')).toEqual({ type: 'request.closed', providerRequestId: key })
    const responses = (await fake('fake/responses', {})) as { id: number; result: unknown }[]
    expect(responses).toEqual([{ jsonrpc: '2.0', id: ids[0]! + 1, result: { decision: 'accept' } }])
  })

  it('reattaches two identical connector requests with new IDs and leaves the old cards unable to answer', async () => {
    const fake = await control()
    const threadId = 't-connectors'
    const runId = 'run-connectors'
    const turnId = 'turn-connectors'
    const method = 'mcpServer/elicitation/request'
    const params = {
      threadId, turnId, serverName: 'demo_tickets', mode: 'form', message: 'Update sample?',
      requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call' },
    }
    const { ids } = (await fake('fake/thread', {
      thread: { id: threadId, status: active(['waitingOnApproval']), turns: [turn(turnId, 'inProgress', [user('u')])] },
      pending: [{ method, params }, { method, params }],
    })) as { ids: number[] }
    const opened = (app: ReturnType<typeof launch>) =>
      app.of(runId).flatMap((e) => e.type === 'request.opened' ? [e.providerRequestId] : [])
    const first = launch()
    await first.adapter.reattach(cfg(runId, threadId))
    await waitFor(() => opened(first).length === 2)
    const stale = opened(first)
    await first.adapter.dispose()
    await fake('fake/redeliver', { threadId, newIds: true })
    const second = launch()
    await second.adapter.reattach(cfg(runId, threadId))
    await waitFor(() => opened(second).length === 2)
    expect(second.events.filter(({ e }) => e.type.startsWith('request.')).map(({ e }) => e.type)).toEqual([
      'request.connectorReset', 'request.opened', 'request.opened',
    ])
    const fresh = opened(second)
    expect(new Set([...stale, ...fresh]).size).toBe(4)
    const before = await fake('fake/responses', {})
    for (const key of stale) await expect(second.adapter.answer(runId, key, { kind: 'approval', decision: 'accept' })).rejects.toThrow('No open Codex request')
    expect(await fake('fake/responses', {})).toEqual(before)
    await second.adapter.answer(runId, fresh[0]!, { kind: 'approval', decision: 'accept' })
    await second.adapter.answer(runId, fresh[1]!, { kind: 'approval', decision: 'decline' })
    await waitFor(() => second.of(runId).filter((e) => e.type === 'request.closed').length === 2)
    const responses = (await fake('fake/responses', {})) as { id: number; result: { action: string } }[]
    expect(responses.slice(-2).map(({ id, result }) => [id, result.action])).toEqual([
      [ids[1]! + 1, 'accept'], [ids[1]! + 2, 'decline'],
    ])
  })

  it('nothing to take back: an unknown thread, or a turn the server lost (it reads interrupted) is left to reconcile', async () => {
    const fake = await control()
    await fake('fake/thread', {
      thread: { id: 't-lost', status: idle, turns: [turn('turn-1', 'interrupted', [user('u'), said('msg-1', 'half', 'commentary')])] },
    })
    const { adapter, of } = launch()
    await expect(adapter.reattach(cfg('run-4', 't-lost'))).resolves.toBe('none')
    expect(of('run-4')).toEqual([])
    await expect(adapter.reattach(cfg('run-5', 't-empty'))).resolves.toBe('none')
  })

  it('needs the stored item ids to know what Orbit has: without a reader it refuses rather than replay blind', async () => {
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: FAKE, env: ENV, serverSteps: KEEP_SERVER })
    adapters.push(adapter)
    await expect(adapter.reattach(cfg('run-6', 't-any'))).rejects.toThrow(/stored item ids/)
    expect(readCodexServerRecord()).not.toBeNull()
  })

  it('a send Orbit stored but never delivered (it quit before the resume) is not answered by the turn before it: none, so reconcile decides', async () => {
    const fake = await control()
    await fake('fake/thread', {
      thread: { id: 't-undelivered', status: idle, turns: [turn('turn-0', 'completed', [user('u-0', 'first question'), said('msg-0', 'First answer', 'final_answer')])] },
    })
    const stored: NormalizedEvent[] = [
      { type: 'message', role: 'user', text: 'first question', final: true },
      { type: 'message', role: 'assistant', text: 'First answer', final: true, itemId: 'msg-0' },
      { type: 'turn.completed' },
      { type: 'message', role: 'user', text: 'second question', final: true },
    ]
    const { adapter, of } = launch({ 'run-u': stored })
    await expect(adapter.reattach(cfg('run-u', 't-undelivered'))).resolves.toBe('none')
    expect(of('run-u')).toEqual([])
    await expect(adapter.send('run-u', { text: 'hi', images: [] })).rejects.toThrow(/No live Codex session/)

    // Delivered (whitespace aside), the turn that answered it is replayed as usual.
    await fake('fake/thread', {
      thread: {
        id: 't-delivered',
        status: idle,
        turns: [
          turn('turn-0', 'completed', [user('u-0', 'first question'), said('msg-0', 'First answer', 'final_answer')]),
          turn('turn-1', 'completed', [user('u-1', 'second\n  question '), said('msg-1', 'Second answer', 'final_answer')]),
        ],
      },
    })
    const next = launch({ 'run-d': stored })
    await expect(next.adapter.reattach(cfg('run-d', 't-delivered'))).resolves.toBe('replayed')
    expect(next.of('run-d')).toEqual(replayed([
      { ...turnStarted('turn-1'), startedAt: '1970-01-01T00:00:01.000Z' } as NormalizedEvent,
      { type: 'message', role: 'assistant', text: 'Second answer', final: true, itemId: 'msg-1' },
      { type: 'turn.completed', turnId: 'turn-1', completedAt: '1970-01-01T00:00:02.000Z' } as NormalizedEvent,
    ]))
  })

  it('the same text sent twice: a turn that ended before the second send is not its answer, one that ended after it is', async () => {
    const fake = await control()
    const second = Date.now()
    const sentAt = new Date(second).toISOString()
    const before = Math.floor(second / 1000) - 60
    const firstTurn = { ...turn('turn-0', 'completed', [user('u-0', 'run the tests'), said('msg-0', 'All green', 'final_answer')]), startedAt: before - 5, completedAt: before }
    await fake('fake/thread', { thread: { id: 't-twice', status: idle, turns: [firstTurn] } })
    // Orbit stored the first turn whole, then the same text again, and quit before it reached the thread.
    const stored: NormalizedEvent[] = [
      { type: 'message', role: 'user', text: 'run the tests', final: true },
      turnStarted('turn-0'),
      { type: 'message', role: 'assistant', text: 'All green', final: true, itemId: 'msg-0' },
      { type: 'turn.completed' },
      { type: 'message', role: 'user', text: 'run the tests', final: true },
    ]
    const { adapter, of } = launch({ 'run-t': stored }, { 'run-t': sentAt })
    await expect(adapter.reattach(cfg('run-t', 't-twice'))).resolves.toBe('none')
    expect(of('run-t')).toEqual([])

    // Delivered: the turn that answered it ended in the second it was sent, or later.
    const secondTurn = {
      ...turn('turn-1', 'completed', [user('u-1', 'run the tests'), said('msg-1', 'Still green', 'final_answer')]),
      startedAt: Math.floor(second / 1000),
      completedAt: Math.floor(second / 1000),
    }
    await fake('fake/thread', { thread: { id: 't-twice-sent', status: idle, turns: [firstTurn, secondTurn] } })
    const next = launch({ 'run-s': stored }, { 'run-s': sentAt })
    await expect(next.adapter.reattach(cfg('run-s', 't-twice-sent'))).resolves.toBe('replayed')
    expect(next.of('run-s')).toEqual(replayed([
      { ...turnStarted('turn-1'), startedAt: new Date(Math.floor(second / 1000) * 1000).toISOString() } as NormalizedEvent,
      { type: 'message', role: 'assistant', text: 'Still green', final: true, itemId: 'msg-1' },
      { type: 'turn.completed', turnId: 'turn-1', completedAt: new Date(Math.floor(second / 1000) * 1000).toISOString() } as NormalizedEvent,
    ]))
  })

  it("a replayed turn end carries the provider's completion time, so the turn does not count the time Orbit was closed", async () => {
    const fake = await control()
    const done = { ...turn('turn-1', 'completed', [user('u-1'), said('msg-1', 'FINISHED', 'final_answer')]), startedAt: 1795716093, completedAt: 1795716097 }
    const failed = { ...turn('turn-2', 'failed', [user('u-2')]), startedAt: 1795716100, completedAt: 1795716105, error: { message: 'boom' } }
    await fake('fake/thread', { thread: { id: 't-closed', status: idle, turns: [done, failed] } })
    const stored: NormalizedEvent[] = [{ type: 'message', role: 'user', text: 'go', final: true }, turnStarted('turn-1')]
    const { adapter, of } = launch({ 'run-c': stored })

    await expect(adapter.reattach(cfg('run-c', 't-closed'))).resolves.toBe('replayed')

    expect(of('run-c').filter((e) => e.type === 'turn.completed' || e.type === 'run.failed')).toEqual(replayed([
      { type: 'turn.completed', turnId: 'turn-1', completedAt: '2026-11-26T18:01:37.000Z' },
      { type: 'run.failed', turnId: 'turn-2', message: 'boom', completedAt: '2026-11-26T18:01:45.000Z' },
    ]))
  })

  it("a replayed turn start carries the provider's start time, so the turn does not start at the launch", async () => {
    const fake = await control()
    const first = { ...turn('turn-1', 'completed', [user('u-1'), said('msg-1', 'Earlier', 'final_answer')]), startedAt: 1795716000, completedAt: 1795716010 }
    const later = { ...turn('turn-2', 'completed', [user('u-2'), said('msg-2', 'FINISHED', 'final_answer')]), startedAt: 1795716093, completedAt: 1795716097 }
    await fake('fake/thread', { thread: { id: 't-later', status: idle, turns: [first, later] } })
    // Orbit stored the first turn; the second ran while it was closed.
    const stored: NormalizedEvent[] = [{ type: 'message', role: 'user', text: 'go', final: true }, turnStarted('turn-1'), { type: 'message', role: 'assistant', text: 'Earlier', final: true, itemId: 'msg-1' }]
    const { adapter, of } = launch({ 'run-s': stored })

    await expect(adapter.reattach(cfg('run-s', 't-later'))).resolves.toBe('replayed')

    expect(of('run-s').find((e) => e.type === 'turn.started')).toEqual({ type: 'turn.started', turnId: 'turn-2', startedAt: '2026-11-26T18:01:33.000Z', replayed: true })
  })

  it('marks everything a reattach replays, an end with no completion time too, so the hours never end the turn at the launch', async () => {
    const fake = await control()
    const done = { ...turn('turn-1', 'completed', [user('u-1'), cmd('exec-1'), said('msg-1', 'FINISHED', 'final_answer')]), startedAt: 1795716093, completedAt: null }
    await fake('fake/thread', { thread: { id: 't-untimed', status: idle, turns: [done] } })
    const stored: NormalizedEvent[] = [{ type: 'message', role: 'user', text: 'go', final: true }, turnStarted('turn-1')]
    const { adapter, of } = launch({ 'run-u': stored })

    await expect(adapter.reattach(cfg('run-u', 't-untimed'))).resolves.toBe('replayed')

    expect(of('run-u').map((e) => [e.type, e.replayed])).toEqual([
      ['tool.started', true],
      ['message', true],
      ['turn.completed', true],
    ])
    expect(of('run-u').at(-1)).toEqual({ type: 'turn.completed', turnId: 'turn-1', replayed: true })
  })

  it("a turn whose final answer Orbit stored but whose end it did not ends flagged as having had one, so the run keeps its output", async () => {
    const fake = await control()
    await fake('fake/thread', {
      thread: { id: 't-final', status: idle, turns: [turn('turn-1', 'completed', [user('u-1'), cmd('exec-1'), said('msg-2', 'FINISHED', 'final_answer')])] },
    })
    const stored: NormalizedEvent[] = [
      { type: 'message', role: 'user', text: 'go', final: true },
      turnStarted('turn-1'),
      { type: 'tool.started', name: 'command', summary: 'sleep 25', itemId: 'exec-1' },
      { type: 'message', role: 'assistant', text: 'FINISHED', final: true, itemId: 'msg-2' },
    ]
    const { adapter, of } = launch({ 'run-f': stored })
    await expect(adapter.reattach(cfg('run-f', 't-final'))).resolves.toBe('replayed')
    expect(of('run-f')).toEqual(replayed([{ type: 'turn.completed', turnId: 'turn-1', hadFinal: true, completedAt: '1970-01-01T00:00:02.000Z' }]))
  })

  it.each(['completed', 'inProgress'])('skips a footer-only final when reattaching a %s turn', async (status) => {
    const fake = await control()
    const id = `t-footer-${status}`
    const footer = '<oai-mem-citation><citation_entries></citation_entries><rollout_ids></rollout_ids></oai-mem-citation>'
    const items = [user('user'), said('answer', 'Done.', 'final_answer'), said('footer', footer, 'final_answer')]
    const running = status === 'inProgress'
    await fake('fake/thread', { thread: { id, status: running ? active() : idle, turns: [turn('turn-footer', status, items)] } })
    const stored: NormalizedEvent[] = [turnStarted('turn-footer'), { type: 'message', role: 'assistant', text: 'Done.', final: true, itemId: 'answer' }]
    const { adapter, of } = launch({ 'run-footer': stored })
    await expect(adapter.reattach(cfg('run-footer', id))).resolves.toBe(running ? 'attached' : 'replayed')
    if (running) {
      await fake('fake/emit', { threadId: id, message: { method: 'turn/completed', params: { threadId: id, turn: turn('turn-footer', 'completed', []) } } })
      await waitFor(() => of('run-footer').some((e) => e.type === 'turn.completed'))
    }
    expect(of('run-footer')).toEqual(running
      ? [{ type: 'turn.completed', turnId: 'turn-footer', hadFinal: true }]
      : replayed([{ type: 'turn.completed', turnId: 'turn-footer', hadFinal: true, completedAt: '1970-01-01T00:00:02.000Z' }]))
  })

  it('a reattach that finds nothing to take back lets the thread go: no later message reaches the run, and the thread is unsubscribed', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: { id: 't-gone', status: idle, turns: [turn('turn-1', 'interrupted', [user('u')])] } })
    const { adapter, of } = launch()
    await expect(adapter.reattach(cfg('run-g', 't-gone'))).resolves.toBe('none')
    await waitUntil(async () => expect(await fake('fake/clients', { threadId: 't-gone' })).toEqual({ clients: 0 }))
    await fake('fake/emit', { threadId: 't-gone', message: { method: 'item/started', params: { threadId: 't-gone', turnId: 'turn-2', item: cmd('exec-9', 'inProgress') } } })
    await adapter.call('fake/echo', {})
    expect(of('run-g')).toEqual([])
    await expect(adapter.send('run-g', { text: 'hi', images: [] })).rejects.toThrow(/No live Codex session/)
  })

  it('a turn whose start Orbit stored before it had items is not started twice by the replay', async () => {
    const fake = await control()
    await fake('fake/thread', {
      thread: {
        id: 't-started',
        status: active(),
        turns: [turn('turn-0', 'completed', [user('u-0'), said('msg-0', 'Earlier answer', 'final_answer')]), turn('turn-1', 'inProgress', [user('u-1'), cmd('exec-1', 'inProgress')])],
      },
    })
    const stored: NormalizedEvent[] = [
      { type: 'message', role: 'assistant', text: 'Earlier answer', final: true, itemId: 'msg-0' },
      { type: 'turn.completed' },
      { type: 'message', role: 'user', text: 'go', final: true },
      turnStarted('turn-1'),
    ]
    const { adapter, of } = launch({ 'run-h': stored })
    await expect(adapter.reattach(cfg('run-h', 't-started'))).resolves.toBe('attached')
    expect(of('run-h')).toEqual(replayed([{ type: 'tool.started', name: 'command', summary: 'sleep 25', itemId: 'exec-1' }]))
  })

  it('a request on a thread no run here holds is left unanswered, for the next client that resumes it', async () => {
    const fake = await control()
    const params = { threadId: 't-nobody', turnId: 'turn-1', itemId: 'exec-n', command: 'touch n', startedAtMs: 1 }
    const { ids } = (await fake('fake/thread', {
      thread: { id: 't-nobody', status: active(['waitingOnApproval']), turns: [] },
      pending: [{ method: 'item/commandExecution/requestApproval', params }],
    })) as { ids: number[] }
    const { adapter, of } = launch()
    await adapter.call('thread/resume', { threadId: 't-nobody', excludeTurns: true })
    await adapter.call('fake/echo', {})
    await new Promise((r) => setTimeout(r, 100))
    const responses = (await fake('fake/responses', {})) as { id: number }[]
    expect(responses.filter((r) => r.id === ids[0])).toEqual([])
    expect(of('run-nobody')).toEqual([])
  })
})

it('carries a Codex interruption and its prompt identity without requiring a local Stop', async () => {
  const fake = await control()
  const initial = turn('turn-interruption', 'inProgress', [{ ...user('user-interruption'), clientId: 'client-interruption' }])
  await fake('fake/thread', { thread: { id: 't-interruption', status: active(), turns: [initial] } })
  const { adapter, of } = launch()
  await expect(adapter.reattach(cfg('run-interruption', 't-interruption'))).resolves.toBe('attached')
  await fake('fake/emit', {
    threadId: 't-interruption',
    message: { method: 'turn/completed', params: { threadId: 't-interruption', turn: { ...initial, status: 'interrupted' } } },
  })
  await waitUntil(() => expect(of('run-interruption').at(-1)).toEqual({
    type: 'turn.completed', turnId: 'turn-interruption', requestId: 'client-interruption', interrupted: true,
  }))
})
