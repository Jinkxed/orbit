import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { NavTabs } from '../../src/renderer/tabs/NavTabs'
import { AGENTS, BOARD, FOR_YOU, SHIFTS, SITES, shiftView } from '../../src/renderer/views'
import type { View } from '../../src/renderer/views'
import { openSettingsSection } from './settingsPage'
import { pollUntil, tooltipOf } from './tooltip'

/** The navigation's tablist, in the top strip or the left rail. */
const nav = () => screen.getByRole('tablist', { name: 'Navigation' })
const tabNames = () =>
  within(nav())
    .getAllByRole('tab')
    .map((t) => t.textContent)

/** The open session's title in the top strip, when one shows. */
const stripTitle = () => document.querySelector('[data-strip-title]')

describe('NavTabs', () => {
  it("a card's ticket chip opens the chosen ticket through the shell's bridge", async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const opened = vi.spyOn(bridge, 'openExternal')
    render(<App bridge={bridge} />)
    const working = await screen.findByRole('region', { name: 'Working' })
    fireEvent.click(await within(working).findByRole('button', { name: '5 Linear tickets, 3 done' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /^INT-2548 · / }))
    await waitFor(() => expect(opened).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/linear\.app\/[^/]+\/issue\/INT-2548(\/|$)/)))
  })

  it("an open session's title sits in the top strip, follows its card's tabs, and leaves with the thread", async () => {
    render(<App bridge={createFixtureBridge(sampleSeed())} />)
    const working = await screen.findByRole('region', { name: 'Working' })
    expect(stripTitle()).toBeNull()

    fireEvent.click(await within(working).findByRole('button', { name: 'Open Vale: review gate' }))
    await waitFor(() => expect(stripTitle()).toHaveTextContent('Vale: review gate'))
    // Its Linear tickets (the fixture's five, three finished) lead the title there too.
    expect(stripTitle()!.textContent).toBe('3/5Vale: review gate')
    fireEvent.click(screen.getByRole('tab', { name: /Vale: integration suite/ }))
    await waitFor(() => expect(stripTitle()).toHaveTextContent('Vale: integration suite'))
    // Settings covers the session, and its title with it; Back brings both back.
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    await waitFor(() => expect(stripTitle()).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    await waitFor(() => expect(stripTitle()).toHaveTextContent('Vale: integration suite'))

    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    await waitFor(() => expect(stripTitle()).toBeNull())
  })

  it("a session with side sessions shows +N beside its whole title, whose list opens any of them; without any, nothing", async () => {
    const seed = sampleSeed()
    render(<App bridge={createFixtureBridge({ ...seed, settings: { ...seed.settings, 'ui.selected': 'session:outside:o9', 'ui.layout': 'top' } })} />)
    await waitFor(() => expect(stripTitle()).toHaveTextContent('Orbit: child sessions'))
    const link = await screen.findByRole('button', { name: '3 side sessions: show them' })
    expect(link.textContent).toBe('+3 side sessions')
    fireEvent.click(link)
    const list = screen.getByRole('list', { name: 'Sessions on this card' })
    fireEvent.click(within(list).getByRole('button', { name: 'Open Orbit: approval signal' }))
    await waitFor(() => expect(stripTitle()).toHaveTextContent('Orbit: approval signal'))
    // On a side session the same card's count stays, its list now leading with the top session.
    fireEvent.click(screen.getByRole('button', { name: '3 side sessions: show them' }))
    expect(within(screen.getByRole('list', { name: 'Sessions on this card' })).getAllByRole('listitem')[0]).toHaveTextContent('Orbit: child sessions')
    // A list left open does not follow to the next session (a tab picked from the keyboard presses nothing outside it).
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Sessions on this card' })).getByRole('tab', { name: /Orbit: todo due dates/ }))
    await waitFor(() => expect(stripTitle()).toHaveTextContent('Orbit: todo due dates'))
    expect(screen.queryByRole('list', { name: 'Sessions on this card' })).toBeNull()
    expect(screen.getByRole('button', { name: '3 side sessions: show them' })).toHaveAttribute('aria-expanded', 'false')
    // Settings covers the session, and the link with its title.
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: /side sessions: show them/ })).toBeNull())
  })

  it('a session with no side sessions shows its title alone', async () => {
    const seed = sampleSeed()
    render(<App bridge={createFixtureBridge({ ...seed, settings: { ...seed.settings, 'ui.selected': 'session:outside:o1', 'ui.layout': 'top' } })} />)
    await waitFor(() => expect(stripTitle()).toHaveTextContent('Check the MSA limitation of liability against our template'))
    expect(screen.queryByRole('button', { name: /side sessions: show them/ })).toBeNull()
  })

  it('a session gone quiet off the board keeps its title in the strip', async () => {
    const seed = sampleSeed()
    // Quiet for 40 days, o1 is off the board: no card names it.
    const old = new Date(Date.now() - 40 * 24 * 3_600_000).toISOString()
    const outside = seed.outside!.map((o) => (o.id === 'o1' ? { ...o, lastActivityAt: old, recordActivityAt: old } : o))
    render(<App bridge={createFixtureBridge({ ...seed, outside, settings: { ...seed.settings, 'ui.selected': 'session:outside:o1', 'ui.layout': 'top' } })} />)
    await screen.findByRole('heading', { name: 'Check the MSA limitation of liability against our template' })
    await waitFor(() => expect(stripTitle()).toHaveTextContent('Check the MSA limitation of liability against our template'))
  })

  it('only a session title cut to fit shows its whole title on hover, and only then leaves the drag region', () => {
    const { rerender } = render(
      <NavTabs view={BOARD} layout="top" title="Short title" onSelect={() => {}} />,
    )
    const strip = () => document.querySelector('[data-strip-title]')!
    // jsdom lays nothing out: a title that fits measures 0 wide inside 0.
    expect(strip()).not.toHaveAttribute('data-clipped')
    expect(tooltipOf(strip())).toBeNull()
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(900)
    const client = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(480)
    try {
      rerender(
        <NavTabs view={BOARD} layout="top" title="A much longer session title that is cut to fit" onSelect={() => {}} />,
      )
      expect(strip()).toHaveAttribute('data-clipped')
      expect(tooltipOf(strip())).toBe('A much longer session title that is cut to fit')
    } finally {
      scroll.mockRestore()
      client.mockRestore()
    }
  })

  it('the left rail shows no session title', () => {
    render(<NavTabs view={BOARD} layout="left" title="Vale: review gate" onSelect={() => {}} />)
    expect(screen.queryByText('Vale: review gate')).not.toBeInTheDocument()
  })

  it.each(['top', 'left'] as const)(
    'the %s layout is one tablist named Navigation holding exactly Home, Tasks, Agents, Sites and Shifts',
    (layout) => {
      render(<NavTabs view={BOARD} layout={layout} onSelect={() => {}} />)
      expect(screen.getAllByRole('tablist')).toEqual([nav()])
      expect(tabNames()).toEqual(['Home', 'Tasks', 'Agents', 'Sites', 'Shifts'])
      expect(nav()).toHaveAttribute('aria-orientation', layout === 'top' ? 'horizontal' : 'vertical')
      // No tab offers a context menu.
      fireEvent.contextMenu(screen.getByRole('tab', { name: 'Home' }))
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    },
  )

  it('the rail sits in the Main navigation landmark; the top strip has no landmark of its own', () => {
    const { rerender } = render(<NavTabs view={BOARD} layout="left" onSelect={() => {}} />)
    expect(within(screen.getByRole('navigation', { name: 'Main navigation' })).getByRole('tablist', { name: 'Navigation' })).toBeInTheDocument()
    rerender(<NavTabs view={BOARD} layout="top" onSelect={() => {}} />)
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument()
  })

  it('switching layout keeps selection and order, and both survive a restart', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'agents', 'ui.layout': 'top' } })
    const first = render(<App bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Agents/ })).toHaveAttribute('aria-selected', 'true'))
    // Shifts joins once the agent check finds Codex.
    await waitFor(() => expect(tabNames()).toEqual(['Home', 'Tasks', 'Agents', 'Sites', 'Shifts']))

    // The layout toggle is on the settings page's General section; Back returns to the tab it was opened from.
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    fireEvent.click(within(screen.getByRole('tabpanel')).getByRole('radio', { name: 'Left' }))
    await waitFor(() => expect(nav()).toHaveAttribute('aria-orientation', 'vertical'))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Agents/ })).toHaveAttribute('aria-selected', 'true'))
    expect(tabNames()).toEqual(['Home', 'Tasks', 'Agents', 'Sites', 'Shifts'])
    await waitFor(async () => expect(await bridge.settings.get('ui.layout')).toBe('left'))

    first.unmount()
    render(<App bridge={bridge} />)
    await waitFor(() => expect(nav()).toHaveAttribute('aria-orientation', 'vertical'))
    expect(screen.getByRole('tab', { name: /^Agents/ })).toHaveAttribute('aria-selected', 'true')
  })

  it.each(['top', 'left'] as const)('icon-only labels in the %s layout keep every tab named and tooltipped, but show no names', (layout) => {
    render(<NavTabs view={BOARD} layout={layout} labels="icons" forYouCount={2} onSelect={() => {}} />)
    const strip = within(nav())
    // Accessible names and tooltips say what each tab is; the due count still shows.
    expect(tooltipOf(strip.getByRole('tab', { name: 'Home' }))).toBe('Home')
    expect(tooltipOf(strip.getByRole('tab', { name: 'Tasks 2' }))).toBe('Tasks')
    expect(tooltipOf(strip.getByRole('tab', { name: /^Agents/ }))).toBe('Agents')
    expect(tooltipOf(strip.getByRole('tab', { name: 'Sites' }))).toBe('Sites')
    expect(tooltipOf(strip.getByRole('tab', { name: 'Shifts' }))).toBe('Shifts')
    expect(strip.getAllByRole('tab')).toHaveLength(5)
    // Each tab shows an icon, and every name is only in screen-reader text (VisuallyHidden).
    for (const tab of strip.getAllByRole('tab')) expect(tab.querySelector('svg')).not.toBeNull()
    for (const words of ['Home', 'Tasks', 'Agents', 'Sites', 'Shifts']) {
      expect(screen.getAllByText(words).map((el) => el.className)).toEqual([expect.stringMatching(/hidden/)])
    }
  })

  it('text labels (the default) name every tab with no tooltip', () => {
    render(<NavTabs view={BOARD} layout="top" onSelect={() => {}} />)
    const home = screen.getByRole('tab', { name: 'Home' })
    expect(tooltipOf(home)).toBeNull()
    expect(home.querySelector('svg')).toBeNull()
    expect(tabNames()).toEqual(['Home', 'Tasks', 'Agents', 'Sites', 'Shifts'])
  })

  it('the Top nav setting switches the strip to icons, persists, and survives a restart', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'agents', 'ui.layout': 'top' } })
    const first = render(<App bridge={bridge} />)
    // The stored view is in first: a view that arrives after the gear is pressed leaves Settings for it.
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Agents/ })).toHaveAttribute('aria-selected', 'true'))
    expect(tooltipOf(screen.getByRole('tab', { name: 'Home' }))).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Top nav labels' })).getByRole('radio', { name: 'Icons' }))
    await pollUntil(() => expect(tooltipOf(screen.getByRole('tab', { name: 'Home' }))).toBe('Home'))
    await waitFor(async () => expect(await bridge.settings.get('ui.topLabels')).toBe('icons'))
    // The left nav's own setting is untouched.
    expect(await bridge.settings.get('ui.railLabels')).toBeNull()

    first.unmount()
    render(<App bridge={bridge} />)
    await pollUntil(() => expect(tooltipOf(screen.getByRole('tab', { name: /^Agents/ }))).toBe('Agents'))
    expect(screen.getByRole('tab', { name: /^Agents/ })).toHaveAttribute('aria-selected', 'true')
  })

  it('in the left layout, Top nav and Left nav are set apart: one changes only its own nav', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'agents', 'ui.layout': 'left', 'ui.topLabels': 'icons' } })
    render(<App bridge={bridge} />)
    // Top nav icons does not fold the rail: its tabs keep their names.
    const rail = await screen.findByRole('navigation', { name: 'Main navigation' })
    expect(rail).toHaveAttribute('data-labels', 'text')
    expect(tooltipOf(within(rail).getByRole('tab', { name: 'Home' }))).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Left nav labels' })).getByRole('radio', { name: 'Icons' }))
    await waitFor(() => expect(rail).toHaveAttribute('data-labels', 'icons'))
    expect(tooltipOf(within(rail).getByRole('tab', { name: 'Home' }))).toBe('Home')
    await waitFor(async () => expect(await bridge.settings.get('ui.railLabels')).toBe('icons'))
    expect(await bridge.settings.get('ui.topLabels')).toBe('icons')
  })

  it.each([
    ['Layout', 'ui.layout', 'Tab layout', 'Left', 'Top', 'top'],
    ['Top nav', 'ui.topLabels', 'Top nav labels', 'Icons', 'Text', null],
  ])('a %s pick that cannot be saved goes back to what was stored and says why', async (_, key, group, pick, kept, stored) => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'agents', 'ui.layout': 'top' } })
    const set = bridge.settings.set.bind(bridge.settings)
    vi.spyOn(bridge.settings, 'set').mockImplementation((k, value) => (k === key ? Promise.reject(new Error('disk full')) : set(k, value)))
    render(<App bridge={bridge} />)
    // The stored view is in first: a view that arrives after the gear is pressed leaves Settings for it.
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Agents/ })).toHaveAttribute('aria-selected', 'true'))
    const panel = within(await openSettingsSection('General'))
    const toggles = within(panel.getByRole('radiogroup', { name: group }))
    fireEvent.click(toggles.getByRole('radio', { name: pick }))
    expect(await panel.findByText('Not saved: disk full')).toBeInTheDocument()
    expect(toggles.getByRole('radio', { name: kept })).toHaveAttribute('aria-checked', 'true')
    // The shell is as it was: the top strip, with text labels.
    expect(nav()).toHaveAttribute('aria-orientation', 'horizontal')
    expect(tooltipOf(screen.getByRole('tab', { name: 'Home' }))).toBeNull()
    expect(await bridge.settings.get(key)).toBe(stored)
  })

  const base = { view: BOARD, onSelect: vi.fn() }

  it.each(['top', 'left'] as const)('the %s layout has no New button: sessions start from the prompt box, todos from Tasks', (layout) => {
    render(<NavTabs layout={layout} {...base} />)
    expect(screen.queryByRole('button', { name: 'New' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /^New\b/ })).not.toBeInTheDocument()
  })

  it.each(['top', 'left'] as const)('Tasks sits after Home in the %s layout and selects', (layout) => {
    const onSelect = vi.fn()
    render(<NavTabs layout={layout} {...base} onSelect={onSelect} />)
    expect(tabNames().slice(0, 2)).toEqual(['Home', 'Tasks'])
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    expect(onSelect).toHaveBeenCalledWith(FOR_YOU)
  })

  it.each(['top', 'left'] as const)('Agents sits after Tasks in the %s layout, always shown, and selects', (layout) => {
    const onSelect = vi.fn()
    // Nothing standing: the tab is there all the same, so the tab after it never moves.
    render(<NavTabs layout={layout} {...base} onSelect={onSelect} />)
    expect(tabNames()).toEqual(['Home', 'Tasks', 'Agents', 'Sites', 'Shifts'])
    fireEvent.click(screen.getByRole('tab', { name: /^Agents/ }))
    expect(onSelect).toHaveBeenCalledWith(AGENTS)
  })

  it.each(['top', 'left'] as const)('Sites sits after Agents in the %s layout, always shown, and selects', (layout) => {
    const onSelect = vi.fn()
    // Nothing published needs to be known: the tab is there all the same.
    render(<NavTabs layout={layout} {...base} onSelect={onSelect} />)
    expect(tabNames()).toEqual(['Home', 'Tasks', 'Agents', 'Sites', 'Shifts'])
    fireEvent.click(screen.getByRole('tab', { name: 'Sites' }))
    expect(onSelect).toHaveBeenCalledWith(SITES)
  })

  it.each(['top', 'left'] as const)('Shifts sits last in the %s layout, selects, stays lit on a picked shift, and hides when it cannot run', (layout) => {
    const onSelect = vi.fn()
    const view = render(<NavTabs layout={layout} {...base} onSelect={onSelect} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Shifts' }))
    expect(onSelect).toHaveBeenCalledWith(SHIFTS)
    view.rerender(<NavTabs layout={layout} {...base} view={shiftView('shift-1')} onSelect={onSelect} />)
    expect(screen.getByRole('tab', { name: 'Shifts' })).toHaveAttribute('aria-selected', 'true')
    view.rerender(<NavTabs layout={layout} {...base} shifts={false} onSelect={onSelect} />)
    expect(tabNames()).toEqual(['Home', 'Tasks', 'Agents', 'Sites'])
  })

  it('the strip\'s arrow keys walk Home, Tasks, Agents, Sites and Shifts and wrap at either end; Home and End go to the ends', () => {
    const onSelect = vi.fn()
    const { rerender } = render(<NavTabs layout="top" {...base} view={FOR_YOU} onSelect={onSelect} />)
    const strip = nav()
    fireEvent.keyDown(strip, { key: 'ArrowRight' })
    expect(onSelect).toHaveBeenLastCalledWith(AGENTS)
    rerender(<NavTabs layout="top" {...base} view={AGENTS} onSelect={onSelect} />)
    fireEvent.keyDown(strip, { key: 'ArrowRight' })
    expect(onSelect).toHaveBeenLastCalledWith(SITES)
    rerender(<NavTabs layout="top" {...base} view={SITES} onSelect={onSelect} />)
    fireEvent.keyDown(strip, { key: 'ArrowRight' })
    expect(onSelect).toHaveBeenLastCalledWith(SHIFTS)
    rerender(<NavTabs layout="top" {...base} view={SHIFTS} onSelect={onSelect} />)
    fireEvent.keyDown(strip, { key: 'ArrowRight' })
    expect(onSelect).toHaveBeenLastCalledWith(BOARD)
    fireEvent.keyDown(strip, { key: 'ArrowLeft' })
    expect(onSelect).toHaveBeenLastCalledWith(SITES)
    fireEvent.keyDown(strip, { key: 'Home' })
    expect(onSelect).toHaveBeenLastCalledWith(BOARD)
    rerender(<NavTabs layout="top" {...base} view={BOARD} onSelect={onSelect} />)
    fireEvent.keyDown(strip, { key: 'ArrowLeft' })
    expect(onSelect).toHaveBeenLastCalledWith(SHIFTS)
    fireEvent.keyDown(strip, { key: 'End' })
    expect(onSelect).toHaveBeenLastCalledWith(SHIFTS)
  })

  it('Agents is selected only when it is the selection', () => {
    render(<NavTabs layout="top" {...base} view={AGENTS} />)
    expect(screen.getByRole('tab', { name: /^Agents/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: /Tasks/ })).toHaveAttribute('aria-selected', 'false')
    expect(screen.getByRole('tab', { name: 'Home' })).toHaveAttribute('aria-selected', 'false')
  })

  it('Agents is a persisted selection that survives a restart and shows its page', async () => {
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'agents' } })
    const first = render(<App bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Agents/ })).toHaveAttribute('aria-selected', 'true'))
    expect(screen.getByRole('heading', { name: 'Agents' })).toBeInTheDocument()
    first.unmount()
    render(<App bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Agents/ })).toHaveAttribute('aria-selected', 'true'))
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('for-you'))
    fireEvent.click(screen.getByRole('tab', { name: /^Agents/ }))
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('agents'))
  })

  it('Tasks is selected only when it is the selection', () => {
    render(<NavTabs layout="top" {...base} view={FOR_YOU} />)
    expect(screen.getByRole('tab', { name: /Tasks/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Home' })).toHaveAttribute('aria-selected', 'false')
  })

  it.each(['top', 'left'] as const)('the Tasks count shows only when due or overdue items exist (%s)', (layout) => {
    const view = render(<NavTabs layout={layout} {...base} forYouCount={0} />)
    expect(screen.getByRole('tab', { name: /Tasks/ }).textContent).toBe('Tasks')
    view.rerender(<NavTabs layout={layout} {...base} forYouCount={3} />)
    expect(screen.getByRole('tab', { name: /Tasks/ }).textContent).toContain('3')
  })

  it.each(['top', 'left'] as const)('the Agents count shows only while something runs, on Agents alone (%s)', (layout) => {
    const view = render(<NavTabs layout={layout} {...base} agentsCount={0} />)
    expect(screen.getByRole('tab', { name: /Agents/ }).textContent).toBe('Agents')
    view.rerender(<NavTabs layout={layout} {...base} agentsCount={4} />)
    expect(screen.getByRole('tab', { name: /Agents/ }).textContent).toBe('Agents4')
    // The count is Agents' own: Tasks and the rest show none.
    expect(screen.getByRole('tab', { name: /Tasks/ }).textContent).toBe('Tasks')
    expect(screen.getByRole('tab', { name: /Sites/ }).textContent).toBe('Sites')
  })

  it('Tasks is a persisted selection that survives a restart and never reads as Home', async () => {
    // The stored strings stay 'board', 'for-you', 'agents', 'sites' or a session's.
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'for-you' } })
    const first = render(<App bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('tab', { name: /Tasks/ })).toHaveAttribute('aria-selected', 'true'))
    expect(screen.getByRole('heading', { name: 'Tasks' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Home' })).toHaveAttribute('aria-selected', 'false')
    first.unmount()
    render(<App bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('tab', { name: /Tasks/ })).toHaveAttribute('aria-selected', 'true'))
    fireEvent.click(screen.getByRole('tab', { name: /^Agents/ }))
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('agents'))
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('for-you'))
  })

  it('an overdue open todo shows its count on the Tasks tab', async () => {
    const todo = (id: string, dueOn: string | null, state: 'open' | 'done' = 'open') => ({
      id, text: id, dueOn, origin: 'manual' as const, source: null, state, kind: 'yours' as const,
      createdBy: 'chad' as const, createdAt: '2026-11-01T00:00:00Z', closedAt: null, closedBy: null, closeWhy: null, lastEvent: null,
      groupId: null, sent: null, screen: null,
    })
    const bridge = createFixtureBridge({
      todos: [todo('a', '2020-01-01'), todo('b', null), todo('c', '2999-01-01'), todo('d', '2020-01-01', 'done')],
    })
    render(<App bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('tab', { name: /Tasks/ }).textContent).toBe('Tasks1'))
  })

  it('Right pressed five times from Home walks every tab and wraps to Home, focus following', async () => {
    const onSelect = vi.fn()
    const navTab = (name: string | RegExp) => within(nav()).getByRole('tab', { name })
    function Strip() {
      const [view, setView] = useState<View>(BOARD)
      return <NavTabs layout="top" view={view} onSelect={(v) => (onSelect(v), setView(v))} />
    }
    render(<Strip />)
    navTab('Home').focus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    await waitFor(() => expect(navTab('Tasks')).toHaveFocus())
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    await waitFor(() => expect(navTab('Agents')).toHaveFocus())
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    await waitFor(() => expect(navTab('Sites')).toHaveFocus())
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    await waitFor(() => expect(navTab('Shifts')).toHaveFocus())
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    await waitFor(() => expect(navTab('Home')).toHaveFocus())
    expect(onSelect.mock.calls.map(([v]) => v)).toEqual([FOR_YOU, AGENTS, SITES, SHIFTS, BOARD])
  })
})
