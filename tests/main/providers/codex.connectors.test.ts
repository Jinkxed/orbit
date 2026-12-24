// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodexAdapter } from '../../../src/main/providers/codex/adapter'
import type { RunConfig } from '../../../src/main/providers/types'
import { msg } from '../helpers'
import { FakeAppServer, HOLD, noSkills, Reject } from './fakeAppServer'

const method = 'app/installed'
const installed = (runtimeName: string | null) => ({ id: 'synthetic-connector-id', runtimeName, enabled: true, callable: true })
const snapshot = { apps: [installed('Acme Docs')] }

function setup() {
  const server = new FakeAppServer([])
  server.handlers.set('initialize', () => ({}))
  server.handlers.set('account/read', () => ({ account: null, requiresOpenaiAuth: false }))
  let threads = 0
  let turns = 0
  server.handlers.set('thread/start', () => ({ thread: { id: `thread-${++threads}` } }))
  server.handlers.set('turn/start', () => ({ turn: { id: `turn-${++turns}` } }))
  server.handlers.set('turn/interrupt', () => ({}))
  server.handlers.set('mcpServerStatus/list', () => ({ data: [] }))
  server.handlers.set(method, () => snapshot)
  const spawn = vi.fn(() => server)
  const adapter = new CodexAdapter({
    injectSkills: noSkills, binPath: '/fake/codex', env: { CODEX_HOME: '/orbit-test/no-codex-home' }, spawn, callTimeoutMs: 1000,
  })
  const start = (runId: string, tools?: RunConfig['tools']) => adapter.start({
    runId, folder: '/tmp/orbit-test-folder', model: 'gpt-6.1-terra', permissionProfile: 'auto', tools,
  }, msg('Check a synthetic release'))
  const pendingSnapshot = (runId: string) => {
    server.handlers.set(method, () => HOLD)
    const result = adapter.connectorSnapshot(runId)
    const request = server.sent(method).at(-1)!
    return { result, reply: () => server.emitLine({ id: request['id'], result: snapshot }) }
  }
  return { adapter, server, spawn, start, pendingSnapshot }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('Codex connector discovery', () => {
  it('reads only when asked and scopes each request to its own active thread on the existing connection', async () => {
    const { adapter, server, spawn, start } = setup()
    await expect(adapter.connectorSnapshot('run-a')).resolves.toBeUndefined()
    expect(spawn).not.toHaveBeenCalled()
    const first = await start('run-a')
    const second = await start('run-b')
    expect(server.sent(method)).toEqual([])
    const before = server.received.length
    server.handlers.set(method, (params) => ({ apps: [installed(params['threadId'] === first.nativeRef ? 'Acme Docs' : 'Acme Mail')] }))

    await expect(adapter.connectorSnapshot(first.nativeRef)).resolves.toBeUndefined()
    await expect(adapter.connectorSnapshot('run-a')).resolves.toEqual([{ name: 'Acme Docs', enabled: true, callable: true }])
    await expect(adapter.connectorSnapshot('run-b')).resolves.toEqual([{ name: 'Acme Mail', enabled: true, callable: true }])
    server.handlers.set(method, () => ({ apps: [] }))
    await expect(adapter.connectorSnapshot('run-a')).resolves.toEqual([])

    expect(spawn).toHaveBeenCalledTimes(1)
    expect(server.received.slice(before).map((message) => [message['method'], message['params']])).toEqual(
      [first, second, first].map(({ nativeRef }) => [method, { threadId: nativeRef, forceRefresh: false }]),
    )
  })

  it('projects only observed labels and availability and keeps disabled connectors uncallable', async () => {
    const { adapter, server, start } = setup()
    await start('run-a')
    server.handlers.set(method, () => ({ apps: [
      { ...installed('  Acme Docs  '), description: 'Fixture description', token: 'fixture-token', tools: ['unverified_tool'] },
      { ...installed('Acme Calendar'), enabled: false },
      { ...installed('Acme Mail'), callable: false },
      installed(null),
      installed('synthetic-connector-id'),
    ] }))
    await expect(adapter.connectorSnapshot('run-a')).resolves.toEqual([
      { name: 'Acme Docs', enabled: true, callable: true },
      { name: 'Acme Calendar', enabled: false, callable: false },
      { name: 'Acme Mail', enabled: true, callable: false },
    ])
  })

  it('skips tool-less turns and drops an answer that arrives after the run starts a replacement session', async () => {
    const { adapter, server, start, pendingSnapshot } = setup()
    await start('tool-less', 'none')
    const before = server.received.length
    await expect(adapter.connectorSnapshot('tool-less')).resolves.toBeUndefined()
    expect(server.received).toHaveLength(before)

    await start('run-a')
    const pending = pendingSnapshot('run-a')
    await adapter.stop('run-a')
    await start('run-a')
    pending.reply()
    await expect(pending.result).resolves.toBeUndefined()
    expect(server.sent(method)).toHaveLength(1)
  })

  it('drops an answer after the turn ends and skips discovery on the idle thread', async () => {
    const { adapter, server, start, pendingSnapshot } = setup()
    const { nativeRef } = await start('run-a')
    const pending = pendingSnapshot('run-a')
    server.emitLine({ method: 'turn/completed', params: { threadId: nativeRef, turn: { id: 'turn-1', status: 'completed' } } })
    pending.reply()
    await expect(pending.result).resolves.toBeUndefined()
    await expect(adapter.connectorSnapshot('run-a')).resolves.toBeUndefined()
    expect(server.sent(method)).toHaveLength(1)
  })

  it.each(['account/updated', 'app/list/updated'])('drops an in-flight answer after %s', async (notification) => {
    const { start, server, pendingSnapshot } = setup()
    await start('run-a')
    const pending = pendingSnapshot('run-a')
    server.emitLine({ method: notification, params: {} })
    pending.reply()
    await expect(pending.result).resolves.toBeUndefined()
    expect(server.sent(method)).toHaveLength(1)
  })

  it('drops a pending app inventory read when the caller disconnects', async () => {
    const { adapter, server, start } = setup()
    await start('run-a')
    server.handlers.set(method, () => HOLD)
    const stop = new AbortController()
    const pending = adapter.connectorSnapshot('run-a', stop.signal)
    stop.abort()
    await expect(pending).resolves.toBeUndefined()
    expect(server.sent(method)).toHaveLength(1)
  })

  it('reports unavailable on unsupported, malformed, timed-out, and disconnected reads without retrying', async () => {
    const { adapter, server, spawn, start, pendingSnapshot } = setup()
    await start('run-a')
    const before = server.received.length
    server.handlers.set(method, () => new Reject('Synthetic unsupported method', -32601))
    await expect(adapter.connectorSnapshot('run-a')).resolves.toBeUndefined()
    server.handlers.set(method, () => ({ apps: [{ ...installed('Acme Docs'), enabled: 'true' }] }))
    await expect(adapter.connectorSnapshot('run-a')).resolves.toBeUndefined()

    vi.useFakeTimers()
    const timed = pendingSnapshot('run-a')
    await vi.advanceTimersByTimeAsync(1000)
    await expect(timed.result).resolves.toBeUndefined()
    timed.reply()
    const disconnected = pendingSnapshot('run-a')
    await adapter.closeForSmoke()
    await expect(disconnected.result).resolves.toBeUndefined()
    await expect(adapter.connectorSnapshot('run-a')).resolves.toBeUndefined()

    expect(server.received.slice(before).map((message) => message['method'])).toEqual(Array(4).fill(method))
    expect(spawn).toHaveBeenCalledTimes(1)
  })
})
