import { McpProgress } from '../../../src/main/providers/mcpProgress'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CODEX_APP_SERVER_ARGS, CODEX_FAST_DECLINED, CODEX_FOLDERS_LATE, CODEX_FOLDERS_NOT_APPLIED, CodexAdapter, NO_SKILL_ROOTS, codexPermissions, QueueUnavailableError, timeoutMessage, uuidV7 } from '../../../src/main/providers/codex/adapter'
import { CODEX_COMMANDS, slashMentions, type SlashCall } from '../../../src/shared/commands'
import { mentioned, type UserMessage } from '../../../src/shared/attachments'
import { RequestGoneError, StoppedBeforeSendError, WriterHeldError } from '../../../src/main/providers/types'
import type { RelayAnswer, RelayGate } from '../../../src/main/providers/codex/terminalRelay'
import type { NormalizedEvent, RunConfig } from '../../../src/main/providers/types'
import { FakeAppServer, HOLD, loadFixture, noSkills, Reject, serveThreadHistory } from './fakeAppServer'
import { msg } from '../helpers'
import { openDb } from '../../../src/main/store/db'
import { appendEvent, createRun, finalAnswerSince } from '../../../src/main/store/runs'
import { setSetting } from '../../../src/main/store/settings'
import { codexTrackerGuidance, DEFAULT_TRACKER_GUIDANCE, QUEUED_TRACKER_GUIDANCE } from '../../../src/main/tickets/policy'
import { CALL_LIMIT_S, sessionToolsServer } from '../../../src/main/sessionTools/launch'
import { setDiscovered } from '../../../src/shared/models'
import { useTempOrbitHome } from '../../processes'
import { keychainReadArgs } from '../../../src/main/openrouter/keychain'
import { OPENROUTER_NO_KEY, openRouterRoute, type ResolveRoute } from '../../../src/main/openrouter/route'
import { describePending } from '../../../src/shared/pendingPrompt'

useTempOrbitHome()

type Json = Record<string, unknown>

function expectedTicketContext(guidance: string) {
  const text = `<orbit_context>\nOrbit ticket workflow\n\n${guidance}\n</orbit_context>`
  return {
    type: 'text', text,
    text_elements: [{ byteRange: { start: 0, end: Buffer.byteLength(text) }, placeholder: 'Orbit ticket workflow' }],
  }
}
const ticketContext = expectedTicketContext(DEFAULT_TRACKER_GUIDANCE)
const queuedContext = expectedTicketContext(QUEUED_TRACKER_GUIDANCE)

const cfg = (over: Partial<RunConfig> = {}): RunConfig => ({
  runId: 'run-1',
  folder: '/tmp/orbit-test-folder',
  model: 'gpt-6.1-terra',
  permissionProfile: 'auto',
  ...over,
})

