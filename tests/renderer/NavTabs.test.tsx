import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed, withAgentPreview } from '../../src/renderer/fixtures/orbit.fixture'
import { NavTabs } from '../../src/renderer/tabs/NavTabs'
import { AGENTS, BOARD, FOR_YOU, PLAN, SHIFTS, SITES, shiftRunView } from '../../src/renderer/views'
import type { View } from '../../src/renderer/views'
import { findFamilyPanel, sideRow } from './familyPanel'
import { openSettingsSection } from './settingsPage'
import { pollUntil, tooltipOf } from './tooltip'

/** The navigation's tablist, in the top strip or the left rail. */
const nav = () => screen.getByRole('tablist', { name: 'Navigation' })
const tabNames = () =>
  within(nav())
    .getAllByRole('tab')
    .map((t) => t.textContent)

describe('NavTabs', () => {
  it("a card's ticket chip opens the chosen ticket through the shell's bridge", async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const opened = vi.spyOn(bridge, 'openExternal')
    render(<App bridge={bridge} />)
    const working = await screen.findByRole('region', { name: 'Working' })
    fireEvent.click(await within(working).findByRole('button', { name: '5 Linear tickets, 3 done' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /^DEMO-31 · / }))
    await waitFor(() => expect(opened).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/linear\.app\/[^/]+\/issue\/DEMO-31(\/|$)/)))
  })

  it.each(['top', 'left'] as const)('keeps the session path in the breadcrumb and switching in the panel in %s navigation', async (layout) => {
    const seed = sampleSeed()
    render(<App bridge={createFixtureBridge({ ...seed, settings: { ...seed.settings, 'ui.layout': layout } })} />)
    const working = await screen.findByRole('region', { name: 'Working' })
    fireEvent.click(await within(working).findByRole('button', { name: 'Open Harbor: review gate' }))
    const trail = () => screen.queryByRole('navigation', { name: 'Breadcrumb' })
    await waitFor(() => expect(trail()).toHaveTextContent('Harbor: review gate'))
    expect(nav().parentElement).not.toHaveTextContent('Harbor: review gate')
    expect(screen.queryByRole('button', { name: /side sessions?: show them/ })).toBeNull()
    expect(await screen.findByRole('button', { name: '5 Linear tickets, 3 done' })).toBeInTheDocument()
    fireEvent.click(sideRow(await findFamilyPanel(), 'Harbor: integration suite'))
    await waitFor(() => expect(trail()).toHaveTextContent('Harbor: integration suite'))
    expect(nav().parentElement).not.toHaveTextContent('Harbor: integration suite')
    const hide = screen.getByRole('button', { name: /^Hide side sessions/ })
    hide.focus()
    fireEvent.click(hide)
    const show = screen.getByRole('button', { name: /^Show side sessions/ })
    expect(show).toHaveFocus()
    const rail = within(screen.getByRole('navigation', { name: /^Side sessions/ }))
    fireEvent.click(rail.getByRole('button', { name: /^Harbor: review gate/ }))
    await waitFor(() => expect(trail()).not.toHaveTextContent('Harbor: integration suite'))
    fireEvent.click(rail.getByRole('button', { name: /^Harbor: integration suite/ }))
    await waitFor(() => expect(trail()).toHaveTextContent('Harbor: integration suite'))
    show.focus()
    fireEvent.click(show)
    expect(screen.getByRole('button', { name: /^Hide side sessions/ })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    await waitFor(() => expect(trail()).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    await waitFor(() => expect(trail()).toHaveTextContent('Harbor: integration suite'))
    const home = layout === 'top' ? screen.getByRole('tab', { name: 'Home' }) : within(trail()!).getByRole('button', { name: 'Home' })
    fireEvent.click(home)
    await waitFor(() => expect(trail()).toBeNull())
  })

  it('a session gone quiet off the board keeps its title in the breadcrumb', async () => {
    const seed = sampleSeed()
    // Quiet for 40 days, o1 is off the board: no card names it.
    const old = new Date(Date.now() - 40 * 24 * 3_600_000).toISOString()
    const outside = seed.outside!.map((o) => (o.id === 'o1' ? { ...o, lastActivityAt: old, recordActivityAt: old } : o))
    render(<App bridge={createFixtureBridge({ ...seed, outside, settings: { ...seed.settings, 'ui.selected': 'session:outside:o1', 'ui.layout': 'top' } })} />)
    await screen.findByRole('heading', { name: 'Check the MSA limitation of liability against our template' })
    await waitFor(() => expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toHaveTextContent('Check the MSA limitation of liability against our template'))
  })

  it.each(['top', 'left'] as const)(
    'the %s layout is one tablist named Navigation holding exactly Home, Plan, Agents, Tasks, Sites and Shifts',
    (layout) => {
      render(<NavTabs view={BOARD} layout={layout} onSelect={() => {}} />)
      expect(screen.getAllByRole('tablist')).toEqual([nav()])
      expect(tabNames()).toEqual(['Home', 'Plan', 'Agents', 'Tasks', 'Sites', 'Shifts'])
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
    await waitFor(() => expect(tabNames()).toEqual(['Home', 'Plan', 'Agents', 'Tasks', 'Sites', 'Shifts']))

    // The layout toggle is on the settings page's General section; Back returns to the tab it was opened from.
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    fireEvent.click(within(screen.getByRole('tabpanel')).getByRole('radio', { name: 'Left' }))
    await waitFor(() => expect(nav()).toHaveAttribute('aria-orientation', 'vertical'))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Agents/ })).toHaveAttribute('aria-selected', 'true'))
    expect(tabNames()).toEqual(['Home', 'Plan', 'Agents', 'Tasks', 'Sites', 'Shifts'])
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
    expect(strip.getAllByRole('tab')).toHaveLength(6)
    // Each tab shows an icon, and every name is only in screen-reader text (VisuallyHidden).
    for (const tab of strip.getAllByRole('tab')) expect(tab.querySelector('svg')).not.toBeNull()
    for (const words of ['Home', 'Plan', 'Agents', 'Tasks', 'Sites', 'Shifts']) {
      expect(screen.getAllByText(words).map((el) => el.className)).toEqual([expect.stringMatching(/hidden/)])
    }
  })

  it('text labels (the default) name every tab with no tooltip', () => {
    render(<NavTabs view={BOARD} layout="top" onSelect={() => {}} />)
    const home = screen.getByRole('tab', { name: 'Home' })
    expect(tooltipOf(home)).toBeNull()
    expect(home.querySelector('svg')).toBeNull()
    expect(tabNames()).toEqual(['Home', 'Plan', 'Agents', 'Tasks', 'Sites', 'Shifts'])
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
  ] as const)('a %s pick that cannot be saved goes back to what was stored and says why', async (_, key, group, pick, kept, stored) => {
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

  it.each(['top', 'left'] as const)('Tasks sits after Agents in the %s layout and selects', (layout) => {
    const onSelect = vi.fn()
    render(<NavTabs layout={layout} {...base} onSelect={onSelect} />)
    expect(tabNames().slice(2, 4)).toEqual(['Agents', 'Tasks'])
    fireEvent.click(screen.getByRole('tab', { name: /Tasks/ }))
    expect(onSelect).toHaveBeenCalledWith(FOR_YOU)
  })

  it.each(['top', 'left'] as const)('Agents sits after Plan in the %s layout, always shown, and selects', (layout) => {
    const onSelect = vi.fn()
    // Nothing standing: the tab is there all the same, so the tab after it never moves.
    render(<NavTabs layout={layout} {...base} onSelect={onSelect} />)
    expect(tabNames()).toEqual(['Home', 'Plan', 'Agents', 'Tasks', 'Sites', 'Shifts'])
    fireEvent.click(screen.getByRole('tab', { name: /^Agents/ }))
    expect(onSelect).toHaveBeenCalledWith(AGENTS)
  })

  it.each(['top', 'left'] as const)('Sites sits after Tasks in the %s layout, always shown, and selects', (layout) => {
    const onSelect = vi.fn()
    // Nothing published needs to be known: the tab is there all the same.
    render(<NavTabs layout={layout} {...base} onSelect={onSelect} />)
    expect(tabNames()).toEqual(['Home', 'Plan', 'Agents', 'Tasks', 'Sites', 'Shifts'])
    fireEvent.click(screen.getByRole('tab', { name: 'Sites' }))
    expect(onSelect).toHaveBeenCalledWith(SITES)
  })

  it.each(['top', 'left'] as const)('Shifts is the last built-in tab in the %s layout, always shown, selects, and stays lit on a run’s brief', (layout) => {
    const onSelect = vi.fn()
    const view = render(<NavTabs layout={layout} {...base} onSelect={onSelect} />)
    expect(tabNames()).toEqual(['Home', 'Plan', 'Agents', 'Tasks', 'Sites', 'Shifts'])
    fireEvent.click(screen.getByRole('tab', { name: 'Shifts' }))
    expect(onSelect).toHaveBeenCalledWith(SHIFTS)
    view.rerender(<NavTabs layout={layout} {...base} view={shiftRunView('run-1')} onSelect={onSelect} />)
    expect(screen.getByRole('tab', { name: 'Shifts' })).toHaveAttribute('aria-selected', 'true')
  })

  it('the strip\'s arrow keys walk Home, Plan, Agents, Tasks, Sites and Shifts and wrap at either end; Home and End go to the ends', () => {
    const onSelect = vi.fn()
    const { rerender } = render(<NavTabs layout="top" {...base} view={BOARD} onSelect={onSelect} />)
    const strip = nav()
    fireEvent.keyDown(strip, { key: 'ArrowRight' })
    expect(onSelect).toHaveBeenLastCalledWith(PLAN)
    rerender(<NavTabs layout="top" {...base} view={PLAN} onSelect={onSelect} />)
    fireEvent.keyDown(strip, { key: 'ArrowRight' })
    expect(onSelect).toHaveBeenLastCalledWith(AGENTS)
    rerender(<NavTabs layout="top" {...base} view={AGENTS} onSelect={onSelect} />)
    fireEvent.keyDown(strip, { key: 'ArrowRight' })
    expect(onSelect).toHaveBeenLastCalledWith(FOR_YOU)
    rerender(<NavTabs layout="top" {...base} view={FOR_YOU} onSelect={onSelect} />)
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

  it.each(['top', 'left'] as const)('returns from the editor to Overview via the %s Agents icon without losing edits', async (layout) => {
    const seed = withAgentPreview(sampleSeed(), 'tickets')
    const bridge = createFixtureBridge({ ...seed, settings: {
      ...seed.settings, 'ui.layout': layout, 'ui.topLabels': 'icons', 'ui.railLabels': 'icons',
    } })
    render(<App bridge={bridge} />)
    const manage = () => screen.getByRole('button', { name: 'Manage Product maintenance' })
    const agents = () => within(nav()).getByRole('tab', { name: /^Agents/ })
    await screen.findByRole('listitem', { name: 'Product maintenance' })
    expect(nav()).toHaveAttribute('aria-orientation', layout === 'top' ? 'horizontal' : 'vertical')
    fireEvent.click(screen.getByRole('tab', { name: 'ROI' }))
    fireEvent.click(screen.getByRole('button', { name: 'Product maintenance' }))
    fireEvent.click(screen.getByRole('button', { name: 'Manage agent' }))
    expect(screen.getByLabelText('Name')).toHaveValue('Product maintenance')
    fireEvent.click(agents())
    expect(manage()).toBeVisible()

    fireEvent.click(manage())
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Unfinished' } })
    agents().focus()
    fireEvent.click(agents())
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(agents()).toHaveFocus())
    expect(screen.getByLabelText('Name')).toHaveValue('Unfinished')
    await openSettingsSection('General')
    fireEvent.click(agents())
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    expect(manage()).toBeVisible()
  })

  it('uses the history strip and returns to the filtered source tab after a guarded close', async () => {
    render(<App bridge={createFixtureBridge(withAgentPreview(sampleSeed(), 'tickets'))} />)
    await screen.findByRole('listitem', { name: 'Product maintenance' })
    const path = () => within(screen.getByRole('navigation', { name: 'Breadcrumb' }))
    const root = () => path().getByRole('button', { name: 'Agents' })
    const tab = (name: string) => screen.getByRole('tab', { name })
    const managed = () => screen.getByRole('button', { name: 'Managed by Orbit' })
    expect(path().getByText('Agents')).toHaveAttribute('aria-current', 'page')
    expect(screen.queryByRole('button', { name: 'Import' })).toBeNull()
    expect(within(screen.getByRole('tablist', { name: 'Agents view' })).getAllByRole('tab').map(t => t.textContent))
      .toEqual(['Overview', 'Templates', 'ROI'])
    fireEvent.click(managed())
    tab('Overview').focus()
    fireEvent.keyDown(tab('Overview'), { key: 'ArrowRight' })
    expect(tab('Templates')).toHaveFocus()
    fireEvent.click(tab('Templates'))
    expect(managed()).toBeDisabled()
    fireEvent.click(screen.getByText('Quiet deals'))
    expect(path().getByText('Quiet deals')).toHaveAttribute('aria-current', 'page')
    fireEvent.click(root())
    expect(tab('Templates')).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(tab('ROI'))
    fireEvent.click(screen.getByRole('button', { name: 'Product maintenance' }))
    expect(path().getByText('Product maintenance')).toHaveAttribute('aria-current', 'page')
    fireEvent.click(screen.getByRole('button', { name: 'Manage agent' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Unsaved' } })
    fireEvent.click(root())
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByLabelText('Name')).toHaveValue('Unsaved')
    fireEvent.click(root())
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    expect(tab('ROI')).toHaveAttribute('aria-selected', 'true')
    await waitFor(() => expect(tab('ROI')).toHaveFocus())
    expect(managed()).toHaveAttribute('aria-pressed', 'true')
    expect(path().getByText('Agents')).toHaveAttribute('aria-current', 'page')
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

  it.each(['top', 'left'] as const)('shows only the attention count on Agents in both label modes (%s)', layout => {
    const view = render(<NavTabs layout={layout} {...base} agentsNeedingYou={5} />)
    const tab = screen.getByRole('tab', { name: 'Agents 5 need you' })
    expect(within(tab).getByTitle('Needs you')).toHaveTextContent('5')
    expect(screen.getByRole('tab', { name: /Tasks/ }).textContent).toBe('Tasks')
    expect(screen.getByRole('tab', { name: /Sites/ }).textContent).toBe('Sites')
    view.rerender(<NavTabs layout={layout} {...base} labels="icons" agentsNeedingYou={1} />)
    expect(tab).toHaveAccessibleName('Agents 1 needs you')
    expect(tab.textContent).toBe('Agents1')
    view.rerender(<NavTabs layout={layout} {...base} labels="icons" agentsNeedingYou={0} />)
    expect(tab).toHaveAccessibleName('Agents')
    expect(tab.textContent).toBe('Agents')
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

  it.each([
    ['top', 'ArrowRight', 'ArrowLeft'],
    ['left', 'ArrowDown', 'ArrowUp'],
  ] as const)('moves focus and selection in %s nav order, with plugins after the built-in tabs', async (layout, forward, backward) => {
    const plugins = [
      { key: '31:73:shortcut', label: 'Shortcut' },
      { key: '32:73:journal', label: 'Journal' },
    ]
    const navTab = (name: string) => within(nav()).getByRole('tab', { name })
    function Navigation() {
      const [view, setView] = useState<View>(BOARD)
      return <NavTabs layout={layout} view={view} onSelect={setView} plugins={plugins} />
    }
    render(<Navigation />)
    expect(tabNames()).toEqual(['Home', 'Plan', 'Agents', 'Tasks', 'Sites', 'Shifts', 'Shortcut', 'Journal'])

    const press = async (key: string, name: string) => {
      fireEvent.keyDown(document.activeElement!, { key })
      const tab = navTab(name)
      await waitFor(() => expect(tab).toHaveFocus())
      expect(tab).toHaveAttribute('aria-selected', 'true')
      expect(tab).toHaveAttribute('tabindex', '0')
    }

    navTab('Home').focus()
    for (const name of ['Plan', 'Agents', 'Tasks', 'Sites', 'Shifts', 'Shortcut', 'Journal', 'Home']) {
      await press(forward, name)
    }
    await press(backward, 'Journal')
    await press('Home', 'Home')
    await press('End', 'Journal')
  })
})
