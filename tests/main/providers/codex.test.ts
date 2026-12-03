import { describe, expect, it, vi } from 'vitest'
import { CODEX_APP_SERVER_ARGS, CODEX_FAST_DECLINED, CodexAdapter, codexPermissions, QueueUnavailableError, timeoutMessage, uuidV7 } from '../../../src/main/providers/codex/adapter'
import { RequestGoneError, WriterHeldError } from '../../../src/main/providers/types'
import type { NormalizedEvent, RunConfig } from '../../../src/main/providers/types'
import { FakeAppServer, HOLD, loadFixture, Reject } from './fakeAppServer'
import { msg } from '../helpers'

type Json = Record<string, unknown>

const cfg = (over: Partial<RunConfig> = {}): RunConfig => ({
  runId: 'run-1',
  folder: '/tmp/orbit-test-folder',
  model: 'gpt-6.1-terra',
  permissionProfile: 'auto',
  ...over,
})

function fixtureTurnId(name: string): string {
  const started = loadFixture(name).find((l) => l['method'] === 'turn/started')!
  return ((started['params'] as Json)['turn'] as Json)['id'] as string
}

function fixtureThreadId(name: string): string {
  const resp = loadFixture(name).find((l) => l['id'] === 2)!
  return ((resp['result'] as Json)['thread'] as Json)['id'] as string
}

/** The provider request id of a fixture's first server request: its thread and item. */
function fixtureRequestKey(name: string): string {
  const req = loadFixture(name).find((l) => typeof l['method'] === 'string' && l['id'] !== undefined)!
  return `${fixtureThreadId(name)}:${(req['params'] as Json)['itemId'] as string}`
}

function setup(
  fixture: string,
  opts: ConstructorParameters<typeof FakeAppServer>[1] = {},
  configure?: (s: FakeAppServer, index: number) => void,
  extra: Partial<ConstructorParameters<typeof CodexAdapter>[0]> = {},
) {
  const servers: FakeAppServer[] = []
  const args: string[][] = []
  const adapter = new CodexAdapter({
    binPath: '/fake/codex',
    env: {},
    ...extra,
    spawn: (_bin, a) => {
      args.push(a)
      const s = new FakeAppServer(loadFixture(fixture), servers.length === 0 ? opts : {})
      s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'] } }))
      configure?.(s, servers.length)
      servers.push(s)
      return s
    },
  })
  const events: { runId: string; e: NormalizedEvent }[] = []
  adapter.onEvent((runId, e) => events.push({ runId, e }))
  const types = () => events.map((x) => x.e.type).filter((t) => t !== 'heartbeat')
  const waitFor = (pred: () => boolean) => vi.waitFor(() => expect(pred()).toBe(true), { timeout: 3000 })
  return { adapter, servers, args, server: () => servers[0]!, events, types, waitFor }
}

