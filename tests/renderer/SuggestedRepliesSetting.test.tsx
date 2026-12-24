import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/App'
import { SuggestedRepliesSetting } from '../../src/renderer/settings/SuggestedRepliesSetting'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { SUGGESTED_REPLIES_KEY } from '../../src/shared/housekeeping'
import { openSettingsSection } from './settingsPage'

const suggestedReplies = { name: 'Suggested replies' }

describe('Suggested replies setting', () => {
  it('defaults to on directly below Housekeeping in General and explains what the model uses', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    render(<App bridge={bridge} />)
    const general = within(await openSettingsSection('General'))
    const control = await general.findByRole('switch', suggestedReplies)
    const housekeeping = general.getByRole('button', { name: /^Housekeeping:/ })

    expect(control.closest('[role="group"]')?.previousElementSibling).toBe(housekeeping.closest('[role="group"]'))
    expect(control).toBeChecked()
    expect(control).toHaveAccessibleDescription(/latest prompt and the agent’s reply to suggest a follow-up\. Requires Housekeeping to be on\./)
    expect(await bridge.settings.get(SUGGESTED_REPLIES_KEY)).toBeNull()
  })

  it.each(['on', 'off'] as const)('toggles from %s and restores the saved choice on remount', async (initial) => {
    const bridge = createFixtureBridge({ settings: { [SUGGESTED_REPLIES_KEY]: initial } })
    const { unmount } = render(<SuggestedRepliesSetting settings={bridge.settings} />)
    const control = await screen.findByRole('switch', { ...suggestedReplies, checked: initial === 'on' })
    const next = initial === 'on' ? 'off' : 'on'

    fireEvent.click(control)
    expect(screen.getByRole('switch', { ...suggestedReplies, checked: next === 'on' })).toBe(control)
    await waitFor(async () => expect(await bridge.settings.get(SUGGESTED_REPLIES_KEY)).toBe(next))

    unmount()
    render(<SuggestedRepliesSetting settings={bridge.settings} />)
    expect(await screen.findByRole('switch', { ...suggestedReplies, checked: next === 'on' })).toBeInTheDocument()
  })

  it('restores the stored choice and reports a failed save', async () => {
    const bridge = createFixtureBridge({ settings: { [SUGGESTED_REPLIES_KEY]: 'off' } })
    const settings = {
      ...bridge.settings,
      set: async () => { throw new Error('disk full') },
    }
    render(<SuggestedRepliesSetting settings={settings} />)
    fireEvent.click(await screen.findByRole('switch', suggestedReplies))

    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(screen.getByRole('switch', suggestedReplies)).not.toBeChecked()
  })
})
