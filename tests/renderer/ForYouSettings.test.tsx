import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { createFixtureBridge, sampleModels } from '../../src/renderer/fixtures/orbit.fixture'
import { ForYouSettings } from '../../src/renderer/settings/ForYouSettings'
import { ModelsProvider } from '../../src/renderer/state/useModels'
import { type DetectedAgents, everyAgent } from '../../src/shared/agents'
import type { OrbitBridge } from '../../src/shared/types'
import { FOR_YOU_DEFAULTS } from '../../src/shared/foryou'
import { modelLabel, MODELS_SHOWN_KEY } from '../../src/shared/models'
import { renderWithAgents } from './renderWithAgents'

const ALL: DetectedAgents = everyAgent('installed')

const section = (settings: OrbitBridge['settings']) => <ForYouSettings settings={settings} />

const group = () => within(screen.getByRole('group', { name: 'Tasks' }))
const options = () => screen.getAllByRole('option').map((o) => o.textContent)
const pick = (name: string, label: string) => {
  fireEvent.click(group().getByRole('button', { name: new RegExp(`^${name}:`) }))
  fireEvent.click(screen.getByRole('option', { name: label }))
}

describe('ForYouSettings', () => {
  it('waits for the complete Tasks provider and model before accepting a mode change', async () => {
    const { settings } = createFixtureBridge({ settings: { 'foryou.provider': 'codex', 'foryou.model': 'gpt-6.2-astra' } })
    const get = settings.get
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    settings.get = async key => {
      if (key === 'foryou.provider') await pending
      return get(key)
    }
    render(section(settings))
    expect(group().getByRole('button', { name: /^Mode:/ })).toBeDisabled()
    release()
    expect(await group().findByRole('button', { name: 'Model: GPT-6.2 Astra' })).toBeEnabled()
    expect(group().getByRole('button', { name: 'Provider: ChatGPT' })).toBeEnabled()
    expect(group().getByRole('button', { name: /^Mode:/ })).toBeEnabled()
  })

  it('shows the defaults: Edits the list on Claude with Haiku, or the preferred agent at its default', async () => {
    const { unmount } = render(<ForYouSettings settings={createFixtureBridge({ settings: {} }).settings} />)
    await waitFor(() => expect(group().getByRole('button', { name: /^Model:/ })).toHaveAccessibleName('Model: Haiku 5.5'))
    expect(group().getByRole('button', { name: /^Mode:/ })).toHaveAccessibleName('Mode: Edits the list')
    expect(group().getByRole('button', { name: /^Provider:/ })).toHaveAccessibleName('Provider: Claude')
    unmount()
    // Housekeeping no longer leads: an unset provider follows the preferred agent.
    const { unmount: again } = renderWithAgents(ALL, section, { 'agent.preferred': 'codex', 'housekeeping.backend': 'claude' })
    await waitFor(() => expect(group().getByRole('button', { name: /^Provider:/ })).toHaveAccessibleName('Provider: ChatGPT'))
    expect(group().getByRole('button', { name: /^Model:/ })).toHaveAccessibleName('Model: GPT-6.1 Terra')
    again()
    renderWithAgents(ALL, section, { 'agent.preferred': 'gemini' })
    await waitFor(() => expect(group().getByRole('button', { name: /^Provider:/ })).toHaveAccessibleName('Provider: Gemini'))
    expect(group().getByRole('button', { name: /^Model:/ })).toHaveAccessibleName(`Model: ${modelLabel(FOR_YOU_DEFAULTS.gemini.model)}`)
  })

  it('lists installed providers only; a stored one whose agent is missing stays shown and says what runs instead', async () => {
    const { unmount } = renderWithAgents({ claude: 'installed', codex: 'missing', gemini: 'installed' }, section, { 'agent.preferred': 'claude' })
    await waitFor(() => expect(group().getByRole('button', { name: /^Provider:/ })).toHaveAccessibleName('Provider: Claude'))
    fireEvent.click(group().getByRole('button', { name: /^Provider:/ }))
    expect(options()).toEqual(['Claude', 'Gemini'])
    expect(screen.queryByText(/is not installed/)).not.toBeInTheDocument()
    unmount()
    renderWithAgents({ claude: 'installed', codex: 'missing', gemini: 'installed' }, section, { 'agent.preferred': 'claude', 'foryou.provider': 'codex' })
    await waitFor(() => expect(group().getByRole('button', { name: /^Provider:/ })).toHaveAccessibleName('Provider: ChatGPT'))
    // Named as the picker above names it.
    expect(group().getByText('ChatGPT is not installed; using Claude')).toBeInTheDocument()
    pick('Provider', 'Gemini')
    await waitFor(() => expect(group().queryByText(/is not installed/)).not.toBeInTheDocument())
  })

  it('picking a mode writes it', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    render(<ForYouSettings settings={bridge.settings} />)
    await waitFor(() => expect(group().getByRole('button', { name: /^Mode:/ })).toHaveAccessibleName('Mode: Edits the list'))
    fireEvent.click(group().getByRole('button', { name: /^Mode:/ }))
    expect(options()).toEqual(['Off', 'Edits the list', 'Suggests only'])
    fireEvent.click(screen.getByRole('option', { name: 'Suggests only' }))
    await waitFor(async () => expect(await bridge.settings.get('foryou.mode')).toBe('suggests'))
    pick('Mode', 'Off')
    await waitFor(async () => expect(await bridge.settings.get('foryou.mode')).toBe('off'))
    expect(group().getByRole('button', { name: /^Mode:/ })).toHaveAccessibleName('Mode: Off')
  })

  it('switching provider resets the model to its default', async () => {
    const bridge = createFixtureBridge({ settings: { 'foryou.provider': 'claude', 'foryou.model': 'claude-sonnet-5-5' } })
    render(<ForYouSettings settings={bridge.settings} />)
    await waitFor(() => expect(group().getByRole('button', { name: /^Model:/ })).toHaveAccessibleName('Model: Sonnet 5.5'))
    pick('Provider', 'ChatGPT')
    await waitFor(() => expect(group().getByRole('button', { name: /^Model:/ })).toHaveAccessibleName('Model: GPT-6.1 Terra'))
    expect(group().getByRole('button', { name: /^Provider:/ })).toHaveAccessibleName('Provider: ChatGPT')
    await waitFor(async () => expect(await bridge.settings.get('foryou.provider')).toBe('codex'))
    expect(await bridge.settings.get('foryou.model')).toBe('gpt-6.1-terra')
    pick('Provider', 'Claude')
    await waitFor(async () => expect(await bridge.settings.get('foryou.model')).toBe('claude-haiku-5-5'))
    expect(group().getByRole('button', { name: /^Model:/ })).toHaveAccessibleName('Model: Haiku 5.5')
  })

  it("the model list shows only the chosen provider's models", async () => {
    const bridge = createFixtureBridge({ settings: {} })
    render(<ForYouSettings settings={bridge.settings} />)
    await waitFor(() => expect(group().getByRole('button', { name: /^Provider:/ })).toHaveAccessibleName('Provider: Claude'))
    fireEvent.click(group().getByRole('button', { name: /^Model:/ }))
    expect(options()).toEqual(['Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5', 'Fable 5.2'])
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    await waitFor(async () => expect(await bridge.settings.get('foryou.model')).toBe('claude-opus-5-5'))
    pick('Provider', 'ChatGPT')
    await waitFor(() => expect(group().getByRole('button', { name: /^Model:/ })).toHaveAccessibleName('Model: GPT-6.1 Terra'))
    fireEvent.click(group().getByRole('button', { name: /^Model:/ }))
    expect(options()).toEqual(['GPT-6.2 Sol', 'GPT-6.2 Astra', 'GPT-6.1 Terra'])
  })

  it('a failed write shows the choice as it still is, and why', async () => {
    const bridge = createFixtureBridge({ settings: {} })
    const settings = { get: bridge.settings.get, set: async () => Promise.reject(new Error('disk full')) }
    render(<ForYouSettings settings={settings} />)
    await waitFor(() => expect(group().getByRole('button', { name: /^Provider:/ })).toHaveAccessibleName('Provider: Claude'))
    pick('Provider', 'ChatGPT')
    await waitFor(() => expect(group().getByRole('button', { name: /^Provider:/ })).toHaveAccessibleName('Provider: Claude'))
    expect(group().getByRole('button', { name: /^Model:/ })).toHaveAccessibleName('Model: Haiku 5.5')
    expect(group().getByRole('alert')).toHaveTextContent('Not saved: disk full')
  })

  it("lists the discovered models Chad's checklist shows, and the stored one whether shown or not", async () => {
    const bridge = createFixtureBridge({ agents: ALL, models: sampleModels(), settings: { 'foryou.provider': 'claude', 'foryou.model': 'claude-opus-4-6', [MODELS_SHOWN_KEY]: '{"claude-sonnet-4-6":true,"claude-fable-5-2":false}' } })
    render(
      <ModelsProvider bridge={bridge}>
        <ForYouSettings settings={bridge.settings} />
      </ModelsProvider>,
    )
    await waitFor(() => expect(group().getByRole('button', { name: /^Model:/ })).toHaveAccessibleName('Model: Opus 4.6'))
    fireEvent.click(group().getByRole('button', { name: /^Model:/ }))
    await waitFor(() => expect(options()).toEqual(['Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5', 'Opus 4.6', 'Sonnet 4.6']))
  })
})
