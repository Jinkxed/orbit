// @vitest-environment node
import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { expect, it, vi } from 'vitest'
import { openDb } from '../../../src/main/store/db'
import { homePublications } from '../../../src/main/plugins/homeReferences'
import { pluginCardEvents } from '../../../src/main/plugins/cardUpdates'
import { projectActivation, type ProjectHost, type ProjectNavigation } from '../../../src/main/plugins/projects'
import { redeemDraft } from '../../../src/main/plugins/drafts'
import { createViewCache } from '../../../src/main/plugins/viewCache'
import { parseConnector } from '../../../src/shared/plugins/connector'
import type { ProjectNotice } from '../../../src/shared/plugins/projects'
import type { SessionRef } from '../../../src/shared/thread'
import type { Connection } from '../../../examples/orbit-projects-v0.0.2'
import { outsideRow } from '../../renderer/helpers'
import { connector } from './sampleConnector'

vi.mock('electron', () => ({ shell: {} }))
vi.mock('../../../src/main/plugins/repositoryTrust', () => ({ requireApproval: () => approval() }))
vi.mock('../../../src/main/sites/chatgptSites', () => ({ CODEX_APPS_SERVER: 'apps', configuredMcpServers: async () => [] }))
vi.mock('../../../src/main/providers/codex/appServer', () => ({
  startEphemeralThread: async () => 'thread',
  openAppServer: async () => ({ rpc, cwd: '/', close: async () => {} }),
}))

const profile = parseConnector({ ...connector, operations: [
  ...connector.operations,
  { name: 'list_names', rows: 'rows', variants: [
    { args: { batch: { format: 'number' } }, fields: ['name'], remember: 'name' },
  ] },
  { name: 'get_name', variants: [{ args: {}, fields: ['name'], remember: 'name' }] },
  { name: 'get_match', variants: [{ args: { query: { format: 'observed' } }, fields: ['uuid', 'cursor'] }] },
] })
const tools = Object.fromEntries(profile.operations.map(op => {
  const name = 'sample.' + op.name
  return [name, { name, _meta: { connector_id: 'sample', link_id: 'link' },
    annotations: { readOnlyHint: true, destructiveHint: false } }]
}))
const item = randomUUID()
const account = { workspaceId: randomUUID(), userId: randomUUID(), workspaceSlug: 'harbor' }
let identity = account
let approval: () => string
let delayMatch = false
let businessCursor = 'initial'
const rpc = vi.fn(async (method: string, { tool, arguments: args }: { tool: string; arguments?: { batch: string } }) => {
  if (method === 'mcpServerStatus/list') return { data: [{ name: 'apps', tools }] }
  switch (tool) {
    case 'sample.get_workspace': return { structuredContent: {
      id: identity.workspaceId, url: profile.origin + '/' + identity.workspaceSlug,
    } }
    case 'sample.get_user': return { structuredContent: { id: identity.userId } }
    case 'sample.get_name': return { structuredContent: { name: 'Harbor' } }
    case 'sample.list_names': {
      const batch = Number(args?.batch)
      // Four full batches plus 24 names fill the selector cache with Harbor first.
      const rows = batch === 0 ? [{ name: 'Harbor' }, null] :
        Array.from({ length: batch === 5 ? 24 : batch === 6 ? 1 : 250 }, (_, i) => ({
          name: batch === 1 && i === 0 ? 'Harbor' : 'Name-' + batch + '-' + i,
        }))
      return { structuredContent: { rows, hasNextPage: false } }
    }
    case 'sample.get_match':
      if (delayMatch) await new Promise<void>(resolve => setImmediate(resolve))
      return { structuredContent: { uuid: item, cursor: businessCursor } }
    default: throw new Error('Unexpected tool')
  }
})

