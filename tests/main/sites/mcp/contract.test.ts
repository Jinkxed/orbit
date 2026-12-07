import { describe, expect, it } from 'vitest'
import { collectionsOf, ContractError, listAllSites, parseListPage, parseSiteResult, prefixOf, toSite, updateName, updateTitle } from '../../../../src/main/sites/mcp/contract'
import { ToolCallError } from '../../../../src/main/sites/mcp/types'
import { TITLE_EDIT_MAX, titleEditable } from '../../../../src/shared/siteCollections'
import { siteStore } from '../../../fixtures/siteMcp/sites.mjs'
import { callStore, cliTools } from './standIn'

describe('prefixOf', () => {
  it('matches the contract name bare, by suffix after an underscore, and under a CLI namespace', () => {
    expect(prefixOf('list_sites', 'list_sites')).toBe('')
    expect(prefixOf('staff_list_sites', 'list_sites')).toBe('staff')
    expect(prefixOf('customer_portal_list_sites', 'list_sites')).toBe('customer_portal')
    expect(prefixOf('mcp__claude_ai_Section_Staff_MCP__staff_list_sites', 'list_sites')).toBe('staff')
  })

  it('does not match a name that only contains the contract name', () => {
    expect(prefixOf('stafflist_sites', 'list_sites')).toBeNull()
    expect(prefixOf('list_sites_v2', 'list_sites')).toBeNull()
    expect(prefixOf('_list_sites', 'list_sites')).toBeNull()
    expect(prefixOf('list_site', 'list_sites')).toBeNull()
  })
})

describe('collectionsOf', () => {
  it('makes one collection per list_sites, with the change tools of the same prefix only', () => {
    const tools = [
      ...cliTools([siteStore({ prefix: 'staff', breaks: true })]),
      ...cliTools([siteStore({ prefix: 'customer', change: false, title: 'Customer sites' })]),
      { name: 'update_site_title', title: null, destructive: false }, // no bare list_sites: not a collection of its own
      { name: 'search', title: null, destructive: null },
    ]
    expect(collectionsOf(tools)).toEqual([
      { prefix: 'staff', title: null, list: 'staff_list_sites', updateTitle: 'staff_update_site_title', updateName: 'staff_update_site_name', nameBreaksLinks: true },
      { prefix: 'customer', title: 'Customer sites', list: 'customer_list_sites', updateTitle: null, updateName: null, nameBreaksLinks: true },
    ])
  })

  it('takes a change of address as breaking the old link unless destructiveHint is false', () => {
    expect(collectionsOf(cliTools([siteStore({ breaks: undefined })]))[0]!.nameBreaksLinks).toBe(true)
    expect(collectionsOf(cliTools([siteStore({ breaks: true })]))[0]!.nameBreaksLinks).toBe(true)
    expect(collectionsOf(cliTools([siteStore({ breaks: false })]))[0]!.nameBreaksLinks).toBe(false)
  })

  it('finds nothing in a server without a list_sites tool', () => {
    expect(collectionsOf([{ name: 'update_site_title', title: null, destructive: null }])).toEqual([])
  })
})

