// @vitest-environment node
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chatgptSitesReader, parseSavedChatgptSites, type ChatgptSite } from '../../../src/main/sites/chatgptSites'
import { sitesHub } from '../../../src/main/sites/index'
import { parseSavedCollections, siteCollectionsReader } from '../../../src/main/sites/mcp/reader'
import type { OpenCli } from '../../../src/main/sites/mcp/types'
import { savedList, siteStore } from '../../../src/main/sites/saved'
import { SITES_REFRESH_AFTER_MS } from '../../../src/shared/sites'
import { standInCli } from './mcp/standIn'

const dirs: string[] = []
const tempFile = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-sites-saved-'))
  dirs.push(dir)
  return join(dir, 'sites', name)
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const NOW = Date.parse('2026-12-08T12:00:00.000Z')
const ints = (raw: unknown) => savedList(raw, (v) => (Number.isInteger(v) ? (v as number) : null))

describe('siteStore', () => {
  it('reads back what it saved, owner-only, and nothing when there is no file', () => {
    const file = tempFile('n.json')
    const store = siteStore(file, ints)
    expect(store.load()).toBeNull()
    store.save({ value: [1, 2], fetchedAt: NOW - 1000 })
    expect(store.load()).toEqual({ value: [1, 2], fetchedAt: NOW - 1000 })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(join(file, '..')).mode & 0o777).toBe(0o700)
  })

  it('keeps no time for a fetch that did not work in full, and leaves out only the items it no longer reads', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const file = tempFile('n.json')
    const store = siteStore(file, ints)
    store.save({ value: [1], fetchedAt: null })
    expect(store.load()).toEqual({ value: [1], fetchedAt: null })
    writeFileSync(file, JSON.stringify({ fetchedAt: 'yesterday', value: [1] }))
    expect(store.load()).toEqual({ value: [1], fetchedAt: null })
    writeFileSync(file, JSON.stringify({ fetchedAt: new Date(NOW).toISOString(), value: [1, 'two', 3] }))
    expect(store.load()).toEqual({ value: [1, 3], fetchedAt: NOW })
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('says so, and lists nothing, for a file it cannot read or that is not a saved copy; a missing file is quiet', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const file = tempFile('n.json')
    const store = siteStore(file, ints)
    expect(store.load()).toBeNull()
    expect(warn).not.toHaveBeenCalled()
    store.save({ value: [1], fetchedAt: NOW })
    for (const bad of ['{not json', JSON.stringify({ value: 'not a list' }), '[1]']) {
      writeFileSync(file, bad)
      expect(store.load()).toBeNull()
    }
    expect(warn).toHaveBeenCalledTimes(3)
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('is not a saved copy Orbit reads'))
    chmodSync(file, 0o000)
    expect(store.load()).toBeNull()
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('[sites] could not read'))
    warn.mockRestore()
  })

  it('logs a save it could not write and keeps going', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const file = tempFile('n.json')
    writeFileSync(join(file, '..', '..', 'sites'), 'a file where the folder goes')
    siteStore(file, ints).save({ value: [1], fetchedAt: NOW })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[sites] could not save'))
    warn.mockRestore()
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

describe('ChatGPT Sites saved copy', () => {
  const sessionOf = () => null

  const launch = (file: string, fetch = vi.fn()) =>
    chatgptSitesReader({ codexBinary: async () => '/bin/codex', sessionOf, fetch, store: siteStore(file, parseSavedChatgptSites), now: () => NOW })

  it('lists the last launch fetch at once, with its time, before any fetch', async () => {
    const file = tempFile('chatgpt.json')
    const first = launch(file, vi.fn().mockResolvedValueOnce([site(), site({ id: 'b', title: 'Shared', threadId: null, updatedAt: null })]))
    expect(first.savedAt).toBeNull()
    await first.refresh!()

    const fetchAgain = vi.fn()
    const next = launch(file, fetchAgain)
    expect((await next.read()).map((s) => [s.key, s.title, s.updatedAt])).toEqual([
      ['chatgpt-sites:appgprj_1', 'Quarterly review', '2026-11-25T20:20:13.632Z'],
      ['chatgpt-sites:b', 'Shared', null],
    ])
    expect(next.savedAt).toBe(NOW)
    expect(fetchAgain).not.toHaveBeenCalled()
  })

  it('after a failed fetch, the next launch lists the last Sites found and fetches again on arrival', async () => {
    const file = tempFile('chatgpt.json')
    const first = launch(file, vi.fn().mockResolvedValueOnce([site()]).mockRejectedValueOnce(new Error('down')))
    await first.refresh!()
    await first.refresh!(true)
    await expect(first.read()).rejects.toThrow('down')

    const fetchAgain = vi.fn(async () => [site({ title: 'Renamed' })])
    const next = launch(file, fetchAgain)
    expect((await next.read()).map((s) => s.title)).toEqual(['Quarterly review'])
    expect(next.savedAt).toBeNull()
    const hub = sitesHub([next], { onChange: () => {}, now: () => NOW })
    await hub.refresh()
    expect(fetchAgain).toHaveBeenCalledTimes(1)
    expect((await next.read()).map((s) => s.title)).toEqual(['Renamed'])
  })

  it('leaves out a saved Site with an address Orbit would not open', () => {
    expect(parseSavedChatgptSites([{ ...site(), url: 'https://evil.example/' }, site({ id: 'ok' })])).toEqual([site({ id: 'ok' })])
  })
})

describe('site collections saved copy', () => {
  const opener =
    (cli: ReturnType<typeof standInCli>): OpenCli =>
    async (which) =>
      which === 'claude' ? cli.open() : null

  it('lists the last launch read before any read, the same as it read, with each change saved', async () => {
    const file = tempFile('collections.json')
    const claude = standInCli([{ name: 'claude.ai Acme Sites', connector: true, serverName: 'acme', stores: [{ prefix: 'staff', breaks: true }] }])
    const first = siteCollectionsReader({ open: opener(claude), now: () => new Date(NOW), store: siteStore(file, parseSavedCollections) })
    expect(first.savedAt).toBeNull()
    await first.refresh()
    const key = first.read()[0]!.key
    await first.changeTitle(key, 's1', 'Q3 plan, final')

    const untouched = standInCli([])
    const next = siteCollectionsReader({ open: opener(untouched), store: siteStore(file, parseSavedCollections) })
    expect(next.read()).toEqual(first.read())
    expect(next.read()[0]!.sites.find((s) => s.id === 's1')!.title).toBe('Q3 plan, final')
    expect(next.savedAt).toBe(NOW)
    expect(untouched.stats.opened).toBe(0)
    // Its changes still go through the collection the saved copy names.
    await expect(next.changeTitle(key, 's1', 'x')).rejects.toThrow('Acme Sites is not connected right now.')
  })

  it('saves a read where a CLI failed with no time, so the next launch reads again on arrival', async () => {
    const file = tempFile('collections.json')
    const claude = standInCli([{ name: 'acme', stores: [{ prefix: 'staff' }] }])
    const failingCodex: OpenCli = async (which) => (which === 'claude' ? claude.open() : Promise.reject(new Error('codex would not start')))
    const first = siteCollectionsReader({ open: failingCodex, now: () => new Date(NOW), store: siteStore(file, parseSavedCollections) })
    expect(await first.refresh()).toMatchObject({ ok: false })

    const next = siteCollectionsReader({ open: opener(standInCli([])), store: siteStore(file, parseSavedCollections) })
    expect(next.read().map((c) => [c.label, c.sites.length])).toEqual([['acme', 3]])
    expect(next.savedAt).toBeNull()
  })
})

describe('sitesHub with saved copies', () => {
  it('fetches nothing on arrival while the saved copy is fresh, and fetches once it is stale, unknown or from ahead of now', async () => {
    let now = NOW
    const refresh = vi.fn(async () => ({ changed: false, ok: true }))
    const hub = (savedAt: number | null) => sitesHub([{ id: 'chatgpt-sites', read: async () => [], refresh, savedAt }], { onChange: () => {}, now: () => now })
    await hub(NOW - 1000).refresh()
    expect(refresh).not.toHaveBeenCalled()
    now += SITES_REFRESH_AFTER_MS
    await hub(NOW - 1000).refresh()
    expect(refresh).toHaveBeenCalledTimes(1)
    await hub(null).refresh()
    expect(refresh).toHaveBeenCalledTimes(2)
    // The clock set back since the saved fetch: that time is no proof of a fresh fetch.
    await hub(now + 60_000).refresh()
    expect(refresh).toHaveBeenCalledTimes(3)
  })
})