/** A UUIDv7, the client message id Orbit sends with each prompt and queued message. */
const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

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
  const adapter = new CodexAdapter({ injectSkills: noSkills,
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
  it('routes live MCP status to one active item and drops stale, duplicate and interrupted updates', async () => {
    const changed = vi.fn()
    const mcpProgress = new McpProgress(changed)
    const { adapter, server, types, waitFor } = setup('simple', { holdAfter: m => m['method'] === 'turn/started' }, undefined, { mcpProgress })
    await adapter.start(cfg(), msg('Check the queue'))
    server().handlers.set('turn/interrupt', () => ({}))
    await waitFor(() => types().includes('turn.started'))
    const threadId = fixtureThreadId('simple')
    const turnId = fixtureTurnId('simple')
    const item = { id: 'a', type: 'mcpToolCall', server: 'demo', tool: 'scan', status: 'inProgress' }
    const send = (method: string, fields: Json) => server().emitLine({ method, params: { threadId, turnId, ...fields } })
    const update = (message: string, fields: Json = {}) => send('item/mcpToolCall/progress', { itemId: 'a', message, ...fields })
    update('No start yet')
    send('item/started', { item })
    update('Unknown', { itemId: 'b' })
    update('Other thread', { threadId: 'other' })
    update('Other turn', { turnId: 'other' })
    update('Scanning')
    update('Scanning')
    update('Halfway')
    await waitFor(() => mcpProgress.current('run-1')?.summary === 'Halfway')
    expect(changed).toHaveBeenCalledTimes(2)
    expect(types().filter(t => t === 'tool.started')).toHaveLength(1)
    send('item/completed', { item: { ...item, status: 'completed' } })
    update('Too late')
    send('item/started', { item: { ...item, id: 'b' } })
    update('A second call', { itemId: 'b' })
    await waitFor(() => changed.mock.calls.length >= 4)
    expect(mcpProgress.current('run-1')).toEqual({ name: 'demo.scan', summary: 'A second call' })
    await adapter.stop('run-1')
    expect(mcpProgress.current('run-1')).toBeNull()
    expect(changed).toHaveBeenCalledTimes(5)
  })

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
    expect(turnStart['input']).toEqual([{ type: 'text', text: 'Reply with exactly: ORBIT-CODEX-OK', text_elements: [] }, ticketContext])
    // Reasoning items carry a readable summary, for the thread's live headline.
    expect(turnStart['summary']).toBe('auto')
    expect(turnStart['approvalsReviewer']).toBe('auto_review')
  })

  it('emits a clean completed answer when the app-server streams a memory footer', async () => {
    const { adapter, server, events, types, waitFor } = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' })
    await adapter.start(cfg(), msg('Check the release plan'))
    await waitFor(() => types().includes('turn.started'))
    const threadId = fixtureThreadId('simple')
    const turnId = fixtureTurnId('simple')
    const itemId = 'synthetic-answer'
    const answer = '**Done.**'
    const chunks = [`${answer}<oai-mem-`, 'citation><citation_entries></citation_entries><rollout_ids></rollout_ids></oai-mem-citation>']
    for (const delta of chunks) server().emitLine({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId, delta } })
    server().emitLine({ method: 'item/completed', params: {
      threadId, turnId, item: { type: 'agentMessage', id: itemId, text: chunks.join(''), phase: 'final_answer' },
    } })
    await waitFor(() => types().includes('message'))
    expect(events.filter(({ e }) => e.type === 'message')).toEqual([
      { runId: 'run-1', e: { type: 'message', role: 'assistant', text: answer, final: true, itemId } },
    ])
  })

  const memoryFooter = '<oai-mem-citation><citation_entries></citation_entries><rollout_ids>00000001-0000-7000-8000-000000000008</rollout_ids></oai-mem-citation>'
  const finalItem = (id: string, text: string) => ({ type: 'agentMessage', id, text, phase: 'final_answer' })

  it('keeps the latest stored live answer when a footer-only final follows it', async () => {
    const { adapter, server, types, waitFor } = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' })
    using db = openDb(':memory:')
    const run = createRun(db, { instruction: 'Check the release plan', provider: 'codex', model: 'gpt-6.1-terra', effort: null, folder: '/tmp', permissionProfile: 'auto' })
    adapter.onEvent((_runId, event) => appendEvent(db, run.id, event))
    await adapter.start(cfg({ runId: run.id }), msg('Check the release plan'))
    await waitFor(() => types().includes('turn.started'))
    const threadId = fixtureThreadId('simple')
    const turnId = fixtureTurnId('simple')
    for (const item of [finalItem('answer', 'Done.'), finalItem('footer', memoryFooter), {
      ...finalItem('split-footer', ''), memoryCitation: { entries: [], threadIds: ['00000001-0000-7000-8000-000000000008'] },
    }]) {
      server().emitLine({ method: 'item/completed', params: { threadId, turnId, item } })
    }
    server().emitLine({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } })
    await waitFor(() => types().includes('turn.completed'))
    expect(types()).toEqual(['run.started', 'turn.started', 'message', 'turn.completed'])
    expect(finalAnswerSince(db, run.id, 0)).toBe('Done.')
  })

  it('normalizes historical finals and skips a trailing footer-only item without losing the real answer', async () => {
    const threadId = fixtureThreadId('simple')
    const { adapter } = setup('simple', {}, (server) => serveThreadHistory(server, () => ({ thread: {
      id: threadId, status: { type: 'idle' }, createdAt: 1, updatedAt: 3,
      turns: [
        { id: 'answered', status: 'completed', startedAt: 1, completedAt: 2, items: [finalItem('a', `Done.${memoryFooter}`), finalItem('f', memoryFooter)] },
        { id: 'metadata-only', status: 'completed', startedAt: 2, completedAt: 3, items: [finalItem('f2', memoryFooter)] },
      ],
    } })))
    expect((await adapter.readHistory(threadId))?.turns.map((turn) => turn.assistantFinal)).toEqual(['Done.', null])
  })

  it('keeps the ticket policy out of recovered requests, including delegated and image-only turns', async () => {
    const threadId = fixtureThreadId('simple')
    const quoted = 'Explain this policy.\n' + ticketContext.text
    const delegated = 'Build it\n\n<orbit_context>\nOrbit delegation for this request\n\nPlan\n</orbit_context>'
    const prompts = [
      [{ type: 'text', text: delegated }, ticketContext],
      [{ type: 'localImage', path: '/tmp/example.png' }, ticketContext],
      [{ type: 'text', text: quoted }],
      [{ type: 'localImage', path: '/tmp/example.png' }, { type: 'text', text: ticketContext.text, text_elements: [] }],
    ]
    const { adapter } = setup('simple', {}, (server) => serveThreadHistory(server, () => ({ thread: {
      id: threadId, status: { type: 'idle' }, createdAt: 1, updatedAt: 3,
      turns: prompts.map((content, i) => ({
        id: String(i), status: 'completed', startedAt: 1, completedAt: 2, items: [{ type: 'userMessage', content }, finalItem('a', 'Done.')],
      })),
    } })))
    expect((await adapter.readHistory(threadId))?.turns.map((turn) => turn.userText)).toEqual(['Build it', '', quoted, ticketContext.text])
  })

  it('leaves manual review, full access and tool-free work without the automatic ticket context', async () => {
    for (const [config, env] of [[cfg(), { ORBIT_FORCE_PROMPTS: '1' }], [cfg({ permissionProfile: 'full' }), {}], [cfg({ tools: 'none' }), {}]] as const) {
      const { adapter, server } = setup('simple', {}, (s) => s.handlers.set('mcpServerStatus/list', () => ({ data: [] })), { env })
      await adapter.start(config, msg('hi'))
      expect((server().sent('turn/start')[0]!['params'] as Json)['input']).toEqual([{ type: 'text', text: 'hi', text_elements: [] }])
    }
  })

  it('passes a preassigned prompt ID through to Codex when starting a guarded turn', async () => {
    const { adapter, server } = setup('simple')
    const requestId = uuidV7()
    await adapter.start(cfg(), { ...msg('Review a synthetic release'), requestId, beforeWrite: vi.fn() })
    expect(server().sent('turn/start')[0]!['params']).toMatchObject({ clientUserMessageId: requestId })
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

  it('rejects a command grant Codex did not offer and sends cancel when that is the only negative decision', async () => {
    const { adapter, server, waitFor, types } = setup('approval')
    await adapter.start(cfg(), msg('run the command'))
    await waitFor(() => types().includes('request.opened'))
    const key = fixtureRequestKey('approval')
    await expect(adapter.answer('run-1', key, { kind: 'approval', decision: 'acceptForSession' })).rejects.toThrow('did not offer')
    expect(server().responsesTo(0)).toEqual([])
    await adapter.answer('run-1', key, { kind: 'approval', decision: 'decline' })
    expect(server().responsesTo(0)[0]?.['result']).toEqual({ decision: 'cancel' })
  })

  it('applies only the command prefix offered on this delivery', async () => {
    const { adapter, server, events, waitFor } = setup('approval')
    await adapter.start(cfg(), msg('run the command'))
    const opened = () => events.flatMap(({ e }) => e.type === 'request.opened' ? [e] : [])[0]
    await waitFor(() => !!opened())
    const { always, params } = opened()!.prompt as { always: { generation: string; scope: string }; params: { availableDecisions: unknown[] } }
    expect(always.scope).toContain('Commands starting with ["/bin/zsh","-lc",')
    const id = fixtureRequestKey('approval')
    await expect(adapter.answer('run-1', id, { kind: 'approval', decision: 'acceptAlways', generation: 'old' })).rejects.toThrow('changed')
    expect(server().responsesTo(0)).toEqual([])
    await adapter.answer('run-1', id, { kind: 'approval', decision: 'acceptAlways', generation: always.generation })
    expect(server().responsesTo(0)[0]?.result).toEqual({ decision: params.availableDecisions[1] })
  })

  it.each(['session', 'always'] as const)('returns just the chosen %s mode for Computer Use', async mode => {
    const { adapter, server, events, waitFor } = setup('simple', { holdAfter: m => m.method === 'turn/started' })
    await adapter.start(cfg(), msg('Inspect the editor'))
    server().emitLine({ id: 48, method: 'mcpServer/elicitation/request', params: {
      threadId: fixtureThreadId('simple'), turnId: fixtureTurnId('simple'),
      mode: 'form', serverName: 'demo', requestedSchema: { type: 'object', properties: {} },
      message: 'Use Editor?', _meta: { codex_approval_kind: 'mcp_tool_call', connector_name: 'Computer Use',
        tool_name: 'get_app_state', persist: ['session', 'always'], tool_params_display: [{ display_name: 'App', value: 'Editor' }] },
    } })
    const opened = () => events.flatMap(({ e }) => e.type === 'request.opened' ? [e] : [])[0]
    await waitFor(() => !!opened())
    const { providerRequestId } = opened()!
    const scope = 'Computer Use may take other actions in Editor'
    expect(describePending(opened()!)).toMatchObject({ sessionScope: scope, always: { scope, generation: providerRequestId } })
    await adapter.answer('run-1', providerRequestId, mode === 'always'
      ? { kind: 'approval', decision: 'acceptAlways', generation: providerRequestId }
      : { kind: 'approval', decision: 'acceptForSession' })
    expect(server().responsesTo(48)[0]?.result).toEqual({ action: 'accept', content: null, _meta: { persist: mode } })
  })

  it('records only a delivered explicit connector decline with a structured tracker operation', async () => {
    const trackerRefused = vi.fn()
    const { adapter, server, waitFor, events } = setup('simple', { holdAfter: m => m['method'] === 'turn/started' }, undefined, { trackerRefused })
    await adapter.start(cfg(), msg('Check project'))
    const params = {
      threadId: fixtureThreadId('simple'), turnId: fixtureTurnId('simple'), mode: 'form', serverName: 'codex_apps',
      requestedSchema: { type: 'object', properties: {} }, message: 'Save project?',
      _meta: { codex_approval_kind: 'mcp_tool_call', connector_name: 'Linear', tool_name: 'CreateProject' },
    }
    server().emitLine({ id: 55, method: 'mcpServer/elicitation/request', params })
    const opened = () => events.flatMap(({ e }) => e.type === 'request.opened' ? [e] : [])
    await waitFor(() => opened().length === 1)
    expect(trackerRefused).not.toHaveBeenCalled()
    await adapter.answer('run-1', opened()[0]!.providerRequestId, { kind: 'approval', decision: 'decline' })
    server().emitLine({ id: 56, method: 'mcpServer/elicitation/request', params: {
      ...params, _meta: { ...params._meta, connector_name: 'GitHub', tool_name: 'add_comment_to_pending_review' },
    } })
    await waitFor(() => opened().length === 2)
    await adapter.answer('run-1', opened()[1]!.providerRequestId, { kind: 'approval', decision: 'decline' })
    expect(server().responsesTo(56)[0]?.['result']).toMatchObject({ action: 'decline' })
    for (const [id, input] of [[57, { title: 'Example' }], [58, { id: 'EXAMPLE-2' }]] as const) {
      const count = opened().length
      server().emitLine({ id, method: 'mcpServer/elicitation/request', params: {
        ...params, _meta: { ...params._meta, tool_name: 'linear_save_issue', tool_params: input },
      } })
      await waitFor(() => opened().length === count + 1)
      await adapter.answer('run-1', opened().at(-1)!.providerRequestId, { kind: 'approval', decision: 'decline' })
    }
    expect(trackerRefused.mock.calls).toEqual([
      [params.threadId, 'project creation'], [params.threadId, 'ticket creation'], [params.threadId, 'ticket change'],
    ])
  })

  it.each(['auto', 'forced'] as const)('opens separate one-time connector approvals (%s)', async (mode) => {
    const env = mode === 'forced' ? { ORBIT_FORCE_PROMPTS: '1' } : {}
    const { adapter, server, waitFor, events } = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' }, undefined, { env })
    await adapter.start(cfg(), msg('Update the demo tickets'))
    const params = {
      threadId: fixtureThreadId('simple'), turnId: fixtureTurnId('simple'),
      mode: 'form', serverName: 'codex_apps', requestedSchema: { type: 'object', properties: {} },
      message: 'Update demo ticket?',
      _meta: { codex_approval_kind: 'mcp_tool_call', connector_name: 'Demo Tickets', tool_title: 'Update ticket',
        persist: 'always', connected_account_email: 'private@example.invalid', tool_params: { secret: 'private-value' },
        tool_params_display: [
          { name: 'name', value: 'Sample', display_name: 'Ticket name' },
          { name: 'accessToken', value: 'opaque-private-value', display_name: 'Access' },
          { name: 'note', value: 'Authoriz\u200bation: Bearer secret-note-token', display_name: 'Note' },
          { name: 'options', value: { credentials: 'nested-secret' }, display_name: 'Options' },
          { name: 'description', value: 'x'.repeat(400) },
          { name: 'missing', display_name: 'Missing' },
          { value: 'row with no label' },
        ] },
    }
    const method = 'mcpServer/elicitation/request'
    server().emitLine({ id: 44, method, params })
    server().emitLine({ id: 45, method, params })
    const opened = () => events.flatMap(({ e }) => e.type === 'request.opened' ? [e] : [])
    await waitFor(() => opened().length === 2)
    const [allow, deny] = opened()
    expect(allow!.providerRequestId).not.toBe(deny!.providerRequestId)
    for (const e of opened()) {
      expect(e.kind).toBe('approval')
      const details = [
        { label: 'Ticket name', code: 'Sample' },
        { label: 'Access', code: '[redacted]' },
        { label: 'Note', code: '[redacted]' },
        { label: 'Options', code: '[structured value omitted]' },
        { label: 'description', code: 'x'.repeat(239) + '…' },
        { label: 'Missing', code: '[value unavailable]' },
        { label: 'Some action details were omitted.' },
      ]
      expect(e.prompt).toEqual({ always: { scope: 'Future calls to Update ticket on Demo Tickets may use different inputs', generation: e.providerRequestId },
        connector: { connector: 'Demo Tickets', tool: 'Update ticket', message: 'Update demo ticket?', details } })
      expect(describePending(e)).toMatchObject({
        title: 'Allow Demo Tickets to run a tool', sessionScope: null, details: [{ label: 'Tool', code: 'Update ticket' }, ...details],
      })
    }
    expect(server().responsesTo(44)).toEqual([])
    await expect(adapter.answer('run-1', allow!.providerRequestId, { kind: 'approval', decision: 'acceptForSession' })).rejects.toThrow('did not offer')
    await adapter.answer('run-1', allow!.providerRequestId, { kind: 'approval', decision: 'accept' })
    expect(server().responsesTo(44)[0]?.['result']).toEqual({ action: 'accept', content: {}, _meta: null })
    server().emitLine({ method: 'serverRequest/resolved', params: { threadId: params.threadId, requestId: 44 } })
    await waitFor(() => events.some(({ e }) => e.type === 'request.closed' && e.providerRequestId === allow!.providerRequestId))
    await adapter.answer('run-1', deny!.providerRequestId, { kind: 'approval', decision: 'decline' })
    expect(server().responsesTo(45)[0]?.['result']).toEqual({ action: 'decline', content: null, _meta: null })
    server().emitLine({ id: 46, method, params: { ...params, requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean' } } } } })
    await waitFor(() => server().responsesTo(46).length === 1)
    expect(server().responsesTo(46)[0]?.['result']).toEqual({ action: 'decline', content: null, _meta: null })
    expect(opened()).toHaveLength(2)
    server().emitLine({ id: 44, method, params: { ...params, _meta: { codex_approval_kind: 'mcp_tool_call' } } })
    await waitFor(() => opened().length === 3)
    const fresh = opened()[2]!
    await expect(adapter.answer('run-1', fresh.providerRequestId, { kind: 'approval', decision: 'acceptAlways', generation: fresh.providerRequestId })).rejects.toThrow('did not offer')
    expect(fresh.providerRequestId).not.toBe(allow!.providerRequestId)
    expect(describePending(fresh)).toMatchObject({ details: [{ label: 'Codex provided no action details.' }] })
    await expect(adapter.answer('run-1', allow!.providerRequestId, { kind: 'approval', decision: 'decline' })).rejects.toThrow('No open Codex request')
    expect(server().responsesTo(44)).toHaveLength(1)
  })

  it.each(['auto', 'forced'] as const)('uses the approval card for the connector question fallback (%s)', async (mode) => {
    const env = mode === 'forced' ? { ORBIT_FORCE_PROMPTS: '1' } : {}
    const { adapter, server, waitFor, events } = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' }, undefined, { env })
    await adapter.start(cfg(), msg('Update the demo ticket'))
    const id = 'mcp_tool_call_approval_demo'
    const question = { id, question: 'Allow Demo Tickets to update the ticket?' }
    const sendQuestion = (rpcId: number, labels: string[]) => server().emitLine({
      id: rpcId, method: 'item/tool/requestUserInput',
      params: { threadId: fixtureThreadId('simple'), turnId: fixtureTurnId('simple'), itemId: 'call-demo',
        questions: [{ ...question, options: labels.map((label) => ({ label })) }] },
    })
    sendQuestion(48, ['Allow', 'Cancel'])
    const opened = () => events.find(({ e }) => e.type === 'request.opened')?.e as Extract<NormalizedEvent, { type: 'request.opened' }>
    await waitFor(() => !!opened())
    expect(opened()).toMatchObject({ kind: 'approval', prompt: { connector: { message: 'Allow Demo Tickets to update the ticket?' } } })
    await adapter.answer('run-1', opened().providerRequestId, { kind: 'approval', decision: 'decline' })
    expect(server().responsesTo(48)[0]?.['result']).toEqual({ answers: { [id]: { answers: ['Cancel'] } } })
    sendQuestion(50, ['Allow', 'Allow for this session', 'Cancel'])
    const latest = () => events.flatMap(({ e }) => e.type === 'request.opened' ? [e] : [])[1]
    await waitFor(() => !!latest())
    await adapter.answer('run-1', latest()!.providerRequestId, { kind: 'approval', decision: 'acceptForSession' })
    expect(server().responsesTo(50)[0]?.result).toEqual({ answers: { [id]: { answers: ['Allow for this session'] } } })
    sendQuestion(49, ['Allow for this session', 'Cancel'])
    expect(server().responsesTo(49)[0]?.['error']).toMatchObject({ message: 'Orbit could not identify a one-time connector approval decision' })
  })

  it('reports completed automatic reviews with their reason and no approval controls', async () => {
    const { adapter, server, waitFor, events, types } = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' })
    await adapter.start(cfg(), msg('Update the demo ticket'))
    const params = { threadId: fixtureThreadId('simple'), turnId: fixtureTurnId('simple'), reviewId: 'review-demo',
      review: { status: 'denied', rationale: 'This would modify a shared ticket. Password: do-not-show this was provided.' },
      action: { type: 'mcpToolCall', connectorName: 'Demo Tickets', toolTitle: 'Update ticket', arguments: { secret: 'private-value' } } }
    server().emitLine({ method: 'item/autoApprovalReview/started', params })
    server().emitLine({ method: 'item/autoApprovalReview/completed', params })
    await waitFor(() => types().includes('notice'))
    expect(events.filter(({ e }) => e.type === 'notice')).toEqual([{ runId: 'run-1', e: {
      type: 'notice', message: 'Codex automatic review denied the tool Update ticket in Demo Tickets. This would modify a shared ticket. [redacted] this was provided.',
    } }])
    expect(types()).not.toContain('request.opened')
    expect(server().received.filter((m) => 'result' in m)).toEqual([])
    server().handlers.set('turn/interrupt', () => ({}))
    await adapter.interrupt('run-1')
    const completed = 'item/autoApprovalReview/completed'
    server().emitLine({ method: completed, params: { ...params, threadId: 'other-thread', review: { status: 'aborted' } } })
    server().emitLine({ method: completed, params })
    server().emitLine({ method: completed, params: { ...params, review: { status: 'aborted', rationale: 'Stopped by user.' },
      action: { type: 'mcpToolCall', server: 'demo_tickets', toolName: 'update_ticket' } } })
    await waitFor(() => events.filter(({ e }) => e.type === 'notice').length === 2)
    expect(events.filter(({ e }) => e.type === 'notice').at(-1)?.e).toEqual({
      type: 'notice', message: 'Codex automatic review was canceled while reviewing the tool update_ticket in demo_tickets. Stopped by user.',
    })
  })

  it('refreshes tracker guidance on each turn and reports a structured tracker refusal', async () => {
    using db = openDb(':memory:')
    setSetting(db, 'tickets.completion', 'verified')
    const trackerRefused = vi.fn()
    const { adapter, server, waitFor, types } = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' }, undefined, {
      trackerGuidance: (id, runId) => codexTrackerGuidance(db, id, runId), trackerRefused,
    })
    await adapter.start(cfg(), msg('Complete the demo ticket'))
    const read = (method: string) => (server().sent(method)[0]?.params as { input: { text?: string }[] }).input.at(-1)?.text
    expect(read('turn/start')).toContain('close only tickets associated with this work')
    await waitFor(() => types().includes('turn.started'))
    server().handlers.set('turn/steer', (params) => ({ turnId: params.expectedTurnId }))
    const call = adapter.call.bind(adapter)
    vi.spyOn(adapter, 'call').mockImplementation(async (method, params, beforeRequest) => {
      if (method === 'turn/steer') setSetting(db, 'tickets.mode', 'off')
      return call(method, params, beforeRequest)
    })
    await adapter.send('run-1', msg('Check first'))
    expect(read('turn/steer')).toContain('Routine ticket writes are off.')
    server().emitLine({ method: 'item/autoApprovalReview/completed', params: {
      threadId: fixtureThreadId('simple'), turnId: fixtureTurnId('simple'), reviewId: 'tracker-review',
      review: { status: 'denied' }, action: { type: 'mcpToolCall', server: 'linear', toolName: 'create_comment' },
    } })
    await waitFor(() => trackerRefused.mock.calls.length === 1)
    expect(trackerRefused).toHaveBeenCalledWith(fixtureThreadId('simple'), 'comment')
    for (const status of ['aborted', 'timedOut', 'approved', 'denied']) {
      server().emitLine({ method: 'item/autoApprovalReview/completed', params: {
        threadId: fixtureThreadId('simple'), turnId: fixtureTurnId('simple'), reviewId: 'project-' + status,
        review: { status }, action: { type: 'mcpToolCall', server: 'codex_apps', connectorName: 'Linear', toolName: 'UpdateProject' },
      } })
    }
    await waitFor(() => trackerRefused.mock.calls.length === 2)
    expect(trackerRefused).toHaveBeenLastCalledWith(fixtureThreadId('simple'), 'project change')
  })

  it('keeps tracker destinations out of tool-less prompts', async () => {
    const trackerGuidance = vi.fn(() => 'Example private tracker')
    const { adapter, server } = setup('simple', {}, (s) => {
      s.handlers.set('mcpServerStatus/list', () => ({ data: [] }))
    }, { trackerGuidance })
    await adapter.start(cfg({ tools: 'none' }), msg('Summarize the supplied text'))
    expect(trackerGuidance).not.toHaveBeenCalled()
    expect(server().sent('turn/start')[0]?.params).toMatchObject({
      input: [{ type: 'text', text: 'Summarize the supplied text', text_elements: [] }],
    })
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
      input: [{ type: 'text', text: 'also this', text_elements: [] }, ticketContext],
      clientUserMessageId: expect.stringMatching(V7),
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

  describe('prompts typed in the Codex terminal', () => {
    /** A running turn of Orbit's on a thread the Codex TUI in Orbit's terminal joined, and a way to post a prompt into it. */
    async function joinedTurn(joined = true, extra: Partial<ConstructorParameters<typeof CodexAdapter>[0]> = {}) {
      const t = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' }, undefined, extra)
      await t.adapter.start(cfg(), msg('hi'))
      await t.waitFor(() => t.types().includes('turn.started'))
      const threadId = fixtureThreadId('simple')
      const turnId = fixtureTurnId('simple')
      // terminalLaunch needs a real app-server; a stand-in's thread is marked joined as it would mark it.
      if (joined) (t.adapter as unknown as { terminalThreads: Map<string, number> }).terminalThreads.set(threadId, 1)
      let n = 0
      const prompt = (text: string, clientId: string | null, turn = turnId) =>
        t.server().emitLine({
          method: 'item/started',
          params: { threadId, turnId: turn, item: { type: 'userMessage', id: `u${++n}`, clientId, content: [{ type: 'text', text, text_elements: [] }] } },
        })
      const userTexts = () => t.events.flatMap((x) => (x.e.type === 'message' && x.e.role === 'user' ? [x.e.text] : []))
      const sentIds = () => (t.adapter as unknown as { sessions: Map<string, { sentIds: Map<string, string> }> }).sessions.get('run-1')!.sentIds
      /** The client message id of Orbit's first call of `method`. */
      const idSent = (method: string) => (t.server().sent(method)[0]!['params'] as Json)['clientUserMessageId'] as string
      return { ...t, threadId, turnId, prompt, userTexts, sentIds, idSent }
    }

    it("logs a prompt typed into Orbit's own running turn, and none of Orbit's own prompts", async () => {
      const { adapter, server, prompt, userTexts, sentIds, idSent, waitFor } = await joinedTurn()
      const startId = idSent('turn/start')
      expect(startId).toMatch(V7)
      server().handlers.set('turn/steer', (p) => ({ turnId: p['expectedTurnId'] }))
      await adapter.send('run-1', msg('also this'))
      const steerId = idSent('turn/steer')
      expect(steerId).toMatch(V7)
      expect(steerId).not.toBe(startId)

      // Codex sends each prompt's item after answering its call (seen live on codex 0.173): Orbit's two carry its ids.
      prompt('hi', startId)
      prompt('also this', steerId)
      prompt('typed in the terminal', null)
      prompt('typed again', 'tui-own-id')
      await waitFor(() => userTexts().length === 2)
      expect(userTexts()).toEqual(['typed in the terminal', 'typed again'])
      // Each of Orbit's ids is spent once its prompt arrives.
      expect(sentIds().size).toBe(0)
      server().release()
    })

    it('logs a prompt typed in a turn the terminal started, even while a steer of Orbit is on its way', async () => {
      const { adapter, server, prompt, userTexts, waitFor } = await joinedTurn()
      let answer!: () => void
      server().handlers.set('turn/steer', (p, id) => {
        answer = () => server().emitLine({ id, result: { turnId: p['expectedTurnId'] } })
        return HOLD
      })
      const steering = adapter.send('run-1', msg('from orbit'))
      await waitFor(() => server().sent('turn/steer').length === 1)
      prompt('typed meanwhile', null, 'turn-of-the-tui')
      await waitFor(() => userTexts().length === 1)
      expect(userTexts()).toEqual(['typed meanwhile'])
      answer()
      await steering
      server().release()
    })

    it('a prompt Codex refused leaves no id behind', async () => {
      const { adapter, server, sentIds, idSent } = await joinedTurn()
      server().handlers.set('turn/steer', () => new Reject('no active turn to steer'))
      await expect(adapter.send('run-1', msg('refused'))).rejects.toThrow()
      // Only the start's id waits for its prompt; the refused steer's is gone.
      expect([...sentIds().keys()]).toEqual([idSent('turn/start')])
      server().release()
    })

    it('a steer that timed out keeps its id: when it lands late, it is still known as Orbit’s', async () => {
      const { adapter, server, prompt, userTexts, sentIds, idSent, waitFor } = await joinedTurn(true, { callTimeoutMs: 50, landingTimeoutMs: 50 })
      server().handlers.set('turn/steer', () => HOLD)
      await expect(adapter.send('run-1', msg('slow'))).rejects.toThrow()
      const steerId = idSent('turn/steer')
      expect(sentIds().has(steerId)).toBe(true)
      prompt('slow', steerId)
      prompt('typed in the terminal', null)
      await waitFor(() => userTexts().length === 1)
      expect(userTexts()).toEqual(['typed in the terminal'])
      expect(sentIds().has(steerId)).toBe(false)
      server().release()
    })

    it('a Codex that echoes no id: Orbit’s prompts are known by their text, a different prompt is still the terminal’s', async () => {
      const { adapter, server, prompt, userTexts, sentIds, waitFor } = await joinedTurn()
      server().handlers.set('turn/steer', (p) => ({ turnId: p['expectedTurnId'] }))
      await adapter.send('run-1', msg('also this'))
      prompt('hi', null)
      prompt('also this', 'an-id-orbit-never-sent')
      prompt('typed in the terminal', null)
      await waitFor(() => userTexts().length === 1)
      expect(userTexts()).toEqual(['typed in the terminal'])
      expect(sentIds().size).toBe(0)
      server().release()
    })

    it('once the last terminal on the thread ends, a prompt Orbit did not send is no longer logged as typed there', async () => {
      const { adapter, prompt, userTexts, server, types, threadId, turnId, waitFor } = await joinedTurn()
      // A second terminal on the thread (one opened again before the first one's end arrived).
      ;(adapter as unknown as { terminalThreads: Map<string, number> }).terminalThreads.set(threadId, 2)
      adapter.terminalEnded(threadId)
      prompt('first', null)
      await waitFor(() => userTexts().length === 1)
      adapter.terminalEnded(threadId)
      prompt('second', null)
      server().emitLine({
        method: 'item/started',
        params: { threadId, turnId, item: { type: 'fileChange', id: 'fc1', changes: [], status: 'inProgress' } },
      })
      await waitFor(() => types().includes('tool.started'))
      expect(userTexts()).toEqual(['first'])
      server().release()
    })

    it('a thread no terminal joined logs no prompt it did not send, and still spends the ids of its own', async () => {
      const { server, prompt, userTexts, sentIds, idSent, threadId, turnId, types, waitFor } = await joinedTurn(false)
      prompt('hi', idSent('turn/start'))
      prompt('from another client', null)
      prompt('also', 'someone-else')
      // A tool item after them, which is emitted: lines are handled in order, so the prompts were handled first.
      server().emitLine({
        method: 'item/started',
        params: { threadId, turnId, item: { type: 'fileChange', id: 'fc1', changes: [], status: 'inProgress' } },
      })
      await waitFor(() => types().includes('tool.started'))
      expect(userTexts()).toEqual([])
      expect(sentIds().size).toBe(0)
      server().release()
    })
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
      approvalsReviewer: 'auto_review',
      sandbox: 'workspace-write',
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
    expect(params).toEqual({ threadId: id, input: [{ type: 'text', text: 'Also the tests', text_elements: [] }, queuedContext], clientUserMessageId: clientId })
    expect(clientId).toMatch(V7)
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
    expect(resumed.adapter.reportedFast('run-standard')).toBe(true)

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

  it('setModel names the new model on the live thread and on every turn/start from the next; with no session it is a no-op', async () => {
    const { adapter, server, types, waitFor } = setup('simple')
    await adapter.start(cfg({ model: 'gpt-6.2-sol', effort: 'medium' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    let n = 1
    server().handlers.set('turn/start', () => ({ turn: { id: `turn-${++n}`, items: [], status: 'inProgress', error: null } }))
    server().handlers.set('thread/settings/update', () => ({}))
    const models = () => server().sent('turn/start').map((m) => (m['params'] as Json)['model'])
    // Before any switch the thread runs the model it was started on, which turn/start does not repeat.
    expect(models()).toEqual([undefined])
    await adapter.setModel('run-1', 'gpt-6.2-astra')
    expect(server().sent('thread/settings/update').map((m) => m['params'])).toEqual([{ threadId: fixtureThreadId('simple'), model: 'gpt-6.2-astra' }])
    await adapter.send('run-1', msg('second'))
    await adapter.interrupt('run-1').catch(() => {})
    await adapter.send('run-1', msg('third'))
    expect(models()).toEqual([undefined, 'gpt-6.2-astra', 'gpt-6.2-astra'])
    // Its effort still rides along.
    expect(server().sent('turn/start').map((m) => (m['params'] as Json)['effort'])).toEqual(['medium', 'medium', 'medium'])
    await adapter.setModel('nope', 'gpt-6.1-terra')
    expect(server().sent('thread/settings/update')).toHaveLength(1)
  })

  it('setEffort(null) names no effort from the next turn, the thread keeping its own level, and never asks model/list', async () => {
    const { adapter, server, types, waitFor } = setup('simple')
    await adapter.start(cfg({ model: 'gpt-6.2-sol', effort: 'ultra' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    let n = 1
    server().handlers.set('turn/start', () => ({ turn: { id: `turn-${++n}`, items: [], status: 'inProgress', error: null } }))
    server().handlers.set('thread/settings/update', () => ({}))
    await adapter.setModel('run-1', 'gpt-6-luna')
    await adapter.setEffort('run-1', null)
    // thread/settings/update has no way to name none: only the model is told.
    expect(server().sent('thread/settings/update').map((m) => m['params'])).toEqual([{ threadId: fixtureThreadId('simple'), model: 'gpt-6-luna' }])
    await adapter.send('run-1', msg('second'))
    expect(server().sent('turn/start').map((m) => (m['params'] as Json)['effort'])).toEqual(['ultra', undefined])
    // With no session, a no-op.
    await adapter.setEffort('nope', null)
    expect(server().sent('model/list')).toEqual([])
  })

  it('checks permission immediately before each live settings write', async () => {
    const { adapter, server, types, waitFor } = setup('simple')
    await adapter.start(cfg({ model: 'gpt-6.2-sol', effort: 'medium' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    const revoked = () => { throw new Error('Revoked') }
    await expect(adapter.setModel('run-1', 'gpt-6.2-astra', revoked)).rejects.toThrow('Revoked')
    await expect(adapter.setEffort('run-1', 'high', revoked)).rejects.toThrow('Revoked')
    expect(server().sent('thread/settings/update')).toEqual([])
  })

  it('a model the thread refuses rejects, and the next turn names none', async () => {
    const { adapter, server, types, waitFor } = setup('simple')
    await adapter.start(cfg({ model: 'gpt-6.2-sol' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    server().handlers.set('thread/settings/update', () => new Reject('model not available', -32602))
    await expect(adapter.setModel('run-1', 'gpt-6.1-terra')).rejects.toThrow('model not available')
    server().handlers.set('turn/start', () => ({ turn: { id: 'turn-2', items: [], status: 'inProgress', error: null } }))
    await adapter.send('run-1', msg('second'))
    expect(server().sent('turn/start').map((m) => (m['params'] as Json)['model'])).toEqual([undefined, undefined])
  })

  it('withholds a guarded turn if its captured effort changes before the write', async () => {
    const { adapter, server, types, waitFor } = setup('simple')
    await adapter.start(cfg({ effort: 'high' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    server().handlers.set('thread/settings/update', () => ({}))
    await adapter.setEffort('run-1', 'low')
    const call = adapter.call.bind(adapter)
    vi.spyOn(adapter, 'call').mockImplementation(async (method, params, beforeRequest) => {
      if (method === 'turn/start') await adapter.setEffort('run-1', 'high')
      return call(method, params, beforeRequest)
    })
    const beforeWrite = vi.fn()
    await expect(adapter.send('run-1', { ...msg('scheduled'), beforeWrite })).rejects.toThrow('reasoning effort changed')
    expect(beforeWrite).not.toHaveBeenCalled()
    expect(server().sent('turn/start')).toHaveLength(1)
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

  it("a resumed thread at a level its run's model does not take, the run naming none, is brought to the catalog's default for it", async () => {
    const luna = { id: 'gpt-6-luna', provider: 'codex' as const, label: 'GPT-6 Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }
    setDiscovered({ codex: [{ ...luna, defaultEffort: 'medium' }] })
    const atUltra = (s: FakeAppServer) => {
      // Switched from Sol at ultra while no session was live: the thread was left at ultra.
      s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'] }, reasoningEffort: 'ultra' }))
      s.handlers.set('thread/settings/update', () => ({}))
    }
    const { adapter, server } = setup('simple', {}, atUltra)
    await adapter.resume({ ...cfg({ model: 'gpt-6-luna' }), nativeRef: '019a0000-0000-7000-8000-00000000e0f6' })
    expect(server().sent('thread/settings/update').map((m) => m['params'])).toEqual([{ threadId: '019a0000-0000-7000-8000-00000000e0f6', effort: 'medium' }])
    expect(server().sent('model/list')).toEqual([])

    // A level the model takes stays: the run names none, so the thread's own (config.toml's) stands.
    const kept = setup('simple', {}, (s) => s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'] }, reasoningEffort: 'high' })))
    await kept.adapter.resume({ ...cfg({ model: 'gpt-6-luna' }), nativeRef: '019a0000-0000-7000-8000-00000000e0f7' })
    expect(kept.server().sent('thread/settings/update')).toEqual([])

    // A saved Luna with no default of its own, nor Codex's (high), is brought to a level it takes all the same
    // (replacementEffort), never left at one it refuses.
    setDiscovered({ codex: [{ ...luna, efforts: ['low', 'medium', 'xhigh', 'max'] }] })
    const saved = setup('simple', {}, atUltra)
    await saved.adapter.resume({ ...cfg({ model: 'gpt-6-luna' }), nativeRef: '019a0000-0000-7000-8000-00000000e0f8' })
    expect(saved.server().sent('thread/settings/update').map((m) => m['params'])).toEqual([{ threadId: '019a0000-0000-7000-8000-00000000e0f8', effort: 'medium' }])
    expect(saved.server().sent('model/list')).toEqual([])

    // Only a model that takes no effort leaves the level as is, logged, and still asks nothing.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    setDiscovered({ codex: [{ ...luna, efforts: [] }] })
    const none = setup('simple', {}, atUltra)
    await none.adapter.resume({ ...cfg({ model: 'gpt-6-luna' }), nativeRef: '019a0000-0000-7000-8000-00000000e0f9' })
    expect(none.server().sent('thread/settings/update')).toEqual([])
    expect(none.server().sent('model/list')).toEqual([])
    expect(warn.mock.calls.some(([m]) => String(m).includes('keeps effort ultra'))).toBe(true)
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
      runtimeWorkspaceRoots: ['/tmp/orbit-test-folder'],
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

  describe('extra folders', () => {
    const main = '/tmp/orbit-test-folder'
    const extras = ['/tmp/orbit-extra-a', '/tmp/orbit-extra-b']
    const roots = (m: Json) => (m['params'] as Json)['runtimeWorkspaceRoots']
    const forked = '019a0000-0000-7000-8000-00000000f0f1'

    /**
     * A Codex that keeps each thread's roots as the live probe found it does: thread/start, fork and turn/start naming
     * roots replace them, as does thread/settings/update naming its environments; a call naming none keeps them (a new
     * thread starts with its folder, a fork with its parent's), and thread/resume never changes a loaded thread's. Each
     * turn/start answers a turn that has already ended, so the next send starts its own.
     */
    const keepingRoots = (held: Map<string, unknown>) => (s: FakeAppServer) => {
      const loaded = new Set<string>()
      const environments = (id: string) => [{ environmentId: 'local', cwd: main, runtimeWorkspaceRoots: held.get(id) }]
      const take = (id: string, p: Json, from?: string) => {
        if (p['runtimeWorkspaceRoots'] && !loaded.has(id)) held.set(id, p['runtimeWorkspaceRoots'])
        else if (!held.has(id)) held.set(id, (from && held.get(from)) ?? [p['cwd']])
        loaded.add(id)
        return { thread: { id, turns: [], environments: environments(id) }, cwd: p['cwd'], runtimeWorkspaceRoots: held.get(id) }
      }
      s.handlers.set('thread/start', (p) => take(fixtureThreadId('simple'), p))
      s.handlers.set('thread/fork', (p) => take(forked, p, String(p['threadId'])))
      s.handlers.set('thread/resume', (p) => take(String(p['threadId']), p))
      s.handlers.set('thread/read', (p) => ({ thread: { id: p['threadId'], turns: [], environments: environments(String(p['threadId'])) } }))
      s.handlers.set('thread/settings/update', (p) => {
        const envs = p['environments'] as { runtimeWorkspaceRoots: unknown }[] | undefined
        if (envs) held.set(String(p['threadId']), envs[0]!.runtimeWorkspaceRoots)
        return {}
      })
      let n = 0
      s.handlers.set('turn/start', (p) => {
        if (p['runtimeWorkspaceRoots']) held.set(String(p['threadId']), p['runtimeWorkspaceRoots'])
        const turn = { id: `turn-${++n}`, items: [], status: 'completed', error: null }
        s.emitLine({ method: 'turn/completed', params: { threadId: p['threadId'], turn } })
        return { turn }
      })
    }
    const keeping = (extra: Partial<ConstructorParameters<typeof CodexAdapter>[0]> = {}) => {
      const held = new Map<string, unknown>()
      return { ...setup('simple', {}, keepingRoots(held), extra), held }
    }
    const turnRoots = (s: FakeAppServer) => s.sent('turn/start').map((m) => roots(m))
    /** Whether no apply of the run's folders is out any more (its answer, or refusal, taken in). */
    const settled = (adapter: CodexAdapter, runId = 'run-1') =>
      (adapter as unknown as { sessions: Map<string, { applying: Promise<void> | null }> }).sessions.get(runId)!.applying === null

    it('a new or resumed thread gets the main folder and the extras as its roots, none naming none; a fork always names its own', async () => {
      const started = keeping()
      await started.adapter.start(cfg({ extraFolders: extras }), msg('hi'))
      expect(roots(started.server().sent('thread/start')[0]!)).toEqual([main, ...extras])
      const plain = keeping()
      await plain.adapter.start(cfg(), msg('hi'))
      expect(plain.server().sent('thread/start')[0]!['params']).not.toHaveProperty('runtimeWorkspaceRoots')

      const resumed = keeping()
      await resumed.adapter.resume({ ...cfg({ runId: 'with', extraFolders: extras }), nativeRef: '019a0000-0000-7000-8000-00000000f0c2' })
      await resumed.adapter.resume({ ...cfg({ runId: 'without' }), nativeRef: '019a0000-0000-7000-8000-00000000f0c3' })
      const resumes = resumed.server().sent('thread/resume')
      expect(roots(resumes[0]!)).toEqual([main, ...extras])
      expect(resumes[1]!['params']).not.toHaveProperty('runtimeWorkspaceRoots')

      const fork = keeping()
      await fork.adapter.start(cfg({ extraFolders: extras, forkFrom: '019a0000-0000-7000-8000-00000000f0c1' }), msg('hi'))
      expect(roots(fork.server().sent('thread/fork')[0]!)).toEqual([main, ...extras])
      expect(turnRoots(fork.server())).toEqual([undefined])
    })

    it('a fork of a thread holding extra folders, for a run with none, names its own roots and holds none', async () => {
      const parent = '019a0000-0000-7000-8000-00000000f0e1'
      const { adapter, server, held } = keeping()
      held.set(parent, [main, ...extras])
      await adapter.start(cfg({ forkFrom: parent }), msg('Try the other approach'))
      expect(roots(server().sent('thread/fork')[0]!)).toEqual([main])
      expect(held.get(forked)).toEqual([main])
      await adapter.send('run-1', msg('next'))
      expect(turnRoots(server())).toEqual([undefined, undefined])
    })

    it('the first turn/start after the list changed names the new roots, the turns after it none; the turn a start sends names none', async () => {
      const { adapter, server, held } = keeping()
      const { nativeRef } = await adapter.start(cfg({ extraFolders: extras }), msg('first'))
      // The supervisor resumes the live session with the run's current list before every send.
      const turn = async (extraFolders: string[], text: string) => {
        await adapter.resume({ ...cfg({ extraFolders }), nativeRef })
        await adapter.send('run-1', msg(text))
      }
      await turn([extras[1]!], 'second')
      await turn([extras[1]!], 'third')
      // Every extra removed: the thread is narrowed to its main folder.
      await turn([], 'fourth')
      expect(held.get(nativeRef)).toEqual([main])
      await turn([], 'fifth')
      // The same folders in another order are no change.
      await turn(extras, 'sixth')
      await turn([...extras].reverse(), 'seventh')
      expect(turnRoots(server())).toEqual([undefined, [main, extras[1]], undefined, [main], undefined, [main, ...extras], undefined])
      expect(server().sent('thread/resume')).toHaveLength(0)
    })

    it('foldersChanged gives an idle thread its new roots at once, for a turn Orbit does not start (the Codex TUI, a goal)', async () => {
      const { adapter, server, held } = keeping()
      const { nativeRef } = await adapter.start(cfg({ extraFolders: extras }), msg('first'))
      const updates = () => server().sent('thread/settings/update').map((m) => m['params'])
      adapter.foldersChanged('run-1', [extras[0]!])
      await vi.waitFor(() => expect(held.get(nativeRef)).toEqual([main, extras[0]]))
      expect(updates()).toEqual([{ threadId: nativeRef, environments: [{ environmentId: 'local', cwd: main, runtimeWorkspaceRoots: [main, extras[0]] }] }])
      adapter.foldersChanged('run-1', [])
      // Orbit's next turn waits for the change to land, and names nothing more.
      await adapter.resume({ ...cfg(), nativeRef })
      await adapter.send('run-1', msg('next'))
      expect(held.get(nativeRef)).toEqual([main])
      adapter.foldersChanged('run-1', [])
      await adapter.send('run-1', msg('again'))
      expect(updates()).toHaveLength(2)
      expect(turnRoots(server())).toEqual([undefined, undefined, undefined])
      // No live session: nothing to tell.
      adapter.foldersChanged('nope', extras)
      expect(updates()).toHaveLength(2)
    })

    it("a list changed while a turn runs reaches the thread at once, for the turn Codex starts by itself as it ends (a goal's), never through the steer", async () => {
      const { adapter, server, types, waitFor } = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' })
      const { nativeRef } = await adapter.start(cfg(), msg('hi'))
      await waitFor(() => types().includes('turn.started'))
      server().handlers.set('turn/steer', (p) => ({ turnId: p['expectedTurnId'] }))
      server().handlers.set('thread/read', () => ({ thread: { id: nativeRef, turns: [], environments: [{ environmentId: 'local', cwd: main, runtimeWorkspaceRoots: [main] }] } }))
      server().handlers.set('thread/settings/update', () => ({}))

      adapter.foldersChanged('run-1', extras)
      // Sent while the turn still runs: Codex changes the roots from the next turn, so a goal's next turn, which it
      // starts by itself as this one ends, runs with them.
      await waitFor(() => server().sent('thread/settings/update').length === 1)
      expect(types()).not.toContain('turn.completed')
      expect((server().sent('thread/settings/update')[0]!['params'] as Json)['environments']).toEqual([
        { environmentId: 'local', cwd: main, runtimeWorkspaceRoots: [main, ...extras] },
      ])
      await adapter.resume({ ...cfg({ extraFolders: extras }), nativeRef })
      await adapter.send('run-1', msg('also this'))
      expect(server().sent('turn/steer')[0]!['params']).not.toHaveProperty('runtimeWorkspaceRoots')

      server().release()
      await waitFor(() => types().includes('turn.completed'))
      // It landed: the turn's end has nothing to retry, and Orbit's next turn names nothing.
      server().handlers.set('turn/start', () => ({ turn: { id: 'turn-2', status: 'inProgress', items: [], error: null } }))
      await adapter.send('run-1', msg('next'))
      expect(server().sent('thread/settings/update')).toHaveLength(1)
      expect(turnRoots(server())).toEqual([undefined, undefined])
    })

    it("an apply that fails is retried as the turn ends, the run hears it once until the folders land, and Orbit's next turn names them", async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { adapter, server, events, types, waitFor } = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' })
      const { nativeRef } = await adapter.start(cfg(), msg('hi'))
      await waitFor(() => types().includes('turn.started'))
      server().handlers.set('thread/read', () => ({ thread: { id: nativeRef, turns: [], environments: [{ environmentId: 'local', cwd: main, runtimeWorkspaceRoots: [main] }] } }))
      server().handlers.set('thread/settings/update', () => new Reject('busy'))
      const notices = () => events.flatMap((x) => (x.e.type === 'notice' ? [x.e.message] : []))
      const updates = () => server().sent('thread/settings/update').length

      adapter.foldersChanged('run-1', extras)
      await waitFor(() => notices().length === 1)
      adapter.foldersChanged('run-1', [extras[0]!])
      await waitFor(() => updates() === 2)
      server().release()
      await waitFor(() => types().includes('turn.completed'))
      // The retry at the turn's end fails too: still one notice.
      await waitFor(() => updates() === 3)
      expect(notices()).toEqual([CODEX_FOLDERS_LATE])
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(Array(3).fill(`[orbit] could not give codex thread ${nativeRef} its folders now (its next turn names them): busy`))

      server().handlers.set('turn/start', () => ({ turn: { id: 'turn-2', status: 'inProgress', items: [], error: null } }))
      await adapter.send('run-1', msg('next'))
      expect(turnRoots(server())).toEqual([undefined, [main, extras[0]]])
      // They landed with that turn, so a later failure is heard again.
      adapter.foldersChanged('run-1', [])
      await waitFor(() => notices().length === 2)
      warn.mockRestore()
    })

    it('a thread that reports no environment is left to the next turn/start, and says why in the log', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { adapter, server, held } = keeping()
      const { nativeRef } = await adapter.start(cfg(), msg('first'))
      server().handlers.set('thread/read', (p) => ({ thread: { id: p['threadId'], turns: [], environments: null } }))
      adapter.foldersChanged('run-1', extras)
      await adapter.send('run-1', msg('next'))
      expect(server().sent('thread/settings/update')).toHaveLength(0)
      expect(held.get(nativeRef)).toEqual([main, ...extras])
      expect(turnRoots(server())).toEqual([undefined, [main, ...extras]])
      expect(warn.mock.calls.flat().join(' ')).toContain('reports no environment')
      warn.mockRestore()
    })

    it("a thread of Orbit's taken up again still holding folders since removed (Codex keeps them) is narrowed before its next turn", async () => {
      const { adapter, server, held } = keeping()
      held.set('019a0000-0000-7000-8000-00000000f0d1', [main, ...extras])
      held.set('019a0000-0000-7000-8000-00000000f0d2', [main, ...extras])
      await adapter.resume({ ...cfg({ extraFolders: [extras[0]!], fast: false }), nativeRef: '019a0000-0000-7000-8000-00000000f0d1' })
      // An Orbit run's config names its folders even as none (configFor, Run.extraFoldersSet).
      await adapter.resume({ ...cfg({ runId: 'run-2', fast: false, extraFolders: [] }), nativeRef: '019a0000-0000-7000-8000-00000000f0d2' })
      await adapter.send('run-1', msg('one'))
      await adapter.send('run-2', msg('two'))
      await adapter.send('run-2', msg('three'))
      // The first resume named its list; the second thread, still holding removed folders, was narrowed once it was
      // taken up (thread/settings/update), so no turn names roots.
      expect(held.get('019a0000-0000-7000-8000-00000000f0d1')).toEqual([main, extras[0]])
      expect(held.get('019a0000-0000-7000-8000-00000000f0d2')).toEqual([main])
      expect(turnRoots(server())).toEqual([undefined, undefined, undefined])

      // Taken back at launch, its last turn finished while Orbit was closed.
      const done = { id: 'turn-0', status: 'completed', items: [], error: null, startedAt: 1, completedAt: 2 }
      const ref = '019a0000-0000-7000-8000-00000000f0d3'
      const reattached = keeping({ storedItemIds: () => [], lastUserTurn: () => ({ lastUserText: null, lastUserAt: null }) })
      reattached.held.set(ref, [main, ...extras])
      await reattached.adapter.connected()
      const keep = reattached.server().handlers.get('thread/resume')!
      reattached.server().handlers.set('thread/resume', (p, id) => ({ ...(keep(p, id) as Json), thread: { id: ref, turns: [done] } }))
      expect(await reattached.adapter.reattach({ ...cfg({ fast: false, extraFolders: [] }), nativeRef: ref })).toBe('replayed')
      await reattached.adapter.send('run-1', msg('one'))
      expect(reattached.held.get(ref)).toEqual([main])
      expect(turnRoots(reattached.server())).toEqual([undefined])

      // A Codex that reports no roots (an older one) is taken to hold what the resume named.
      const older = setup('simple', {}, (s) => s.handlers.set('thread/settings/update', () => ({})))
      await older.adapter.resume({ ...cfg({ extraFolders: extras, fast: false }), nativeRef: '019a0000-0000-7000-8000-00000000f0d5' })
      older.server().handlers.set('turn/start', () => ({ turn: { id: 'turn-9', items: [], status: 'inProgress', error: null } }))
      await older.adapter.send('run-1', msg('one'))
      expect(turnRoots(older.server())).toEqual([undefined])
    })

    it('a thread another app started keeps the roots it gave it until Orbit decides the run\'s folders; from then removals narrow it', async () => {
      const ref = '019a0000-0000-7000-8000-00000000f0a9'
      const other = '/Users/someone/other-app-root'
      const { adapter, server, held } = keeping()
      held.set(ref, [main, other])
      // An outside run whose folders Orbit never decided: no extraFolders in its config (configFor).
      await adapter.resume({ ...cfg(), nativeRef: ref })
      await adapter.send('run-1', msg('one'))
      await adapter.send('run-1', msg('two'))
      expect(held.get(ref)).toEqual([main, other])
      expect(server().sent('thread/settings/update').filter((m) => (m['params'] as Json)['environments'])).toHaveLength(0)

      const decided = (extraFolders: string[]) => ({ ...cfg({ extraFolders }), nativeRef: ref })
      await adapter.resume(decided([extras[0]!]))
      await adapter.send('run-1', msg('three'))
      expect(held.get(ref)).toEqual([main, extras[0]])
      await adapter.resume(decided([]))
      await adapter.send('run-1', msg('four'))
      expect(held.get(ref)).toEqual([main])
      expect(turnRoots(server())).toEqual([undefined, undefined, [main, extras[0]], [main]])

      // An Orbit run's thread holding another app's roots is narrowed to Orbit's list.
      const own = keeping()
      own.held.set(ref, [main, other])
      await own.adapter.resume({ ...cfg({ fast: false, extraFolders: [] }), nativeRef: ref })
      await own.adapter.send('run-1', msg('one'))
      expect(own.held.get(ref)).toEqual([main])
    })

    it('after a restart, a run whose folders Orbit decided, even as none, has its thread narrowed; one never decided keeps its roots', async () => {
      const decidedRef = '019a0000-0000-7000-8000-00000000f0c7'
      const neverRef = '019a0000-0000-7000-8000-00000000f0c8'
      // A fresh adapter, as after Orbit restarts: it knows nothing of what it gave these threads before.
      const { adapter, held } = keeping()
      held.set(decidedRef, [main, extras[0]])
      held.set(neverRef, [main, extras[0]])
      // An outside-origin run (no fast) whose extras were all removed: its config names them as none (Run.extraFoldersSet).
      await adapter.resume({ ...cfg({ runId: 'decided', extraFolders: [] }), nativeRef: decidedRef })
      await adapter.resume({ ...cfg({ runId: 'never' }), nativeRef: neverRef })
      // Narrowed as it is taken up, before any turn: a turn the Codex TUI starts runs without the removed folder.
      await vi.waitFor(() => expect(held.get(decidedRef)).toEqual([main]))
      await adapter.send('decided', msg('one'))
      await adapter.send('never', msg('one'))
      expect(held.get(decidedRef)).toEqual([main])
      expect(held.get(neverRef)).toEqual([main, extras[0]])

      // A list Orbit saves for that run (foldersChanged) makes it Orbit's decision there too, even as none.
      adapter.foldersChanged('never', [])
      await vi.waitFor(() => expect(held.get(neverRef)).toEqual([main]))
    })

    it('a resume waiting on one already out takes its own list and gives it to the thread at once, as Orbit\'s decision', async () => {
      const ref = '019a0000-0000-7000-8000-00000000f0b9'
      const other = '/Users/someone/other-app-root'
      /** Two resumes of the run, the second sent while the first is out; the thread held `before`. */
      const racing = async (first: RunConfig, second: RunConfig, before: string[]) => {
        let answer: (() => void) | null = null
        const k = keeping()
        k.held.set(ref, before)
        await k.adapter.connected()
        const keep = k.server().handlers.get('thread/resume')!
        k.server().handlers.set('thread/resume', (p, id) => {
          answer = () => k.server().emitLine({ id, result: keep(p, id) })
          return HOLD
        })
        const one = k.adapter.resume({ ...first, nativeRef: ref })
        await vi.waitFor(() => expect(answer).not.toBeNull())
        const two = k.adapter.resume({ ...second, nativeRef: ref })
        answer!()
        await Promise.all([one, two])
        expect(k.server().sent('thread/resume')).toHaveLength(1)
        return k
      }

      // The newer list reaches the thread before any turn, so a turn Orbit does not start runs with it.
      const newer = await racing(cfg({ extraFolders: [extras[0]!], fast: false }), cfg({ extraFolders: [extras[1]!], fast: false }), [main])
      await vi.waitFor(() => expect(newer.held.get(ref)).toEqual([main, extras[1]]))
      await newer.adapter.send('run-1', msg('one'))
      expect(turnRoots(newer.server())).toEqual([undefined])

      // An outside run's thread, its folders decided (as none) while the first resume was out: narrowed to its folder.
      const decided = await racing(cfg(), cfg({ extraFolders: [] }), [main, other])
      await vi.waitFor(() => expect(decided.held.get(ref)).toEqual([main]))
    })

    it("Orbit's turn waits for every apply chained while it waited, so it never names roots an apply is sending too", async () => {
      const { adapter, server, held } = keeping()
      const { nativeRef } = await adapter.start(cfg({ extraFolders: extras }), msg('first'))
      const read = server().handlers.get('thread/read')!
      let answer: (() => void) | null = null
      server().handlers.set('thread/read', (p, id) => {
        server().handlers.set('thread/read', read)
        answer = () => server().emitLine({ id, result: read(p, id) })
        return HOLD
      })
      adapter.foldersChanged('run-1', [extras[0]!])
      await vi.waitFor(() => expect(answer).not.toBeNull())
      const startTurn = vi.spyOn(adapter as unknown as { startTurn: (...a: unknown[]) => Promise<void> }, 'startTurn')
      const sending = adapter.send('run-1', msg('next'))
      // The send reaches its turn/start, which waits on the first apply.
      await vi.waitFor(() => expect(startTurn).toHaveBeenCalled())
      adapter.foldersChanged('run-1', [])
      answer!()
      await sending
      expect(held.get(nativeRef)).toEqual([main])
      const updated = server().sent('thread/settings/update').map((m) => ((m['params'] as Json)['environments'] as Json[])[0]!['runtimeWorkspaceRoots'])
      expect(updated).toEqual([[main, extras[0]], [main]])
      expect(turnRoots(server())).toEqual([undefined, undefined])
    })

    it('a turn/start naming roots that answers after a later apply never makes Orbit think the thread holds its older list', async () => {
      const { adapter, server, held } = keeping()
      const { nativeRef } = await adapter.start(cfg(), msg('first'))
      const start = server().handlers.get('turn/start')!
      let answer: (() => void) | null = null
      server().handlers.set('turn/start', (p, id) => {
        // Codex takes the roots as the call arrives; its answer comes later.
        if (p['runtimeWorkspaceRoots']) held.set(nativeRef, p['runtimeWorkspaceRoots'])
        answer = () => server().emitLine({ id, result: start({ ...p, runtimeWorkspaceRoots: null }, id) })
        return HOLD
      })
      await adapter.resume({ ...cfg({ extraFolders: [extras[0]!] }), nativeRef })
      const sending = adapter.send('run-1', msg('next'))
      await vi.waitFor(() => expect(answer).not.toBeNull())
      adapter.foldersChanged('run-1', extras)
      await vi.waitFor(() => expect(held.get(nativeRef)).toEqual([main, ...extras]))
      // The apply's answer is taken in before the turn/start's.
      await vi.waitFor(() => expect(settled(adapter)).toBe(true))
      answer!()
      await sending
      // Back to the list the turn named: the thread still holds the apply's, so it is narrowed again.
      adapter.foldersChanged('run-1', [extras[0]!])
      await vi.waitFor(() => expect(held.get(nativeRef)).toEqual([main, extras[0]]))
    })

    it("a newer roots call that fails leaves the thread's roots unknown, so an older one's dropped success never leaves a removed folder writable", async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const x = extras[0]!
      const { adapter, server, held, events } = keeping()
      const { nativeRef } = await adapter.start(cfg({ extraFolders: [] }), msg('first'))
      const update = server().handlers.get('thread/settings/update')!
      const start = server().handlers.get('turn/start')!
      const busy = () => new Reject('busy')
      server().handlers.set('thread/settings/update', busy)
      let answer: (() => void) | null = null
      server().handlers.set('turn/start', (p, id) => {
        // Codex takes the roots as the call arrives; its answer comes later.
        if (p['runtimeWorkspaceRoots']) held.set(nativeRef, p['runtimeWorkspaceRoots'])
        answer = () => server().emitLine({ id, result: start({ ...p, runtimeWorkspaceRoots: null }, id) })
        return HOLD
      })
      const updates = () => server().sent('thread/settings/update').length

      // The add fails to apply; the run hears it.
      adapter.foldersChanged('run-1', [x])
      await vi.waitFor(() => expect(events.some((e) => e.e.type === 'notice')).toBe(true))
      // The user's next message names it, and its turn/start is still out when x is removed, whose apply fails too.
      const sending = adapter.send('run-1', msg('next'))
      await vi.waitFor(() => expect(answer).not.toBeNull())
      expect(turnRoots(server()).at(-1)).toEqual([main, x])
      adapter.foldersChanged('run-1', [])
      await vi.waitFor(() => expect(updates()).toBe(2))
      // The apply's refusal is taken in before the turn/start answers.
      await vi.waitFor(() => expect(settled(adapter)).toBe(true))
      server().handlers.set('thread/settings/update', update)
      answer!()
      await sending
      // The thread held x, while the run names none: the retry as that turn ends narrows it, before any later turn.
      await vi.waitFor(() => expect(held.get(nativeRef)).toEqual([main]))
      expect(updates()).toBe(3)
      server().handlers.set('turn/start', start)
      await adapter.send('run-1', msg('again'))
      expect(turnRoots(server()).at(-1)).toBeUndefined()
      expect(held.get(nativeRef)).toEqual([main])
      warn.mockRestore()
    })

    it('a roots call that timed out but landed leaves them unknown, so a change back to the old list is still sent', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const x = extras[0]!
      const { adapter, server, held } = keeping({ callTimeoutMs: 200 })
      const { nativeRef } = await adapter.start(cfg({ extraFolders: [] }), msg('first'))
      const update = server().handlers.get('thread/settings/update')!
      // Lands, never answers: the adapter gives up on it.
      server().handlers.set('thread/settings/update', (p, id) => {
        update(p, id)
        return HOLD
      })
      adapter.foldersChanged('run-1', [x])
      await vi.waitFor(() => expect(warn.mock.calls.map((c) => String(c[0])).join(' ')).toContain('thread/settings/update'))
      expect(held.get(nativeRef)).toEqual([main, x])
      server().handlers.set('thread/settings/update', update)
      // Back to the list Orbit last recorded: the thread may hold x, so it is told.
      adapter.foldersChanged('run-1', [])
      await vi.waitFor(() => expect(held.get(nativeRef)).toEqual([main]))
      warn.mockRestore()
    })

    it('a turn/start naming roots that timed out but landed leaves them unknown too', async () => {
      const x = extras[0]!
      // Waits briefly for the turn to land (it never says so) before the send gives up.
      const { adapter, server, held } = keeping({ callTimeoutMs: 200, landingTimeoutMs: 100 })
      const { nativeRef } = await adapter.start(cfg({ extraFolders: [] }), msg('first'))
      const start = server().handlers.get('turn/start')!
      // Takes the roots, never answers: the adapter gives up on it.
      server().handlers.set('turn/start', (p) => {
        if (p['runtimeWorkspaceRoots']) held.set(nativeRef, p['runtimeWorkspaceRoots'])
        return HOLD
      })
      await adapter.resume({ ...cfg({ extraFolders: [x] }), nativeRef })
      await expect(adapter.send('run-1', msg('next'))).rejects.toThrow('did not respond to turn/start')
      expect(held.get(nativeRef)).toEqual([main, x])
      server().handlers.set('turn/start', start)
      // Back to the list Orbit last recorded: the thread may hold x, so it is told.
      adapter.foldersChanged('run-1', [])
      await vi.waitFor(() => expect(held.get(nativeRef)).toEqual([main]))
    })

    /** Holds the next thread/read (the first step of an apply) until `answer` is called. */
    const holdRead = (server: FakeAppServer) => {
      const read = server.handlers.get('thread/read')!
      const held: { answer: (() => void) | null } = { answer: null }
      server.handlers.set('thread/read', (p, id) => {
        server.handlers.set('thread/read', read)
        held.answer = () => server.emitLine({ id, result: read(p, id) })
        return HOLD
      })
      return held
    }

    it('a Stop while the send waits for a folder change to land starts no turn', async () => {
      const { adapter, server, held } = keeping()
      const { nativeRef } = await adapter.start(cfg({ extraFolders: extras }), msg('first'))
      const read = holdRead(server())
      adapter.foldersChanged('run-1', [])
      await vi.waitFor(() => expect(read.answer).not.toBeNull())
      const startTurn = vi.spyOn(adapter as unknown as { startTurn: (...a: unknown[]) => Promise<void> }, 'startTurn')
      const stop = new AbortController()
      const sending = adapter.send('run-1', msg('next'), stop.signal)
      await vi.waitFor(() => expect(startTurn).toHaveBeenCalled())
      stop.abort()
      read.answer!()
      await expect(sending).rejects.toBeInstanceOf(StoppedBeforeSendError)
      expect(held.get(nativeRef)).toEqual([main])
      expect(server().sent('turn/start')).toHaveLength(1)
    })

    it('a command that starts a turn (/review) waits for a folder change to land, and is refused while Codex has not taken it', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { adapter, server, held } = keeping()
      const { nativeRef } = await adapter.start(cfg({ extraFolders: extras }), msg('first'))
      // The roots the thread held as each review/start arrived.
      const reviewedUnder: unknown[] = []
      server().handlers.set('review/start', () => {
        reviewedUnder.push(held.get(nativeRef))
        return { turn: { id: 'turn-r', status: 'inProgress', items: [], error: null }, reviewThreadId: nativeRef }
      })
      const review = () => adapter.send('run-1', { text: '/review', images: [], command: { name: 'review', args: '' } })
      const sent = () => server().received.map((m) => m['method']).filter((m) => m === 'thread/settings/update' || m === 'review/start')
      const landing = vi.spyOn(adapter as unknown as { landing: (...a: unknown[]) => Promise<unknown> }, 'landing')

      // The change is still out when /review reaches its send: the review starts once the thread runs without the folder.
      const read = holdRead(server())
      adapter.foldersChanged('run-1', [])
      await vi.waitFor(() => expect(read.answer).not.toBeNull())
      const reviewing = review()
      await vi.waitFor(() => expect(landing).toHaveBeenCalled())
      read.answer!()
      await reviewing
      expect(reviewedUnder).toEqual([[main]])
      expect(sent()).toEqual(['thread/settings/update', 'review/start'])

      // Codex refuses the change, and refuses it again when /review asks: no review runs with the folder Orbit added.
      const update = server().handlers.get('thread/settings/update')!
      server().handlers.set('thread/settings/update', () => new Reject('busy'))
      adapter.foldersChanged('run-1', [extras[0]!])
      await expect(review()).rejects.toThrow(CODEX_FOLDERS_NOT_APPLIED)
      expect(sent()).toEqual(['thread/settings/update', 'review/start', 'thread/settings/update', 'thread/settings/update'])
      // Once Codex takes it, /review runs.
      server().handlers.set('thread/settings/update', update)
      await review()
      expect(reviewedUnder).toEqual([[main], [main, extras[0]]])
      expect(sent().slice(-2)).toEqual(['thread/settings/update', 'review/start'])
      warn.mockRestore()
    })

    it('a Stop while /review or a terminal prompt waits for a folder change refuses it as not sent, and sends no change again', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { adapter, server } = keeping()
      const { nativeRef } = await adapter.start(cfg({ extraFolders: extras }), msg('first'))
      server().handlers.set('thread/settings/update', () => new Reject('busy'))
      const updates = () => server().sent('thread/settings/update').length
      const landing = vi.spyOn(adapter as unknown as { landing: (...a: unknown[]) => Promise<unknown> }, 'landing')

      // /review: the change Codex refuses is still out when the Stop comes.
      let read = holdRead(server())
      adapter.foldersChanged('run-1', [])
      await vi.waitFor(() => expect(read.answer).not.toBeNull())
      const stop = new AbortController()
      const reviewing = adapter.send('run-1', { text: '/review', images: [], command: { name: 'review', args: '' } }, stop.signal)
      await vi.waitFor(() => expect(landing).toHaveBeenCalledTimes(1))
      stop.abort()
      read.answer!()
      await expect(reviewing).rejects.toBeInstanceOf(StoppedBeforeSendError)
      expect(updates()).toBe(1)
      expect(server().sent('review/start')).toHaveLength(0)

      // A terminal prompt whose terminal ends meanwhile.
      read = holdRead(server())
      adapter.foldersChanged('run-1', [extras[0]!])
      await vi.waitFor(() => expect(read.answer).not.toBeNull())
      const gate = (adapter as unknown as { terminalGate(c: RunConfig & { nativeRef: string }): RelayGate }).terminalGate({ ...cfg(), nativeRef })
      const ended = new AbortController()
      const relay = vi.fn(async (): Promise<RelayAnswer> => ({ result: { turn: { id: 'turn-t', status: 'inProgress', items: [], error: null } } }))
      const prompting = gate.run('turn/start', { threadId: nativeRef, cwd: main, input: [] }, relay, ended.signal)
      await vi.waitFor(() => expect(landing).toHaveBeenCalledTimes(2))
      ended.abort()
      read.answer!()
      await expect(prompting).rejects.toBeInstanceOf(StoppedBeforeSendError)
      expect(updates()).toBe(2)
      expect(relay).not.toHaveBeenCalled()
      warn.mockRestore()
    })

    it("a prompt from the Codex terminal waits for a folder change to land, and is refused while Codex has not taken it", async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { adapter, server, held } = keeping()
      const { nativeRef } = await adapter.start(cfg({ extraFolders: extras }), msg('first'))
      const gate = (adapter as unknown as { terminalGate(c: RunConfig & { nativeRef: string }): RelayGate }).terminalGate({ ...cfg(), nativeRef })
      const relayed: string[] = []
      const prompt = () =>
        gate.run('turn/start', { threadId: nativeRef, cwd: main, input: [] }, async (): Promise<RelayAnswer> => {
          relayed.push(JSON.stringify(held.get(nativeRef)))
          return { result: { turn: { id: `turn-t${relayed.length}`, status: 'inProgress', items: [], error: null } } }
        }, new AbortController().signal)

      const landing = vi.spyOn(adapter as unknown as { landing: (...a: unknown[]) => Promise<unknown> }, 'landing')
      const read = holdRead(server())
      adapter.foldersChanged('run-1', [])
      await vi.waitFor(() => expect(read.answer).not.toBeNull())
      // The prompt reaches its send while the change is still out.
      const prompting = prompt()
      await vi.waitFor(() => expect(landing).toHaveBeenCalled())
      read.answer!()
      await prompting
      // Relayed once the thread held only its main folder.
      expect(relayed).toEqual([JSON.stringify([main])])

      server().handlers.set('thread/settings/update', () => new Reject('busy'))
      adapter.foldersChanged('run-1', [extras[0]!])
      await expect(prompt()).rejects.toThrow(CODEX_FOLDERS_NOT_APPLIED)
      expect(relayed).toHaveLength(1)
      warn.mockRestore()
    })

    it('a turn/start that fails keeps the change for the next one', async () => {
      const { adapter, server, types, waitFor } = setup('simple')
      const { nativeRef } = await adapter.start(cfg(), msg('first'))
      await waitFor(() => types().includes('turn.completed'))
      server().handlers.set('turn/start', () => new Reject('busy'))
      await adapter.resume({ ...cfg({ extraFolders: extras }), nativeRef })
      await expect(adapter.send('run-1', msg('second'))).rejects.toThrow('busy')
      server().handlers.set('turn/start', () => ({ turn: { id: 'turn-3', status: 'inProgress', items: [], error: null } }))
      await adapter.send('run-1', msg('third'))
      expect(turnRoots(server())).toEqual([undefined, [main, ...extras], [main, ...extras]])
    })
  })

  it('missing binary path rejects start with message containing the path', async () => {
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: '/nonexistent/orbit/codex' })
    await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow(/codex not found at \/nonexistent\/orbit\/codex/)
  })

  it('binary path honors ORBIT_CODEX_BIN', async () => {
    const adapter = new CodexAdapter({ injectSkills: noSkills, env: { ORBIT_CODEX_BIN: '/nonexistent/override/codex' } })
    await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow(/\/nonexistent\/override\/codex/)
  })
})

describe('codexPermissions', () => {
  it('stops when Codex rejects the requested reviewer', async () => {
    const { adapter, server } = setup('simple', {}, (s) => {
      s.handlers.set('thread/start', () => new Reject('reviewer is disallowed by provider policy'))
    })
    await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow('disallowed by provider policy')
    expect(server().sent('thread/start')).toHaveLength(1)
    expect(server().sent('turn/start')).toHaveLength(0)
  })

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

  it.each([
    [cfg({ permissionProfile: 'full' }), { approvalPolicy: 'never', sandbox: 'danger-full-access' }],
    [cfg(), { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' }],
  ] as const)('keeps the selected reviewer on the thread and subsequent turns', async (config, permissions) => {
    const { adapter, server, types, waitFor } = setup('simple')
    await adapter.start(config, msg('hi'))
    await waitFor(() => types().includes('turn.completed'))
    server().handlers.set('turn/start', () => ({ turn: { id: 'turn-2', status: 'inProgress', items: [], error: null } }))
    await adapter.send(config.runId, msg('follow up'))
    expect(server().sent('thread/start')[0]?.['params']).toEqual({
      cwd: config.folder, model: config.model, serviceTier: 'default', ...permissions,
    })
    const turns = server().sent('turn/start')
    expect(turns).toHaveLength(2)
    for (const turn of turns) {
      if ('approvalsReviewer' in permissions) expect(turn['params']).toMatchObject({ approvalsReviewer: permissions.approvalsReviewer })
      else expect(turn['params']).not.toHaveProperty('approvalsReviewer')
    }
  })

  it.each(['resume', 'reattach'] as const)('repairs a loaded thread still using manual review on %s', async (method) => {
    const threadId = 'loaded-thread'
    const turn = { id: 'active-turn', status: 'inProgress', items: [] }
    const { adapter, server, waitFor } = setup('simple', {}, (s) => {
      s.handlers.set('thread/resume', () => ({
        thread: { id: threadId, status: { type: 'active' } }, reasoningEffort: null, approvalsReviewer: 'user',
      }))
      s.handlers.set('thread/settings/update', () => ({}))
      serveThreadHistory(s, () => ({ thread: { id: threadId, turns: [turn] } }))
    }, { storedItemIds: () => [], lastUserTurn: () => ({ lastUserText: null, lastUserAt: null }) })
    await adapter[method]({ ...cfg(), nativeRef: threadId })
    await waitFor(() => server().sent('turn/settings/update').length === 1)
    expect(server().sent('thread/settings/update').map((m) => m['params'])).toEqual([{ threadId, approvalsReviewer: 'auto_review' }])
    expect(server().sent('turn/settings/update')[0]?.['params']).toEqual({ threadId, turnId: turn.id, approvalsReviewer: 'auto_review' })
  })

  it.each([
    { permissionProfile: 'auto', disconnect: false },
    { permissionProfile: 'full', disconnect: false },
    { permissionProfile: 'auto', disconnect: true },
  ] as const)('keeps only live MCP calls replayed before the turn lookup (%o)', async ({ permissionProfile, disconnect }) => {
    const threadId = 'resume-demo'
    const turnId = 'active'
    const changed = vi.fn()
    const mcpProgress = new McpProgress(changed)
    const { adapter, server, waitFor } = setup('simple', {}, (s) => {
      s.handlers.set('thread/resume', (_, id) => {
        s.emitLine({ id, result: { thread: { id: threadId, status: { type: 'active' } } } })
        for (const [turn, call] of [[turnId, 'running'], [turnId, 'done'], ['old', 'stale']] as const) {
          const item = { type: 'mcpToolCall', server: 'demo', tool: 'scan', id: call, status: 'inProgress' }
          const params = { threadId, turnId: turn }
          s.emitLine({ method: 'item/started', params: { ...params, item } })
          s.emitLine({ method: 'item/mcpToolCall/progress', params: { ...params, itemId: call, message: call } })
          if (call === 'done') s.emitLine({ method: 'item/completed', params: { ...params, item: { ...item, status: 'completed' } } })
        }
        return HOLD
      })
      s.handlers.set('thread/turns/list', () => HOLD)
      s.handlers.set('turn/settings/update', () => ({}))
    }, { mcpProgress })
    const resume = adapter.resume({ ...cfg({ permissionProfile }), nativeRef: threadId })
    await waitFor(() => !!server().sent('thread/turns/list').length)
    expect(changed).not.toHaveBeenCalled()
    server().emitLine({ id: server().sent('thread/turns/list')[0]!['id'], result: { data: [{ id: turnId, status: 'inProgress' }] } })
    if (disconnect) server().emit('close', 1, null)
    await resume
    if (disconnect) {
      expect(changed).not.toHaveBeenCalled()
      expect(mcpProgress.current('run-1')).toBeNull()
      return
    }
    if (permissionProfile === 'full') expect(server().sent('turn/settings/update')).toHaveLength(0)
    expect(mcpProgress.current('run-1')?.summary).toBe('running')
    for (const itemId of ['running', 'done']) {
      server().emitLine({ method: 'item/mcpToolCall/progress', params: { threadId, turnId, itemId, message: 'New ' + itemId } })
    }
    await waitFor(() => changed.mock.calls.length >= 2)
    expect(mcpProgress.current('run-1')?.summary).toBe('New running')
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('resumes an existing turn and holds its reissued request while registering the session', async () => {
    const threadId = 'resume-demo'
    const turnId = 'in-flight'
    const { adapter, server, events } = setup('simple', {}, (s) => {
      s.handlers.set('thread/resume', (_params, id) => {
        s.emitLine({ id, result: { thread: { id: threadId, status: { type: 'active' }, turns: [{ id: turnId, status: 'inProgress', items: [] }] } } })
        s.emitLine({ id: 50, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'exec-1', command: 'ls' } })
        return HOLD
      })
      s.handlers.set('turn/settings/update', () => new Reject('provider does not permit changing the reviewer'))
    })
    await adapter.resume({ ...cfg(), nativeRef: threadId })
    expect(server().sent('thread/resume')[0]?.['params']).toMatchObject({ approvalsReviewer: 'auto_review', approvalPolicy: 'on-request', sandbox: 'workspace-write' })
    expect(server().sent('turn/settings/update')[0]?.['params']).toEqual({ threadId, turnId, approvalsReviewer: 'auto_review' })
    expect(events.map(({ e }) => e)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'request.opened', providerRequestId: 'resume-demo:exec-1' }),
      { type: 'notice', message: 'Codex could not update the approval reviewer for this running turn.' },
    ]))
    expect(server().responsesTo(50)).toEqual([])
  })

  it('Stop releases a resume while the reviewer update is still pending', async () => {
    const config = { ...cfg(), nativeRef: 'loaded-thread' }
    const { adapter, server, waitFor } = setup('simple', {}, (s) => {
      s.handlers.set('thread/resume', () => ({ thread: { id: config.nativeRef }, reasoningEffort: null, approvalsReviewer: 'user' }))
      s.handlers.set('thread/settings/update', () => HOLD)
    })
    const stop = new AbortController()
    const resume = adapter.resume(config, stop.signal)
    await waitFor(() => server().sent('thread/settings/update').length === 1)
    stop.abort()
    await expect(resume).rejects.toBeInstanceOf(StoppedBeforeSendError)
    await adapter.resume(config)
    expect(server().sent('thread/resume')).toHaveLength(1)
    server().emitLine({ id: server().sent('thread/settings/update')[0]!['id'], result: {} })
  })

  it.each([true, false])('Stop interrupts a resuming turn with or without a redelivered request (pending %s)', async (pending) => {
    const threadId = 'resume-stopped'
    const { adapter, server, waitFor, types } = setup('simple', {}, (s) => {
      s.handlers.set('thread/resume', () => ({ thread: { id: threadId, status: { type: 'active' } }, reasoningEffort: null, approvalsReviewer: 'user' }))
      s.handlers.set('thread/settings/update', () => ({}))
      s.handlers.set('thread/turns/list', () => HOLD)
    })
    const resume = adapter.resume({ ...cfg(), nativeRef: threadId })
    await waitFor(() => !!server().sent('thread/turns/list').length)
    server().handlers.set('turn/interrupt', () => ({}))
    if (pending) {
      server().emitLine({ id: 51, method: 'item/commandExecution/requestApproval', params: { threadId, turnId: 'stopped-turn', itemId: 'pending', command: 'ls' } })
      await waitFor(() => types().includes('request.opened'))
    }
    const stop = adapter.interrupt('run-1')
    const reply = () => server().emitLine({ id: server().sent('thread/turns/list')[0]!['id'], result: { data: [{ id: 'stopped-turn', status: 'inProgress' }] } })
    if (!pending) reply()
    await stop
    await resume
    if (pending) reply()
    expect(server().sent('turn/interrupt').map((call) => call['params'])).toEqual([{ threadId, turnId: 'stopped-turn' }])
    expect(adapter.activeThreads()).toEqual([])
    expect(server().sent('thread/settings/update').map((m) => m['params'])).toEqual([{ threadId, approvalsReviewer: 'auto_review' }])
    expect(server().sent('turn/settings/update')).toEqual([])
    expect(types()).not.toContain('notice')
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
        item: { type: 'fileChange', id: 'fc1', changes: [{ path: '/work/a.ts', kind: { type: 'update', move_path: null }, diff: '-a\n+b\n' }, { path: '/work/b.ts', kind: { type: 'add' }, diff: '' }], status: 'inProgress' },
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
    // Each file's diff goes with it, so the card shows what the change writes, not only where.
    expect(opened.prompt['changes']).toEqual([
      { path: '/work/a.ts', kind: { type: 'update', move_path: null }, diff: '-a\n+b\n' },
      { path: '/work/b.ts', kind: { type: 'add' }, diff: '' },
    ])
    expect(opened.prompt['method']).toBe('item/fileChange/requestApproval')
    const started = events.find((x) => x.e.type === 'tool.started' && x.e.name === 'file change')!.e
    expect(started).toMatchObject({ paths: ['/work/a.ts', '/work/b.ts'] })

    // A patch update replaces what the item started with, so a later approval shows the patch as it now stands; one for
    // an item never seen keeps nothing.
    const paths = (adapter as unknown as { fileChanges: Map<string, unknown> }).fileChanges
    const moved = [{ path: '/work/a.ts', kind: { type: 'update', move_path: '/work/c.ts' }, diff: '-a\n+c\n' }]
    server().emitLine({ method: 'item/fileChange/patchUpdated', params: { threadId, turnId, itemId: 'fc1', changes: moved } })
    server().emitLine({ method: 'item/fileChange/patchUpdated', params: { threadId, turnId, itemId: 'fc-unseen', changes: moved } })
    server().emitLine({ id: 51, method: 'item/fileChange/requestApproval', params: { threadId, turnId, itemId: 'fc1', startedAtMs: 2, reason: 'edit again' } })
    await waitFor(() => events.filter((x) => x.e.type === 'request.opened').length === 2)
    const reopened = events.filter((x) => x.e.type === 'request.opened')[1]!.e as { prompt: Json }
    expect(reopened.prompt['changes']).toEqual(moved)
    expect(paths.size).toBe(1)

    // Once the item completes its changes are dropped: a later approval for it has none to show.
    server().emitLine({
      method: 'item/completed',
      params: { threadId, turnId, item: { type: 'fileChange', id: 'fc1', changes: [], status: 'completed' } },
    })
    await waitFor(() => paths.size === 0)
  })

  it('a completed reasoning item with a summary emits its headline as a thought; one with no summary emits none', async () => {
    const { adapter, server, events, waitFor } = setup('simple')
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => events.some((x) => x.e.type === 'turn.completed'))
    const threadId = fixtureThreadId('simple')
    const turnId = fixtureTurnId('simple')
    const reasoning = (id: string, summary: string[]) => ({ method: 'item/completed', params: { threadId, turnId, item: { type: 'reasoning', id, summary, content: [] } } })
    server().emitLine(reasoning('rs-empty', []))
    server().emitLine(reasoning('rs-1', ['**Reading the board code**\n\nThe row clips long titles.', '**Checking the layout constraints**\n\nNinety characters.']))
    server().emitLine({ method: 'item/started', params: { threadId, turnId, item: { type: 'commandExecution', id: 'exec-after', command: 'pnpm test', status: 'inProgress' } } })
    await waitFor(() => events.some((x) => x.e.type === 'tool.started'))
    // The newest summary part's headline, before the step that followed it; the empty item emitted nothing.
    expect(events.flatMap((x) => (x.e.type === 'thought' || x.e.type === 'tool.started' ? [x.e] : []))).toEqual([
      { type: 'thought', text: 'Checking the layout constraints', itemId: 'rs-1' },
      expect.objectContaining({ type: 'tool.started', itemId: 'exec-after' }),
    ])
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
      ticketContext,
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
    await expect(adapter.interrupt('run-1')).resolves.toEqual({ unfinished: false })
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
      landingTimeoutMs: 40,
    })
    await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow(timeoutMessage('turn/start', 40))
    expect(timeoutMessage('turn/start', 40)).toBe('codex app-server did not respond to turn/start within 40ms')
    expect(timeoutMessage('initialize', 30_000)).toBe('codex app-server did not respond to initialize within 30s')
  })

  describe('cancelling recovery', () => {
    const recovery = { storedItemIds: () => [], lastUserTurn: () => ({ lastUserText: null, lastUserAt: null }) }
    const run = { ...cfg(), nativeRef: 'thread-a' }

    it.each(['read', 'reattach'])('stops a %s on the first page and releases any subscription', async (action) => {
      const cancel = new AbortController()
      const { adapter, server } = setup('simple', {}, (s) => {
        s.handlers.set('thread/read', () => ({ thread: { id: run.nativeRef } }))
        s.handlers.set('thread/turns/list', () => {
          cancel.abort(new Error('cancelled'))
          return { data: [], nextCursor: 'more' }
        })
        s.handlers.set('thread/unsubscribe', () => ({}))
      }, recovery)
      if (action === 'read') await expect(adapter.readHistory(run.nativeRef, cancel.signal)).rejects.toThrow('cancelled')
      else expect(await adapter.reattach(run, cancel.signal)).toBe('none')
      expect(server().sent('thread/turns/list')).toHaveLength(1)
      expect(server().sent('thread/items/list')).toHaveLength(0)
      expect(server().sent('thread/unsubscribe')).toHaveLength(action === 'read' ? 0 : 1)
      expect(adapter.activeThreads()).toEqual([])
      await adapter.dispose()
    })

    it('sends no routed thread read when cancelled during connection', async () => {
      const { adapter, server } = setup('simple', {}, undefined, recovery)
      const cancel = new AbortController()
      const taking = adapter.reattach({ ...run, model: 'openrouter/auto-code' }, cancel.signal)
      cancel.abort()
      expect(await taking).toBe('none')
      await adapter.connected()
      expect(server().sent('thread/read')).toHaveLength(0)
      expect(server().sent('thread/resume')).toHaveLength(0)
      await adapter.dispose()
    })

    it('unsubscribes when a sent resume never answers', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const { adapter, server } = setup('simple', {}, (s) => {
        s.handlers.set('initialize', () => ({}))
        s.handlers.set('account/read', () => ({}))
        s.handlers.set('thread/resume', () => HOLD)
        s.handlers.set('thread/unsubscribe', () => ({}))
      }, { ...recovery, callTimeoutMs: 30_000 })
      try {
        const failed = expect(adapter.reattach(run)).rejects.toThrow(timeoutMessage('thread/resume', 30_000))
        await vi.advanceTimersByTimeAsync(30_000)
        await failed
        expect(server().sent('thread/unsubscribe').map((m) => m['params'])).toEqual([{ threadId: run.nativeRef }])
        expect(server().sent('thread/turns/list')).toHaveLength(0)
      } finally {
        await adapter.dispose()
        vi.useRealTimers()
      }
    })

    it('unsubscribes and drops the session if a page fails after resume', async () => {
      const { adapter, server } = setup('simple', {}, (s) => {
        s.handlers.set('thread/items/list', () => new Reject('page failed'))
        s.handlers.set('thread/unsubscribe', () => ({}))
      }, recovery)
      await expect(adapter.reattach(run)).rejects.toThrow('page failed')
      expect(server().sent('thread/unsubscribe').map((m) => m['params'])).toEqual([{ threadId: run.nativeRef }])
      await expect(adapter.send(run.runId, msg('hi'))).rejects.toThrow(/No live Codex session/)
      await adapter.dispose()
    })
  })

  it('connected() starts the app-server and resolves once its handshake is done, sending nothing to any thread', async () => {
    let answer!: () => void
    const { adapter, server } = setup('simple', {}, (s) =>
      s.handlers.set('initialize', (_p, id) => {
        answer = () => s.emitLine({ id, result: { userAgent: 'codex-cli 1.0.0' } })
        return HOLD
      }),
    )
    let up = false
    const connecting = adapter.connected().then(() => (up = true))
    await vi.waitFor(() => expect(server().sent('initialize')).toHaveLength(1))
    expect(up).toBe(false)
    answer()
    await connecting
    expect(server().sent('thread/start')).toHaveLength(0)
  })

  it('a held initialize response fails start with a timeout message', async () => {
    const { adapter } = setup('simple', {}, (s) => s.handlers.set('initialize', () => HOLD), {
      callTimeoutMs: 40,
    })
    await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow('codex app-server did not respond to initialize within 40ms')
  })

  it('a Stop while the start still waits on the connection ends it at once: nothing reaches a thread', async () => {
    const { adapter, server, types } = setup('simple', {}, (s) => s.handlers.set('initialize', () => HOLD))
    const stop = new AbortController()
    const starting = adapter.start(cfg(), msg('hi'), stop.signal)
    await vi.waitFor(() => expect(server().sent('initialize')).toHaveLength(1))
    // The Stop aborts the send's signal first (the supervisor's outbox), then interrupts, which finds no session.
    stop.abort()
    await expect(adapter.interrupt('run-1')).resolves.toBeUndefined()
    await expect(starting).rejects.toBeInstanceOf(StoppedBeforeSendError)
    expect(server().sent('thread/start')).toHaveLength(0)
    expect(types()).toEqual([])
  })

  it('a Stop while thread/start is out ends the start; the thread answered after it gets no session and no message', async () => {
    let answer!: () => void
    const { adapter, server, types } = setup('simple', {}, (s) =>
      s.handlers.set('thread/start', (_p, id) => {
        answer = () => s.emitLine({ id, result: { thread: { id: 'thr-late' } } })
        return HOLD
      }),
    )
    const stop = new AbortController()
    const starting = adapter.start(cfg(), msg('hi'), stop.signal)
    await vi.waitFor(() => expect(server().sent('thread/start')).toHaveLength(1))
    stop.abort()
    await expect(starting).rejects.toBeInstanceOf(StoppedBeforeSendError)
    answer()
    await vi.waitFor(() => expect(server().sent('thread/unsubscribe').map((m) => m['params'])).toEqual([{ threadId: 'thr-late' }]))
    expect(server().sent('turn/start')).toHaveLength(0)
    expect(types()).toEqual([])
    await expect(adapter.send('run-1', msg('again'))).rejects.toThrow(/No live Codex session/)
  })

  it('a Stop while a resume waits on thread/resume ends the resume; the thread answered after it is let go', async () => {
    let answer!: () => void
    const { adapter, server } = setup('simple', {}, (s) =>
      s.handlers.set('thread/resume', (p, id) => {
        answer = () => s.emitLine({ id, result: { thread: { id: p['threadId'] } } })
        return HOLD
      }),
    )
    const stop = new AbortController()
    const resuming = adapter.resume({ ...cfg(), nativeRef: 'thr-old' }, stop.signal)
    await vi.waitFor(() => expect(server().sent('thread/resume')).toHaveLength(1))
    stop.abort()
    await expect(resuming).rejects.toBeInstanceOf(StoppedBeforeSendError)
    await expect(adapter.send('run-1', msg('again'))).rejects.toThrow(/No live Codex session/)
    answer()
    await vi.waitFor(() => expect(server().sent('thread/unsubscribe').map((m) => m['params'])).toEqual([{ threadId: 'thr-old' }]))
    await expect(adapter.send('run-1', msg('again'))).rejects.toThrow(/No live Codex session/)
  })

  it("a Stop while a resume sets the thread to the run's effort ends the resume: no session is added after it", async () => {
    const { adapter, server } = setup('simple', {}, (s) => s.handlers.set('thread/settings/update', () => HOLD))
    const stop = new AbortController()
    const resuming = adapter.resume({ ...cfg({ effort: 'high' }), nativeRef: 'thr-old' }, stop.signal)
    await vi.waitFor(() => expect(server().sent('thread/settings/update')).toHaveLength(1))
    stop.abort()
    await expect(resuming).rejects.toBeInstanceOf(StoppedBeforeSendError)
    await expect(adapter.send('run-1', msg('again'))).rejects.toThrow(/No live Codex session/)
  })

  it('a Stop ends both a start and a resume of the run that wait together', async () => {
    const { adapter, server } = setup('simple', {}, (s) => s.handlers.set('initialize', () => HOLD))
    // One Stop aborts every send on its way to the run.
    const stop = new AbortController()
    const resuming = adapter.resume({ ...cfg(), nativeRef: 'thr-old' }, stop.signal)
    const starting = adapter.start(cfg(), msg('hi'), stop.signal)
    await vi.waitFor(() => expect(server().sent('initialize')).toHaveLength(1))
    stop.abort()
    await expect(resuming).rejects.toBeInstanceOf(StoppedBeforeSendError)
    await expect(starting).rejects.toBeInstanceOf(StoppedBeforeSendError)
  })

  it('a Stop drops a connection still being made once no run waits on it, so the next start makes a new one', async () => {
    const { adapter, servers, types } = setup('simple', {}, (s, i) => {
      if (i === 0) s.handlers.set('initialize', () => HOLD)
    })
    const stop = new AbortController()
    const starting = adapter.start(cfg(), msg('hi'), stop.signal)
    await vi.waitFor(() => expect(servers[0]!.sent('initialize')).toHaveLength(1))
    stop.abort()
    await expect(starting).rejects.toBeInstanceOf(StoppedBeforeSendError)
    expect(servers[0]!.killed).toBe(true)
    await adapter.start(cfg({ runId: 'run-2' }), msg('hi'))
    expect(servers).toHaveLength(2)
    await vi.waitFor(() => expect(types()).toContain('turn.completed'))
  })

  it('a Stop keeps a connection still being made while another run waits on it', async () => {
    const { adapter, servers } = setup('simple', {}, (s) => s.handlers.set('initialize', () => HOLD))
    const stopFirst = new AbortController()
    const stopSecond = new AbortController()
    const first = adapter.start(cfg(), msg('hi'), stopFirst.signal)
    const second = adapter.start(cfg({ runId: 'run-2' }), msg('hi'), stopSecond.signal)
    second.catch(() => {})
    await vi.waitFor(() => expect(servers[0]!.sent('initialize')).toHaveLength(1))
    stopFirst.abort()
    await expect(first).rejects.toBeInstanceOf(StoppedBeforeSendError)
    expect(servers[0]!.killed).toBe(false)
    expect(servers).toHaveLength(1)
    stopSecond.abort()
    await expect(second).rejects.toBeInstanceOf(StoppedBeforeSendError)
    expect(servers[0]!.killed).toBe(true)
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

  it('starts the first turn with each image as a local file before the text; an image-only message adds only the policy after the image', async () => {
    const first = setup('simple')
    await first.adapter.start(cfg(), { text: 'What is in these?', images: images })
    expect((first.server().sent('turn/start')[0]!['params'] as Json)['input']).toEqual([...local, { type: 'text', text: 'What is in these?', text_elements: [] }, ticketContext])
    const imageOnly = setup('simple')
    await imageOnly.adapter.start(cfg(), { text: '', images: [images[0]!] })
    expect((imageOnly.server().sent('turn/start')[0]!['params'] as Json)['input']).toEqual([local[0], ticketContext])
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
      ticketContext,
    ])
    // A PDF-only message has just the file lines before the policy.
    const pdfOnly = setup('simple')
    await pdfOnly.adapter.start(cfg(), { text: '', images: [pdfs[0]!] })
    expect((pdfOnly.server().sent('turn/start')[0]!['params'] as Json)['input']).toEqual([{ type: 'text', text: lines.split('\n')[0], text_elements: [] }, ticketContext])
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
      ticketContext,
    ])
  })

  it('steers a running turn with the images, and starts the next turn with them once it ended', async () => {
    const { adapter, server, types, waitFor } = setup('simple', { holdAfter: (m) => m['method'] === 'turn/started' })
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => types().includes('turn.started'))
    server().handlers.set('turn/steer', (p) => ({ turnId: p['expectedTurnId'] }))
    await adapter.send('run-1', { text: 'also this', images: images })
    expect((server().sent('turn/steer')[0]!['params'] as Json)['input']).toEqual([...local, { type: 'text', text: 'also this', text_elements: [] }, ticketContext])
    server().release()
    await waitFor(() => types().includes('turn.completed'))
    server().handlers.set('turn/start', () => ({ turn: { id: 'turn-2', status: 'inProgress', items: [], error: null } }))
    await adapter.send('run-1', { text: 'next', images: [images[1]!] })
    expect((server().sent('turn/start')[1]!['params'] as Json)['input']).toEqual([local[1], { type: 'text', text: 'next', text_elements: [] }, ticketContext])
  })

  it('queues the images on a thread another process holds', async () => {
    const id = fixtureThreadId('simple')
    const { adapter, server } = setup('simple', {}, (s) =>
      s.handlers.set('thread/queue/add', (p) => ({ queuedSubmission: { id: 'q1', input: p['input'], clientUserMessageId: p['clientUserMessageId'], responsesapiClientMetadata: null } })),
    )
    await adapter.queueMessage(id, { text: 'See these', images: images })
    expect((server().sent('thread/queue/add')[0]!['params'] as Json)['input']).toEqual([...local, { type: 'text', text: 'See these', text_elements: [] }, queuedContext])
  })
})

describe('CodexAdapter skills and commands', () => {
  const PROBE = { name: 'probe-beta', description: 'Answers with BETA', path: '/private/x/probe-beta/SKILL.md', scope: 'user', enabled: true, pluginId: null }
  /** A skill only another provider reads, injected for Codex. */
  const FOREIGN = { name: 'probe-alpha', description: '', dir: '/x/probe-alpha', source: { dir: '/x', scope: 'global' as const, natives: ['claude' as const] } }

  const COMMAND_METHODS = new Set(['turn/start', 'turn/steer', 'turn/interrupt', 'thread/goal/set', 'thread/goal/clear', 'thread/compact/start', 'review/start'])

  /** An adapter whose app-server starts a thread per thread/start (thr-1, thr-2...) and a turn per turn/start, and lists `skills`. */
  afterEach(() => {
    vi.useRealTimers()
  })

  function skillSetup(skills: Json[] = [PROBE], extra: Partial<ConstructorParameters<typeof CodexAdapter>[0]> = {}) {
    const injected: string[] = []
    let threads = 0
    let turns = 0
    const t = setup(
      'simple',
      {},
      (s) => {
        s.handlers.set('thread/start', () => ({ thread: { id: `thr-${++threads}` }, serviceTier: 'default' }))
        s.handlers.set('turn/start', () => ({ turn: { id: `turn-${++turns}`, status: 'inProgress', items: [], error: null } }))
        s.handlers.set('turn/steer', (p) => ({ turnId: p['expectedTurnId'] }))
        s.handlers.set('turn/interrupt', () => ({}))
        s.handlers.set('skills/extraRoots/set', () => ({}))
        s.handlers.set('mcpServerStatus/list', () => ({ data: [], nextCursor: null }))
        s.handlers.set('thread/goal/set', () => ({ goal: { status: 'active' } }))
        s.handlers.set('skills/list', (p) => ({ data: [{ cwd: (p['cwds'] as string[])[0], skills, errors: [] }] }))
      },
      {
        injectSkills: async (folder: string) => {
          injected.push(folder)
          return { dir: `/inject${folder}`, skills: [] }
        },
        ...extra,
      },
    )
    /** The calls that set roots, list skills or start or steer a turn, in the order sent, with their roots or thread. */
    const order = () =>
      t.server().received.flatMap((m) => {
        const p = m['params'] as Json
        if (m['method'] === 'skills/extraRoots/set') return [`set ${(p['extraRoots'] as string[]).join(',') || '[]'}`]
        if (COMMAND_METHODS.has(String(m['method']))) return [`${String(m['method'])} ${String(p['threadId'])}`]
        if (m['method'] === 'skills/list') return [`list ${(p['cwds'] as string[]).join(',')}`]
        return []
      })
    /**
     * Waits until the adapter has handled every line the server wrote so far: a request's answer comes after them on the
     * same stream (deterministic, unlike a sleep).
     */
    const flush = () => t.adapter.call('mcpServerStatus/list', {})
    return { ...t, injected, order, flush }
  }

  it("sets the folder's roots before its turns, again only when another folder's changed them, and anew on a new connection", async () => {
    const { adapter, server, servers, order, injected } = skillSetup()
    await adapter.start(cfg({ folder: '/w/a' }), msg('hi'))
    await adapter.send('run-1', msg('also'))
    // The roots the server has are the folder's already: not set again. The injection is refreshed each time.
    expect(order()).toEqual(['set /inject/w/a', 'turn/start thr-1', 'turn/steer thr-1'])
    expect(injected).toEqual(['/w/a', '/w/a'])
    await adapter.start(cfg({ runId: 'b', folder: '/w/b' }), msg('other'))
    await adapter.send('run-1', msg('back'))
    expect(order().slice(3)).toEqual(['set /inject/w/b', 'turn/start thr-2', 'set /inject/w/a', 'turn/steer thr-1'])
    // A new connection may reach a server whose roots another connection set: set again before the next call.
    const first = server()
    const closed = new Promise((r) => first.once('close', r))
    first.die(1, ['boom'])
    await closed
    await adapter.folderCommands('/w/a')
    expect(servers).toHaveLength(2)
    expect(servers[1]!.received.filter((m) => m['method'] === 'skills/extraRoots/set').map((m) => (m['params'] as Json)['extraRoots'])).toEqual([['/inject/w/a']])
  })

  it('a set of the roots that fails or times out is sent again before the next call, even for the roots set before it', async () => {
    const { adapter, server, order } = skillSetup([PROBE], { callTimeoutMs: 100 })
    const sets = () => order().filter((o) => o.startsWith('set '))
    await adapter.folderCommands('/w/x')
    expect(sets()).toEqual(['set /inject/w/x'])
    // A set for another folder times out: the server may have applied it, so /w/x's roots are no longer known.
    server().handlers.set('skills/extraRoots/set', () => HOLD)
    await expect(adapter.start(cfg({ folder: '/w/a' }), msg('hi'))).rejects.toThrow(/did not respond to skills\/extraRoots\/set/)
    server().handlers.set('skills/extraRoots/set', () => ({}))
    await adapter.folderCommands('/w/x')
    expect(sets()).toEqual(['set /inject/w/x', 'set /inject/w/a', 'set /inject/w/x'])
    // A refused set likewise (the list it was for fails with it).
    server().handlers.set('skills/extraRoots/set', () => new Reject('busy'))
    await expect(adapter.folderCommands('/w/a')).rejects.toThrow('busy')
    server().handlers.set('skills/extraRoots/set', () => ({}))
    await adapter.start(cfg({ runId: 'r2', folder: '/w/x' }), msg('again'))
    expect(sets().slice(-2)).toEqual(['set /inject/w/a', 'set /inject/w/x'])
    expect(order().at(-1)).toBe('turn/start thr-2')
  })

  it('concurrent turns in two folders never interleave roots and turn start', async () => {
    const { adapter, server, order, injected, flush } = skillSetup()
    await adapter.start(cfg({ runId: 'a', folder: '/w/a' }), msg('one'))
    await adapter.start(cfg({ runId: 'b', folder: '/w/b' }), msg('two'))
    await adapter.interrupt('a')
    await adapter.interrupt('b')
    const before = order().length
    // turn/start for a is held: b's roots must wait until it answers.
    let heldId: unknown
    server().handlers.set('turn/start', (_p, id) => {
      if (heldId === undefined) {
        heldId = id
        return HOLD
      }
      return { turn: { id: 'turn-b', status: 'inProgress', items: [], error: null } }
    })
    const sendA = adapter.send('a', msg('again a'))
    const sendB = adapter.send('b', msg('again b'))
    await vi.waitFor(() => expect(heldId).toBeDefined())
    await flush()
    expect(order().slice(before)).toEqual(['set /inject/w/a', 'turn/start thr-1'])
    // b's skills were brought up to date meanwhile: only setting its roots and its turn wait for the lock.
    expect(injected.filter((f) => f === '/w/b')).toHaveLength(2)
    server().emitLine({ id: heldId, result: { turn: { id: 'turn-a', status: 'inProgress', items: [], error: null } } })
    await Promise.all([sendA, sendB])
    expect(order().slice(before)).toEqual(['set /inject/w/a', 'turn/start thr-1', 'set /inject/w/b', 'turn/start thr-2'])
  })

  it('a failed turn/start releases the lock for the next turn', async () => {
    const { adapter, server, order } = skillSetup()
    await adapter.start(cfg({ runId: 'a', folder: '/w/a' }), msg('one'))
    await adapter.interrupt('a')
    server().handlers.set('turn/start', () => new Reject('busy'))
    await expect(adapter.send('a', msg('fails'))).rejects.toThrow(/busy/)
    server().handlers.set('turn/start', () => ({ turn: { id: 'turn-9', status: 'inProgress', items: [], error: null } }))
    await adapter.send('a', msg('works'))
    // The roots stayed the folder's: both went under them, and the second was not held behind the first.
    expect(order().slice(-2)).toEqual(['turn/start thr-1', 'turn/start thr-1'])
    expect(order().filter((o) => o.startsWith('set ')).at(-1)).toBe('set /inject/w/a')
  })

  it('a turn/start that never answers, nor lands, releases the lock at the landing cap (S4)', async () => {
    const { adapter, server, order } = skillSetup([PROBE], { callTimeoutMs: 200, landingTimeoutMs: 200 })
    await adapter.start(cfg({ runId: 'a', folder: '/w/a' }), msg('one'))
    await adapter.start(cfg({ runId: 'b', folder: '/w/b' }), msg('two'))
    await adapter.interrupt('a')
    await adapter.interrupt('b')
    server().handlers.set('turn/start', (p) => (p['threadId'] === 'thr-1' ? HOLD : { turn: { id: 'turn-b', status: 'inProgress', items: [], error: null } }))
    const sendA = adapter.send('a', msg('hangs'))
    const sendB = adapter.send('b', msg('waits'))
    await expect(sendA).rejects.toThrow(/did not respond to turn\/start/)
    await sendB
    expect(order().slice(-2)).toEqual(['set /inject/w/b', 'turn/start thr-2'])
  })

  it('a skill command becomes a typed skill input', async () => {
    const { adapter, server, order } = skillSetup()
    await adapter.start(cfg({ folder: '/w/a' }), msg('hi'))
    await adapter.interrupt('run-1')
    await adapter.send('run-1', { text: '/probe-beta hello', images: [], command: { name: 'probe-beta', args: 'hello' } })
    expect((server().sent('turn/start')[1]!['params'] as Json)['input']).toEqual([
      { type: 'skill', name: 'probe-beta', path: '/private/x/probe-beta/SKILL.md' },
      { type: 'text', text: '/probe-beta hello', text_elements: [] },
      ticketContext,
    ])
    // The path is looked up under the folder's roots (set at the start, unchanged since), in the same hold as the turn.
    expect(order().slice(-2)).toEqual(['list /w/a', 'turn/start thr-1'])
    expect(order().filter((o) => o.startsWith('set ')).at(-1)).toBe('set /inject/w/a')
    expect(server().sent('skills/list').at(-1)!['params']).toEqual({ cwds: ['/w/a'], forceReload: true })
  })

  it('a first message that calls a skill starts the thread with the skill input', async () => {
    const { adapter, server } = skillSetup()
    await adapter.start(cfg({ folder: '/w/a' }), { text: '/probe-beta', images: [], command: { name: 'probe-beta', args: '' } })
    expect((server().sent('turn/start')[0]!['params'] as Json)['input']).toEqual([
      { type: 'skill', name: 'probe-beta', path: '/private/x/probe-beta/SKILL.md' },
      { type: 'text', text: '/probe-beta', text_elements: [] },
      ticketContext,
    ])
  })

  it('a skill gone since the menu listed it fails clearly', async () => {
    const { adapter, server } = skillSetup([])
    await adapter.start(cfg({ folder: '/w/a' }), msg('hi'))
    await adapter.interrupt('run-1')
    await expect(adapter.send('run-1', { text: '/probe-beta hello', images: [], command: { name: 'probe-beta', args: 'hello' } })).rejects.toThrow(
      'The skill probe-beta is no longer available',
    )
    expect(server().sent('turn/start')).toHaveLength(1)
  })

  describe('skills named mid-prompt', () => {
    const skill = (name: string) => ({ ...PROBE, name, description: '', path: `/private/x/${name}/SKILL.md` })
    const SKILLS = [PROBE, skill('simplify'), skill('code-review')]
    const input = (name: string) => ({ type: 'skill', name, path: `/private/x/${name}/SKILL.md` })
    const text = (t: string) => ({ type: 'text', text: t, text_elements: [] })
    const turnInputs = (server: () => FakeAppServer) => server().sent('turn/start').map((m) => (m['params'] as Json)['input'])
    /** A message as main hands it over: its `/name` words read from Chad's text where it entered (mentioned). */
    const typed = (t: string, command?: SlashCall): UserMessage => mentioned({ text: t, images: [], ...(command ? { command } : {}) })

    it('each becomes a skill input, in order and once, after the called skill, from one skills/list', async () => {
      const { adapter, server, order } = skillSetup(SKILLS)
      await adapter.start(cfg({ folder: '/w/a' }), msg('hi'))
      await adapter.interrupt('run-1')
      const said = '/probe-beta then /code-review the diff, then /simplify, and /code-review again; also /probe-beta.'
      await adapter.send('run-1', typed(said, { name: 'probe-beta', args: said.slice('/probe-beta '.length) }))
      expect(turnInputs(server)[1]).toEqual([input('probe-beta'), input('code-review'), input('simplify'), text(said), ticketContext])
      expect(order().slice(-2)).toEqual(['list /w/a', 'turn/start thr-1'])
    })

    it('a steer into the running turn carries them too', async () => {
      const { adapter, server } = skillSetup(SKILLS)
      await adapter.start(cfg({ folder: '/w/a' }), msg('hi'))
      await adapter.send('run-1', typed('and /simplify it'))
      expect((server().sent('turn/steer')[0]!['params'] as Json)['input']).toEqual([input('simplify'), text('and /simplify it'), ticketContext])
    })

    it('a /word that names no skill, and a path or URL, stay text with no skill input and no error', async () => {
      const { adapter, server } = skillSetup(SKILLS)
      await adapter.start(cfg({ folder: '/w/a' }), msg('hi'))
      await adapter.interrupt('run-1')
      const said = 'read /usr/bin/env and a/b at http://x/simplify, then /nope or /etc/hosts'
      await adapter.send('run-1', typed(said))
      expect(turnInputs(server)[1]).toEqual([text(said), ticketContext])
      // /nope is a candidate, so the folder's skills were listed, once.
      expect(server().sent('skills/list')).toHaveLength(1)
    })

    it('a message with no /name token lists no skills', async () => {
      const { adapter, server } = skillSetup(SKILLS)
      await adapter.start(cfg({ folder: '/w/a' }), typed('fix a/b and see http://x/simplify'))
      await adapter.send('run-1', typed('and src/main/x.ts too'))
      expect(server().sent('skills/list')).toHaveLength(0)
      expect(turnInputs(server)[0]).toEqual([text('fix a/b and see http://x/simplify'), ticketContext])
    })

    it("a new session's first message gets them", async () => {
      const { adapter, server } = skillSetup(SKILLS)
      await adapter.start(cfg({ folder: '/w/a' }), typed('please run /simplify on the diff then /code-review.'))
      expect(turnInputs(server)[0]).toEqual([input('simplify'), input('code-review'), text('please run /simplify on the diff then /code-review.'), ticketContext])
    })

    it('a skills list that fails never holds back a message that calls no skill; it still fails one that does', async () => {
      const { adapter, server } = skillSetup(SKILLS)
      await adapter.start(cfg({ folder: '/w/a' }), msg('hi'))
      await adapter.interrupt('run-1')
      server().handlers.set('skills/list', () => new Reject('skills folder unreadable'))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await adapter.send('run-1', typed('put it in /tmp then /simplify'))
        expect(turnInputs(server)[1]).toEqual([text('put it in /tmp then /simplify'), ticketContext])
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('go as text: skills folder unreadable'))
        await adapter.interrupt('run-1')
        await expect(adapter.send('run-1', { text: '/simplify now', images: [], command: { name: 'simplify', args: 'now' } })).rejects.toThrow('skills folder unreadable')
        expect(server().sent('turn/start')).toHaveLength(2)
      } finally {
        warn.mockRestore()
      }
    })

    it("a /name only in context joined to Chad's words (carried shell output, a handoff's packet) loads no skill", async () => {
      const { adapter, server } = skillSetup(SKILLS)
      await adapter.start(cfg({ folder: '/w/a' }), msg('hi'))
      await adapter.interrupt('run-1')
      // Mentions are read before the context joins: Chad's words named none.
      const sent = { ...typed('look at the output'), text: '$ cat notes\nuse /simplify here\n\nlook at the output' }
      await adapter.send('run-1', sent)
      expect(turnInputs(server)[1]).toEqual([text(sent.text), ticketContext])
      expect(server().sent('skills/list')).toHaveLength(0)
    })

    it('of two skills with one name, the first Codex lists is the one handed over, as the menu shows it', async () => {
      const { adapter, server } = skillSetup([skill('simplify'), { ...skill('simplify'), path: '/private/y/simplify/SKILL.md' }])
      await adapter.start(cfg({ folder: '/w/a' }), typed('then /simplify'))
      expect(turnInputs(server)[0]).toEqual([input('simplify'), text('then /simplify'), ticketContext])
    })

    it("only the called skill's absence fails the send", async () => {
      const { adapter, server } = skillSetup([skill('simplify')])
      await adapter.start(cfg({ folder: '/w/a' }), msg('hi'))
      await adapter.interrupt('run-1')
      const said = '/probe-beta then /simplify'
      await expect(adapter.send('run-1', { text: said, images: [], command: { name: 'probe-beta', args: 'then /simplify' } })).rejects.toThrow(
        'The skill probe-beta is no longer available',
      )
      expect(server().sent('turn/start')).toHaveLength(1)
    })
  })

  it('slashMentions finds /name tokens at the start or after whitespace, without trailing punctuation', () => {
    expect(slashMentions('please run /simplify on the diff then /code-review')).toEqual(['simplify', 'code-review'])
    // Repeats are kept; the adapter hands each skill over once.
    expect(slashMentions('/a /b\n/a\t/c')).toEqual(['a', 'b', 'a', 'c'])
    expect(slashMentions('/simplify, /review. /y!? /z: (see /w)')).toEqual(['simplify', 'review', 'y', 'z', 'w'])
    // A slash after anything but whitespace starts no token, a parenthesis included.
    expect(slashMentions('(/x) [/y] "/z"')).toEqual([])
    expect(slashMentions('/plugin:skill and /a.b')).toEqual(['plugin:skill', 'a.b'])
    expect(slashMentions('/usr/bin a/b http://x/y x/ / /. path/ /tmp/')).toEqual([])
    expect(slashMentions('')).toEqual([])
  })

  it('/goal sets the goal, /goal clear clears it, and a bare /goal asks for an objective', async () => {
    const { adapter, server } = skillSetup()
    await adapter.start(cfg(), msg('hi'))
    server().handlers.set('thread/goal/clear', () => ({ cleared: true }))
    await adapter.send('run-1', { text: '/goal ship it', images: [], command: { name: 'goal', args: 'ship it' } })
    expect(server().sent('thread/goal/set')[0]!['params']).toEqual({ threadId: 'thr-1', objective: 'ship it', origin: 'user' })
    await adapter.send('run-1', { text: '/goal clear', images: [], command: { name: 'goal', args: 'clear' } })
    expect(server().sent('thread/goal/clear')[0]!['params']).toEqual({ threadId: 'thr-1', origin: 'user' })
    await expect(adapter.send('run-1', { text: '/goal', images: [], command: { name: 'goal', args: '' } })).rejects.toThrow('Type an objective after /goal')
    expect(server().sent('thread/goal/set')).toHaveLength(1)
    // Commands are not messages: no steer.
    expect(server().sent('turn/steer')).toHaveLength(0)
  })

  it("commands that can start a turn run under the folder's roots; /goal clear does not", async () => {
    const { adapter, server, order } = skillSetup()
    await adapter.start(cfg({ folder: '/w/a' }), msg('hi'))
    await adapter.interrupt('run-1')
    // Another folder's run takes the roots between the commands, so each command shows whether it sets them back.
    await adapter.start(cfg({ runId: 'b', folder: '/w/b' }), msg('other'))
    const other = () => adapter.send('b', msg('more'))
    server().handlers.set('thread/goal/clear', () => ({ cleared: true }))
    server().handlers.set('thread/compact/start', () => ({}))
    server().handlers.set('review/start', () => ({ turn: { id: 'turn-r', status: 'inProgress', items: [], error: null }, reviewThreadId: 'thr-1' }))
    const before = order().length
    await adapter.send('run-1', { text: '/goal ship it', images: [], command: { name: 'goal', args: 'ship it' } })
    await other()
    await adapter.send('run-1', { text: '/goal clear', images: [], command: { name: 'goal', args: 'clear' } })
    await adapter.send('run-1', { text: '/compact', images: [], command: { name: 'compact', args: '' } })
    await other()
    await adapter.send('run-1', { text: '/review', images: [], command: { name: 'review', args: '' } })
    expect(order().slice(before)).toEqual([
      'set /inject/w/a',
      'thread/goal/set thr-1',
      'set /inject/w/b',
      'turn/steer thr-2',
      'thread/goal/clear thr-1',
      'set /inject/w/a',
      'thread/compact/start thr-1',
      'set /inject/w/b',
      'turn/steer thr-2',
      'set /inject/w/a',
      'review/start thr-1',
    ])
  })

  it('a first message that is a command starts the thread, then runs the command', async () => {
    const { adapter, server } = skillSetup()
    await adapter.start(cfg(), { text: '/goal ship it', images: [], command: { name: 'goal', args: 'ship it' } })
    expect(server().sent('thread/goal/set')[0]!['params']).toEqual({ threadId: 'thr-1', objective: 'ship it', origin: 'user' })
    expect(server().sent('turn/start')).toHaveLength(0)
  })

  it('/compact calls thread/compact/start; /review reviews uncommitted changes, or what the arguments describe', async () => {
    const { adapter, server } = skillSetup()
    await adapter.start(cfg(), msg('hi'))
    await adapter.interrupt('run-1')
    server().handlers.set('thread/compact/start', () => ({}))
    server().handlers.set('review/start', () => ({ turn: { id: 'turn-r', status: 'inProgress', items: [], error: null }, reviewThreadId: 'thr-1' }))
    await adapter.send('run-1', { text: '/compact', images: [], command: { name: 'compact', args: '' } })
    expect(server().sent('thread/compact/start')[0]!['params']).toEqual({ threadId: 'thr-1' })
    await adapter.send('run-1', { text: '/review', images: [], command: { name: 'review', args: '' } })
    await adapter.send('run-1', { text: '/review the auth flow', images: [], command: { name: 'review', args: 'the auth flow' } })
    expect(server().sent('review/start').map((m) => m['params'])).toEqual([
      { threadId: 'thr-1', target: { type: 'uncommittedChanges' } },
      { threadId: 'thr-1', target: { type: 'custom', instructions: 'the auth flow' } },
    ])
  })

  it('Stop pauses an active goal, even with no turn running; with no active goal, no goal call', async () => {
    const { adapter, server, flush } = skillSetup()
    await adapter.start(cfg(), msg('hi'))
    // No goal: interrupt only.
    await adapter.interrupt('run-1')
    expect(server().sent('turn/interrupt')).toHaveLength(1)
    expect(server().sent('thread/goal/set')).toHaveLength(0)

    const goal = (status: string) => ({ threadId: 'thr-1', objective: 'ship it', status, tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 })
    server().emitLine({ method: 'thread/goal/updated', params: { threadId: 'thr-1', turnId: null, goal: goal('active') } })
    // Codex starts a turn toward the goal by itself.
    server().emitLine({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: 'turn-g', status: 'inProgress', items: [], error: null } } })
    await vi.waitFor(() => expect(adapter.activeThreads()).toHaveLength(1))
    await adapter.interrupt('run-1')
    expect(server().sent('thread/goal/set').map((m) => m['params'])).toEqual([{ threadId: 'thr-1', status: 'paused', origin: 'user' }])
    expect(server().sent('turn/interrupt').at(-1)!['params']).toEqual({ threadId: 'thr-1', turnId: 'turn-g' })

    // Paused: a second Stop sends no goal call. Active again with no turn running: Stop still pauses it.
    await adapter.interrupt('run-1')
    expect(server().sent('thread/goal/set')).toHaveLength(1)
    server().emitLine({ method: 'thread/goal/updated', params: { threadId: 'thr-1', turnId: null, goal: goal('active') } })
    await flush()
    await adapter.interrupt('run-1')
    await vi.waitFor(() => expect(server().sent('thread/goal/set')).toHaveLength(2))
    expect(server().sent('turn/interrupt')).toHaveLength(2)

    // A cleared goal is not paused.
    server().emitLine({ method: 'thread/goal/updated', params: { threadId: 'thr-1', turnId: null, goal: goal('active') } })
    server().emitLine({ method: 'thread/goal/cleared', params: { threadId: 'thr-1' } })
    await flush()
    await adapter.interrupt('run-1')
    await flush()
    expect(server().sent('thread/goal/set')).toHaveLength(2)
  })

  it('Stop sends the goal pause ahead of the interrupt and waits for its answer (C2)', async () => {
    const { adapter, server, order, flush } = skillSetup()
    await adapter.start(cfg(), msg('hi'))
    let answer!: () => void
    server().handlers.set('thread/goal/set', (_p, id) => {
      answer = () => server().emitLine({ id, result: { goal: { status: 'paused' } } })
      return HOLD
    })
    server().emitLine({ method: 'thread/goal/updated', params: { threadId: 'thr-1', turnId: null, goal: { status: 'active' } } })
    await flush()
    let done = false
    const stopping = adapter.interrupt('run-1').then((r) => {
      done = true
      return r
    })
    await vi.waitFor(() => expect(order().slice(-2)).toEqual(['thread/goal/set thr-1', 'turn/interrupt thr-1']))
    await flush()
    expect(done).toBe(false)
    answer()
    await expect(stopping).resolves.toEqual({ unfinished: false })
  })

  it('a goal pause Codex refuses is a Stop shortfall, and the goal stays active so the next Stop tries again (C2)', async () => {
    const { adapter, server, flush } = skillSetup()
    await adapter.start(cfg(), msg('hi'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    server().handlers.set('thread/goal/set', () => new Reject('goal store locked'))
    server().emitLine({ method: 'thread/goal/updated', params: { threadId: 'thr-1', turnId: null, goal: { status: 'active' } } })
    await flush()
    // The goal still runs: Stop has something left to stop (R4).
    await expect(adapter.interrupt('run-1')).resolves.toEqual({ shortfall: expect.stringMatching(/could not pause.*goal store locked/), unfinished: true })
    await expect(adapter.interrupt('run-1')).resolves.toEqual({ shortfall: expect.stringMatching(/could not pause/), unfinished: true })
    expect(server().sent('thread/goal/set')).toHaveLength(2)
    server().handlers.set('thread/goal/set', () => ({ goal: { status: 'paused' } }))
    await expect(adapter.interrupt('run-1')).resolves.toEqual({ unfinished: false })
    await adapter.interrupt('run-1')
    expect(server().sent('thread/goal/set')).toHaveLength(3)
    warn.mockRestore()
  })

  it("a Stop retried with no session of the run's (a restart, a lost connection) settles the stored thread's goal; unknown, the retry stays (F4)", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const goals = new Map<string, string | null | Reject>([['thr-a', 'active'], ['thr-p', 'paused'], ['thr-n', null], ['thr-x', new Reject('thread not loaded')]])
    // No session of any run: the first call connects.
    const { adapter, server } = setup('simple', {}, (srv) => {
      srv.handlers.set('thread/goal/get', (p) => {
        const g = goals.get(String(p['threadId']))
        return g instanceof Reject ? g : { goal: g ? { threadId: p['threadId'], status: g } : null }
      })
      srv.handlers.set('thread/goal/set', () => ({ goal: { status: 'paused' } }))
    })
    const retry = (runId: string, thread: string) => adapter.interrupt(runId, { ...cfg({ runId }), nativeRef: thread })
    // Active: paused, and the Stop is settled.
    await expect(retry('run-a', 'thr-a')).resolves.toEqual({ unfinished: false })
    expect(server().sent('thread/goal/set').map((m) => m['params'])).toEqual([{ threadId: 'thr-a', status: 'paused', origin: 'user' }])
    // Already paused, or no goal: confirmed, nothing set.
    await expect(retry('run-p', 'thr-p')).resolves.toEqual({ unfinished: false })
    await expect(retry('run-n', 'thr-n')).resolves.toEqual({ unfinished: false })
    expect(server().sent('thread/goal/set')).toHaveLength(1)
    // Unreadable: the state is unknown, so the retry stays offered.
    await expect(retry('run-x', 'thr-x')).resolves.toEqual({ shortfall: expect.stringMatching(/could not read this thread's goal.*thread not loaded/), unfinished: true })
    // A refused pause also keeps it.
    server().handlers.set('thread/goal/set', () => new Reject('goal store locked'))
    await expect(retry('run-a', 'thr-a')).resolves.toEqual({ shortfall: expect.stringMatching(/could not pause.*goal store locked/), unfinished: true })
    warn.mockRestore()
  })

  it('a goal that stops being active by other means (cleared by /goal clear, paused, completed) says Stop is settled (F6)', async () => {
    const { adapter, server, events, flush } = skillSetup()
    await adapter.start(cfg(), msg('hi'))
    const settled = () => events.filter((x) => x.e.type === 'stop.settled').length
    const goal = (status: string) => ({ threadId: 'thr-1', objective: 'ship it', status, tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 })
    server().emitLine({ method: 'thread/goal/updated', params: { threadId: 'thr-1', turnId: null, goal: goal('active') } })
    await flush()
    expect(settled()).toBe(0)
    server().emitLine({ method: 'thread/goal/updated', params: { threadId: 'thr-1', turnId: null, goal: goal('complete') } })
    await flush()
    expect(settled()).toBe(1)
    server().emitLine({ method: 'thread/goal/updated', params: { threadId: 'thr-1', turnId: null, goal: goal('active') } })
    server().emitLine({ method: 'thread/goal/cleared', params: { threadId: 'thr-1' } })
    await flush()
    expect(settled()).toBe(2)
    // /goal clear answered: settled, whether or not Codex says so after.
    server().emitLine({ method: 'thread/goal/updated', params: { threadId: 'thr-1', turnId: null, goal: goal('active') } })
    await flush()
    server().handlers.set('thread/goal/clear', () => ({ cleared: true }))
    await adapter.send('run-1', { text: '/goal clear', images: [], command: { name: 'goal', args: 'clear' } })
    expect(settled()).toBe(3)
    // Nothing left for a Stop to pause.
    await expect(adapter.interrupt('run-1')).resolves.toEqual({ unfinished: false })
    expect(server().sent('thread/goal/set')).toHaveLength(0)
  })

  it('a resumed or reattached thread with an active goal is paused by Stop; a Codex without goals has none', async () => {
    const goalOf = new Map<string, string | null>([['thr-g', 'active'], ['thr-p', 'paused'], ['thr-n', null]])
    const { adapter, server, flush } = skillSetup([PROBE], {
      storedItemIds: () => [],
      lastUserTurn: () => ({ lastUserText: null, lastUserAt: null }),
    })
    await adapter.folderCommands('/w/a') // connects
    server().handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'], turns: [{ id: 'turn-x', status: 'inProgress', items: [], error: null }] } }))
    server().handlers.set('thread/goal/get', (p) => {
      const status = goalOf.get(String(p['threadId']))
      return status === undefined ? new Reject('unknown variant `thread/goal/get`', -32601) : { goal: status === null ? null : { status } }
    })
    await adapter.resume({ ...cfg({ runId: 'g' }), nativeRef: 'thr-g' })
    await adapter.resume({ ...cfg({ runId: 'p' }), nativeRef: 'thr-p' })
    await adapter.resume({ ...cfg({ runId: 'n' }), nativeRef: 'thr-n' })
    await adapter.resume({ ...cfg({ runId: 'old' }), nativeRef: 'thr-old' })
    expect(await adapter.reattach({ ...cfg({ runId: 'r' }), nativeRef: 'thr-g' })).toBe('attached')
    await vi.waitFor(() => expect(server().sent('thread/goal/get')).toHaveLength(5))
    await flush()
    for (const run of ['g', 'p', 'n', 'old', 'r']) await adapter.interrupt(run)
    await flush()
    expect(server().sent('thread/goal/set').map((m) => (m['params'] as Json)['threadId'])).toEqual(['thr-g', 'thr-g'])
  })

  it('a steer that times out fails instead of starting a second turn', async () => {
    const { adapter, server, order } = skillSetup([PROBE], { callTimeoutMs: 100 })
    await adapter.start(cfg(), msg('hi'))
    server().handlers.set('turn/steer', () => {
      // The turn ends while the steer goes unanswered.
      server().emitLine({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } } })
      return HOLD
    })
    await expect(adapter.send('run-1', msg('also'))).rejects.toThrow(/did not respond to turn\/steer/)
    expect(server().sent('turn/start')).toHaveLength(1)
    // A refused steer after the turn ended still starts the next turn.
    server().emitLine({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: 'turn-2', status: 'inProgress', items: [], error: null } } })
    await vi.waitFor(() => expect(adapter.activeThreads()).toHaveLength(1))
    server().handlers.set('turn/steer', () => {
      server().emitLine({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-2', status: 'completed', items: [], error: null } } })
      return new Reject('no active turn to steer')
    })
    const onNewTurn = vi.fn(() => msg('new request'))
    await adapter.send('run-1', msg('again'), undefined, onNewTurn)
    expect(onNewTurn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(server().sent('turn/start').at(-1))).toContain('new request')
    expect(order().slice(-2)).toEqual(['turn/steer thr-1', 'turn/start thr-1'])
  })

  it('a Stop while a refused steer is answered keeps the message from starting the next turn (R2)', async () => {
    const { adapter, server } = skillSetup([PROBE])
    await adapter.start(cfg(), msg('hi'))
    server().emitLine({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: 'turn-1', status: 'inProgress', items: [], error: null } } })
    await vi.waitFor(() => expect(adapter.activeThreads()).toHaveLength(1))
    // The send's signal, which the supervisor aborts as a Stop begins.
    const stop = new AbortController()
    server().handlers.set('turn/steer', () => {
      // The turn ends and Chad presses Stop before Codex answers the steer.
      server().emitLine({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } } })
      stop.abort()
      void adapter.interrupt('run-1')
      return new Reject('no active turn to steer')
    })
    await expect(adapter.send('run-1', msg('also'), stop.signal)).rejects.toBeInstanceOf(StoppedBeforeSendError)
    expect(server().sent('turn/start')).toHaveLength(1)
  })

  it('an injection that never finishes fails the turn at the call deadline and releases the lock', async () => {
    let hang = true
    const { adapter, server, order } = skillSetup([PROBE], {
      callTimeoutMs: 100,
      injectSkills: (folder: string) => (hang ? new Promise<never>(() => {}) : Promise.resolve({ dir: `/inject${folder}`, skills: [] })),
    })
    await expect(adapter.start(cfg({ folder: '/w/a' }), msg('hi'))).rejects.toThrow('Orbit could not prepare the skills for /w/a within 100 ms')
    expect(server().sent('turn/start')).toHaveLength(0)
    hang = false
    await adapter.send('run-1', msg('again'))
    expect(order()).toEqual(['set /inject/w/a', 'turn/start thr-1'])
  })

  it('a Codex without skills/extraRoots/set fails the turn saying it needs a newer Codex', async () => {
    const { adapter, server } = skillSetup([PROBE], { injectSkills: async (folder: string) => ({ dir: `/inject${folder}`, skills: [FOREIGN] }) })
    await adapter.folderCommands('/w/a') // connects
    // Any other failure to set the roots fails the turn as it is.
    server().handlers.set('skills/extraRoots/set', () => new Reject('disk full'))
    await expect(adapter.start(cfg({ folder: '/w/b' }), msg('hi'))).rejects.toThrow('disk full')
    server().handlers.set('skills/extraRoots/set', () => new Reject('unknown variant `skills/extraRoots/set`', -32600))
    await expect(adapter.start(cfg({ runId: 'r2' }), msg('hi'))).rejects.toThrow(NO_SKILL_ROOTS)
  })

  it('a Codex without skills/extraRoots/set runs a normal turn that has nothing to inject, and is not asked again (A7)', async () => {
    const { adapter, server } = skillSetup()
    await adapter.folderCommands('/w/a') // connects
    server().handlers.set('skills/extraRoots/set', () => new Reject('unknown variant `skills/extraRoots/set`', -32601))
    await adapter.start(cfg({ folder: '/w/b' }), msg('hi'))
    expect(server().sent('turn/start')).toHaveLength(1)
    const sets = server().sent('skills/extraRoots/set').length
    await adapter.start(cfg({ runId: 'b', folder: '/w/c' }), msg('other'))
    expect(server().sent('turn/start')).toHaveLength(2)
    expect(server().sent('skills/extraRoots/set')).toHaveLength(sets)
  })

  it('a tool-less turn on a Codex without skills/extraRoots/set goes on, with nothing to clear', async () => {
    const { adapter, server } = skillSetup()
    await adapter.folderCommands('/w/a') // connects
    // Any other failure to clear the roots fails the tool-less turn.
    server().handlers.set('skills/extraRoots/set', () => new Reject('disk full'))
    await expect(adapter.start(cfg({ runId: 'f', tools: 'none' }), msg('task'))).rejects.toThrow('disk full')
    server().handlers.set('skills/extraRoots/set', () => new Reject('unknown variant `skills/extraRoots/set`', -32601))
    await adapter.start(cfg({ tools: 'none' }), msg('task'))
    await adapter.send('run-1', msg('more'))
    expect(server().sent('turn/start')).toHaveLength(1)
    expect(server().sent('turn/steer')).toHaveLength(1)
  })

  it('a turn/start past its deadline keeps the roots until the turn lands, and the roots are set again after (S4)', async () => {
    const { adapter, server, order, flush } = skillSetup([PROBE], { callTimeoutMs: 100, landingTimeoutMs: 5000 })
    await adapter.folderCommands('/w/a') // connects
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    server().handlers.set('turn/start', () => HOLD)
    const first = adapter.start(cfg({ folder: '/w/a' }), msg('hi'))
    const failed = expect(first).rejects.toThrow(/did not respond to turn\/start/)
    await vi.waitFor(() => expect(server().sent('turn/start')).toHaveLength(1))
    // Past its deadline, the first turn may still start under /w/a's roots: the other folder's wait.
    await vi.advanceTimersByTimeAsync(150)
    server().handlers.set('turn/start', () => ({ turn: { id: 'turn-b', status: 'inProgress', items: [], error: null } }))
    const other = adapter.start(cfg({ runId: 'b', folder: '/w/b' }), msg('other'))
    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    await flush()
    expect(order().filter((o) => o.startsWith('set ')).at(-1)).toBe('set /inject/w/a')
    vi.useRealTimers()
    server().emitLine({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: 'turn-late', status: 'inProgress', items: [], error: null } } })
    await failed
    await other
    expect(order().slice(-2)).toEqual(['set /inject/w/b', 'turn/start thr-2'])
  })

  it('a connection that dies while a timed-out turn/start waits to land releases the roots lock at once (R3)', async () => {
    const { adapter, server } = skillSetup([PROBE], { callTimeoutMs: 100, landingTimeoutMs: 60_000 })
    await adapter.folderCommands('/w/a') // connects
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    server().handlers.set('turn/start', () => HOLD)
    let settled = false
    const first = adapter.start(cfg({ folder: '/w/a' }), msg('hi')).finally(() => (settled = true))
    const failed = expect(first).rejects.toThrow(/did not respond to turn\/start/)
    await vi.waitFor(() => expect(server().sent('turn/start')).toHaveLength(1))
    // Past its deadline: the call waits for the turn to land, holding the roots lock.
    await vi.advanceTimersByTimeAsync(150)
    expect(settled).toBe(false)
    // The connection dies: no turn can land on it now, so the wait ends without the landing cap.
    server().die(1, ['boom'])
    await vi.waitFor(() => expect(settled).toBe(true))
    vi.useRealTimers()
    await failed
  })

  it('a turn/start past its deadline holds the roots at most the landing cap, and leaves them to be set again (S4)', async () => {
    const { adapter, server, order } = skillSetup([PROBE], { callTimeoutMs: 100, landingTimeoutMs: 200 })
    await adapter.folderCommands('/w/a') // connects
    server().handlers.set('turn/start', () => HOLD)
    await expect(adapter.start(cfg({ folder: '/w/a' }), msg('hi'))).rejects.toThrow(/did not respond to turn\/start/)
    server().handlers.set('turn/start', () => ({ turn: { id: 'turn-2', status: 'inProgress', items: [], error: null } }))
    await adapter.start(cfg({ runId: 'b', folder: '/w/a' }), msg('again'))
    // Same folder, but the roots were forgotten: set again before the turn.
    expect(order().slice(-2)).toEqual(['set /inject/w/a', 'turn/start thr-2'])
  })

  /** A run in /w/a whose turn/start (thr-1) passes its deadline and waits to land; every other turn/start answers. */
  async function landingSetup() {
    const t = skillSetup([PROBE], { callTimeoutMs: 100, landingTimeoutMs: 60_000 })
    await t.adapter.folderCommands('/w/a') // connects, under /w/a's roots
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let turns = 0
    t.server().handlers.set('turn/start', (p) =>
      p['threadId'] === 'thr-1' && turns++ === 0 ? HOLD : { turn: { id: `turn-${String(p['threadId'])}-${turns}`, status: 'inProgress', items: [], error: null } },
    )
    let settled = false
    const first = t.adapter.start(cfg({ runId: 'a', folder: '/w/a' }), msg('hi')).finally(() => (settled = true))
    const failed = expect(first).rejects.toThrow(/did not respond to turn\/start/)
    await vi.waitFor(() => expect(t.server().sent('turn/start')).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(150)
    /** Back on real timers, the late turn lands, and the first send fails. */
    const land = async () => {
      vi.useRealTimers()
      t.server().emitLine({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: 'turn-late', status: 'inProgress', items: [], error: null } } })
      await failed
    }
    return { ...t, land, settled: () => settled }
  }

  it('during a landing, a send that needs the same roots goes on at once, without setting them again', async () => {
    const { adapter, order, land, settled } = await landingSetup()
    const before = order().length
    await adapter.start(cfg({ runId: 'b', folder: '/w/a' }), msg('same folder'))
    expect(order().slice(before)).toEqual(['turn/start thr-2'])
    // The late turn still waits to land, and its send has not failed yet.
    expect(settled()).toBe(false)
    await land()
    // Once landed, the roots are set again before the next call, as after any landing.
    await adapter.send('b', msg('more'))
    expect(order().slice(-2)).toEqual(['set /inject/w/a', 'turn/steer thr-2'])
  })

  it('during a landing, a send that needs other roots, or on the landing thread, waits for the turn to land', async () => {
    const { adapter, server, order, flush, land } = await landingSetup()
    const before = order().length
    let otherDone = false
    let ownDone = false
    const other = adapter.start(cfg({ runId: 'c', folder: '/w/b' }), msg('other folder')).finally(() => (otherDone = true))
    const own = adapter.send('a', msg('same thread')).finally(() => (ownDone = true))
    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    await flush()
    expect(order().slice(before)).toEqual([])
    expect([otherDone, ownDone]).toEqual([false, false])
    await land()
    await Promise.all([other, own])
    // The landed turn is the thread's now: the waiting message steers into it.
    expect(server().sent('turn/steer').map((m) => (m['params'] as Json)['expectedTurnId'])).toEqual(['turn-late'])
    // Each went right after setting its own roots (the landing forgot /w/a's), in whichever order they took the lock.
    const after = order().slice(before)
    expect(after).toHaveLength(4)
    expect(after[after.indexOf('turn/start thr-2') - 1]).toBe('set /inject/w/b')
    expect(after[after.indexOf('turn/steer thr-1') - 1]).toBe('set /inject/w/a')
  })

  it('with two turns of the same roots afloat, the roots stay known until the last lands', async () => {
    const { adapter, server, order, flush, land } = await landingSetup()
    // A second /w/a turn passes its deadline too, while the first is still afloat.
    server().handlers.set('turn/start', (p) => (p['threadId'] === 'thr-2' ? HOLD : { turn: { id: `turn-${String(p['threadId'])}`, status: 'inProgress', items: [], error: null } }))
    const second = adapter.start(cfg({ runId: 'b', folder: '/w/a' }), msg('also late'))
    const secondFailed = expect(second).rejects.toThrow(/did not respond to turn\/start/)
    await vi.waitFor(() => expect(server().sent('turn/start')).toHaveLength(2))
    await vi.advanceTimersByTimeAsync(150)
    await land()
    // The first landed, the second is still afloat under the same roots: a /w/a call goes on without setting them.
    const before = order().length
    await adapter.start(cfg({ runId: 'c', folder: '/w/a' }), msg('third'))
    expect(order().slice(before)).toEqual(['turn/start thr-3'])
    server().emitLine({ method: 'turn/started', params: { threadId: 'thr-2', turn: { id: 'turn-late-2', status: 'inProgress', items: [], error: null } } })
    await secondFailed
    await flush()
    // The last landed: the roots are set again before the next call.
    await adapter.folderCommands('/w/a')
    expect(order().slice(-2)).toEqual(['set /inject/w/a', 'list /w/a'])
  })

  it('a Stop while a send waits for its thread to land keeps it from the thread (C1)', async () => {
    const { adapter, server, flush, land } = await landingSetup()
    // The send's signal, which the supervisor aborts as a Stop begins.
    const stop = new AbortController()
    const own = adapter.send('a', msg('same thread'), stop.signal)
    const stopped = expect(own).rejects.toBeInstanceOf(StoppedBeforeSendError)
    await flush()
    stop.abort()
    await adapter.interrupt('a')
    await land()
    await stopped
    expect(server().sent('turn/steer')).toHaveLength(0)
    expect(server().sent('turn/start')).toHaveLength(1)
  })

  it("during a landing, the / menu for the landing roots' folder lists at once without setting roots; another folder's fails at once", async () => {
    const { adapter, order, land, settled } = await landingSetup()
    const before = order().length
    expect(await adapter.commands('a')).toEqual([{ name: 'probe-beta', description: 'Answers with BETA' }, ...CODEX_COMMANDS])
    expect(await adapter.folderCommands('/w/a')).toEqual([{ name: 'probe-beta', description: 'Answers with BETA' }, ...CODEX_COMMANDS])
    // Another folder's list would need its roots set over the landing turn's: it fails rather than wait, and the catalog
    // lists that folder's skills from disk.
    await expect(adapter.folderCommands('/w/b')).rejects.toThrow(/still landing/)
    expect(order().slice(before)).toEqual(['list /w/a', 'list /w/a'])
    expect(settled()).toBe(false)
    await land()
  })

  it('a Stop while a send waits on its skills or the roots lock keeps it from starting a turn (C1)', async () => {
    let gate: Promise<void> | null = null
    const { adapter, server, flush } = skillSetup([PROBE], {
      injectSkills: async (folder: string) => {
        if (gate) await gate
        return { dir: `/inject${folder}`, skills: [] }
      },
    })
    await adapter.start(cfg(), msg('hi'))
    server().emitLine({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } } })
    await flush()
    let open!: () => void
    gate = new Promise<void>((r) => (open = r))
    // The send's signal, which the supervisor aborts as a Stop begins.
    const stop = new AbortController()
    const sending = adapter.send('run-1', msg('more'), stop.signal)
    await flush()
    stop.abort()
    await adapter.interrupt('run-1')
    open()
    await expect(sending).rejects.toBeInstanceOf(StoppedBeforeSendError)
    expect(server().sent('turn/start')).toHaveLength(1)
    // The next send goes as ever.
    gate = null
    await adapter.send('run-1', msg('again'))
    expect(server().sent('turn/start')).toHaveLength(2)
    // Let go (stop, as Tasks does, with no signal) while a send waits: it fails, never reaching the thread.
    gate = new Promise<void>((r) => (open = r))
    const orphaned = adapter.send('run-1', msg('late'))
    await flush()
    await adapter.stop('run-1')
    open()
    await expect(orphaned).rejects.toThrow('ended before the message was sent')
    expect(server().sent('turn/start')).toHaveLength(2)
  })

  it("text sent after a command Codex answers, before the turn it runs for it starts, steers into that turn (A3)", async () => {
    const { adapter, server, flush } = skillSetup()
    await adapter.start(cfg(), msg('hi'))
    server().emitLine({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } } })
    await flush()
    server().handlers.set('thread/compact/start', () => ({}))
    await adapter.send('run-1', { text: '/compact', images: [], command: { name: 'compact', args: '' } })
    const sending = adapter.send('run-1', msg('and then this'))
    await flush()
    expect(server().sent('turn/start')).toHaveLength(1)
    server().emitLine({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: 'turn-c', status: 'inProgress', items: [], error: null } } })
    await sending
    expect(server().sent('turn/start')).toHaveLength(1)
    expect(server().sent('turn/steer').map((m) => (m['params'] as Json)['expectedTurnId'])).toEqual(['turn-c'])
  })

  describe('a command leaves the run idle once it is done', () => {
    const goal = (status: string) => ({ threadId: 'thr-1', objective: 'ship it', status, tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 })
    /** Codex's own turn after a command's answer (as live: thread/compact/start and an active goal's set answer first, then run one). */
    const ownTurn = (s: FakeAppServer, id: string) =>
      setImmediate(() => {
        s.emitLine({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id, status: 'inProgress', items: [], error: null } } })
        s.emitLine({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id, status: 'completed', items: [], error: null } } })
      })

    async function idleRun() {
      const t = skillSetup()
      await t.adapter.start(cfg(), msg('hi'))
      t.server().emitLine({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } } })
      await t.waitFor(() => t.types().includes('turn.completed'))
      t.events.length = 0
      return t
    }

    it('/goal clear starts no turn, so the adapter ends the send itself', async () => {
      const { adapter, server, types, waitFor } = await idleRun()
      server().handlers.set('thread/goal/clear', () => ({ cleared: true }))
      await adapter.send('run-1', { text: '/goal clear', images: [], command: { name: 'goal', args: 'clear' } })
      await waitFor(() => types().includes('turn.completed'))
      // The goal settled (stop.settled), then the turn the adapter ends itself.
      expect(types()).toEqual(['stop.settled', 'turn.started', 'turn.completed'])
      expect(adapter.activeThreads()).toEqual([])
    })

    it('/goal set on an idle thread: Codex runs the turn, which ends the run once', async () => {
      const { adapter, server, types, waitFor, flush } = await idleRun()
      server().handlers.set('thread/goal/set', () => {
        ownTurn(server(), 'turn-g')
        return { goal: goal('active') }
      })
      await adapter.send('run-1', { text: '/goal ship it', images: [], command: { name: 'goal', args: 'ship it' } })
      await waitFor(() => types().includes('turn.completed'))
      await flush()
      expect(types()).toEqual(['turn.started', 'turn.completed'])
      expect(adapter.activeThreads()).toEqual([])
    })

    it('/goal set that leaves the goal not active starts no turn, so the adapter ends the send', async () => {
      const { adapter, server, types, waitFor } = await idleRun()
      server().handlers.set('thread/goal/set', () => ({ goal: goal('budgetLimited') }))
      await adapter.send('run-1', { text: '/goal ship it', images: [], command: { name: 'goal', args: 'ship it' } })
      await waitFor(() => types().includes('turn.completed'))
      expect(types()).toEqual(['turn.started', 'turn.completed'])
    })

    it('/compact: Codex runs the compaction as a turn, which ends the run once', async () => {
      const { adapter, server, types, waitFor, flush } = await idleRun()
      server().handlers.set('thread/compact/start', () => {
        ownTurn(server(), 'turn-c')
        return {}
      })
      await adapter.send('run-1', { text: '/compact', images: [], command: { name: 'compact', args: '' } })
      await waitFor(() => types().includes('turn.completed'))
      await flush()
      expect(types()).toEqual(['turn.started', 'turn.completed'])
      expect(adapter.activeThreads()).toEqual([])
    })

    it("/review: the review's turn ends the run once", async () => {
      const { adapter, server, types, waitFor, flush } = await idleRun()
      server().handlers.set('review/start', () => {
        ownTurn(server(), 'turn-r')
        return { turn: { id: 'turn-r', status: 'inProgress', items: [], error: null }, reviewThreadId: 'thr-1' }
      })
      await adapter.send('run-1', { text: '/review', images: [], command: { name: 'review', args: '' } })
      await waitFor(() => types().includes('turn.completed'))
      await flush()
      expect(types()).toEqual(['turn.started', 'turn.completed'])
      expect(adapter.activeThreads()).toEqual([])
    })

    it('/goal clear during a running turn leaves the end to that turn', async () => {
      const { adapter, server, types } = skillSetup()
      await adapter.start(cfg(), msg('hi'))
      server().handlers.set('thread/goal/clear', () => ({ cleared: true }))
      await adapter.send('run-1', { text: '/goal clear', images: [], command: { name: 'goal', args: 'clear' } })
      expect(types()).toEqual(['run.started', 'stop.settled'])
      expect(adapter.activeThreads()).toHaveLength(1)
    })
  })

  it('checkMessage refuses a bare /goal and a Codex command with attached files, before anything is sent (B1, C9)', () => {
    const adapter = new CodexAdapter({ injectSkills: noSkills })
    const png = [{ path: '/tmp/a.png', mediaType: 'image/png' as const }]
    expect(() => adapter.checkMessage({ text: '/goal', images: [], command: { name: 'goal', args: '' } })).toThrow('Type an objective after /goal')
    for (const name of ['goal', 'compact', 'review']) {
      expect(() => adapter.checkMessage({ text: `/${name} x`, images: png, command: { name, args: 'x' } })).toThrow(`/${name} takes no attached files`)
    }
    expect(() => adapter.checkMessage({ text: '/goal ship it', images: [], command: { name: 'goal', args: 'ship it' } })).not.toThrow()
    expect(() => adapter.checkMessage({ text: '/probe-beta look', images: png, command: { name: 'probe-beta', args: 'look' } })).not.toThrow()
    expect(() => adapter.checkMessage({ text: 'hello', images: png })).not.toThrow()
  })

  it("commands lists skills/list for the folder plus Orbit's Codex commands", async () => {
    const off = { ...PROBE, name: 'probe-off', enabled: false }
    const { adapter, order } = skillSetup([PROBE, off])
    await adapter.start(cfg({ folder: '/w/a' }), msg('hi'))
    expect(await adapter.commands('run-1')).toEqual([
      { name: 'probe-beta', description: 'Answers with BETA' },
      ...CODEX_COMMANDS,
    ])
    // Under the run's roots, set at its start and unchanged since.
    expect(order().slice(-2)).toEqual(['turn/start thr-1', 'list /w/a'])
    expect(order().filter((o) => o.startsWith('set ')).at(-1)).toBe('set /inject/w/a')
    expect(await adapter.commands('nope')).toBeNull()
  })

  it('discovers a plugin installed while the card is open and keeps its commands if the next refresh fails', async () => {
    const skills = [PROBE]
    const { adapter, server } = skillSetup(skills)
    await adapter.start(cfg({ folder: '/w/a' }), msg('hi'))
    const plugin = { ...PROBE, name: 'linear-workflow:linear-check' }
    expect(await adapter.commands('run-1')).not.toContainEqual(expect.objectContaining({ name: plugin.name }))
    server().handlers.set('plugin/reconcile', () => {
      skills.push(plugin)
      return { changedPlugins: [], failedRemotePluginIds: [], failedMaterializationRemotePluginIds: [] }
    })
    await adapter.refreshPlugins()
    expect(await adapter.commands('run-1')).toContainEqual(expect.objectContaining({ name: plugin.name }))
    server().handlers.set('plugin/reconcile', () => new Reject('offline'))
    await adapter.refreshPlugins()
    expect(await adapter.folderCommands('/w/a')).toContainEqual(expect.objectContaining({ name: plugin.name }))
  })

  it('folderCommands works with no thread', async () => {
    const { adapter, server, order } = skillSetup()
    expect(await adapter.folderCommands('/w/c')).toEqual([{ name: 'probe-beta', description: 'Answers with BETA' }, ...CODEX_COMMANDS])
    expect(order()).toEqual(['set /inject/w/c', 'list /w/c'])
    expect(server().sent('thread/start')).toHaveLength(0)
  })

  it("a failed skills/list fails the list (the catalog falls back to the disk, C6); with no folder known Codex's commands come alone", async () => {
    const { adapter, server, order } = skillSetup()
    await adapter.folderCommands('/w/a') // connects
    server().handlers.set('skills/list', () => new Reject('skills unavailable'))
    await expect(adapter.folderCommands('/w/c')).rejects.toThrow('skills unavailable')
    const before = order().length
    expect(await adapter.folderCommands('')).toEqual(CODEX_COMMANDS)
    expect(order()).toHaveLength(before)
  })

  it("a tool-less run's turns and commands list run with no extra roots, after a normal run set its folder's", async () => {
    const { adapter, order, injected } = skillSetup()
    await adapter.start(cfg({ runId: 'a', folder: '/w/a' }), msg('hi'))
    await adapter.start(cfg({ runId: 't', folder: '/w/a', tools: 'none' }), msg('task'))
    await adapter.send('t', msg('more'))
    await adapter.commands('t')
    expect(order()).toEqual(['set /inject/w/a', 'turn/start thr-1', 'set []', 'turn/start thr-2', 'turn/steer thr-2', 'list /w/a'])
    expect(injected).toEqual(['/w/a'])
  })
})

