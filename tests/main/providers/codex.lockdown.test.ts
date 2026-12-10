import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CodexAdapter } from '../../../src/main/providers/codex/adapter'
import { DISABLED_FEATURES, codexLockdown } from '../../../src/main/providers/codex/lockdown'
import { codexContained, SHIFT_PROFILE, SHIFT_TOOLS_SERVER } from '../../../src/main/providers/codex/contained'
import { keychainReadArgs } from '../../../src/main/openrouter/keychain'
import { openRouterRoute } from '../../../src/main/openrouter/route'
import type { ContainedExecution, RunConfig } from '../../../src/main/providers/types'
import { FakeAppServer, HOLD, loadFixture, noSkills, Reject } from './fakeAppServer'
import { msg } from '../helpers'

type Json = Record<string, unknown>

const cfg = (over: Partial<RunConfig> = {}): RunConfig => ({
  runId: 'run-1',
  folder: '/tmp/orbit-test-folder',
  model: 'gpt-6.1-terra',
  permissionProfile: 'auto',
  ...over,
})

describe('codex tool-less runs', () => {
  it('tools none starts a read-only, never-approve, non-ephemeral thread with features and user MCP servers off', async () => {
    const server = new FakeAppServer(loadFixture('simple'))
    server.handlers.set('mcpServerStatus/list', () => ({
      data: [
        { name: 'mine', pluginId: null },
        { name: 'codex_apps', pluginId: null },
        { name: 'from-plugin', pluginId: 'p1' },
      ],
      nextCursor: null,
    }))
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: '/fake/codex', env: {}, spawn: () => server })

    await adapter.start(cfg({ tools: 'none', sessionTools: true }), msg('hello'))

    expect(server.sent('thread/start')[0]!['params']).toEqual({
      cwd: '/tmp/orbit-test-folder',
      model: 'gpt-6.1-terra',
      ...codexLockdown(['mine']),
      serviceTier: 'default',
      ephemeral: false,
    })
    const params = server.sent('thread/start')[0]!['params'] as Json
    expect(params['sandbox']).toBe('read-only')
    expect(params['approvalPolicy']).toBe('never')
    const config = params['config'] as { features: Json; mcp_servers: Json; web_search: string; notify: unknown[] }
    for (const f of DISABLED_FEATURES) expect(config.features[f]).toBe(false)
    expect(config).toMatchObject({ web_search: 'disabled', notify: [] })
    expect(config.mcp_servers).toEqual({ mine: { enabled: false } })
    adapter.dispose()
  })

  it('a tool-less run on OpenRouter adds its model provider beside the lockdown config, every lockdown key kept', async () => {
    const route = openRouterRoute('keychain', keychainReadArgs('Orbit OpenRouter'))
    const server = new FakeAppServer(loadFixture('simple'))
    server.handlers.set('mcpServerStatus/list', () => ({ data: [{ name: 'mine', pluginId: null }], nextCursor: null }))
    server.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'] } }))
    // The thread was made on OpenRouter, so its resume is routed too.
    server.handlers.set('thread/read', (p) => ({ thread: { id: p['threadId'], turns: [], modelProvider: 'orbit-openrouter' } }))
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: '/fake/codex', env: {}, spawn: () => server, route: async () => route })

    await adapter.start(cfg({ tools: 'none', model: 'openrouter/auto-code' }), msg('hello'))
    const lockdown = codexLockdown(['mine'])
    const started = server.sent('thread/start')[0]!['params'] as Json
    expect(started['modelProvider']).toBe('orbit-openrouter')
    expect(started['config']).toEqual({ ...lockdown.config, model_providers: { 'orbit-openrouter': route.providerConfig } })
    expect(started).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never' })

    await adapter.resume({ ...cfg({ runId: 'run-2', tools: 'none', model: 'openrouter/auto-code' }), nativeRef: 'thr-1' })
    const resumed = server.sent('thread/resume')[0]!['params'] as Json
    expect(resumed['config']).toEqual({ ...lockdown.config, model_providers: { 'orbit-openrouter': route.providerConfig } })
    adapter.dispose()
  })

  it('tools none resumes read-only, never-approve, with config lockdown', async () => {
    const server = new FakeAppServer(loadFixture('simple'))
    server.handlers.set('mcpServerStatus/list', () => ({ data: [{ name: 'mine', pluginId: null }], nextCursor: null }))
    server.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'] } }))
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: '/fake/codex', env: {}, spawn: () => server })

    await adapter.resume({ ...cfg({ tools: 'none', permissionProfile: 'full', sessionTools: true }), nativeRef: 'thr-1' })

    const params = server.sent('thread/resume')[0]!['params'] as Json
    expect(params['sandbox']).toBe('read-only')
    expect(params['approvalPolicy']).toBe('never')
    expect(params['ephemeral']).toBeUndefined()
    const config = params['config'] as { features: Json; mcp_servers: Json; web_search: string; notify: unknown[] }
    expect(config).toMatchObject({ web_search: 'disabled', notify: [], mcp_servers: { mine: { enabled: false } } })
    for (const f of DISABLED_FEATURES) expect(config.features[f]).toBe(false)
    adapter.dispose()
  })

  // The deadline's clock is faked and moved only once the held call is out: the handshake before it (answered through
  // setImmediate, which stays real) can then never lose a race with a 40 ms timer when the process is descheduled under
  // load, which made this test fail on account/read in a full suite.
  it('a never-answering mcpServerStatus/list fails start and resume within the call deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      // The held call tells the test it is out, so nothing spins waiting for it (a regression fails at the test's timeout).
      let received = 0
      let heard = () => {}
      const server = new FakeAppServer(loadFixture('simple'))
      server.handlers.set('mcpServerStatus/list', () => {
        received++
        heard()
        return HOLD
      })
      const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: '/fake/codex', env: {}, callTimeoutMs: 40, spawn: () => server })
      const listed = (n: number) =>
        new Promise<void>((done) => {
          heard = () => received >= n && done()
          heard()
        })

      const start = expect(adapter.start(cfg({ tools: 'none' }), msg('hello'))).rejects.toThrow('codex app-server did not respond to mcpServerStatus/list within 40ms')
      await listed(1)
      vi.advanceTimersByTime(40)
      await start
      const resume = expect(adapter.resume({ ...cfg({ tools: 'none' }), nativeRef: 'thr-1' })).rejects.toThrow(/mcpServerStatus\/list within 40ms/)
      await listed(2)
      vi.advanceTimersByTime(40)
      await resume
      expect(server.sent('thread/start')).toHaveLength(0)
      adapter.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('tool-less starts and resumes list the user MCP servers once while config.toml is unchanged', async () => {
    const home = mkdtempSync(join(tmpdir(), 'orbit-codex-home-'))
    try {
      writeFileSync(join(home, 'config.toml'), 'model = "x"\n')
      const server = new FakeAppServer(loadFixture('simple'))
      server.handlers.set('mcpServerStatus/list', () => ({ data: [{ name: 'mine', pluginId: null }], nextCursor: null }))
      server.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'] } }))
      const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: '/fake/codex', env: { CODEX_HOME: home }, spawn: () => server })
      await adapter.start(cfg({ tools: 'none', sessionTools: true }), msg('hello'))
      await adapter.resume({ ...cfg({ runId: 'run-2', tools: 'none' }), nativeRef: 'thr-1' })
      expect(server.sent('mcpServerStatus/list')).toHaveLength(1)
      expect((server.sent('thread/resume')[0]!['params'] as { config: Json })['config']['mcp_servers']).toEqual({ mine: { enabled: false } })
      // A config.toml edit lists again.
      writeFileSync(join(home, 'config.toml'), 'model = "x"\n[mcp_servers.other]\ncommand = "x"\n')
      await adapter.resume({ ...cfg({ runId: 'run-3', tools: 'none' }), nativeRef: 'thr-1' })
      expect(server.sent('mcpServerStatus/list')).toHaveLength(2)
      adapter.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('a normal run still starts with its permission profile', async () => {
    const server = new FakeAppServer(loadFixture('simple'))
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: '/fake/codex', env: {}, spawn: () => server })
    await adapter.start(cfg(), msg('hello'))
    expect(server.sent('mcpServerStatus/list')).toHaveLength(0)
    expect((server.sent('thread/start')[0]!['params'] as Json)['sandbox']).toBe('workspace-write')
    adapter.dispose()
  })
})