const source = '1:2:sample'
function fixture(claude?: ProjectHost['claude'], onChange?: ProjectHost['onChange']) {
  identity = account
  approval = () => 'revision'
  businessCursor = 'initial'
  rpc.mockClear()
  const db = openDb(':memory:')
  const install = (key: string) => db.prepare('INSERT INTO plugin_installations VALUES (?, ?)').run(key, '{}')
  install(source)
  const owner = {} as WebContents
  const reload = vi.fn()
  const choose = vi.fn(async () => 0)
  const rows = vi.fn(() => [outsideRow({ id: 'conversation' })])
  const binary = vi.fn(async (): Promise<string | null> => 'fixture')
  const host = { db, claude, rows, binary, onChange }
  const navigation: ProjectNavigation = new Map()
  const home = homePublications(undefined, () => true, () => {})
  const notices: ProjectNotice[] = []
  const viewCache = createViewCache()
  const activate = ({ action = null, current = () => true, key = source, window = owner }: {
    action?: SessionRef | null; current?: () => boolean; key?: string; window?: WebContents
  } = {}) => projectActivation(host, key, action, notice => notices.push(notice),
    navigation, home.activate(window, current), profile, window, current, { choose, reload }, viewCache)
  return { db, activate, install, notices, owner, choose, reload, rows, binary }
}

it.each(['userId', 'workspaceId', 'unchanged'])('returns a navigation key once, scoped to the verified account (%s)', async change => {
  const { db, activate } = fixture()
  try {
    const first = activate()
    const result = await first.call('connect', undefined) as { sessions: { families: { root: string }[] } }
    await first.call('open', { ref: result.sessions.families[0].root, returnKey: 'private anchor' })
    first.dispose()
    if (change !== 'unchanged') identity = { ...account, [change]: randomUUID() }
    const second = activate()
    const reply = await second.call('connect', undefined) as { returnKey?: string }
    expect(reply.returnKey).toBe(change === 'unchanged' ? 'private anchor' : undefined)
    second.dispose()
    identity = account
    const third = activate()
    expect((await third.call('connect', undefined) as { returnKey?: string }).returnKey).toBeUndefined()
    third.dispose()
  } finally { db.close() }
})

it('requires selector evidence inside each draft before preview and replays it at Send', async () => {
  const { db, activate, notices, owner } = fixture()
  const view = activate()
  const name = { operation: 'get_name', args: {} }
  const match = { operation: 'get_match', args: { query: 'Harbor' } }
  try {
    await view.call('connect', undefined)
    await view.call('read', name)
    await view.call('beginContext', undefined)
    await expect(view.call('contextRead', match)).rejects.toThrow(/contextRead.*beginContext/)
    expect(notices).toEqual([])
    await view.call('contextRead', name)
    await view.call('beginContext', undefined)
    await expect(view.call('contextRead', match)).rejects.toThrow(/contextRead.*beginContext/)
    await view.call('contextRead', name)
    await view.call('contextRead', match)
    await view.call('compose', { title: 'Item', context: 'Harbor', primary: item, directProjectId: null })
    const preview = notices.find(n => n.kind === 'compose')
    expect(preview).toBeDefined()
    await expect(redeemDraft(owner, preview!.id)).resolves.toMatchObject({ context: 'Harbor' })
  } finally { view.dispose(); db.close() }
})

const names = (batch: number) => ({ operation: 'list_names', args: { batch: String(batch) } })
const harbor = { operation: 'get_match', args: { query: 'Harbor' } }

it('does not remember a selector from a page rejected on its second row', async () => {
  const { db, activate, notices } = fixture()
  const view = activate()
  try {
    await view.call('connect', undefined)
    await view.call('beginContext', undefined)
    await expect(view.call('contextRead', names(0))).rejects.toThrow('transient')
    await expect(view.call('contextRead', harbor)).rejects.toThrow()
    expect(notices).toEqual([])
  } finally { view.dispose(); db.close() }
})

