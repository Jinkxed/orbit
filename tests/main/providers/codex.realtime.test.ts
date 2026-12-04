import { describe, expect, it, vi } from 'vitest'
import { CodexAdapter, timeoutMessage, type RealtimeEvent } from '../../../src/main/providers/codex/adapter'
import type { NormalizedEvent, RunConfig } from '../../../src/main/providers/types'
import { FakeAppServer, HOLD, loadFixture, noSkills, Reject, serveThreadHistory } from './fakeAppServer'

type Json = Record<string, unknown>

const THREAD = 'thread-voice-1'
const WRAPPED =
  '<realtime_delegation>\n  <input>  List the files in this folder and count the text files </input>\n  <transcript_delta>user: List the files in this folder and count the text files</transcript_delta>\n</realtime_delegation>'

const cfg = (over: Partial<RunConfig> = {}): RunConfig & { nativeRef: string } => ({
  runId: 'run-v',
  folder: '/tmp/orbit-test-folder',
  model: 'gpt-6.1-terra',
  permissionProfile: 'auto',
  nativeRef: THREAD,
  ...over,
})

function setup(configure?: (s: FakeAppServer) => void, opts: { callTimeoutMs?: number } = {}) {
  const servers: FakeAppServer[] = []
  const adapter = new CodexAdapter({ injectSkills: noSkills,
    binPath: '/fake/codex',
    env: {},
    ...opts,
    spawn: () => {
      const s = new FakeAppServer(loadFixture('simple'))
      s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'] } }))
      s.handlers.set('thread/realtime/start', () => ({}))
      s.handlers.set('thread/realtime/stop', () => ({}))
      configure?.(s)
      servers.push(s)
      return s
    },
  })
  const events: { runId: string; e: NormalizedEvent }[] = []
  const realtime: { runId: string; e: RealtimeEvent }[] = []
  adapter.onEvent((runId, e) => events.push({ runId, e }))
  adapter.onRealtime((runId, e) => realtime.push({ runId, e }))
  const waitFor = (pred: () => boolean) => vi.waitFor(() => expect(pred()).toBe(true), { timeout: 3000 })
  return { adapter, server: () => servers[0]!, servers, events, realtime, waitFor }
}

const notify = (s: FakeAppServer, method: string, params: Json) => s.emitLine({ method, params })

