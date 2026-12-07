import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { Composer } from '../../src/renderer/composer/Composer'
import { ModelPicker } from '../../src/renderer/composer/ModelPicker'
import { AgentsProvider, useAgents } from '../../src/renderer/state/useAgents'
import { ModelsProvider } from '../../src/renderer/state/useModels'
import { everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import { initialChoice, newSessionChoice, shownChoice } from '../../src/renderer/composer/send'
import { createFixtureBridge, sampleModels, sampleSeed } from '../../src/renderer/fixtures/goals.fixture'
import { choiceForModel, DEFAULT_MODEL, MODELS_SHOWN_KEY, setDiscovered } from '../../src/shared/models'
import type { AgentChoice } from '../../src/shared/types'
import { run } from './helpers'
import { holdDetection, renderWithAgents } from './renderWithAgents'
import { openSettingsSection } from './settingsPage'

describe('ModelPicker with discovered models', () => {
  /** The picker, opened, under the agents and models providers, on a fixture bridge holding the sample discovered models. */
  function setup(choice: AgentChoice, settings: Record<string, string> = {}) {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), settings, models: sampleModels() })
    render(
      <AgentsProvider bridge={bridge}>
        <ModelsProvider bridge={bridge}>
          <ModelPicker choice={choice} onChange={() => {}} />
        </ModelsProvider>
      </AgentsProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    return bridge
  }
  const names = () => screen.getAllByRole('option').map((o) => o.textContent ?? '')
  const openMore = () => {
    const more = screen.getByRole('option', { name: 'More' })
    if (more.getAttribute('aria-expanded') !== 'true') fireEvent.click(more)
  }

  it('lists current models under More and leaves older ones out', async () => {
    setup(choiceForModel('gpt-6.2-sol'))
    openMore()
    await waitFor(() => expect(names()).toContain('GPT-6 Luna'))
    expect(names()).not.toContain('GPT-6 Sol')
    expect(names()).not.toContain('Haiku 4.5')
  })

  it('lists an older model Chad checked', async () => {
    setup(choiceForModel('gpt-6.2-sol'), { [MODELS_SHOWN_KEY]: '{"gpt-6-sol":true}' })
    openMore()
    await waitFor(() => expect(names()).toContain('GPT-6 Sol'))
  })

  it('picker shows the chosen model even when not shown', async () => {
    setup({ provider: 'codex', model: 'gpt-6-sol', effort: null, fast: false })
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: GPT-6 Sol'))
    openMore()
    expect(screen.getByRole('option', { name: 'GPT-6 Sol' })).toHaveAttribute('aria-selected', 'true')
  })

  it('a models change adding a newer Opus puts it first', async () => {
    const bridge = setup(choiceForModel('gpt-6.2-sol'))
    openMore()
    await waitFor(() => expect(names()).toContain('GPT-6 Luna'))
    expect(names()[0]).toBe('Opus 5.5')
    const sample = sampleModels()
    act(() =>
      bridge.setModels({
        ...sample,
        claude: [
          { id: 'claude-opus-6', provider: 'claude', label: 'Opus 6', current: true },
          ...sample.claude!.map((m) => (m.id === 'claude-opus-5-5' ? { ...m, current: false } : m)),
        ],
      }),
    )
    await waitFor(() => expect(names()[0]).toBe('Opus 6'))
    expect(names()).not.toContain('Opus 5.5')
  })
})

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

  it("leaves a hidden provider's models out, at the top and under More", async () => {
    renderWithAgents(everyAgent('installed'), () => <ModelPicker choice={choiceForModel('claude-opus-5-5')} onChange={() => {}} />, { [HIDDEN_KEY]: '["codex"]' })
    fireEvent.click(await screen.findByRole('button', { name: /^Model: / }))
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    const names = screen.getAllByRole('option').map((o) => o.textContent ?? '')
    expect(names.some((n) => n.startsWith('GPT'))).toBe(false)
    expect(names).toContain('Opus 5.5')
    expect(names).toContain('Gemini 4 Hydrogen')
    expect(screen.queryByText('Not installed')).not.toBeInTheDocument()
  })

  it('a new session whose pick goes hidden starts on the preferred agent instead', async () => {
    const onStart = vi.fn(async () => {})
    let settings!: Parameters<Parameters<typeof renderWithAgents>[1]>[0]
    renderWithAgents(everyAgent('installed'), (s) => {
      settings = s
      return <SessionComposer mode={{ kind: 'start', onStart, folders: async () => ['/Users/me/work'], chooseFolder: async () => null, settings: s }} />
    })
    fireEvent.click(await screen.findByRole('button', { name: /^Model: / }))
    fireEvent.click(screen.getByRole('option', { name: /GPT-6.2 Sol/ }))
    expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: GPT-6.2 Sol')
    await act(() => settings.set(HIDDEN_KEY, '["codex"]'))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: Opus 5.5 · High'))
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'Go' } })
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Message' }), { key: 'Enter' })
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ provider: 'claude', model: 'claude-opus-5-5' })))
  })

  it('a pick on a hidden provider falls back to the preferred agent; any other pick stays', () => {
    const sol = choiceForModel('gpt-6.2-sol')
    expect(shownChoice(sol, ['codex'], 'gemini')).toEqual(newSessionChoice('gemini'))
    expect(shownChoice(sol, ['gemini'], 'claude')).toBe(sol)
    expect(shownChoice(sol, [], 'claude')).toBe(sol)
  })

  it('without detection marks nothing', () => {
    render(<ModelPicker choice={choiceForModel('claude-opus-5-5')} onChange={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    expect(screen.queryByText('Not installed')).not.toBeInTheDocument()
  })
})