it.each(['serial', 'overlapping'])('replays %s context reads across selector eviction', async mode => {
  const { db, activate, notices, owner } = fixture()
  const view = activate()
  try {
    await view.call('connect', undefined)
    await view.call('beginContext', undefined)
    for (let batch = 1; batch <= 5; batch++) await view.call('contextRead', names(batch))
    if (mode === 'overlapping') {
      // All other fixture calls resolve in microtasks, so without a queue the eviction finishes first.
      delayMatch = true
      await Promise.all([view.call('contextRead', harbor), view.call('contextRead', names(6))])
      delayMatch = false
    } else {
      await view.call('contextRead', harbor)
      await view.call('contextRead', names(6))
    }
    await view.call('compose', { title: 'Item', context: 'Harbor', primary: item, directProjectId: null })
    const preview = notices.find(n => n.kind === 'compose')
    expect(preview).toBeDefined()
    await expect(redeemDraft(owner, preview!.id)).resolves.toMatchObject({ context: 'Harbor' })
  } finally {
    delayMatch = false
    view.dispose()
    db.close()
  }
})

it('checks ordinary fields named cursor during replay', async () => {
  const { db, activate, notices, owner } = fixture()
  const view = activate()
  try {
    await view.call('connect', undefined)
    await view.call('beginContext', undefined)
    await view.call('contextRead', names(1))
    await view.call('contextRead', harbor)
    await view.call('compose', { title: 'Item', context: 'Harbor', primary: item, directProjectId: null })
    const preview = notices.find(n => n.kind === 'compose')
    expect(preview).toBeDefined()
    businessCursor = 'changed'
    await expect(redeemDraft(owner, preview!.id)).rejects.toThrow(/Reopen the plugin/)
  } finally { view.dispose(); db.close() }
})

it('does not finish an in-flight compose against a replacement collection', async () => {
  const { db, activate, notices } = fixture()
  const view = activate()
  try {
    await view.call('connect', undefined)
    await view.call('beginContext', undefined)
    await view.call('contextRead', names(1))
    await view.call('contextRead', harbor)
    const composing = view.call('compose', { title: 'Item', context: 'Harbor', primary: item, directProjectId: null })
    await view.call('beginContext', undefined)
    await expect(composing).rejects.toThrow('missing')
    expect(notices).toEqual([])
  } finally { view.dispose(); db.close() }
})

it('replaces a connected tab on confirmed change and invalidates the previous view', async () => {
  const other = { userId: randomUUID(), workspaceId: randomUUID(), workspaceSlug: 'harbor' }
  const { db, activate, choose, reload } = fixture(() => ({
    connect: async () => other, verify: async () => {}, read: vi.fn(), contextReader: vi.fn(),
  }))
  try {
    const first = activate()
    expect(await first.call('connect', undefined)).toMatchObject({ provider: 'codex', capabilities: ['connections.change', 'view.cache'] })
    expect(await first.call('cache', { key: 'catalog', value: 'before change' })).toBe(true)
    choose.mockResolvedValueOnce(1)
    expect(await first.call('changeConnection', undefined)).toBe('changed')
    expect(reload).toHaveBeenCalledWith('revision')
    await expect(first.call('snapshot', undefined)).rejects.toThrow('denied')
    const second = activate()
    const next = await second.call('connect', undefined)
    expect(next).toMatchObject({ provider: 'claude', identity: other })
    expect(next).toHaveProperty('viewCache', {})
    await expect(first.call('cache', { key: 'catalog', value: 'late write' })).rejects.toThrow('denied')
    expect(choose).toHaveBeenCalledTimes(2)
    second.dispose()
  } finally { db.close() }
})

