// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  CODEX_APPS_SERVER,
  chatgptSitesReader,
  configuredMcpServers,
  LIST_SITES_TOOL,
  listChatgptSites,
  parseSitesPage,
  siteUrl,
  type ChatgptSite,
} from '../../../src/main/sites/chatgptSites'
import type { Rpc } from '../../../src/main/providers/codex/appServer'

/** An item as `sites.list_sites` gave it on 2026-12-07, with made-up ids and titles, and fields Orbit must not keep. */
const item = (over: Record<string, unknown> = {}) => ({
  id: 'appgprj_1',
  title: 'Quarterly review',
  description: 'DESCRIPTION NEVER KEPT',
  slug: 'quarterly-review',
  status: 'active',
  current_preview_url: null,
  current_live_url: 'https://quarterly-review.team-1234.chatgpt.site',
  screenshot_url: 'https://files.example/raw?sig=SECRET',
  updated_at: '2026-11-25T20:20:13.632820+00:00',
  latest_edit_context: { chatgpt_conversation_id: null, codex_thread_id: 'thread-1' },
  access_policy: { allowed_users: [{ email: 'someone@example.com' }] },
  current_user_role: 'owner',
  ...over,
})
const page = (items: unknown[], cursor: string | null = null) => ({
  content: [{ type: 'text', text: `${items.length} Sites on this page.` }],
  structuredContent: { items, cursor },
})

describe('parseSitesPage', () => {
  it('keeps only what a row shows', () => {
    const { sites, cursor } = parseSitesPage(page([item()], 'next-1'))
    expect(sites).toEqual([
      { id: 'appgprj_1', title: 'Quarterly review', url: 'https://quarterly-review.team-1234.chatgpt.site/', updatedAt: '2026-11-25T20:20:13.632Z', threadId: 'thread-1' },
    ])
    expect(cursor).toBe('next-1')
    expect(JSON.stringify(sites)).not.toMatch(/NEVER KEPT|SECRET|someone@/)
  })

  it('skips a Site with no live address Orbit opens (a preview is not published), and falls back to the slug for a title', () => {
    const { sites } = parseSitesPage(
      page([
        item({ id: 'a', current_live_url: null }),
        item({ id: 'b', current_live_url: 'https://evil.example/' }),
        item({ id: 'c', current_live_url: null, current_preview_url: 'https://c.team.chatgpt.site' }),
        item({ id: 'd', current_live_url: 'https://d.team.chatgpt.site', title: '' }),
        item({ id: 'invalid\u0000id' }),
      ]),
    )
    expect(sites.map((s) => [s.id, s.title, s.url])).toEqual([['d', 'quarterly-review', 'https://d.team.chatgpt.site/']])
  })

  it('throws a sentence for an error result or another shape', () => {
    expect(() => parseSitesPage({ isError: true, content: [{ type: 'text', text: 'Rate limited' }] })).toThrow('The Sites connector refused the list: Rate limited')
    expect(() => parseSitesPage({ content: [] })).toThrow("The Sites connector's list has no items.")
    expect(() => parseSitesPage('nope')).toThrow('cannot read')
  })

  it('opens only https pages on chatgpt.site or chatgpt.com', () => {
    expect(siteUrl('https://a.b.chatgpt.site/x')).toBe('https://a.b.chatgpt.site/x')
    expect(siteUrl('https://chatgpt.com/sites')).toBe('https://chatgpt.com/sites')
    expect(siteUrl('http://a.chatgpt.site')).toBeNull()
    expect(siteUrl('https://chatgpt.site.evil.example')).toBeNull()
    expect(siteUrl('javascript:alert(1)')).toBeNull()
  })
})

/** A fake app-server: answers each method from `answers`, recording every call. */
function fakeRpc(answers: Record<string, (params: Record<string, unknown>) => unknown>) {
  const calls: [string, Record<string, unknown>][] = []
  const rpc: Rpc = async (method, params) => {
    calls.push([method, params as Record<string, unknown>])
    const answer = answers[method]
    if (!answer) throw new Error(`unexpected ${method}`)
    return answer(params as Record<string, unknown>)
  }
  return { rpc, calls }
}

/** No user MCP servers to turn off. */
const none = async () => []

const withSitesTool = (authStatus = 'bearerToken') => ({ data: [{ name: CODEX_APPS_SERVER, authStatus, tools: { [LIST_SITES_TOOL]: {} } }] })

