import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deferred } from '../deferred'
import { mockClipboard } from './helpers'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed, sampleSites } from '../../src/renderer/fixtures/orbit.fixture'
import { OpenExternal } from '../../src/renderer/openExternal'
import { Sites } from '../../src/renderer/sites/Sites'
import type { SitesProps } from '../../src/renderer/sites/Sites'
import { SITES_SESSION_READ_MS, useOrbit } from '../../src/renderer/state/useOrbit'
import { BOARD, SITES } from '../../src/renderer/views'
import { EMPTY_SITE_LAYOUT } from '../../src/shared/siteGroups'
import { SITE_SOURCES, SITES_REFRESH_AFTER_MS } from '../../src/shared/sites'
import type { Site, SiteList } from '../../src/shared/sites'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'

const NOW = Date.parse('2026-12-07T15:00:00')
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString()

function site(over: Partial<Site> & Pick<Site, 'key' | 'title'>): Site {
  return {
    source: 'claude-artifacts',
    provider: 'claude',
    url: `https://claude.ai/artifact/${over.key}`,
    updatedAt: ago(60),
    session: null,
    ...over,
  }
}

const artifact = (id: string, title: string, over: Partial<Site> = {}) => site({ key: `claude-artifacts:${id}`, title, url: `https://claude.ai/artifact/${id}`, ...over })
const chatgpt = (slug: string, title: string, over: Partial<Site> = {}) =>
  site({ key: `chatgpt-sites:${slug}`, title, source: 'chatgpt-sites', provider: 'codex', url: `https://${slug}.team.chatgpt.site`, ...over })

function renderSites(props: Partial<SitesProps> = {}, openExternal = vi.fn()) {
  const all: SitesProps = {
    sites: { sites: [], problems: [], collections: [], collectionProblems: [] },
    errors: [],
    host: null,
    onHost: vi.fn(),
    now: NOW,
    fetching: false,
    onRefresh: vi.fn(async () => {}),
    onOpen: vi.fn(async () => {}),
    onGoTo: vi.fn(),
    onChangeTitle: vi.fn(async () => {}),
    onChangeAddress: vi.fn(async () => {}),
    layout: EMPTY_SITE_LAYOUT,
    groups: { pin: vi.fn(), group: vi.fn(), join: vi.fn(), leave: vi.fn(), renameGroup: vi.fn(), ungroup: vi.fn() },
    ...props,
  }
  const view = render(
    <OpenExternal.Provider value={openExternal}>
      <Sites {...all} />
    </OpenExternal.Provider>,
  )
  return { ...all, openExternal, view }
}

const region = (name: string) => screen.getByRole('region', { name })
const rowNames = (name: string) =>
  within(region(name))
    .getAllByRole('listitem')
    .filter((li) => li.hasAttribute('aria-label'))
    .map((li) => li.getAttribute('aria-label'))
const sectionNames = () => screen.queryAllByRole('region').map((r) => r.getAttribute('aria-label'))

const TWO_SOURCES: SiteList = {
  sites: [
    chatgpt('pricing', 'Pricing tiers', { updatedAt: ago(5) }),
    artifact('a1', 'Liability table', { updatedAt: ago(10) }),
    artifact('a2', 'Offsite agenda', { updatedAt: ago(60 * 26) }),
    chatgpt('faq', 'Launch FAQ', { updatedAt: null }),
  ],
  problems: [],
  collections: [],
  collectionProblems: [],
}