it('restores opaque tab data without provider or session reads on writes and never exposes it to a Home action', async () => {
  const { db, activate, rows } = fixture()
  const write = { key: 'catalog', value: '{"cursor":"opaque","url":"https://example.test/item"}' }
  const first = activate()
  try {
    expect(await first.call('cache', write)).toBe(false)
    expect(rpc).not.toHaveBeenCalled()
    const connected = await first.call('connect', undefined)
    expect(connected).toMatchObject({ capabilities: expect.arrayContaining(['view.cache']) })
    expect(connected).toHaveProperty('viewCache', {})
    const reads = rpc.mock.calls.length
    const snapshots = rows.mock.calls.length
    expect(await first.call('cache', write)).toBe(true)
    expect(await first.call('cache', { key: 'temporary', value: '' })).toBe(true)
    expect(await first.call('cache', { key: 'temporary', value: null })).toBe(true)
    expect(rpc).toHaveBeenCalledTimes(reads)
    expect(rows).toHaveBeenCalledTimes(snapshots)
    first.dispose()

    const home = activate({ action: { type: 'outside', id: 'conversation' } })
    const action = await home.call('connect', undefined) as Connection
    expect(action.capabilities).not.toContain('view.cache')
    expect(action).not.toHaveProperty('viewCache')
    expect(await home.call('cache', { ...write, value: 'home write' })).toBe(false)
    home.dispose()

    const tab = activate()
    expect(await tab.call('connect', undefined)).toMatchObject({ viewCache: { catalog: write.value } })
    await expect(tab.call('external', { url: 'https://example.test/item' })).rejects.toThrow('missing')
    tab.dispose()
  } finally { first.dispose(); db.close() }
})

it.each(['workspaceId', 'userId', 'workspaceSlug'] as const)('drops tab data when verified %s changes', async field => {
  const { db, activate } = fixture()
  try {
    const first = activate()
    await first.call('connect', undefined)
    await first.call('cache', { key: 'catalog', value: 'old account' })
    first.dispose()
    identity = { ...account, [field]: field === 'workspaceSlug' ? 'other-harbor' : randomUUID() }
    const second = activate()
    expect(await second.call('connect', undefined)).toHaveProperty('viewCache', {})
    second.dispose()
    identity = account
    const back = activate()
    expect(await back.call('connect', undefined)).toHaveProperty('viewCache', {})
    back.dispose()
  } finally { db.close() }
})

it('scopes tab data to the source and approval and rejects writes from a retired renderer', async () => {
  const { db, activate, install } = fixture()
  const otherSource = '1:2:sibling'
  install(otherSource)
  let current = true
  const first = activate({ current: () => current })
  try {
    await first.call('connect', undefined)
    await first.call('cache', { key: 'catalog', value: 'private catalog' })
    const other = activate({ key: otherSource, window: {} as WebContents })
    expect(await other.call('connect', undefined)).toHaveProperty('viewCache', {})
    other.dispose()
    current = false
    await expect(first.call('cache', { key: 'catalog', value: 'late write' })).rejects.toThrow('denied')
    const same = activate()
    expect(await same.call('connect', undefined)).toMatchObject({ viewCache: { catalog: 'private catalog' } })
    same.dispose()
    approval = () => 'new revision'
    const changed = activate()
    expect(await changed.call('connect', undefined)).toHaveProperty('viewCache', {})
    changed.dispose()
  } finally { first.dispose(); db.close() }
})

it.each(['provider', 'approval'])('clears the cache when %s access is revoked', async kind => {
  const { db, activate } = fixture()
  const first = activate()
  try {
    await first.call('connect', undefined)
    await first.call('cache', { key: 'catalog', value: 'old data' })
    if (kind === 'provider') identity = { ...account, userId: randomUUID() }
    else approval = () => { throw new Error('denied') }
    await expect(first.call('read', names(1))).rejects.toThrow('denied')
    identity = account
    approval = () => 'revision'
    const next = activate()
    expect(await next.call('connect', undefined)).toHaveProperty('viewCache', {})
    next.dispose()
  } finally { first.dispose(); db.close() }
})

it('refuses writes from an old connection revision without erasing the newer revision', async () => {
  const { db, activate } = fixture()
  const first = activate()
  const second = activate({ window: {} as WebContents })
  try {
    await first.call('connect', undefined)
    await first.call('cache', { key: 'catalog', value: 'old data' })
    db.prepare('UPDATE plugin_connections SET revision=? WHERE source=?').run(randomUUID(), source)
    expect(await second.call('connect', undefined)).toHaveProperty('viewCache', {})
    await second.call('cache', { key: 'catalog', value: 'new data' })
    const reads = rpc.mock.calls.length
    await expect(first.call('cache', { key: 'catalog', value: 'late write' })).rejects.toThrow('denied')
    expect(rpc).toHaveBeenCalledTimes(reads)
    expect(await second.call('connect', undefined)).toHaveProperty('viewCache', { catalog: 'new data' })
  } finally { first.dispose(); second.dispose(); db.close() }
})

