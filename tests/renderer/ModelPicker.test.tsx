import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { Composer } from '../../src/renderer/composer/Composer'
import { dotRow, ModelPicker } from '../../src/renderer/composer/ModelPicker'
import { runAgent } from '../../src/renderer/composer/RunSettings'
import { AgentsProvider, useAgents } from '../../src/renderer/state/useAgents'
import { DotProvider } from '../../src/renderer/state/useDot'
import { ModelsProvider } from '../../src/renderer/state/useModels'
import { everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import { initialChoice, newSessionChoice, shownChoice } from '../../src/renderer/composer/send'
import { createFixtureBridge, DOT_PREVIEWS, sampleModels, sampleSeed } from '../../src/renderer/fixtures/goals.fixture'
import { DOT_ENABLED_KEY, DOT_NOT_CONNECTED, dotDisplayName, type DotStatus } from '../../src/shared/dot'
import { choiceForModel, DEFAULT_MODEL, DOT_MODEL, MODELS_SHOWN_KEY, setDiscovered, switchableModels } from '../../src/shared/models'
import { SCRATCH, type ChildDefaults } from '../../src/shared/thread'
import type { AgentChoice, OrbitBridge } from '../../src/shared/types'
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

describe('the ChatGPT dot in new-session pickers', () => {
  const picker = () => screen.getByRole('button', { name: /^Model: / })
  const options = () => screen.getAllByRole('option').map((o) => o.textContent ?? '')
  const start = { kind: 'start' as const, onStart: async () => {}, folders: async () => ['/Users/me/work'], chooseFolder: async () => null }

  /** `ui` (given the bridge's settings) under detection, every agent installed, and a DotProvider whose dot is `dot`. */
  function renderWithDot(dot: DotStatus, ui: (settings: OrbitBridge['settings']) => ReactNode, settings: Record<string, string> = {}) {
    const bridge = createFixtureBridge({ settings: { 'agent.preferred': 'claude', ...settings }, agents: everyAgent('installed'), dot })
    const view = render(
      <AgentsProvider bridge={bridge}>
        <DotProvider bridge={bridge}>{ui(bridge.settings)}</DotProvider>
      </AgentsProvider>,
    )
    return { bridge, view }
  }

  /** The picker holding its own choice, as a new session's does. */
  function Held({ initial = choiceForModel('claude-opus-5-5'), offerOneConversation = true, onChange }: { initial?: AgentChoice; offerOneConversation?: boolean; onChange?(next: AgentChoice): void }) {
    const [choice, setChoice] = useState(initial)
    return (
      <ModelPicker
        choice={choice}
        offerOneConversation={offerOneConversation}
        onChange={(next) => {
          setChoice(next)
          onChange?.(next)
        }}
      />
    )
  }

  it('found: the dot heads the list under its name and mark, in the link color the composer controls use; picking it starts on the dot, named on the trigger', async () => {
    const onChange = vi.fn()
    renderWithDot(DOT_PREVIEWS.ready!, () => <Held onChange={onChange} />)
    fireEvent.click(picker())
    const pip = await screen.findByRole('option', { name: 'Pip' })
    expect(options().slice(0, 5)).toEqual(['Pip', 'Opus 5.5', 'GPT-6.2 Sol', 'GPT-6.2 Astra', 'More'])
    expect(pip.querySelector('svg')).not.toBeNull()
    expect(pip.querySelector('[class*="dotReady"]')).not.toBeNull()
    expect(pip).not.toHaveAttribute('aria-disabled')
    fireEvent.click(pip)
    expect(onChange).toHaveBeenLastCalledWith(choiceForModel(DOT_MODEL))
    expect(picker()).toHaveAccessibleName('Model: Pip')
    // No effort or speed to choose on the dot.
    fireEvent.click(picker())
    expect(screen.queryByRole('option', { name: 'Effort' })).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /^Fast/ })).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Pip' })).toHaveAttribute('aria-selected', 'true')
  })

  it('failed: the row says Unavailable, carries why, and cannot be picked', async () => {
    const onChange = vi.fn()
    renderWithDot(DOT_PREVIEWS.error!, () => <Held onChange={onChange} />)
    fireEvent.click(picker())
    const row = await screen.findByRole('option', { name: /^Pip/ })
    expect(row).toHaveTextContent('Unavailable')
    expect(row).toHaveAttribute('aria-disabled', 'true')
    // Dimmed like a missing agent, not in the link color.
    expect(row.querySelector('[class*="dotReady"]')).toBeNull()
    expect(row).toHaveAttribute('aria-description', (DOT_PREVIEWS.error as Extract<DotStatus, { state: 'error' }>).error)
    fireEvent.click(row)
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByRole('listbox', { name: 'Model' })).toBeInTheDocument()
  })

  it('a failure before the dot was ever found names it ChatGPT dot; off, none or looking has no row', () => {
    expect(dotRow({ state: 'error', error: 'Codex is not signed in' })).toEqual({ label: 'ChatGPT dot', unavailable: true })
    expect(dotRow({ state: 'off' })).toBeNull()
    expect(dotRow({ state: 'none' })).toBeNull()
    expect(dotRow({ state: 'looking' })).toBeNull()
    expect(dotRow(null)).toBeNull()
  })

  it('no dot on the account: no row', async () => {
    renderWithDot({ state: 'none' }, () => <Held />)
    await act(async () => {})
    fireEvent.click(picker())
    expect(options()).not.toContain('Pip')
    expect(options().some((o) => o.includes('Unavailable'))).toBe(false)
  })

  it('turned off in Settings: no row, even with a dot found', async () => {
    renderWithDot(DOT_PREVIEWS.ready!, () => <Held />, { [DOT_ENABLED_KEY]: 'off' })
    await act(async () => {})
    fireEvent.click(picker())
    expect(options()).not.toContain('Pip')
  })

  it("a picker that is not a new session's (offerOneConversation unset) never shows the dot", async () => {
    renderWithDot(DOT_PREVIEWS.ready!, () => <Held offerOneConversation={false} />)
    await act(async () => {})
    fireEvent.click(picker())
    expect(options()).not.toContain('Pip')
  })

  it('the dot picked, then failed: the pick stays, its row says Unavailable and why, and Send is off with that reason until it recovers', async () => {
    const onStart = vi.fn(async () => {})
    const name = dotDisplayName(DOT_PREVIEWS.ready!)
    const failure = 'Could not find your dot: HTTP 503'
    const { bridge } = renderWithDot(DOT_PREVIEWS.ready!, (settings) => <SessionComposer mode={{ ...start, onStart, settings }} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Model: / }))
    fireEvent.click(await screen.findByRole('option', { name }))
    await waitFor(() => expect(picker()).toHaveAccessibleName(`Model: ${name}`))
    let status: DotStatus = { state: 'error', name, error: failure }
    bridge.dot.status = async () => status
    await act(() => bridge.settings.set(DOT_ENABLED_KEY, 'on'))
    // A draft typed for the dot never goes to a CLI: the pick stays the dot's, and Send waits with why.
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'Plan my week' } })
    await waitFor(() => expect(screen.getByText(failure)).toBeInTheDocument())
    expect(picker()).toHaveAccessibleName(`Model: ${name}`)
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Message' }), { key: 'Enter' })
    fireEvent.click(picker())
    const row = await screen.findByRole('option', { name: new RegExp(`^${name}`) })
    expect(row).toHaveTextContent('Unavailable')
    expect(row).toHaveAttribute('aria-description', failure)
    expect(row).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(picker())
    expect(onStart).not.toHaveBeenCalled()
    // Turned off meanwhile: still the dot's, still held, saying where to turn it on.
    status = { state: 'off' }
    await act(() => bridge.settings.set(DOT_ENABLED_KEY, 'on'))
    await waitFor(() => expect(screen.getByText(DOT_NOT_CONNECTED)).toBeInTheDocument())
    expect(picker()).toHaveAccessibleName(`Model: ${dotDisplayName(null)}`)
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    // Back: Send goes, to the dot.
    status = DOT_PREVIEWS.ready!
    await act(() => bridge.settings.set(DOT_ENABLED_KEY, 'on'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1))
    expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ provider: 'dot', model: DOT_MODEL, text: 'Plan my week' }))
  })

  it('the dot failed while picked: picking another agent unblocks Send, and the message goes there only then', async () => {
    const onStart = vi.fn(async () => {})
    const name = dotDisplayName(DOT_PREVIEWS.ready!)
    const { bridge } = renderWithDot(DOT_PREVIEWS.ready!, (settings) => <SessionComposer mode={{ ...start, onStart, settings }} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Model: / }))
    fireEvent.click(await screen.findByRole('option', { name }))
    bridge.dot.status = async () => ({ state: 'error', name, error: 'down' })
    await act(() => bridge.settings.set(DOT_ENABLED_KEY, 'on'))
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'Fix the build' } })
    await waitFor(() => expect(screen.getByText('down')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    fireEvent.click(picker())
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ provider: 'claude', text: 'Fix the build' })))
  })

  it('a fresh look for the dot keeps the pick', async () => {
    const onChange = vi.fn()
    const name = dotDisplayName(DOT_PREVIEWS.ready!)
    const { bridge } = renderWithDot(DOT_PREVIEWS.ready!, () => <Held initial={choiceForModel(DOT_MODEL)} onChange={onChange} />)
    await waitFor(() => expect(picker()).toHaveAccessibleName(`Model: ${name}`))
    bridge.dot.status = async () => ({ state: 'looking' })
    await act(() => bridge.settings.set(DOT_ENABLED_KEY, 'on'))
    await act(async () => {})
    expect(onChange).not.toHaveBeenCalled()
  })

  it('with the dot picked, a new session has no folder or permission picker, needs no folder, holds for no folder check, and saves no CLI pick', async () => {
    const onStart = vi.fn(async () => {})
    const checkFolder = vi.fn(async () => '/Users/me/other')
    const name = dotDisplayName(DOT_PREVIEWS.ready!)
    let settings: OrbitBridge['settings'] | null = null
    // No recent folder: a CLI session would wait for one.
    renderWithDot(DOT_PREVIEWS.ready!, (s) => {
      settings = s
      return <SessionComposer mode={{ ...start, folders: async () => [], onStart, checkFolder, settings: s }} />
    })
    await screen.findByText('Choose a folder to start in')
    expect(screen.getByRole('button', { name: /^Permissions:/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    fireEvent.click(await screen.findByRole('option', { name }))
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Folder/ })).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /^Permissions:/ })).not.toBeInTheDocument()
    expect(screen.queryByText('Choose a folder to start in')).not.toBeInTheDocument()
    const set = vi.spyOn(settings!, 'set')
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'Plan my week' } })
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Message' }), { key: 'Enter' })
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1))
    expect(onStart).toHaveBeenCalledWith({ ...choiceForModel(DOT_MODEL), folder: SCRATCH, permissionProfile: 'auto', text: 'Plan my week' })
    expect(checkFolder).not.toHaveBeenCalled()
    expect(set).not.toHaveBeenCalled()
  })

  it('the board composer offers the dot', async () => {
    renderWithDot(DOT_PREVIEWS.ready!, (settings) => <SessionComposer mode={{ ...start, settings }} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Model: / }))
    expect(await screen.findByRole('option', { name: 'Pip' })).toBeInTheDocument()
  })

  it('a new child session under a card does not offer the dot', async () => {
    const defaults: ChildDefaults = {
      parent: { type: 'run', id: 'r1' },
      provider: 'claude', model: 'claude-opus-5-5', fast: false, effort: 'high', folder: '/Users/me/work',
      forkBlocked: { claude: null, codex: null, gemini: null, dot: null }, live: false,
    }
    renderWithDot(DOT_PREVIEWS.ready!, (settings) => <SessionComposer mode={{ ...start, settings, child: { defaults, onCancel: () => {} } }} />)
    await act(async () => {})
    fireEvent.click(await screen.findByRole('button', { name: /^Model: / }))
    await screen.findByRole('option', { name: 'More' })
    expect(options()).not.toContain('Pip')
  })

  it('a goal composer starting a new run does not offer the dot: a goal runs agent CLIs only', async () => {
    renderWithDot(DOT_PREVIEWS.ready!, () => (
      <Composer goalId="g1" lastRun={null} busy={false} onSend={async () => {}} onPreviewHandoff={async () => Promise.reject(new Error('none'))} />
    ))
    // The dot's status has landed (the board's picker would list it now), and the goal's still does not.
    await act(async () => {})
    fireEvent.click(await screen.findByRole('button', { name: /^Model: / }))
    await screen.findByRole('option', { name: 'More' })
    expect(options().slice(0, 4)).toEqual(['Opus 5.5', 'GPT-6.2 Sol', 'GPT-6.2 Astra', 'More'])
    expect(options()).not.toContain('Pip')
  })

  it('a dot run gets no RunSettings: nothing on it (model, effort, speed) changes mid-session', () => {
    const changes = { setFast: vi.fn(), setEffort: vi.fn(), setModel: vi.fn() }
    const dotRun = run({ id: 'r2', goalId: null, provider: 'dot', model: DOT_MODEL, effort: null, origin: 'orbit' })
    expect(runAgent(dotRun, changes)).toBeUndefined()
    // The same Orbit run on a catalog model does get them.
    expect(runAgent(run({ id: 'r3', goalId: null, provider: 'codex', model: 'gpt-6.2-sol', origin: 'orbit' }), changes)).toBeDefined()
  })

  it("a running session never switches into the dot: another provider's run is offered only its own models", () => {
    const codexRun = run({ id: 'r1', goalId: 'g1', provider: 'codex', model: 'gpt-6.2-sol', origin: 'orbit' })
    expect(switchableModels(codexRun)).not.toContain(DOT_MODEL)
    expect(switchableModels(codexRun).length).toBeGreaterThan(0)
    expect(switchableModels(run({ id: 'r2', goalId: 'g1', provider: 'dot', model: DOT_MODEL, origin: 'orbit' }))).toEqual([])
  })
})
