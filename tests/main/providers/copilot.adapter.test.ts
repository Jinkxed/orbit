import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deferred } from '../../deferred'
import { CopilotAdapter } from '../../../src/main/providers/copilot/adapter'
import { AGENT_MODE, COPILOT_NAMESPACE } from '../../../src/main/providers/copilot/protocol'
import { McpProgress } from '../../../src/main/providers/mcpProgress'
import { SignInBeforeStartError, type NormalizedEvent, type RunConfig } from '../../../src/main/providers/types'

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  readHistory: vi.fn(),
}))
vi.mock('../../../src/main/providers/copilot/binary', () => ({ resolveCopilotBin: async () => '/fixture/copilot' }))
vi.mock('../../../src/main/providers/copilot/history', () => ({ readCopilotHistory: mocks.readHistory }))

const ID = 'aaaaaaaa-0000-4000-8000-000000000201'
const SECOND = 'aaaaaaaa-0000-4000-8000-000000000202'
const RUN = 'aaaaaaaa-0000-4000-8000-000000000203'
const AUTOPILOT = 'https://agentclientprotocol.com/protocol/session-modes#autopilot'

interface Packet {
  method?: string
  id?: string | number
  params?: Record<string, unknown>
  result?: unknown
  error?: { code: number; message: string }
}

function options(mode = AGENT_MODE, permission = 'off', model = 'fixture-model') {
  return [
    { id: 'mode', type: 'select', currentValue: mode, options: [{ value: AGENT_MODE }, { value: AUTOPILOT }] },
    { id: 'allow_all', type: 'select', currentValue: permission, options: [{ value: 'off' }, { value: 'on' }] },
    { id: 'model', type: 'select', currentValue: model, options: [
      { value: 'fixture-model', name: 'Fixture model' },
      { value: 'alternate-model', name: 'Alternate model' },
      { value: 'disabled-model', name: 'Disabled model', _meta: { copilotEnablement: 'disabled' } },
    ] },
  ]
}

class SyntheticCopilot extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly written: Packet[] = []
  readonly last = (method: string) => this.calls(method).at(-1)!
  readonly calls = (method: string) => this.written.filter(p => p.method === method)
  settings = options()
  steering = true
  readOnlyShell = false
  failOpen?: string
  deferOpen = false
  deferClose = false
  deferModel = false
  ended = false
  private count = 0

  constructor() {
    super()
    this.stdin.setEncoding('utf8').on('data', (chunk: string) => {
      for (const line of chunk.trimEnd().split('\n')) {
        const packet = JSON.parse(line) as Packet
        this.written.push(packet)
        queueMicrotask(() => this.read(packet))
      }
    })
    queueMicrotask(() => this.emit('spawn'))
  }

  kill(): boolean {
    if (this.ended) return false
    this.ended = true
    queueMicrotask(() => {
      this.stdout.end()
      this.stderr.end()
      this.emit('exit', null, 'SIGTERM')
    })
    return true
  }

  write(packet: Packet): void {
    this.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n')
  }

  reply(packet: Packet, result: unknown): void {
    this.write({ id: packet.id, result })
  }

  request(id: Packet['id'], method: string, params: Record<string, unknown>, sessionId = ID): void {
    this.write({ id, method, params: { sessionId, ...params } })
  }

  update(update: Record<string, unknown>, sessionId = ID): void {
    this.write({ method: 'session/update', params: { sessionId, update } })
  }

  event(type: string, data: Record<string, unknown>): void {
    this.write({ method: `${COPILOT_NAMESPACE}/sessionEvent`, params: { sessionId: ID, type, data } })
  }

  open(packet: Packet): void {
    if (this.failOpen) {
      this.write({ id: packet.id, error: { code: -32000, message: this.failOpen } })
      return
    }
    const loading = packet.method === 'session/load'
    const sessionId = loading ? packet.params?.sessionId as string : this.count++ ? SECOND : ID
    this.update({
      sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact' }, { name: 'allow-all' }, { name: 'share' }],
    }, sessionId)
    if (loading) {
      this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Historical reply' } }, sessionId)
      this.request('replayed', 'session/request_permission', permission, sessionId)
    }
    this.reply(packet, { ...(loading ? {} : { sessionId }), configOptions: this.settings })
  }

  private read(packet: Packet): void {
    switch (packet.method) {
      case 'initialize':
        this.reply(packet, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} }, promptCapabilities: { image: true } },
          _meta: { steering: { supported: this.steering }, [COPILOT_NAMESPACE]: { approveReadOnlyShellCommands: this.readOnlyShell } },
        })
        break
      case 'session/new':
      case 'session/load':
        if (!this.deferOpen) this.open(packet)
        break
      case 'session/set_config_option':
        this.settings = this.settings.map(o => o.id === packet.params?.configId ? { ...o, currentValue: String(packet.params?.value) } : o)
        if (!this.deferModel) this.reply(packet, { configOptions: this.settings })
        break
      case 'session/close':
        if (!this.deferClose) this.reply(packet, {})
        break
    }
  }
}