describe('Sites', () => {
  it('shows one section per source in SITE_SOURCES order, each with its rows in main’s order and its count', () => {
    renderSites({ sites: TWO_SOURCES })
    expect(screen.getByRole('heading', { name: 'Sites' })).toBeInTheDocument()
    expect(Object.keys(SITE_SOURCES)).toEqual(['claude-artifacts', 'chatgpt-sites'])
    expect(sectionNames()).toEqual(['Claude artifacts', 'ChatGPT Sites'])
    expect(rowNames('Claude artifacts')).toEqual(['Liability table', 'Offsite agenda'])
    expect(rowNames('ChatGPT Sites')).toEqual(['Pricing tiers', 'Launch FAQ'])
    expect(within(region('Claude artifacts')).getByText('2')).toBeInTheDocument()
  })

  it('says each row in words: its address without the scheme, and when it was last updated', () => {
    renderSites({ sites: TWO_SOURCES })
    const liability = within(region('Claude artifacts')).getByRole('listitem', { name: 'Liability table' })
    expect(liability).toHaveTextContent('claude.ai/artifact/a1')
    expect(liability).not.toHaveTextContent('https://')
    expect(liability).toHaveTextContent('Updated 10m ago')
    expect(within(region('Claude artifacts')).getByRole('listitem', { name: 'Offsite agenda' })).toHaveTextContent('Updated yesterday')
    // An unknown update time says nothing rather than guess.
    const faq = within(region('ChatGPT Sites')).getByRole('listitem', { name: 'Launch FAQ' })
    expect(faq).toHaveTextContent('faq.team.chatgpt.site')
    expect(faq).not.toHaveTextContent('Updated')
  })

  it('hides a section with nothing to show, and says so in one line when there is nothing at all', () => {
    const first = renderSites({ sites: { sites: [artifact('a1', 'Only artifact')], problems: [], collections: [], collectionProblems: [] } })
    expect(sectionNames()).toEqual(['Claude artifacts'])
    expect(screen.queryByText('No published sites yet.')).not.toBeInTheDocument()
    first.view.unmount()

    const second = renderSites({ sites: { sites: [], problems: [], collections: [], collectionProblems: [] } })
    expect(sectionNames()).toEqual([])
    expect(screen.getByText('No published sites yet.')).toBeInTheDocument()
    second.view.unmount()

    // Before the first read there is nothing to say yet, not "nothing".
    renderSites({ sites: null })
    expect(screen.queryByText('No published sites yet.')).not.toBeInTheDocument()
  })

  it('says which source could not be read, in its section’s place, even when that source has no rows', () => {
    renderSites({ sites: { sites: [artifact('a1', 'Liability table')], problems: [{ source: 'chatgpt-sites', message: 'the Sites connector is not signed in' }], collections: [], collectionProblems: [] } })
    expect(sectionNames()).toEqual(['Claude artifacts', 'ChatGPT Sites'])
    expect(region('ChatGPT Sites')).toHaveTextContent("Couldn't read ChatGPT Sites: the Sites connector is not signed in")
    expect(within(region('ChatGPT Sites')).getByText('0')).toBeInTheDocument()
    expect(screen.queryByText('No published sites yet.')).not.toBeInTheDocument()
  })

  it('Open asks main for the site by key, and a failure shows why under its row', async () => {
    const onOpen = vi.fn(async (key: string) => {
      if (key === 'claude-artifacts:a2') throw new Error('That artifact is no longer listed')
    })
    renderSites({ sites: TWO_SOURCES, onOpen })
    fireEvent.click(screen.getByRole('button', { name: 'Open Liability table' }))
    expect(onOpen).toHaveBeenCalledWith('claude-artifacts:a1')
    fireEvent.click(screen.getByRole('button', { name: 'Open Offsite agenda' }))
    expect(onOpen).toHaveBeenLastCalledWith('claude-artifacts:a2')
    const failed = within(region('Claude artifacts')).getByRole('listitem', { name: 'Offsite agenda' })
    expect(await within(failed).findByRole('alert')).toHaveTextContent('That artifact is no longer listed')
    expect(within(region('Claude artifacts')).getByRole('listitem', { name: 'Liability table' })).not.toHaveTextContent('no longer listed')
  })

  it('Copy link writes the site’s full address to the clipboard, and says when it could not', async () => {
    const { writeText } = mockClipboard()
    renderSites({ sites: TWO_SOURCES })
    fireEvent.click(screen.getByRole('button', { name: 'Copy link to Pricing tiers' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://pricing.team.chatgpt.site'))

    expect(await screen.findByRole('button', { name: 'Copied link to Pricing tiers' })).toHaveTextContent('Copied')
    writeText.mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(screen.getByRole('button', { name: 'Copy link to Liability table' }))
    const row = within(region('Claude artifacts')).getByRole('listitem', { name: 'Liability table' })
    expect(await within(row).findByRole('alert')).toHaveTextContent('Could not copy the link')
    expect(writeText).toHaveBeenLastCalledWith('https://claude.ai/artifact/a1')
  })

  it('each section links to its provider’s own gallery, opened in the browser', () => {
    const { openExternal } = renderSites({ sites: TWO_SOURCES })
    fireEvent.click(within(region('Claude artifacts')).getByRole('button', { name: 'Manage in Claude' }))
    expect(openExternal).toHaveBeenLastCalledWith(SITE_SOURCES['claude-artifacts'].gallery)
    fireEvent.click(within(region('ChatGPT Sites')).getByRole('button', { name: 'Manage in ChatGPT' }))
    expect(openExternal).toHaveBeenLastCalledWith(SITE_SOURCES['chatgpt-sites'].gallery)
    expect(openExternal).toHaveBeenCalledTimes(2)
  })

  it('links a row to the session that published it, by the title main gives it, and shows nothing when no session is known', () => {
    const fromBoard = { ref: { type: 'outside' as const, id: 'o1' }, title: 'Check the MSA' }
    const fromRun = { ref: { type: 'run' as const, id: 'r9' }, title: 'Outline the board deck' }
    const props = renderSites({
      sites: { sites: [artifact('a1', 'Liability table', { session: fromBoard }), artifact('a2', 'Board outline', { session: fromRun }), artifact('a3', 'Orphan')], problems: [], collections: [], collectionProblems: [] },
    })
    const liability = within(region('Claude artifacts')).getByRole('listitem', { name: 'Liability table' })
    expect(liability).toHaveTextContent('from Check the MSA')
    fireEvent.click(within(liability).getByRole('button', { name: 'from Check the MSA' }))
    expect(props.onGoTo).toHaveBeenLastCalledWith(fromBoard)
    const outline = within(region('Claude artifacts')).getByRole('listitem', { name: 'Board outline' })
    fireEvent.click(within(outline).getByRole('button', { name: 'from Outline the board deck' }))
    expect(props.onGoTo).toHaveBeenLastCalledWith(fromRun)
    const orphan = within(region('Claude artifacts')).getByRole('listitem', { name: 'Orphan' })
    expect(within(orphan).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Pin Orphan', 'Copy link to Orphan', 'Open Orphan', 'Linked work'])
  })

  it('the host filter narrows the page to that provider’s sources', () => {
    const first = renderSites({ sites: TWO_SOURCES, host: 'codex' })
    expect(sectionNames()).toEqual(['ChatGPT Sites'])
    expect(rowNames('ChatGPT Sites')).toEqual(['Pricing tiers', 'Launch FAQ'])
    first.view.unmount()

    const second = renderSites({ sites: TWO_SOURCES, host: 'claude' })
    expect(sectionNames()).toEqual(['Claude artifacts'])
    second.view.unmount()

    // A provider with no source shows no sections, and says so without claiming there are none at all.
    renderSites({ sites: TWO_SOURCES, host: 'gemini' })
    expect(sectionNames()).toEqual([])
    expect(screen.getByText('No published sites from Google.')).toBeInTheDocument()
  })

  it('Refresh asks again, a failed read shows above the sections, and a fetch spins and holds the empty line back', () => {
    const onRefresh = vi.fn(async () => {})
    const first = renderSites({ sites: TWO_SOURCES, errors: ['sites store unreadable'], onRefresh })
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toEqual(['sites store unreadable'])
    const button = screen.getByRole('button', { name: 'Refresh sites' })
    expect(button).toHaveAttribute('aria-busy', 'false')
    expect(button).toHaveAttribute('data-icon-only')
    fireEvent.click(button)
    expect(onRefresh).toHaveBeenCalledTimes(1)
    first.view.unmount()

    // While the arrival fetch runs, an empty list is not yet "nothing": no empty line until it settles.
    const fetching = renderSites({ sites: { sites: [], problems: [], collections: [], collectionProblems: [] }, fetching: true })
    expect(screen.getByRole('button', { name: 'Refresh sites' })).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('button', { name: 'Refresh sites' })).toHaveAttribute('data-icon-only')
    expect(screen.queryByText('No published sites yet.')).toBeNull()
    fetching.view.rerender(
      <OpenExternal.Provider value={vi.fn()}>
        <Sites {...fetching} fetching={false} />
      </OpenExternal.Provider>,
    )
    expect(screen.getByText('No published sites yet.')).toBeInTheDocument()
  })
})

describe('sampleSites', () => {
  it('is in main’s order, newest updated first with the unknown last, and each key and provider follow its source', () => {
    const { sites } = sampleSites(NOW)
    const times = sites.map((s) => (s.updatedAt ? Date.parse(s.updatedAt) : -Infinity))
    expect(times).toEqual([...times].sort((a, b) => b - a))
    expect(sites.at(-1)!.updatedAt).toBeNull()
    for (const s of sites) {
      expect(s.key.startsWith(`${s.source}:`)).toBe(true)
      expect(s.provider).toBe(SITE_SOURCES[s.source].provider)
    }
    expect(sites.filter((s) => s.source === 'claude-artifacts')).toHaveLength(5)
    expect(sites.filter((s) => s.source === 'chatgpt-sites')).toHaveLength(4)
  })
})

describe('the fixture bridge’s sites', () => {
  afterEach(() => vi.restoreAllMocks())

  it('refresh fetches only when forced or stale; open refuses a key it does not list', async () => {
    let at = NOW
    vi.spyOn(Date, 'now').mockImplementation(() => at)
    const bridge = createFixtureBridge({ sites: sampleSites(NOW) })
    // Never fetched, then fresh: both resolve, and the fixture's fetch changes nothing.
    await expect(bridge.sites.refresh(false)).resolves.toBeUndefined()
    at += SITES_REFRESH_AFTER_MS
    await expect(bridge.sites.refresh(true)).resolves.toBeUndefined()
    expect(await bridge.sites.list()).toEqual(sampleSites(NOW))
    await expect(bridge.sites.open('claude-artifacts:nope')).rejects.toThrow('Unknown site claude-artifacts:nope')
    await expect(bridge.sites.open(sampleSites(NOW).sites[0]!.key)).resolves.toBeUndefined()
  })
})

describe('useOrbit’s sites', () => {
  /** A fixture bridge whose change broadcasts the test sends by hand, so the hook's reads are only its own. */
  function handBroadcasts(bridge: OrbitBridge) {
    const listeners: ((e: ChangeEvent) => void)[] = []
    bridge.onChange = (cb) => {
      listeners.push(cb)
      return () => listeners.splice(listeners.indexOf(cb), 1)
    }
    return (e: ChangeEvent = { kind: 'sites' }) => act(async () => listeners.forEach((cb) => cb(e)))
  }

  it('reads only while Sites shows: once on arriving (a fetch if stale), then on each sites broadcast', async () => {
    const sites: SiteList = { sites: [artifact('a1', 'Liability table')], problems: [], collections: [], collectionProblems: [] }
    const bridge = createFixtureBridge({ sites })
    const broadcast = handBroadcasts(bridge)
    const list = vi.spyOn(bridge.sites, 'list')
    const refresh = vi.spyOn(bridge.sites, 'refresh')
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.sites).toBeNull()
    expect(list).not.toHaveBeenCalled()

    await act(() => result.current.select(SITES))
    expect(result.current.view).toEqual(SITES)
    expect(await bridge.settings.get('ui.selected')).toBe('sites')
    await waitFor(() => expect(result.current.sites).toEqual(sites))
    // Arriving reads at once, then again once its fetch answers (the list it may have changed).
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    expect(refresh.mock.calls).toEqual([[false]])
    await waitFor(() => expect(result.current.sitesFetching).toBe(false))
    const held = result.current.sites

    // A sites broadcast reads again; nothing changed, so what is held stays. Another kind reads nothing.
    await broadcast()
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3))
    expect(result.current.sites).toBe(held)
    await broadcast({ kind: 'standing' })
    expect(list).toHaveBeenCalledTimes(3)

    // Session changes (a filing, a rename, a running session's many broadcasts) read at most once per interval, and a
    // stream of them never puts the read off past it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await broadcast({ kind: 'outside' })
      for (let i = 0; i < 5; i++) {
        await act(async () => vi.advanceTimersByTime(SITES_SESSION_READ_MS / 5 - 1))
        await broadcast({ kind: 'sessions' })
      }
      expect(list).toHaveBeenCalledTimes(3)
      await act(async () => vi.advanceTimersByTime(5))
    } finally {
      vi.useRealTimers()
    }
    await waitFor(() => expect(list).toHaveBeenCalledTimes(4))

    // Refresh forces the fetch, then reads.
    await act(() => result.current.refreshSites())
    expect(refresh.mock.calls).toEqual([[false], [true]])
    expect(list).toHaveBeenCalledTimes(5)

    // Away from the tab, broadcasts read nothing; the list held stays for the next arrival.
    await act(() => result.current.select(BOARD))
    await broadcast()
    expect(list).toHaveBeenCalledTimes(5)
    expect(result.current.sites).toBe(held)
  })

  it('keeps the newer Sites list after a pre-hide read completes late', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'sites' } })
    const broadcast = handBroadcasts(bridge)
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.sites).not.toBeNull())
    await waitFor(() => expect(result.current.sitesFetching).toBe(false))
    const before = deferred<SiteList>()
    const fresh = { ...result.current.sites!, sites: [artifact('new', 'New page')] }
    vi.spyOn(bridge.sites, 'list').mockReturnValueOnce(before.promise).mockResolvedValue(fresh)
    await broadcast()
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    await broadcast()
    hidden.mockRestore()
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(result.current.sites).toEqual(fresh)
    await act(async () => before.resolve({ ...fresh, sites: [] }))
    expect(result.current.sites).toEqual(fresh)

    const late = deferred<SiteList>()
    vi.mocked(bridge.sites.list).mockReturnValueOnce(late.promise).mockRejectedValueOnce(new Error('List unavailable'))
    await broadcast()
    await broadcast()
    await act(async () => late.resolve({ ...fresh, sites: [] }))
    expect(result.current.sites).toEqual(fresh)
    expect(result.current.sitesErrors).toEqual(['List unavailable'])
  })

  it('reads nothing after a fetch that ends once the tab is left', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'sites' } })
    handBroadcasts(bridge)
    let answer!: () => void
    vi.spyOn(bridge.sites, 'refresh').mockImplementationOnce(() => new Promise<void>((resolve) => (answer = resolve)))
    const list = vi.spyOn(bridge.sites, 'list')
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(answer).toBeTypeOf('function'))
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    await act(() => result.current.select(BOARD))
    await act(async () => answer())
    await waitFor(() => expect(result.current.sitesFetching).toBe(false))
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('stays busy until the list a refresh may have changed is read, so an empty list is never claimed early', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'sites' }, sites: { sites: [], problems: [], collections: [], collectionProblems: [] } })
    handBroadcasts(bridge)
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.sites).toEqual({ sites: [], problems: [], collections: [], collectionProblems: [] }))
    await waitFor(() => expect(result.current.sitesFetching).toBe(false))
    // The forced fetch answers at once; the read after it is held.
    let release!: (list: SiteList) => void
    vi.spyOn(bridge.sites, 'list').mockImplementationOnce(() => new Promise<SiteList>((resolve) => (release = resolve)))
    let done = false
    act(() => void result.current.refreshSites().then(() => (done = true)))
    await waitFor(() => expect(result.current.sitesFetching).toBe(true))
    await waitFor(() => expect(release).toBeTypeOf('function'))
    expect(result.current.sitesFetching).toBe(true)
    const found = { sites: [artifact('a1', 'Liability table')], problems: [], collections: [], collectionProblems: [] }
    await act(async () => release(found))
    await waitFor(() => expect(done).toBe(true))
    expect(result.current.sites).toEqual(found)
    expect(result.current.sitesFetching).toBe(false)
  })

  it('keeps a read failure and a refresh failure apart, each clearing only on its own success', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'sites' } })
    const broadcast = handBroadcasts(bridge)
    const list = vi.spyOn(bridge.sites, 'list')
    const refresh = vi.spyOn(bridge.sites, 'refresh').mockRejectedValueOnce(new Error('chatgpt sites fetch failed'))
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.sitesErrors).toEqual(['chatgpt sites fetch failed']))
    list.mockRejectedValueOnce(new Error('sites store unreadable'))
    await broadcast()
    await waitFor(() => expect(result.current.sitesErrors).toEqual(['chatgpt sites fetch failed', 'sites store unreadable']))
    // A read that goes through clears only its own.
    await broadcast()
    await waitFor(() => expect(result.current.sitesErrors).toEqual(['chatgpt sites fetch failed']))
    refresh.mockResolvedValueOnce(undefined)
    await act(() => result.current.refreshSites())
    expect(result.current.sitesErrors).toEqual([])
  })
})