describe('Orbit\'s session tools', () => {
  // A call may wait as long as the relay does, past Codex's default tool timeout.
  const orbitConfig = (runId: string) => ({ mcp_servers: { orbit: { ...sessionToolsServer(runId, 'codex'), tool_timeout_sec: CALL_LIMIT_S.codex } } })

  it('a run with tools gets the orbit MCP server for its own run in thread/start and thread/resume config', async () => {
    const { adapter, server } = setup('simple')
    await adapter.start(cfg({ runId: 'run-7', sessionTools: true }), msg('hi'))
    expect(server().sent('thread/start')[0]!['params']).toMatchObject({ sandbox: 'workspace-write', config: orbitConfig('run-7') })
    await adapter.resume({ ...cfg({ runId: 'run-8', sessionTools: true }), nativeRef: '019a0000-0000-7000-8000-00000000beef' })
    expect(server().sent('thread/resume')[0]!['params']).toMatchObject({ config: orbitConfig('run-8') })
  })

  it('a fork gets its own run\'s server, never its source\'s', async () => {
    const forked = fixtureThreadId('simple')
    const fork = setup('simple', {}, (s) => s.handlers.set('thread/fork', () => ({ thread: { id: forked } })))
    await fork.adapter.start(cfg({ runId: 'run-fork', forkFrom: '019a0000-0000-7000-8000-00000000f0a1', sessionTools: true }), msg('hi'))
    expect(fork.server().sent('thread/fork')[0]!['params']).toMatchObject({ config: orbitConfig('run-fork') })
  })

  it('a run that does not ask for the session tools gets no config', async () => {
    const { adapter, server } = setup('simple')
    await adapter.start(cfg(), msg('hi'))
    expect(server().sent('thread/start')[0]!['params']).not.toHaveProperty('config')
  })
})