it('discards cached pages after an unavailable connection even if the same account returns', async () => {
  const { db, activate, binary } = fixture()
  try {
    const first = activate()
    await first.call('connect', undefined)
    await first.call('cache', { key: 'catalog', value: 'private' })
    first.dispose()
    binary.mockResolvedValueOnce(null)
    const offline = activate()
    await expect(offline.call('connect', undefined)).rejects.toThrow('unavailable')
    offline.dispose()
    const restored = activate()
    expect(await restored.call('connect', undefined)).toHaveProperty('viewCache', {})
    restored.dispose()
  } finally { db.close() }
})

it('coalesces card wakes, patches the last delivered view and recovers missed revisions', async () => {
  const mark = vi.fn()
  const { changed: wake, subscribe } = pluginCardEvents(mark)
  const stop = vi.fn()
  const { db, rows, activate } = fixture(undefined, callback => {
    const unsubscribe = subscribe(callback)
    return () => { unsubscribe(); stop() }
  })
  const view = activate()
  const original = Array.from({length: 100}, (_, index) => outsideRow({ id: 'example-' + index }))
  rows.mockReturnValue(original)
  try {
    const connection = await view.call('connect', undefined) as Connection
    expect(connection.capabilities).toContain('sessions.changes')
    const { revision, families } = connection.sessions
    const providerCalls = rpc.mock.calls.length
    wake({ kind: 'dot' })
    expect(mark).not.toHaveBeenCalled()
    const wait = view.call('waitCards', undefined)
    await expect(view.call('waitCards', undefined)).rejects.toThrow('conflict')
    for (let i = 0; i < 20; i++) wake({ kind:'outside', outsideIds:['example-1'] })
    expect(await wait).toBe(true)
    expect(mark).toHaveBeenCalledTimes(20)
    expect(rows).toHaveBeenCalledTimes(1)
    const next = original.slice()
    next[1] = { ...original[1]!, title: 'Changed' }
    rows.mockReturnValue(next)
    const patch = await view.call('cardChanges', {revision}) as { revision: number; changed: unknown[] }
    expect(patch.changed).toHaveLength(1)
    expect(patch.changed[0]).toMatchObject({root:families[1]!.root, members:[{title:'Changed'}]})
    expect(patch).not.toHaveProperty('order')
    expect(patch.revision).toBeGreaterThan(revision)
    expect(await view.call('cardChanges', {revision})).toMatchObject({reset:{revision:patch.revision}})
    expect(await view.call('cardChanges', {revision:patch.revision})).toMatchObject({changed:[]})
    expect(rows).toHaveBeenCalledTimes(2)
    expect(rpc).toHaveBeenCalledTimes(providerCalls)
    rows.mockReturnValue([original[0]!])
    wake({kind:'outside', outsideIds:original.slice(1).map(row => row.id)})
    expect(await view.call('waitCards', undefined)).toBe(true)
    expect(await view.call('cardChanges', {revision:patch.revision})).toMatchObject({changed:[],order:[families[0]!.root]})
    const waiting = view.call('waitCards', undefined)
    view.dispose()
    await expect(waiting).rejects.toThrow('denied')
    expect(stop).toHaveBeenCalledTimes(1)
  } finally { view.dispose(); db.close() }
})

it('verifies an idle account before further delivery without rebuilding the board', async () => {
  const { db, rows, activate } = fixture(undefined, () => () => {})
  const view = activate()
  try {
    const { sessions } = await view.call('connect', undefined) as Connection
    vi.useFakeTimers()
    const wait = view.call('waitCards', undefined)
    await vi.advanceTimersByTimeAsync(60_001)
    expect(await wait).toBe(true)
    expect(rows).toHaveBeenCalledTimes(1)
    identity = { ...account, userId: randomUUID() }
    await expect(view.call('cardChanges', {revision:sessions.revision})).rejects.toThrow('denied')
    expect(rows).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers(); view.dispose(); db.close() }
})

