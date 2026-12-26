import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { deferred } from '../deferred'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import * as siteOrder from '../../src/renderer/sites/siteOrder'
import { Sites } from '../../src/renderer/sites/Sites'
import type { SitesProps } from '../../src/renderer/sites/Sites'
import { useOrbit } from '../../src/renderer/state/useOrbit'
import { SITES } from '../../src/renderer/views'
import type { CollectionSite, SiteCollection } from '../../src/shared/siteCollections'
import { EMPTY_SITE_LAYOUT, type SiteLayout } from '../../src/shared/siteGroups'
import type { Site, SiteList } from '../../src/shared/sites'
import type { OrbitBridge, Provider } from '../../src/shared/types'
import { dt } from './helpers'

const NOW = Date.parse('2026-12-07T15:00:00')
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString()

const artifact = (id: string, title: string, min: number): Site => ({
  key: `claude-artifacts:${id}`,
  source: 'claude-artifacts',
  provider: 'claude',
  title,
  url: `https://claude.ai/artifact/${id}`,
  updatedAt: ago(min),
  session: null,
})
const chatgpt = (slug: string, title: string, min: number): Site => ({
  key: `chatgpt-sites:${slug}`,
  source: 'chatgpt-sites',
  provider: 'codex',
  title,
  url: `https://${slug}.team.chatgpt.site`,
  updatedAt: ago(min),
  session: null,
})
const COLLECTION_KEY = 'mcp:claude:acme:staff'
const teamSite = (id: string, title: string, min: number): CollectionSite => ({
  key: `${COLLECTION_KEY}:${id}`,
  id,
  title,
  url: `https://${id}.sites.example.test/`,
  updatedAt: ago(min),
  name: id,
  mine: true,
  owner: null,
})
/** What a group holds an Acme site by: its collection's identity, the same whichever CLI reads it. */
const ACME_GROUP_KEY = 'mcp-server:acme:staff'
const ACME: SiteCollection = {
  key: COLLECTION_KEY,
  identity: ACME_GROUP_KEY,
  label: 'Acme Sites',
  via: 'claude',
  sites: [teamSite('plan', 'Launch plan', 3), teamSite('notes', 'Team notes', 90)],
  error: null,
  readAt: ago(1),
  hasMine: false,
  canChangeTitle: true,
  canChangeAddress: true,
  addressBreaksLinks: false,
}

const SITE_LIST: SiteList = {
  sites: [chatgpt('pricing', 'Pricing tiers', 5), artifact('a1', 'Liability table', 10), artifact('a2', 'Offsite agenda', 60)],
  problems: [],
  collections: [ACME],
  collectionProblems: [],
}

/**
 * The Sites page on the fixture bridge, its layout read again on each 'siteGroups' change as useOrbit reads it, so a drop
 * goes through the bridge's rules and back onto the page.
 */
type Handlers = {
  host?: Provider | null
  onChangeTitle?: SitesProps['onChangeTitle']
  onChangeAddress?: SitesProps['onChangeAddress']
  sites?: SiteList
  focus?: SitesProps['focus']
}

function Harness({ bridge, host = null, onChangeTitle, onChangeAddress, sites = SITE_LIST, focus = null }: { bridge: OrbitBridge } & Handlers) {
  // Null until read, as useOrbit holds it: nothing lists before the groups are known.
  const [layout, setLayout] = useState<SiteLayout | null>(null)
  useEffect(() => {
    const read = () => void bridge.sites.layout().then(setLayout)
    read()
    return bridge.onChange((e) => e.kind === 'siteGroups' && read())
  }, [bridge])
  return (
    <Sites
      sites={sites}
      errors={[]}
      host={host}
      onHost={() => {}}
      now={NOW}
      fetching={false}
      onRefresh={vi.fn(async () => {})}
      onOpen={vi.fn(async () => {})}
      onGoTo={vi.fn()}
      onChangeTitle={onChangeTitle ?? vi.fn(async () => {})}
      onChangeAddress={onChangeAddress ?? vi.fn(async () => {})}
      layout={layout}
      groups={bridge.sites}
      focus={focus}
    />
  )
}

const region = (name: string) => screen.getByRole('region', { name })
const sectionNames = () => screen.queryAllByRole('region').map((r) => r.getAttribute('aria-label'))
const rowNames = (name: string) =>
  within(region(name))
    .queryAllByRole('listitem')
    .filter((li) => li.hasAttribute('aria-label'))
    .map((li) => li.getAttribute('aria-label'))
const row = (title: string) => screen.getAllByRole('listitem').find((li) => li.getAttribute('aria-label') === title)!