describe('ModelPicker openRequest', () => {
  it('openRequest opens the menu, with focus in its list; a value it had at mount does not', () => {
    const choice = choiceForModel('claude-opus-5-5')
    const { rerender } = render(<ModelPicker choice={choice} onChange={() => {}} openRequest={0} />)
    expect(screen.queryByRole('listbox', { name: 'Model' })).not.toBeInTheDocument()
    rerender(<ModelPicker choice={choice} onChange={() => {}} openRequest={1} />)
    expect(screen.getByRole('listbox', { name: 'Model' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('listbox', { name: 'Model' }), { key: 'Escape' })
    expect(screen.queryByRole('listbox', { name: 'Model' })).not.toBeInTheDocument()
    rerender(<ModelPicker choice={choice} onChange={() => {}} openRequest={2} />)
    expect(screen.getByRole('listbox', { name: 'Model' })).toBeInTheDocument()
  })

  it('a disabled picker does not open on request', () => {
    const choice = choiceForModel('claude-opus-5-5')
    const { rerender } = render(<ModelPicker choice={choice} onChange={() => {}} disabled openRequest={0} />)
    rerender(<ModelPicker choice={choice} onChange={() => {}} disabled openRequest={1} />)
    expect(screen.queryByRole('listbox', { name: 'Model' })).not.toBeInTheDocument()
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
    expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: Opus 5.5 · High')
  })

  it("a goal with no runs starts on the preferred agent's default model; the last run still wins", () => {
    expect(initialChoice(null, 'gemini')).toEqual(choiceForModel(DEFAULT_MODEL.gemini.model))
    expect(initialChoice(null, 'claude')).toEqual(choiceForModel(DEFAULT_MODEL.claude.model))
    const last = run({ id: 'r1', goalId: 'g1', provider: 'codex', model: 'gpt-6.2-astra' })
    expect(initialChoice(last, 'gemini')).toMatchObject({ provider: 'codex', model: 'gpt-6.2-astra' })
  })

  it('a new run after one on a model that takes no effort carries none', () => {
    setDiscovered({ claude: [{ id: 'claude-haiku-4-5-20251001', provider: 'claude', label: 'Haiku 4.5', efforts: [] }] })
    const last = run({ id: 'r1', goalId: 'g1', provider: 'claude', model: 'claude-haiku-4-5-20251001', effort: 'high' })
    expect(initialChoice(last, 'claude')).toMatchObject({ model: 'claude-haiku-4-5-20251001', effort: null })
    // An effort the model takes, and any on a model outside the catalog, carries as stored.
    expect(initialChoice(run({ id: 'r2', goalId: 'g1', provider: 'claude', model: 'claude-opus-5-5', effort: 'max' }), 'claude').effort).toBe('max')
    expect(initialChoice(run({ id: 'r3', goalId: 'g1', provider: 'claude', model: 'claude-opus-4-1', effort: 'max' }), 'claude').effort).toBe('max')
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
    expect(picker()).toHaveAccessibleName('Model: Gemini 4 Hydrogen · High')
    release()
    await waitFor(() => expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · High'))
    expect(await bridge.settings.get('agent.preferred')).toBe('claude')
  })

  it('a new Default agent in Settings shows on the untouched board composer on Back', async () => {
    const seed = sampleSeed()
    render(<App bridge={createFixtureBridge({ ...seed, settings: { ...seed.settings, 'agent.preferred': 'claude' }, agents: everyAgent('installed') })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · High')
    await setDefaultAgent('Gemini')
    expect(picker()).toHaveAccessibleName('Model: Gemini 4 Hydrogen · High')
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
        <Composer goalId="g1" lastRun={null} busy={false} onSend={async () => {}} onPreviewHandoff={async () => Promise.reject(new Error('none'))} />
      </>
    )
  }

  it('a goal composer with no runs follows the preferred agent until a model is picked', async () => {
    const { unmount } = renderWithAgents(everyAgent('installed'), () => <GoalComposer />, { 'agent.preferred': 'claude' })
    expect(await screen.findByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: Opus 5.5 · High')
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'kept draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Prefer Gemini' }))
    await waitFor(() => expect(picker()).toHaveAccessibleName('Model: Gemini 4 Hydrogen · High'))
    expect(screen.getByRole('combobox', { name: 'Message' })).toHaveValue('kept draft')
    unmount()

    renderWithAgents(everyAgent('installed'), () => <GoalComposer />, { 'agent.preferred': 'claude' })
    await screen.findByRole('button', { name: /^Model: / })
    pickModel('GPT-6.2 Astra')
    fireEvent.click(screen.getByRole('button', { name: 'Prefer Gemini' }))
    await screen.findByText('Preferred: gemini')
    expect(picker()).toHaveAccessibleName('Model: GPT-6.2 Astra')
  })
})

describe('effort', () => {
  /** The picker holding its own choice, as the composers do, reporting each change to `onChange`. */
  function Held({ initial, onChange }: { initial: AgentChoice; onChange(next: AgentChoice): void }) {
    const [choice, setChoice] = useState(initial)
    return (
      <ModelPicker
        choice={choice}
        onChange={(next) => {
          onChange(next)
          setChoice(next)
        }}
      />
    )
  }
  const picker = () => screen.getByRole('button', { name: /^Model: / })
  const effortRow = () => screen.getByRole('option', { name: /^Effort/ })
  const LEVEL_LABELS = ['Low', 'Medium', 'High', 'Extra high', 'Max', 'Ultra']
  /** The open menu's level rows, by label. */
  const levels = () =>
    screen
      .getAllByRole('option')
      .map((o) => o.textContent ?? '')
      .filter((text) => LEVEL_LABELS.includes(text))

  it("a model picks its provider's default effort (none for Codex); a carried one stays only within its provider, on a model that takes it", () => {
    expect(choiceForModel('claude-opus-5-5')).toEqual({ provider: 'claude', model: 'claude-opus-5-5', effort: 'high', fast: false })
    expect(choiceForModel('gpt-6.2-sol').effort).toBeNull()
    expect(choiceForModel('gpt-6.2-astra').effort).toBeNull()
    expect(choiceForModel('gemini-4-hydrogen').effort).toBe('high')
    // Within a provider the effort carries; across providers the new model's default stands.
    expect(choiceForModel('claude-fable-5-2', false, { provider: 'claude', effort: 'max' }).effort).toBe('max')
    expect(choiceForModel('gpt-6.2-astra', false, { provider: 'codex', effort: 'ultra' }).effort).toBe('ultra')
    expect(choiceForModel('gpt-6.2-sol', false, { provider: 'claude', effort: 'max' }).effort).toBeNull()
    expect(choiceForModel('gemini-4-hydrogen', false, { provider: 'codex', effort: 'low' }).effort).toBe('high')
    // One the model does not take, or none (the CLI's default), gives way to the model's default.
    expect(choiceForModel('claude-opus-5-5', false, { provider: 'claude', effort: 'ultra' }).effort).toBe('high')
    expect(choiceForModel('gemini-4-hydrogen', false, { provider: 'gemini', effort: null }).effort).toBe('high')
  })

  it('shows an Effort row with the current level, collapsed, between the models and Fast; the trigger says the level', () => {
    render(<ModelPicker choice={{ ...choiceForModel('claude-opus-5-5'), effort: 'xhigh' }} onChange={() => {}} />)
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · Extra high')
    fireEvent.click(picker())
    expect(effortRow()).toHaveAttribute('aria-expanded', 'false')
    const names = screen.getAllByRole('option').map((o) => o.textContent)
    expect(names.slice(-2)).toEqual(['EffortExtra high', 'FastFaster replies, higher costOff'])
    expect(levels()).toEqual([])
  })

  it("expanding lists the model's levels per provider, the current one selected", () => {
    const cases: [string, string, string[]][] = [
      ['claude-opus-5-5', 'High', ['Low', 'Medium', 'High', 'Extra high', 'Max']],
      ['gpt-6.2-sol', 'Medium', ['Low', 'Medium', 'High', 'Extra high', 'Max', 'Ultra']],
      ['gemini-4-hydrogen', 'High', ['Low', 'Medium', 'High', 'Extra high']],
    ]
    for (const [model, current, expected] of cases) {
      const effort = current.toLowerCase()
      const view = render(<ModelPicker choice={{ ...choiceForModel(model), effort }} onChange={() => {}} />)
      fireEvent.click(picker())
      fireEvent.click(effortRow())
      expect(effortRow()).toHaveAttribute('aria-expanded', 'true')
      expect(levels()).toEqual(expected)
      expect(screen.getByRole('option', { name: current })).toHaveAttribute('aria-selected', 'true')
      view.unmount()
    }
  })

  it('picking a level changes only the effort and leaves the menu open', () => {
    const onChange = vi.fn()
    render(<Held initial={choiceForModel('claude-opus-5-5', true)} onChange={onChange} />)
    fireEvent.click(picker())
    fireEvent.click(effortRow())
    fireEvent.click(screen.getByRole('option', { name: 'Max' }))
    expect(onChange).toHaveBeenCalledWith({ provider: 'claude', model: 'claude-opus-5-5', effort: 'max', fast: true })
    expect(screen.getByRole('listbox', { name: 'Model' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Max' })).toHaveAttribute('aria-selected', 'true')
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · Max · Fast')
  })

  it('from the keyboard, ArrowRight opens Effort, ArrowLeft closes it, and Enter picks a level', () => {
    const onChange = vi.fn()
    render(<Held initial={choiceForModel('claude-opus-5-5')} onChange={onChange} />)
    fireEvent.click(picker())
    const list = screen.getByRole('listbox', { name: 'Model' })
    // Opus, Sol, Astra, More, then Effort.
    for (let i = 0; i < 4; i++) fireEvent.keyDown(list, { key: 'ArrowDown' })
    expect(list).toHaveAttribute('aria-activedescendant', effortRow().id)
    fireEvent.keyDown(list, { key: 'ArrowRight' })
    expect(levels()).toEqual(['Low', 'Medium', 'High', 'Extra high', 'Max'])
    fireEvent.keyDown(list, { key: 'ArrowLeft' })
    expect(levels()).toEqual([])
    fireEvent.keyDown(list, { key: 'ArrowRight' })
    // Down through Low, Medium and High to Extra high.
    for (let i = 0; i < 4; i++) fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ effort: 'xhigh' }))
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · Extra high')
    // Fast is still the last row, below the open levels.
    for (let i = 0; i < 12; i++) fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ effort: 'xhigh', fast: true }))
  })

  it("a model switch carries the effort within its provider and resets it to the new model's default across providers", () => {
    const onChange = vi.fn()
    render(<Held initial={{ ...choiceForModel('claude-opus-5-5'), effort: 'max' }} onChange={onChange} />)
    fireEvent.click(picker())
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    fireEvent.click(screen.getByRole('option', { name: 'Sonnet 5.5' }))
    expect(onChange).toHaveBeenLastCalledWith({ provider: 'claude', model: 'claude-sonnet-5-5', effort: 'max', fast: false })
    expect(picker()).toHaveAccessibleName('Model: Sonnet 5.5 · Max')
    fireEvent.click(picker())
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Sol' }))
    expect(onChange).toHaveBeenLastCalledWith({ provider: 'codex', model: 'gpt-6.2-sol', effort: null, fast: false })
    expect(picker()).toHaveAccessibleName('Model: GPT-6.2 Sol')
  })
})