it('rechecks quiet accounts without reading cards and reprojects after a clock rollback', async () => {
  const { db, rows, activate } = fixture(undefined, () => () => {})
  const view = activate()
  try {
    const { sessions } = await view.call('connect', undefined) as Connection
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + 61_000)
    const input = { revision: sessions.revision }
    expect(await view.call('cardChanges', input)).toMatchObject({ changed: [] })
    expect(rows).toHaveBeenCalledTimes(1)
    vi.setSystemTime(Date.now() - 62_000)
    await view.call('read', { operation: 'get_name', args: {} })
    await view.call('cardChanges', input)
    expect(rows).toHaveBeenCalledTimes(2)
  } finally { vi.useRealTimers(); view.dispose(); db.close() }
})

it('loads receipts only for new run rows and reloads account visibility when link revisions change', async () => {
  const { db, rows, activate } = fixture(undefined, () => () => {})
  const view = activate()
  const run = outsideRow({ id: 'launch', kind: 'run' })
  const other = outsideRow({ id: 'other' })
  rows.mockReturnValue([run, other])
  const prepare = vi.spyOn(db, 'prepare')
  const reads = (table: string) => prepare.mock.calls.filter(([sql]) => sql.includes(table))
  try {
    const { sessions } = await view.call('connect', undefined) as Connection
    const root = sessions.families[0]!.root
    expect(reads('FROM plugin_launches')).toHaveLength(1)
    expect(reads('SELECT payload FROM plugin_records')).toHaveLength(1)
    prepare.mockClear()
    rows.mockReturnValue([run, { ...other, title: 'Changed' }])
    await view.call('snapshot', undefined)
    expect(reads('FROM plugin_launches')).toHaveLength(0)
    expect(reads('SELECT payload FROM plugin_records')).toHaveLength(0)
    db.prepare('INSERT INTO plugin_records VALUES (?,?,?,?,?,?)')
      .run(source, source, 'different', 'other', 1, JSON.stringify({ book: { entries: { [root]: {} } } }))
    const next = await view.call('snapshot', undefined) as Connection['sessions']
    expect(next.families.map(family => family.root)).not.toContain(root)
    expect(next.families).toHaveLength(1)
  } finally { prepare.mockRestore(); view.dispose(); db.close() }
})

it('does not signal the timing of activity excluded by another account', async () => {
  const mark = vi.fn()
  const events = pluginCardEvents(mark)
  const { db, rows, activate } = fixture(undefined, events.subscribe)
  const view = activate()
  try {
    db.prepare('INSERT INTO plugin_records VALUES (?,?,?,?,?,?)')
      .run(source, source, 'other', 'foreign', 1, JSON.stringify({ book: { entries: {} } }))
    await view.call('connect', undefined)
    vi.useFakeTimers()
    const resolved = vi.fn()
    const wait = view.call('waitCards', undefined).then(resolved)
    const heartbeat = { kind: 'sessions' as const, runIds: ['launch'] }
    events.changed(heartbeat)
    expect(mark).toHaveBeenCalledWith(heartbeat)
    await vi.advanceTimersByTimeAsync(1499)
    expect(resolved).not.toHaveBeenCalled()
    expect(rows).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await wait
    expect(resolved).toHaveBeenCalledOnce()
    events.changed({kind:'sessions', runIds:['second'], heartbeatIds:['launch']})
    expect(mark).toHaveBeenLastCalledWith({kind:'sessions', runIds:['second']})
    // The first request consumes the dirty flag. The second is quiet.
    for (let i = 0; i < 2; i++) {
      const delivered = vi.fn()
      const read = view.call('cardChanges', {revision:1}).then(delivered)
      await vi.advanceTimersByTimeAsync(99)
      expect(delivered).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await read
      expect(delivered).toHaveBeenCalledOnce()
    }
    expect(rows).toHaveBeenCalledTimes(2)
  } finally { vi.useRealTimers(); view.dispose(); db.close() }
})