async function dragOnto(from: HTMLElement, to: HTMLElement) {
  const dataTransfer = dt()
  fireEvent.dragStart(from, { dataTransfer })
  fireEvent.dragOver(to, { dataTransfer })
  await act(async () => fireEvent.drop(to, { dataTransfer }))
  fireEvent.dragEnd(from, { dataTransfer })
}

/** Renders the page on a fixture bridge seeded with `seed`; `prepare` sees the bridge first (spies set before the page takes its methods). */
async function renderHarness(seed: SiteLayout = EMPTY_SITE_LAYOUT, props: Handlers = {}, prepare?: (bridge: OrbitBridge) => void) {
  const bridge = createFixtureBridge({ sites: props.sites ?? SITE_LIST, siteLayout: seed })
  prepare?.(bridge)
  render(<Harness bridge={bridge} {...props} />)
  // The layout is read once the page is in: a seeded group shows first.
  await waitFor(() => expect(sectionNames()[0]).toBe(seed.groups[0]?.label ?? 'Acme Sites'))
  return bridge
}

const GROUPED: SiteLayout = {
  groups: [{ id: 'g1', label: 'Launch' }],
  groupOf: { 'claude-artifacts:a1': 'g1', [`${ACME_GROUP_KEY}:plan`]: 'g1' },
}