describe('CodexAdapter live voice', () => {
  it('starts and stops realtime on the run thread, with the caller params and the thread id added', async () => {
    const { adapter, server } = setup()
    await adapter.resume(cfg())
    await adapter.startRealtime('run-v', { outputModality: 'audio', version: 'v3', voice: 'maple', transport: { type: 'webrtc', sdp: 'v=0 offer' } })
    expect(server().sent('thread/realtime/start')[0]!['params']).toEqual({
      threadId: THREAD,
      outputModality: 'audio',
      version: 'v3',
      voice: 'maple',
      transport: { type: 'webrtc', sdp: 'v=0 offer' },
    })
    await adapter.stopRealtime('run-v')
    expect(server().sent('thread/realtime/stop')[0]!['params']).toEqual({ threadId: THREAD })
  })

  it('refuses to start realtime on a run with no live thread here', async () => {
    const { adapter } = setup()
    await expect(adapter.startRealtime('run-unknown', { outputModality: 'audio' })).rejects.toThrow('No live Codex session for run run-unknown')
  })

  it('routes realtime notifications to the run by thread, and never as run events; started is not one Orbit uses', async () => {
    const { adapter, server, events, realtime, waitFor } = setup()
    await adapter.resume(cfg())
    notify(server(), 'thread/realtime/started', { threadId: THREAD, realtimeSessionId: 'rs-1', version: 'v3' })
    notify(server(), 'thread/realtime/sdp', { threadId: THREAD, sdp: 'v=0 answer' })
    notify(server(), 'thread/realtime/transcript/delta', { threadId: THREAD, role: 'user', delta: 'hello' })
    notify(server(), 'thread/realtime/transcript/done', { threadId: THREAD, role: 'assistant', text: 'Hi there' })
    notify(server(), 'thread/realtime/transcript/delta', { threadId: 'another-thread', role: 'user', delta: 'not ours' })
    notify(server(), 'thread/realtime/error', { threadId: THREAD, message: 'Offer did not have an audio media section' })
    notify(server(), 'thread/realtime/closed', { threadId: THREAD, reason: 'transport closed' })
    await waitFor(() => realtime.length === 5)
    expect(realtime).toEqual([
      { runId: 'run-v', e: { type: 'sdp', sdp: 'v=0 answer' } },
      { runId: 'run-v', e: { type: 'transcript.delta', role: 'user', delta: 'hello' } },
      { runId: 'run-v', e: { type: 'transcript.done', role: 'assistant', text: 'Hi there' } },
      { runId: 'run-v', e: { type: 'error', message: 'Offer did not have an audio media section' } },
      { runId: 'run-v', e: { type: 'closed', reason: 'transport closed' } },
    ])
    // Not even a heartbeat: voice notifications, started among them, are not the run working.
    expect(events).toEqual([])
  })

  it('a delegated turn emits only the request inside the delegation as the run user message', async () => {
    const { adapter, server, events, waitFor } = setup()
    await adapter.resume(cfg())
    const userItem = (id: string, text: string) => ({ type: 'userMessage', id, clientId: null, content: [{ type: 'text', text, text_elements: [] }] })
    notify(server(), 'turn/started', { threadId: THREAD, turn: { id: 'turn-d', items: [], status: 'inProgress', error: null } })
    notify(server(), 'item/started', { threadId: THREAD, turnId: 'turn-d', item: userItem('u1', WRAPPED) })
    // A user message Orbit sent itself is already stored by the supervisor, so it is not emitted again.
    notify(server(), 'item/started', { threadId: THREAD, turnId: 'turn-d', item: userItem('u2', 'typed by Chad') })
    notify(server(), 'item/completed', { threadId: THREAD, turnId: 'turn-d', item: { type: 'agentMessage', id: 'a1', text: 'There is one text file.', phase: null } })
    notify(server(), 'turn/completed', { threadId: THREAD, turn: { id: 'turn-d', status: 'completed', error: null } })
    await waitFor(() => events.some((x) => x.e.type === 'turn.completed'))
    expect(events.filter((x) => x.e.type !== 'heartbeat').map((x) => x.e)).toEqual([
      { type: 'turn.started', turnId: 'turn-d' },
      { type: 'message', role: 'user', text: 'List the files in this folder and count the text files', final: true, itemId: 'u1' },
      { type: 'message', role: 'assistant', text: 'There is one text file.', final: true, itemId: 'a1' },
      { type: 'turn.completed' },
    ])
  })

  it('reads a delegated turn from the record as the request Chad made', async () => {
    const { adapter } = setup((s) =>
      serveThreadHistory(s, () => ({
        thread: {
          id: THREAD, createdAt: 1_796_000_000, updatedAt: 1_796_000_100, status: { type: 'idle' }, path: null, model: 'gpt-6.1-terra',
          turns: [{
            id: 'turn-d', status: 'completed', startedAt: 1_796_000_010, completedAt: 1_796_000_090, error: null,
            items: [
              { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: WRAPPED, text_elements: [] }] },
              { type: 'agentMessage', id: 'a1', text: 'There is one text file.', phase: null },
            ],
          }],
        },
      })),
    )
    const history = await adapter.readHistory(THREAD)
    expect(history!.turns).toEqual([
      {
        turnId: 'turn-d',
        userText: 'List the files in this folder and count the text files',
        status: 'completed',
        assistantFinal: 'There is one text file.',
        startedAt: new Date(1_796_000_010_000).toISOString(),
        endedAt: new Date(1_796_000_090_000).toISOString(),
        // Its items carry no times.
        lastAt: null,
      },
    ])
  })

  it('a dying app-server ends live voice on its runs with the crash as an error', async () => {
    const { adapter, server, realtime, waitFor } = setup()
    await adapter.resume(cfg())
    await adapter.resume(cfg({ runId: 'run-quiet', nativeRef: 'thread-quiet' }))
    await adapter.startRealtime('run-v', { outputModality: 'audio', version: 'v3' })
    server().die(1, ['realtime crashed'])
    await waitFor(() => realtime.length === 1)
    expect(realtime[0]!.runId).toBe('run-v')
    expect(realtime[0]!.e).toMatchObject({ type: 'error' })
    expect((realtime[0]!.e as { message: string }).message).toContain('codex app-server exited (code 1)')
    expect((realtime[0]!.e as { message: string }).message).toContain('realtime crashed')
  })

  it('a stopped or closed realtime session is not reported again when the app-server dies', async () => {
    const { adapter, server, realtime, waitFor } = setup()
    await adapter.resume(cfg())
    await adapter.startRealtime('run-v', { outputModality: 'audio', version: 'v3' })
    notify(server(), 'thread/realtime/closed', { threadId: THREAD, reason: null })
    await waitFor(() => realtime.length === 1)
    server().die(1)
    await new Promise((r) => setTimeout(r, 50))
    expect(realtime.map((x) => x.e.type)).toEqual(['closed'])
  })

  it('a resume while another for the same run is in flight waits on it: one thread/resume, and the live session stands', async () => {
    let held: unknown
    const { adapter, server, events, waitFor } = setup((s) =>
      s.handlers.set('thread/resume', (p, id) => {
        if (s.sent('thread/resume').length === 1) return { thread: { id: p['threadId'] } }
        held = id
        return HOLD
      }),
    )
    const first = adapter.resume(cfg())
    const second = adapter.resume(cfg())
    await first
    // A turn starts on the resumed session while the second resume is still out.
    notify(server(), 'turn/started', { threadId: THREAD, turn: { id: 'turn-1', items: [], status: 'inProgress', error: null } })
    await waitFor(() => events.some((x) => x.e.type === 'turn.started'))
    if (held !== undefined) server().emitLine({ id: held, result: { thread: { id: THREAD } } })
    await second
    expect(server().sent('thread/resume')).toHaveLength(1)
    // The session that saw the turn start is still the run's: interrupting it names that turn.
    await adapter.interrupt('run-v')
    expect(server().sent('turn/interrupt').map((m) => m['params'])).toEqual([{ threadId: THREAD, turnId: 'turn-1' }])
  })

  it('a start on the run while its thread/resume is out keeps the started session: its turn is the one interrupted', async () => {
    let held: unknown
    const { adapter, server, waitFor } = setup((s) => {
      s.handlers.set('thread/resume', (_p, id) => {
        held = id
        return HOLD
      })
      s.handlers.set('thread/start', () => ({ thread: { id: 'thread-started' } }))
      s.handlers.set('turn/start', () => ({ turn: { id: 'turn-live', items: [], status: 'inProgress', error: null } }))
    })
    const resumed = adapter.resume(cfg())
    await waitFor(() => held !== undefined)
    // The run starts (and its first turn goes out) before the resume answers.
    await adapter.start(cfg(), { text: 'go', images: [] })
    server().emitLine({ id: held, result: { thread: { id: THREAD } } })
    await resumed
    // The started session still holds the run: interrupting names its thread and its turn, not an empty resumed one.
    await adapter.interrupt('run-v')
    expect(server().sent('turn/interrupt').map((m) => m['params'])).toEqual([{ threadId: 'thread-started', turnId: 'turn-live' }])
  })

  it('a failed resume lets the next one try again', async () => {
    let fail = true
    const { adapter, server } = setup((s) =>
      s.handlers.set('thread/resume', (p) => (fail ? new Reject('thread is busy') : { thread: { id: p['threadId'] } })),
    )
    await expect(adapter.resume(cfg())).rejects.toThrow('thread is busy')
    fail = false
    await adapter.resume(cfg())
    expect(server().sent('thread/resume')).toHaveLength(2)
  })

  it('names the app-server child that is up: null before one and after it died, a new number for the next', async () => {
    const { adapter, server, waitFor } = setup()
    expect(adapter.connectionGen).toBeNull()
    await adapter.resume(cfg())
    const first = adapter.connectionGen
    expect(first).not.toBeNull()
    server().die(1)
    await waitFor(() => adapter.connectionGen === null)
    await adapter.resume(cfg())
    expect(adapter.connectionGen).not.toBeNull()
    expect(adapter.connectionGen).not.toBe(first)
    adapter.dispose()
    expect(adapter.connectionGen).toBeNull()
  })
})

