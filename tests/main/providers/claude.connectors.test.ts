// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KeptChild } from '../../../src/main/keeper/client'
import { KEEPER_PROTOCOL, newKeeperGen } from '../../../src/main/keeper/protocol'
import { readLines } from '../../../src/main/lines'
import * as connectors from '../../../src/main/providers/claude/connectors'
import { ClaudeAdapter, type ClaudeAdapterOptions } from '../../../src/main/providers/claude/adapter'
import type { RunConfig } from '../../../src/main/providers/types'
import { msg } from '../helpers'
import { noSkills } from './fakeAppServer'
import { FakeClaude } from './fakeClaude'

const FIRST = randomUUID()
const SECOND = randomUUID()
const SESSION = randomUUID()
const TYPE = 'mcp_status'
const config = (runId: string, tools?: RunConfig['tools']): RunConfig => ({
  runId, folder: '/tmp/orbit-test-folder', model: 'claude-haiku-5-5', permissionProfile: 'auto', tools,
})
const init = { type: 'system', subtype: 'init', session_id: SESSION, tools: ['ToolSearch'] }
const done = { type: 'result', subtype: 'success', result: 'ok', is_error: false }
const server = (name: string) => ({ name: `claude.ai ${name}`, status: 'connected', scope: 'claudeai' })

const adapters: ClaudeAdapter[] = []
function makeAdapter(spawn: NonNullable<ClaudeAdapterOptions['spawn']>) {
  const adapter = new ClaudeAdapter({
    spawn, binPath: '/fake/claude', env: {}, injectSkills: noSkills, pendingJobs: async () => [],
    newSessionId: () => SESSION, controlTimeoutMs: 1000,
  })
  adapters.push(adapter)
  return adapter
}

afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.dispose()))
  vi.useRealTimers()
})

function setup() {
  const children: FakeClaude[] = []
  const spawn = vi.fn(() => {
    const child = new FakeClaude([init, done, init, done])
    children.push(child)
    return child
  })
  const adapter = makeAdapter(spawn)
  const start = (runId = FIRST, tools?: RunConfig['tools']) => adapter.start(config(runId, tools), msg('Synthetic prompt'))
  return { adapter, children, spawn, start }
}

function reply(child: FakeClaude, body: unknown, subtype: 'success' | 'error' = 'success', id = child.controlRequests(TYPE).at(-1)!['request_id']) {
  child.emitLine({ type: 'control_response', response: { subtype, request_id: id, response: body } })
}

