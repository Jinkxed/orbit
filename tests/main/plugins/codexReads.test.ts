// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { parseConnector } from '../../../src/shared/plugins/connector'
import { codexConnector } from '../../../src/main/plugins/codexReads'
import { JsonRpcError } from '../../../src/main/providers/jsonrpc'
import { openAppServer } from '../../../src/main/providers/codex/appServer'
// The public 1.1.6 declaration only. All provider data below is synthetic.
import declaration from './linearReads.json'

vi.mock('../../../src/main/sites/chatgptSites', () => ({ CODEX_APPS_SERVER: 'apps', configuredMcpServers: async () => [] }))
vi.mock('../../../src/main/providers/codex/appServer', () => ({ startEphemeralThread: async () => 'thread', openAppServer: vi.fn() }))

const operation = 'list_issues'
const args = { assignee: 'me', fields: ['projectId'], includeArchived: false, limit: 250 }
const request = { operation, args }

function fixture() {
  const config = parseConnector(structuredClone(declaration))
  const stop = new AbortController()
  const user = { id: randomUUID(), organization: { id: randomUUID(), slug: 'demo', url: 'https://linear.app/demo' } }
  const project = { id: randomUUID(), internal: 'hidden' }
  const names = ['GetCurrentUser', 'ListProjects', 'RetrieveEntities', 'SearchEntities', 'ListIssues']
  const tools = Object.fromEntries(names.map(tool => {
    const name = 'linear.' + tool
    return [name, { name, annotations: { readOnlyHint: true, destructiveHint: false }, _meta: { connector_id: 'one', link_id: 'test' } }]
  }))
  const data = [{ name: 'apps', tools }]
  const close = vi.fn(async () => {})
  const list = vi.fn((skip: number): unknown => ({ structuredContent: {
    issues: [{ project, archivedAt: null, private: true }], page: { offset: skip, count: 1, hasMore: !skip },
  } }))
  const calls = vi.fn((name: string, input: Record<string, unknown>) => {
    if (name === 'linear.GetCurrentUser') return { structuredContent: { user } }
    if (name === 'linear.ListIssues') return list(Number(input.skip))
    throw new Error('Unexpected read')
  })
  const rpc = async (method: string, params: { tool: string; arguments: Record<string, unknown> }) => {
    if (method === 'mcpServerStatus/list') return { data }
    if (method === 'mcpServer/tool/call') return calls(params.tool, params.arguments)
    throw new Error('Unexpected method')
  }
  vi.mocked(openAppServer).mockResolvedValueOnce({ rpc, cwd: '/', close } as unknown as Awaited<ReturnType<typeof openAppServer>>)
  const open = () => codexConnector(async () => 'bin', stop.signal, config)
  return { open, user, project, config, stop, tools, data, calls, list, close }
}

it('uses the reviewed mapping on the same link with verified self, projected rows and single-use offsets', async () => {
  const { open, user, project, calls, stop, close } = fixture()
  const channel = open()
  expect(await channel.connect()).toEqual({ workspaceId: user.organization.id, userId: user.id, workspaceSlug: 'demo' })
  const first = await channel.read(request) as { cursor: string }
  const issues = [{ projectId: project.id }]
  expect(first).toEqual({ issues, hasNextPage: true, cursor: expect.any(String) })
  expect(first.cursor).not.toBe('1')
  const next = { operation, args: { ...args, cursor: first.cursor } }
  expect(await channel.read(next)).toEqual({ issues, hasNextPage: false })
  expect(calls).toHaveBeenCalledWith('linear.ListIssues', {
    view: { type: 'User', userId: user.id, facet: 'assigned' }, select: { project: true, archivedAt: true }, skip: 1, limit: 50,
  })
  await expect(channel.read(next)).rejects.toThrow('denied')
  stop.abort()
  expect(close).toHaveBeenCalledTimes(1)
})

it.each(['profile', 'partial', 'legacy', 'server', 'readOnly', 'destructive', 'link', 'missingLink', 'name'])(
  'does not probe an unverified catalog or mapping (%s)', async fault => {
    const { config, open, data, tools, calls } = fixture()
    const entry = tools['linear.ListIssues']
    if (fault === 'profile') config.claude!.workspace = 'user.other'
    if (fault === 'partial') delete tools['linear.RetrieveEntities']
    if (fault === 'legacy') tools['linear.get_user'] = { ...entry, name: 'linear.get_user' }
    if (fault === 'server') data.push(data[0])
    if (fault === 'readOnly') entry.annotations.readOnlyHint = false
    if (fault === 'destructive') entry.annotations.destructiveHint = true
    if (fault === 'link') entry._meta.link_id = 'different'
    if (fault === 'missingLink') entry._meta.link_id = ''
    if (fault === 'name') entry.name = 'linear.Write'
    await expect(open().connect()).rejects.toThrow(/denied|unavailable/)
    expect(calls).not.toHaveBeenCalled()
  },
)

it('never uses human-readable display text as an authoritative provider page', async () => {
  const { open, list, stop } = fixture()
  const channel = open()
  await channel.connect()
  list.mockReturnValueOnce({ content: [{ type: 'text', text: 'issues:\n -\n  id: DEMO-10' }] })
  await expect(channel.read(request)).rejects.toThrow('transient')
  stop.abort()
})

it.each(['Item not found', 'Issue not found', 'Project not found', 'HTTP 404: Issue not found'])('keeps a verified connection after %s', async message => {
  const { open, list, stop } = fixture()
  const channel = open()
  await channel.connect()
  list.mockImplementationOnce(() => {
    if (message === 'Item not found') throw new JsonRpcError(-32000, message)
    return { isError: true, content: [{ type: 'text', text: message }] }
  })
  await expect(channel.read(request)).rejects.toThrow('missing')
  await expect(channel.verify()).resolves.toBeUndefined()
  stop.abort()
})

const refusals = ['rpc', '403 Forbidden', 'HTTP 404', 'HTTP 404: Issue not found: Access denied', 'Blocked by policy', 'The server declined to run this tool']
it.each(['account', 'workspace', 'link', 'revocation', ...refusals])('discards the page and stops on %s', async fault => {
  const { open, user, tools, calls, list, stop, close } = fixture()
  const channel = open()
  await channel.connect()
  list.mockImplementationOnce(() => {
    if (fault === 'account') user.id = randomUUID()
    if (fault === 'workspace') user.organization.slug = 'other'
    if (fault === 'link') tools['linear.SearchEntities']._meta.link_id = 'changed'
    if (fault === 'revocation') stop.abort()
    if (fault === 'rpc') throw new JsonRpcError(-32000, 'Insufficient permissions')
    if (refusals.includes(fault)) return { isError: true, content: [{ type: 'text', text: fault }] }
    return { structuredContent: { issues: [], page: { offset: 0, count: 0, hasMore: false } } }
  })
  await expect(channel.read(request)).rejects.toThrow('denied')
  const count = calls.mock.calls.length
  if (refusals.includes(fault)) expect(calls.mock.calls.at(-1)?.[0]).toBe('linear.ListIssues')
  await expect(channel.read(request)).rejects.toThrow('denied')
  expect(calls).toHaveBeenCalledTimes(count)
  expect(close).toHaveBeenCalledTimes(1)
})