describe('Chrome', () => {
  // The browser runtime as the ChatGPT app writes it into config.toml, as config/read answers it.
  const runtime = (backends: string) => ({
    config: { mcp_servers: { node_repl: { command: '/Applications/ChatGPT.app/node_repl', env: { BROWSER_USE_AVAILABLE_BACKENDS: backends, OTHER: '1' } } } },
    origins: {},
    layers: null,
  })
  const withRuntime = (backends: string) => (s: FakeAppServer) =>
    s.handlers.set('config/read', () => runtime(backends))
  const chromeOff = { node_repl: { env: { BROWSER_USE_AVAILABLE_BACKENDS: 'iab,mcpapps' } } }

  it('Chrome off drops chrome from the browser runtime of a new thread and a resumed one, read as the folder sees it', async () => {
    const { adapter, server } = setup('simple', {}, withRuntime('chrome,iab,mcpapps'))
    await adapter.start(cfg({ runId: 'r1', chrome: false }), msg('hi'))
    expect(server().sent('config/read')[0]!['params']).toEqual({ cwd: cfg().folder })
    expect(server().sent('thread/start')[0]!['params']).toMatchObject({ config: { mcp_servers: chromeOff } })
    await adapter.resume({ ...cfg({ runId: 'r2', chrome: false }), nativeRef: '019a0000-0000-7000-8000-00000000beef' })
    expect(server().sent('thread/resume')[0]!['params']).toMatchObject({ config: { mcp_servers: chromeOff } })
  })

  it('Chrome off keeps the session tools beside the browser runtime, and a fork gets both', async () => {
    const forked = fixtureThreadId('simple')
    const { adapter, server } = setup('simple', {}, (s) => {
      withRuntime('chrome,iab')(s)
      s.handlers.set('thread/fork', () => ({ thread: { id: forked } }))
    })
    await adapter.start(cfg({ runId: 'run-f', forkFrom: '019a0000-0000-7000-8000-00000000f0a1', sessionTools: true, chrome: false }), msg('hi'))
    expect(server().sent('thread/fork')[0]!['params']).toMatchObject({
      config: { mcp_servers: { orbit: sessionToolsServer('run-f', 'codex'), node_repl: { env: { BROWSER_USE_AVAILABLE_BACKENDS: 'iab' } } } },
    })
  })

  it('Chrome on or unset reads nothing and leaves the runtime as configured', async () => {
    for (const chrome of [true, undefined]) {
      const { adapter, server } = setup('simple', {}, withRuntime('chrome,iab'))
      await adapter.start(cfg(chrome === undefined ? {} : { chrome }), msg('hi'))
      expect(server().sent('config/read')).toEqual([])
      expect(server().sent('thread/start')[0]!['params']).not.toHaveProperty('config')
    }
  })

  it('passes Chrome availability to the session tools on start and resume', async () => {
    const { adapter, server } = setup('simple')
    const enabled = { chrome: true, sessionTools: true } as const
    await adapter.start(cfg({ ...enabled, runId: 'r1' }), msg('hi'))
    await adapter.resume({ ...cfg({ ...enabled, runId: 'r2' }), nativeRef: '019a0000-0000-7000-8000-00000000beef' })
    for (const [method, id] of [['thread/start', 'r1'], ['thread/resume', 'r2']] as const) {
      expect(server().sent(method)[0]!['params']).toMatchObject({
        config: { mcp_servers: { orbit: sessionToolsServer(id, 'codex', true) } },
      })
    }
  })

  it('Chrome off with no runtime that has chrome leaves the thread config alone', async () => {
    const { adapter, server } = setup('simple', {}, withRuntime('iab,mcpapps'))
    await adapter.start(cfg({ chrome: false }), msg('hi'))
    expect(server().sent('config/read')).toHaveLength(1)
    expect(server().sent('thread/start')[0]!['params']).not.toHaveProperty('config')
  })

  it('a tool-less run never reads or touches the browser runtime (its lockdown already turns browsers off)', async () => {
    const { adapter, server } = setup('simple', {}, (s) => {
      withRuntime('chrome')(s)
      s.handlers.set('mcpServerStatus/list', () => ({ data: [], nextCursor: null }))
    })
    await adapter.start(cfg({ tools: 'none', chrome: false }), msg('hi'))
    expect(server().sent('config/read')).toEqual([])
    expect(JSON.stringify(server().sent('thread/start')[0]!['params'])).not.toContain('BROWSER_USE_AVAILABLE_BACKENDS')
  })
})