describe('codex contained runs (a shift worker)', () => {
  const contained: ContainedExecution = {
    scratch: '/private/var/folders/zz/T/orbit-shift-0123456789ab',
    denied: ['/denied'],
    report: { command: '/usr/bin/perl', args: ['/relay.pl'], env: { ORBIT_SHIFT_CAP: 'cap' } },
  }
  // Orbit's session tools and the Chrome-off servers asked for too: neither may reach past the fence, nor replace its
  // config with a thread config of their own.
  const fenced = (over: Partial<RunConfig> = {}): RunConfig => cfg({ contained, sessionTools: true, chrome: false, ...over })
  /** The fence's settings as the run's folder has them, the user's own server `mine` off. */
  const fence = () => codexContained('/tmp/orbit-test-folder', contained, ['mine'])

  const fencedServer = () => {
    const server = new FakeAppServer(loadFixture('simple'))
    server.handlers.set('mcpServerStatus/list', () => ({ data: [{ name: 'mine', pluginId: null }], nextCursor: null }))
    server.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'], turns: [] } }))
    server.handlers.set('config/read', () => ({ config: {} }))
    return server
  }

  /** What every contained thread call carries: the fence's profile and config, no sandbox, and orbit_shift its one live server. */
  const expectFenced = (params: Json) => {
    expect(params).toMatchObject({ permissions: SHIFT_PROFILE, approvalPolicy: 'never' })
    expect(params).not.toHaveProperty('sandbox')
    expect(params['config']).toEqual(fence().config)
    const servers = (params['config'] as { mcp_servers: Json }).mcp_servers
    expect(servers).toEqual({ mine: { enabled: false }, [SHIFT_TOOLS_SERVER]: expect.objectContaining({ command: '/usr/bin/perl', args: ['/relay.pl'] }) })
  }

  it("thread/start carries the fence's permissions profile and config, the user's MCP servers off and orbit_shift the one server", async () => {
    const server = fencedServer()
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: '/fake/codex', env: {}, spawn: () => server })
    await adapter.start(fenced(), msg('Fix the export'))
    const params = server.sent('thread/start')[0]!['params'] as Json
    expect(params).toEqual({ cwd: '/tmp/orbit-test-folder', model: 'gpt-6.1-terra', ...fence(), serviceTier: 'default' })
    expectFenced(params)
    expect(server.sent('config/read')).toEqual([])
    adapter.dispose()
  })

  it('thread/resume carries the same fence, never widened: a resume under any other profile would run unfenced', async () => {
    const server = fencedServer()
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: '/fake/codex', env: {}, spawn: () => server })
    await adapter.resume({ ...fenced({ permissionProfile: 'full' }), nativeRef: 'thr-worker' })
    const params = server.sent('thread/resume')[0]!['params'] as Json
    expect(params).toMatchObject({ threadId: 'thr-worker', cwd: '/tmp/orbit-test-folder' })
    expectFenced(params)
    expect(server.sent('config/read')).toEqual([])
    adapter.dispose()
  })

  it('a worker taken back at launch (reattach) resumes under the same fence', async () => {
    const server = fencedServer()
    // Its turn went on in Orbit's app-server while Orbit was closed: the reattach takes it back, live.
    server.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'], turns: [{ id: 'turn-kept', status: 'inProgress', items: [], error: null }] } }))
    const adapter = new CodexAdapter({
      injectSkills: noSkills,
      binPath: '/fake/codex',
      env: {},
      spawn: () => server,
      storedItemIds: () => [],
      lastUserTurn: () => ({ lastUserText: null, lastUserAt: null }),
    })
    expect(await adapter.reattach({ ...fenced(), nativeRef: 'thr-worker' })).toBe('attached')
    const params = server.sent('thread/resume')[0]!['params'] as Json
    expect(params).toMatchObject({ threadId: 'thr-worker', excludeTurns: true })
    expectFenced(params)
    adapter.dispose()
  })
})