describe('toSite and parseListPage', () => {
  const site = { id: 'a', title: '  Board\n deck ', url: 'https://deck.example.test/x', updatedAt: '2026-12-01T00:00:00Z' }

  it('keeps the contract fields, one line of title, and ignores unknown fields', () => {
    expect(toSite({ ...site, slug: 'deck', version: 3, name: 'deck', mine: false, owner: 'Ann' })).toEqual({
      id: 'a',
      title: 'Board deck',
      url: 'https://deck.example.test/x',
      updatedAt: '2026-12-01T00:00:00.000Z',
      name: 'deck',
      mine: false,
      owner: 'Ann',
    })
  })

  it('opens only https addresses: null, http and other schemes are no address', () => {
    expect(toSite({ ...site, url: null })!.url).toBeNull()
    expect(toSite({ ...site, url: 'http://deck.example.test/' })!.url).toBeNull()
    expect(toSite({ ...site, url: 'javascript:alert(1)' })!.url).toBeNull()
  })

  it('keeps a long title whole (it is what Change title starts from), and leaves out a name too long to send back', () => {
    const title = 'T'.repeat(5000)
    expect(toSite({ ...site, title })!.title).toBe(title)
    // Past what a change takes back: still listed, clipped.
    const long = toSite({ ...site, title: 'T'.repeat(20_000) })!.title
    expect(long.length).toBeGreaterThan(TITLE_EDIT_MAX)
    expect(titleEditable(long)).toBe(false)
    expect(titleEditable('T'.repeat(TITLE_EDIT_MAX))).toBe(true)
    expect(toSite({ ...site, name: 'n'.repeat(512) })!.name).toHaveLength(512)
    // Counted as the change route counts (UTF-16 units): 300 emoji are 600 units.
    expect(toSite({ ...site, name: '\u{1F600}'.repeat(300) })!.name).toBeNull()
    expect(toSite({ ...site, name: 'n'.repeat(513) })).toMatchObject({ id: 'a', name: null })
  })

  it('refuses a site missing a required field', () => {
    for (const missing of ['id', 'title', 'updatedAt', 'url']) {
      const { [missing]: _, ...rest } = site as Record<string, unknown>
      expect(toSite(rest), missing).toBeNull()
    }
    expect(toSite({ ...site, updatedAt: 'yesterday' })).toBeNull()
  })

  it('reads a result wrapped as { data: <result> }, as well as a bare one', () => {
    const page = { sites: [site], total: 1 }
    expect(parseListPage({ data: page, guidance: 'x' }, 'list_sites')).toEqual(parseListPage(page, 'list_sites'))
    expect(parseListPage({ data: page }, 'list_sites').sites.map((s) => s.id)).toEqual(['a'])
    expect(parseSiteResult({ data: { site } }, 'update_site_title').id).toBe('a')
    expect(parseSiteResult({ site }, 'update_site_title').id).toBe('a')
    // A `data` that is not an object is no envelope: the result is read as it is, and refused when it is no site list.
    expect(() => parseListPage({ data: 'x' }, 'list_sites')).toThrow(ContractError)
  })

  it('throws a ContractError for a result that is not a site list, never an empty list', () => {
    expect(() => parseListPage({ items: [] }, 'list_sites')).toThrow(new ContractError("its list_sites result isn't a site list"))
    expect(() => parseListPage(undefined, 'list_sites')).toThrow(ContractError)
    expect(() => parseListPage({ sites: [{ id: 'x' }], total: 1 }, 'list_sites')).toThrow('has a site without an id, title, url or updatedAt')
    // A total no list could hold, or no count at all: not a site list (it would keep Orbit paging).
    for (const total of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 100_001, '3']) {
      expect(() => parseListPage({ sites: [], total }, 'list_sites'), String(total)).toThrow(ContractError)
    }
    expect(parseListPage({ sites: [], total: 100_000 }, 'list_sites').total).toBe(100_000)
  })
})

describe('listAllSites', () => {
  it('pages with offset (no limit) until it holds total, newest update first', async () => {
    const store = siteStore({ pageSize: 2 })
    const sites = await listAllSites(callStore(store), 'list_sites')
    expect(store.calls).toEqual([
      { name: 'list_sites', args: {} },
      { name: 'list_sites', args: { offset: 2 } },
    ])
    expect(sites.map((s) => s.id)).toEqual(['s2', 's3', 's1'])
  })

  it('reads a collection whatever its page count, one site a page', async () => {
    const sites = Array.from({ length: 1001 }, (_, i) => ({ id: `s${i}`, title: `Site ${i}`, name: null, url: null, updatedAt: '2026-12-01T00:00:00.000Z' }))
    const store = siteStore({ sites, pageSize: 1 })
    expect(await listAllSites(callStore(store), 'list_sites')).toHaveLength(1001)
    expect(store.calls).toHaveLength(1001)
  })

  it('reads a site published while it pages', async () => {
    const store = siteStore({ pageSize: 2 })
    const call = callStore(store)
    let pages = 0
    const publishing = async (tool: string, args: Record<string, unknown>) => {
      if (++pages === 2) store.sites.push({ id: 's4', title: 'Published meanwhile', name: null, url: null, updatedAt: '2026-12-06T10:00:00.000Z' })
      return call(tool, args)
    }
    expect((await listAllSites(publishing, 'list_sites')).map((s) => s.id)).toEqual(['s4', 's2', 's3', 's1'])
  })

  it('stops with an error, never a short list, when a server lists past what any collection may hold', async () => {
    let n = 0
    // Its total says 100,000, and its pages of 1,500 fresh sites run past that on the 67th.
    const flooding = async () => {
      n++
      return { sites: Array.from({ length: 1500 }, (_, i) => ({ id: `p${n}-${i}`, title: 'x', url: null, updatedAt: '2026-12-01T00:00:00Z' })), total: 100_000 }
    }
    await expect(listAllSites(flooding, 'list_sites')).rejects.toThrow(new ContractError('its list_sites listed more than 100000 sites'))
    expect(n).toBe(67)
  })

  it('stops on a page that adds nothing (a server that ignores offset), with what it read', async () => {
    const store = siteStore({ pageSize: 2 })
    const ignoresOffset = (tool: string) => callStore(store)(tool, {})
    expect((await listAllSites(ignoresOffset, 'list_sites')).map((s) => s.id)).toEqual(['s2', 's1'])
  })

  it('reads an empty collection in one call', async () => {
    const store = siteStore({ sites: [] })
    expect(await listAllSites(callStore(store), 'list_sites')).toEqual([])
    expect(store.calls).toHaveLength(1)
  })

  it("fails with the server's own sentence when it refuses", async () => {
    const refuses = async () => {
      throw new ToolCallError('Your session expired.')
    }
    await expect(listAllSites(refuses, 'list_sites')).rejects.toThrow('Your session expired.')
  })
})