describe('Site groups', () => {
  it('pins grouped sites and collection rows with opaque IDs without changing the group', async () => {
    const sites = { ...SITE_LIST, collections: [{ ...ACME, sites: [...ACME.sites, teamSite('v1\ndocs', 'Reference', 2)] }] }
    const bridge = await renderHarness(GROUPED, { sites })
    fireEvent.click(screen.getByRole('button', { name: 'Pin Launch plan' }))
    const pins = within(await screen.findByRole('region', { name: 'Pinned sites' }))
    expect(pins.getByRole('button', { name: 'Open Launch plan' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Pin Reference' }))
    await pins.findByRole('button', { name: 'Open Reference' })
    expect(pins.getByRole('listitem', { name: 'Reference' })).not.toHaveAttribute('draggable')
    expect((await bridge.sites.pins()).map(p => p.key)).toEqual([`${COLLECTION_KEY}:plan`, `${COLLECTION_KEY}:v1\ndocs`])
    expect(rowNames('Launch')).toEqual(['Launch plan', 'Liability table'])
    fireEvent.click(within(region('Launch')).getByRole('button', { name: 'Unpin Launch plan' }))
    await waitFor(() => expect(pins.queryByRole('button', { name: 'Open Launch plan' })).toBeNull())
    expect((await bridge.sites.layout()).groupOf).toEqual(GROUPED.groupOf)
  })

  it.each([true, false])('keeps one title save and reports a failure after unpinning (original visible: %s)', async visible => {
    let fail!: (err: Error) => void
    const onChangeTitle = vi.fn(() => new Promise<void>((_, reject) => { fail = reject }))
    const acme = { ...ACME, hasMine: true, sites: [{ ...ACME.sites[0]!, mine: false }, ACME.sites[1]!] }
    await renderHarness(EMPTY_SITE_LAYOUT, { onChangeTitle, sites: { ...SITE_LIST, collections: [acme] } })
    fireEvent.click(screen.getByRole('radio', { name: 'Everyone' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin Launch plan' }))
    const pins = within(await screen.findByRole('region', { name: 'Pinned sites' }))
    fireEvent.click(pins.getByRole('button', { name: 'Manage Launch plan' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Change title' }))
    const field = pins.getByRole('textbox', { name: 'Title of Launch plan' })
    fireEvent.change(field, { target: { value: 'Revised plan' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(screen.getAllByRole('status', { name: 'Saving Launch plan' })).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Manage Launch plan' })).toBeNull()
    expect(onChangeTitle).toHaveBeenCalledTimes(1)
    if (!visible) fireEvent.click(screen.getByRole('radio', { name: 'Mine' }))
    fireEvent.click(pins.getByRole('button', { name: 'Unpin Launch plan' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Pinned sites' })).toBeNull())
    fail(new Error('Title refused'))
    if (visible) expect(await within(region('Acme Sites')).findByRole('alert')).toHaveTextContent('Title refused')
    else {
      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent(/Launch plan.*Title refused/)
      fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss' }))
      expect(alert).not.toBeInTheDocument()
    }
  })

  it('keeps each failed save visible until dismissed when both sites are hidden', async () => {
    const saves = [deferred(), deferred()]
    const onChangeTitle = vi.fn().mockReturnValueOnce(saves[0]!.promise).mockReturnValueOnce(saves[1]!.promise)
    const acme = { ...ACME, hasMine: true, sites: ACME.sites.map(site => ({ ...site, mine: false })) }
    await renderHarness(EMPTY_SITE_LAYOUT, { onChangeTitle, sites: { ...SITE_LIST, collections: [acme] } })
    fireEvent.click(screen.getByRole('radio', { name: 'Everyone' }))
    for (const { title } of acme.sites) {
      fireEvent.click(screen.getByRole('button', { name: 'Manage ' + title }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Change title' }))
      const field = screen.getByRole('textbox', { name: 'Title of ' + title })
      fireEvent.change(field, { target: { value: title + ' revised' } })
      fireEvent.keyDown(field, { key: 'Enter' })
    }
    fireEvent.click(screen.getByRole('radio', { name: 'Mine' }))
    await act(async () => saves.forEach(save => save.reject(new Error('Refused'))))
    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(2)
    expect(alerts[0]).toHaveTextContent(/Launch plan.*Refused/)
    fireEvent.click(within(alerts[0]!).getByRole('button', { name: 'Dismiss' }))
    expect(screen.getByRole('alert')).toHaveTextContent(/Team notes.*Refused/)
  })

  it('keeps a pin but drops its title draft when the collection changes sign-in', async () => {
    const bridge = createFixtureBridge({ sites: SITE_LIST })
    const onChangeTitle = vi.fn(async () => {})
    const { rerender } = render(<Harness bridge={bridge} onChangeTitle={onChangeTitle} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Pin Launch plan' }))
    const pins = within(await screen.findByRole('region', { name: 'Pinned sites' }))
    fireEvent.click(pins.getByRole('button', { name: 'Manage Launch plan' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Change title' }))
    fireEvent.change(pins.getByRole('textbox'), { target: { value: 'Unsaved' } })
    const key = ACME.key.replace('claude', 'codex')
    const collection = { ...ACME, key, via: 'codex' as const, sites: ACME.sites.map(site => ({ ...site, key: `${key}:${site.id}` })) }
    rerender(<Harness bridge={bridge} onChangeTitle={onChangeTitle} sites={{ ...SITE_LIST, collections: [collection] }} />)
    expect(pins.queryByRole('textbox')).toBeNull()
    expect(pins.getByRole('button', { name: 'Manage Launch plan' })).toBeVisible()
    expect(onChangeTitle).not.toHaveBeenCalled()
  })

  it('groups two pinned rows without changing their pin order', async () => {
    const bridge = await renderHarness()
    fireEvent.click(screen.getByRole('button', { name: 'Pin Launch plan' }))
    const pins = within(await screen.findByRole('region', { name: 'Pinned sites' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin Pricing tiers' }))
    const pricing = await pins.findByRole('listitem', { name: 'Pricing tiers' })
    await dragOnto(pricing, pins.getByRole('listitem', { name: 'Launch plan' }))
    await waitFor(() => expect(rowNames('New group')).toEqual(['Launch plan', 'Pricing tiers']))
    expect(rowNames('Pinned sites')).toEqual(['Launch plan', 'Pricing tiers'])
    expect((await bridge.sites.layout()).groups).toHaveLength(1)
  })

  it('keeps group ordering and the search target when another site is pinned', async () => {
    const bridge = createFixtureBridge({ sites: SITE_LIST, siteLayout: { ...GROUPED, pinned: ['claude-artifacts:a2'] }, settings: { 'ui.selected': 'sites' } })
    const compare = vi.spyOn(siteOrder, 'newestMemberFirst')
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Pinned sites' })
    expect(compare).toHaveBeenCalled()
    compare.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Pin Launch plan' }))
    const copy = await within(region('Pinned sites')).findByRole('listitem', { name: 'Launch plan' })
    expect(copy).not.toHaveAttribute('data-land-key')
    expect(within(region('Launch')).getByRole('listitem', { name: 'Launch plan' })).toHaveAttribute('data-land-key', ACME.sites[0]!.key)
    expect(compare).not.toHaveBeenCalled()
    compare.mockRestore()
  })

  it('keeps each section newest first and does not re-sort groups during a drag', async () => {
    const sites = {
      ...SITE_LIST,
      sites: [...SITE_LIST.sites, artifact('a3', 'Agenda', 120)],
      collections: [{ ...ACME, sites: [teamSite('plan', 'Project plan', 3), teamSite('notes', 'Team notes', 90), teamSite('access', 'Access', 120)] }],
    }
    const compare = vi.spyOn(siteOrder, 'newestMemberFirst')
    await renderHarness(GROUPED, { sites })
    const order = () => ['Launch', 'Acme Sites', 'Claude artifacts'].map(rowNames)
    const recent = [['Project plan', 'Liability table'], ['Team notes', 'Access'], ['Offsite agenda', 'Agenda']]
    expect(order()).toEqual(recent)
    // Only mixed groups need sorting. Sources and collections arrive in recent order.
    const pairs = compare.mock.calls.map(([a, b]) => [a.site.title, b.site.title].sort())
    expect(new Set(pairs.map(pair => pair.join('|')))).toEqual(new Set(['Liability table|Project plan']))
    compare.mockClear()
    const dataTransfer = dt()
    fireEvent.dragStart(row('Access'), { dataTransfer })
    fireEvent.dragOver(row('Agenda'), { dataTransfer })
    expect(row('Agenda').className).toContain('dropOn')
    fireEvent.dragEnd(row('Access'), { dataTransfer })
    expect(compare).not.toHaveBeenCalled()
    compare.mockRestore()
    expect(order()).toEqual(recent)
  })

  it('drops a site on another in no group to make a group of the two, first on the page, its name open for typing', async () => {
    const bridge = await renderHarness()
    expect(sectionNames()).toEqual(['Acme Sites', 'Claude artifacts', 'ChatGPT Sites'])
    await dragOnto(row('Pricing tiers'), row('Liability table'))

    await waitFor(() => expect(sectionNames()).toEqual(['New group', 'Acme Sites', 'Claude artifacts', 'ChatGPT Sites']))
    // Newest first, across sources; each left its own section. ChatGPT Sites, every site of it grouped, keeps its head
    // and its Manage link, and says why it lists nothing.
    expect(rowNames('New group')).toEqual(['Pricing tiers', 'Liability table'])
    expect(rowNames('Claude artifacts')).toEqual(['Offsite agenda'])
    expect(rowNames('ChatGPT Sites')).toEqual([])
    expect(within(region('ChatGPT Sites')).getByText('Every site here is in a group')).toBeInTheDocument()
    expect(within(region('ChatGPT Sites')).getByRole('button', { name: 'Manage in ChatGPT' })).toBeInTheDocument()
    const name = screen.getByRole('textbox', { name: 'Group name' })
    expect(name).toHaveFocus()
    expect(name).toHaveValue('New group')

    fireEvent.change(name, { target: { value: 'Pricing work' } })
    fireEvent.keyDown(name, { key: 'Enter' })
    await waitFor(() => expect(sectionNames()[0]).toBe('Pricing work'))
    expect(await bridge.sites.layout()).toEqual({
      groups: [{ id: expect.any(String), label: 'Pricing work' }],
      groupOf: { 'chatgpt-sites:pricing': expect.any(String), 'claude-artifacts:a1': expect.any(String) },
    })
  })

  it('lists a group’s collection site with its own actions, and its count beside its name', async () => {
    const onChangeTitle = vi.fn(async () => {})
    await renderHarness(GROUPED, { onChangeTitle })
    expect(sectionNames()).toEqual(['Launch', 'Acme Sites', 'Claude artifacts', 'ChatGPT Sites'])
    expect(rowNames('Launch')).toEqual(['Launch plan', 'Liability table'])
    expect(within(region('Launch')).getByText('2')).toBeInTheDocument()
    // The collection keeps only the site in no group.
    expect(rowNames('Acme Sites')).toEqual(['Team notes'])

    fireEvent.click(within(row('Launch plan')).getByRole('button', { name: 'Manage Launch plan' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Change title' }))
    const title = within(row('Launch plan')).getByRole('textbox', { name: 'Title of Launch plan' })
    fireEvent.change(title, { target: { value: 'Launch plan v2' } })
    fireEvent.keyDown(title, { key: 'Enter' })
    await waitFor(() => expect(onChangeTitle).toHaveBeenCalledWith(COLLECTION_KEY, 'plan', 'Launch plan v2', 'mcp-server:acme:staff'))
  })

  it.each(['Launch', 'Pinned sites'])('returns to the Copy link in %s after editing a pinned group member there', async section => {
    const onChangeAddress = vi.fn(async () => {})
    await renderHarness(GROUPED, { onChangeAddress })
    fireEvent.click(screen.getByRole('button', { name: 'Pin Launch plan' }))
    await screen.findByRole('region', { name: 'Pinned sites' })
    const target = within(region(section))
    fireEvent.click(target.getByRole('button', { name: 'Manage Launch plan' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Change address' }))
    const dialog = await screen.findByRole('dialog')
    const field = within(dialog).getByRole('textbox')
    expect(field).toHaveValue('plan')
    fireEvent.change(field, { target: { value: 'plan-v2' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /change address/i }))
    await waitFor(() => expect(onChangeAddress).toHaveBeenCalledWith(COLLECTION_KEY, 'plan', 'plan-v2', false, 'mcp-server:acme:staff'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(target.getByRole('button', { name: 'Copy link to Launch plan' })).toHaveFocus())
  })

  it('drops a site on a group to join it, and a grouped site on another section to take it out', async () => {
    const bridge = await renderHarness(GROUPED)
    await dragOnto(row('Offsite agenda'), region('Launch'))
    await waitFor(() => expect(rowNames('Launch')).toEqual(['Launch plan', 'Liability table', 'Offsite agenda']))
    expect(rowNames('Claude artifacts')).toEqual([])

    await dragOnto(row('Liability table'), region('ChatGPT Sites'))
    await waitFor(() => expect(rowNames('Launch')).toEqual(['Launch plan', 'Offsite agenda']))
    // Back in its own section, wherever it was dropped.
    expect(rowNames('Claude artifacts')).toEqual(['Liability table'])
    expect((await bridge.sites.layout()).groupOf).toEqual({ [`${ACME_GROUP_KEY}:plan`]: 'g1', 'claude-artifacts:a2': 'g1' })
  })

  it('dissolves a group left with one site, and from its More menu', async () => {
    const bridge = await renderHarness(GROUPED)
    await dragOnto(row('Liability table'), region('Claude artifacts'))
    await waitFor(() => expect(sectionNames()).toEqual(['Acme Sites', 'Claude artifacts', 'ChatGPT Sites']))
    expect(rowNames('Acme Sites')).toEqual(['Launch plan', 'Team notes'])
    expect(await bridge.sites.layout()).toEqual(EMPTY_SITE_LAYOUT)

    await dragOnto(row('Team notes'), row('Launch plan'))
    await waitFor(() => expect(sectionNames()[0]).toBe('New group'))
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Group name' }), { key: 'Escape' })
    fireEvent.click(within(region('New group')).getByRole('button', { name: 'More actions for New group' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Dissolve' }))
    await waitFor(() => expect(sectionNames()).toEqual(['Acme Sites', 'Claude artifacts', 'ChatGPT Sites']))
    expect(rowNames('Acme Sites')).toEqual(['Launch plan', 'Team notes'])
  })

  it('refuses a drop that changes nothing: a site on itself, on its own group, or one in no group on a section', async () => {
    const bridge = await renderHarness(GROUPED)
    const join = vi.spyOn(bridge.sites, 'join')
    const group = vi.spyOn(bridge.sites, 'group')
    const leave = vi.spyOn(bridge.sites, 'leave')
    const lit = (from: HTMLElement, to: HTMLElement) => {
      const dataTransfer = dt()
      fireEvent.dragStart(from, { dataTransfer })
      fireEvent.dragOver(to, { dataTransfer })
      const on = to.className.includes('drop')
      fireEvent.drop(to, { dataTransfer })
      fireEvent.dragEnd(from, { dataTransfer })
      return on
    }
    expect(lit(row('Offsite agenda'), row('Offsite agenda'))).toBe(false)
    expect(lit(row('Liability table'), region('Launch'))).toBe(false)
    expect(lit(row('Offsite agenda'), region('ChatGPT Sites'))).toBe(false)
    // A drag that is not a site's (a file from Finder) is never taken.
    fireEvent.dragOver(region('Launch'), { dataTransfer: dt(['Files']) })
    expect(region('Launch').className).not.toContain('drop')
    expect(lit(row('Offsite agenda'), region('Launch'))).toBe(true)
    await waitFor(() => expect(join).toHaveBeenCalledTimes(1))
    expect(group).not.toHaveBeenCalled()
    expect(leave).not.toHaveBeenCalled()
  })

  it('takes one site out of its group from its row, back into its own section', async () => {
    const layout: SiteLayout = { groups: [{ id: 'g1', label: 'Pricing' }], groupOf: { 'chatgpt-sites:pricing': 'g1', 'claude-artifacts:a1': 'g1', [`${ACME_GROUP_KEY}:plan`]: 'g1' } }
    await renderHarness(layout)
    expect(rowNames('ChatGPT Sites')).toEqual([])
    fireEvent.click(within(row('Pricing tiers')).getByRole('button', { name: 'Remove Pricing tiers from group' }))
    await waitFor(() => expect(rowNames('ChatGPT Sites')).toEqual(['Pricing tiers']))
    expect(within(region('ChatGPT Sites')).queryByText('Every site here is in a group')).not.toBeInTheDocument()
    expect(rowNames('Pricing')).toEqual(['Launch plan', 'Liability table'])
    // A collection site leaves from its More menu.
    fireEvent.click(within(row('Launch plan')).getByRole('button', { name: 'Manage Launch plan' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from group' }))
    await waitFor(() => expect(sectionNames()).toEqual(['Acme Sites', 'Claude artifacts', 'ChatGPT Sites']))
    // Rows in no group offer no such action.
    expect(screen.queryByRole('button', { name: /from group$/ })).not.toBeInTheDocument()
  })

  it('does not drag a collection row while its title field is open, so a drag there selects text', async () => {
    await renderHarness(GROUPED)
    expect(row('Team notes')).toHaveAttribute('draggable', 'true')
    fireEvent.click(within(row('Team notes')).getByRole('button', { name: 'Manage Team notes' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Change title' }))
    expect(within(row('Team notes')).getByRole('textbox', { name: 'Title of Team notes' })).toBeInTheDocument()
    expect(row('Team notes')).not.toHaveAttribute('draggable')
  })

  it('shows a group with only one of its sites listed as none: that site lists in its own section', async () => {
    // b-gone was deleted at its provider and no longer lists.
    await renderHarness({ groups: [{ id: 'g1', label: 'Launch' }, { id: 'g2', label: 'Ghost' }], groupOf: { ...GROUPED.groupOf, 'claude-artifacts:a2': 'g2', 'claude-artifacts:b-gone': 'g2' } })
    expect(sectionNames()).toEqual(['Launch', 'Acme Sites', 'Claude artifacts', 'ChatGPT Sites'])
    expect(rowNames('Claude artifacts')).toEqual(['Offsite agenda'])
    expect(within(row('Offsite agenda')).queryByRole('button', { name: /from group$/ })).not.toBeInTheDocument()
  })

  it('lists nothing until the groups are read, so a grouped site never shows in its own section first', () => {
    render(
      <Sites
        sites={SITE_LIST}
        errors={[]}
        host={null}
        onHost={() => {}}
        now={NOW}
        fetching={false}
        onRefresh={vi.fn(async () => {})}
        onOpen={vi.fn(async () => {})}
        onGoTo={vi.fn()}
        onChangeTitle={vi.fn(async () => {})}
        onChangeAddress={vi.fn(async () => {})}
        layout={null}
        groups={createFixtureBridge().sites}
      />,
    )
    expect(sectionNames()).toEqual([])
    expect(screen.queryByText('No published sites yet.')).not.toBeInTheDocument()
  })

  it('narrows a group by the host filter, and hides one with no site showing', async () => {
    const layout: SiteLayout = { groups: [{ id: 'g1', label: 'Launch' }, { id: 'g2', label: 'Pricing' }], groupOf: { 'claude-artifacts:a1': 'g1', 'chatgpt-sites:pricing': 'g1', 'claude-artifacts:a2': 'g2', [`${ACME_GROUP_KEY}:notes`]: 'g2' } }
    await renderHarness(layout, { host: 'codex' })
    expect(sectionNames()).toEqual(['Launch', 'ChatGPT Sites'])
    expect(rowNames('Launch')).toEqual(['Pricing tiers'])
  })

  it('shows why a drop failed under the page’s head', async () => {
    const bridge = await renderHarness()
    vi.spyOn(bridge.sites, 'group').mockRejectedValueOnce(new Error('Invalid group label'))
    await dragOnto(row('Pricing tiers'), row('Liability table'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid group label')
    expect(sectionNames()).toEqual(['Acme Sites', 'Claude artifacts', 'ChatGPT Sites'])
  })

  it('keeps a collection site in its group when the other CLI takes its collection over (a new key, the same identity)', async () => {
    const viaCodex: SiteCollection = {
      ...ACME,
      key: 'mcp:codex:acme-in-codex:staff',
      via: 'codex',
      sites: ACME.sites.map((s) => ({ ...s, key: `mcp:codex:acme-in-codex:staff:${s.id}` })),
    }
    await renderHarness(GROUPED, { sites: { ...SITE_LIST, collections: [viaCodex] } })
    expect(rowNames('Launch')).toEqual(['Launch plan', 'Liability table'])
    expect(rowNames('Acme Sites')).toEqual(['Team notes'])
  })

  it('a site dropped on a grouped row joins that row’s group; a grouped site dropped on a site in no group makes a new group', async () => {
    const bridge = await renderHarness(GROUPED)
    await dragOnto(row('Offsite agenda'), row('Liability table'))
    await waitFor(() => expect(rowNames('Launch')).toEqual(['Launch plan', 'Liability table', 'Offsite agenda']))
    expect(sectionNames().filter((n) => n === 'New group')).toEqual([])

    await dragOnto(row('Launch plan'), row('Team notes'))
    await waitFor(() => expect(sectionNames()[1]).toBe('New group'))
    expect(rowNames('New group')).toEqual(['Launch plan', 'Team notes'])
    expect(rowNames('Launch')).toEqual(['Liability table', 'Offsite agenda'])
    const layout = await bridge.sites.layout()
    expect(layout.groupOf[`${ACME_GROUP_KEY}:plan`]).toBe(layout.groupOf[`${ACME_GROUP_KEY}:notes`])
    expect(layout.groupOf[`${ACME_GROUP_KEY}:plan`]).not.toBe('g1')
  })

  it('a new group’s name field: Escape keeps its label and saves nothing, though text was typed', async () => {
    const bridge = await renderHarness()
    const rename = vi.spyOn(bridge.sites, 'renameGroup')
    await dragOnto(row('Pricing tiers'), row('Liability table'))
    const name = await screen.findByRole('textbox', { name: 'Group name' })
    fireEvent.change(name, { target: { value: 'Not this' } })
    fireEvent.keyDown(name, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Group name' })).not.toBeInTheDocument())
    expect(sectionNames()[0]).toBe('New group')
    expect(rename).not.toHaveBeenCalled()
  })

  it('renames a group from its name and from More > Rename', async () => {
    await renderHarness(GROUPED)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Launch' }))
    const name = screen.getByRole('textbox', { name: 'Group name' })
    expect(name).toHaveValue('Launch')
    fireEvent.change(name, { target: { value: 'Launch week' } })
    fireEvent.keyDown(name, { key: 'Enter' })
    await waitFor(() => expect(sectionNames()[0]).toBe('Launch week'))

    fireEvent.click(within(region('Launch week')).getByRole('button', { name: 'More actions for Launch week' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const again = screen.getByRole('textbox', { name: 'Group name' })
    fireEvent.change(again, { target: { value: 'Launch day' } })
    fireEvent.keyDown(again, { key: 'Enter' })
    await waitFor(() => expect(sectionNames()[0]).toBe('Launch day'))
  })

  it('shows why a rename, a dissolve or a Remove from group failed, where it was asked', async () => {
    await renderHarness(GROUPED, {}, (bridge) => {
      vi.spyOn(bridge.sites, 'renameGroup').mockRejectedValueOnce(new Error('Rename refused'))
      vi.spyOn(bridge.sites, 'ungroup').mockRejectedValueOnce(new Error('Dissolve refused'))
      vi.spyOn(bridge.sites, 'leave').mockRejectedValueOnce(new Error('Leave refused'))
    })

    fireEvent.click(screen.getByRole('button', { name: 'Rename Launch' }))
    const name = screen.getByRole('textbox', { name: 'Group name' })
    fireEvent.change(name, { target: { value: 'Launch week' } })
    fireEvent.keyDown(name, { key: 'Enter' })
    expect(await within(region('Launch')).findByRole('alert')).toHaveTextContent('Rename refused')

    fireEvent.click(within(region('Launch')).getByRole('button', { name: 'More actions for Launch' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Dissolve' }))
    await waitFor(() => expect(within(region('Launch')).getByRole('alert')).toHaveTextContent('Dissolve refused'))

    fireEvent.click(within(row('Liability table')).getByRole('button', { name: 'Remove Liability table from group' }))
    expect(await within(row('Liability table')).findByRole('alert')).toHaveTextContent('Leave refused')
    expect(rowNames('Launch')).toEqual(['Launch plan', 'Liability table'])
  })

  it('lands on a grouped site in its group, and a collection hiding it under Mine does not switch to Everyone for it', async () => {
    const acme: SiteCollection = { ...ACME, hasMine: true, sites: [{ ...teamSite('plan', 'Launch plan', 3), mine: false, owner: 'Dana' }, teamSite('notes', 'Team notes', 90)] }
    await renderHarness(GROUPED, { sites: { ...SITE_LIST, collections: [acme] }, focus: { key: `${COLLECTION_KEY}:plan` } })
    await waitFor(() => expect(row('Launch plan')).toHaveAttribute('data-flash'))
    expect(within(screen.getByRole('list', { name: 'Sites in Launch' })).getByRole('listitem', { name: 'Launch plan' })).toBe(row('Launch plan'))
    expect(within(region('Acme Sites')).getByRole('radio', { name: 'Mine' })).toHaveAttribute('aria-checked', 'true')
  })

  it('lists the sites without groups, and offers no drag or drop, while the groups cannot be read', () => {
    render(
      <Sites
        sites={SITE_LIST}
        errors={['database is locked']}
        host={null}
        onHost={() => {}}
        now={NOW}
        fetching={false}
        onRefresh={vi.fn(async () => {})}
        onOpen={vi.fn(async () => {})}
        onGoTo={vi.fn()}
        onChangeTitle={vi.fn(async () => {})}
        onChangeAddress={vi.fn(async () => {})}
        layout={null}
        groupsUnreadable
        groups={createFixtureBridge().sites}
      />,
    )
    expect(sectionNames()).toEqual(['Acme Sites', 'Claude artifacts', 'ChatGPT Sites'])
    expect(screen.getAllByRole('listitem').filter((li) => li.hasAttribute('draggable'))).toEqual([])
    expect(screen.getByRole('alert')).toHaveTextContent('database is locked')
  })
})

describe('useOrbit site layout', () => {
  it('keeps a failed groups read’s error apart from the list’s, the groups unknown until Refresh reads them again', async () => {
    const bridge = createFixtureBridge({ sites: SITE_LIST, siteLayout: GROUPED, settings: { 'ui.selected': 'sites' } })
    vi.spyOn(bridge.sites, 'layout').mockRejectedValueOnce(new Error('database is locked'))
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.sitesErrors).toEqual(['database is locked']))
    await waitFor(() => expect(result.current.sitesFetching).toBe(false))
    // The sites still list (they were read), without groups and with nothing to drag, beside why.
    expect(result.current.sites).not.toBeNull()
    expect(result.current.siteLayout).toBeNull()
    expect(result.current.siteGroupsUnreadable).toBe(true)
    await act(() => result.current.refreshSites())
    expect(result.current.sitesErrors).toEqual([])
    expect(result.current.siteLayout).toEqual(GROUPED)
    expect(result.current.siteGroupsUnreadable).toBe(false)
  })

  it('Refresh reads the groups at once, never waiting on a provider refresh still running', async () => {
    const bridge = createFixtureBridge({ sites: SITE_LIST, siteLayout: GROUPED, settings: { 'ui.selected': 'sites' } })
    vi.spyOn(bridge.sites, 'layout').mockRejectedValueOnce(new Error('database is locked'))
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.siteGroupsUnreadable).toBe(true))
    await waitFor(() => expect(result.current.sitesFetching).toBe(false))
    vi.spyOn(bridge.sites, 'refresh').mockReturnValueOnce(new Promise(() => {}))
    act(() => void result.current.refreshSites())
    await waitFor(() => expect(result.current.siteLayout).toEqual(GROUPED))
    expect(result.current.sitesFetching).toBe(true)
  })

  it('keeps the groups last read when a later read fails, and says why', async () => {
    const bridge = createFixtureBridge({ sites: SITE_LIST, siteLayout: GROUPED, settings: { 'ui.selected': 'sites' } })
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.siteLayout).toEqual(GROUPED))
    vi.spyOn(bridge.sites, 'layout').mockRejectedValueOnce(new Error('database is locked'))
    await act(() => result.current.refreshSites())
    expect(result.current.sitesErrors).toEqual(['database is locked'])
    expect(result.current.siteLayout).toEqual(GROUPED)
    expect(result.current.siteGroupsUnreadable).toBe(false)
  })

  it('reads the groups on arriving at the Sites tab, and again on each group change without rereading the list', async () => {
    const bridge = createFixtureBridge({ sites: SITE_LIST, siteLayout: GROUPED })
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.siteLayout).toBeNull()
    await act(() => result.current.select(SITES))
    await waitFor(() => expect(result.current.siteLayout).toEqual(GROUPED))
    const list = vi.spyOn(bridge.sites, 'list')
    const layout = result.current.siteLayout!
    await act(() => result.current.siteGroups.pin('claude-artifacts:a1', true))
    expect(result.current.siteLayout?.groups).toBe(layout.groups)
    expect(result.current.siteLayout?.groupOf).toBe(layout.groupOf)
    const pins = result.current.siteLayout?.pinned
    expect(pins).toEqual(['claude-artifacts:a1'])
    await act(() => result.current.siteGroups.renameGroup('g1', 'Docs'))
    expect(result.current.siteLayout?.pinned).toBe(pins)
    await act(() => result.current.siteGroups.pin('claude-artifacts:a1', false))
    await act(() => result.current.siteGroups.ungroup('g1'))
    await waitFor(() => expect(result.current.siteLayout).toEqual(EMPTY_SITE_LAYOUT))
    // A group change is the database's alone: the sources are not read again for it.
    expect(list).not.toHaveBeenCalled()
  })
})
