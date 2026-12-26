// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { collectionPinKey } from '../../../src/shared/siteGroups'
import { sitesHub } from '../../../src/main/sites/index'
import { siteCollectionsReader } from '../../../src/main/sites/mcp/reader'
import type { SiteReader } from '../../../src/main/sites/types'
import { standInCli } from './mcp/standIn'
import { SITES_REFRESH_AFTER_MS, type Site } from '../../../src/shared/sites'

const site = (key: string, updatedAt: string | null, over: Partial<Site> = {}): Site => ({
  key: `claude-artifacts:${key}`,
  source: 'claude-artifacts',
  provider: 'claude',
  title: key,
  url: `https://claude.ai/artifact/${key}`,
  updatedAt,
  session: null,
  ...over,
})

describe('sitesHub', () => {
  it('lists every reader newest first, with a failing reader as its problem', async () => {
    const claude: SiteReader = { id: 'claude-artifacts', read: async () => [site('old', '2026-11-01T00:00:00Z'), site('unknown', null)] }
    const chatgpt: SiteReader = {
      id: 'chatgpt-sites',
      read: async () => [site('new', '2026-12-01T00:00:00Z', { key: 'chatgpt-sites:new', source: 'chatgpt-sites', provider: 'codex' })],
    }
    const broken: SiteReader = { id: 'chatgpt-sites', read: async () => Promise.reject(new Error('Codex is not signed in')) }
    expect((await sitesHub([claude, chatgpt], { onChange: () => {} }).list()).sites.map((s) => s.title)).toEqual(['new', 'old', 'unknown'])
    expect(await sitesHub([claude, broken], { onChange: () => {} }).list()).toEqual({
      sites: [site('old', '2026-11-01T00:00:00Z'), site('unknown', null)],
      problems: [{ source: 'chatgpt-sites', message: 'Codex is not signed in' }],
      collections: [],
      collectionProblems: [],
    })
  })

  it('indexes pins once across repeated menu opens and pin edits even with a partial listing', async () => {
    const visit = vi.fn(() => 'claude-artifacts:other')
    const unrelated = { ...site('other', null), get key() { return visit() } }
    const read = vi.fn(async () => [site('plan', null), unrelated])
    const broken = vi.fn(async () => { throw new Error('Offline') })
    const hub = sitesHub([{ id: 'claude-artifacts', read }, { id: 'chatgpt-sites', read: broken }], { onChange: () => {} })
    const key = 'claude-artifacts:plan'
    expect(await hub.pins([key])).toMatchObject([{ key }])
    expect(read).toHaveBeenCalledExactlyOnceWith('pins')
    visit.mockClear()
    expect(await hub.pins([key, 'gone'])).toMatchObject([{ key }])
    expect(visit).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
    expect(broken).toHaveBeenCalledTimes(1)
    hub.changed()
    expect(await hub.pins([key])).toMatchObject([{ key }])
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('never transfers a pin to another installation that publishes the same site ID', async () => {
    const cli = standInCli([{ name: 'prod', serverName: 'pages' }, { name: 'stage', serverName: 'pages', stores: [] }])
    const collections = siteCollectionsReader({ open: async name => name === 'claude' ? cli.open() : null })
    const hub = sitesHub([], { onChange: () => {}, collections })
    await hub.refresh(true)
    const prod = collections.read()[0]!
    const page = prod.sites[0]!
    const keys = [collectionPinKey(prod, page)]
    expect(await hub.pins(keys)).toMatchObject([{ key: page.key }])
    cli.set('stage', { stores: [{}] })
    await hub.refresh(true)
    expect(collections.read()).toHaveLength(2)
    expect(await hub.pins(keys)).toMatchObject([{ key: page.key }])
    cli.set('prod', { stores: [] })
    await hub.refresh(true)
    expect(collections.read().map(c => c.key)).toEqual(['mcp:claude:stage:'])
    expect(await hub.pins(keys)).toEqual([])
  })

  it('fetches a network source only when forced or stale, and tells the windows only when a fetch changed the list', async () => {
    let now = 1_000_000
    let changed = true
    const refresh = vi.fn(async () => ({ changed, ok: true }))
    const reader: SiteReader = { id: 'chatgpt-sites', read: async () => [], refresh }
    const onChange = vi.fn()
    const hub = sitesHub([reader, { id: 'claude-artifacts', read: async () => [] }], { onChange, now: () => now })
    await hub.refresh()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledTimes(1)
    changed = false
    await hub.refresh()
    expect(refresh).toHaveBeenCalledTimes(1)
    await hub.refresh(true)
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(onChange).toHaveBeenCalledTimes(1)
    now += SITES_REFRESH_AFTER_MS
    await hub.refresh()
    expect(refresh).toHaveBeenCalledTimes(3)
  })

  it('a stopped fetch leaves the freshness its replacement set', async () => {
    const results = [{ changed: true, ok: true }, { changed: false, ok: null }]
    const refresh = vi.fn(async () => results.shift()!)
    const hub = sitesHub([{ id: 'chatgpt-sites', read: async () => [], refresh }], { onChange: () => {} })
    // A fresh fetch, then a stopped one answering, which says nothing of freshness: arriving again fetches nothing.
    await hub.refresh(true)
    await hub.refresh(true)
    await hub.refresh()
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('fetches again on the next arrival after a failed fetch', async () => {
    let ok = false
    const refresh = vi.fn(async () => ({ changed: true, ok }))
    const hub = sitesHub([{ id: 'chatgpt-sites', read: async () => [], refresh }], { onChange: () => {} })
    await hub.refresh()
    ok = true
    await hub.refresh()
    expect(refresh).toHaveBeenCalledTimes(2)
    await hub.refresh()
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('a reader whose refresh rejects fails alone: another reader that changed still tells the windows', async () => {
    const onChange = vi.fn()
    const broken: SiteReader = { id: 'chatgpt-sites', read: async () => [], refresh: async () => Promise.reject(new Error('lookup threw')) }
    const changing: SiteReader = { id: 'claude-artifacts', read: async () => [], refresh: async () => ({ changed: true, ok: true }) }
    await sitesHub([broken, changing], { onChange }).refresh()
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('opens from the last list without reading every source again, and reads again for a key it did not have', async () => {
    let listed = [site('a', null)]
    const read = vi.fn(async () => listed)
    const hub = sitesHub([{ id: 'claude-artifacts', read }], { onChange: () => {} })
    await hub.list()
    expect(await hub.link('claude-artifacts:a')).toBe('https://claude.ai/artifact/a')
    expect(read).toHaveBeenCalledTimes(1)
    listed = [site('b', null)]
    expect(await hub.link('claude-artifacts:b')).toBe('https://claude.ai/artifact/b')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it("opens only a listed site's own address, never one the renderer names", async () => {
    const hub = sitesHub([{ id: 'claude-artifacts', read: async () => [site('a', null)] }], { onChange: () => {} })
    expect(await hub.link('claude-artifacts:a')).toBe('https://claude.ai/artifact/a')
    await expect(hub.link('claude-artifacts:gone')).rejects.toThrow('no longer listed')
    await expect(hub.link('https://evil.example')).rejects.toThrow('no longer listed')
    await expect(hub.link(42)).rejects.toThrow('Invalid site key')
    await expect(hub.link('x'.repeat(600))).rejects.toThrow('Invalid site key')
  })

  it('tells the windows when a scan found artifacts, and disposes every reader', async () => {
    const onChange = vi.fn()
    const dispose = vi.fn(async () => {})
    const hub = sitesHub([{ id: 'chatgpt-sites', read: async () => [], dispose }], { onChange })
    hub.changed()
    expect(onChange).toHaveBeenCalledTimes(1)
    await hub.dispose()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('lists site collections beside the sources, opens their sites by key, fetches them when stale, and forwards changes', async () => {
    let now = 1_000_000
    const claude = standInCli([{ name: 'acme', stores: [{ breaks: true }] }])
    const collections = siteCollectionsReader({ open: async (cli) => (cli === 'claude' ? claude.open() : null), now: () => new Date(now) })
    const onChange = vi.fn()
    const hub = sitesHub([{ id: 'claude-artifacts', read: async () => [site('a', null)] }], { onChange, now: () => now, collections })
    expect((await hub.list()).collections).toEqual([])

    await hub.refresh()
    expect(claude.stats.opened).toBe(1)
    expect(onChange).toHaveBeenCalledTimes(1)
    const { sites, collections: listed } = await hub.list()
    expect(sites.map((s) => s.key)).toEqual(['claude-artifacts:a'])
    expect(listed.map((c) => [c.key, c.sites.length])).toEqual([['mcp:claude:acme:', 3]])
    expect(await hub.link('mcp:claude:acme::s1')).toBe('https://q3-plan.example.test/')
    // A site with no address has nothing to open.
    await expect(hub.link('mcp:claude:acme::s3')).rejects.toThrow('no longer listed')

    // Fresh within SITES_REFRESH_AFTER_MS: no new read unless forced.
    await hub.refresh()
    expect(claude.stats.opened).toBe(1)
    now += SITES_REFRESH_AFTER_MS
    await hub.refresh()
    expect(claude.stats.opened).toBe(2)

    expect(await hub.changeTitle('mcp:claude:acme:', 's1', 'Final')).toMatchObject({ title: 'Final' })
    await expect(hub.changeAddress('mcp:claude:acme:', 's1', 'final', false)).rejects.toThrow('confirm it first')
    expect(await hub.changeAddress('mcp:claude:acme:', 's1', 'final', true)).toMatchObject({ url: 'https://final.example.test/' })
    await hub.dispose()
    expect(claude.stats.closed).toBe(claude.stats.opened)
  })

  it('refuses a change when no collection is listed', async () => {
    const hub = sitesHub([], { onChange: () => {} })
    await expect(hub.changeTitle('mcp:claude:acme:', 's1', 'x')).rejects.toThrow('No site collection is listed.')
  })

  it('search reads the last list, read again only when none is held or a change let it go', async () => {
    let titles = ['first']
    const read = vi.fn(async () => titles.map((t) => site(t, null)))
    const refresh = vi.fn(async () => ({ changed: true, ok: true }))
    const hub = sitesHub([{ id: 'claude-artifacts', read }, { id: 'chatgpt-sites', read: async () => [], refresh }], { onChange: () => {} })
    const shown = async () => (await hub.lastList()).sites.map((s) => s.title)
    expect(await shown()).toEqual(['first'])
    titles = ['second']
    // Held: no read per search.
    expect(await shown()).toEqual(['first'])
    expect(read).toHaveBeenCalledTimes(1)
    // The tab's own read is what search holds next.
    await hub.list()
    expect(await shown()).toEqual(['second'])
    expect(read).toHaveBeenCalledTimes(2)
    // A session that published, and a fetch that found something, each let it go.
    titles = ['third']
    hub.changed()
    expect(await shown()).toEqual(['third'])
    titles = ['fourth']
    await hub.refresh(true)
    expect(await shown()).toEqual(['fourth'])
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('a list where a source could not be read is not held, so search reads again until every source reads', async () => {
    let broken = true
    const read = vi.fn(async () => {
      if (broken) throw new Error('database is locked')
      return [site('back', null)]
    })
    const hub = sitesHub([{ id: 'claude-artifacts', read }], { onChange: () => {} })
    expect((await hub.lastList()).problems).toEqual([{ source: 'claude-artifacts', message: 'database is locked' }])
    broken = false
    expect((await hub.lastList()).sites.map((s) => s.title)).toEqual(['back'])
    expect((await hub.lastList()).sites.map((s) => s.title)).toEqual(['back'])
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('a failed read is not held, so the next search reads again', async () => {
    // A reader that throws is only a problem in the list; the list itself fails when the collections cannot be read.
    let unreadable = true
    const collections = {
      read: () => {
        if (unreadable) throw new Error('collections unreadable')
        return []
      },
      problems: () => [],
    }
    const hub = sitesHub([{ id: 'claude-artifacts', read: async () => [site('back', null)] }], {
      onChange: () => {},
      collections: collections as unknown as Parameters<typeof sitesHub>[1]['collections'],
    })
    await expect(hub.lastList()).rejects.toThrow('collections unreadable')
    unreadable = false
    expect((await hub.lastList()).sites.map((s) => s.title)).toEqual(['back'])
  })
})
