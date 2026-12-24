import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createFixtureBridge, sampleModels } from '../../src/renderer/fixtures/orbit.fixture'
import { ModelsSettings } from '../../src/renderer/settings/ModelsSettings'
import { ModelsProvider } from '../../src/renderer/state/useModels'
import { everyAgent } from '../../src/shared/agents'
import { MODELS_SHOWN_KEY } from '../../src/shared/models'

function setup(settings: Record<string, string> = {}) {
  const bridge = createFixtureBridge({ agents: everyAgent('installed'), settings, models: sampleModels() })
  render(
    <ModelsProvider bridge={bridge}>
      <ModelsSettings provider="claude" />
    </ModelsProvider>,
  )
  return bridge
}

const list = () => within(screen.getByRole('group', { name: 'Claude models' }))
const boxes = () => list().getAllByRole('checkbox')
const checked = (name: string) => list().getByRole('checkbox', { name }).getAttribute('aria-checked')
const loaded = () => waitFor(() => expect(list().getByRole('checkbox', { name: 'Haiku 4.5' })).toBeInTheDocument())

describe('ModelsSettings', () => {
  it('lists current models checked first, then older ones unchecked', async () => {
    setup()
    await loaded()
    expect(screen.getByText('Models')).toBeInTheDocument()
    expect(boxes().map((b) => b.textContent)).toEqual([
      'Opus 5.5',
      'Sonnet 5.5',
      'Fable 5.2',
      'Haiku 5.5',
      'Opus 5',
      'Opus 4.8',
      'Opus 4.7',
      'Opus 4.6',
      'Sonnet 5',
      'Sonnet 4.6',
      'Fable 5.1',
      'Fable 5',
      'Haiku 4.5',
    ])
    expect(boxes().map((b) => b.getAttribute('aria-checked'))).toEqual([...Array(4).fill('true'), ...Array(9).fill('false')])
  })

  it('selects one route for Anthropic models, including from a cached catalog with Max as a second entry', async () => {
    const models = sampleModels()
    const bridge = createFixtureBridge({
      agents: everyAgent('installed'),
      settings: { [MODELS_SHOWN_KEY]: '{"claude-opus-5-5":true,"claude-opus-5-5-max":true}' },
      models: { ...models, gemini: [
        ...models.gemini!,
        { id: 'claude-opus-5-5-max', provider: 'gemini', label: 'Claude Opus 5.5' },
        { id: 'claude-opus-5-5', provider: 'gemini', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'] },
      ] },
    })
    render(
      <ModelsProvider bridge={bridge}>
        <ModelsSettings provider="claude" />
        <ModelsSettings provider="gemini" />
      </ModelsProvider>,
    )
    const native = () => list().getByRole('checkbox', { name: 'Opus 5.5' })
    const google = () => within(screen.getByRole('group', { name: 'Gemini models' })).getByRole('checkbox', { name: 'Claude Opus 5.5' })
    await waitFor(() => expect(google()).not.toBeChecked())
    expect(native()).toBeChecked()
    fireEvent.click(google())
    expect(native()).not.toBeChecked()
    expect(google()).toBeChecked()
    await waitFor(async () => expect(JSON.parse((await bridge.settings.get(MODELS_SHOWN_KEY))!)).toMatchObject({
      'claude-opus-5-5': false, 'gemini:claude-opus-5-5': true,
    }))
    fireEvent.click(native())
    expect(native()).toBeChecked()
    expect(google()).not.toBeChecked()
    await waitFor(async () => expect(JSON.parse((await bridge.settings.get(MODELS_SHOWN_KEY))!)).toMatchObject({
      'claude-opus-5-5': true, 'gemini:claude-opus-5-5': false,
    }))
  })

  it('checking an older model writes models.shown with it', async () => {
    const bridge = setup()
    await loaded()
    fireEvent.click(list().getByRole('checkbox', { name: 'Haiku 4.5' }))
    expect(checked('Haiku 4.5')).toBe('true')
    await waitFor(async () => expect(await bridge.settings.get(MODELS_SHOWN_KEY)).toBe('{"claude-haiku-4-5-20251001":true}'))
  })

  it('unchecking a current model stores it off; checking it again drops the override', async () => {
    const bridge = setup()
    await loaded()
    fireEvent.click(list().getByRole('checkbox', { name: 'Sonnet 5.5' }))
    await waitFor(async () => expect(await bridge.settings.get(MODELS_SHOWN_KEY)).toBe('{"claude-sonnet-5-5":false}'))
    expect(checked('Sonnet 5.5')).toBe('false')
    fireEvent.click(list().getByRole('checkbox', { name: 'Sonnet 5.5' }))
    await waitFor(async () => expect(await bridge.settings.get(MODELS_SHOWN_KEY)).toBe('{}'))
    expect(checked('Sonnet 5.5')).toBe('true')
  })

  it('a failed write shows the save error and restores the box', async () => {
    const bridge = setup()
    await loaded()
    bridge.settings.set = vi.fn(async () => {
      throw new Error('disk full')
    })
    fireEvent.click(list().getByRole('checkbox', { name: 'Haiku 4.5' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    expect(checked('Haiku 4.5')).toBe('false')
  })

  it('never lists a retired model, even one checked before it retired', async () => {
    const models = sampleModels()
    const bridge = createFixtureBridge({
      agents: everyAgent('installed'),
      settings: { [MODELS_SHOWN_KEY]: '{"claude-opus-4-6":true}' },
      models: { ...models, claude: models.claude!.map((m) => (m.id === 'claude-opus-4-6' ? { ...m, retired: true as const } : m)) },
    })
    render(
      <ModelsProvider bridge={bridge}>
        <ModelsSettings provider="claude" />
      </ModelsProvider>,
    )
    await loaded()
    expect(boxes().map((b) => b.textContent)).not.toContain('Opus 4.6')
    expect(boxes()).toHaveLength(12)
  })
})
