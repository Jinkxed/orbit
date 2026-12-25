// @vitest-environment node
import { deferred } from '../../deferred'
import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { expect, it, vi } from 'vitest'
import { createRun } from '../../../src/main/store/runs'
import { openDb } from '../../../src/main/store/db'
import { homePublications } from '../../../src/main/plugins/homeReferences'
import { cardPatch, cardViewVisibility, pluginCardEvents, pluginCardRows } from '../../../src/main/plugins/cardUpdates'
import { projectActivation, type ProjectHost, type ProjectNavigation } from '../../../src/main/plugins/projects'
import { redeemDraft } from '../../../src/main/plugins/drafts'
import { createViewCache } from '../../../src/main/plugins/viewCache'
import { parseConnector } from '../../../src/shared/plugins/connector'
import type { ProjectNotice } from '../../../src/shared/plugins/projects'
import type { SessionRef } from '../../../src/shared/thread'
import { applyCardOrder } from '../../../src/shared/plugins/cardOrder'
import { pluginProjectCalls } from '../../../src/preload/pluginCards'
import { compareBoardRows } from '../../../src/shared/board'
import type { OutsideRow } from '../../../src/shared/types'
import type { CardChanges, Connection } from '../../../examples/orbit-projects-v0.0.2'
import { outsideRow } from '../../renderer/helpers'
import { connector } from './sampleConnector'

