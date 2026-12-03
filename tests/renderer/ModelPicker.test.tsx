import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { Composer } from '../../src/renderer/composer/Composer'
import { ModelPicker } from '../../src/renderer/composer/ModelPicker'
import { useAgents } from '../../src/renderer/state/useAgents'
import { everyAgent } from '../../src/shared/agents'
import { choiceForModel, initialChoice } from '../../src/renderer/composer/send'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/goals.fixture'
import { DEFAULT_MODEL } from '../../src/shared/models'
import { run } from './helpers'
import { holdDetection, renderWithAgents } from './renderWithAgents'
import { openSettingsSection } from './settingsPage'

describe('ModelPicker with detection', () => {
  it("marks a missing provider's models Not installed and does not pick them", async () => {
    const onChange = vi.fn()
    renderWithAgents({ claude: 'installed', codex: 'missing', gemini: 'unknown' }, () => <ModelPicker choice={choiceForModel('claude-opus-5-5')} onChange={onChange} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Model: / }))
    const sol = screen.getByRole('option', { name: /GPT-6.2 Sol/ })
    expect(sol).toHaveTextContent('Not installed')
    expect(sol).toHaveAttribute('aria-disabled', 'true')
    // Only a known missing provider is marked; an unknown one is offered as before.
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    expect(screen.getByRole('option', { name: 'Gemini 4 Hydrogen' })).not.toHaveTextContent('Not installed')
    expect(screen.getByRole('option', { name: 'Opus 5.5' })).not.toHaveAttribute('aria-disabled')
    fireEvent.click(sol)
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('option', { name: 'Gemini 4 Hydrogen' }))
    expect(onChange).toHaveBeenCalledWith(choiceForModel('gemini-4-hydrogen'))
  })

  it('without detection marks nothing', () => {
    render(<ModelPicker choice={choiceForModel('claude-opus-5-5')} onChange={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    expect(screen.queryByText('Not installed')).not.toBeInTheDocument()
  })
})

describe('new sessions start on the preferred agent', () => {
  it("the board composer starts on the preferred agent's default model", async () => {
    const seed = sampleSeed()
    render(<App bridge={createFixtureBridge({ ...seed, settings: { ...seed.settings, 'agent.preferred': 'codex' } })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: GPT-6.2 Sol'))
  })

  it("without a preferred agent and no detection, it starts on Claude's", async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: {}, agents: undefined })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: Opus 5.5')
  })

  it("a goal with no runs starts on the preferred agent's default model; the last run still wins", () => {
    expect(initialChoice(null, 'gemini')).toEqual(choiceForModel(DEFAULT_MODEL.gemini.model))
    expect(initialChoice(null, 'claude')).toEqual(choiceForModel(DEFAULT_MODEL.claude.model))
    const last = run({ id: 'r1', goalId: 'g1', provider: 'codex', model: 'gpt-6.2-astra' })
    expect(initialChoice(last, 'gemini')).toMatchObject({ provider: 'codex', model: 'gpt-6.2-astra' })
  })
})

describe('an untouched composer follows the preferred agent; a picked model stays', () => {
  const picker = () => screen.getByRole('button', { name: /^Model: / })
  const pickModel = (name: string) => {
    fireEvent.click(picker())
    fireEvent.click(screen.getByRole('option', { name }))
  }
  /** Settings > General > Default agent set to `name`, then Back to the board under it. */
  const setDefaultAgent = async (name: string) => {
    fireEvent.click(await within(await openSettingsSection('General')).findByRole('button', { name: /^Default agent:/ }))
    fireEvent.click(screen.getByRole('option', { name }))
    await screen.findByRole('button', { name: `Default agent: ${name}` })
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await screen.findByRole('region', { name: 'Needs you' })
  }

  it('detection slower than mount: a stored Gemini gone missing, Claude auto-picked, the board composer moves to Claude', async () => {
    const seed = sampleSeed()
    const bridge = createFixtureBridge({ ...seed, settings: { ...seed.settings, 'agent.preferred': 'gemini' }, agents: { claude: 'installed', codex: 'missing', gemini: 'missing' } })
    const release = holdDetection(bridge)
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Needs you' })
    expect(picker()).toHaveAccessibleName('Model: Gemini 4 Hydrogen')
    release()
    await waitFor(() => expect(picker()).toHaveAccessibleName('Model: Opus 5.5'))
    expect(await bridge.settings.get('agent.preferred')).toBe('claude')
  })

  it('a new Default agent in Settings shows on the untouched board composer on Back', async () => {
    const seed = sampleSeed()
    render(<App bridge={createFixtureBridge({ ...seed, settings: { ...seed.settings, 'agent.preferred': 'claude' }, agents: everyAgent('installed') })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5')
    await setDefaultAgent('Gemini')
    expect(picker()).toHaveAccessibleName('Model: Gemini 4 Hydrogen')
  })

  it('a model picked in the board composer stays when the Default agent changes', async () => {
    const seed = sampleSeed()
    render(<App bridge={createFixtureBridge({ ...seed, settings: { ...seed.settings, 'agent.preferred': 'claude' }, agents: everyAgent('installed') })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    pickModel('GPT-6.2 Astra')
    expect(picker()).toHaveAccessibleName('Model: GPT-6.2 Astra')
    await setDefaultAgent('Gemini')
    expect(picker()).toHaveAccessibleName('Model: GPT-6.2 Astra')
  })

  /** A goal composer with no runs, beside a control that changes the preferred agent. */
  function GoalComposer() {
    const { preferred, setPreferred } = useAgents()
    return (
      <>
        <button onClick={() => void setPreferred('gemini')}>Prefer Gemini</button>
        <output>Preferred: {preferred}</output>
        <Composer lastRun={null} busy={false} onSend={async () => {}} onPreviewHandoff={async () => Promise.reject(new Error('none'))} />
      </>
    )
  }

  it('a goal composer with no runs follows the preferred agent until a model is picked', async () => {
    const { unmount } = renderWithAgents(everyAgent('installed'), () => <GoalComposer />, { 'agent.preferred': 'claude' })
    expect(await screen.findByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: Opus 5.5')
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'kept draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Prefer Gemini' }))
    await waitFor(() => expect(picker()).toHaveAccessibleName('Model: Gemini 4 Hydrogen'))
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('kept draft')
    unmount()

    renderWithAgents(everyAgent('installed'), () => <GoalComposer />, { 'agent.preferred': 'claude' })
    await screen.findByRole('button', { name: /^Model: / })
    pickModel('GPT-6.2 Astra')
    fireEvent.click(screen.getByRole('button', { name: 'Prefer Gemini' }))
    await screen.findByText('Preferred: gemini')
    expect(picker()).toHaveAccessibleName('Model: GPT-6.2 Astra')
  })
})
