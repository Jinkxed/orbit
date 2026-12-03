import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodexHousekeeper } from '../../../src/main/housekeeping/codex'
import { DISABLED_FEATURES } from '../../../src/main/providers/codex/lockdown'
import { TASKS } from '../../../src/main/housekeeping/prompts'
import { HOUSEKEEPING_TIMEOUT_MS, type Housekeeper, KILL_GRACE_MS } from '../../../src/main/housekeeping/types'
import { FakeCodexServer, type FakeMcpServer } from './fakes'

type Json = Record<string, unknown>

const SERVERS: FakeMcpServer[] = [
  { name: 'codex_apps', pluginId: null },
  { name: 'swarm', pluginId: null },
  { name: 'node_repl', pluginId: null },
  { name: 'cua_repl', pluginId: 'unified-computer-use@openai-bundled' },
]

const scratch: string[] = []

/** A config.toml stand-in in a temp folder; the housekeeper stats it to decide whether its server list is stale. */
function configFile(body = 'model = "x"\n'): string {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-codex-config-'))
  scratch.push(dir)
  const path = join(dir, 'config.toml')
  writeFileSync(path, body)
  return path
}

function setup(child: () => FakeCodexServer, configPath = configFile()) {
  const spawned: { bin: string; args: string[]; child: FakeCodexServer }[] = []
  const hk = new CodexHousekeeper({
    binPath: '/fake/codex',
    configPath,
    spawn: (bin, args) => {
      const c = child()
      spawned.push({ bin, args, child: c })
      return c
    },
  })
  return { hk, spawned }
}

const params = (fake: FakeCodexServer, method: string) => fake.sent(method)[0]?.['params'] as Json