describe('listChatgptSites', () => {
  it('starts an ephemeral read-only thread in the folder, then reads every page of owned and shared Sites', async () => {
    const { rpc, calls } = fakeRpc({
      'thread/start': () => ({ thread: { id: 'th' } }),
      'mcpServerStatus/list': () => withSitesTool(),
      'mcpServer/tool/call': (p) =>
        (p.arguments as { cursor?: string }).cursor === 'c2' ? page([item({ id: 'two' })]) : page([item({ id: 'one' })], 'c2'),
    })
    const sites = await listChatgptSites(rpc, '/tmp/scratch', async () => ['github', 'linear'])
    expect(sites?.map((s) => s.id)).toEqual(['one', 'two'])
    // Locked down: the user's own MCP servers off, no notify program, no hooks; apps and plugins left on.
    expect(calls[0]).toEqual([
      'thread/start',
      {
        cwd: '/tmp/scratch',
        ephemeral: true,
        sandbox: 'read-only',
        approvalPolicy: 'never',
        config: { notify: [], features: { hooks: false }, mcp_servers: { github: { enabled: false }, linear: { enabled: false } } },
      },
    ])
    expect(calls[1]).toEqual(['mcpServerStatus/list', { threadId: 'th', serverName: CODEX_APPS_SERVER, detail: 'toolsAndAuthOnly' }])
    expect(calls.slice(2)).toEqual([
      ['mcpServer/tool/call', { threadId: 'th', server: CODEX_APPS_SERVER, tool: LIST_SITES_TOOL, arguments: { limit: 50, include_editable: true } }],
      ['mcpServer/tool/call', { threadId: 'th', server: CODEX_APPS_SERVER, tool: LIST_SITES_TOOL, arguments: { limit: 50, include_editable: true, cursor: 'c2' } }],
    ])
  })

  it('refuses a list that hands back a cursor already followed, rather than loop or repeat Sites', async () => {
    const { rpc } = fakeRpc({
      'thread/start': () => ({ thread: { id: 'th' } }),
      'mcpServerStatus/list': () => withSitesTool(),
      'mcpServer/tool/call': () => page([item()], 'same'),
    })
    await expect(listChatgptSites(rpc, '/tmp', none)).rejects.toThrow('repeated a page of ChatGPT Sites')
  })

  it("reads the user's MCP server names from config/read, which starts none of them", async () => {
    const { rpc, calls } = fakeRpc({ 'config/read': () => ({ config: { model: 'x', mcp_servers: { github: {}, linear: {} } }, origins: {}, layers: null }) })
    expect(await configuredMcpServers(rpc)).toEqual(['github', 'linear'])
    expect(calls.map((c) => c[0])).toEqual(['config/read'])
    const bare = fakeRpc({ 'config/read': () => ({ config: { model: 'x' }, origins: {}, layers: null }) })
    expect(await configuredMcpServers(bare.rpc)).toEqual([])
  })

  it('is null when Codex has no Sites connector, and throws when Codex is not signed in', async () => {
    const noTool = fakeRpc({ 'thread/start': () => ({ thread: { id: 'th' } }), 'mcpServerStatus/list': () => ({ data: [{ name: CODEX_APPS_SERVER, tools: {} }] }) })
    expect(await listChatgptSites(noTool.rpc, '/tmp', none)).toBeNull()
    expect(noTool.calls.map((c) => c[0])).not.toContain('mcpServer/tool/call')
    const noServer = fakeRpc({ 'thread/start': () => ({ thread: { id: 'th' } }), 'mcpServerStatus/list': () => ({ data: [] }) })
    expect(await listChatgptSites(noServer.rpc, '/tmp', none)).toBeNull()
    const signedOut = fakeRpc({ 'thread/start': () => ({ thread: { id: 'th' } }), 'mcpServerStatus/list': () => withSitesTool('notLoggedIn') })
    await expect(listChatgptSites(signedOut.rpc, '/tmp', none)).rejects.toThrow('Codex is not signed in to ChatGPT')
    // A discovery that failed is no empty catalog: it is a problem, not "no connector".
    const failed = fakeRpc({
      'thread/start': () => ({ thread: { id: 'th' } }),
      'mcpServerStatus/list': () => ({ data: [{ name: CODEX_APPS_SERVER, tools: {}, toolsError: 'upstream 503' }] }),
    })
    await expect(listChatgptSites(failed.rpc, '/tmp', none)).rejects.toThrow("Codex could not list its connectors' tools: upstream 503")
  })
})

const site = (over: Partial<ChatgptSite> = {}): ChatgptSite => ({
  id: 'appgprj_1',
  title: 'Quarterly review',
  url: 'https://quarterly-review.team.chatgpt.site/',
  updatedAt: '2026-11-25T20:20:13.632Z',
  threadId: 'thread-1',
  ...over,
})