vi.mock('electron', () => ({ shell: {} }))
vi.mock(import('../../../src/main/plugins/cardUpdates'), async load => {
  const cards = await load()
  return { ...cards, cardPatch: vi.fn(cards.cardPatch) }
})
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
function fixture(claude?: ProjectHost['claude'], onChange?: ProjectHost['onChange'],
  cardReads?: Pick<ProjectHost, 'rows' | 'changedRows'>, wait?: ReturnType<typeof cardViewVisibility>['wait']) {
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
  const host = { db, claude, rows, binary, onChange, ...cardReads }
  const navigation: ProjectNavigation = new Map()
  const home = homePublications(undefined, () => true, () => {})
  const notices: ProjectNotice[] = []
  const viewCache = createViewCache()
  const activate = ({ action = null, current = () => true, key = source, window = owner }: {
    action?: SessionRef | null; current?: () => boolean; key?: string; window?: WebContents
  } = {}) => projectActivation(host, key, action, notice => notices.push(notice),
    navigation, home.activate(window, current), profile, window, current, { choose, reload }, viewCache, wait)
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

function cardBoard(rows: OutsideRow[], visibility?: ReturnType<typeof cardViewVisibility>) {
  const board = new Map(rows.map(row => [row.id, row]))
  const load = vi.fn((_kind?: 'runs' | 'outside', ids?: string[]) => {
    const chosen = ids ? ids.flatMap(id => board.has(id) ? [board.get(id)!] : []) : [...board.values()]
    return chosen.sort(compareBoardRows)
  })
  const reader = pluginCardRows(load)
  const events = pluginCardEvents(reader.changed)
  return {
    ...fixture(undefined, events.subscribe, { rows: reader.read, changedRows: reader.patch }, visibility?.wait),
    load,
    change(row: OutsideRow, remove = false) {
      if (remove) board.delete(row.id)
      else board.set(row.id, row)
      events.changed(row.kind === 'run' ? { kind: 'sessions', runIds: [row.id] } : { kind: 'outside', outsideIds: [row.id] })
    },
  }
}

it('reconciles changed card keys from named reads and shares missing rows across views', () => {
  let row = outsideRow({ id: 'resolving', kind: 'run' })
  const list = vi.fn((kind?: 'runs' | 'outside') => kind === 'outside' ? [] : [row])
  const reader = pluginCardRows(list)
  reader.read()
  row = { ...row, cardKey: 'codex:resolved' }
  const ids = { runs: new Set([row.id]), outside: new Set(['missing']) }
  reader.changed({ kind: 'sessions', runIds: [row.id] })
  reader.changed({ kind: 'outside', outsideIds: ['missing'] })
  expect(reader.patch(ids)).toEqual([row])
  expect(reader.patch(ids)).toEqual([row])
  expect(reader.read()).toEqual([row])
  expect(reader.patch(ids)).toEqual([row])
  expect(list.mock.calls).toEqual([[], ['runs', [row.id]], ['outside', ['missing']]])
})

it('shares more than one batch of delivered changes across a snapshot and a second view', () => {
  const rows = Array.from({ length: 100 }, (_, i) => outsideRow({ id: 'row-' + i, kind: 'run' }))
  const list = vi.fn((_kind?: string, ids?: string[]) => ids ? rows.filter(row => ids.includes(row.id)) : [...rows].sort(compareBoardRows))
  const reader = pluginCardRows(list)
  reader.read()
  for (const [i, old] of rows.entries()) {
    const row = { ...old, title: 'New ' + i }
    rows[i] = row
    const ids = { runs: new Set([row.id]), outside: new Set<string>() }
    reader.changed({ kind: 'sessions', runIds: [row.id] })
    expect(reader.patch(ids)).toEqual([row])
  }
  expect(reader.read()).toEqual([...rows].sort(compareBoardRows))
  expect(reader.patch({ runs: new Set(rows.map(row => row.id)), outside: new Set() })).toEqual(rows)
  expect(list).toHaveBeenCalledTimes(101)
})

it.each([100, 10_000])('reads, projects and sends one launched family after a title edit among %i cards', async count => {
  const at = new Date().toISOString()
  const rows = Array.from({ length: count }, (_, i) => outsideRow({
    id: 'fixture-' + String(i).padStart(5, '0'), kind: 'run', lastActivityAt: at,
  }))
  const { db, activate, load, change } = cardBoard(rows)
  const view = activate()
  try {
    const { sessions } = await view.call('connect', undefined) as Connection
    const providerCalls = rpc.mock.calls.length
    const want = rows[12]!
    vi.mocked(cardPatch).mockClear()
    const wait = view.call('waitCards', undefined)
    const run = createRun(db, { instruction: 'Example', provider: 'claude', model: 'fixture', folder: '/fixture/project',
      effort: null, permissionProfile: 'auto', fast: false })
    db.prepare('UPDATE runs SET id=? WHERE id=?').run(want.id, run.id)
    db.prepare('INSERT INTO plugin_launches (plugin_id, source, run_id, workspace, account, item, started_at) VALUES (?,?,?,?,?,?,?)')
      .run(source, source, want.id, account.workspaceId, account.userId, item, 17)
    change({ ...want, title: 'Changed family' })
    expect(await wait).toBe(true)
    expect(load).toHaveBeenCalledTimes(1)
    const reply = await view.call('cardChanges', { revision: sessions.revision }) as CardChanges
    expect(load.mock.calls).toEqual([[], ['runs', [want.id]]])
    expect(cardPatch).not.toHaveBeenCalled()
    expect(reply).toMatchObject({ changed: [{ root: sessions.families[12]!.root, origin: { primary: item, order: 17 } }] })
    expect(reply).not.toHaveProperty('order')
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(1_300)
    expect(JSON.stringify(reply)).not.toContain(want.id)
    expect(rpc).toHaveBeenCalledTimes(providerCalls)
  } finally { view.dispose(); db.close() }
})

it('sends a bounded opaque move for 20,000 families and preserves legacy order', async () => {
  const length = 20_000
  const at = Date.now()
  const rows = Array.from({ length }, (_, i) => outsideRow({
    id: 'fixture-' + i, lastActivityAt: new Date(at - i).toISOString(),
  }))
  const { db, activate, load, change } = cardBoard(rows)
  const compact = activate()
  const legacy = activate({ window: {} as WebContents })
  try {
    const { sessions } = await compact.call('connect', undefined) as Connection
    await legacy.call('connect', undefined)
    const { revision, families } = sessions
    const root = families.at(-1)!.root
    const before = families[0]!.root
    const old = families.map(family => family.root)
    change({ ...rows.at(-1)!, lastActivityAt: new Date(at + 1).toISOString() })
    const input = { revision }
    const wire = await compact.call('cardChanges', { ...input, orderEdits: true })
    expect(wire).toMatchObject({ changed: [{ root }], orderEdit: { baseRevision: revision, remove: [], place: [{ root, before }] } })
    expect(wire).not.toHaveProperty('order')
    const expanded = await legacy.call('cardChanges', input) as Exclude<CardChanges, { reset: unknown }>
    expect(expanded.order).toHaveLength(length)
    expect(expanded.order).toEqual([root, ...old.slice(0, -1)])
    expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThan(1_300)
    expect(Buffer.byteLength(JSON.stringify(expanded))).toBeGreaterThan(1_300_000)
    expect(load.mock.calls).toEqual([[], ['outside', [rows.at(-1)!.id]]])
    const reset = await compact.call('cardChanges', { ...input, orderEdits: true })
    expect(reset).toMatchObject({ reset: { revision: expanded.revision } })
  } finally { compact.dispose(); legacy.dispose(); db.close() }
})

it('starts no provider discovery until the first visible layout', async () => {
  const visibility = cardViewVisibility()
  const { activate, db, binary, load } = cardBoard([outsideRow({ id: 'example' })], visibility)
  const view = activate()
  try {
    const connecting = view.call('connect', undefined)
    await new Promise(resolve => setImmediate(resolve))
    expect(binary).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
    expect(load).not.toHaveBeenCalled()
    identity = { ...account, userId: randomUUID() }
    visibility.set(true)
    await expect(connecting).resolves.toMatchObject({ identity })
    expect(load).toHaveBeenCalledOnce()
  } finally { view.dispose(); db.close() }
})

it('holds the native account chooser if provider discovery was covered', async () => {
  const visibility = cardViewVisibility()
  const wait = vi.spyOn(visibility, 'wait')
  visibility.set(true)
  const other = { ...account, userId: randomUUID() }
  const { db, activate, choose } = fixture(() => ({
    connect: async () => other, verify: async () => {}, read: vi.fn(), contextReader: vi.fn(),
  }), undefined, undefined, visibility.wait)
  const view = activate()
  try {
    identity = { ...account, get userId() { visibility.set(false); return account.userId } }
    const connecting = view.call('connect', undefined)
    await vi.waitFor(() => expect(wait.mock.results.some(result => result.value instanceof Promise)).toBe(true))
    expect(choose).not.toHaveBeenCalled()
    identity = account
    visibility.set(true)
    await expect(connecting).resolves.toMatchObject({ identity: account })
    expect(choose).toHaveBeenCalledOnce()
  } finally { view.dispose(); db.close() }
})

it('waits to start the provider when the view was covered during the binary lookup', async () => {
  const visibility = cardViewVisibility()
  visibility.set(true)
  const { activate, db, binary, load } = cardBoard([outsideRow({ id: 'example' })], visibility)
  const view = activate()
  try {
    const found = deferred<string>()
    binary.mockReturnValueOnce(found.promise)
    const action = view.call('connect', undefined)
    await vi.waitFor(() => expect(binary).toHaveBeenCalledOnce())
    visibility.set(false)
    found.resolve('fixture')
    await new Promise(resolve => setImmediate(resolve))
    expect(rpc).not.toHaveBeenCalled()
    visibility.set(true)
    await expect(action).resolves.toMatchObject({ identity: account })
    expect(load).toHaveBeenCalledOnce()
  } finally { view.dispose(); db.close() }
})

it.each(['connect', 'open'] as const)('rechecks the provider before resuming a hidden %s', async method => {
  const visibility = cardViewVisibility()
  const wait = vi.spyOn(visibility, 'wait')
  const { activate, db, load } = cardBoard([outsideRow({ id: 'example' })], visibility)
  const view = activate()
  try {
    let input
    if (method === 'open') {
      visibility.set(true)
      const { sessions } = await view.call('connect', undefined) as Connection
      input = { ref: sessions.families[0]!.root }
      visibility.set(false)
      wait.mockClear()
    }
    if (method === 'connect') {
      visibility.set(true)
      // Cover the view as the provider returns its first identity.
      identity = { ...account, get userId() { visibility.set(false); return account.userId } }
    }
    const calls = rpc.mock.calls.length
    const action = view.call(method, input)
    await vi.waitFor(() => expect(wait.mock.results.some(result => result.value instanceof Promise)).toBe(true))
    if (method === 'open') expect(rpc).toHaveBeenCalledTimes(calls)
    identity = { ...account, userId: randomUUID() }
    visibility.set(true)
    await expect(action).rejects.toThrow('denied')
    expect(load).toHaveBeenCalledTimes(method === 'open' ? 1 : 0)
  } finally { view.dispose(); db.close() }
})

it('holds hidden card reads and discards a disposed view before its delayed response', async () => {
  const visibility = cardViewVisibility()
  const row = outsideRow({ id: 'example' })
  const { activate, db, load, change } = cardBoard([row], visibility)
  const view = activate()
  try {
    visibility.set(true)
    const { sessions } = await view.call('connect', undefined) as Connection
    visibility.set(false)
    change({ ...row, title: 'While covered' })
    const wake = view.call('waitCards', undefined)
    expect(await wake).toBe(true)
    const read = view.call('cardChanges', { revision: sessions.revision })
    expect(load).toHaveBeenCalledTimes(1)
    visibility.set(true)
    expect(await read).toMatchObject({ changed: [{ members: [{ title: 'While covered' }] }] })
    visibility.set(false)
    change({ ...row, title: 'After cover' })
    const revoked = view.call('cardChanges', { revision: sessions.revision })
    view.dispose()
    await expect(revoked).rejects.toThrow('denied')
    expect(load).toHaveBeenCalledTimes(2)
  } finally { view.dispose(); db.close() }
})

it('preserves a successful card reply when a concurrent refresh fails', async () => {
  const release = deferred()
  const invoke = vi.fn(async (method: string) => {
    if (method === 'snapshot') throw new Error('conflict')
    await release.promise
    return { revision: 2, changed: [] }
  })
  const guest = pluginProjectCalls(invoke)
  const delta = guest('cardChanges', { revision: 1 })
  const refresh = guest('snapshot')
  expect(invoke).toHaveBeenCalledTimes(1)
  release.resolve()
  await expect(delta).resolves.toMatchObject({ revision: 2 })
  await expect(refresh).rejects.toThrow('conflict')
})

it('replays opaque insertions, moves and removals through the guest bridge and refreshes an invalid edit', async () => {
  const now = Date.now()
  const row = (id: string, offset: number) => outsideRow({ id, lastActivityAt: new Date(now + offset).toISOString() })
  const a = row('alpha', 0)
  const b = row('bravo', -1)
  const c = row('charlie', -2)
  const { db, activate, change } = cardBoard([a, b])
  const legacy = activate({ window: {} as WebContents })
  const modern = activate()
  let corrupt = false
  const host = vi.fn(async (method: string, input?: unknown) => {
    const reply = await modern.call(method, input)
    if (corrupt && method === 'cardChanges' && typeof reply === 'object' && reply && 'orderEdit' in reply) {
      const edit = reply.orderEdit as { baseRevision: number; place: { root: string }[] }
      return { ...reply, orderEdit: { ...edit, place: [{ root: edit.place[0]!.root, before: '0'.repeat(64) }] } }
    }
    return reply
  })
  const guest = pluginProjectCalls(host)
  try {
    const { sessions } = await guest('connect') as Connection
    await legacy.call('connect', undefined)
    let revision = sessions.revision
    let order = sessions.families.map(family => family.root)
    for (const [row, remove] of [[c, false], [{ ...b, lastActivityAt: new Date(now + 1).toISOString() }, false], [a, true],
      [{ ...c, title: 'Renamed' }, false]] as const) {
      change(row, remove)
      const input = { revision }
      const [next, reference] = await Promise.all([guest('cardChanges', input), legacy.call('cardChanges', input)])
      expect(next).toEqual(reference)
      expect(next).not.toHaveProperty('orderEdit')
      const patch = next as Exclude<CardChanges, { reset: unknown }>
      revision = patch.revision
      order = patch.order ?? order
    }
    corrupt = true
    change({ ...c, lastActivityAt: new Date(now + 2).toISOString() })
    const result = await guest('cardChanges', { revision }) as Extract<CardChanges, { reset: unknown }>
    expect(host.mock.lastCall).toEqual(['snapshot'])
    expect(result.reset.families.map(family => family.root)).toEqual([...order].reverse())
    expect(applyCardOrder(order, revision, { baseRevision: revision - 1, remove: [], place: [] }, [])).toBeUndefined()
    expect(applyCardOrder(order, revision, { baseRevision: revision, remove: [order[0], order[0]], place: [] }, [])).toBeUndefined()
  } finally { modern.dispose(); legacy.dispose(); db.close() }
})

it('keeps actions off the delivered revision and reconciles erasure on a quiet read', async () => {
  const first = outsideRow({ id: 'example', title: 'Before', folder: '/fixture/project' })
  const { activate, db, change } = cardBoard([first])
  const view = activate()
  try {
    const { sessions } = await view.call('connect', undefined) as Connection
    const ref = sessions.families[0]!.root
    change({ ...first, title: 'After' })
    await view.call('open', { ref })
    const next = await view.call('cardChanges', { revision: sessions.revision }) as Exclude<CardChanges, { reset: unknown }>
    expect(next.changed).toMatchObject([{ root: ref, members: [{ title: 'After' }] }])
    expect(next.revision).toBe(sessions.revision + 1)
    db.prepare('INSERT INTO plugin_erased (source) VALUES (?)').run(source)
    const erased = await view.call('cardChanges', { revision: next.revision })
    expect(erased).toMatchObject({ changed: [{ root: ref, evidence: { inferenceDisabled: true } }] })
    expect(erased).not.toHaveProperty('changed.0.evidence.checkout')
  } finally { view.dispose(); db.close() }
})

it('keeps an edited order equal to a fresh board over a generated stream and a reconnect', async () => {
  const visibility = cardViewVisibility()
  const rows = new Map<string, OutsideRow>()
  const time = Date.now()
  const { activate, db, change } = cardBoard([], visibility)
  let view = activate()
  let guest = pluginProjectCalls((method, input) => view.call(method, input))
  const reference = activate({ window: {} as WebContents })
  const sequence = (i: number) => 'example-' + i
  const guestOrder = (families: Connection['sessions']['families']) => families.map(family => family.root)
  try {
    visibility.set(true)
    await reference.call('connect', undefined)
    const { sessions } = await guest('connect') as Connection
    let order = guestOrder(sessions.families)
    let revision = sessions.revision
    for (let i = 0; i < 36; i++) {
      if (i === 9) visibility.set(false)
      const id = sequence((i * 13 + 7) % 11)
      const row = outsideRow({ id, title: 'Example ' + i, lastActivityAt: new Date(time + i).toISOString() })
      const old = rows.get(id)
      if (old && i % 5 === 0) {
        rows.delete(id)
        change(old, true)
      } else {
        rows.set(id, row)
        change(row)
      }
      if (i >= 9 && i < 14) continue
      if (i === 14) visibility.set(true)
      if (i === 20) {
        view.dispose()
        view = activate()
        guest = pluginProjectCalls((method, input) => view.call(method, input))
        const connected = await guest('connect') as Connection
        order = guestOrder(connected.sessions.families)
        revision = connected.sessions.revision
      }
      const next = await guest('cardChanges', { revision }) as CardChanges
      expect(next).not.toHaveProperty('orderEdit')
      if ('reset' in next) {
        revision = next.reset.revision
        order = guestOrder(next.reset.families)
      } else {
        revision = next.revision
        order = next.order ?? order
      }
      const fresh = await reference.call('snapshot', undefined) as Connection['sessions']
      expect(order).toEqual(guestOrder(fresh.families))
    }
    identity = { ...account, userId: randomUUID() }
    const backdated = Date.now() - 60_001
    vi.useFakeTimers()
    vi.setSystemTime(backdated)
    await expect(guest('cardChanges', { revision })).rejects.toThrow('denied')
    view = activate()
    const reconnected = await pluginProjectCalls((method, input) => view.call(method, input))('connect') as Connection
    expect(reconnected.sessions.identity).toEqual(identity)
    expect(guestOrder(reconnected.sessions.families)).toEqual(order)
  } finally { vi.useRealTimers(); view.dispose(); reference.dispose(); db.close() }
})