afterEach(() => {
  vi.useRealTimers()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('CodexHousekeeper', () => {
  it('codex housekeeper sends outputSchema and ephemeral read-only thread', async () => {
    const { hk, spawned } = setup(
      () => new FakeCodexServer({ finalText: '{"title":"Check RFP answers against vendor workbook"}', servers: SERVERS }),
    )
    const res = await hk.run<{ title: string }>('title', 'Check the RFP answers against the vendor workbook')
    expect(res).toMatchObject({
      value: { title: 'Check RFP answers against vendor workbook' },
      backend: 'codex',
      model: 'gpt-6.1-terra',
    })

    const { bin, args, child } = spawned[0]!
    expect(bin).toBe('/fake/codex')
    expect(args).toEqual(['app-server'])
    expect(params(child, 'initialize')).toMatchObject({ clientInfo: { name: 'orbit' } })
    const thread = params(child, 'thread/start')
    expect(thread).toMatchObject({ model: 'gpt-6.1-terra', ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' })
    // A fresh temp folder, never a goal folder, and gone afterwards.
    const cwd = thread['cwd'] as string
    expect(cwd.startsWith(tmpdir())).toBe(true)
    expect(existsSync(cwd)).toBe(false)
    const turn = params(child, 'turn/start')
    expect(turn['threadId']).toBe('thread-hk')
    expect(turn['outputSchema']).toEqual(TASKS.title.schema)
    expect(JSON.stringify(turn['input'])).toContain('Check the RFP answers against the vendor workbook')
    expect(child.killed).toBe(true)
  })

  it('every task runs with connectors, plugins, built-in tools, web search and user MCP servers off', async () => {
    const outputs = { title: '{"title":"T"}', update: '{"line":"L"}', decision: '{"status":"none","text":null}' }
    for (const [task, finalText] of Object.entries(outputs) as [keyof typeof outputs, string][]) {
      const { hk, spawned } = setup(() => new FakeCodexServer({ finalText, servers: SERVERS }))
      await hk.run(task, 'input')
      const config = params(spawned[0]!.child, 'thread/start')['config'] as Json
      expect(config['web_search'], task).toBe('disabled')
      // config.toml's notify program must not run after a housekeeping turn.
      expect(config['notify'], task).toEqual([])
      const features = config['features'] as Record<string, boolean>
      for (const f of ['apps', 'plugins', 'hooks', 'shell_tool', 'unified_exec', 'view_image', 'browser_use', 'computer_use', 'multi_agent', 'multi_agent_v2']) {
        expect(features[f], `${task}: ${f}`).toBe(false)
      }
      expect(Object.keys(features).sort()).toEqual([...DISABLED_FEATURES].sort())
      expect(Object.values(features).every((v) => v === false)).toBe(true)
      expect(config['mcp_servers'], task).toEqual({ swarm: { enabled: false }, node_repl: { enabled: false } })
    }
  })

  it('lists the user MCP servers once per housekeeper, and lists again after a failed listing', async () => {
    let n = 0
    const { hk, spawned } = setup(() => new FakeCodexServer({ finalText: '{"title":"T"}', servers: SERVERS, failServerList: n++ === 0 }))
    await expect(hk.run('title', 'a')).rejects.toThrow(/status list failed/)
    await hk.run('title', 'b')
    await hk.run('title', 'c')
    expect(spawned.map((s) => s.child.sent('mcpServerStatus/list').length)).toEqual([1, 1, 0])
    const config = params(spawned[2]!.child, 'thread/start')['config'] as Json
    expect(config['mcp_servers']).toEqual({ swarm: { enabled: false }, node_repl: { enabled: false } })
  })

  it('a server added to config.toml after the first call is disabled on the next call', async () => {
    const config = configFile('model = "x"\n')
    const lists = [SERVERS, [...SERVERS, { name: 'added_later', pluginId: null }]]
    let n = 0
    const { hk, spawned } = setup(() => new FakeCodexServer({ finalText: '{"title":"T"}', servers: lists[Math.min(n++, 1)] }), config)
    await hk.run('title', 'a')
    expect((params(spawned[0]!.child, 'thread/start')['config'] as Json)['mcp_servers']).toEqual({
      swarm: { enabled: false },
      node_repl: { enabled: false },
    })
    // Unchanged file: the cached list is reused (no listing on the second app-server).
    await hk.run('title', 'b')
    expect(spawned[1]!.child.sent('mcpServerStatus/list')).toHaveLength(0)
    // The user adds a server: size and mtime change, so the next call lists again.
    writeFileSync(config, 'model = "x"\n[mcp_servers.added_later]\ncommand = "x"\n')
    await hk.run('title', 'c')
    expect(spawned[2]!.child.sent('mcpServerStatus/list')).toHaveLength(1)
    expect((params(spawned[2]!.child, 'thread/start')['config'] as Json)['mcp_servers']).toEqual({
      swarm: { enabled: false },
      node_repl: { enabled: false },
      added_later: { enabled: false },
    })
  })

  it('a config.toml edit that keeps the size but moves the mtime also relists, and a missing file always relists', async () => {
    const config = configFile('aaaa')
    const { hk, spawned } = setup(() => new FakeCodexServer({ finalText: '{"title":"T"}', servers: SERVERS }), config)
    await hk.run('title', 'a')
    writeFileSync(config, 'bbbb')
    const later = new Date(Date.now() + 60_000)
    utimesSync(config, later, later)
    await hk.run('title', 'b')
    expect(spawned[1]!.child.sent('mcpServerStatus/list')).toHaveLength(1)
    rmSync(config)
    await hk.run('title', 'c')
    await hk.run('title', 'd')
    expect(spawned[2]!.child.sent('mcpServerStatus/list')).toHaveLength(1)
    expect(spawned[3]!.child.sent('mcpServerStatus/list')).toHaveLength(1)
  })

  it('rejects a lookup without spawning: Codex housekeeping has no connectors', async () => {
    const spawn = vi.fn()
    const hk = new CodexHousekeeper({ binPath: '/fake/codex', spawn })
    await expect(hk.run('lookup', 'q')).rejects.toThrow(/Codex backend has no connectors/)
    await expect(hk.run('tickets', 'INT-1')).rejects.toThrow(/Codex backend has no connectors/)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('declines any server request instead of approving it', async () => {
    const { hk, spawned } = setup(
      () =>
        new FakeCodexServer({
          finalText: '{"line":"x"}',
          serverRequest: { method: 'item/commandExecution/requestApproval', params: {} },
        }),
    )
    await hk.run('update', 'transcript')
    const answers = spawned[0]!.child.responsesTo(900)
    expect(answers).toHaveLength(1)
    expect(answers[0]).toHaveProperty('error')
    expect(answers[0]).not.toHaveProperty('result')
  })

  it('malformed model output rejects with a clear error', async () => {
    const { hk } = setup(() => new FakeCodexServer({ finalText: 'Here is your title: RFP check' }))
    await expect(hk.run('title', 'x')).rejects.toThrow(/housekeeping title: malformed model output/)

    const wrongShape = setup(() => new FakeCodexServer({ finalText: '{"status":"maybe","text":null}' }))
    await expect(wrongShape.hk.run('decision', 'x')).rejects.toThrow(/housekeeping decision: malformed model output/)

    const emptyDecision = setup(() => new FakeCodexServer({ finalText: '{"status":"decided","text":null}' }))
    await expect(emptyDecision.hk.run('decision', 'x')).rejects.toThrow(/housekeeping decision: malformed model output/)
  })

  it('a failed turn rejects with the turn error', async () => {
    const { hk } = setup(() => new FakeCodexServer({ turnStatus: 'failed' }))
    await expect(hk.run('title', 'x')).rejects.toThrow(/housekeeping title: codex turn failed: model overloaded/)
  })

  it('timeout after 60s rejects and kills the child', async () => {
    vi.useFakeTimers()
    const { hk, spawned } = setup(() => new FakeCodexServer({ hang: true }))
    const run = hk.run('title', 'x')
    const settled = expect(run).rejects.toThrow(/housekeeping title: timed out after 60s/)
    await vi.advanceTimersByTimeAsync(HOUSEKEEPING_TIMEOUT_MS - 1)
    expect(spawned[0]!.child.killed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await settled
    expect(spawned[0]!.child.killed).toBe(true)
    expect(spawned[0]!.child.signals[0]).toBe('SIGTERM')
  })

  it('an app-server that ignores SIGTERM gets SIGKILL 2s later', async () => {
    vi.useFakeTimers()
    const { hk, spawned } = setup(() => new FakeCodexServer({ hang: true, ignoreSigterm: true }))
    const settled = expect(hk.run('title', 'x')).rejects.toThrow(/timed out/)
    await vi.advanceTimersByTimeAsync(HOUSEKEEPING_TIMEOUT_MS)
    await settled
    expect(spawned[0]!.child.killed).toBe(false)
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS)
    expect(spawned[0]!.child.signals).toContain('SIGKILL')
    expect(spawned[0]!.child.killed).toBe(true)
  })

  it('dispose stops a call in flight, removes its temp folder, and refuses later calls', async () => {
    const { hk, spawned } = setup(() => new FakeCodexServer({ hang: true }))
    const run = hk.run('title', 'x')
    const settled = expect(run).rejects.toThrow()
    await vi.waitFor(() => expect(params(spawned[0]!.child, 'turn/start')).toBeDefined())
    const cwd = params(spawned[0]!.child, 'thread/start')['cwd'] as string
    expect(existsSync(cwd)).toBe(true)
    hk.dispose()
    expect(spawned[0]!.child.signals[0]).toBe('SIGTERM')
    expect(existsSync(cwd)).toBe(false)
    await settled
    await expect(hk.run('title', 'y')).rejects.toThrow(/disposed/)
    expect(spawned).toHaveLength(1)
  })
})

