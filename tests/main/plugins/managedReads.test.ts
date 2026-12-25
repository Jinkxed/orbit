// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createConnector } from '../../../src/main/plugins/connector'
import { managedReads } from '../../../src/main/plugins/managedReads'
import { parseConnector } from '../../../src/shared/plugins/connector'
import { connector } from './sampleConnector'

const identity = { endpoint: 'https://example.org/mcp', tool: 'GetSelf', args: {}, workspace: 'user.team', user: 'user' }
const mapping = { tool: 'ListEntries', rows: 'entries', args: { owner: '$self' }, pageSize: 2,
  excludeArchived: true, map: { uuid: 'id', id: 'details.key' } }
function profile(read = mapping) {
  const [workspace, user] = connector.operations
  return parseConnector({ ...connector, claude: identity, operations: [
    workspace, user,
    { name: 'get_item', variants: [{ args: { id: { format: 'uuid' } }, fields: ['id'],
      claude: { tool: 'RetrieveEntries', rows: 'results', args: { ids: ['$id'] } } }] },
    { name: 'list_entries', rows: 'items', variants: [{ args: {}, fields: ['id', 'uuid'], claude: read }] },
  ] })
}

it('rejects unreviewable mappings and undeclared substitutions', () => {
  for (const invalid of [{ tool: 'DeleteEntries' }, { pageSize: 251 }, { rows: 'constructor' },
    { args: { owner: '$name' } }, { map: { uuid: 'id', id: 'details.__proto__' } }]) {
    expect(() => profile({ ...mapping, ...invalid })).toThrow('Invalid connector profile')
  }
})

function fixture() {
  const config = profile()
  const user = { id: randomUUID(), team: { id: randomUUID(), url: 'https://example.org/harbor' } }
  const entry = { id: randomUUID(), details: { key: 'A1' }, secret: 'unrequested', archivedAt: null }
  const call = vi.fn(async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    if (tool === 'GetSelf') return { user }
    if (tool === 'RetrieveEntries') return { results: [entry] }
    if (args.skip === 0) return { entries: [entry, { archivedAt: 'yesterday' }], page: { offset: 0, count: 2 }, totalCount: 3 }
    return { entries: [entry], page: { offset: 2, count: 1 }, totalCount: 3 }
  })
  const verify = vi.fn(async () => {})
  const channel = createConnector(async () => null, new AbortController().signal, config, undefined,
    async signal => managedReads({ call, verify }, config, signal))
  return { channel, call, verify, user, entry }
}

it('binds selectors and self, filters and projects, and keeps provider offsets behind one-use cursors', async () => {
  const { channel, call, user, entry } = fixture()
  expect(await channel.connect()).toEqual({ userId: user.id, workspaceId: user.team.id, workspaceSlug: 'harbor' })
  const operation = 'list_entries'
  const first = await channel.read({ operation, args: {} }) as { cursor: string }
  const items = [{ id: 'A1', uuid: entry.id }]
  expect(first).toEqual({ items, hasNextPage: true, cursor: expect.any(String) })
  expect(first.cursor).not.toBe('2')
  const next = { operation, args: { cursor: first.cursor } }
  expect(await channel.read(next)).toEqual({ items, hasNextPage: false })
  expect(call).toHaveBeenCalledWith('ListEntries', { owner: user.id, limit: 2, skip: 2 })
  expect(await channel.read({ operation: 'get_item', args: { id: entry.id } })).toEqual({ id: entry.id })
  expect(call).toHaveBeenCalledWith('RetrieveEntries', { ids: [entry.id] })
  await expect(channel.read(next)).rejects.toThrow('denied')
})

it('invalidates the session when managed metadata verification fails', async () => {
  const { channel, verify, call } = fixture()
  await channel.connect()
  verify.mockRejectedValueOnce(new Error('denied'))
  await expect(channel.verify()).rejects.toThrow('denied')
  await expect(channel.connect()).rejects.toThrow('denied')
  expect(call).toHaveBeenCalledTimes(1)
})

it('rejects incomplete provider pages without exposing rows', async () => {
  const { channel, user, call } = fixture()
  await channel.connect()
  call.mockResolvedValueOnce({ user }).mockResolvedValueOnce({ entries: [], totalCount: 1, page: { offset: 0, count: 0 } })
  await expect(channel.read({ operation: 'list_entries', args: {} })).rejects.toThrow('transient')
})

it.each([
  { page: { count: 1, offset: 0, hasMore: true }, totalCount: 1 },
  { page: { count: 1, offset: 0, hasMore: false }, totalCount: 2 },
  { page: { count: 1, offset: 0, hasMore: 'false' } },
  { page: { count: 2, offset: 0, hasMore: false } },
  { page: { count: 1, offset: 1, hasMore: true } },
  { page: { count: 1, offset: 0 } },
])('rejects unverified page boundaries %j', async boundary => {
  const { channel, user, call, entry } = fixture()
  await channel.connect()
  call.mockResolvedValueOnce({ user }).mockResolvedValueOnce({ entries: [entry], ...boundary })
  await expect(channel.read({ operation: 'list_entries', args: {} })).rejects.toThrow('transient')
})

it('orders embedded entries before applying the page limit', async () => {
  const config = profile()
  const variant = config.operations.find(op => op.name === 'list_entries')!.variants[0]
  variant.args = { limit: { const: 1 } }
  variant.claude = { tool: 'RetrieveEntries', rows: 'results.entries', args: {}, newestFirst: 'date' }
  const user = { id: randomUUID(), team: { id: randomUUID() } }
  const call = async (tool: string) => tool === 'GetSelf' ? { user } : {
    results: [{ entries: [{ id: 'old', date: '2025-02-02' }, { id: 'new', date: '2025-02-03' }] }],
  }
  const channel = createConnector(async () => null, new AbortController().signal, parseConnector(config), undefined,
    async signal => managedReads({ call, verify: async () => {} }, config, signal))
  await channel.connect()
  const operation = 'list_entries'
  const page = await channel.read({ operation, args: { limit: 1 } }) as { cursor: string }
  expect(page).toMatchObject({ items: [{ id: 'new' }], hasNextPage: true })
  expect(await channel.read({ operation, args: { limit: 1, cursor: page.cursor } })).toEqual({
    items: [{ id: 'old' }], hasNextPage: false,
  })
})
