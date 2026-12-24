import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import type { BoardLayout } from '../../src/shared/types'
import { outsideRow } from './helpers'
import { SETTINGS_SECTIONS as SECTIONS, sectionTab as section } from './settingsPage'

/** A session on the board, pinned in the tests that pass `PINNED`. */
const outside = [outsideRow({ id: 'o1', title: 'Pricing model' })]
const PINNED: BoardLayout = { groups: [], groupOf: {}, pinned: ['claude:o1'] }

/** The Settings button in the tab strip controls. */
const gear = () => screen.getByRole('button', { name: 'Settings' })
/** The navigation strip; it has a Tasks tab of its own, so strip tabs are found here and section tabs in `sections`. */
const strip = () => within(screen.getByRole('tablist', { name: 'Navigation' }))
/** The pinned tabs' row. */
const pinned = () => {
  const button = screen.getByRole('button', { name: 'Pins' })
  if (button.getAttribute('aria-expanded') === 'false') fireEvent.click(button)
  return within(screen.getByRole('tablist', { name: 'Pinned' }))
}
const onPage = () => screen.queryByRole('heading', { name: 'Settings' }) !== null

/** Renders the app and waits until the tab strip is up. */
async function start(settings: Record<string, string> = {}, board?: BoardLayout) {
  const bridge = createFixtureBridge({ outside, settings, board })
  render(<App bridge={bridge} />)
  await screen.findByRole('button', { name: 'Settings' })
  await screen.findByRole('tablist', { name: 'Navigation' })
  return bridge
}

/** Opens the settings page with the gear and waits for it. */
async function openSettings() {
  fireEvent.click(gear())
  await screen.findByRole('heading', { name: 'Settings' })
}