describe('Claude connector discovery', () => {
  it('asks only on explicit discovery, sends no input, and returns only observed labels and bare names', async () => {
    const { adapter, children, spawn, start } = setup()
    await start()
    await adapter.send(FIRST, msg('Follow-up'))
    const child = children[0]!
    expect(child.controlRequests(TYPE)).toEqual([])
    expect(await adapter.connectorSnapshot(SECOND)).toBeUndefined()

    const result = adapter.connectorSnapshot(FIRST)
    expect(child.controlRequests(TYPE)).toEqual([
      { type: 'control_request', request_id: expect.any(String), request: { subtype: TYPE } },
    ])
    reply(child, { mcpServers: [
      {
        ...server('Example Calendar'),
        config: { id: 'synthetic-id', url: 'https://example.invalid', headers: { Authorization: 'synthetic-secret' } },
        tools: [
          { name: 'list_events', description: 'Synthetic private description', inputSchema: {} },
          { name: 'list_events' }, { name: 'mcp__example__delete_event' }, { name: SESSION },
          { name: 'https://example.invalid' }, { name: 'nested name' }, { name: 'list_events\n' },
        ],
      },
      { ...server('Example Drive'), status: 'needs-auth', tools: [{ name: 'read_file' }] },
      { ...server('Example Notes'), status: 'disabled' },
      { ...server('Example Mail'), status: 'pending' },
      { name: 'orbit', status: 'connected' }, server(SESSION), server('https://example.invalid'), null,
    ] })

    await expect(result).resolves.toEqual([
      { name: 'Example Calendar', enabled: true, tools: ['list_events'] },
      { name: 'Example Drive', needsAuth: true }, { name: 'Example Notes', enabled: false }, { name: 'Example Mail' },
    ])
    expect(child.userMessages).toHaveLength(2)
    expect(child.controlRequests('mcp_call')).toEqual([])
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it('routes to the exact child, ignores another child’s response, and reads again on the next request', async () => {
    const { adapter, children, spawn, start } = setup()
    await start()
    await start(SECOND)
    const [first, second] = children as [FakeClaude, FakeClaude]
    const firstResult = adapter.connectorSnapshot(FIRST)
    expect(second.controlRequests(TYPE)).toEqual([])
    reply(second, { mcpServers: [server('Wrong Service')] }, 'success', first.controlRequests(TYPE)[0]!['request_id'])
    const secondResult = adapter.connectorSnapshot(SECOND)
    reply(second, { mcpServers: [server('Second Service')] })
    reply(first, { mcpServers: [server('First Service')] })
    await expect(firstResult).resolves.toEqual([{ name: 'First Service', enabled: true }])
    await expect(secondResult).resolves.toEqual([{ name: 'Second Service', enabled: true }])

    const next = adapter.connectorSnapshot(FIRST)
    reply(first, { mcpServers: [] })
    await expect(next).resolves.toEqual([])
    expect(first.controlRequests(TYPE)).toHaveLength(2)
    expect(second.controlRequests(TYPE)).toHaveLength(1)
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it('settles pending requests when the child exits or stops, and skips tool-less runs', async () => {
    const { adapter, children, spawn, start } = setup()
    const completed = new Promise<void>((resolve) => adapter.onEvent((runId, event) => {
      if (runId === FIRST && event.type === 'turn.completed') resolve()
    }))
    await start()
    await completed
    const child = children[0]!
    const gone = once(child, 'close')
    const pending = adapter.connectorSnapshot(FIRST)
    child.die(0)
    await gone
    await expect(pending).resolves.toBeUndefined()
    await expect(adapter.connectorSnapshot(FIRST)).resolves.toBeUndefined()
    expect(spawn).toHaveBeenCalledTimes(1)

    await adapter.send(FIRST, msg('Resume'))
    const replacement = children[1]!
    expect(replacement.controlRequests(TYPE)).toEqual([])
    const stopping = adapter.connectorSnapshot(FIRST)
    await adapter.stop(FIRST)
    await expect(stopping).resolves.toBeUndefined()
    await expect(adapter.connectorSnapshot(FIRST)).resolves.toBeUndefined()

    await start(SECOND, 'none')
    await expect(adapter.connectorSnapshot(SECOND)).resolves.toBeUndefined()
    expect(children[2]!.controlRequests(TYPE)).toEqual([])
  })

  it('discards a response after the session is released', async () => {
    const { adapter, children, start } = setup()
    await start()
    const child = children[0]!
    const pending = adapter.connectorSnapshot(FIRST)
    adapter.releaseWhenIdle(FIRST)
    reply(child, { mcpServers: [server('Released Service')] })
    await expect(pending).resolves.toBeUndefined()
    await expect(adapter.connectorSnapshot(FIRST)).resolves.toBeUndefined()
    expect(child.controlRequests(TYPE)).toHaveLength(1)
  })

  it('drops a pending status request and ignores its late response after cancellation', async () => {
    const { adapter, children, start } = setup()
    await start()
    const stop = new AbortController()
    const pending = adapter.connectorSnapshot(FIRST, stop.signal)
    stop.abort()
    await expect(pending).resolves.toBeUndefined()
    reply(children[0]!, { mcpServers: [server('Stale Service')] })
    await expect(adapter.connectorSnapshot(FIRST, stop.signal)).resolves.toBeUndefined()
    expect(children[0]!.controlRequests(TYPE)).toHaveLength(1)
  })

  it('returns unavailable for refusals, malformed replies, and timeouts without retries', async () => {
    const { adapter, children, start } = setup()
    await start()
    const child = children[0]!
    const refused = adapter.connectorSnapshot(FIRST)
    reply(child, { mcpServers: [server('Refused Service')] }, 'error')
    await expect(refused).resolves.toBeUndefined()
    const malformed = adapter.connectorSnapshot(FIRST)
    reply(child, { mcpServers: 'unexpected' })
    await expect(malformed).resolves.toBeUndefined()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const unanswered = adapter.connectorSnapshot(FIRST)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(unanswered).resolves.toBeUndefined()
    expect(child.controlRequests(TYPE)).toHaveLength(3)
  })

  it('uses only live init labels for a kept child, without sending status metadata through the keeper', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orbit-claude-connectors-'))
    vi.stubEnv('ORBIT_HOME', root)
    const project = vi.spyOn(connectors, 'connectorHints')
    const [client, keeper] = duplexPair()
    const child = new KeptChild(FIRST, newKeeperGen(), async () => client as Socket)
    const adapter = makeAdapter(() => child)
    const sent: Record<string, unknown>[] = []
    const acknowledgments = new Map<number, () => void>()
    const emit = (m: unknown) => keeper.write(`${JSON.stringify(m)}\n`)
    readLines(keeper, (line) => {
      const m = JSON.parse(line)
      if (m.t === 'in') sent.push(JSON.parse(m.line))
      if (m.t === 'kill') emit({ t: 'exit', code: 0, signal: null })
      if (m.t === 'ack') {
        acknowledgments.get(m.n)?.()
        acknowledgments.delete(m.n)
      }
    })
    let n = 0
    const out = (m: unknown) => new Promise<void>((resolve) => {
      acknowledgments.set(++n, resolve)
      emit({ t: 'out', n, line: JSON.stringify(m) })
    })
    try {
      const started = adapter.start(config(FIRST), msg('Synthetic prompt'))
      // The first init is a buffered record from before this connection.
      await vi.waitFor(() => expect(sent).toHaveLength(2))
      emit({ t: 'hello', protocol: KEEPER_PROTOCOL, childPid: null, busy: true, open: [], keptThrough: 1 })
      await out({ ...init, mcp_servers: [server('Historical Service')] })
      await started
      await expect(adapter.connectorSnapshot(FIRST)).resolves.toBeUndefined()

      await out({ ...init, mcp_servers: [server('Observed Service')], tools: ['ToolSearch', 'mcp__Observed_Service__list_data'] })
      expect(project).not.toHaveBeenCalledWith(expect.any(Array), false)
      await expect(adapter.connectorSnapshot(FIRST)).resolves.toEqual([{ name: 'Observed Service', enabled: true }])
      expect(project).toHaveBeenCalledWith(expect.any(Array), false)
      project.mockRestore()
      await out({ type: 'system', subtype: 'commands_changed', commands: [] })
      await expect(adapter.connectorSnapshot(FIRST)).resolves.toBeUndefined()
      await out({ ...init, mcp_servers: [server('Later Service')] })
      await expect(adapter.connectorSnapshot(FIRST)).resolves.toEqual([{ name: 'Later Service', enabled: true }])
      await out(init)
      await expect(adapter.connectorSnapshot(FIRST)).resolves.toBeUndefined()
      expect(sent.map((m) => m['type'])).toEqual(['control_request', 'user'])
    } finally {
      const closed = once(child, 'close')
      await adapter.stop(FIRST)
      await closed
      client.destroy()
      keeper.destroy()
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
