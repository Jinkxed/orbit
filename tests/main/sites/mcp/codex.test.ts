import { describe, expect, it } from 'vitest'
import type { McpServerStatus } from '../../../../src/main/providers/codex/protocol/v2/McpServerStatus'
import type { Rpc } from '../../../../src/main/providers/codex/appServer'
import { codexServer, codexSites } from '../../../../src/main/sites/mcp/codex'
import { collectionsOf, listAllSites } from '../../../../src/main/sites/mcp/contract'
import { siteStore } from '../../../fixtures/siteMcp/sites.mjs'

const status = (over: Partial<McpServerStatus>): McpServerStatus => ({
  name: 'acme',
  runtimeStatus: null,
  pluginId: null,
  httpOrigin: null,
  serverInfo: { name: 'acme-sites', title: null, version: '1', description: null, icons: null, websiteUrl: null },
  serverCapabilities: null,
  toolListMeta: null,
  tools: {},
  toolsError: null,
  resources: [],
  resourceTemplates: [],
  authStatus: 'oAuth',
  ...over,
})

/** A stand-in store's tools as Codex lists them: MCP Tools keyed by name. */
const toolsOf = (store: ReturnType<typeof siteStore>): McpServerStatus['tools'] =>
  Object.fromEntries(store.tools.map((t) => [t.name, { ...t, inputSchema: t.inputSchema as never, annotations: t.annotations as never }]))

describe('codexServer', () => {
  it('keeps the tools with their title and destructiveHint, and the server name', () => {
    const store = siteStore({ prefix: 'staff', breaks: false, title: 'Staff sites' })
    const s = codexServer(status({ tools: toolsOf(store) }))
    expect(s).toMatchObject({ name: 'acme', status: 'connected', connector: false, serverName: 'acme-sites' })
    expect(collectionsOf(s.tools)).toEqual([
      { prefix: 'staff', title: 'Staff sites', list: 'staff_list_sites', updateTitle: 'staff_update_site_title', updateName: 'staff_update_site_name', nameBreaksLinks: false },
    ])
  })

  it('reads a missing sign-in and a failed server as such', () => {
    expect(codexServer(status({ authStatus: 'notLoggedIn' })).status).toBe('needs-auth')
    expect(codexServer(status({ runtimeStatus: 'authenticationRequired' })).status).toBe('needs-auth')
    expect(codexServer(status({ toolsError: 'boom' })).status).toBe('unavailable')
    expect(codexServer(status({ runtimeStatus: 'starting' })).status).toBe('pending')
    expect(codexServer(status({ runtimeStatus: 'cancelled' })).status).toBe('unavailable')
    // Turned off by the user: off, even with a cached tool catalog.
    expect(codexServer(status({ runtimeStatus: 'disabled', tools: toolsOf(siteStore()) })).status).toBe('unavailable')
    // Tools listed: usable, whatever the thread runtime says.
    expect(codexServer(status({ runtimeStatus: 'starting', tools: toolsOf(siteStore()) })).status).toBe('connected')
  })
})

describe('codexSites', () => {
  it('lists user servers (not plugins or codex_apps), and calls on an ephemeral read-only thread with only that server on', async () => {
    const store = siteStore({ pageSize: 2 })
    const requests: [string, unknown][] = []
    const rpc: Rpc = async (method, params) => {
      requests.push([method, params])
      if (method === 'mcpServerStatus/list')
        return {
          data: [status({ tools: toolsOf(store) }), status({ name: 'other' }), status({ name: 'codex_apps' }), status({ name: 'plugin', pluginId: 'p' })],
          nextCursor: null,
        }
      if (method === 'thread/start') return { thread: { id: 't1' } }
      if (method === 'config/read') return { config: { mcp_servers: { acme: {}, other: {} } } }
      const p = params as { server: string; tool: string; arguments: Record<string, unknown> }
      return store.call(p.tool, p.arguments)
    }
    const codex = codexSites(rpc, '/tmp/scratch')
    expect((await codex.servers()).list.map((s) => s.name)).toEqual(['acme', 'other'])
    expect((await listAllSites((tool, args) => codex.call('acme', tool, args), 'list_sites')).map((s) => s.id)).toEqual(['s2', 's3', 's1'])
    expect(requests.filter(([m]) => m === 'thread/start')).toEqual([['thread/start', { cwd: '/tmp/scratch', ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', config: { notify: [], features: { hooks: false }, mcp_servers: { other: { enabled: false } } } }]])
    expect(requests.filter(([m]) => m === 'mcpServer/tool/call').map(([, p]) => p)).toEqual([
      { threadId: 't1', server: 'acme', tool: 'list_sites', arguments: {} },
      { threadId: 't1', server: 'acme', tool: 'list_sites', arguments: { offset: 2 } },
    ])
  })

  it('starts one thread for a server whose collections are read at once', async () => {
    const store = siteStore({ prefix: 'staff' })
    const starts: unknown[] = []
    const rpc: Rpc = async (method, params) => {
      if (method === 'config/read') return { config: { mcp_servers: { acme: {} } } }
      if (method === 'thread/start') {
        starts.push(params)
        return { thread: { id: `t${starts.length}` } }
      }
      const p = params as { threadId: string; tool: string; arguments: Record<string, unknown> }
      return store.call(p.tool, p.arguments)
    }
    const codex = codexSites(rpc, '/tmp')
    await Promise.all([codex.call('acme', 'staff_list_sites', {}), codex.call('acme', 'staff_list_sites', { offset: 2 })])
    expect(starts).toHaveLength(1)
  })

  it("throws a tool's error result as the server's sentence", async () => {
    const store = siteStore()
    const rpc: Rpc = async (method, params) =>
      method === 'thread/start' ? { thread: { id: 't' } } : method === 'config/read' ? { config: {} } : store.call((params as { tool: string }).tool, { id: 'nope', title: 'x' })
    await expect(codexSites(rpc, '/tmp').call('acme', 'update_site_title', {})).rejects.toThrow('No site has that id.')
  })
})
