// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { sitesHub } from '../../../src/main/sites/index'
import type { SiteReader } from '../../../src/main/sites/types'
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
    })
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
})
