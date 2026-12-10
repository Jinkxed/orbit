import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { outsideRow } from './helpers'
import { openSettingsSection } from './settingsPage'

const NOW = Date.now()
const at = (minsAgo: number) => new Date(NOW - minsAgo * 60_000).toISOString()
const session = (id: string, title: string) =>
  outsideRow({ id, title, folder: '~/work/vale', lastActivityAt: at(2), recordActivityAt: at(2), seenAt: at(0), cardKey: `claude:${id}` })

// Each test opens its own session: a session's toggle is kept for the window, which is this module.
const outside = [session('w1', 'Tidy the release script'), session('w2', 'Vendor review'), session('w3', 'Draft the notes'), session('w4', 'Fix the hook')]

const start = (selected: string, settings: Record<string, string> = {}) => {
  const bridge = createFixtureBridge({ outside, settings: { 'ui.selected': `session:outside:${selected}`, ...settings } })
  const view = render(<App bridge={bridge} />)
  return { bridge, view }
}

/** The thread view's root, which says whether the thread is wide. */
const thread = () => document.querySelector('[data-image-scope]')
const wideButton = () => screen.findByRole('button', { name: 'Wide' })
const widths = (panel: HTMLElement) => within(within(panel).getByRole('radiogroup', { name: 'Session width' }))

afterEach(() => vi.restoreAllMocks())

describe('Session width', () => {
  it('the Wide button widens the thread and narrows it again, and the session keeps its width when it opens again', async () => {
    const { bridge, view } = start('w1')
    const button = await wideButton()
    expect(button).toHaveAttribute('aria-pressed', 'false')
    expect(thread()).not.toHaveAttribute('data-wide')
    fireEvent.click(button)
    expect(button).toHaveAttribute('aria-pressed', 'true')
    expect(thread()).toHaveAttribute('data-wide', 'true')
    // The toggle is the session's, not Settings': nothing is written.
    expect(await bridge.settings.get('ui.threadWidth')).toBeNull()

    view.unmount()
    render(<App bridge={bridge} />)
    const again = await wideButton()
    expect(again).toHaveAttribute('aria-pressed', 'true')
    expect(thread()).toHaveAttribute('data-wide', 'true')
    fireEvent.click(again)
    expect(again).toHaveAttribute('aria-pressed', 'false')
    expect(thread()).not.toHaveAttribute('data-wide')
  })

  it("Settings' Session width is saved and widens an open thread no toggle has set", async () => {
    const { bridge } = start('w2')
    await wideButton()
    expect(thread()).not.toHaveAttribute('data-wide')
    const toggles = widths(await openSettingsSection('General'))
    expect(toggles.getAllByRole('radio').map((r) => r.textContent)).toEqual(['Standard', 'Wide'])
    expect(toggles.getByRole('radio', { name: 'Standard' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(toggles.getByRole('radio', { name: 'Wide' }))
    await waitFor(async () => expect(await bridge.settings.get('ui.threadWidth')).toBe('wide'))
    expect(toggles.getByRole('radio', { name: 'Wide' })).toHaveAttribute('aria-checked', 'true')
    expect(thread()).toHaveAttribute('data-wide', 'true')
  })

  it('a stored Wide opens a thread wide, and a session toggled to standard stays standard', async () => {
    start('w3', { 'ui.threadWidth': 'wide' })
    const button = await wideButton()
    expect(button).toHaveAttribute('aria-pressed', 'true')
    expect(thread()).toHaveAttribute('data-wide', 'true')
    fireEvent.click(button)
    expect(thread()).not.toHaveAttribute('data-wide')
    // Settings changed to Standard and back to Wide leaves the session as it was toggled.
    fireEvent.click(widths(await openSettingsSection('General')).getByRole('radio', { name: 'Standard' }))
    fireEvent.click(widths(screen.getByRole('tabpanel')).getByRole('radio', { name: 'Wide' }))
    await waitFor(() => expect(widths(screen.getByRole('tabpanel')).getByRole('radio', { name: 'Wide' })).toHaveAttribute('aria-checked', 'true'))
    expect(thread()).not.toHaveAttribute('data-wide')
  })

  it('a Session width that cannot be saved says why and stays as it was', async () => {
    const { bridge } = start('w4')
    const set = bridge.settings.set.bind(bridge.settings)
    vi.spyOn(bridge.settings, 'set').mockImplementation((k, value) => (k === 'ui.threadWidth' ? Promise.reject(new Error('disk full')) : set(k, value)))
    await wideButton()
    const toggles = widths(await openSettingsSection('General'))
    fireEvent.click(toggles.getByRole('radio', { name: 'Wide' }))
    expect(await screen.findByText('Not saved: disk full')).toBeInTheDocument()
    expect(toggles.getByRole('radio', { name: 'Standard' })).toHaveAttribute('aria-checked', 'true')
    expect(thread()).not.toHaveAttribute('data-wide')
  })
})