describe('the changes', () => {
  it('changes a title, sending the id and the trimmed title, and answers the site', async () => {
    const store = siteStore()
    expect(await updateTitle(callStore(store), 'update_site_title', 's1', '  Final plan ')).toMatchObject({ id: 's1', title: 'Final plan' })
    expect(store.calls).toEqual([{ name: 'update_site_title', args: { id: 's1', title: 'Final plan' } }])
  })

  it("passes on a refusal in the server's words, and never sends an empty title", async () => {
    const store = siteStore()
    await expect(updateTitle(callStore(store), 'update_site_title', 's1', 'taken')).rejects.toThrow(new ToolCallError('That title is not allowed here.'))
    await expect(updateTitle(callStore(store), 'update_site_title', 's1', '   ')).rejects.toThrow('A title cannot be empty.')
    expect(store.calls).toHaveLength(1)
  })

  it('sends confirmOldLinkBreaks only with the explicit confirm when the change breaks the old link', async () => {
    const store = siteStore({ breaks: true })
    const [c] = collectionsOf(cliTools([store]))
    await expect(updateName(callStore(store), c!, 's1', 'q3-final', false)).rejects.toThrow('confirm it first')
    expect(store.calls).toEqual([])
    expect(await updateName(callStore(store), c!, 's1', 'q3-final', true)).toMatchObject({ name: 'q3-final', url: 'https://q3-final.example.test/' })
    expect(store.calls).toEqual([{ name: 'update_site_name', args: { id: 's1', name: 'q3-final', confirmOldLinkBreaks: true } }])
  })

  it('sends no confirm when the server keeps old links working', async () => {
    const store = siteStore({ breaks: false })
    const [c] = collectionsOf(cliTools([store]))
    await updateName(callStore(store), c!, 's1', 'q3-final', false)
    expect(store.calls).toEqual([{ name: 'update_site_name', args: { id: 's1', name: 'q3-final' } }])
  })

  it("passes on a taken address in the server's words", async () => {
    const store = siteStore({ breaks: true })
    const [c] = collectionsOf(cliTools([store]))
    await expect(updateName(callStore(store), c!, 's1', 'launch', true)).rejects.toThrow('The address launch is taken.')
    await expect(updateName(callStore(store), c!, 's1', '  ', true)).rejects.toThrow('An address cannot be empty.')
  })

  it("refuses a change of address in a collection without the tool, and an update result that isn't a site", async () => {
    const store = siteStore({ change: false })
    const [c] = collectionsOf(cliTools([store]))
    await expect(updateName(callStore(store), c!, 's1', 'x', true)).rejects.toThrow("can't change a site's address")
    const wrong = async () => ({ content: [], structuredContent: { ok: true } })
    await expect(updateTitle(wrong, 'update_site_title', 's1', 'x')).rejects.toThrow("its update_site_title result isn't a site")
  })
})