const permission = {
  toolCall: { toolCallId: 'write-fixture', title: 'Write fixture', kind: 'edit', rawInput: { fileName: '/fixture/notes.txt' } },
  options: [
    { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ],
}
const message = (text: string): { text: string; images: [] } => ({ text, images: [] })
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

let root: string
let folder: string
let home: string
let cfg: RunConfig
let agents: SyntheticCopilot[]
let adapter: CopilotAdapter
let events: NormalizedEvent[]

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'orbit-copilot-adapter-'))
  home = join(root, 'profile')
  folder = join(root, 'project')
  await Promise.all([mkdir(home), mkdir(folder)])
  vi.stubEnv('COPILOT_HOME', home)
  vi.stubEnv('ORBIT_HOME', join(root, 'orbit'))
  cfg = { folder, runId: RUN, model: 'copilot-default', sessionTools: true, permissionProfile: 'full' }
  agents = []
  mocks.spawn.mockReset()
  useAgent()
  events = []
})

afterEach(async () => {
  adapter?.dispose()
  await tick()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

function useAgent(prepare?: (agent: SyntheticCopilot) => void): void {
  mocks.spawn.mockImplementation(() => {
    const agent = new SyntheticCopilot()
    prepare?.(agent)
    agents.push(agent)
    return agent
  })
}

function makeAdapter(opts?: ConstructorParameters<typeof CopilotAdapter>[0]): CopilotAdapter {
  adapter = new CopilotAdapter({ ...opts, spawn: mocks.spawn })
  adapter.onEvent((_run, event) => events.push(event))
  return adapter
}

async function localRecord(id: string, events: unknown[] = []): Promise<void> {
  const dir = join(home, 'session-state', id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n')
}

const delivery = (id: Packet['id']) => agents[0]!.written.find(p => p.id === id && !p.method)
const openRequests = () => events.filter(e => e.type === 'request.opened')

describe('Copilot ACP adapter', () => {
  it('shares a process, leaves the default model untouched, binds session tools, and streams one turn', async () => {
    const onModels = vi.fn()
    const progress = new McpProgress(vi.fn())
    makeAdapter({ onModels, mcpProgress: progress })
    const beforeCreate = vi.fn(() => expect(agents[0]!.calls('session/new')).toHaveLength(0))
    const beforeWrite = vi.fn(() => expect(agents[0]!.calls('session/prompt')).toHaveLength(0))
    const deliveryResult = vi.fn()
    expect(await adapter.start(cfg, { ...message('Draft notes'), beforeCreate, beforeWrite, deliveryResult })).toEqual({ nativeRef: ID })
    const agent = agents[0]!
    expect(mocks.spawn.mock.calls[0]?.[1]).toEqual(['--acp', '--no-auto-update', '--disable-client-telemetry', '--sync-session=off'])
    expect(agent.last('initialize').params).toMatchObject({
      protocolVersion: 1, clientInfo: { name: 'orbit' },
      clientCapabilities: { elicitation: { form: {} }, _meta: { [COPILOT_NAMESPACE]: { interactive: true, approveReadOnlyShellCommands: false } } },
    })
    expect(agent.last('session/new').params).toMatchObject({
      cwd: folder, mcpServers: [{ name: 'orbit', command: '/usr/bin/perl', env: [] }],
    })
    expect(beforeCreate).toHaveBeenCalledOnce()
    expect(beforeWrite).toHaveBeenCalledOnce()
    expect(agent.calls('session/set_config_option')).toHaveLength(0)
    expect(await adapter.commands(cfg.runId)).toEqual([{ name: 'compact', description: '' }])
    expect(onModels.mock.calls[0]?.[0].map((m: { id: string }) => m.id)).toEqual([
      'copilot-default', 'copilot:fixture-model', 'copilot:alternate-model',
    ])
    agent.event('assistant.turn_start', { interactionId: 'interaction-one' })
    agent.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking' } })
    agent.update({ sessionUpdate: 'tool_call', ...permission.toolCall })
    agent.update({ sessionUpdate: 'tool_call_update', toolCallId: 'write-fixture', status: 'in_progress', progress: 'Writing notes' })
    expect(progress.current(cfg.runId)?.summary).toBe('Writing notes')
    agent.update({ sessionUpdate: 'tool_call_update', toolCallId: 'write-fixture', status: 'completed' })
    agent.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } })
    agent.event('assistant.idle', {})
    expect(events.some(e => e.type === 'turn.completed')).toBe(false)
    agent.reply(agent.last('session/prompt'), { stopReason: 'end_turn' })
    expect(await deliveryResult.mock.calls[0]?.[0]).toBe(true)
    expect(events.filter(e => e.type === 'message')).toEqual([
      { type: 'message', role: 'assistant', text: 'Checking', final: false },
      { type: 'message', role: 'assistant', text: 'Done.', final: true },
    ])
    expect(events).toContainEqual({ type: 'files.written', paths: ['/fixture/notes.txt'] })
    expect(events).toContainEqual({ type: 'turn.completed', turnId: 'interaction-one' })
    expect(await adapter.start({ ...cfg, runId: SECOND, model: 'copilot:alternate-model' }, message('Hello'))).toEqual({ nativeRef: SECOND })
    expect(agents).toHaveLength(1)
    expect(agent.last('session/set_config_option').params).toMatchObject({ configId: 'model', value: 'alternate-model' })
  })

  it('validates choice and text forms, denies malformed forms, and only answers manual approvals once', async () => {
    makeAdapter()
    await adapter.start(cfg, message('Draft notes'))
    const agent = agents[0]!
    agent.request('approval', 'session/request_permission', permission)
    const approval = openRequests().at(-1)!
    expect(approval.kind).toBe('approval')
    expect(delivery('approval')).toBeUndefined()
    await expect(adapter.answer(cfg.runId, approval.providerRequestId, { kind: 'approval', decision: 'acceptForSession' })).rejects.toThrow('one-time')
    await expect(adapter.answer(SECOND, approval.providerRequestId, { kind: 'approval', decision: 'accept' })).rejects.toThrow('no longer open')
    await adapter.answer(cfg.runId, approval.providerRequestId, { kind: 'approval', decision: 'accept' })
    expect(delivery('approval')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    await expect(adapter.answer(cfg.runId, approval.providerRequestId, { kind: 'approval', decision: 'accept' })).rejects.toThrow('no longer open')

    agent.request('form', 'elicitation/create', {
      mode: 'form', message: 'Choose a color and describe it', requestedSchema: { type: 'object', properties: {
        color: { type: 'string', enum: ['red', 'blue'] }, note: { type: 'string', minLength: 2 },
      } },
    })
    const question = openRequests().at(-1)!
    expect(question.kind).toBe('question')
    await expect(adapter.answer(cfg.runId, question.providerRequestId, { kind: 'question', answers: { color: 'green', note: 'ok' } })).rejects.toThrow('valid answer')
    await adapter.answer(cfg.runId, question.providerRequestId, { kind: 'question', answers: { color: 'blue', note: 'ok' } })
    expect(delivery('form')?.result).toEqual({ action: 'accept', content: { color: 'blue', note: 'ok' } })
    agent.request('unsupported', 'elicitation/create', {
      mode: 'url', message: 'Log in', url: 'https://example.test/',
    })
    expect(delivery('unsupported')?.result).toEqual({ action: 'decline' })

    agent.request('duplicate', 'session/request_permission', permission)
    const stale = openRequests().at(-1)!
    agent.request('duplicate', 'session/request_permission', { ...permission, toolCall: { ...permission.toolCall, title: 'Different edit' } })
    expect(delivery('duplicate')?.result).toEqual({ outcome: { outcome: 'cancelled' } })
    await expect(adapter.answer(cfg.runId, stale.providerRequestId, { kind: 'approval', decision: 'accept' })).rejects.toThrow('no longer open')
  })

  it('shows the qualified connector name on the matching approval and declines inherited form keys', async () => {
    makeAdapter()
    await adapter.start(cfg, message('Check'))
    const agent = agents[0]!
    agent.update({ sessionUpdate: 'tool_call', kind: 'other', toolCallId: 'read', title: 'example-fetch' })
    agent.request('approval', 'session/request_permission', {
      ...permission, toolCall: { kind: 'other', title: 'fetch', toolCallId: 'read' },
    })
    expect(openRequests().at(-1)?.prompt).toMatchObject({ params: { toolCall: { title: 'example-fetch' } } })
    agent.request('unsafe', 'elicitation/create', {
      mode: 'form', message: 'Details', requestedSchema: { type: 'object', properties: { toString: { type: 'string' } } },
    })
    expect(delivery('unsafe')?.result).toEqual({ action: 'decline' })
  })

  it('rejects a profile switch during preflight and before a live reply', async () => {
    makeAdapter()
    const initial = adapter.start(cfg, message('First'))
    vi.stubEnv('COPILOT_HOME', join(root, 'another'))
    await expect(initial).rejects.toBeInstanceOf(SignInBeforeStartError)
    expect(agents).toHaveLength(0)
    vi.stubEnv('COPILOT_HOME', home)
    await localRecord(ID)
    await adapter.resume({ ...cfg, nativeRef: ID })
    vi.stubEnv('COPILOT_HOME', join(root, 'another'))
    await expect(adapter.resume({ ...cfg, nativeRef: ID })).rejects.toThrow('profile changed')
    await expect(adapter.send(cfg.runId, message('Reply'))).rejects.toThrow('profile changed')
    expect(agents[0]!.calls('session/prompt')).toHaveLength(0)
  })

  it('restarts an idle CLI after a shell PATH refresh', async () => {
    vi.stubEnv('ORBIT_COPILOT_BIN', undefined)
    makeAdapter()
    await localRecord(ID)
    await adapter.resume({ ...cfg, nativeRef: ID })
    await adapter.stop(cfg.runId)
    vi.stubEnv('PATH', '/fixture/new:' + process.env.PATH)
    await adapter.resume({ ...cfg, nativeRef: ID })
    expect(agents).toHaveLength(2)
    expect(mocks.spawn.mock.calls[1]?.[2].PATH).toBe(process.env.PATH)
  })

  it('uses the environment adopted after construction for both CLI and terminal', async () => {
    makeAdapter()
    const profile = join(home, 'adopted')
    vi.stubEnv('COPILOT_HOME', profile)
    await mkdir(join(profile, 'session-state', ID), { recursive: true })
    await writeFile(join(profile, 'session-state', ID, 'events.jsonl'), '\n')
    await adapter.resume({ ...cfg, nativeRef: ID })
    expect(mocks.spawn.mock.calls[0]?.[2]).toMatchObject({ COPILOT_HOME: profile })
    const originalPath = process.env.PATH
    await adapter.stepAside(cfg.runId)
    vi.stubEnv('PATH', '/fixture/new:' + originalPath)
    const terminal = await adapter.terminalLaunch({ ...cfg, nativeRef: ID })
    expect(terminal.env.PATH).toBe(originalPath)
    expect(terminal.env.COPILOT_HOME).toBe(profile)
    terminal.end?.()
  })

  it('waits for a dispatched model change before handing the session to Terminal', async () => {
    await localRecord(ID)
    useAgent(agent => { agent.deferModel = true })
    const onSessionClosed = vi.fn()
    makeAdapter({ onSessionClosed })
    await adapter.resume({ ...cfg, nativeRef: ID })
    const agent = agents[0]!
    const change = adapter.setModel(cfg.runId, 'copilot:alternate-model')
    await tick()
    const handoff = adapter.terminalLaunch({ ...cfg, nativeRef: ID })
    await tick()
    expect(agent.calls('session/close')).toHaveLength(0)
    agent.reply(agent.last('session/set_config_option'), { configOptions: agent.settings })
    await change
    const terminal = await handoff
    expect(agent.calls('session/close')).toHaveLength(1)
    expect(onSessionClosed).toHaveBeenCalledExactlyOnceWith(ID, home)
    terminal.end?.()
    expect(onSessionClosed.mock.calls).toEqual([[ID, home], [ID, home]])
  })

  it('forces Manual on load, drops replay traffic, and releases the session before terminal launch', async () => {
    await localRecord(ID)
    useAgent(agent => { agent.settings = options(AUTOPILOT, 'on') })
    makeAdapter()
    await adapter.resume({ ...cfg, nativeRef: ID })
    const agent = agents[0]!
    expect(adapter.hold(cfg.runId)).toEqual({ live: true, goneAt: null })
    expect(agent.calls('session/set_config_option').map(p => p.params)).toEqual([
      { sessionId: ID, configId: 'mode', value: AGENT_MODE }, { sessionId: ID, configId: 'allow_all', value: 'off' },
    ])
    expect(events).toEqual([])
    expect(delivery('replayed')?.result).toEqual({ outcome: { outcome: 'cancelled' } })
    await adapter.resume({ ...cfg, nativeRef: ID })
    expect(agent.calls('session/load')).toHaveLength(1)
    const launch = await adapter.terminalLaunch({ ...cfg, nativeRef: ID })
    expect(agent.last('session/close').params).toEqual({ sessionId: ID })
    expect(adapter.runsAgent(cfg.runId)).toBe(false)
    expect(adapter.hold(cfg.runId)).toEqual({ live: false, goneAt: expect.any(Number) })
    expect(launch.file).toBe('/fixture/copilot')
    expect(launch.args).toContain(`--resume=${ID}`)
    expect(launch.args).toContain('--additional-mcp-config')
    await expect(adapter.resume({ ...cfg, nativeRef: ID })).rejects.toThrow('Close the Copilot CLI terminal')
    launch.end?.()
    await adapter.resume({ ...cfg, nativeRef: ID })
    expect(agent.calls('session/load')).toHaveLength(2)
    const signal = new AbortController().signal
    await adapter.readHistory(ID, signal, 123)
    expect(mocks.readHistory).toHaveBeenCalledWith(ID, signal, 123, home)
  })

  it('reuses an unchanged permission check and refuses a rewritten session before another load', async () => {
    await localRecord(ID)
    makeAdapter()
    const file = await open(join(home, 'session-state', ID, 'events.jsonl'))
    const reads = vi.spyOn(Object.getPrototypeOf(file) as typeof file, 'createReadStream')
    await file.close()
    try {
      for (let i = 0; i < 2; i++) {
        await adapter.resume({ ...cfg, nativeRef: ID })
        await adapter.stepAside(cfg.runId)
      }
      expect(reads).toHaveBeenCalledTimes(1)
      await localRecord(ID, [{ type: 'session.permission_grants_recorded', data: {} }])
      await expect(adapter.resume({ ...cfg, nativeRef: ID })).rejects.toThrow('saved approvals')
      expect(reads).toHaveBeenCalledTimes(2)
      expect(agents[0]!.calls('session/load')).toHaveLength(2)
    } finally {
      reads.mockRestore()
    }
  })

  it('refuses saved session and location approvals without running a reset or a prompt', async () => {
    await localRecord(ID, [{ type: 'session.permission_grants_recorded', data: { mcpApprovals: [{ kind: 'example' }] } }])
    makeAdapter()
    await expect(adapter.resume({ ...cfg, nativeRef: ID })).rejects.toThrow('saved approvals')
    expect(agents).toHaveLength(0)
    await writeFile(join(home, 'permissions-config.json'), JSON.stringify({
      locations: { [folder]: { tool_approvals: [{ kind: 'write' }] } },
    }))
    await expect(adapter.start(cfg, message('Hello'))).rejects.toThrow('saved approvals')
    expect(agents).toHaveLength(0)
  })

  it('checks saved URL approvals in JSONC and keeps settings files read-only', async () => {
    const path = join(home, 'settings.json')
    await writeFile(path, '{\n // a synthetic approval\n "allowedUrls": ["https://example.test/"],\n}')
    makeAdapter()
    await expect(adapter.start(cfg, message('Hello'))).rejects.toThrow('saved approvals')
    expect(agents).toHaveLength(0)
    await writeFile(path, '{\n // an unrelated setting\n "editor": "https://example.test/",\n}')
    await adapter.start(cfg, message('Hello'))
    expect(agents[0]!.calls('session/prompt')).toHaveLength(1)
  })

  it('cancels a running turn on permission drift and waits for native close before a handoff', async () => {
    await localRecord(ID)
    useAgent(agent => { agent.deferClose = true })
    makeAdapter()
    await adapter.start(cfg, message('Hello'))
    const agent = agents[0]!
    agent.update({ sessionUpdate: 'config_option_update', configOptions: options(AGENT_MODE, 'auto') })
    expect(agent.last('session/cancel').params).toEqual({ sessionId: ID })
    expect(events).toContainEqual(expect.objectContaining({ type: 'run.failed', message: expect.stringContaining('Manual') }))
    const launch = adapter.terminalLaunch({ ...cfg, nativeRef: ID })
    const returned = vi.fn()
    void launch.then(returned)
    await tick()
    expect(returned).not.toHaveBeenCalled()
    expect(agent.calls('session/close')).toHaveLength(1)
    agent.reply(agent.last('session/close'), {})
    const terminal = await launch
    terminal.end?.()
    expect(returned).toHaveBeenCalledOnce()
    expect(adapter.runsAgent(cfg.runId)).toBe(false)
  })

  it('treats an aborted idle notification as an interrupted turn even if the prompt reports end_turn', async () => {
    makeAdapter()
    await adapter.start(cfg, message('Try an edit'))
    const agent = agents[0]!
    agent.request('denied', 'session/request_permission', permission)
    const request = openRequests().at(-1)!
    await adapter.answer(cfg.runId, request.providerRequestId, { kind: 'approval', decision: 'decline' })
    expect(delivery('denied')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    agent.event('session.idle', { aborted: true })
    agent.reply(agent.last('session/prompt'), { stopReason: 'end_turn' })
    await tick()
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn.completed', interrupted: true }))
  })

  it('uses advertised steering and never replaces a running prompt', async () => {
    makeAdapter()
    await adapter.start(cfg, message('First'))
    const agent = agents[0]!
    const dispatch = vi.fn()
    const steer = adapter.send(cfg.runId, { ...message('Steer'), onSteerDispatch: dispatch })
    await tick()
    expect(agent.last('_session/steering').params).toEqual({ sessionId: ID, prompt: [{ type: 'text', text: 'Steer' }] })
    expect(agent.calls('session/prompt')).toHaveLength(1)
    agent.reply(agent.last('_session/steering'), { outcome: 'injected' })
    await steer
    expect(dispatch).toHaveBeenCalledOnce()
    const fallback = adapter.send(cfg.runId, message('New turn'))
    await tick()
    agent.reply(agent.last('_session/steering'), { outcome: 'promptRequired', reason: 'noRunningTurn' })
    await tick()
    expect(agent.calls('session/prompt')).toHaveLength(1)
    agent.reply(agent.last('session/prompt'), { stopReason: 'end_turn' })
    await fallback
    expect(agent.calls('session/prompt')).toHaveLength(2)
  })

  it('queues without steering, expires approvals on Stop, and refuses a queued message from the interrupted turn', async () => {
    useAgent(agent => { agent.steering = false })
    makeAdapter()
    await adapter.start(cfg, message('First'))
    const agent = agents[0]!
    const second = adapter.send(cfg.runId, message('Queue me'))
    const refused = expect(second).rejects.toThrow('Stopping')
    await tick()
    expect(agent.calls('session/prompt')).toHaveLength(1)
    expect(agent.calls('_session/steering')).toHaveLength(0)
    agent.request('pending', 'session/request_permission', permission)
    await adapter.interrupt(cfg.runId)
    await refused
    expect(agent.last('session/cancel').params).toEqual({ sessionId: ID })
    expect(delivery('pending')?.result).toEqual({ outcome: { outcome: 'cancelled' } })
    agent.event('session.idle', { aborted: true })
    agent.reply(agent.last('session/prompt'), { stopReason: 'cancelled' })
    await tick()
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn.completed', interrupted: true }))
    await adapter.send(cfg.runId, message('After Stop'))
    expect(agent.calls('session/prompt')).toHaveLength(2)
  })

  it('never dispatches the first message after a Stop during session creation', async () => {
    const created = deferred()
    useAgent(agent => {
      agent.deferOpen = true
      agent.stdin.on('data', () => { if (agent.calls('session/new').length) created.resolve() })
    })
    makeAdapter()
    const signal = new AbortController()
    const beforeWrite = vi.fn()
    const starting = adapter.start(cfg, { ...message('Hello'), beforeWrite }, signal.signal)
    await Promise.race([created.promise, starting])
    signal.abort()
    await expect(starting).rejects.toThrow('Stopping')
    const agent = agents[0]!
    agent.open(agent.last('session/new'))
    await tick()
    expect(agent.calls('session/prompt')).toHaveLength(0)
    expect(agent.calls('session/close')).toHaveLength(1)
    expect(beforeWrite).not.toHaveBeenCalled()
    expect(adapter.runsAgent(cfg.runId)).toBe(false)
  })

  it('checks creation and dispatch authorization separately', async () => {
    makeAdapter()
    const beforeWrite = vi.fn()
    await expect(adapter.start(cfg, {
      ...message('First'), beforeCreate: () => { throw new Error('Creation withdrawn') }, beforeWrite,
    })).rejects.toThrow('Creation withdrawn')
    const agent = agents[0]!
    expect(agent.calls('session/new')).toHaveLength(0)
    expect(beforeWrite).not.toHaveBeenCalled()
    const stop = new AbortController()
    await expect(adapter.start(cfg, {
      ...message('Second'), beforeWrite: () => stop.abort(),
    }, stop.signal)).rejects.toThrow('Stopping')
    expect(agent.calls('session/new')).toHaveLength(1)
    expect(agent.calls('session/prompt')).toHaveLength(0)
  })

  it('keeps CLI sign-in actionable, refuses unreviewed slash commands, and stages attachments before the write guard', async () => {
    useAgent(agent => { if (!agents.length) agent.failOpen = 'Authentication required' })
    makeAdapter()
    await expect(adapter.start(cfg, message('Hello'))).rejects.toThrow('copilot login')
    expect(() => adapter.checkMessage(message('/tmp/report.md is the input'))).not.toThrow()
    await expect(adapter.start(cfg, { ...message('/allow-all'), command: { name: 'compact', args: '' } })).rejects.toThrow('terminal')
    expect(agents[0]!.calls('session/prompt')).toHaveLength(0)
    const path = join(root, 'image.png')
    await writeFile(path, 'fixture image bytes')
    const beforeWrite = vi.fn()
    await adapter.start(cfg, { text: 'Read these', beforeWrite, images: [
      { mediaType: 'image/png', path },
      { mediaType: 'application/pdf', name: 'Example.pdf', path: join(root, 'document.pdf') },
    ] })
    expect(agents).toHaveLength(2)
    expect(beforeWrite).toHaveBeenCalledOnce()
    expect(agents[1]!.last('session/prompt').params?.prompt).toEqual([
      { type: 'text', text: `Attached file "Example.pdf": ${join(root, 'document.pdf')}\n\nRead these` },
      { type: 'image', mimeType: 'image/png', data: Buffer.from('fixture image bytes').toString('base64') },
    ])
  })
})