describe('Sites: an agent CLI that could not be checked for site collections', () => {
  it('says so under its own host filter, in place of the empty line', () => {
    const problem = { via: 'codex' as const, message: "Couldn't check Codex for site collections: codex exited (code 1)" }
    const sites = { sites: [], problems: [], collections: [], collectionProblems: [problem] }
    for (const [host, shown] of [
      [null, true],
      ['codex', true],
      ['claude', false],
    ] as const) {
      const { view } = renderSites({ sites, host })
      expect(screen.queryByText(problem.message) !== null, String(host)).toBe(shown)
      if (shown) expect(screen.queryByText(/^No published sites/)).toBeNull()
      view.unmount()
    }
  })
})

describe('the Sites tab in the app', () => {
  afterEach(() => localStorage.clear())

  it.each(['top', 'left'])('shows Sites in the breadcrumb with just refresh and host filters above the list (%s)', async layout => {
    const bridge = createFixtureBridge({ settings: { 'ui.layout': layout, 'ui.selected': 'sites' } })
    render(<App bridge={bridge} />)
    const path = await screen.findByRole('navigation', { name: 'Breadcrumb' })
    expect(within(path).getByText('Sites')).toHaveAttribute('aria-current', 'page')
    const page = within(screen.getByRole('main'))
    expect(page.getByRole('heading', { name: 'Sites', level: 1 })).toBeInTheDocument()
    expect(page.queryByRole('button', { name: /Search/ })).toBeNull()
    expect(page.queryByText('Sort by')).toBeNull()
    expect(page.queryByRole('radio', { name: /Recent|Title/ })).toBeNull()
    expect(page.getByRole('group', { name: 'Filter by host' })).toBeVisible()
    expect(page.getByRole('button', { name: 'Refresh sites' })).toHaveAttribute('data-icon-only')
    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    await waitFor(() => expect(path).not.toBeInTheDocument())
  })

  it('shares site pins with the menu and shows standard rows in pin order above the filtered lists', async () => {
    const { writeText } = mockClipboard()
    const bridge = createFixtureBridge(sampleSeed())
    const open = vi.spyOn(bridge.sites, 'open')
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Sites' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Pin Q4 launch microsite' }))
    expect(await screen.findByRole('region', { name: 'Pinned sites' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Pin Customer onboarding guide' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Pin Pricing tier comparison' }))
    const shortcuts = () => within(region('Pinned sites'))
    fireEvent.click(await shortcuts().findByRole('button', { name: 'Open Pricing tier comparison' }))
    expect(open).toHaveBeenCalledWith('chatgpt-sites:pricing-tiers')
    expect(sectionNames()[0]).toBe('Pinned sites')
    expect(rowNames('Pinned sites')).toEqual(['Q4 launch microsite', 'Pricing tier comparison'])
    expect(shortcuts().getByRole('heading', { name: 'Pinned' })).toBeVisible()
    expect(shortcuts().getByRole('button', { name: 'Manage Q4 launch microsite' })).toBeVisible()
    const pricing = shortcuts().getByRole('listitem', { name: 'Pricing tier comparison' })
    expect(pricing).toHaveTextContent('Updated')
    expect(within(pricing).getByRole('button', { name: /from Rebuild the tier comparison/ })).toBeVisible()
    fireEvent.click(within(pricing).getByRole('button', { name: 'Copy link to Pricing tier comparison' }))
    expect(writeText).toHaveBeenCalledWith('https://pricing-tiers.fieldnotes.chatgpt.site')
    const filter = within(screen.getByRole('group', { name: 'Filter by host' }))
    fireEvent.click(filter.getByRole('button', { name: 'OpenAI only' }))
    expect(shortcuts().queryByText('Q4 launch microsite')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Pins' }))
    const pin = await screen.findByRole('tab', { name: 'Q4 launch microsite' })
    fireEvent.contextMenu(pin)
    expect(screen.queryByRole('menuitem', { name: 'Move up' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unpin' }))
    await waitFor(() => expect(pin).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Pins' }))
    fireEvent.click(filter.getByRole('button', { name: 'OpenAI only' }))
    expect(screen.getByRole('button', { name: 'Pin Q4 launch microsite' })).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(shortcuts().getByRole('button', { name: 'Unpin Pricing tier comparison' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Pinned sites' })).toBeNull())
  })

  it('opens from its tab with the sample, goes to a publishing session, and the host filter shows and narrows it', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const open = vi.spyOn(bridge.sites, 'open')
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Sites' }))
    expect(await screen.findByRole('heading', { name: 'Sites' })).toBeInTheDocument()
    await waitFor(() => expect(sectionNames()).toEqual(['Fieldnotes Sites', 'Claude artifacts', 'ChatGPT Sites']))
    expect(rowNames('Claude artifacts')).toEqual([
      'Liability cap comparison',
      'Competitor onboarding teardown',
      'Q4 board deck outline',
      'Webhook handler rename checklist',
      'Team offsite agenda',
    ])
    expect(rowNames('ChatGPT Sites')).toEqual(['Pricing tier comparison', 'Docs site dark mode preview', 'Clause comparison table', 'Launch FAQ'])

    const reads = vi.spyOn(bridge.sites, 'list')
    const refresh = vi.spyOn(bridge.sites, 'refresh')

    fireEvent.click(screen.getByRole('button', { name: 'Open Pricing tier comparison' }))
    await waitFor(() => expect(open).toHaveBeenCalledWith('chatgpt-sites:pricing-tiers'))

    // The host filter shows at the Sites head's right too, and narrows it to one provider's sources.
    const filter = screen.getByRole('group', { name: 'Filter by host' })
    expect(filter).toBeVisible()
    fireEvent.click(within(filter).getByRole('button', { name: 'OpenAI only' }))
    expect(sectionNames()).toEqual(['ChatGPT Sites'])
    fireEvent.click(within(filter).getByRole('button', { name: 'OpenAI only' }))
    expect(sectionNames()).toEqual(['Fieldnotes Sites', 'Claude artifacts', 'ChatGPT Sites'])

    expect(reads).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()

    // A site collection (a site MCP) lists the caller's sites first, and changes a title through the bridge.
    expect(rowNames('Fieldnotes Sites')).toEqual(['Renewal pricing one-pager', 'Q4 launch microsite', 'Customer onboarding guide'])
    const changeTitle = vi.spyOn(bridge.sites, 'changeTitle')
    const pricing = within(region('Fieldnotes Sites')).getByRole('listitem', { name: 'Q4 launch microsite' })
    const manage = within(pricing).getByRole('button', { name: 'Manage Q4 launch microsite' })
    expect(manage).toHaveTextContent('Manage')
    expect(within(pricing).getByRole('button', { name: 'Copy link to Q4 launch microsite' })).toHaveTextContent('Copy link')
    expect(within(pricing).getByRole('button', { name: 'Open Q4 launch microsite' })).toHaveTextContent('Open')
    fireEvent.click(manage)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Change title' }))
    const field = within(pricing).getByRole('textbox', { name: 'Title of Q4 launch microsite' })
    fireEvent.change(field, { target: { value: 'Q4 launch site' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(changeTitle).toHaveBeenCalledWith('mcp:claude:claude.ai Fieldnotes Sites:staff', 'fs3', 'Q4 launch site', 'mcp-server:fieldnotes:staff'))
    await waitFor(() => expect(rowNames('Fieldnotes Sites')).toEqual(['Q4 launch site', 'Renewal pricing one-pager', 'Customer onboarding guide']))

    // A board session's title links to it; the session opens in Orbit.
    const row = within(region('Claude artifacts')).getByRole('listitem', { name: 'Webhook handler rename checklist' })
    fireEvent.click(within(row).getByRole('button', { name: 'from Rename the billing webhook handlers' }))
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('session:run:l1'))
  })

  it('a site published from a run Orbit drives opens that run’s thread', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Sites' }))
    await waitFor(() => expect(rowNames('Claude artifacts')).toContain('Q4 board deck outline'))
    const row = within(region('Claude artifacts')).getByRole('listitem', { name: 'Q4 board deck outline' })
    fireEvent.click(within(row).getByRole('button', { name: 'from Draft the Q4 board deck narrative' }))
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('session:run:d1'))
    await waitFor(() => expect(document.querySelector('nav[aria-label="Breadcrumb"] [aria-current="page"]')).toHaveTextContent('Draft the Q4 board deck narrative'))
  })
})