describe('chatgptSitesReader', () => {
  const sessionOf = vi.fn((_p: string, ref: string) => (ref === 'thread-1' ? { ref: { type: 'run' as const, id: 'run-1' }, title: 'Publishing run' } : null))

  it('lists nothing before the first fetch, then the fetched Sites with their sessions, telling whether the list changed', async () => {
    const fetch = vi.fn(async () => [site(), site({ id: 'b', threadId: null })])
    const reader = chatgptSitesReader({ codexBinary: async () => '/bin/codex', sessionOf, fetch })
    expect(await reader.read()).toEqual([])
    expect(await reader.refresh!()).toEqual({ changed: true, ok: true })
    sessionOf.mockClear()
    expect(await reader.read('pins')).toHaveLength(2)
    expect(sessionOf).not.toHaveBeenCalled()
    expect(await reader.read()).toEqual([
      {
        key: 'chatgpt-sites:appgprj_1',
        source: 'chatgpt-sites',
        provider: 'codex',
        title: 'Quarterly review',
        url: 'https://quarterly-review.team.chatgpt.site/',
        updatedAt: '2026-11-25T20:20:13.632Z',
        session: { ref: { type: 'run', id: 'run-1' }, title: 'Publishing run' },
      },
      expect.objectContaining({ key: 'chatgpt-sites:b', session: null }),
    ])
    expect(await reader.refresh!()).toEqual({ changed: false, ok: true })
  })

  it('lists nothing when Codex is not installed or has no Sites connector, and a problem when the fetch failed', async () => {
    const none = chatgptSitesReader({ codexBinary: async () => null, sessionOf, fetch: vi.fn() })
    await none.refresh!()
    expect(await none.read()).toEqual([])
    const noConnector = chatgptSitesReader({ codexBinary: async () => '/bin/codex', sessionOf, fetch: async () => null })
    await noConnector.refresh!()
    expect(await noConnector.read()).toEqual([])
    const failing = chatgptSitesReader({ codexBinary: async () => '/bin/codex', sessionOf, fetch: async () => Promise.reject(new Error('codex app-server exited (code 1)')) })
    expect(await failing.refresh!()).toEqual({ changed: true, ok: false })
    // The next fetch that works clears the problem.
    const recovering = chatgptSitesReader({ codexBinary: async () => '/bin/codex', sessionOf, fetch: vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce([site()]) })
    await recovering.refresh!()
    await expect(recovering.read()).rejects.toThrow('down')
    expect(await recovering.refresh!()).toEqual({ changed: true, ok: true })
    expect((await recovering.read()).map((s) => s.title)).toEqual(['Quarterly review'])
    await expect(failing.read()).rejects.toThrow(/^codex app-server exited \(code 1\)$/)
  })

  it('clears the edit index if Codex stops being available', async () => {
    const codexBinary = vi.fn().mockResolvedValueOnce('/fixture/codex').mockRejectedValueOnce(new Error('Codex unavailable'))
    const fetch = vi.fn(async () => [site()])
    const reader = chatgptSitesReader({ codexBinary, fetch, sessionOf })
    await reader.refresh!()
    expect(reader.edits?.siteKeys('thread-1')).toEqual(['chatgpt-sites:appgprj_1'])
    expect(await reader.refresh!()).toEqual({ changed: true, ok: false })
    expect(reader.edits?.siteKeys('thread-1')).toEqual([])
    expect(reader.edits?.threadOf('chatgpt-sites:appgprj_1')).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('joins a fetch under way, and a forced refresh stops it and starts another', async () => {
    const signals: AbortSignal[] = []
    let release!: () => void
    const fetch = vi.fn(
      (_bin: string, signal: AbortSignal) =>
        new Promise<ChatgptSite[]>((resolve, reject) => {
          signals.push(signal)
          signal.addEventListener('abort', () => reject(new Error('stopped')))
          release = () => resolve([site({ title: `Fetch ${signals.length}` })])
        }),
    )
    const reader = chatgptSitesReader({ codexBinary: async () => '/bin/codex', sessionOf, fetch })
    const first = reader.refresh!()
    const joined = reader.refresh!()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    const forced = reader.refresh!(true)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    expect(signals[0]!.aborted).toBe(true)
    release()
    // The stopped fetch wrote nothing and says nothing of freshness; the one that replaced it answers.
    expect(await first).toEqual({ changed: false, ok: null })
    expect(await joined).toEqual({ changed: false, ok: null })
    expect(await forced).toEqual({ changed: true, ok: true })
    expect((await reader.read()).map((s) => s.title)).toEqual(['Fetch 2'])
  })

  it('a stopped fetch that finishes after its replacement writes nothing', async () => {
    const resolvers: ((sites: ChatgptSite[]) => void)[] = []
    const fetch = vi.fn((_bin: string, _signal: AbortSignal) => new Promise<ChatgptSite[]>((resolve) => resolvers.push(resolve)))
    const reader = chatgptSitesReader({ codexBinary: async () => '/bin/codex', sessionOf, fetch })
    const first = reader.refresh!()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    const forced = reader.refresh!(true)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    // The replacement answers first; the stopped one, ignoring its signal, answers after with an older list.
    resolvers[1]!([site({ title: 'Newer' })])
    await forced
    resolvers[0]!([site({ title: 'Older' })])
    expect(await first).toEqual({ changed: false, ok: null })
    expect((await reader.read()).map((s) => s.title)).toEqual(['Newer'])
  })

  it('fetches nothing once disposed', async () => {
    const fetch = vi.fn(async () => [site()])
    const reader = chatgptSitesReader({ codexBinary: async () => '/bin/codex', sessionOf, fetch })
    await reader.dispose!()
    expect(await reader.refresh!(true)).toEqual({ changed: false, ok: null })
    expect(fetch).not.toHaveBeenCalled()
  })
})
