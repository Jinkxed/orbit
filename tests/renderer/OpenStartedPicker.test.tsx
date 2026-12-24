import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/App'
import { OpenStartedPicker } from '../../src/renderer/settings/OpenStartedPicker'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { openSettingsSection } from './settingsPage'

const KEY = 'composer.openStarted'

/** The New sessions select lives in the settings page's General section. */
const trigger = async (name: string | RegExp = /^New sessions:/) =>
  within(await openSettingsSection('General')).findByRole('button', { name })

describe('New sessions setting', () => {
  it('defaults to Open when unset', async () => {
    render(<App bridge={createFixtureBridge({ settings: {} })} />)
    expect(await trigger()).toHaveAccessibleName('New sessions: Open')
  })

  it('shows the stored choice', async () => {
    render(<App bridge={createFixtureBridge({ settings: { [KEY]: 'stay' } })} />)
    expect(await trigger('New sessions: Run in background')).toHaveAccessibleName('New sessions: Run in background')
  })

  it('picking Run in background writes stay, Open writes open', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    render(<App bridge={bridge} />)
    const pick = async (label: string) => {
      fireEvent.click(await trigger())
      fireEvent.click(screen.getByRole('option', { name: label }))
    }
    await pick('Run in background')
    await waitFor(async () => expect(await bridge.settings.get(KEY)).toBe('stay'))
    expect(await trigger()).toHaveAccessibleName('New sessions: Run in background')
    await pick('Open')
    await waitFor(async () => expect(await bridge.settings.get(KEY)).toBe('open'))
    expect(await trigger()).toHaveAccessibleName('New sessions: Open')
  })

  it('a failed read says so and shows the default', async () => {
    const settings = { get: () => Promise.reject(new Error('locked')), set: async () => {} }
    render(<OpenStartedPicker settings={settings} />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/^Could not read: locked$/))
    expect(screen.getByRole('button', { name: /^New sessions:/ })).toHaveAccessibleName('New sessions: Open')
  })
})