describe('CodexAdapter', () => {
  it('maps agentMessage and turn/completed', async () => {
    const { adapter, server, events, types, waitFor } = setup('simple')
    const { nativeRef } = await adapter.start(cfg(), msg('Reply with exactly: ORBIT-CODEX-OK'))
    expect(nativeRef).toBe(fixtureThreadId('simple'))
    await waitFor(() => types().includes('turn.completed'))

    expect(types()).toEqual(['run.started', 'turn.started', 'message', 'turn.completed'])
    expect(events[0]).toEqual({ runId: 'run-1', e: { type: 'run.started', nativeRef } })
    const final = events.find((x) => x.e.type === 'message')!.e
    expect(final).toMatchObject({ type: 'message', role: 'assistant', text: 'ORBIT-CODEX-OK', final: true })
    expect((final as { itemId?: string }).itemId).toMatch(/^msg_/)

    const init = server().sent('initialize')[0]!['params'] as Json
    expect((init['clientInfo'] as Json)['name']).toBe('orbit')
    expect((init['capabilities'] as Json)['experimentalApi']).toBe(true)
    expect(server().sent('account/read')).toHaveLength(1)
    expect(server().sent('initialized')).toHaveLength(1)
    expect(server().sent('thread/start')[0]!['params']).toEqual({
      cwd: '/tmp/orbit-test-folder',
      model: 'gpt-6.1-terra',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandbox: 'workspace-write',
      serviceTier: 'default',
    })
    const turnStart = server().sent('turn/start')[0]!['params'] as Json
    expect(turnStart['threadId']).toBe(nativeRef)
    expect(turnStart['input']).toEqual([{ type: 'text', text: 'Reply with exactly: ORBIT-CODEX-OK', text_elements: [] }])
  })

  it('emits run.started before turn/start is sent', async () => {
    const { adapter, server, events } = setup('simple')
    let turnStartsAtRunStarted = -1
    adapter.onEvent((_r, e) => {
      if (e.type === 'run.started') turnStartsAtRunStarted = server().sent('turn/start').length
    })
    await adapter.start(cfg(), msg('hi'))
    expect(events[0]!.e.type).toBe('run.started')
    expect(turnStartsAtRunStarted).toBe(0)
  })

  it('failed turn becomes run.failed with the turn error message', async () => {
    const { adapter, events, types, waitFor } = setup('failed')
    await adapter.start(cfg({ model: 'gpt-orbit-does-not-exist' }), msg('hi'))
    await waitFor(() => types().includes('run.failed'))
    const failed = events.find((x) => x.e.type === 'run.failed')!.e as { message: string }
    expect(failed.message).toContain("'gpt-orbit-does-not-exist' model is not supported")
    expect(types()).not.toContain('turn.completed')
  })

  it('approval server request becomes request.opened with string id', async () => {
    const { adapter, events, waitFor } = setup('approval')
    await adapter.start(cfg(), msg('run the command'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const opened = events.find((x) => x.e.type === 'request.opened')!
    expect(opened.runId).toBe('run-1')
    expect(opened.e).toMatchObject({ type: 'request.opened', providerRequestId: fixtureRequestKey('approval'), kind: 'approval' })
    const prompt = (opened.e as { prompt: Json }).prompt
    expect(prompt['method']).toBe('item/commandExecution/requestApproval')
    expect(String((prompt['params'] as Json)['command'])).toContain('ORBIT-APPROVAL-OK')
    // A command item started before the approval: surfaced as a tool event, the script its shell wrapper runs.
    expect(events.find((x) => x.e.type === 'tool.started')?.e).toMatchObject({ name: 'command', summary: 'echo ORBIT-APPROVAL-OK > approved.txt' })
  })

  it('answer responds once with decision', async () => {
    const { adapter, server, events, types, waitFor } = setup('approval')
    await adapter.start(cfg(), msg('run the command'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))

    await adapter.answer('run-1', fixtureRequestKey('approval'), { kind: 'approval', decision: 'accept' })
    await adapter.answer('run-1', fixtureRequestKey('approval'), { kind: 'approval', decision: 'accept' })
    await waitFor(() => types().includes('turn.completed'))

    const responses = server().responsesTo(0)
    expect(responses).toHaveLength(1)
    expect(responses[0]).toEqual({ jsonrpc: '2.0', id: 0, result: { decision: 'accept' } })
    // The server's serverRequest/resolved closes the request.
    expect(events.some((x) => x.e.type === 'request.closed' && x.e.providerRequestId === fixtureRequestKey('approval'))).toBe(true)
    const finalMsg = events.filter((x) => x.e.type === 'message').at(-1)!.e
    expect(finalMsg).toMatchObject({ text: 'DONE', final: true })
    const commentary = events.find((x) => x.e.type === 'message')!.e
    expect(commentary).toMatchObject({ final: false })
  })

  it('answer for an unknown request rejects', async () => {
    const { adapter } = setup('simple')
    await adapter.start(cfg(), msg('hi'))
    await expect(adapter.answer('run-1', '999', { kind: 'approval', decision: 'accept' })).rejects.toThrow(/999/)
  })

  it('send during active turn uses turn/steer', async () => {
    const { adapter, server, types, waitFor } = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' })
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => types().includes('turn.started'))
    server().handlers.set('turn/steer', (p) => ({ turnId: p['expectedTurnId'] }))

    await adapter.send('run-1', msg('also this'))
    const steer = server().sent('turn/steer')
    expect(steer).toHaveLength(1)
    expect(steer[0]!['params']).toEqual({
      threadId: fixtureThreadId('simple'),
      expectedTurnId: fixtureTurnId('simple'),
      input: [{ type: 'text', text: 'also this', text_elements: [] }],
    })
    expect(server().sent('turn/start')).toHaveLength(1)

    // Once the turn completes, the next message starts a new turn.
    server().release()
    await waitFor(() => types().includes('turn.completed'))
    server().handlers.set('turn/start', () => ({ turn: { id: 'turn-2', status: 'inProgress', items: [], error: null } }))
    await adapter.send('run-1', msg('next'))
    expect(server().sent('turn/start')).toHaveLength(2)
    expect(server().sent('turn/steer')).toHaveLength(1)
  })

  it('send for an unknown run rejects instead of starting a process', async () => {
    const { adapter, servers } = setup('simple')
    await expect(adapter.send('nope', msg('hi'))).rejects.toThrow(/nope/)
    expect(servers).toHaveLength(0)
  })

  it('interrupt drops late events of the interrupted turn', async () => {
    const { adapter, server, types, waitFor } = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' })
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => types().includes('turn.started'))
    server().handlers.set('turn/interrupt', () => ({}))

    await adapter.interrupt('run-1')
    expect(server().sent('turn/interrupt')[0]!['params']).toEqual({
      threadId: fixtureThreadId('simple'),
      turnId: fixtureTurnId('simple'),
    })
    // The rest of the recorded turn (message and turn/completed) arrives late.
    server().release()
    await new Promise((r) => setTimeout(r, 100))
    expect(types()).toEqual(['run.started', 'turn.started'])

    // A new message after the interrupt starts a new turn, not a steer.
    server().handlers.set('turn/start', () => ({ turn: { id: 'turn-2', status: 'inProgress', items: [], error: null } }))
    await adapter.send('run-1', msg('again'))
    expect(server().sent('turn/steer')).toHaveLength(0)
    expect(server().sent('turn/start')).toHaveLength(2)
  })

  it('child exit fails active runs with stderr tail', async () => {
    const { adapter, servers, server, events, waitFor } = setup('simple', {
      holdAfter: (m) => m['method'] === 'turn/started',
    })
    await adapter.start(cfg(), msg('hi'))
    // stderr arrives after 'exit' and ends without a newline: both must reach the message.
    const lines = Array.from({ length: 24 }, (_, i) => `stderr line ${i + 1}`)
    server().die(1, lines, 'stderr line 25')
    await waitFor(() => events.some((x) => x.e.type === 'run.failed'))

    const failed = events.find((x) => x.e.type === 'run.failed')!
    expect(failed.runId).toBe('run-1')
    const message = (failed.e as { message: string }).message
    expect(message).toContain('exited')
    expect(message).toContain('stderr line 6')
    expect(message).toContain('stderr line 25')
    expect(message).not.toContain('stderr line 5\n')
    expect(message.split('\n').filter((l) => l.startsWith('stderr line'))).toHaveLength(20)

    // The client restarts lazily: resuming the dead run spawns a fresh app-server.
    expect(servers).toHaveLength(1)
    await adapter.resume({ ...cfg(), nativeRef: fixtureThreadId('simple') })
    expect(servers).toHaveLength(2)
    expect(servers[1]!.sent('initialize')).toHaveLength(1)
    expect(servers[1]!.sent('thread/resume')[0]!['params']).toMatchObject({
      threadId: fixtureThreadId('simple'),
      cwd: '/tmp/orbit-test-folder',
      approvalPolicy: 'on-request',
    })
    expect(servers[1]!.sent('thread/resume')[0]!['params']).not.toHaveProperty('serviceTier')
  })

  it('answer dedupe is per connection: request id 0 after a restart still gets a response', async () => {
    const { adapter, servers, events, waitFor } = setup('approval', {}, (s, i) => {
      if (i === 1) {
        // The restarted server issues its own first approval, again with id 0.
        s.handlers.set('thread/resume', (p) => {
          setImmediate(() =>
            s.emitLine({
              id: 0,
              method: 'item/commandExecution/requestApproval',
              params: { threadId: p['threadId'], turnId: 'turn-after-restart', itemId: 'x', command: 'echo again' },
            }),
          )
          return { thread: { id: p['threadId'] } }
        })
      }
    })
    const { nativeRef } = await adapter.start(cfg(), msg('run the command'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    await adapter.answer('run-1', fixtureRequestKey('approval'), { kind: 'approval', decision: 'accept' })
    expect(servers[0]!.responsesTo(0)).toHaveLength(1)

    const closed = new Promise((r) => servers[0]!.once('close', r))
    servers[0]!.die(1, ['boom'])
    await closed
    await adapter.resume({ ...cfg(), nativeRef })
    await waitFor(() => events.filter((x) => x.e.type === 'request.opened').length === 2)
    const ids = events.filter((x) => x.e.type === 'request.opened').map((x) => (x.e as { providerRequestId: string }).providerRequestId)
    // Same JSON-RPC id 0 on both children, distinct provider request ids: each names its item.
    expect(ids).toEqual([fixtureRequestKey('approval'), `${nativeRef}:x`])
    await adapter.answer('run-1', `${nativeRef}:x`, { kind: 'approval', decision: 'decline' })
    await adapter.answer('run-1', `${nativeRef}:x`, { kind: 'approval', decision: 'decline' })
    expect(servers[1]!.responsesTo(0)).toEqual([{ jsonrpc: '2.0', id: 0, result: { decision: 'decline' } }])
  })

  it('names a request by its thread and item, never the JSON-RPC id: the same item keeps its id in every launch', async () => {
    // Each app-server numbers its requests from 0 again, and sends a pending one again after a resume: the bare id would
    // take a new request for an old, answered one, or open a second card for the same one.
    const firstId = async () => {
      const { adapter, events, waitFor } = setup('approval')
      await adapter.start(cfg(), msg('run the command'))
      await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
      adapter.dispose()
      return (events.find((x) => x.e.type === 'request.opened')!.e as { providerRequestId: string }).providerRequestId
    }
    const [before, after] = [await firstId(), await firstId()]
    expect(before).toBe(fixtureRequestKey('approval'))
    expect(after).toBe(before)
  })

  it('question request becomes request.opened kind question and answers in the protocol shape', async () => {
    const { adapter, server, events, types, waitFor } = setup('question')
    await adapter.start(cfg(), msg('ask me'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const opened = events.find((x) => x.e.type === 'request.opened')!.e as { providerRequestId: string; kind: string; prompt: Json }
    expect(opened.kind).toBe('question')
    expect(opened.providerRequestId).toBe(fixtureRequestKey('question'))
    expect(opened.prompt['method']).toBe('item/tool/requestUserInput')
    const q = ((opened.prompt['params'] as Json)['questions'] as Json[])[0]!
    expect(q['id']).toBe('color')

    await adapter.answer('run-1', fixtureRequestKey('question'), { kind: 'question', answers: { color: 'Green' } })
    expect(server().responsesTo(0)).toEqual([{ jsonrpc: '2.0', id: 0, result: { answers: { color: { answers: ['Green'] } } } }])
    await waitFor(() => types().includes('turn.completed'))
  })

  it('an approval decision for a question request rejects without responding', async () => {
    const { adapter, server, events, waitFor } = setup('question')
    await adapter.start(cfg(), msg('ask me'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    await expect(adapter.answer('run-1', fixtureRequestKey('question'), { kind: 'approval', decision: 'accept' })).rejects.toThrow(/needs answers/)
    expect(server().responsesTo(0)).toHaveLength(0)
  })

  it('signed-out account rejects start with an actionable message', async () => {
    const { adapter, server } = setup('simple', {}, (s) =>
      s.handlers.set('account/read', () => ({ account: null, userId: null, requiresOpenaiAuth: true })),
    )
    await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow('codex is not signed in. Open the ChatGPT app and sign in.')
    expect(server().sent('thread/start')).toHaveLength(0)
  })

  it('dispose on quit does not fail live runs', async () => {
    const { adapter, server, events, waitFor } = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' })
    await adapter.start(cfg(), msg('hi'))
    adapter.dispose()
    expect(server().killed).toBe(true)
    await new Promise((r) => setTimeout(r, 50))
    expect(events.some((x) => x.e.type === 'run.failed')).toBe(false)
    await expect(adapter.send('run-1', msg('more'))).rejects.toThrow(/run-1/)
  })

  it('resume of a thread the Codex app holds open rejects with WriterHeldError; other refusals stay plain', async () => {
    const id = fixtureThreadId('simple')
    const { adapter } = setup('simple', {}, (s) => s.handlers.set('thread/resume', () => new Reject(`thread ${id} already has an active writer`)))
    const err = await adapter.resume({ ...cfg(), nativeRef: id }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(WriterHeldError)
    expect((err as Error).message).toBe(`thread ${id} already has an active writer`)
    const other = setup('simple', {}, (s) => s.handlers.set('thread/resume', () => new Reject('something else')))
    const plain = await other.adapter.resume({ ...cfg(), nativeRef: id }).catch((e: unknown) => e)
    expect(plain).toBeInstanceOf(Error)
    expect(plain).not.toBeInstanceOf(WriterHeldError)
  })

  it('queues a message on a thread another process holds (thread/queue/add), with a fresh v7 client message id', async () => {
    const id = fixtureThreadId('simple')
    const { adapter, server } = setup('simple', {}, (s) =>
      s.handlers.set('thread/queue/add', (p) => ({ queuedSubmission: { id: 'q1', input: p['input'], clientUserMessageId: p['clientUserMessageId'], responsesapiClientMetadata: null } })),
    )
    const clientId = await adapter.queueMessage(id, msg('Also the tests'))
    const params = server().sent('thread/queue/add')[0]!['params'] as Json
    expect(params).toEqual({ threadId: id, input: [{ type: 'text', text: 'Also the tests', text_elements: [] }], clientUserMessageId: clientId })
    expect(clientId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    // Nothing resumed or started a turn beside the holder.
    expect(server().sent('thread/resume')).toHaveLength(0)
    expect(server().sent('turn/start')).toHaveLength(0)
  })

  it('a Codex without the queue method rejects with QueueUnavailableError; other failures stay plain', async () => {
    const id = fixtureThreadId('simple')
    for (const reject of [new Reject('Method not found', -32601), new Reject('Invalid request: unknown variant `thread/queue/add`', -32600)]) {
      const { adapter } = setup('simple', {}, (s) => s.handlers.set('thread/queue/add', () => reject))
      await expect(adapter.queueMessage(id, msg('x'))).rejects.toBeInstanceOf(QueueUnavailableError)
    }
    const { adapter } = setup('simple', {}, (s) => s.handlers.set('thread/queue/add', () => new Reject('ephemeral thread does not support queued submissions')))
    const err = await adapter.queueMessage(id, msg('x')).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(QueueUnavailableError)
  })

  it('names a thread with thread/name/set, and rejects with the app-server error', async () => {
    const id = fixtureThreadId('simple')
    const { adapter, server } = setup('simple', {}, (s) => s.handlers.set('thread/name/set', () => ({})))
    await adapter.setThreadName(id, 'Enterprise proposal "draft"')
    expect(server().sent('thread/name/set')[0]!['params']).toEqual({ threadId: id, name: 'Enterprise proposal "draft"' })
    // Nothing resumed or started a turn to name it.
    expect(server().sent('thread/resume')).toHaveLength(0)
    expect(server().sent('turn/start')).toHaveLength(0)
    const failing = setup('simple', {}, (s) => s.handlers.set('thread/name/set', () => new Reject('thread not found')))
    await expect(failing.adapter.setThreadName(id, 'x')).rejects.toThrow('thread not found')
  })

  it('a thread/name/set the app-server never answers fails at the call deadline instead of hanging', async () => {
    // The deadline covers the initialize handshake too, so it is long enough that only the held call can miss it.
    const { adapter } = setup('simple', {}, (s) => s.handlers.set('thread/name/set', () => HOLD), { callTimeoutMs: 1_000 })
    await expect(adapter.setThreadName(fixtureThreadId('simple'), 'x')).rejects.toThrow(timeoutMessage('thread/name/set', 1_000))
  })

  it('uuidV7 orders by time and sets the version and variant bits', () => {
    const a = uuidV7(1_000)
    const b = uuidV7(2_000)
    expect(a < b).toBe(true)
    expect(a.slice(0, 13)).toBe('00000000-03e8')
    expect(a[14]).toBe('7')
    expect('89ab').toContain(a[19]!)
  })

  it('a fast run asks for the priority tier on start, fork and resume; a standard run says default on new threads only', async () => {
    const thread = fixtureThreadId('simple')
    const priority = (s: FakeAppServer) => {
      s.handlers.set('thread/start', () => ({ thread: { id: thread }, serviceTier: 'priority' }))
      s.handlers.set('thread/fork', () => ({ thread: { id: thread }, serviceTier: 'priority' }))
      s.handlers.set('thread/resume', () => ({ thread: { id: thread }, serviceTier: 'priority' }))
    }
    const started = setup('simple', {}, priority)
    await started.adapter.start(cfg({ fast: true }), msg('hi'))
    expect(started.server().sent('thread/start')[0]!['params']).toMatchObject({ serviceTier: 'priority' })

    const fork = setup('simple', {}, priority)
    await fork.adapter.start(cfg({ fast: true, forkFrom: '019a0000-0000-7000-8000-00000000f0a1' }), msg('hi'))
    expect(fork.server().sent('thread/fork')[0]!['params']).toMatchObject({ serviceTier: 'priority' })

    // A standard run's resume names no tier: the thread keeps its own (another app's choice, for a thread it started).
    const resumed = setup('simple', {}, priority)
    await resumed.adapter.resume({ ...cfg({ runId: 'run-fast', fast: true }), nativeRef: '019a0000-0000-7000-8000-00000000f0a2' })
    await resumed.adapter.resume({ ...cfg({ runId: 'run-standard' }), nativeRef: '019a0000-0000-7000-8000-00000000f0a3' })
    const tiers = resumed.server().sent('thread/resume').map((m) => m['params'] as Json)
    expect(tiers[0]).toMatchObject({ serviceTier: 'priority' })
    expect(tiers[1]).not.toHaveProperty('serviceTier')

    // Codex granted the tier every time: nothing to say.
    for (const s of [started, fork, resumed]) expect(s.types()).not.toContain('speed.standard')
  })

  it('setFast puts the next turn on the new tier, once; an Orbit run names its tier on resume, an outside one does not', async () => {
    const { adapter, server, types, waitFor } = setup('simple')
    await adapter.start(cfg(), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    let n = 1
    server().handlers.set('turn/start', () => ({ turn: { id: `turn-${++n}`, items: [], status: 'inProgress', error: null } }))
    adapter.setFast('run-1', true)
    await adapter.send('run-1', msg('second'))
    await adapter.interrupt('run-1').catch(() => {})
    const turns = () => server().sent('turn/start').map((m) => (m['params'] as Json)['serviceTier'])
    expect(turns()).toEqual([undefined, 'priority'])

    const resumed = setup('simple')
    await resumed.adapter.resume({ ...cfg({ runId: 'orbit-standard', fast: false }), nativeRef: '019a0000-0000-7000-8000-00000000f0b1' })
    await resumed.adapter.resume({ ...cfg({ runId: 'outside' }), nativeRef: '019a0000-0000-7000-8000-00000000f0b2' })
    const resumes = resumed.server().sent('thread/resume').map((m) => m['params'] as Json)
    expect(resumes[0]).toMatchObject({ serviceTier: 'default' })
    expect(resumes[1]).not.toHaveProperty('serviceTier')
  })

  it("every turn/start names the run's effort, and setEffort changes it from the next turn; a run with none names none", async () => {
    const { adapter, server, types, waitFor } = setup('simple')
    await adapter.start(cfg({ effort: 'medium' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    let n = 1
    server().handlers.set('turn/start', () => ({ turn: { id: `turn-${++n}`, items: [], status: 'inProgress', error: null } }))
    const efforts = () => server().sent('turn/start').map((m) => (m['params'] as Json)['effort'])
    await adapter.send('run-1', msg('second'))
    expect(efforts()).toEqual(['medium', 'medium'])
    await adapter.interrupt('run-1').catch(() => {})
    server().handlers.set('thread/settings/update', () => ({}))
    await adapter.setEffort('run-1', 'xhigh')
    // The live thread hears it too, so a turn it starts itself (a voice delegation) runs at it.
    expect(server().sent('thread/settings/update').map((m) => m['params'])).toEqual([{ threadId: fixtureThreadId('simple'), effort: 'xhigh' }])
    await adapter.send('run-1', msg('third'))
    expect(efforts()).toEqual(['medium', 'medium', 'xhigh'])
    // No live session: a no-op, the next resume reads the run's.
    await adapter.setEffort('nope', 'low')

    const none = setup('simple')
    await none.adapter.start(cfg(), msg('first'))
    expect(none.server().sent('turn/start')[0]!['params']).not.toHaveProperty('effort')
  })

  it('an effort the thread refuses rejects, and the session keeps its own', async () => {
    const { adapter, server, types, waitFor } = setup('simple')
    await adapter.start(cfg({ effort: 'medium' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    server().handlers.set('thread/settings/update', () => new Reject('unsupported effort', -32602))
    await expect(adapter.setEffort('run-1', 'ultra')).rejects.toThrow('unsupported effort')
    server().handlers.set('turn/start', () => ({ turn: { id: 'turn-2', items: [], status: 'inProgress', error: null } }))
    await adapter.send('run-1', msg('second'))
    expect(server().sent('turn/start').map((m) => (m['params'] as Json)['effort'])).toEqual(['medium', 'medium'])
  })

  it("a resumed thread left at another effort is brought to the run's before any turn, for one it starts itself", async () => {
    const { adapter, server } = setup('simple', {}, (s) => {
      s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'] }, reasoningEffort: 'low' }))
      s.handlers.set('thread/settings/update', () => ({}))
    })
    await adapter.resume({ ...cfg({ effort: 'high' }), nativeRef: '019a0000-0000-7000-8000-00000000e0f2' })
    expect(server().sent('thread/settings/update').map((m) => m['params'])).toEqual([{ threadId: '019a0000-0000-7000-8000-00000000e0f2', effort: 'high' }])

    const same = setup('simple', {}, (s) => s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'] }, reasoningEffort: 'high' })))
    await same.adapter.resume({ ...cfg({ effort: 'high' }), nativeRef: '019a0000-0000-7000-8000-00000000e0f3' })
    expect(same.server().sent('thread/settings/update')).toEqual([])
  })

  it('a thread that refuses the effort on resume is still resumed, and says why in the log', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { adapter, server } = setup('simple', {}, (s) => {
      s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'] }, reasoningEffort: 'low' }))
      s.handlers.set('thread/settings/update', () => new Reject('unknown method', -32601))
      s.handlers.set('turn/start', () => ({ turn: { id: 'turn-2', items: [], status: 'inProgress', error: null } }))
    })
    await adapter.resume({ ...cfg({ effort: 'high' }), nativeRef: '019a0000-0000-7000-8000-00000000e0f4' })
    expect(warn.mock.calls.some(([m]) => String(m).includes('could not set the effort of codex thread'))).toBe(true)
    warn.mockRestore()
    // Orbit's own turns still name it.
    await adapter.send('run-1', msg('after resume'))
    expect(server().sent('turn/start').map((m) => (m['params'] as Json)['effort'])).toEqual(['high'])
  })

  it('a thread taken back at launch at another effort is brought to the run\'s', async () => {
    const { adapter, server } = setup('simple', {}, (s) => {
      s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'], turns: [] }, reasoningEffort: 'low' }))
      s.handlers.set('thread/settings/update', () => ({}))
    }, { storedItemIds: () => [], lastUserTurn: () => ({ lastUserText: null, lastUserAt: null }) })
    await adapter.reattach({ ...cfg({ effort: 'high' }), nativeRef: '019a0000-0000-7000-8000-00000000e0f5' })
    expect(server().sent('thread/settings/update').map((m) => m['params'])).toEqual([{ threadId: '019a0000-0000-7000-8000-00000000e0f5', effort: 'high' }])
  })

  it("the first turn after a resume names the run's effort", async () => {
    const { adapter, server } = setup('simple', {}, (s) => s.handlers.set('thread/settings/update', () => ({})))
    await adapter.resume({ ...cfg({ effort: 'high' }), nativeRef: '019a0000-0000-7000-8000-00000000e0f1' })
    server().handlers.set('turn/start', () => ({ turn: { id: 'turn-2', items: [], status: 'inProgress', error: null } }))
    await adapter.send('run-1', msg('after resume'))
    expect(server().sent('turn/start').map((m) => (m['params'] as Json)['effort'])).toEqual(['high'])
  })

  it('a tier change survives a turn/start that fails', async () => {
    const { adapter, server, types, waitFor } = setup('simple')
    await adapter.start(cfg(), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    adapter.setFast('run-1', true)
    server().handlers.set('turn/start', () => new Reject('busy'))
    await expect(adapter.send('run-1', msg('second'))).rejects.toThrow('busy')
    server().handlers.set('turn/start', () => ({ turn: { id: 'turn-3', items: [], status: 'inProgress', error: null } }))
    await adapter.send('run-1', msg('third'))
    expect(server().sent('turn/start').map((m) => (m['params'] as Json)['serviceTier'])).toEqual([undefined, 'priority', 'priority'])
  })

  it('Codex warning that it omits the priority tier tells a thread that asked for it, once, and asks for default next', async () => {
    const thread = fixtureThreadId('simple')
    const { adapter, server, events, types, waitFor } = setup('simple', {}, (s) =>
      s.handlers.set('thread/start', () => ({ thread: { id: thread }, serviceTier: 'priority' })),
    )
    await adapter.start(cfg({ fast: true }), msg('hi'))
    await waitFor(() => types().includes('turn.completed'))
    const warn = (message: string) => server().stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'warning', params: { threadId: thread, message } })}\n`)
    warn('Something unrelated')
    const dropped = 'Configured service tier `priority` is not advertised as supported for model `gpt-6.1-terra` and will be omitted from requests.'
    warn(dropped)
    warn(dropped)
    await waitFor(() => events.some((x) => x.e.type === 'speed.standard'))
    await new Promise((r) => setTimeout(r, 20))
    expect(events.filter((x) => x.e.type === 'speed.standard').map((x) => x.e)).toEqual([{ type: 'speed.standard', message: CODEX_FAST_DECLINED }])
    server().handlers.set('turn/start', () => ({ turn: { id: 'turn-2', items: [], status: 'inProgress', error: null } }))
    await adapter.send('run-1', msg('next'))
    expect((server().sent('turn/start').at(-1)!['params'] as Json)['serviceTier']).toBe('default')
  })

  it('a standard thread ignores the tier warning (its tier is not Orbit\'s ask)', async () => {
    const { adapter, server, events, types, waitFor } = setup('simple')
    const { nativeRef } = await adapter.start(cfg(), msg('hi'))
    await waitFor(() => types().includes('turn.completed'))
    server().stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'warning', params: { threadId: nativeRef, message: 'Configured service tier `priority` is not advertised and will be omitted from requests.' } })}\n`)
    await new Promise((r) => setTimeout(r, 20))
    expect(events.some((x) => x.e.type === 'speed.standard')).toBe(false)
  })

  it('a fast run Codex does not put on the priority tier hears it runs at standard speed, on start and on resume', async () => {
    const thread = fixtureThreadId('simple')
    const started = setup('simple', {}, (s) => s.handlers.set('thread/start', () => ({ thread: { id: thread }, serviceTier: null })))
    await started.adapter.start(cfg({ fast: true }), msg('hi'))
    expect(started.events.filter((x) => x.e.type === 'speed.standard').map((x) => x.e)).toEqual([{ type: 'speed.standard', message: CODEX_FAST_DECLINED }])

    const resumed = setup('simple', {}, (s) => s.handlers.set('thread/resume', () => ({ thread: { id: thread }, serviceTier: 'default' })))
    await resumed.adapter.resume({ ...cfg({ fast: true }), nativeRef: thread })
    expect(resumed.types()).toContain('speed.standard')

    // A standard run never hears it, whatever tier the thread has.
    const standard = setup('simple', {}, (s) => s.handlers.set('thread/start', () => ({ thread: { id: thread }, serviceTier: 'default' })))
    await standard.adapter.start(cfg(), msg('hi'))
    expect(standard.types()).not.toContain('speed.standard')
  })

  it('a start with forkFrom forks that thread (thread/fork, never thread/start) and runs the first turn on the fork', async () => {
    const parent = '019a0000-0000-7000-8000-00000000f0a1'
    const forked = fixtureThreadId('simple')
    const { adapter, server } = setup('simple', {}, (s) => s.handlers.set('thread/fork', () => ({ thread: { id: forked } })))
    const { nativeRef } = await adapter.start(cfg({ forkFrom: parent }), msg('Try the other approach'))
    expect(nativeRef).toBe(forked)
    expect(server().sent('thread/start')).toHaveLength(0)
    expect(server().sent('thread/fork')[0]!['params']).toEqual({
      threadId: parent,
      cwd: '/tmp/orbit-test-folder',
      model: 'gpt-6.1-terra',
      excludeTurns: true,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandbox: 'workspace-write',
      serviceTier: 'default',
    })
    expect((server().sent('turn/start')[0]!['params'] as Json)['threadId']).toBe(forked)
  })

  it('a fork the app-server refuses rejects the start', async () => {
    const { adapter, server } = setup('simple', {}, (s) => s.handlers.set('thread/fork', () => new Reject('invalid thread id')))
    await expect(adapter.start(cfg({ forkFrom: 'nope' }), msg('hi'))).rejects.toThrow('invalid thread id')
    expect(server().sent('turn/start')).toHaveLength(0)
  })

  it('resume is a no-op while the session is live', async () => {
    const { adapter, server } = setup('simple')
    const { nativeRef } = await adapter.start(cfg(), msg('hi'))
    await adapter.resume({ ...cfg(), nativeRef })
    expect(server().sent('thread/resume')).toHaveLength(0)
  })

  it('missing binary path rejects start with message containing the path', async () => {
    const adapter = new CodexAdapter({ binPath: '/nonexistent/orbit/codex' })
    await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow(/codex not found at \/nonexistent\/orbit\/codex/)
  })

  it('binary path honors ORBIT_CODEX_BIN', async () => {
    const adapter = new CodexAdapter({ env: { ORBIT_CODEX_BIN: '/nonexistent/override/codex' } })
    await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow(/\/nonexistent\/override\/codex/)
  })
})

describe('codexPermissions', () => {
  it('maps profiles and ORBIT_FORCE_PROMPTS', () => {
    expect(codexPermissions('auto', {})).toEqual({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandbox: 'workspace-write',
    })
    expect(codexPermissions('full', {})).toEqual({ approvalPolicy: 'never', sandbox: 'danger-full-access' })
    expect(codexPermissions('auto', { ORBIT_FORCE_PROMPTS: '1' })).toEqual({
      approvalPolicy: 'untrusted',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
    })
    expect(codexPermissions('full', { ORBIT_FORCE_PROMPTS: '1' })).toMatchObject({
      approvalPolicy: 'untrusted',
      approvalsReviewer: 'user',
    })
  })

  it('a file change approval carries the paths of the pending change', async () => {
    const { adapter, server, events, waitFor } = setup('simple')
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => events.some((x) => x.e.type === 'turn.completed'))
    const threadId = fixtureThreadId('simple')
    const turnId = fixtureTurnId('simple')
    server().emitLine({
      method: 'item/started',
      params: {
        threadId,
        turnId,
        item: { type: 'fileChange', id: 'fc1', changes: [{ path: '/work/a.ts', kind: { type: 'update', move_path: null }, diff: '' }, { path: '/work/b.ts', kind: { type: 'add' }, diff: '' }], status: 'inProgress' },
      },
    })
    server().emitLine({
      id: 50,
      method: 'item/fileChange/requestApproval',
      params: { threadId, turnId, itemId: 'fc1', startedAtMs: 1, reason: 'edit files' },
    })
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const opened = events.find((x) => x.e.type === 'request.opened')!.e as { prompt: Json }
    expect(opened.prompt['paths']).toEqual(['/work/a.ts', '/work/b.ts'])
    expect(opened.prompt['method']).toBe('item/fileChange/requestApproval')
    const started = events.find((x) => x.e.type === 'tool.started' && x.e.name === 'file change')!.e
    expect(started).toMatchObject({ paths: ['/work/a.ts', '/work/b.ts'] })

    // Once the item completes its paths are dropped: a later approval for it has none to show.
    const paths = (adapter as unknown as { fileChangePaths: Map<string, string[]> }).fileChangePaths
    expect(paths.size).toBe(1)
    server().emitLine({
      method: 'item/completed',
      params: { threadId, turnId, item: { type: 'fileChange', id: 'fc1', changes: [], status: 'completed' } },
    })
    await waitFor(() => paths.size === 0)
  })
})

describe('CodexAdapter final review', () => {
  const turn2 = { turn: { id: 'turn-2', status: 'inProgress', items: [], error: null } }

  it('child death while idle drops the session silently; the next continue resumes and sends', async () => {
    const { adapter, servers, types, waitFor } = setup('simple', {}, (s, i) => {
      if (i === 1) s.handlers.set('turn/start', () => turn2)
    })
    const { nativeRef } = await adapter.start(cfg(), msg('hi'))
    await waitFor(() => types().includes('turn.completed'))
    const closed = new Promise((r) => servers[0]!.once('close', r))
    servers[0]!.die(1, ['boom'])
    await closed
    await new Promise((r) => setTimeout(r, 20))
    expect(types()).not.toContain('run.failed')

    await adapter.resume({ ...cfg(), nativeRef })
    await adapter.send('run-1', msg('carry on'))
    expect(servers).toHaveLength(2)
    expect(servers[1]!.sent('thread/resume')).toHaveLength(1)
    expect((servers[1]!.sent('turn/start')[0]!['params'] as Json)['input']).toEqual([
      { type: 'text', text: 'carry on', text_elements: [] },
    ])
  })

  it('child death fails a run with an open request even when no turn is active', async () => {
    const { adapter, server, events, types, waitFor } = setup('simple')
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => types().includes('turn.completed'))
    server().emitLine({
      id: 77,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: fixtureThreadId('simple'), turnId: fixtureTurnId('simple'), itemId: 'x', command: 'ls' },
    })
    await waitFor(() => types().includes('request.opened'))
    server().die(1, ['boom'])
    await waitFor(() => types().includes('run.failed'))
    expect(events.filter((x) => x.e.type === 'run.failed')).toHaveLength(1)
  })

  it('interrupt is best effort: a rejected turn/interrupt resolves and the turn stays abandoned', async () => {
    const { adapter, server, types, waitFor } = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' })
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => types().includes('turn.started'))
    // No handler: the fake answers turn/interrupt with a JSON-RPC error.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(adapter.interrupt('run-1')).resolves.toBeUndefined()
    expect(server().sent('turn/interrupt')).toHaveLength(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('turn/interrupt'))
    warn.mockRestore()
    server().release()
    await new Promise((r) => setTimeout(r, 50))
    expect(types()).toEqual(['run.started', 'turn.started'])
  })

  it('answer for a request the server no longer holds rejects with RequestGoneError', async () => {
    const { adapter, events, waitFor } = setup('approval')
    await adapter.start(cfg(), msg('run the command'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    await expect(adapter.answer('run-1', 'ci.1:999', { kind: 'approval', decision: 'accept' })).rejects.toBeInstanceOf(
      RequestGoneError,
    )
  })

  it('a held turn/start response fails with a timeout message naming the method', async () => {
    const { adapter } = setup('simple', {}, (s) => s.handlers.set('turn/start', () => HOLD), {
      callTimeoutMs: 40,
    })
    await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow(timeoutMessage('turn/start', 40))
    expect(timeoutMessage('turn/start', 40)).toBe('codex app-server did not respond to turn/start within 40ms')
    expect(timeoutMessage('initialize', 30_000)).toBe('codex app-server did not respond to initialize within 30s')
  })

  it('a held initialize response fails start with a timeout message', async () => {
    const { adapter } = setup('simple', {}, (s) => s.handlers.set('initialize', () => HOLD), {
      callTimeoutMs: 40,
    })
    await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow('codex app-server did not respond to initialize within 40ms')
  })

  it('respawns once without the request-user-input flag when the app-server rejects it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { adapter, servers, args, types, waitFor } = setup('simple', {}, (s, i) => {
      if (i === 0) s.die(2, ["error: unknown feature 'default_mode_request_user_input'"])
    })
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => types().includes('turn.completed'))
    expect(args[0]).toEqual(CODEX_APP_SERVER_ARGS)
    expect(args[1]).toEqual(['app-server'])
    expect(servers).toHaveLength(2)
    expect(servers[1]!.sent('thread/start')).toHaveLength(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('default_mode_request_user_input'))
    warn.mockRestore()
  })

  it('a handshake failure unrelated to the flag does not respawn', async () => {
    const { adapter, servers, args } = setup('simple', {}, (s) => s.die(2, ['error: something else broke']))
    await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow()
    expect(servers).toHaveLength(1)
    expect(args[0]).toEqual(CODEX_APP_SERVER_ARGS)
  })

  it('a question with options null is answered with the typed text in the protocol shape', async () => {
    const { adapter, server, events, types, waitFor } = setup('simple')
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => types().includes('turn.completed'))
    server().emitLine({
      id: 5,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: fixtureThreadId('simple'),
        turnId: fixtureTurnId('simple'),
        itemId: 'q',
        questions: [{ id: 'name', header: 'Name', question: 'Called?', isOther: false, isSecret: true, options: null }],
      },
    })
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    await adapter.answer('run-1', `${fixtureThreadId('simple')}:q`, { kind: 'question', answers: { name: 'typed by hand' } })
    expect(server().responsesTo(5)).toEqual([{ jsonrpc: '2.0', id: 5, result: { answers: { name: { answers: ['typed by hand'] } } } }])
  })
})

describe('CodexAdapter images', () => {
  const images = [
    { path: '/orbit/attachments/a.png', mediaType: 'image/png' as const },
    { path: '/orbit/attachments/b.jpg', mediaType: 'image/jpeg' as const },
  ]
  const local = [
    { type: 'localImage', path: '/orbit/attachments/a.png' },
    { type: 'localImage', path: '/orbit/attachments/b.jpg' },
  ]

  it('starts the first turn with each image as a local file before the text; an image-only message has no text input', async () => {
    const first = setup('simple')
    await first.adapter.start(cfg(), { text: 'What is in these?', images: images })
    expect((first.server().sent('turn/start')[0]!['params'] as Json)['input']).toEqual([...local, { type: 'text', text: 'What is in these?', text_elements: [] }])
    const imageOnly = setup('simple')
    await imageOnly.adapter.start(cfg(), { text: '', images: [images[0]!] })
    expect((imageOnly.server().sent('turn/start')[0]!['params'] as Json)['input']).toEqual([local[0]])
  })

  it('sends PDFs, which the app-server has no input for, as lines naming their saved paths, ahead of the text in its one part', async () => {
    const pdfs = [
      { path: '/orbit/attachments/c.pdf', mediaType: 'application/pdf' as const, name: 'Q3 report.pdf' },
      { path: '/orbit/attachments/d.pdf', mediaType: 'application/pdf' as const, name: 'notes.pdf' },
    ]
    const lines = 'Attached file "Q3 report.pdf": /orbit/attachments/c.pdf\nAttached file "notes.pdf": /orbit/attachments/d.pdf'
    const mixed = setup('simple')
    await mixed.adapter.start(cfg(), { text: 'Compare these', images: [pdfs[0]!, images[0]!, pdfs[1]!] })
    expect((mixed.server().sent('turn/start')[0]!['params'] as Json)['input']).toEqual([
      local[0],
      { type: 'text', text: `${lines}\n\nCompare these`, text_elements: [] },
    ])
    // A PDF-only message is the PDF lines alone.
    const pdfOnly = setup('simple')
    await pdfOnly.adapter.start(cfg(), { text: '', images: [pdfs[0]!] })
    expect((pdfOnly.server().sent('turn/start')[0]!['params'] as Json)['input']).toEqual([{ type: 'text', text: lines.split('\n')[0], text_elements: [] }])
  })

  it('sends any other file the same way, as an Attached file line in attach order with the PDFs; an image of another type is one too', async () => {
    const files = [
      { path: '/orbit/attachments/c.pdf', mediaType: 'application/pdf' as const, name: 'Q3 report.pdf' },
      { path: '/orbit/attachments/e.csv', mediaType: 'text/csv', name: 'q3.csv' },
      { path: '/orbit/attachments/f.heic', mediaType: 'image/heic', name: 'IMG_1.HEIC' },
    ]
    const { adapter, server } = setup('simple')
    await adapter.start(cfg(), { text: 'Compare these', images: [files[0]!, images[0]!, files[1]!, files[2]!] })
    expect((server().sent('turn/start')[0]!['params'] as Json)['input']).toEqual([
      local[0],
      {
        type: 'text',
        text: 'Attached file "Q3 report.pdf": /orbit/attachments/c.pdf\nAttached file "q3.csv": /orbit/attachments/e.csv\nAttached file "IMG_1.HEIC": /orbit/attachments/f.heic\n\nCompare these',
        text_elements: [],
      },
    ])
  })

  it('steers a running turn with the images, and starts the next turn with them once it ended', async () => {
    const { adapter, server, types, waitFor } = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' })
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => types().includes('turn.started'))
    server().handlers.set('turn/steer', (p) => ({ turnId: p['expectedTurnId'] }))
    await adapter.send('run-1', { text: 'also this', images: images })
    expect((server().sent('turn/steer')[0]!['params'] as Json)['input']).toEqual([...local, { type: 'text', text: 'also this', text_elements: [] }])
    server().release()
    await waitFor(() => types().includes('turn.completed'))
    server().handlers.set('turn/start', () => ({ turn: { id: 'turn-2', status: 'inProgress', items: [], error: null } }))
    await adapter.send('run-1', { text: 'next', images: [images[1]!] })
    expect((server().sent('turn/start')[1]!['params'] as Json)['input']).toEqual([local[1], { type: 'text', text: 'next', text_elements: [] }])
  })

  it('queues the images on a thread another process holds', async () => {
    const id = fixtureThreadId('simple')
    const { adapter, server } = setup('simple', {}, (s) =>
      s.handlers.set('thread/queue/add', (p) => ({ queuedSubmission: { id: 'q1', input: p['input'], clientUserMessageId: p['clientUserMessageId'], responsesapiClientMetadata: null } })),
    )
    await adapter.queueMessage(id, { text: 'See these', images: images })
    expect((server().sent('thread/queue/add')[0]!['params'] as Json)['input']).toEqual([...local, { type: 'text', text: 'See these', text_elements: [] }])
  })
})
