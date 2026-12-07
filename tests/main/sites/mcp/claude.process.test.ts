import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CANNOT_CALL, CLAUDE_MCP_ARGS, ClaudeMcp, claudeSession, type SpawnClaude } from '../../../../src/main/sites/mcp/claude'
import { collectionsOf, listAllSites, updateName } from '../../../../src/main/sites/mcp/contract'
import { ToolCallError } from '../../../../src/main/sites/mcp/types'

const FAKE = join(__dirname, '../../../fixtures/siteMcp/claude.mjs')
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** The stand-in claude, configured with `config`, on the node running the tests; its args are what Orbit passed. */
function standIn(config: object): { spawn: SpawnClaude; log: () => Record<string, unknown>[]; args: string[][] } {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-site-mcp-'))
  dirs.push(dir)
  const logPath = join(dir, 'log.jsonl')
  const args: string[][] = []
  return {
    args,
    spawn: (_bin, a, cwd) => {
      args.push(a)
      return spawn(process.execPath, [FAKE, ...a], {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', FAKE_CLAUDE_SITES: JSON.stringify(config), FAKE_CLAUDE_LOG: logPath },
      })
    },
    log: () => {
      try {
        return readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
      } catch {
        return []
      }
    },
  }
}

const open = (s: ReturnType<typeof standIn>) => ClaudeMcp.open('claude', tmpdir(), s.spawn)