describe('CodexAdapter requested closes', () => {
  const START = { outputModality: 'audio', version: 'v3' } as const
  const requestedClose = (s: FakeAppServer, threadId = THREAD) => notify(s, 'thread/realtime/closed', { threadId, reason: 'requested' })
  const said = (s: FakeAppServer, text: string) => notify(s, 'thread/realtime/transcript/done', { threadId: THREAD, role: 'user', text })
  /** Waits until the caption `text` arrived; realtime events arrive in order, so whatever came before it arrived too. */
  const heard = (realtime: { e: RealtimeEvent }[], text: string) => () =>
    realtime.some((x) => x.e.type === 'transcript.done' && x.e.text === text)

  it("drops the requested close answering Orbit's stop, even after the next session went live, which stays live", async () => {
    const { adapter, server, realtime, waitFor } = setup()
    await adapter.resume(cfg())
    await adapter.startRealtime('run-v', START)
    await adapter.stopRealtime('run-v')
    await adapter.startRealtime('run-v', START)
    requestedClose(server())
    said(server(), 'Still here.')
    await waitFor(heard(realtime, 'Still here.'))
    expect(realtime.map((x) => x.e.type)).toEqual(['transcript.done'])
    // The session is still live here, so its app-server dying ends it with the error.
    server().die(1)
    await waitFor(() => realtime.length === 2)
    expect(realtime[1]!.e).toMatchObject({ type: 'error' })
  })

  it('emits a requested close Orbit never asked for, which ends the live session', async () => {
    const { adapter, server, realtime, waitFor } = setup()
    await adapter.resume(cfg())
    await adapter.startRealtime('run-v', START)
    await adapter.stopRealtime('run-v')
    await adapter.startRealtime('run-v', START)
    // The first answers Orbit's stop; the second is Codex ending the live session.
    requestedClose(server())
    requestedClose(server())
    await waitFor(() => realtime.length === 1)
    expect(realtime).toEqual([{ runId: 'run-v', e: { type: 'closed', reason: 'requested' } }])
    server().die(1)
    await new Promise((r) => setTimeout(r, 50))
    expect(realtime).toHaveLength(1)
  })

  it('counts no stop it never sent: a run with no session here, or one whose app-server died', async () => {
    const { adapter, servers, realtime, waitFor } = setup()
    await adapter.stopRealtime('run-v')
    await adapter.resume(cfg())
    await adapter.startRealtime('run-v', START)
    servers[0]!.die(1)
    await waitFor(() => realtime.length === 1)
    await adapter.stopRealtime('run-v')
    expect(servers[0]!.sent('thread/realtime/stop')).toEqual([])
    await adapter.resume(cfg())
    await adapter.startRealtime('run-v', START)
    requestedClose(servers[1]!)
    await waitFor(() => realtime.length === 2)
    expect(realtime[1]).toEqual({ runId: 'run-v', e: { type: 'closed', reason: 'requested' } })
    expect(servers[1]!.sent('thread/realtime/stop')).toEqual([])
  })

  it('still counts a stop that timed out: its late requested close is dropped', async () => {
    // Only the held stop should time out; at 50 ms this test failed under a loaded full-suite run.
    const { adapter, server, realtime, waitFor } = setup((s) => s.handlers.set('thread/realtime/stop', () => HOLD), { callTimeoutMs: 500 })
    await adapter.resume(cfg())
    await adapter.startRealtime('run-v', START)
    await expect(adapter.stopRealtime('run-v')).rejects.toThrow(timeoutMessage('thread/realtime/stop', 500))
    await adapter.startRealtime('run-v', START)
    requestedClose(server())
    said(server(), 'Still here.')
    await waitFor(heard(realtime, 'Still here.'))
    expect(realtime.map((x) => x.e.type)).toEqual(['transcript.done'])
  })

  it('a new app-server answers none of the stops sent to the one that died', async () => {
    const { adapter, servers, realtime, waitFor } = setup()
    await adapter.resume(cfg())
    await adapter.startRealtime('run-v', START)
    await adapter.stopRealtime('run-v')
    expect(servers[0]!.sent('thread/realtime/stop')).toHaveLength(1)
    servers[0]!.die(1)
    await waitFor(() => adapter.connectionGen === null)
    await adapter.resume(cfg())
    await adapter.startRealtime('run-v', START)
    requestedClose(servers[1]!)
    await waitFor(() => realtime.length === 1)
    expect(realtime).toEqual([{ runId: 'run-v', e: { type: 'closed', reason: 'requested' } }])
  })
})
