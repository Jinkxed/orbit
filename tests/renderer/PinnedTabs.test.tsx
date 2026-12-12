import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { Board } from '../../src/renderer/board/Board'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { FLASH_MS } from '../../src/renderer/state/useFocusFlash'
import { PinnedRow } from '../../src/renderer/tabs/PinnedRow'
import { pinnedTabs } from '../../src/renderer/tabs/pinnedTabs'
import { pinnedOnBoard, sessionCardKey } from '../../src/shared/board'
import { PREVIOUS_MS, RECENT_MS, sessionFamilies } from '../../src/shared/outside'
import type { BoardLayout, OutsideRow } from '../../src/shared/types'
import { outsideRow } from './helpers'
import { pollUntil, tooltipOf } from './tooltip'

const NOW = Date.now()
const at = (minsAgo: number) => new Date(NOW - minsAgo * 60_000).toISOString()
const session = (id: string, title: string, over: Partial<OutsideRow> = {}): OutsideRow =>
  outsideRow({ id, title, folder: '~/work/vale', lastActivityAt: at(2), recordActivityAt: at(2), seenAt: at(0), cardKey: `claude:${id}`, ...over })

const outside = [
  // A pinned session with nobody waiting.
  session('s1', 'Vendor review'),
  // Another session with nobody waiting, pinned beside the others.
  session('pm', 'Pricing model'),
  // A pinned session whose side session waits on Chad.
  session('s2', 'Release notes'),
  session('s2c', 'Changelog wording', { parentId: 's2', needsYou: true }),
  // A group with nobody waiting.
  session('q1', 'Quiet one'),
  session('q2', 'Quiet two', { lastActivityAt: at(5), recordActivityAt: at(5) }),
  // A group whose member waits on Chad.
  session('w1', 'Calm member'),
  session('w2', 'Asking member', { needsYou: true }),
]

const groups: BoardLayout['groups'] = [
  { id: 'quiet', label: 'Quiet work' },
  { id: 'asks', label: 'Asks' },
  // Its members are not on the board.
  { id: 'empty', label: 'Empty' },
]
const groupOf: BoardLayout['groupOf'] = {
  'claude:q1': 'quiet',
  'claude:q2': 'quiet',
  'claude:w1': 'asks',
  'claude:w2': 'asks',
  'claude:gone1': 'empty',
  'claude:gone2': 'empty',
}

const seed = (pinned: string[], settings: Record<string, string> = {}) => ({
  outside,
  board: { groups, groupOf, pinned },
  settings: { 'ui.layout': 'top', 'ui.selected': 'board', ...settings },
})

/** The top navigation: Home, Tasks, Agents, Sites and Shifts. */
const navStrip = () => screen.getByRole('tablist', { name: 'Navigation' })
/** The pinned tabs in the row under it. */
const pinRow = () => screen.getByRole('tablist', { name: 'Pinned' })
const queryPinRow = () => screen.queryByRole('tablist', { name: 'Pinned' })
/** The sessions of the card on screen, after the pinned tabs in a thread. */
const familyRow = () => screen.getByRole('tablist', { name: 'Sessions on this card' })
const queryFamilyRow = () => screen.queryByRole('tablist', { name: 'Sessions on this card' })

const tabsIn = (list: HTMLElement) => within(list).getAllByRole('tab')
const namesIn = (list: HTMLElement) => tabsIn(list).map((t) => t.textContent)
/** Pinned and session tabs carry their title, free of the status read out after it. */
const titlesIn = (list: HTMLElement) => tabsIn(list).map(tooltipOf)
const selectedIn = (list: HTMLElement) => tabsIn(list).filter((t) => t.getAttribute('aria-selected') === 'true')
/** A tab by its title: a session tab's accessible name can lead with what its status icon reads out. */
const tabTitled = (list: HTMLElement, title: string) => {
  const tab = tabsIn(list).find((t) => tooltipOf(t) === title)
  if (!tab) throw new Error(`No tab titled ${title}`)
  return tab
}
const pinTab = (name: string | RegExp) => within(pinRow()).getByRole('tab', { name })
const findPinTab = (name: string | RegExp) => waitFor(() => pinTab(name))
const navTab = (name: string | RegExp) => within(navStrip()).getByRole('tab', { name })
/** Drags `from` over `to` and drops it there. */
const drag = (from: HTMLElement, to: HTMLElement) => {
  const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' }
  fireEvent.dragStart(from, { dataTransfer })
  fireEvent.dragOver(to, { dataTransfer })
  fireEvent.drop(to, { dataTransfer })
}
const shownView = async (bridge: ReturnType<typeof createFixtureBridge>, key: string) =>
  waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe(key))

/**
 * The navigation in the window's top strip holds only Home, Tasks, Agents, Sites and Shifts, whatever is pinned. Shifts
 * joins once the agent check finds Codex can run its workers, so this waits for it.
 */
const expectNavUntouched = () =>
  waitFor(() => {
    expect(namesIn(navStrip())).toEqual(['Home', 'Tasks', 'Agents', 'Sites', 'Shifts'])
    expect(navStrip().querySelector('[data-pin]')).toBeNull()
  })