describe('codex archive', () => {
  it('archives a retired thread through thread/archive', async () => {
    const server = new FakeAppServer(loadFixture('simple'))
    server.handlers.set('thread/archive', () => ({}))
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: '/fake/codex', env: {}, spawn: () => server })

    await adapter.archive('thr-retired')

    expect(server.sent('thread/archive').map((m) => m['params'])).toEqual([{ threadId: 'thr-retired' }])
    adapter.dispose()
  })

  it('a thread already archived (no rollout left, as the bundled app-server answers) counts as archived', async () => {
    const server = new FakeAppServer(loadFixture('simple'))
    server.handlers.set('thread/archive', (p) => new Reject(`no rollout found for thread id ${String(p['threadId'])}`, -32600))
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: '/fake/codex', env: {}, spawn: () => server })

    await expect(adapter.archive('thr-archived')).resolves.toBeUndefined()
    adapter.dispose()
  })

  it('any other refusal still fails the archive', async () => {
    const server = new FakeAppServer(loadFixture('simple'))
    server.handlers.set('thread/archive', () => new Reject('invalid session id: invalid character', -32600))
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: '/fake/codex', env: {}, spawn: () => server })

    await expect(adapter.archive('not-a-thread')).rejects.toThrow(/invalid session id/)
    adapter.dispose()
  })
})