describe('ClaudeMcp (stand-in claude)', () => {
  // Whether claude.ai connectors are expected reads ENABLE_CLAUDEAI_MCP_SERVERS: every test starts with it unset (as a
  // default shell has it), whatever the shell running the suite says; the test of it sets it itself.
  const shell = process.env['ENABLE_CLAUDEAI_MCP_SERVERS']
  beforeEach(() => void delete process.env['ENABLE_CLAUDEAI_MCP_SERVERS'])
  afterEach(() => {
    if (shell === undefined) delete process.env['ENABLE_CLAUDEAI_MCP_SERVERS']
    else process.env['ENABLE_CLAUDEAI_MCP_SERVERS'] = shell
  })

  it('starts claude with no turn, nothing persisted, default mode and asks sent to Orbit', async () => {
    const s = standIn({})
    const claude = await open(s)
    await claude.close()
    expect(s.args).toEqual([CLAUDE_MCP_ARGS])
    expect(CLAUDE_MCP_ARGS).toEqual(expect.arrayContaining(['--no-session-persistence', '--permission-prompt-tool', 'stdio']))
    expect(CLAUDE_MCP_ARGS.join(' ')).toContain('--permission-mode default')
  })

  it('waits for pending servers and for the connectors a claude.ai login loads after it starts', async () => {
    const s = standIn({
      claudeAi: true,
      pendingFirst: true,
      servers: [
        { name: 'local', status: 'connected', store: {} },
        { name: 'claude.ai Acme Sites', status: 'connected', connector: true, store: { prefix: 'staff' } },
        { name: 'claude.ai Mail', status: 'needs-auth', connector: true },
      ],
    })
    const claude = await open(s)
    try {
      const first = await claude.status()
      expect(first.map((x) => [x.name, x.status])).toEqual([['local', 'pending']])
      const settled = (await claude.settledStatus()).list
      expect(settled.map((x) => [x.name, x.status, x.connector, x.tools.length])).toEqual([
        ['local', 'connected', false, 3],
        ['claude.ai Acme Sites', 'connected', true, 3],
        ['claude.ai Mail', 'needs-auth', true, 0],
      ])
    } finally {
      await claude.close()
    }
  })

  it("answers a change's status as soon as its own server is known, without waiting for the connectors", async () => {
    const s = standIn({
      claudeAi: true,
      servers: [
        { name: 'local', status: 'connected', store: {} },
        { name: 'claude.ai Acme Sites', status: 'connected', connector: true, store: {} },
      ],
    })
    const claude = await open(s)
    try {
      expect((await claude.settledStatus('local')).list.map((x) => x.name)).toEqual(['local'])
      expect((await claude.settledStatus()).list.map((x) => x.name)).toEqual(['local', 'claude.ai Acme Sites'])
    } finally {
      await claude.close()
    }
  })

  it('lists and changes through mcp_call with check_permissions and the raw result, allowing only its own ask', async () => {
    const s = standIn({ ask: true, servers: [{ name: 'claude.ai Acme Sites', status: 'connected', store: { prefix: 'staff', breaks: true } }] })
    const claude = await open(s)
    try {
      const [server] = (await claude.settledStatus()).list
      const [c] = collectionsOf(server!.tools)
      expect(c).toMatchObject({ list: 'staff_list_sites', nameBreaksLinks: true })
      const call = (tool: string, args: Record<string, unknown>) => claude.call(server!.name, tool, args)
      expect((await listAllSites(call, c!.list)).map((x) => x.id)).toEqual(['s2', 's3', 's1'])
      await expect(updateName(call, c!, 's1', 'launch', true)).rejects.toThrow('The address launch is taken.')
      const log = s.log()
      expect(log.filter((e) => e['call'])).toEqual([
        { call: 'mcp__claude_ai_Acme_Sites__staff_list_sites', arguments: {}, check_permissions: true, result_not_for_model: true },
        { call: 'mcp__claude_ai_Acme_Sites__staff_list_sites', arguments: { offset: 2 }, check_permissions: true, result_not_for_model: true },
        {
          call: 'mcp__claude_ai_Acme_Sites__staff_update_site_name',
          arguments: { id: 's1', name: 'launch', confirmOldLinkBreaks: true },
          check_permissions: true,
          result_not_for_model: true,
        },
      ])
      expect(log.filter((e) => e['ask']).map((e) => e['behavior'])).toEqual(['allow', 'allow', 'allow'])
    } finally {
      await claude.close()
    }
  })

  it('reads a server that keeps old links working as such', async () => {
    const s = standIn({ servers: [{ name: 'acme', status: 'connected', store: { breaks: false } }] })
    const claude = await open(s)
    try {
      const [server] = (await claude.settledStatus()).list
      expect(collectionsOf(server!.tools)[0]!.nameBreaksLinks).toBe(false)
      expect((await claude.settledStatus()).partial).toBeNull()
    } finally {
      await claude.close()
    }
  })

  it('says the list may be partial when a claude.ai login never signals its connectors arrived', async () => {
    const s = standIn({ claudeAi: true, noSignal: true, servers: [{ name: 'local', status: 'connected', store: {} }] })
    const claude = await open(s)
    try {
      const { list, partial } = await claude.settledStatus()
      expect(list.map((x) => x.name)).toEqual(['local'])
      expect(partial).toBe("Claude Code hadn't loaded its claude.ai connectors yet")
    } finally {
      await claude.close()
    }
  })

  it('expects no connectors on a claude.ai login that turned them off', async () => {
    process.env['ENABLE_CLAUDEAI_MCP_SERVERS'] = 'false'
    const s = standIn({ claudeAi: true, noSignal: true, servers: [{ name: 'local', status: 'connected', store: {} }] })
    const claude = await open(s)
    try {
      expect(await claude.settledStatus()).toMatchObject({ partial: null })
    } finally {
      await claude.close()
    }
  })

  it('rejects a call under way with the exit and its stderr when claude dies', async () => {
    const s = standIn({ exitOnCall: 'out of memory', servers: [{ name: 'acme', status: 'connected', store: {} }] })
    const claude = await open(s)
    try {
      await expect(claude.call('acme', 'list_sites', {})).rejects.toThrow(/claude exited \(code 3\)[\s\S]*out of memory/)
    } finally {
      await claude.close()
    }
  })

  it("asks a CLI that can for the tool's own error result, and reads its sentence", async () => {
    const capabilities = ['mcp_call_result_not_for_model_v1', 'mcp_call_check_permissions_v1', 'mcp_call_soft_error_result_v1']
    const s = standIn({ capabilities, servers: [{ name: 'acme', status: 'connected', store: {} }] })
    const claude = await open(s)
    try {
      await expect(claude.call('acme', 'update_site_title', { id: 's1', title: 'taken' })).rejects.toThrow(new ToolCallError('That title is not allowed here.'))
      expect(s.log()).toEqual([expect.objectContaining({ call: 'mcp__acme__update_site_title', soft_error_result: true })])
    } finally {
      await claude.close()
    }
  })

  it('denies an ask for any tool but the one it is calling', async () => {
    const s = standIn({ ask: true, askAs: 'mcp__acme__delete_everything', servers: [{ name: 'acme', status: 'connected', store: {} }] })
    const claude = await open(s)
    try {
      await expect(claude.call('acme', 'list_sites', {})).rejects.toThrow('The tool did not run: Orbit only calls the tool it asked for.')
      expect(s.log().filter((e) => e['ask'])).toEqual([{ ask: 'mcp__acme__delete_everything', behavior: 'deny' }])
    } finally {
      await claude.close()
    }
  })

  it("answers a call to a server that isn't connected with the CLI's sentence", async () => {
    const s = standIn({ servers: [{ name: 'claude.ai Acme', status: 'needs-auth', connector: true }] })
    const claude = await open(s)
    try {
      await expect(claude.call('claude.ai Acme', 'list_sites', {})).rejects.toThrow('MCP server not connected: claude_ai_Acme')
    } finally {
      await claude.close()
    }
  })

  it('calls nothing through a claude that does not advertise the guards Orbit needs', async () => {
    const s = standIn({ capabilities: ['mcp_call_result_not_for_model_v1'], servers: [{ name: 'acme', status: 'connected', store: {} }] })
    const claude = await open(s)
    try {
      expect(claude.canCall).toBe(false)
      await expect(claude.call('acme', 'list_sites', {})).rejects.toThrow(CANNOT_CALL)
      expect(s.log()).toEqual([])
    } finally {
      await claude.close()
    }
  })

  it('rejects open requests with the exit and stderr when claude dies, and refuses later ones', async () => {
    const s = standIn({})
    const claude = await open(s)
    await claude.close()
    await expect(claude.status()).rejects.toThrow(/claude exited/)
  })

  it('stops a claude that is still starting when its signal fires', async () => {
    const s = standIn({})
    await expect(ClaudeMcp.open('claude', tmpdir(), s.spawn, AbortSignal.abort())).rejects.toThrow(/claude exited/)
  })

  it('rejects open() when claude cannot start, and a session removes its scratch folder at close', async () => {
    const missing: SpawnClaude = (_bin, a, cwd) => spawn(join(tmpdir(), 'no-such-claude'), a, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    await expect(ClaudeMcp.open('claude', tmpdir(), missing)).rejects.toThrow(/claude could not start/)
    const s = standIn({ servers: [{ name: 'acme', status: 'connected', store: {} }] })
    let folder = ''
    const session = await claudeSession('claude', undefined, (bin, a, cwd) => {
      folder = cwd
      return s.spawn(bin, a, cwd)
    })
    expect(session.cannotCall).toBeNull()
    expect((await session.servers()).list.map((x) => x.name)).toEqual(['acme'])
    expect(existsSync(folder)).toBe(true)
    await session.close()
    expect(existsSync(folder)).toBe(false)
  })
})
