import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed, withAgentPreview } from '../../src/renderer/fixtures/orbit.fixture'
import { settingsPlace } from '../../src/shared/navigate'

afterEach(() => vi.restoreAllMocks())

/** The sample workspace with main's orbit:// link slot driven by the test; `held` is a link waiting in main before load. */
function setup(selected: string, held: string | null = null, seed = sampleSeed()) {
  const bridge = createFixtureBridge({ ...seed, settings: { ...seed.settings, 'ui.selected': selected } })
  let pending = held
  let arrived: (() => void) | null = null
  // As main does: the newest link waits until taken, and taking clears it.
  const take = vi.fn(async () => {
    const key = pending
    pending = null
    return key
  })
  const subscribe = vi.fn((cb: () => void) => {
    arrived = cb
    return () => {
      arrived = null
    }
  })
  bridge.pendingNavigate = take
  bridge.onNavigate = subscribe
  const fire = (key: string) =>
    act(async () => {
      pending = key
      arrived!()
    })
  return { bridge, take, subscribe, fire }
}

describe('orbit:// links in the renderer', () => {
  it("a link opens that session's thread and stores it as the selection", async () => {
    const { bridge, fire } = setup('board')
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Working' })
    // The board can paint before the navigation subscription is installed.
    await waitFor(() => expect(bridge.onNavigate).toHaveBeenCalled())
    await fire('run:l1')
    expect(await screen.findByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
    expect(await bridge.settings.get('ui.selected')).toBe('session:run:l1')
  })

  it('guards a session link while an Agents edit is unsaved', async () => {
    const { bridge, fire, subscribe } = setup('agents', null, withAgentPreview(sampleSeed(), 'tickets'))
    const clearNotices = vi.spyOn(bridge.sessions, 'clearNotices')
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Manage Product maintenance' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Unsaved name' } })
    const confirm = () => within(screen.getByRole('dialog', { name: 'Discard changes?' }))

    await fire('run:l1')
    expect(await bridge.settings.get('ui.selected')).toBe('agents')
    expect(clearNotices).not.toHaveBeenCalled()
    fireEvent.click(confirm().getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByLabelText('Name')).toHaveValue('Unsaved name')

    await fire('run:l1')
    fireEvent.click(confirm().getByRole('button', { name: 'Discard changes' }))
    expect(await screen.findByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
    expect(await bridge.settings.get('ui.selected')).toBe('session:run:l1')
    expect(clearNotices).toHaveBeenCalledExactlyOnceWith({ type: 'run', id: 'l1' })
    expect(subscribe).toHaveBeenCalledTimes(1)
  })

  it('a link held from before the page loaded wins over the stored selection', async () => {
    const { bridge, take, subscribe } = setup('pricing', 'run:l1')
    render(<App bridge={bridge} />)
    expect(await screen.findByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
    // Taken only after the first load applied the stored selection, so that load cannot replace the link's view.
    expect(subscribe).toHaveBeenCalled()
    expect(take).toHaveBeenCalledTimes(1)
    await act(async () => new Promise((r) => setTimeout(r, 20)))
    expect(await bridge.settings.get('ui.selected')).toBe('session:run:l1')
    expect(screen.getByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
  })

  it('a key that names no session is logged and leaves the view as it was', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { bridge, fire } = setup('board')
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Working' })
    await waitFor(() => expect(bridge.onNavigate).toHaveBeenCalled())
    await fire('group:pricing')
    expect(warn).toHaveBeenCalledWith('[orbit] ignored a link to group:pricing: not a session key')
    expect(await bridge.settings.get('ui.selected')).toBe('board')
    expect(screen.getByRole('region', { name: 'Working' })).toBeInTheDocument()
  })

  it('the menu bar asking for Release notes opens Settings on them, each time it asks, keeping the view under it', async () => {
    const { bridge, fire } = setup('board')
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Working' })
    await waitFor(() => expect(bridge.onNavigate).toHaveBeenCalled())
    expect(screen.queryByRole('tab', { name: 'Release notes' })).toBeNull()
    await fire(settingsPlace('releases'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Release notes' })).toHaveAttribute('aria-selected', 'true'))
    expect(await bridge.settings.get('ui.selected')).toBe('board')
    // Another section chosen, then asked again: Release notes again.
    fireEvent.click(screen.getByRole('tab', { name: 'General' }))
    expect(screen.getByRole('tab', { name: 'Release notes' })).toHaveAttribute('aria-selected', 'false')
    await fire(settingsPlace('releases'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Release notes' })).toHaveAttribute('aria-selected', 'true'))
  })

  it('a session asked for while Settings covers that same session shows it, closing Settings', async () => {
    const { bridge, fire } = setup('session:run:l1')
    render(<App bridge={bridge} />)
    expect(await screen.findByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
    await waitFor(() => expect(bridge.onNavigate).toHaveBeenCalled())
    await fire(settingsPlace('releases'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Release notes' })).toHaveAttribute('aria-selected', 'true'))
    await fire('run:l1')
    await waitFor(() => expect(screen.queryByRole('tab', { name: 'Release notes' })).toBeNull())
    expect(screen.getByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
  })

  it("a sending notice's place opens Settings on the page that turns it off; one naming no page opens nothing", async () => {
    const { bridge, fire } = setup('board')
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Working' })
    await waitFor(() => expect(bridge.onNavigate).toHaveBeenCalled())
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await fire(settingsPlace('no-such-page'))
    expect(screen.queryByRole('tab', { name: 'Providers' })).toBeNull()
    expect(warn).toHaveBeenCalledWith('[orbit] ignored a link to Settings > no-such-page: no such page')
    await fire(settingsPlace('providers'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Providers' })).toHaveAttribute('aria-selected', 'true'))
    await fire(settingsPlace('experimental'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Experimental' })).toHaveAttribute('aria-selected', 'true'))
    // Housekeeping's and Tasks' pages, by every section a sending notice can name.
    await fire(settingsPlace('for-you'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Tasks' })).toHaveAttribute('aria-selected', 'true'))
    await fire(settingsPlace('general'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true'))
  })

  it('Release notes held from before the page loaded open once it has', async () => {
    const { bridge } = setup('board', settingsPlace('releases'))
    render(<App bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Release notes' })).toHaveAttribute('aria-selected', 'true'))
  })
})