/** The row sits between the top navigation and the view: just over the main content, after the navigation. */
const expectRowAboveMain = (list: HTMLElement) => {
  expect(screen.getByRole('main').previousElementSibling).toContainElement(list)
  expect(navStrip().compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
}

describe('The pinned row in the app', () => {
  it.each(['top', 'left'] as const)(
    'the top navigation keeps only Home, Tasks, Agents and Sites; pinned cards are the row tabs, in pin order (%s)',
    async (layout) => {
      const bridge = createFixtureBridge(seed(['group:quiet', 'claude:s1', 'claude:pm'], { 'ui.layout': layout }))
      render(<App bridge={bridge} />)
      // The layout setting arrives after the first render, which shows the strip.
      await waitFor(() => expect(navStrip()).toHaveAttribute('aria-orientation', layout === 'top' ? 'horizontal' : 'vertical'))
      await findPinTab('Quiet work')
      expect(titlesIn(pinRow())).toEqual(['Quiet work', 'Vendor review', 'Pricing model'])
      expect(tabsIn(pinRow()).map((t) => t.getAttribute('data-pin'))).toEqual(['group:quiet', 'claude:s1', 'claude:pm'])
      await expectNavUntouched()
      expect(within(navStrip()).queryByRole('tab', { name: /Quiet work|Vendor review|Pricing model/ })).not.toBeInTheDocument()
      expectRowAboveMain(pinRow())
    },
  )

  it('a session tab shows its status icon and title; a group its status, group mark and label', async () => {
    const bridge = createFixtureBridge(seed(['claude:s2', 'group:asks']))
    render(<App bridge={bridge} />)
    const s2 = await findPinTab(/Release notes/)
    // Its side session waits on Chad, so its card (and tab) is in Needs you.
    expect(s2.querySelector('.lucide-triangle-alert')).not.toBeNull()
    expect(s2.querySelector('.lucide-layers')).toBeNull()
    const asks = pinTab(/Asks/)
    expect(asks.querySelector('.lucide-triangle-alert')).not.toBeNull()
    expect(asks.querySelector('.lucide-layers')).not.toBeNull()
    expect(titlesIn(pinRow())).toEqual(['Release notes', 'Asks'])
  })

  it('a pinned key with nothing on the board to show has no tab', async () => {
    const bridge = createFixtureBridge(
      seed(['claude:gone', 'group:empty', 'group:dissolved', 'claude:s2c', 'claude:q1', 'claude:s1']),
    )
    render(<App bridge={bridge} />)
    await findPinTab('Vendor review')
    // A session that is gone, a group with no member here, a group that is no more, a side session and a group member
    // have no card of their own, so no tab.
    expect(titlesIn(pinRow())).toEqual(['Vendor review'])
    await expectNavUntouched()
  })

  it('a stored pin that names no card shows no tab, while the session and group pins beside it still do', async () => {
    const bridge = createFixtureBridge(seed(['nope:g2', 'claude:s1', 'nope:vendor', 'group:quiet', 'nope:g3']))
    render(<App bridge={bridge} />)
    await findPinTab('Quiet work')
    expect(tabsIn(pinRow()).map((t) => t.getAttribute('data-pin'))).toEqual(['claude:s1', 'group:quiet'])
    expect(titlesIn(pinRow())).toEqual(['Vendor review', 'Quiet work'])
    await expectNavUntouched()
  })

  it('the row shows in every view while something is pinned: the board, Agents, Tasks and a thread', async () => {
    const bridge = createFixtureBridge(seed(['claude:s1']))
    render(<App bridge={bridge} />)
    await findPinTab('Vendor review')
    expectRowAboveMain(pinRow())
    fireEvent.click(navTab('Agents'))
    await shownView(bridge, 'agents')
    expectRowAboveMain(pinRow())
    fireEvent.click(navTab('Tasks'))
    await shownView(bridge, 'for-you')
    expectRowAboveMain(pinRow())
    fireEvent.click(pinTab('Vendor review'))
    await shownView(bridge, 'session:outside:s1')
    await waitFor(() => expect(pinTab('Vendor review')).toHaveAttribute('aria-selected', 'true'))
    expectRowAboveMain(pinRow())
  })

  it('with nothing pinned the row holds only search, plus a thread\'s card sessions', async () => {
    const bridge = createFixtureBridge(seed([]))
    render(<App bridge={bridge} />)
    await screen.findByRole('listitem', { name: 'Vendor review' })
    const onlySearch = () => {
      const row = screen.getByRole('main').previousElementSibling as HTMLElement
      expect(row).toContainElement(screen.getByRole('combobox', { name: 'Search' }))
      expect(within(row).queryAllByRole('tab')).toHaveLength(0)
    }
    expect(queryPinRow()).not.toBeInTheDocument()
    onlySearch()
    // A thread of a card with no side sessions: still only search.
    fireEvent.click(screen.getByRole('button', { name: 'Open Vendor review' }))
    await shownView(bridge, 'session:outside:s1')
    expect(queryPinRow()).not.toBeInTheDocument()
    expect(queryFamilyRow()).not.toBeInTheDocument()
    onlySearch()
    // A thread of a card with side sessions: the row holds its sessions alone.
    fireEvent.click(navTab('Home'))
    // Its card opens the side session waiting on Chad.
    fireEvent.click(await screen.findByRole('button', { name: 'Open Changelog wording' }))
    await shownView(bridge, 'session:outside:s2c')
    await pollUntil(() => expect(titlesIn(familyRow())).toEqual(['Release notes', 'Changelog wording']))
    expectRowAboveMain(familyRow())
    expect(queryPinRow()).not.toBeInTheDocument()
  })

  it('clicking a pinned session with no side sessions opens its thread, and its tab is the one selected', async () => {
    const bridge = createFixtureBridge(seed(['claude:s1', 'claude:pm']))
    render(<App bridge={bridge} />)
    fireEvent.click(await findPinTab('Vendor review'))
    await shownView(bridge, 'session:outside:s1')
    await waitFor(() => expect(pinTab('Vendor review')).toHaveAttribute('aria-selected', 'true'))
    expect(selectedIn(pinRow())).toHaveLength(1)
    // With no side sessions there are no session tabs, and the pinned tab is not left out.
    expect(queryFamilyRow()).not.toBeInTheDocument()
    expect(titlesIn(pinRow())).toEqual(['Vendor review', 'Pricing model'])
    // A thread is the board's child: Board stays lit in the top navigation.
    expect(selectedIn(navStrip()).map((t) => t.textContent)).toEqual(['Home'])
  })

  describe('in a thread of a card with side sessions', () => {
    it("the card's sessions take its pin's place among the other pinned tabs; the card on screen is not shown twice", async () => {
      const bridge = createFixtureBridge(seed(['claude:s1', 'claude:s2', 'claude:pm']))
      render(<App bridge={bridge} />)
      // Its side session waits on Chad, so the pinned session opens there.
      fireEvent.click(await findPinTab(/^Release notes ?, Needs you$/))
      await shownView(bridge, 'session:outside:s2c')
      await pollUntil(() => expect(titlesIn(familyRow())).toEqual(['Release notes', 'Changelog wording']))
      const after = () => screen.getByRole('tablist', { name: 'More pinned' })
      expect(titlesIn(pinRow())).toEqual(['Vendor review'])
      expect(titlesIn(after())).toEqual(['Pricing model'])
      expect(screen.queryByRole('tab', { name: /^Release notes ?, Needs you$/ })).not.toBeInTheDocument()
      expect(selectedIn(pinRow())).toEqual([])
      expect(selectedIn(familyRow()).map(tooltipOf)).toEqual(['Changelog wording'])
      // One row, in pin order: Vendor review, the card's sessions where it is pinned, then Pricing model, above the thread.
      expect(pinRow().parentElement).toBe(familyRow().parentElement)
      expect(pinRow().compareDocumentPosition(familyRow()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(familyRow().compareDocumentPosition(after()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expectRowAboveMain(familyRow())
      await expectNavUntouched()

      // Picking a session tab opens that session, as before.
      fireEvent.click(tabTitled(familyRow(), 'Release notes'))
      await shownView(bridge, 'session:outside:s2')
      await pollUntil(() => expect(selectedIn(familyRow()).map(tooltipOf)).toEqual(['Release notes']))
      expect(titlesIn(pinRow())).toEqual(['Vendor review'])
      expect(titlesIn(after())).toEqual(['Pricing model'])

      // Back on the board, the pinned session takes its place in the row again.
      fireEvent.click(navTab('Home'))
      await shownView(bridge, 'board')
      await pollUntil(() => expect(titlesIn(pinRow())).toEqual(['Vendor review', 'Release notes', 'Pricing model']))
      expect(queryFamilyRow()).not.toBeInTheDocument()
    })

    it('when the card on screen is the only pin, the row holds its sessions alone', async () => {
      const bridge = createFixtureBridge(seed(['claude:s2']))
      render(<App bridge={bridge} />)
      fireEvent.click(await findPinTab(/Release notes/))
      await shownView(bridge, 'session:outside:s2c')
      await pollUntil(() => expect(titlesIn(familyRow())).toEqual(['Release notes', 'Changelog wording']))
      expect(queryPinRow()).not.toBeInTheDocument()
      expectRowAboveMain(familyRow())
    })

    it('a pinned group stays in the row, selected, while one of its members is open', async () => {
      const bridge = createFixtureBridge({ ...sampleSeed(), board: { ...sampleSeed().board!, pinned: [sessionCardKey('codex', 'fixture-o5'), 'group:group-orbit'] } })
      render(<App bridge={bridge} />)
      // o9's side session o11 waits on Chad, so the group opens it.
      fireEvent.click(await findPinTab(/^Orbit UI ?, Needs you$/))
      await shownView(bridge, 'session:outside:o11')
      await pollUntil(() => expect(titlesIn(familyRow())).toEqual(['Orbit: child sessions', 'Orbit: collapsible Previous work', 'Orbit: approval signal', 'Orbit: todo due dates']))
      expect(titlesIn(pinRow())).toEqual(['Pull the public pricing pages into a table', 'Orbit UI'])
      expect(selectedIn(pinRow()).map((t) => t.getAttribute('data-pin'))).toEqual(['group:group-orbit'])
      expect(selectedIn(familyRow()).map(tooltipOf)).toEqual(['Orbit: approval signal'])
      expect(pinRow().compareDocumentPosition(familyRow()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      // Moving to another member keeps the group selected.
      fireEvent.click(tabTitled(familyRow(), 'Orbit: child sessions'))
      await shownView(bridge, 'session:outside:o9')
      await pollUntil(() => expect(selectedIn(familyRow()).map(tooltipOf)).toEqual(['Orbit: child sessions']))
      expect(selectedIn(pinRow()).map((t) => t.getAttribute('data-pin'))).toEqual(['group:group-orbit'])
    })
  })

  describe("the pin in a thread's bar", () => {
    it('pins and unpins the session card, which joins and leaves the pinned row', async () => {
      const bridge = createFixtureBridge(seed([], { 'ui.selected': 'session:outside:s1' }))
      render(<App bridge={bridge} />)
      fireEvent.click(await screen.findByRole('button', { name: 'Pin Vendor review' }))
      await findPinTab(/Vendor review/)
      expect(await bridge.board.layout()).toMatchObject({ pinned: ['claude:s1'] })
      const unpin = await screen.findByRole('button', { name: 'Unpin Vendor review' })
      expect(unpin).toHaveAttribute('aria-pressed', 'true')
      fireEvent.click(unpin)
      await waitFor(() => expect(queryPinRow()).not.toBeInTheDocument())
      expect(await screen.findByRole('button', { name: 'Pin Vendor review' })).toHaveAttribute('aria-pressed', 'false')
    })

    it("pins a grouped session's group card, named by the group", async () => {
      const bridge = createFixtureBridge(seed([], { 'ui.selected': 'session:outside:q1' }))
      render(<App bridge={bridge} />)
      fireEvent.click(await screen.findByRole('button', { name: 'Pin Quiet work' }))
      await findPinTab('Quiet work')
      expect(await bridge.board.layout()).toMatchObject({ pinned: ['group:quiet'] })
      expect(await screen.findByRole('button', { name: 'Unpin Quiet work' })).toHaveAttribute('aria-pressed', 'true')
    })

    it('shows a session pinned before it was grouped as pinned, and unpinning clears that pin too', async () => {
      const bridge = createFixtureBridge(seed(['claude:q1'], { 'ui.selected': 'session:outside:q1' }))
      render(<App bridge={bridge} />)
      const unpin = await screen.findByRole('button', { name: 'Unpin Quiet work' })
      expect(unpin).toHaveAttribute('aria-pressed', 'true')
      fireEvent.click(unpin)
      await waitFor(async () => expect((await bridge.board.layout()).pinned).toEqual([]))
      expect(await screen.findByRole('button', { name: 'Pin Quiet work' })).toHaveAttribute('aria-pressed', 'false')
    })

    it('shows a card pinned elsewhere as pinned', async () => {
      const bridge = createFixtureBridge(seed(['group:quiet'], { 'ui.selected': 'session:outside:q2' }))
      render(<App bridge={bridge} />)
      expect(await screen.findByRole('button', { name: 'Unpin Quiet work' })).toHaveAttribute('aria-pressed', 'true')
    })
  })

  it('clicking a group tab with a member waiting opens that member', async () => {
    const bridge = createFixtureBridge(seed(['group:asks']))
    render(<App bridge={bridge} />)
    fireEvent.click(await findPinTab(/^Asks ?, Needs you$/))
    await shownView(bridge, 'session:outside:w2')
    await waitFor(() => expect(pinTab(/^Asks ?, Needs you$/)).toHaveAttribute('aria-selected', 'true'))
    expect(selectedIn(pinRow())).toHaveLength(1)
  })

  describe('a group tab with nobody waiting', () => {
    let scrolled: HTMLElement[]
    const original = Element.prototype.scrollIntoView
    beforeEach(() => {
      scrolled = []
      Element.prototype.scrollIntoView = vi.fn(function (this: HTMLElement) {
        scrolled.push(this)
      })
    })
    afterEach(() => {
      Element.prototype.scrollIntoView = original
    })

    it('opens the board scrolled to the group card, flashed; a second click flashes it again', async () => {
      const bridge = createFixtureBridge(seed(['group:quiet'], { 'ui.selected': 'agents' }))
      render(<App bridge={bridge} />)
      await waitFor(() => expect(navTab('Agents')).toHaveAttribute('aria-selected', 'true'))
      fireEvent.click(await findPinTab('Quiet work'))
      await shownView(bridge, 'board')
      const card = await screen.findByRole('listitem', { name: 'Quiet work' })
      expect(card).toHaveAttribute('data-flash')
      expect(scrolled).toContain(card)
      // The board is the Board tab's view, so Board is the one selected tab; the group's tab stands for its sessions.
      expect(selectedIn(navStrip()).map((t) => t.textContent)).toEqual(['Home'])
      expect(selectedIn(pinRow())).toEqual([])
      // Another session card stays unlit.
      expect(screen.getByRole('listitem', { name: 'Vendor review' })).not.toHaveAttribute('data-flash')

      // The flash fades after its moment; clicking the tab again brings it back.
      await waitFor(() => expect(card).not.toHaveAttribute('data-flash'), { timeout: FLASH_MS + 1000 })
      scrolled = []
      fireEvent.click(pinTab('Quiet work'))
      await waitFor(() => expect(screen.getByRole('listitem', { name: 'Quiet work' })).toHaveAttribute('data-flash'))
      expect(scrolled).toContain(screen.getByRole('listitem', { name: 'Quiet work' }))
    })

    it('a card the shell host filter hides: the filter beside search goes back to every host, then the card flashes', async () => {
      localStorage.setItem('orbit.board.host', 'codex')
      render(<App bridge={createFixtureBridge(seed(['group:quiet']))} />)
      const pin = await findPinTab('Quiet work')
      const openai = () => within(screen.getByRole('group', { name: 'Filter by host' })).getByRole('button', { name: 'OpenAI only' })
      expect(openai()).toHaveAttribute('aria-pressed', 'true')
      expect(screen.queryByRole('listitem', { name: 'Quiet work' })).not.toBeInTheDocument()
      fireEvent.click(pin)
      await waitFor(() => expect(screen.getByRole('listitem', { name: 'Quiet work' })).toHaveAttribute('data-flash'))
      expect(openai()).toHaveAttribute('aria-pressed', 'false')
      expect(localStorage.getItem('orbit.board.host')).toBeNull()
    })

    it('a return to the board later does not light the card again', async () => {
      const bridge = createFixtureBridge(seed(['group:quiet']))
      render(<App bridge={bridge} />)
      fireEvent.click(await findPinTab('Quiet work'))
      await waitFor(() => expect(screen.getByRole('listitem', { name: 'Quiet work' })).toHaveAttribute('data-flash'))
      fireEvent.click(navTab('Agents'))
      await shownView(bridge, 'agents')
      scrolled = []
      fireEvent.click(navTab('Home'))
      const card = await screen.findByRole('listitem', { name: 'Quiet work' })
      expect(card).not.toHaveAttribute('data-flash')
      expect(scrolled).not.toContain(card)
    })
  })

  it("unpinning the only pinned tab from its menu removes the row's tabs, leaving search; the navigation never moved", async () => {
    const bridge = createFixtureBridge(seed(['claude:pm']))
    const pin = vi.spyOn(bridge.board, 'pin')
    render(<App bridge={bridge} />)
    const tab = await findPinTab('Pricing model')
    await expectNavUntouched()
    fireEvent.contextMenu(tab)
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Move left', 'Move right', 'Unpin'])
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Unpin' }))
    })
    expect(pin).toHaveBeenCalledWith('claude:pm', false)
    await waitFor(() => expect(queryPinRow()).not.toBeInTheDocument())
    expect(screen.getByRole('main').previousElementSibling).toContainElement(screen.getByRole('combobox', { name: 'Search' }))
    await expectNavUntouched()
  })

  it('unpinning a session from its tab removes the tab', async () => {
    const bridge = createFixtureBridge(seed(['claude:s1', 'claude:pm']))
    const pin = vi.spyOn(bridge.board, 'pin')
    render(<App bridge={bridge} />)
    fireEvent.contextMenu(await findPinTab('Vendor review'))
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Unpin' }))
    })
    expect(pin).toHaveBeenCalledWith('claude:s1', false)
    await pollUntil(() => expect(titlesIn(pinRow())).toEqual(['Pricing model']))
    expect((await bridge.board.layout()).pinned).toEqual(['claude:pm'])
  })

  it('dragging a pinned tab onto another moves it before that tab', async () => {
    const bridge = createFixtureBridge(seed(['claude:s1', 'claude:gone', 'group:quiet', 'claude:pm']))
    const movePin = vi.spyOn(bridge.board, 'movePin')
    render(<App bridge={bridge} />)
    const from = await findPinTab('Pricing model')
    await act(async () => drag(from, pinTab('Vendor review')))
    expect(movePin).toHaveBeenCalledWith('claude:pm', 'claude:s1')
    await pollUntil(() => expect(titlesIn(pinRow())).toEqual(['Pricing model', 'Vendor review', 'Quiet work']))
    expect((await bridge.board.layout()).pinned).toEqual(['claude:pm', 'claude:s1', 'claude:gone', 'group:quiet'])
    // Dragged right onto the last tab, it goes after it: to the end.
    await act(async () => drag(pinTab('Vendor review'), pinTab('Quiet work')))
    expect(movePin).toHaveBeenLastCalledWith('claude:s1', null)
    await pollUntil(() => expect(titlesIn(pinRow())).toEqual(['Pricing model', 'Quiet work', 'Vendor review']))
    // A navigation tab dropped on a pinned tab moves no pin.
    movePin.mockClear()
    await act(async () => drag(navTab('Agents'), pinTab('Quiet work')))
    expect(movePin).not.toHaveBeenCalled()
  })

  it('a pinned session quiet past 30 days stays on the board in Recent, never Previous work, and keeps its tab', async () => {
    const ancient = { lastActivityAt: at(PREVIOUS_MS / 60_000 + 60), recordActivityAt: at(PREVIOUS_MS / 60_000 + 60) }
    const bridge = createFixtureBridge({
      outside: [session('old', 'Kept ask', ancient), session('gone', 'Dropped ask', ancient)],
      board: { groups: [], groupOf: {}, pinned: ['claude:old'] },
      settings: { 'ui.layout': 'top', 'ui.selected': 'board' },
    })
    render(<App bridge={bridge} />)
    expect(await findPinTab('Kept ask')).toBeInTheDocument()
    const recent = await screen.findByRole('region', { name: 'Recent · Idle' })
    expect(within(recent).getByRole('listitem', { name: 'Kept ask' })).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Previous work' })).queryByRole('listitem', { name: 'Kept ask' })).not.toBeInTheDocument()
    // The same quiet session, unpinned, has left the board.
    expect(screen.queryByRole('listitem', { name: 'Dropped ask' })).not.toBeInTheDocument()
  })

  it("the minute tick moves a pinned tab's status as its card ages, with nothing else changing", async () => {
    const start = Date.parse('2026-12-01T12:00:00Z')
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(start)
    try {
      // Working for a day less 30 seconds, its process still running: a minute on, it has gone quiet into Previous work.
      const since = new Date(start - RECENT_MS + 30_000).toISOString()
      const bridge = createFixtureBridge({
        outside: [outsideRow({ id: 'w', title: 'Long build', lastTurn: 'in_progress', processRunning: true, lastActivityAt: since, recordActivityAt: since, seenAt: since, cardKey: 'claude:w' })],
        board: { groups: [], groupOf: {}, pinned: ['claude:w'] },
        settings: { 'ui.layout': 'top', 'ui.selected': 'board' },
      })
      render(<App bridge={bridge} />)
      const tab = await findPinTab(/^Long build ?, Working$/)
      act(() => vi.advanceTimersByTime(60_000))
      expect(tab).toHaveAccessibleName('Long build')
      expect(tab.querySelector('.lucide-circle')).not.toBeNull()
      expect(titlesIn(pinRow())).toEqual(['Long build'])
    } finally {
      vi.useRealTimers()
    }
  })
})

// The dot (a one-conversation provider) leads: its card leads its column, and its tab leads the pinned row, whenever it
// was pinned and however the other tabs are moved (Chad, 2026-12-09).
describe("the dot's pinned tab", () => {
  const dot = (over: Partial<OutsideRow> = {}) => session('pip', 'Pip', { provider: 'dot', cardKey: 'dot:room-pip', ...over })
  const layout: BoardLayout = { groups: [], groupOf: {}, pinned: ['claude:a', 'claude:pm', 'dot:room-pip'] }
  const pins = pinnedTabs(sessionFamilies([session('a', 'Alpha'), session('pm', 'Pricing model'), dot()], NOW), layout)
  const props = () => ({ pins, selected: null as string | null, onOpen: vi.fn(), onMove: vi.fn(), onUnpin: vi.fn() })

  it('comes first though it was pinned last; the others keep their pin order', () => {
    expect(pins.map((t) => t.card.key)).toEqual(['dot:room-pip', 'claude:a', 'claude:pm'])
    render(<PinnedRow {...props()} />)
    expect(tabsIn(pinRow()).map((t) => t.getAttribute('data-pin'))).toEqual(['dot:room-pip', 'claude:a', 'claude:pm'])
  })

  it('cannot be dragged or moved, and no other tab moves before it', () => {
    const p = props()
    render(<PinnedRow {...p} />)
    expect(pinTab(/Pip/)).toHaveAttribute('draggable', 'false')
    expect(pinTab(/Alpha/)).toHaveAttribute('draggable', 'true')
    fireEvent.contextMenu(pinTab(/Pip/))
    expect(screen.getByRole('menuitem', { name: 'Move left' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('menuitem', { name: 'Move right' })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    // The first tab after it cannot move left past it.
    fireEvent.contextMenu(pinTab(/Alpha/))
    expect(screen.getByRole('menuitem', { name: 'Move left' })).toHaveAttribute('aria-disabled', 'true')
    // Dropped on the dot's tab, a tab lands right after it, before the tab that follows the dot.
    drag(pinTab(/Pricing model/), pinTab(/Pip/))
    expect(p.onMove).toHaveBeenLastCalledWith('claude:pm', 'claude:a')
  })
})

describe('PinnedRow', () => {
  const xray: BoardLayout = { groups: [{ id: 'x', label: 'Xray' }], groupOf: { 'claude:x1': 'x', 'claude:x2': 'x' }, pinned: ['claude:a', 'claude:pm', 'group:x'] }
  const pins = pinnedTabs(sessionFamilies([session('a', 'Alpha'), session('pm', 'Pricing model'), session('x1', 'Xray one'), session('x2', 'Xray two')], NOW), xray)
  const props = () => ({ pins, selected: null as string | null, onOpen: vi.fn(), onMove: vi.fn(), onUnpin: vi.fn() })

  it('a click opens a pinned tab by its card key', () => {
    const p = props()
    render(<PinnedRow {...p} />)
    fireEvent.click(pinTab('Xray'))
    expect(p.onOpen).toHaveBeenCalledWith('group:x')
  })

  it('arrow keys, Home and End move focus among the pinned tabs, wrapping, without opening one', () => {
    const p = props()
    render(<PinnedRow {...p} selected="claude:pm" />)
    // The selected tab is the one the keyboard reaches.
    expect(tabsIn(pinRow()).map((t) => t.tabIndex)).toEqual([-1, 0, -1])
    pinTab('Pricing model').focus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    expect(pinTab('Xray')).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    expect(pinTab('Alpha')).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' })
    expect(pinTab('Xray')).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'Home' })
    expect(pinTab('Alpha')).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'End' })
    expect(pinTab('Xray')).toHaveFocus()
    expect(p.onOpen).not.toHaveBeenCalled()
  })

  it('a drag let go off the row moves no pin when a later drag from outside drops on one', () => {
    const p = props()
    render(<PinnedRow {...p} />)
    const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' }
    fireEvent.dragStart(pinTab('Alpha'), { dataTransfer })
    fireEvent.dragEnd(pinTab('Alpha'), { dataTransfer })
    // A file from Finder: no dragstart in the row.
    fireEvent.dragOver(pinTab('Xray'), { dataTransfer })
    fireEvent.drop(pinTab('Xray'), { dataTransfer })
    expect(p.onMove).not.toHaveBeenCalled()
  })

  it("a menu whose pin leaves the row closes, and does not reopen when the pin returns", () => {
    const p = props()
    const view = render(<PinnedRow {...p} />)
    fireEvent.contextMenu(pinTab('Alpha'))
    expect(screen.getByRole('menuitem', { name: 'Unpin' })).toBeInTheDocument()
    view.rerender(<PinnedRow {...p} pins={pins.filter((t) => t.card.key !== 'claude:a')} />)
    expect(screen.queryByRole('menuitem')).not.toBeInTheDocument()
    view.rerender(<PinnedRow {...p} />)
    expect(screen.queryByRole('menuitem')).not.toBeInTheDocument()
  })

  it('the menu moves a tab one place (Move left, Move right) and Unpin unpins', () => {
    const p = props()
    render(<PinnedRow {...p} />)
    fireEvent.contextMenu(pinTab('Xray'))
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Move left', 'Move right', 'Unpin'])
    expect(screen.getByRole('menuitem', { name: 'Move right' })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move left' }))
    expect(p.onMove).toHaveBeenCalledWith('group:x', 'claude:pm')
    fireEvent.contextMenu(pinTab('Alpha'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move right' }))
    // Alpha goes past Pricing model: before Xray.
    expect(p.onMove).toHaveBeenLastCalledWith('claude:a', 'group:x')
    fireEvent.contextMenu(pinTab('Pricing model'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move right' }))
    // Past the last pinned tab: to the end.
    expect(p.onMove).toHaveBeenLastCalledWith('claude:pm', null)
    fireEvent.contextMenu(pinTab('Alpha'))
    expect(screen.getByRole('menuitem', { name: 'Move left' })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unpin' }))
    expect(p.onUnpin).toHaveBeenCalledWith('claude:a')
  })

  it('dragging left lands before the target; dragging right lands after it', () => {
    const p = props()
    render(<PinnedRow {...p} />)
    drag(pinTab('Xray'), pinTab('Alpha'))
    expect(p.onMove).toHaveBeenLastCalledWith('group:x', 'claude:a')
    drag(pinTab('Alpha'), pinTab('Pricing model'))
    expect(p.onMove).toHaveBeenLastCalledWith('claude:a', 'group:x')
    // Dropped on itself, nothing moves.
    drag(pinTab('Alpha'), pinTab('Alpha'))
    expect(p.onMove).toHaveBeenCalledTimes(2)
  })

  it('while a pin is dragged the row holds still (no sideways autoscroll); a drop or a drag let go elsewhere frees it', () => {
    render(<PinnedRow {...props()} />)
    const row = pinRow().parentElement!
    const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' }
    expect(row).not.toHaveAttribute('data-dragging')
    fireEvent.dragStart(pinTab('Alpha'), { dataTransfer })
    expect(row).toHaveAttribute('data-dragging')
    fireEvent.dragOver(pinTab('Xray'), { dataTransfer })
    fireEvent.drop(pinTab('Xray'), { dataTransfer })
    expect(row).not.toHaveAttribute('data-dragging')
    fireEvent.dragStart(pinTab('Xray'), { dataTransfer })
    expect(row).toHaveAttribute('data-dragging')
    fireEvent.dragEnd(pinTab('Xray'), { dataTransfer })
    expect(row).not.toHaveAttribute('data-dragging')
  })

  it('a pin that leaves the row mid-drag (its dragend never reaches the row) frees the row', () => {
    const p = props()
    const view = render(<PinnedRow {...p} />)
    const row = pinRow().parentElement!
    fireEvent.dragStart(pinTab('Alpha'), { dataTransfer: { setData: vi.fn(), effectAllowed: '', dropEffect: '' } })
    expect(row).toHaveAttribute('data-dragging')
    // Unpinned elsewhere while held: the dragged tab unmounts.
    view.rerender(<PinnedRow {...p} pins={pins.filter((t) => t.card.key !== 'claude:a')} />)
    expect(row).not.toHaveAttribute('data-dragging')
  })

  describe('the open tab is brought into view', () => {
    const original = Element.prototype.scrollIntoView
    const shown: string[] = []
    beforeEach(() => {
      shown.length = 0
      Element.prototype.scrollIntoView = vi.fn(function (this: HTMLElement) {
        shown.push(this.getAttribute('data-pin') ?? this.id)
      })
    })
    afterEach(() => {
      Element.prototype.scrollIntoView = original
    })

    it('when it is selected and when the pins reorder, not while nothing is open', () => {
      const view = render(<PinnedRow {...props()} />)
      expect(shown).toEqual([])
      view.rerender(<PinnedRow {...props()} selected="group:x" />)
      expect(shown).toEqual(['group:x'])
      // Moved to the front (a drop or the menu): the row follows it there.
      view.rerender(<PinnedRow {...props()} selected="group:x" pins={[pins[2], pins[0], pins[1]]} />)
      expect(shown).toEqual(['group:x', 'group:x'])
    })

    it("in a thread of a card with sessions, the open session's tab after the pins", () => {
      const families = sessionFamilies([session('b', 'Bravo'), session('b1', 'Bravo side', { parentId: 'b' })], NOW)
      const card = { family: families[0], activeId: 'b1', onSelect: vi.fn() }
      const view = render(<PinnedRow {...props()} card={card} />)
      expect(shown).toEqual(['session-thread-tab-b1'])
      view.rerender(<PinnedRow {...props()} card={{ ...card, activeId: 'b' }} />)
      expect(shown).toEqual(['session-thread-tab-b1', 'session-thread-tab-b'])
    })

    it("in a thread of a pinned group's member, the open session's tab, not the group's", () => {
      const families = sessionFamilies([session('x1', 'Xray one'), session('x2', 'Xray two'), session('x1s', 'Xray side', { parentId: 'x1' })], NOW)
      const card = { family: families.find((f) => f.row.id === 'x1')!, activeId: 'x1', onSelect: vi.fn() }
      const view = render(<PinnedRow {...props()} selected="group:x" card={card} />)
      expect(shown).toEqual(['session-thread-tab-x1'])
      view.rerender(<PinnedRow {...props()} selected="group:x" card={{ ...card, activeId: 'x1s' }} />)
      expect(shown).toEqual(['session-thread-tab-x1', 'session-thread-tab-x1s'])
    })

    it('when the labels change width (icons to names)', () => {
      const view = render(<PinnedRow {...props()} selected="group:x" labels="icons" />)
      view.rerender(<PinnedRow {...props()} selected="group:x" labels="text" />)
      expect(shown).toEqual(['group:x', 'group:x'])
    })
  })

  it('a pinned session or group tab reads out its status after its title', () => {
    const asking: BoardLayout = { groups: [{ id: 'x', label: 'Xray' }], groupOf: { 'claude:x1': 'x', 'claude:x2': 'x' }, pinned: ['claude:a', 'group:x', 'claude:b'] }
    const rows = [session('a', 'Alpha', { needsYou: true }), session('x1', 'Xray one', { lastTurn: 'in_progress' }), session('x2', 'Xray two'), session('b', 'Bravo')]
    render(<PinnedRow {...props()} pins={pinnedTabs(sessionFamilies(rows, NOW), asking)} />)
    // (jsdom puts a space before the comma that a browser does not.)
    expect(pinTab(/^Alpha ?, Needs you$/)).toBeInTheDocument()
    expect(pinTab(/^Xray ?, Working$/)).toBeInTheDocument()
    // Recent work has nothing to say beyond its icon.
    expect(pinTab('Bravo')).toBeInTheDocument()
  })

  it("a pinned session tab leads its title with its ticket's id, inside the tab and not a button of its own", () => {
    const ticket = { id: 'INT-9', title: 'T', description: null, url: 'https://linear.app/s/issue/INT-9/t', status: 'Todo', statusType: 'unstarted' as const, updatedAt: null }
    const layout: BoardLayout = { groups: [], groupOf: {}, pinned: ['claude:a', 'claude:b'] }
    const rows = [session('a', 'Alpha', { tickets: [ticket] }), session('b', 'Bravo')]
    render(<PinnedRow {...props()} pins={pinnedTabs(sessionFamilies(rows, NOW), layout)} />)
    const tab = pinTab(/^INT-9 ?Alpha$/)
    expect(within(tab).getByText('INT-9')).toBeInTheDocument()
    expect(within(tab).queryByRole('button')).toBeNull()
    expect(pinTab('Bravo')).not.toHaveTextContent('INT-')
  })

  it('with no pins and no card, the row still draws its end', () => {
    render(<PinnedRow {...props()} pins={[]} end={<input aria-label="End" />} />)
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'End' })).toBeInTheDocument()
  })

  describe('given the card on screen', () => {
    // Alpha has a side session; Xray one and Xray two are the Xray group.
    const families = sessionFamilies(
      [session('a', 'Alpha'), session('a1', 'Alpha side', { parentId: 'a' }), session('pm', 'Pricing model'), session('x1', 'Xray one'), session('x2', 'Xray two')],
      NOW,
    )
    const withSide = pinnedTabs(families, xray)
    const cardOf = (id: string) => ({ family: families.find((f) => f.row.id === id)!, activeId: id, onSelect: vi.fn() })

    it("a pinned card on screen shows its sessions in its pin's place (first here), then a divider and the other pins", () => {
      const p = props()
      render(<PinnedRow {...p} pins={withSide} card={cardOf('a')} />)
      expect(titlesIn(familyRow())).toEqual(['Alpha', 'Alpha side'])
      expect(selectedIn(familyRow()).map(tooltipOf)).toEqual(['Alpha'])
      // Its own pinned tab is left out: its sessions stand for it.
      expect(titlesIn(pinRow())).toEqual(['Pricing model', 'Xray'])
      // One row: the card's sessions first, where it is pinned, then the divider and the pins after it.
      expect(familyRow().parentElement!.firstElementChild).toBe(familyRow())
      expect(familyRow().nextElementSibling).toHaveAttribute('aria-hidden')
      expect(familyRow().nextElementSibling!.nextElementSibling).toBe(pinRow())
      // The menu moves among the pins: Move right on Pricing model lands it last.
      fireEvent.contextMenu(pinTab('Pricing model'))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move right' }))
      expect(p.onMove).toHaveBeenCalledWith('claude:pm', null)
    })

    it('a pinned card in the middle keeps its place: the pins before it, its sessions, then the pins after it', () => {
      const mid = sessionFamilies(
        [session('a', 'Alpha'), session('pm', 'Pricing model'), session('pm1', 'Pricing side', { parentId: 'pm' }), session('x1', 'Xray one'), session('x2', 'Xray two')],
        NOW,
      )
      const p = props()
      render(<PinnedRow {...p} pins={pinnedTabs(mid, xray)} card={{ family: mid.find((f) => f.row.id === 'pm')!, activeId: 'pm1', onSelect: vi.fn() }} />)
      const before = screen.getByRole('tablist', { name: 'Pinned' })
      const after = screen.getByRole('tablist', { name: 'More pinned' })
      expect(titlesIn(before)).toEqual(['Alpha'])
      expect(titlesIn(after)).toEqual(['Xray'])
      expect(titlesIn(familyRow())).toEqual(['Pricing model', 'Pricing side'])
      // Dividers set the card's sessions off from the pins either side.
      expect(before.nextElementSibling).toHaveAttribute('aria-hidden')
      expect(before.nextElementSibling!.nextElementSibling).toBe(familyRow())
      expect(familyRow().nextElementSibling).toHaveAttribute('aria-hidden')
      expect(familyRow().nextElementSibling!.nextElementSibling).toBe(after)
      // Each list is a keyboard stop of its own.
      expect(tabsIn(before).map((t) => t.tabIndex)).toEqual([0])
      expect(tabsIn(after).map((t) => t.tabIndex)).toEqual([0])
      // A pin dragged across the card's sessions still moves: Xray before Alpha.
      drag(within(after).getByRole('tab', { name: 'Xray' }), within(before).getByRole('tab', { name: 'Alpha' }))
      expect(p.onMove).toHaveBeenCalledWith('group:x', 'claude:a')
      // The menu steps over the card's sessions as one place: Alpha right lands just past the card, before Xray...
      fireEvent.contextMenu(within(before).getByRole('tab', { name: 'Alpha' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move right' }))
      expect(p.onMove).toHaveBeenLastCalledWith('claude:a', 'group:x')
      // ...and Xray left lands just before the card, after Alpha.
      fireEvent.contextMenu(within(after).getByRole('tab', { name: 'Xray' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move left' }))
      expect(p.onMove).toHaveBeenLastCalledWith('group:x', 'claude:pm')
      // Arrow keys, Home and End reach every pinned tab across the card's sessions, and only those.
      within(before).getByRole('tab', { name: 'Alpha' }).focus()
      fireEvent.keyDown(document.activeElement!, { key: 'End' })
      expect(within(after).getByRole('tab', { name: 'Xray' })).toHaveFocus()
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
      expect(within(before).getByRole('tab', { name: 'Alpha' })).toHaveFocus()
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' })
      expect(within(after).getByRole('tab', { name: 'Xray' })).toHaveFocus()
    })

    it("with the card pinned first, the pin beside its sessions can move past it (the card's place counts)", () => {
      const p = props()
      render(<PinnedRow {...p} pins={withSide} card={cardOf('a')} />)
      fireEvent.contextMenu(pinTab('Pricing model'))
      expect(screen.getByRole('menuitem', { name: 'Move left' })).not.toHaveAttribute('aria-disabled', 'true')
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move left' }))
      expect(p.onMove).toHaveBeenCalledWith('claude:pm', 'claude:a')
    })

    it('a card on screen that is not pinned shows its sessions after every pin', () => {
      const loose = sessionFamilies(
        [session('a', 'Alpha'), session('pm', 'Pricing model'), session('x1', 'Xray one'), session('x2', 'Xray two'), session('z', 'Zulu'), session('z1', 'Zulu side', { parentId: 'z' })],
        NOW,
      )
      render(<PinnedRow {...props()} pins={pinnedTabs(loose, xray)} card={{ family: loose.find((f) => f.row.id === 'z')!, activeId: 'z', onSelect: vi.fn() }} />)
      expect(titlesIn(pinRow())).toEqual(['Alpha', 'Pricing model', 'Xray'])
      expect(pinRow().nextElementSibling).toHaveAttribute('aria-hidden')
      expect(pinRow().nextElementSibling!.nextElementSibling).toBe(familyRow())
      expect(screen.queryByRole('tablist', { name: 'More pinned' })).not.toBeInTheDocument()
    })

    it("a pinned group's member on screen has its sessions right after the group's tab, where the group is pinned", () => {
      const groupFirst: BoardLayout = { ...xray, pinned: ['group:x', 'claude:a', 'claude:pm'] }
      const fams = sessionFamilies([session('a', 'Alpha'), session('pm', 'Pricing model'), session('x1', 'Xray one'), session('x1s', 'Xray side', { parentId: 'x1' }), session('x2', 'Xray two')], NOW)
      render(<PinnedRow {...props()} pins={pinnedTabs(fams, groupFirst)} selected="group:x" card={{ family: fams.find((f) => f.row.id === 'x1')!, activeId: 'x1', onSelect: vi.fn() }} />)
      const after = screen.getByRole('tablist', { name: 'More pinned' })
      expect(titlesIn(pinRow())).toEqual(['Xray'])
      expect(selectedIn(pinRow()).map((t) => t.getAttribute('data-pin'))).toEqual(['group:x'])
      expect(titlesIn(familyRow())).toEqual(['Xray one', 'Xray side'])
      expect(titlesIn(after)).toEqual(['Alpha', 'Pricing model'])
      expect(pinRow().nextElementSibling!.nextElementSibling).toBe(familyRow())
      expect(familyRow().nextElementSibling!.nextElementSibling).toBe(after)
    })

    it('a pinned group stays while the card is one of its members', () => {
      render(<PinnedRow {...props()} pins={withSide} selected="group:x" card={cardOf('x1')} />)
      expect(titlesIn(pinRow())).toEqual(['Alpha', 'Pricing model', 'Xray'])
      expect(selectedIn(pinRow()).map((t) => t.getAttribute('data-pin'))).toEqual(['group:x'])
      expect(titlesIn(familyRow())).toEqual(['Xray one'])
    })

    it('with the card as the only pin, the row holds the card sessions alone, with no divider', () => {
      const only = withSide.filter((t) => t.card.key === 'claude:a')
      const { container } = render(<PinnedRow {...props()} pins={only} card={cardOf('a')} />)
      expect(queryPinRow()).not.toBeInTheDocument()
      expect(titlesIn(familyRow())).toEqual(['Alpha', 'Alpha side'])
      expect(container.firstElementChild!.children).toHaveLength(1)
    })
  })
})

describe('pinnedTabs', () => {
  const layout = (pinned: string[]): BoardLayout => ({ groups, groupOf, pinned })
  const tabs = (rows: OutsideRow[], l: BoardLayout) => pinnedTabs(sessionFamilies(rows, NOW, pinnedOnBoard(l)), l)

  it('takes a group\'s lifted status and waiting member from the board\'s own arrangement', () => {
    const [asks, quiet] = tabs(outside, layout(['group:asks', 'group:quiet']))
    expect(asks).toMatchObject({ card: { kind: 'group', column: 'needs_you' }, title: 'Asks', opens: { kind: 'session', ref: { type: 'outside', id: 'w2' } } })
    expect([...asks!.selects].sort()).toEqual(['session:outside:w1', 'session:outside:w2'])
    expect(quiet).toMatchObject({ card: { kind: 'group', column: 'recent' }, title: 'Quiet work', opens: null })
  })

  it('a session tab stands for its own thread and its side sessions', () => {
    const [s2] = tabs(outside, layout(['claude:s2']))
    expect(s2).toMatchObject({ card: { kind: 'session', column: 'needs_you' }, title: 'Release notes' })
    expect(s2!.opens).toEqual({ kind: 'session', ref: { type: 'outside', id: 's2c' } })
    expect(s2!.selects).toEqual(['session:outside:s2', 'session:outside:s2c'])
  })

  it('a session with no title shows its first message', () => {
    const [row] = tabs([session('n', 'unused', { title: null, firstMessage: 'Untitled ask' })], layout(['claude:n']))
    expect(row).toMatchObject({ title: 'Untitled ask' })
  })

  it('a stored pin that names no card has no tab; the session and group pins around it keep theirs', () => {
    const shown = tabs(outside, layout(['nope:g2', 'claude:s1', 'nope:vendor', 'group:quiet']))
    expect(shown.map((t) => t.card.key)).toEqual(['claude:s1', 'group:quiet'])
    expect(shown.map((t) => t.title)).toEqual(['Vendor review', 'Quiet work'])
    expect(tabs(outside, layout(['nope:g2']))).toEqual([])
  })
})

describe('Board focus', () => {
  const quiet = [session('q1', 'Quiet one'), session('q2', 'Quiet two')]
  const board: BoardLayout = { groups: [{ id: 'quiet', label: 'Quiet work' }], groupOf: { 'claude:q1': 'quiet', 'claude:q2': 'quiet' }, pinned: ['group:quiet'] }

  it('scrolls the focused group card into view, flashes it for a moment, and flashes it again for a new focus', () => {
    vi.useFakeTimers()
    const original = Element.prototype.scrollIntoView
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    try {
      const onFocused = vi.fn()
      const families = sessionFamilies(quiet, NOW, pinnedOnBoard(board))
      const view = render(<Board families={families} layout={board} now={NOW} focus={{ cardKey: 'group:quiet' }} onFocused={onFocused} />)
      const card = screen.getByRole('listitem', { name: 'Quiet work' })
      expect(card).toHaveAttribute('data-flash')
      expect(scroll.mock.contexts).toEqual([card])
      expect(onFocused).toHaveBeenCalledTimes(1)
      // Another card stays unflashed.
      expect(screen.getAllByRole('listitem').filter((li) => li.hasAttribute('data-flash'))).toEqual([card])
      act(() => vi.advanceTimersByTime(FLASH_MS - 1))
      expect(card).toHaveAttribute('data-flash')
      act(() => vi.advanceTimersByTime(1))
      expect(card).not.toHaveAttribute('data-flash')
      view.rerender(<Board families={families} layout={board} now={NOW} focus={{ cardKey: 'group:quiet' }} onFocused={onFocused} />)
      expect(card).toHaveAttribute('data-flash')
      expect(scroll).toHaveBeenCalledTimes(2)
      expect(onFocused).toHaveBeenCalledTimes(2)
    } finally {
      Element.prototype.scrollIntoView = original
      vi.useRealTimers()
    }
  })

  describe('a focused card the board hides is shown first', () => {
    // Unpinned: a pinned card never sits in Previous work.
    const unpinned: BoardLayout = { ...board, pinned: [] }
    const original = Element.prototype.scrollIntoView
    let scroll: ReturnType<typeof vi.fn>
    beforeEach(() => {
      scroll = vi.fn()
      Element.prototype.scrollIntoView = scroll
    })
    afterEach(() => {
      Element.prototype.scrollIntoView = original
      localStorage.clear()
    })

    it('in a folded Previous work: the column unfolds, then the card flashes', () => {
      // Two days quiet: the group sits in Previous work.
      const old = quiet.map((r) => ({ ...r, lastActivityAt: at(2 * 24 * 60), recordActivityAt: at(2 * 24 * 60) }))
      const families = sessionFamilies(old, NOW, pinnedOnBoard(unpinned))
      const onChange = vi.fn()
      const onFocused = vi.fn()
      function Folded() {
        const [collapsed, setCollapsed] = useState(true)
        const fold = { collapsed, error: null, onChange: (c: boolean) => (onChange(c), setCollapsed(c)) }
        return <Board families={families} layout={unpinned} now={NOW} fold={fold} focus={{ cardKey: 'group:quiet' }} onFocused={onFocused} />
      }
      render(<Folded />)
      expect(onChange).toHaveBeenCalledWith(false)
      const card = within(screen.getByRole('region', { name: 'Previous work' })).getByRole('listitem', { name: 'Quiet work' })
      expect(card).toHaveAttribute('data-flash')
      expect(scroll.mock.contexts).toEqual([card])
      expect(onFocused).toHaveBeenCalledTimes(1)
    })

    it('in a folded Previous work that cannot unfold: the focus is let go, so a later unfold does not flash the card', () => {
      const old = quiet.map((r) => ({ ...r, lastActivityAt: at(2 * 24 * 60), recordActivityAt: at(2 * 24 * 60) }))
      const families = sessionFamilies(old, NOW, pinnedOnBoard(unpinned))
      const onFocused = vi.fn()
      let unfold = () => {}
      function Stuck() {
        const [collapsed, setCollapsed] = useState(true)
        const [error, setError] = useState<string | null>(null)
        const [focus, setFocus] = useState<{ cardKey: string } | null>({ cardKey: 'group:quiet' })
        unfold = () => setCollapsed(false)
        // The settings write fails: the column stays folded and the fold shows its error.
        const fold = { collapsed, error, onChange: () => setError('Could not save') }
        return <Board families={families} layout={unpinned} now={NOW} fold={fold} focus={focus} onFocused={() => (onFocused(), setFocus(null))} />
      }
      render(<Stuck />)
      expect(onFocused).toHaveBeenCalledTimes(1)
      act(() => unfold())
      const card = within(screen.getByRole('region', { name: 'Previous work' })).getByRole('listitem', { name: 'Quiet work' })
      expect(card).not.toHaveAttribute('data-flash')
      expect(scroll).not.toHaveBeenCalled()
    })

    it('outside the host filter: the filter goes back to every host, then the card flashes', () => {
      localStorage.setItem('orbit.board.host', 'codex')
      const families = sessionFamilies(quiet, NOW, pinnedOnBoard(unpinned))
      const onFocused = vi.fn()
      render(<Board families={families} layout={unpinned} now={NOW} focus={{ cardKey: 'group:quiet' }} onFocused={onFocused} />)
      expect(screen.getByRole('button', { name: 'OpenAI only' })).toHaveAttribute('aria-pressed', 'false')
      const card = screen.getByRole('listitem', { name: 'Quiet work' })
      expect(card).toHaveAttribute('data-flash')
      expect(scroll.mock.contexts).toEqual([card])
      expect(onFocused).toHaveBeenCalledTimes(1)
    })

    it('a mixed-host group the filter places in a folded Previous work: the column unfolds, the filter stays, then the card flashes', () => {
      localStorage.setItem('orbit.board.host', 'codex')
      // Only the codex member is two days quiet: filtered to codex the group sits in Previous work, unfiltered in Recent.
      const mixed = [{ ...quiet[0]!, provider: 'codex' as const, lastActivityAt: at(2 * 24 * 60), recordActivityAt: at(2 * 24 * 60) }, quiet[1]!]
      const families = sessionFamilies(mixed, NOW, pinnedOnBoard(unpinned))
      const onChange = vi.fn()
      const onFocused = vi.fn()
      function Folded() {
        const [collapsed, setCollapsed] = useState(true)
        const fold = { collapsed, error: null, onChange: (c: boolean) => (onChange(c), setCollapsed(c)) }
        return <Board families={families} layout={unpinned} now={NOW} fold={fold} focus={{ cardKey: 'group:quiet' }} onFocused={onFocused} />
      }
      render(<Folded />)
      expect(onChange).toHaveBeenCalledWith(false)
      expect(screen.getByRole('button', { name: 'OpenAI only' })).toHaveAttribute('aria-pressed', 'true')
      const card = within(screen.getByRole('region', { name: 'Previous work' })).getByRole('listitem', { name: 'Quiet work' })
      expect(card).toHaveAttribute('data-flash')
      expect(scroll.mock.contexts).toEqual([card])
      expect(onFocused).toHaveBeenCalledTimes(1)
    })

    it('a card no longer on the board is let go without a flash', () => {
      const onFocused = vi.fn()
      render(<Board families={[]} layout={board} now={NOW} focus={{ cardKey: 'group:quiet' }} onFocused={onFocused} />)
      expect(onFocused).toHaveBeenCalledTimes(1)
      expect(scroll).not.toHaveBeenCalled()
    })
  })
})
