import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/goals.fixture'
import { GoalTabs } from '../../src/renderer/tabs/GoalTabs'
import { AGENTS, BOARD, FOR_YOU, goalView, SITES } from '../../src/renderer/views'
import type { View } from '../../src/renderer/views'
import { goal } from './helpers'
import { openSettingsSection } from './settingsPage'
import { pollUntil, tooltipOf } from './tooltip'

const three = [
  goal({ id: 'g1', title: 'RFP response', tabPosition: 0 }),
  goal({ id: 'g2', title: 'Pricing model', tabPosition: 1, icon: 'rocket' }),
  goal({ id: 'g3', title: 'Board deck', tabPosition: 2, icon: 'briefcase' }),
]

const tabNames = () =>
  within(screen.getByRole('tablist', { name: 'Goals' }))
    .getAllByRole('tab')
    .map((t) => t.textContent)

/** The open session's title in the top strip, when one shows. */
const stripTitle = () => document.querySelector('[data-strip-title]')

describe('GoalTabs', () => {
  it('editing icon and color from the tab menu updates the goal', async () => {
    const onUpdate = vi.fn()
    render(
      <GoalTabs
        goals={three}
        view={goalView('g1')}
        layout="top"
        onSelect={vi.fn()}
        onReorder={vi.fn()}
        onClose={vi.fn()}
        onUpdate={onUpdate}
      />,
    )
    fireEvent.contextMenu(screen.getByRole('tab', { name: /Pricing model/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit icon and color' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit goal' })
    expect(within(dialog).getByRole('radio', { name: 'Rocket' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Flag' }))
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Emerald' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith('g2', { title: 'Pricing model', icon: 'flag', color: 'fg-data-emerald' }),
    )
  })

  it('moving a tab later reorders the open tabs', () => {
    const onReorder = vi.fn()
    render(
      <GoalTabs
        goals={three}
        view={goalView('g1')}
        layout="left"
        onSelect={vi.fn()}
        onReorder={onReorder}
        onClose={vi.fn()}
        onUpdate={vi.fn()}
      />,
    )
    fireEvent.contextMenu(screen.getByRole('tab', { name: /RFP response/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move down' }))
    expect(onReorder).toHaveBeenCalledWith(['g2', 'g1', 'g3'])
  })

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
      <GoalTabs goals={three} view={BOARD} layout="top" title="Short title" onSelect={() => {}} onReorder={() => {}} onClose={() => {}} onUpdate={() => {}} />,
    )
    const strip = () => document.querySelector('[data-strip-title]')!
    // jsdom lays nothing out: a title that fits measures 0 wide inside 0.
    expect(strip()).not.toHaveAttribute('data-clipped')
    expect(tooltipOf(strip())).toBeNull()
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(900)
    const client = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(480)
    try {
      rerender(
        <GoalTabs goals={three} view={BOARD} layout="top" title="A much longer session title that is cut to fit" onSelect={() => {}} onReorder={() => {}} onClose={() => {}} onUpdate={() => {}} />,
      )
      expect(strip()).toHaveAttribute('data-clipped')
      expect(tooltipOf(strip())).toBe('A much longer session title that is cut to fit')
    } finally {
      scroll.mockRestore()
      client.mockRestore()
    }
  })

  it('the left rail shows no session title', () => {
    render(
      <GoalTabs goals={three} view={BOARD} layout="left" title="Vale: review gate" onSelect={() => {}} onReorder={() => {}} onClose={() => {}} onUpdate={() => {}} />,
    )
    expect(screen.queryByText('Vale: review gate')).not.toBeInTheDocument()
  })

  it('switching layout keeps selection and order, and both survive a restart', async () => {
    const bridge = createFixtureBridge({ goals: three, settings: { 'ui.selected': 'g2', 'ui.layout': 'top' } })
    const first = render(<App bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('tab', { name: /Pricing model/ })).toHaveAttribute('aria-selected', 'true'))
    expect(tabNames()).toEqual(['Home', 'Tasks', 'Agents', 'Sites', expect.stringMatching(/^RFP response/), expect.stringMatching(/^Pricing model/), expect.stringMatching(/^Board deck/)])

    // The layout toggle is on the settings page's General section; Back returns to the goal it was opened from.
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    fireEvent.click(within(screen.getByRole('tabpanel')).getByRole('radio', { name: 'Left' }))
    await waitFor(() => expect(screen.getByRole('tablist', { name: 'Goals' })).toHaveAttribute('aria-orientation', 'vertical'))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: /Pricing model/ })).toHaveAttribute('aria-selected', 'true'))
    expect(tabNames()).toEqual(['Home', 'Tasks', 'Agents', 'Sites', expect.stringMatching(/^RFP response/), expect.stringMatching(/^Pricing model/), expect.stringMatching(/^Board deck/)])
    await waitFor(async () => expect(await bridge.settings.get('ui.layout')).toBe('left'))

    first.unmount()
    render(<App bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('tablist', { name: 'Goals' })).toHaveAttribute('aria-orientation', 'vertical'))
    expect(screen.getByRole('tab', { name: /Pricing model/ })).toHaveAttribute('aria-selected', 'true')
  })

  it.each(['top', 'left'] as const)('icon-only labels in the %s layout keep every tab named and tooltipped, but show no names', (layout) => {
    const goals = [goal({ id: 'g1', title: 'RFP response', tabPosition: 0, status: 'needs_you' }), goal({ id: 'g2', title: 'Pricing model', tabPosition: 1 })]
    render(
      <GoalTabs goals={goals} view={BOARD} layout={layout} labels="icons" forYouCount={2} onSelect={() => {}} onReorder={() => {}} onClose={() => {}} onUpdate={() => {}} />,
    )
    const strip = within(screen.getByRole('tablist', { name: 'Goals' }))
    // Accessible names and tooltips say what each tab is; a goal's status and the due count still show.
    expect(tooltipOf(strip.getByRole('tab', { name: 'Home' }))).toBe('Home')
    expect(tooltipOf(strip.getByRole('tab', { name: 'Tasks 2' }))).toBe('Tasks')
    expect(tooltipOf(strip.getByRole('tab', { name: 'Agents' }))).toBe('Agents')
    expect(tooltipOf(strip.getByRole('tab', { name: 'Sites' }))).toBe('Sites')
    expect(tooltipOf(strip.getByRole('tab', { name: 'RFP response Needs you' }))).toBe('RFP response · Needs you')
    expect(tooltipOf(strip.getByRole('tab', { name: 'Pricing model' }))).toBe('Pricing model')
    // Each tab shows an icon, and every name and status is only in screen-reader text (VisuallyHidden).
    for (const tab of strip.getAllByRole('tab')) expect(tab.querySelector('svg')).not.toBeNull()
    for (const words of ['Home', 'Tasks', 'Agents', 'Sites', 'RFP response', 'Pricing model', 'Needs you']) {
      expect(screen.getAllByText(words).map((el) => el.className)).toEqual([expect.stringMatching(/hidden/)])
    }
  })

  it('text labels (the default) name every tab with no tooltip', () => {
    render(<GoalTabs goals={three} view={BOARD} layout="top" onSelect={() => {}} onReorder={() => {}} onClose={() => {}} onUpdate={() => {}} />)
    const home = screen.getByRole('tab', { name: 'Home' })
    expect(tooltipOf(home)).toBeNull()
    expect(home.querySelector('svg')).toBeNull()
    expect(tabNames().slice(0, 4)).toEqual(['Home', 'Tasks', 'Agents', 'Sites'])
  })

  it('the Top nav setting switches the strip to icons, persists, and survives a restart', async () => {
    const bridge = createFixtureBridge({ goals: three, settings: { 'ui.selected': 'g2', 'ui.layout': 'top' } })
    const first = render(<App bridge={bridge} />)
    await pollUntil(() => expect(tooltipOf(screen.getByRole('tab', { name: 'Home' }))).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Top nav labels' })).getByRole('radio', { name: 'Icons' }))
    await pollUntil(() => expect(tooltipOf(screen.getByRole('tab', { name: 'Home' }))).toBe('Home'))
    await waitFor(async () => expect(await bridge.settings.get('ui.topLabels')).toBe('icons'))
    // The left nav's own setting is untouched.
    expect(await bridge.settings.get('ui.railLabels')).toBeNull()

    first.unmount()
    render(<App bridge={bridge} />)
    await pollUntil(() => expect(tooltipOf(screen.getByRole('tab', { name: /Pricing model/ }))).toBe('Pricing model'))
    expect(screen.getByRole('tab', { name: /Pricing model/ })).toHaveAttribute('aria-selected', 'true')
  })

  it('in the left layout, Top nav and Left nav are set apart: one changes only its own nav', async () => {
    const bridge = createFixtureBridge({ goals: three, settings: { 'ui.selected': 'g2', 'ui.layout': 'left', 'ui.topLabels': 'icons' } })
    render(<App bridge={bridge} />)
    // Top nav icons does not fold the rail: its tabs keep their names.
    const rail = await screen.findByRole('navigation', { name: 'Goal navigation' })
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
    const bridge = createFixtureBridge({ goals: three, settings: { 'ui.selected': 'g2', 'ui.layout': 'top' } })
    const set = bridge.settings.set.bind(bridge.settings)
    vi.spyOn(bridge.settings, 'set').mockImplementation((k, value) => (k === key ? Promise.reject(new Error('disk full')) : set(k, value)))
    render(<App bridge={bridge} />)
    const panel = within(await openSettingsSection('General'))
    const toggles = within(panel.getByRole('radiogroup', { name: group }))
    fireEvent.click(toggles.getByRole('radio', { name: pick }))
    expect(await panel.findByText('Not saved: disk full')).toBeInTheDocument()
    expect(toggles.getByRole('radio', { name: kept })).toHaveAttribute('aria-checked', 'true')
    // The shell is as it was: the top strip, with text labels.
    expect(screen.getByRole('tablist', { name: 'Goals' })).toHaveAttribute('aria-orientation', 'horizontal')
    expect(tooltipOf(screen.getByRole('tab', { name: 'Home' }))).toBeNull()
    expect(await bridge.settings.get(key)).toBe(stored)
  })

  it('closing a tab removes it from the strip but card stays on board', async () => {
    const bridge = createFixtureBridge({ goals: three, settings: { 'ui.selected': 'g3' } })
    render(<App bridge={bridge} />)
    await screen.findByRole('tab', { name: /Board deck/ })

    fireEvent.contextMenu(screen.getByRole('tab', { name: /Board deck/ }))
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Close tab' }))
    })
    await waitFor(() => expect(screen.queryByRole('tab', { name: /Board deck/ })).not.toBeInTheDocument())
    // Closing the selected tab falls back to the board.
    expect(screen.getByRole('tab', { name: 'Home' })).toHaveAttribute('aria-selected', 'true')
    expect(within(screen.getByRole('region', { name: 'Recent · Idle' })).getByText('Board deck')).toBeInTheDocument()
  })

  const base = {
    view: BOARD, onSelect: vi.fn(), onReorder: vi.fn(), onClose: vi.fn(), onUpdate: vi.fn(),
  }

  it.each(['top', 'left'] as const)('the %s layout has no New button: goals start from the prompt box, todos from Tasks', (layout) => {
    render(<GoalTabs goals={three} layout={layout} {...base} />)
    expect(screen.queryByRole('button', { name: 'New' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /New (Goal|Todo)/ })).not.toBeInTheDocument()
  })

  it.each(['top', 'left'] as const)('Tasks sits after Home in the %s layout and selects', (layout) => {
    const onSelect = vi.fn()
    render(<GoalTabs goals={three} layout={layout} {...base} onSelect={onSelect} />)
    expect(tabNames().slice(0, 2)).toEqual(['Home', 'Tasks'])
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    expect(onSelect).toHaveBeenCalledWith(FOR_YOU)
  })

  it.each(['top', 'left'] as const)('Agents sits after Tasks in the %s layout, always shown, and selects', (layout) => {
    const onSelect = vi.fn()
    // No goals and nothing standing: the tab is there all the same, so the tabs after it never move.
    render(<GoalTabs goals={[]} layout={layout} {...base} onSelect={onSelect} />)
    expect(tabNames()).toEqual(['Home', 'Tasks', 'Agents', 'Sites'])
    fireEvent.click(screen.getByRole('tab', { name: 'Agents' }))
    expect(onSelect).toHaveBeenCalledWith(AGENTS)
  })

  it.each(['top', 'left'] as const)('Sites sits after Agents in the %s layout, always shown, and selects', (layout) => {
    const onSelect = vi.fn()
    // Nothing published needs to be known: the tab is there all the same, before the goals, so they never move.
    render(<GoalTabs goals={three} layout={layout} {...base} onSelect={onSelect} />)
    expect(tabNames().slice(0, 5)).toEqual(['Home', 'Tasks', 'Agents', 'Sites', expect.stringMatching(/^RFP response/)])
    fireEvent.click(screen.getByRole('tab', { name: 'Sites' }))
    expect(onSelect).toHaveBeenCalledWith(SITES)
  })

  it('the strip\'s arrow keys walk Home, Tasks, Agents, Sites, then the goals, and wrap at either end', () => {
    const onSelect = vi.fn()
    const { rerender } = render(<GoalTabs goals={three} layout="top" {...base} view={FOR_YOU} onSelect={onSelect} />)
    const strip = screen.getByRole('tablist', { name: 'Goals' })
    fireEvent.keyDown(strip, { key: 'ArrowRight' })
    expect(onSelect).toHaveBeenLastCalledWith(AGENTS)
    rerender(<GoalTabs goals={three} layout="top" {...base} view={AGENTS} onSelect={onSelect} />)
    fireEvent.keyDown(strip, { key: 'ArrowRight' })
    expect(onSelect).toHaveBeenLastCalledWith(SITES)
    rerender(<GoalTabs goals={three} layout="top" {...base} view={SITES} onSelect={onSelect} />)
    fireEvent.keyDown(strip, { key: 'ArrowRight' })
    expect(onSelect).toHaveBeenLastCalledWith(goalView('g1'))
    fireEvent.keyDown(strip, { key: 'ArrowLeft' })
    expect(onSelect).toHaveBeenLastCalledWith(AGENTS)
    rerender(<GoalTabs goals={three} layout="top" {...base} view={BOARD} onSelect={onSelect} />)
    fireEvent.keyDown(strip, { key: 'ArrowLeft' })
    expect(onSelect).toHaveBeenLastCalledWith(goalView('g3'))
  })

  it('Agents is selected only when it is the selection', () => {
    render(<GoalTabs goals={three} layout="top" {...base} view={AGENTS} />)
    expect(screen.getByRole('tab', { name: 'Agents' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: /Tasks/ })).toHaveAttribute('aria-selected', 'false')
    expect(screen.getByRole('tab', { name: 'Home' })).toHaveAttribute('aria-selected', 'false')
  })

  it('Agents is a persisted selection that survives a restart and shows its page', async () => {
    const bridge = createFixtureBridge({ goals: three, settings: { 'ui.selected': 'agents' } })
    const first = render(<App bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Agents' })).toHaveAttribute('aria-selected', 'true'))
    expect(screen.getByRole('heading', { name: 'Agents' })).toBeInTheDocument()
    first.unmount()
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: /RFP response/ }))
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('g1'))
    fireEvent.click(screen.getByRole('tab', { name: 'Agents' }))
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('agents'))
  })

  it('Tasks is selected only when it is the selection', () => {
    render(<GoalTabs goals={three} layout="top" {...base} view={FOR_YOU} />)
    expect(screen.getByRole('tab', { name: /Tasks/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Home' })).toHaveAttribute('aria-selected', 'false')
  })

  it.each(['top', 'left'] as const)('the Tasks count shows only when due or overdue items exist (%s)', (layout) => {
    const view = render(<GoalTabs goals={three} layout={layout} {...base} forYouCount={0} />)
    expect(screen.getByRole('tab', { name: /Tasks/ }).textContent).toBe('Tasks')
    view.rerender(<GoalTabs goals={three} layout={layout} {...base} forYouCount={3} />)
    expect(screen.getByRole('tab', { name: /Tasks/ }).textContent).toContain('3')
  })

  it('Tasks is a persisted selection that survives a restart and never reads as a goal or Home', async () => {
    // The stored strings stay 'board', 'for-you' or a goal id.
    const bridge = createFixtureBridge({ goals: three, settings: { 'ui.selected': 'for-you' } })
    const first = render(<App bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('tab', { name: /Tasks/ })).toHaveAttribute('aria-selected', 'true'))
    expect(screen.getByRole('heading', { name: 'Tasks' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Home' })).toHaveAttribute('aria-selected', 'false')
    first.unmount()
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: /RFP response/ }))
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('g1'))
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('for-you'))
  })

  it('an overdue open todo shows its count on the Tasks tab', async () => {
    const todo = (id: string, dueOn: string | null, state: 'open' | 'done' = 'open') => ({
      id, text: id, dueOn, goalId: null, origin: 'manual' as const, source: null, state,
      createdBy: 'chad' as const, createdAt: '2026-11-01T00:00:00Z', closedAt: null, closedBy: null, lastEvent: null,
      groupId: null, sent: null, screen: null,
    })
    const bridge = createFixtureBridge({
      goals: three,
      todos: [todo('a', '2020-01-01'), todo('b', null), todo('c', '2999-01-01'), todo('d', '2020-01-01', 'done')],
    })
    render(<App bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('tab', { name: /Tasks/ }).textContent).toBe('Tasks1'))
  })

  it('Right pressed four times from Home moves four tabs along, focus following', async () => {
    const onSelect = vi.fn()
    const goalTab = (name: string | RegExp) => within(screen.getByRole('tablist', { name: 'Goals' })).getByRole('tab', { name })
    function Strip() {
      const [view, setView] = useState<View>(BOARD)
      return (
        <GoalTabs
          layout="top"
          goals={three}
          view={view}
          onSelect={(v) => (onSelect(v), setView(v))}
          onReorder={vi.fn()}
          onClose={vi.fn()}
          onUpdate={vi.fn()}
        />
      )
    }
    render(<Strip />)
    goalTab('Home').focus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    await waitFor(() => expect(goalTab('Tasks')).toHaveFocus())
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    await waitFor(() => expect(goalTab('Agents')).toHaveFocus())
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    await waitFor(() => expect(goalTab('Sites')).toHaveFocus())
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    await waitFor(() => expect(goalTab(/RFP response/)).toHaveFocus())
    expect(onSelect.mock.calls.map(([v]) => v)).toEqual([FOR_YOU, AGENTS, SITES, goalView('g1')])
  })
})
