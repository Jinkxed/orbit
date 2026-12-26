import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/App'
import { HousekeepingPicker } from '../../src/renderer/settings/HousekeepingPicker'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { openSettingsSection } from './settingsPage'
import { everyAgent } from '../../src/shared/agents'
import type { WindowSettingKey } from '../../src/shared/settingKeys'

const ALL = everyAgent('installed')
const OFF_NOTE = 'Suggested replies are off. New follow-ups in plain text stay in Recent. Question cards and approvals still show in Needs you.'

/** The housekeeping select lives in the settings page's General section. */
const trigger = async (name: string | RegExp = /^Housekeeping:/) =>
  within(await openSettingsSection('General')).findByRole('button', { name })

describe('Housekeeping control', () => {
  it("sits in the settings page's General section, not the tab strip", async () => {
    render(<App bridge={createFixtureBridge({ settings: {} })} />)
    await screen.findByRole('button', { name: 'Settings' })
    expect(screen.queryByRole('button', { name: /^Housekeeping:/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('radio', { name: 'Left' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: /^General/ })).toHaveAttribute('aria-selected', 'true')
    const panel = screen.getByRole('tabpanel')
    expect(within(panel).getByRole('button', { name: 'Housekeeping: Haiku' })).toBeInTheDocument()
    expect(within(panel).getByRole('radio', { name: 'Left' })).toBeInTheDocument()
    fireEvent.keyDown(panel, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Settings' })).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /^Housekeeping:/ })).not.toBeInTheDocument()
  })

  it('shows Haiku when the setting is unset: housekeeping is on by default', async () => {
    render(<App bridge={createFixtureBridge({ settings: {} })} />)
    expect(await trigger()).toHaveAccessibleName('Housekeeping: Haiku')
    expect(screen.queryByText(OFF_NOTE)).not.toBeInTheDocument()
  })

  it('Off explains plain-text follow-ups; a model pick drops the note', async () => {
    const bridge = createFixtureBridge({ settings: { 'housekeeping.backend': 'off' } })
    render(<App bridge={bridge} />)
    const panel = await openSettingsSection('General')
    expect(within(panel).getByText(OFF_NOTE)).toBeInTheDocument()
    fireEvent.click(await trigger())
    fireEvent.click(screen.getByRole('option', { name: 'Haiku' }))
    await waitFor(() => expect(within(panel).queryByText(OFF_NOTE)).not.toBeInTheDocument())
  })

  it('shows the stored backend', async () => {
    render(<App bridge={createFixtureBridge({ settings: { 'housekeeping.backend': 'codex' } })} />)
    expect(await trigger('Housekeeping: Terra')).toHaveAccessibleName('Housekeeping: Terra')
  })

  it('picking Haiku writes claude, Terra writes codex, Off writes off', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    render(<App bridge={bridge} />)
    const pick = async (label: string) => {
      fireEvent.click(await trigger())
      fireEvent.click(screen.getByRole('option', { name: label }))
    }
    await pick('Haiku')
    await waitFor(async () => expect(await bridge.settings.get('housekeeping.backend')).toBe('claude'))
    expect(await trigger()).toHaveAccessibleName('Housekeeping: Haiku')
    await pick('Terra')
    await waitFor(async () => expect(await bridge.settings.get('housekeeping.backend')).toBe('codex'))
    await pick('Off')
    await waitFor(async () => expect(await bridge.settings.get('housekeeping.backend')).toBe('off'))
    expect(await trigger()).toHaveAccessibleName('Housekeeping: Off')
  })

  it('unset, it shows the preferred agent: Terra when that is Codex, Hydrogen when Gemini', async () => {
    const { unmount } = render(<App bridge={createFixtureBridge({ settings: { 'agent.preferred': 'codex' }, agents: ALL })} />)
    expect(await trigger('Housekeeping: Terra')).toHaveAccessibleName('Housekeeping: Terra')
    unmount()
    render(<App bridge={createFixtureBridge({ settings: { 'agent.preferred': 'gemini' }, agents: ALL })} />)
    expect(await trigger('Housekeeping: Hydrogen')).toHaveAccessibleName('Housekeeping: Hydrogen')
    fireEvent.click(await trigger())
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Haiku', 'Terra', 'Hydrogen', 'Off'])
  })

  it('lists installed backends plus Off', async () => {
    render(<App bridge={createFixtureBridge({ settings: { 'agent.preferred': 'claude' }, agents: { claude: 'installed', codex: 'missing', gemini: 'installed', copilot: 'missing' } })} />)
    fireEvent.click(await trigger())
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Haiku', 'Hydrogen', 'Off'])
    expect(screen.queryByText(/is not installed/)).not.toBeInTheDocument()
  })

  it('an explicit Codex with the ChatGPT app gone stays shown and says Claude runs instead', async () => {
    const bridge = createFixtureBridge({
      settings: { 'agent.preferred': 'claude', 'housekeeping.backend': 'codex' },
      agents: { claude: 'installed', codex: 'missing', gemini: 'installed', copilot: 'missing' },
    })
    render(<App bridge={bridge} />)
    expect(await trigger('Housekeeping: Terra')).toHaveAccessibleName('Housekeeping: Terra')
    const panel = screen.getByRole('tabpanel')
    expect(within(panel).getByText('ChatGPT is not installed; using Claude')).toBeInTheDocument()
    // The stored value is kept, so reinstalling restores it.
    expect(await bridge.settings.get('housekeeping.backend')).toBe('codex')
    fireEvent.click(await trigger())
    fireEvent.click(screen.getByRole('option', { name: 'Haiku' }))
    await waitFor(() => expect(within(panel).queryByText(/is not installed/)).not.toBeInTheDocument())
  })

  it('a failed read says so, distinct from a failed save', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    const settings = { get: async () => Promise.reject(new Error('locked')), set: bridge.settings.set }
    render(<HousekeepingPicker settings={settings} />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/^Could not read: locked$/))
    // What main reads when nothing is stored: the default.
    expect(screen.getByRole('button', { name: /^Housekeeping:/ })).toHaveAccessibleName('Housekeeping: Haiku')
  })

  it('a failed write shows the backend as it still is, and why; the next pick clears it', async () => {
    const bridge = createFixtureBridge({ settings: { 'housekeeping.backend': 'claude' } })
    let fail = true
    const settings = { get: bridge.settings.get, set: async (key: WindowSettingKey, value: string) => (fail ? Promise.reject(new Error('disk full')) : bridge.settings.set(key, value)) }
    render(<HousekeepingPicker settings={settings} />)
    const select = () => screen.getByRole('button', { name: /^Housekeeping:/ })
    await waitFor(() => expect(select()).toHaveAccessibleName('Housekeeping: Haiku'))
    fireEvent.click(select())
    fireEvent.click(screen.getByRole('option', { name: 'Terra' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Not saved: disk full'))
    expect(select()).toHaveAccessibleName('Housekeeping: Haiku')
    fail = false
    fireEvent.click(select())
    fireEvent.click(screen.getByRole('option', { name: 'Off' }))
    await waitFor(async () => expect(await bridge.settings.get('housekeeping.backend')).toBe('off'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