describe('OpenRouter route', () => {
  const orbitServer = (runId: string) => ({ orbit: { ...sessionToolsServer(runId, 'codex'), tool_timeout_sec: CALL_LIMIT_S.codex } })
  const keychainRoute = openRouterRoute('keychain', keychainReadArgs('Orbit OpenRouter'))
  const routes = (model: string) => Promise.resolve(model.startsWith('openrouter/') ? keychainRoute : undefined)
  const provider = keychainRoute.providerConfig
  /** Codex's answer to thread/read: the thread recorded on Orbit's OpenRouter provider (or `modelProvider`). */
  const onProvider = (modelProvider = 'orbit-openrouter') => (s: FakeAppServer) =>
    s.handlers.set('thread/read', (p) => ({ thread: { id: p['threadId'], cwd: '/tmp', modelProvider, turns: [] } }))

  it('a new thread on a routed model names OpenRouter as its provider, beside its MCP servers', async () => {
    const { adapter, server } = setup('simple', {}, undefined, { route: routes })
    await adapter.start(cfg({ runId: 'run-or', model: 'openrouter/auto-code', sessionTools: true }), msg('hi'))
    expect(server().sent('thread/start')[0]!['params']).toMatchObject({
      model: 'openrouter/auto-code',
      modelProvider: 'orbit-openrouter',
      config: { mcp_servers: orbitServer('run-or'), model_providers: { 'orbit-openrouter': provider } },
    })
  })

  it('a fork and a resume of a routed thread name it too, every time', async () => {
    const forked = fixtureThreadId('simple')
    const fork = setup('simple', {}, (s) => s.handlers.set('thread/fork', () => ({ thread: { id: forked } })), { route: routes })
    await fork.adapter.start(cfg({ runId: 'run-f', model: 'openrouter/auto', forkFrom: '019a0000-0000-7000-8000-00000000f0c1', sessionTools: true }), msg('hi'))
    expect(fork.server().sent('thread/fork')[0]!['params']).toMatchObject({
      modelProvider: 'orbit-openrouter',
      config: { mcp_servers: orbitServer('run-f'), model_providers: { 'orbit-openrouter': provider } },
    })

    const resumed = setup('simple', {}, onProvider(), { route: routes })
    await resumed.adapter.resume({ ...cfg({ runId: 'run-r', model: 'openrouter/auto-code', sessionTools: true }), nativeRef: '019a0000-0000-7000-8000-00000000f0c2' })
    expect(resumed.server().sent('thread/resume')[0]!['params']).toMatchObject({
      threadId: '019a0000-0000-7000-8000-00000000f0c2',
      modelProvider: 'orbit-openrouter',
      config: { mcp_servers: orbitServer('run-r'), model_providers: { 'orbit-openrouter': provider } },
    })
  })

  it('a thread taken back at launch on a routed model names it in its resume', async () => {
    const { adapter, server } = setup('simple', {}, (s) => {
      onProvider()(s)
      s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'], turns: [] } }))
    }, {
      route: routes,
      storedItemIds: () => [],
      lastUserTurn: () => ({ lastUserText: null, lastUserAt: null }),
    })
    await adapter.reattach({ ...cfg({ model: 'openrouter/auto-code' }), nativeRef: '019a0000-0000-7000-8000-00000000f0c3' })
    const params = server().sent('thread/resume')[0]!['params'] as Json
    expect(params).toMatchObject({ modelProvider: 'orbit-openrouter', config: { model_providers: { 'orbit-openrouter': provider } } })
  })

  it('a thread taken back with no key is followed, yet takes no new turn until there is one', async () => {
    let route: ResolveRoute = async () => Promise.reject(new Error(OPENROUTER_NO_KEY))
    const { adapter, server } = setup('simple', {}, (s) => {
      onProvider()(s)
      // The server still runs the turn that kept it: the reattach takes it back, live.
      s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'], turns: [{ id: 'turn-kept', status: 'inProgress', items: [], error: null }] } }))
    }, {
      route: async (m) => route(m),
      storedItemIds: () => [],
      lastUserTurn: () => ({ lastUserText: null, lastUserAt: null }),
    })
    const taken = { ...cfg({ runId: 'run-kept', model: 'openrouter/auto-code' }), nativeRef: '019a0000-0000-7000-8000-00000000f0c6' }
    expect(await adapter.reattach(taken)).toBe('attached')
    // The send's resume, the session live, asks for the key a reattach never did, and resumes nothing again.
    await expect(adapter.resume(taken)).rejects.toThrow(OPENROUTER_NO_KEY)
    expect(server().sent('thread/resume')).toHaveLength(1)
    // Once a key is saved it is asked once, and the live session is used as it stands.
    route = routes
    await expect(adapter.resume(taken)).resolves.toBeUndefined()
    expect(server().sent('thread/resume')).toHaveLength(1)
  })

  it("a shell key's route names the same auth command, which reads the key from the app-server's environment, never the key", async () => {
    const shell = openRouterRoute('shell', keychainReadArgs('Orbit OpenRouter'))
    const { adapter, server } = setup('simple', {}, undefined, { route: async () => shell })
    await adapter.start(cfg({ model: 'openrouter/auto-code' }), msg('hi'))
    const config = (server().sent('thread/start')[0]!['params'] as Json)['config'] as Json
    expect(config).toEqual({ model_providers: { 'orbit-openrouter': provider } })
  })

  it("a resume of a thread on the routed model id under the user's own provider names none of Orbit's, asking for no key", async () => {
    const noKey = async () => Promise.reject(new Error(OPENROUTER_NO_KEY))
    const { adapter, server } = setup('simple', {}, onProvider('openrouter'), { route: noKey })
    await adapter.resume({ ...cfg({ runId: 'run-own-or', model: 'openrouter/auto' }), nativeRef: '019a0000-0000-7000-8000-00000000f0c5' })
    const resumed = server().sent('thread/resume')[0]!['params'] as Json
    expect(resumed).not.toHaveProperty('modelProvider')
    expect(resumed).not.toHaveProperty('config')
  })

  it("Codex's own models take no route: their params are as before", async () => {
    const { adapter, server } = setup('simple', {}, undefined, { route: routes })
    await adapter.start(cfg({ runId: 'run-own', sessionTools: true }), msg('hi'))
    const started = server().sent('thread/start')[0]!['params'] as Json
    expect(started).not.toHaveProperty('modelProvider')
    expect(started['config']).toEqual({ mcp_servers: orbitServer('run-own') })
    await adapter.resume({ ...cfg({ runId: 'run-own-2' }), nativeRef: '019a0000-0000-7000-8000-00000000f0c4' })
    const resumed = server().sent('thread/resume')[0]!['params'] as Json
    expect(resumed).not.toHaveProperty('modelProvider')
    expect(resumed).not.toHaveProperty('config')
  })

  it('a routed start with no key is refused before any Codex call; checkModel refuses it the same way', async () => {
    const noKey = async (model: string) => {
      if (model.startsWith('openrouter/')) throw new Error(OPENROUTER_NO_KEY)
      return undefined
    }
    const { adapter, servers } = setup('simple', {}, undefined, { route: noKey })
    await expect(adapter.start(cfg({ model: 'openrouter/auto-code' }), msg('hi'))).rejects.toThrow(OPENROUTER_NO_KEY)
    await expect(adapter.checkModel('openrouter/auto')).rejects.toThrow(OPENROUTER_NO_KEY)
    await expect(adapter.checkModel('gpt-6.1-terra')).resolves.toBeUndefined()
    expect(servers).toHaveLength(0)
  })

  it('without a route resolver, OpenRouter models are refused for want of a key and Codex models start', async () => {
    const { adapter, servers, server } = setup('simple')
    await expect(adapter.start(cfg({ model: 'openrouter/auto' }), msg('hi'))).rejects.toThrow(OPENROUTER_NO_KEY)
    expect(servers).toHaveLength(0)
    await adapter.start(cfg(), msg('hi'))
    expect(server().sent('thread/start')[0]!['params']).not.toHaveProperty('modelProvider')
  })
})