/** Picks a strip tab and waits until it is the selected one. */
async function showTab(tab: RegExp) {
  fireEvent.click(strip().getByRole('tab', { name: tab }))
  await waitFor(() => expect(strip().getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true'))
}

/** Waits until the settings page is gone and the given strip tab is the selected one. */
async function backOn(tab: RegExp) {
  await waitFor(() => expect(onPage()).toBe(false))
  await waitFor(() => expect(strip().getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true'))
  expect(gear()).toHaveAttribute('aria-pressed', 'false')
}

describe('Settings page', () => {
  it('opens Orbit Home pairing directly from Mobile and follows connection changes', async () => {
    const bridge = await start()
    const action = vi.spyOn(bridge.mobile, 'act')
    await openSettings()
    fireEvent.click(section('Mobile'))
    const panel = within(screen.getByRole('tabpanel', { name: 'Mobile' }))
    fireEvent.click(await panel.findByRole('button', { name: 'Pair iPhone' }))
    fireEvent.click(await panel.findByRole('button', { name: 'Cancel pairing' }))
    expect(await panel.findByRole('button', { name: 'Pair iPhone' })).toBeEnabled()
    expect(action.mock.calls).toEqual([['pair', 0], ['cancel', 1]])
  })

  it('the gear opens the page: Back, the Settings heading, and every section in order with General showing', async () => {
    await start()
    expect(onPage()).toBe(false)
    await openSettings()
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument()
    const nav = screen.getByRole('tablist', { name: 'Settings sections' })
    expect(nav).toHaveAttribute('aria-orientation', 'vertical')
    const tabs = within(nav).getAllByRole('tab')
    expect(tabs.map((t) => t.textContent)).toEqual(SECTIONS.map((name) => expect.stringMatching(new RegExp(`^${name}`))))
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(SECTIONS.map((_, i) => String(i === 0)))
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1)
    const panel = screen.getByRole('tabpanel')
    const layout = within(panel).getByRole('radiogroup', { name: 'Tab layout' })
    expect(within(layout).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Top', 'Left'])
    expect(within(panel).getByRole('button', { name: 'Housekeeping: Haiku' })).toBeInTheDocument()
    expect(await within(panel).findByRole('switch', { name: 'Solar system background' })).toBeChecked()
  })

  it('keeps the default and the feature comparison together in Providers, reachable by keyboard', async () => {
    await start()
    await openSettings()
    expect(within(screen.getByRole('tabpanel')).queryByText('Default model')).toBeNull()
    section('Voice').focus()
    fireEvent.keyDown(section('Voice'), { key: 'ArrowDown' })
    expect(section('Providers')).toHaveFocus()
    const providers = within(screen.getByRole('tabpanel', { name: 'Providers' }))
    expect(providers.getByText('Default model').closest('[role="group"]')).toHaveAccessibleDescription(/Applies to new sessions/)
    expect(providers.getByRole('button', { name: /^Model: / })).toBeInTheDocument()
    const summary = providers.getByText('Compare supported features')
    expect(summary.closest('details')).not.toHaveAttribute('open')
    fireEvent.click(summary)
    expect(summary.closest('details')).toHaveAttribute('open')
    expect(providers.getByRole('table', { name: 'Supported features' })).toBeVisible()
  })

  it('finds features by provider and takes keyboard users to existing setup', async () => {
    const bridge = await start({ 'agent.preferred': 'codex' })
    const list = vi.spyOn(bridge.plugins, 'list')
    await openSettings()
    fireEvent.click(section('Providers'))
    const field = screen.getByRole('searchbox', { name: 'Find a feature' })
    field.focus()
    expect(field).toHaveFocus()
    fireEvent.change(field, { target: { value: 'Chrome' } })
    fireEvent.keyDown(field, { key: 'Escape', isComposing: true })
    expect(field).toHaveValue('Chrome')
    const chrome = () => screen.getByRole('heading', { name: 'Use Orbit-managed Chrome' }).closest('li')!
    expect(chrome()).toHaveTextContent('Unverified')
    const picker = await screen.findByRole('button', { name: 'Feature provider: ChatGPT' })
    picker.focus()
    fireEvent.keyDown(picker, { key: 'ArrowDown' })
    const providers = screen.getByRole('listbox', { name: 'Feature provider' })
    expect(providers).toHaveFocus()
    fireEvent.keyDown(providers, { key: 'End' })
    fireEvent.keyDown(providers, { key: 'Enter' })
    expect(screen.getByRole('button', { name: 'Feature provider: Gemini' })).toHaveFocus()
    expect(chrome()).toHaveTextContent('Unsupported provider')

    field.focus()
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(field).toHaveFocus()
    expect(field).toHaveValue('')
    expect(screen.queryByRole('list', { name: 'Matching features' })).toBeNull()
    fireEvent.change(field, { target: { value: 'delegate' } })
    const setup = screen.getByRole('button', { name: 'Delegation settings' })
    setup.focus()
    expect(setup).toHaveFocus()
    fireEvent.click(setup, { detail: 0 })
    expect(screen.getByRole('heading', { name: 'Delegation' })).toHaveFocus()
    expect(screen.queryByRole('searchbox', { name: 'Find a feature' })).toBeNull()
    expect(list).not.toHaveBeenCalled()
  })

  it('offers the schedule as the setup path for running a shift', async () => {
    await start()
    await openSettings()
    fireEvent.click(section('Providers'))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find a feature' }), { target: { value: 'run a shift' } })
    const entry = screen.getByRole('heading', { name: 'Run a shift' }).closest('li')!
    fireEvent.click(within(entry).getByRole('button', { name: 'Shifts & schedule' }))
    expect(screen.getByRole('heading', { name: 'Shifts & schedule' })).toHaveFocus()
  })

  it('the compact picker opens the same panels and Escape dismisses its menu first', async () => {
    await start()
    // jsdom has no layout. Give the compact section picker a visible width at mount.
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('aria-label')?.startsWith('Settings section:') ? 120 : 0
    })
    try {
      await openSettings()
    } finally {
      width.mockRestore()
    }
    expect(screen.queryByRole('tabpanel')).toBeNull()
    const picker = screen.getByRole('button', { name: 'Settings section: General' })
    fireEvent.click(picker)
    const list = screen.getByRole('listbox', { name: 'Settings section' })
    expect(within(list).getAllByRole('option').map((option) => option.textContent)).toEqual([...SECTIONS])
    fireEvent.keyDown(list, { key: 'Escape' })
    expect(picker).toHaveFocus()
    fireEvent.click(picker)
    fireEvent.click(screen.getByRole('option', { name: 'Providers' }))
    expect(within(screen.getByRole('region', { name: 'Providers' })).getByText('Default model')).toBeVisible()
    expect(section('Providers')).toHaveAttribute('aria-selected', 'true')
  })

  it('the Settings button is pressed on the page and not on the board, Tasks or Agents', async () => {
    await start()
    expect(gear()).toHaveAttribute('aria-pressed', 'false')
    await openSettings()
    expect(gear()).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(strip().getByRole('tab', { name: /Tasks/ }))
    await backOn(/Tasks/)
    await showTab(/Agents/)
    expect(gear()).toHaveAttribute('aria-pressed', 'false')
  })

  it('picking a section shows that section and only that one', async () => {
    await start()
    await openSettings()
    // What marks each section's panel; every other section's mark must be absent while it shows.
    const marks: Record<(typeof SECTIONS)[number], (panel: HTMLElement) => HTMLElement | null> = {
      General: (p) => within(p).queryByRole('button', { name: /^Housekeeping:/ }),
      Providers: (p) => within(p).queryByRole('group', { name: 'Providers' }),
      Delegation: (p) => within(p).queryByRole('table', { name: 'Delegation roles' }),
      'Shifts & schedule': (p) => within(p).queryByRole('group', { name: 'Shifts' }),
      Approvals: (p) => within(p).queryByRole('button', { name: /^Claude approvals in Orbit:/ }),
      'Tracker permissions': (p) => within(p).queryByRole('button', { name: 'Choose project folder…' }),
      'Tasks': (p) => within(p).queryByRole('group', { name: 'Tasks' }),
      Appearance: (p) => within(p).queryByRole('group', { name: 'Appearance' }),
      Mobile: (p) => within(p).queryByRole('button', { name: 'Pair iPhone' }),
      Voice: (p) => within(p).queryByRole('group', { name: 'Voice' }),
      Export: (p) => within(p).queryByRole('group', { name: 'Export' }),
      Plugins: (p) => within(p).queryByRole('button', { name: 'Add from GitHub' }),
      Experimental: (p) => within(p).queryByRole('group', { name: 'Experimental' }),
      'Release notes': (p) => within(p).queryByText('Release notes come with released builds of Orbit.'),
    }
    for (const name of [...SECTIONS].reverse()) {
      fireEvent.click(section(name))
      expect(section(name)).toHaveAttribute('aria-selected', 'true')
      for (const other of SECTIONS) if (other !== name) expect(section(other)).toHaveAttribute('aria-selected', 'false')
      expect(screen.getAllByRole('tabpanel')).toHaveLength(1)
      const panel = screen.getByRole('tabpanel')
      await waitFor(() => expect(marks[name](panel)).not.toBeNull())
      for (const other of SECTIONS) if (other !== name) expect(marks[other](panel)).toBeNull()
    }
    // Approvals holds both hook rows, Claude's and Codex's.
    fireEvent.click(section('Approvals'))
    const approvals = screen.getByRole('tabpanel')
    // Each row's select shows once its stored choice is read.
    expect(await within(approvals).findByRole('button', { name: /^Claude approvals in Orbit:/ })).toBeInTheDocument()
    expect(await within(approvals).findByRole('button', { name: /^Codex approvals in Orbit:/ })).toBeInTheDocument()
    // Tasks keeps its three selects.
    fireEvent.click(section('Tasks'))
    const forYou = within(screen.getByRole('tabpanel')).getByRole('group', { name: 'Tasks' })
    expect(within(forYou).getAllByRole('button').map((b) => b.getAttribute('aria-label')?.split(':')[0])).toEqual(['Mode', 'Provider', 'Model'])
    // It renders every section in turn (about 4 s alone), so a loaded machine needs more than the default 5 s.
  }, 15_000)

  it.each([
    ['Agents', /Agents/, 'agents'],
    ['Tasks', /Tasks/, 'for-you'],
  ])('Back returns to %s when Settings was opened from there', async (_, tab, key) => {
    const bridge = await start()
    await showTab(tab)
    await openSettings()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await backOn(tab)
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe(key))
  })

  it('picking the tab already under Settings leaves Settings for it', async () => {
    await start()
    await showTab(/Agents/)
    await openSettings()
    fireEvent.click(strip().getByRole('tab', { name: /Agents/ }))
    await backOn(/Agents/)
  })

  it('the top strip keeps one tab stop on the page, the first tab, since no tab stands for Settings', async () => {
    await start({ 'ui.layout': 'top' })
    await openSettings()
    const stops = strip()
      .getAllByRole('tab')
      .filter((t) => t.tabIndex === 0)
    expect(stops).toEqual([strip().getAllByRole('tab')[0]])
    expect(strip().getAllByRole('tab').filter((t) => t.getAttribute('aria-selected') === 'true')).toEqual([])
  })

  it('a pinned tab is not lit while Settings shows, and is again on Back', async () => {
    await start({ 'ui.layout': 'top', 'ui.selected': 'session:outside:o1' }, PINNED)
    // Every lit tab, the pinned row's and the navigation strip's.
    const lit = () => screen.getAllByRole('tab').filter((t) => t.closest('[role="tablist"][aria-label="Settings sections"]') === null && t.getAttribute('aria-selected') === 'true')
    await waitFor(() => expect(pinned().getByRole('tab', { name: /Pricing model/ })).toHaveAttribute('aria-selected', 'true'))
    await openSettings()
    expect(lit()).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(pinned().getByRole('tab', { name: /Pricing model/ })).toHaveAttribute('aria-selected', 'true'))
  })

  it('Back and Escape hand focus back to the gear', async () => {
    await start()
    await openSettings()
    section('Voice').focus()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(onPage()).toBe(false))
    expect(gear()).toHaveFocus()
    await openSettings()
    section('Appearance').focus()
    fireEvent.keyDown(section('Appearance'), { key: 'Escape' })
    await waitFor(() => expect(onPage()).toBe(false))
    expect(gear()).toHaveFocus()
  })

  it("a tab action's failure shows on the Settings page", async () => {
    const bridge = await start({}, PINNED)
    bridge.board.pin = () => Promise.reject(new Error('the board store is locked'))
    await openSettings()
    fireEvent.contextMenu(await pinned().findByRole('tab', { name: /Pricing model/ }))
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Unpin' }))
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('the board store is locked')
    expect(onPage()).toBe(true)
  })

  it('the gear on the page goes back the same way', async () => {
    await start()
    await showTab(/Agents/)
    await openSettings()
    fireEvent.click(gear())
    await backOn(/Agents/)
    // And opens it again from there.
    await openSettings()
    expect(gear()).toHaveAttribute('aria-pressed', 'true')
  })

  it('Escape on the page goes back to the view it was opened from', async () => {
    await start()
    await showTab(/Tasks/)
    await openSettings()
    fireEvent.keyDown(screen.getByRole('tabpanel'), { key: 'Escape' })
    await backOn(/Tasks/)
  })

  it('Escape with a select open closes its list and stays on the page; the next Escape goes back', async () => {
    await start()
    await openSettings()
    fireEvent.click(within(screen.getByRole('tabpanel')).getByRole('button', { name: /^Housekeeping:/ }))
    const list = screen.getByRole('listbox')
    fireEvent.keyDown(list, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
    expect(onPage()).toBe(true)
    expect(gear()).toHaveAttribute('aria-pressed', 'true')
    fireEvent.keyDown(screen.getByRole('tabpanel'), { key: 'Escape' })
    await backOn(/^Home$/)
  })

  it('Command K focuses search on the page; Escape in search leaves search and stays on the page', async () => {
    await start()
    await openSettings()
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    const input = screen.getByRole('combobox', { name: 'Search' })
    await waitFor(() => expect(input).toHaveFocus())
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input).not.toHaveFocus()
    expect(onPage()).toBe(true)
    expect(gear()).toHaveAttribute('aria-pressed', 'true')
  })

  it("Escape in a pinned tab's menu closes the menu and stays on the page", async () => {
    await start({}, PINNED)
    await openSettings()
    fireEvent.contextMenu(await pinned().findByRole('tab', { name: /Pricing model/ }))
    const menu = screen.getByRole('menu')
    fireEvent.keyDown(menu, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(onPage()).toBe(true)
  })

  it('in the left layout the rail gear is pressed on the page, no rail tab is selected, and the gear goes back', async () => {
    await start({ 'ui.layout': 'left' })
    await showTab(/Agents/)
    await openSettings()
    expect(gear()).toHaveAttribute('aria-pressed', 'true')
    expect(strip().getAllByRole('tab').filter((t) => t.getAttribute('aria-selected') === 'true')).toEqual([])
    fireEvent.click(gear())
    await backOn(/Agents/)
  })

  it('an approval pick still being applied keeps its row, and its failure, while another section shows', async () => {
    const bridge = await start()
    let fail!: (err: Error) => void
    bridge.approvalHook.set = () => new Promise((_, reject) => (fail = reject))
    await openSettings()
    fireEvent.click(section('Approvals'))
    fireEvent.click(await within(screen.getByRole('tabpanel')).findByRole('button', { name: 'Codex approvals in Orbit: On' }))
    fireEvent.click(within(screen.getByRole('listbox')).getByText('Off', { exact: true }))
    fireEvent.click(section('Appearance'))
    await act(async () => fail(new Error('config.toml is locked')))
    fireEvent.click(section('Approvals'))
    const approvals = screen.getByRole('tabpanel')
    expect(within(approvals).getByRole('alert')).toHaveTextContent('Not saved: config.toml is locked')
    // The failed pick shows the choice as it still is.
    expect(within(approvals).getByRole('button', { name: 'Codex approvals in Orbit: On' })).toBeInTheDocument()
  })

  it('an unsent draft in the board composer is still there after a trip to Settings', async () => {
    await start()
    const box = await screen.findByRole('combobox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Summarize the RFP before I forget' } })
    await openSettings()
    expect(screen.queryByRole('combobox', { name: 'Message' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await backOn(/^Home$/)
    // The same element, not a fresh composer: the view under Settings stayed mounted.
    expect(screen.getByRole('combobox', { name: 'Message' })).toBe(box)
    expect(box).toHaveValue('Summarize the RFP before I forget')
  })

  it('Settings is not a stored view: ui.selected keeps the view under it, and a restart opens that view', async () => {
    const bridge = await start()
    await showTab(/Agents/)
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('agents'))
    await openSettings()
    expect(await bridge.settings.get('ui.selected')).toBe('agents')
    cleanup()
    render(<App bridge={bridge} />)
    await waitFor(() => expect(strip().getByRole('tab', { name: /Agents/ })).toHaveAttribute('aria-selected', 'true'))
    expect(onPage()).toBe(false)
    expect(gear()).toHaveAttribute('aria-pressed', 'false')
  })
})
