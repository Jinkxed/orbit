import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { dotRow, ModelPicker } from '../../src/renderer/composer/ModelPicker'
import { ClaudeVersionProvider } from '../../src/renderer/composer/claudeVersion'
import { runAgent } from '../../src/renderer/composer/RunSettings'
import { AgentsProvider, useAgents } from '../../src/renderer/state/useAgents'
import { DotProvider } from '../../src/renderer/state/useDot'
import { ModelsProvider } from '../../src/renderer/state/useModels'
import { AGENT_DEFAULT_KEY, AGENT_PREFERRED_KEY, everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import { newDraft } from '../../src/renderer/composer/drafts'
import { shownChoice } from '../../src/renderer/composer/send'
import { createFixtureBridge, DOT_PREVIEWS, sampleModels, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { DOT_ENABLED_KEY, DOT_NOT_CONNECTED, dotDisplayName, type DotStatus } from '../../src/shared/dot'
import { availableDefault, choiceForModel, DEFAULT_MODEL, DOT_MODEL, MODELS_SHOWN_KEY, startingChoice, switchableModels } from '../../src/shared/models'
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

  it('starts Copilot with its advertised model and manual approvals even with Full access remembered', async () => {
    const bridge = createFixtureBridge({
      agents: everyAgent('installed'),
      models: { copilot: [
        { id: 'copilot-default', provider: 'copilot', label: 'Copilot default' },
        { id: 'copilot:claude-opus-5-5', provider: 'copilot', label: 'Opus 5.5' },
      ] },
      settings: { 'composer.permission': 'full' },
    })
    const draft = newDraft()
    draft.extraFolders = ['/Users/me/notes']
    draft.delegation = 'balanced'
    const onStart = vi.fn(async () => {})
    render(
      <AgentsProvider bridge={bridge}>
        <ModelsProvider bridge={bridge}>
          <SessionComposer draft={draft} mode={{ kind: 'start', onStart, folders: async () => ['/Users/me/work'], chooseFolder: async () => null, settings: bridge.settings }} />
        </ModelsProvider>
      </AgentsProvider>,
    )
    expect(await screen.findByRole('button', { name: 'Permissions: Full access' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Model: Opus 5.5' }))
    openMore()
    expect(screen.getByRole('option', { name: 'Copilot default' })).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('option', { name: 'Opus 5.5 (Copilot)' }))
    expect(screen.getByRole('button', { name: 'Model: Opus 5.5 (Copilot)' })).toBeInTheDocument()
    expect(screen.getByText('Manual approvals')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Permissions:/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Extra folders' })).not.toBeInTheDocument()
    const message = screen.getByRole('combobox', { name: 'Message' })
    fireEvent.change(message, { target: { value: 'Review this diff' } })
    fireEvent.keyDown(message, { key: 'Enter' })
    await waitFor(() => expect(onStart).toHaveBeenCalledWith({
      provider: 'copilot', model: 'copilot:claude-opus-5-5', effort: null, fast: false,
      folder: '/Users/me/work', permissionProfile: 'auto', text: 'Review this diff',
    }))
    expect(await bridge.settings.get('composer.permission')).toBe('full')
    expect(draft.extraFolders).toEqual(['/Users/me/notes'])
  })

  it('routes a new session to the chosen provider even when its default used the same model through the other provider', async () => {
    const sample = sampleModels()
    const bridge = createFixtureBridge({
      agents: everyAgent('installed'),
      models: { ...sample, gemini: [
        ...sample.gemini!,
        { id: 'claude-opus-5-5', provider: 'gemini', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'max'] },
      ] },
    })
    const onStart = vi.fn(async () => {})
    render(
      <AgentsProvider bridge={bridge}>
        <ModelsProvider bridge={bridge}>
          <SessionComposer mode={{ kind: 'start', onStart, folders: async () => ['/Users/me/work'], chooseFolder: async () => null, settings: bridge.settings }} />
        </ModelsProvider>
      </AgentsProvider>,
    )
    const model = () => screen.getByRole('button', { name: /^Model: / })
    await waitFor(() => expect(model()).toHaveAccessibleName('Model: Opus 5.5'))
    await act(() => bridge.settings.set(MODELS_SHOWN_KEY, '{"claude-opus-5-5":false,"gemini:claude-opus-5-5":true}'))
    await waitFor(() => expect(model()).toHaveAccessibleName('Model: Claude Opus 5.5'))
    fireEvent.click(model())
    openMore()
    expect(screen.getAllByRole('option', { name: /Opus 5\.5/ })).toHaveLength(1)
    expect(screen.getByRole('option', { name: 'Claude Opus 5.5' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('option', { name: 'Fast' })).not.toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('listbox', { name: 'Model' }), { key: 'Escape' })
    const message = screen.getByRole('combobox', { name: 'Message' })
    fireEvent.change(message, { target: { value: 'Go' } })
    fireEvent.keyDown(message, { key: 'Enter' })
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'gemini', model: 'claude-opus-5-5', effort: 'high', fast: false,
    })))
  })

  it.each(['saved Gemini default', 'Gemini-only install'] as const)('keeps Opus available on a %s', async (scenario) => {
    const model = 'claude-opus-5-5'
    const solo = scenario === 'Gemini-only install'
    const bridge = createFixtureBridge({
      agents: solo ? { ...everyAgent('installed'), claude: 'missing' } : everyAgent('installed'),
      settings: {
        [AGENT_PREFERRED_KEY]: 'gemini',
        ...(solo ? {} : { [AGENT_DEFAULT_KEY]: JSON.stringify({ model, effort: 'max', fast: false }) }),
      },
      models: { gemini: [{ id: model, provider: 'gemini', label: 'Claude Opus 5.5', efforts: ['high', 'max'] }] },
    })
    const onStart = vi.fn(async () => {})
    render(
      <AgentsProvider bridge={bridge}>
        <ModelsProvider bridge={bridge}>
          <SessionComposer mode={{ kind: 'start', onStart, folders: async () => ['/Users/me/work'], chooseFolder: async () => null, settings: bridge.settings }} />
        </ModelsProvider>
      </AgentsProvider>,
    )
    const trigger = screen.getByRole('button', { name: /^Model: / })
    await waitFor(() => expect(trigger).toHaveAccessibleName(solo ? 'Model: Gemini 4 Hydrogen' : 'Model: Claude Opus 5.5'))
    fireEvent.click(trigger)
    openMore()
    const opus = await screen.findByRole('option', { name: 'Claude Opus 5.5' })
    expect(screen.getAllByRole('option', { name: /Opus 5\.5/ })).toHaveLength(1)
    expect(opus).not.toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(opus)
    const message = screen.getByRole('combobox', { name: 'Message' })
    fireEvent.change(message, { target: { value: 'Go' } })
    fireEvent.keyDown(message, { key: 'Enter' })
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'gemini', model, effort: solo ? 'high' : 'max',
    })))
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
    renderWithAgents({ claude: 'installed', codex: 'missing', gemini: 'unknown', copilot: 'missing' }, () => <ModelPicker choice={choiceForModel('claude-opus-5-5')} onChange={onChange} />)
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
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: Opus 5.5'))
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'Go' } })
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Message' }), { key: 'Enter' })
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ provider: 'claude', model: 'claude-opus-5-5' })))
  })

  it('a pick on a hidden provider falls back to the preferred agent; any other pick stays', () => {
    const sol = choiceForModel('gpt-6.2-sol')
    expect(shownChoice(sol, ['codex'], 'gemini', null)).toEqual(startingChoice('gemini'))
    expect(shownChoice(sol, ['gemini'], 'claude', null)).toBe(sol)
    expect(shownChoice(sol, [], 'claude', null)).toBe(sol)
    // The fallback keeps a picked effort its model takes, as a pick does.
    expect(shownChoice({ ...sol, effort: 'low' }, ['codex'], 'gemini', null)).toEqual({ ...startingChoice('gemini'), effort: 'low' })
    expect(shownChoice({ ...sol, effort: 'ultra' }, ['codex'], 'claude', null)).toEqual(startingChoice('claude'))
    // The fallback lands on the stored default when it is the preferred agent's.
    const saved = { model: 'claude-sonnet-5-5', effort: 'max', fast: false }
    expect(shownChoice(sol, ['codex'], 'claude', saved).model).toBe('claude-sonnet-5-5')
  })

  it("an OpenRouter pick stays with ChatGPT hidden: its showing is OpenRouter's own, not its engine's", () => {
    const autoCode = choiceForModel('openrouter/auto-code', false, undefined, 'codex')
    expect(shownChoice(autoCode, ['codex'], 'claude', null)).toBe(autoCode)
    // Not offered, it gives way to Codex's own default; and a hidden provider's fallback to a saved OpenRouter default
    // gives way the same.
    expect(shownChoice(autoCode, [], 'claude', null, true).model).toBe(availableDefault('codex'))
    const opus = choiceForModel('claude-opus-5-5')
    const savedAuto = { model: 'openrouter/auto-code', effort: null, fast: false }
    expect(shownChoice(opus, ['claude'], 'codex', savedAuto).model).toBe('openrouter/auto-code')
    expect(shownChoice(opus, ['claude'], 'codex', savedAuto, true)).toMatchObject({ provider: 'codex', model: availableDefault('codex') })
  })

  it("a new session starts on the stored default while it is the preferred agent's listed model, else the provider's own", () => {
    const saved = { model: 'gpt-6.2-astra', effort: 'ultra', fast: true }
    expect(startingChoice('codex', saved)).toEqual({ provider: 'codex', model: 'gpt-6.2-astra', effort: 'ultra', fast: true })
    // Another provider preferred (setup or detection moved it): that provider's own default.
    expect(startingChoice('claude', saved)).toEqual(startingChoice('claude'))
    // An effort the model no longer takes goes to its default; Fast drops where the model has none.
    expect(startingChoice('claude', { model: 'claude-sonnet-5-5', effort: 'ultra', fast: true })).toEqual({
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      effort: 'high',
      fast: false,
    })
    // A model no longer in the catalog: the provider's own default.
    expect(startingChoice('codex', { model: 'gpt-gone', effort: 'low', fast: false })).toEqual(startingChoice('codex'))
    expect(startingChoice('codex')).toEqual({ provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', fast: false })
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
    expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: Opus 5.5')
  })

  it("a new session's choice is the preferred agent's default model", () => {
    expect(startingChoice('gemini')).toEqual(choiceForModel(DEFAULT_MODEL.gemini.model))
    expect(startingChoice('claude')).toEqual(choiceForModel(DEFAULT_MODEL.claude.model))
    expect(startingChoice('codex')).toMatchObject({ provider: 'codex', model: DEFAULT_MODEL.codex.model, fast: false })
  })
})

/** The new-session box's model trigger, and a pick from its menu. */
const picker = () => screen.getByRole('button', { name: /^Model: / })
const pickModel = (name: string) => {
  fireEvent.click(picker())
  fireEvent.click(screen.getByRole('option', { name }))
}

describe('an untouched composer follows the preferred agent; a picked model stays', () => {
  /** Settings > Providers > Default model set to `model` (under More when `more`), at `effort` when given, then Back to the board. */
  const setDefaultModel = async (model: string, { more = false, effort }: { more?: boolean; effort?: string } = {}) => {
    const providers = await openSettingsSection('Providers')
    fireEvent.click(await within(providers).findByRole('button', { name: /^Model: / }))
    if (more) fireEvent.click(screen.getByRole('option', { name: 'More' }))
    fireEvent.click(screen.getByRole('option', { name: model }))
    await within(providers).findByRole('button', { name: `Model: ${model}` })
    if (effort) {
      fireEvent.click(within(providers).getByRole('button', { name: /^Effort: / }))
      fireEvent.click(screen.getByRole('menuitemradio', { name: effort }))
      await within(providers).findByRole('button', { name: `Effort: ${effort}` })
    }
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await screen.findByRole('region', { name: 'Needs you' })
  }

  it('detection slower than mount: a stored Gemini gone missing, Claude auto-picked, the board composer moves to Claude', async () => {
    const seed = sampleSeed()
    const bridge = createFixtureBridge({ ...seed, settings: { ...seed.settings, 'agent.preferred': 'gemini' }, agents: { claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' } })
    const release = holdDetection(bridge)
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Needs you' })
    expect(picker()).toHaveAccessibleName('Model: Gemini 4 Hydrogen')
    release()
    await waitFor(() => expect(picker()).toHaveAccessibleName('Model: Opus 5.5'))
    expect(await bridge.settings.get('agent.preferred')).toBe('claude')
  })

  it('a new Default model and effort in Settings show on the untouched board composer on Back, and a new session starts on them', async () => {
    const seed = sampleSeed()
    const bridge = createFixtureBridge({ ...seed, settings: { ...seed.settings, 'agent.preferred': 'claude' }, agents: everyAgent('installed') })
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Needs you' })
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5')
    await setDefaultModel('Gemini 4 Hydrogen', { more: true })
    expect(picker()).toHaveAccessibleName('Model: Gemini 4 Hydrogen')
    await setDefaultModel('GPT-6.2 Astra', { effort: 'Ultra' })
    expect(picker()).toHaveAccessibleName('Model: GPT-6.2 Astra')
    expect(screen.getByRole('button', { name: /^Effort: / })).toHaveAccessibleName('Effort: Ultra')
  })

  it('a model picked in the board composer stays when the Default model changes', async () => {
    const seed = sampleSeed()
    render(<App bridge={createFixtureBridge({ ...seed, settings: { ...seed.settings, 'agent.preferred': 'claude' }, agents: everyAgent('installed') })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    pickModel('GPT-6.2 Astra')
    expect(picker()).toHaveAccessibleName('Model: GPT-6.2 Astra')
    await setDefaultModel('Gemini 4 Hydrogen', { more: true })
    expect(picker()).toHaveAccessibleName('Model: GPT-6.2 Astra')
  })

  /** A new-session composer, beside a control that changes the preferred agent while it stays mounted. */
  function StartComposer({ settings }: { settings: OrbitBridge['settings'] }) {
    const { preferred, setPreferred } = useAgents()
    return (
      <>
        <button onClick={() => void setPreferred('gemini')}>Prefer Gemini</button>
        <output>Preferred: {preferred}</output>
        <SessionComposer mode={{ kind: 'start', onStart: async () => {}, folders: async () => ['/Users/me/work'], chooseFolder: async () => null, settings }} />
      </>
    )
  }

  it('a mounted new-session composer follows the preferred agent until a model is picked, keeping its draft', async () => {
    const { unmount } = renderWithAgents(everyAgent('installed'), (s) => <StartComposer settings={s} />, { 'agent.preferred': 'claude' })
    expect(await screen.findByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: Opus 5.5')
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'kept draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Prefer Gemini' }))
    await waitFor(() => expect(picker()).toHaveAccessibleName('Model: Gemini 4 Hydrogen'))
    expect(screen.getByRole('combobox', { name: 'Message' })).toHaveValue('kept draft')
    unmount()

    renderWithAgents(everyAgent('installed'), (s) => <StartComposer settings={s} />, { 'agent.preferred': 'claude' })
    await screen.findByRole('button', { name: /^Model: / })
    pickModel('GPT-6.2 Astra')
    fireEvent.click(screen.getByRole('button', { name: 'Prefer Gemini' }))
    await screen.findByText('Preferred: gemini')
    expect(picker()).toHaveAccessibleName('Model: GPT-6.2 Astra')
  })
})

describe('effort', () => {
  const effortMenu = () => screen.getByRole('button', { name: /^Effort: / })
  /** The board's new-session box on the preferred agent, as Home shows it. */
  async function startBox(preferred: string) {
    const onStart = vi.fn().mockResolvedValue(undefined)
    renderWithAgents(
      everyAgent('installed'),
      (settings) => <SessionComposer mode={{ kind: 'start', onStart, folders: async () => ['/Users/me/work'], chooseFolder: async () => null, settings }} />,
      { 'agent.preferred': preferred },
    )
    await screen.findByRole('button', { name: /^Model: / })
    return onStart
  }

  it("a model picks its provider's default effort (High on all three); a carried one stays on any model that takes it, across providers too", () => {
    expect(choiceForModel('claude-opus-5-5')).toEqual({ provider: 'claude', model: 'claude-opus-5-5', effort: 'high', fast: false })
    expect(choiceForModel('gpt-6.2-sol').effort).toBe('high')
    expect(choiceForModel('gpt-6.2-astra').effort).toBe('high')
    expect(choiceForModel('gemini-4-hydrogen').effort).toBe('high')
    expect(choiceForModel('claude-fable-5-2', false, { effort: 'max' }).effort).toBe('max')
    expect(choiceForModel('gpt-6.2-astra', false, { effort: 'ultra' }).effort).toBe('ultra')
    // Opus at High to a Codex model stays at High; Codex at Low to Gemini stays at Low.
    expect(choiceForModel('gpt-6.2-astra', false, { effort: 'high' }).effort).toBe('high')
    expect(choiceForModel('gpt-6.2-sol', false, { effort: 'max' }).effort).toBe('max')
    expect(choiceForModel('gemini-4-hydrogen', false, { effort: 'low' }).effort).toBe('low')
    // One the model does not take, or none (the CLI's default), gives way to the model's default.
    expect(choiceForModel('claude-opus-5-5', false, { effort: 'ultra' }).effort).toBe('high')
    expect(choiceForModel('gemini-4-hydrogen', false, { effort: 'ultra' }).effort).toBe('high')
    expect(choiceForModel('gemini-4-hydrogen', false, { effort: null }).effort).toBe('high')
  })

  it('the model menu holds no effort: the trigger names the model (and Fast), and the menu ends in Fast', () => {
    render(<ModelPicker choice={{ ...choiceForModel('claude-opus-5-5', true), effort: 'xhigh' }} onChange={() => {}} />)
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · Fast')
    fireEvent.click(picker())
    expect(screen.queryByRole('option', { name: /^Effort/ })).not.toBeInTheDocument()
    expect(screen.getAllByRole('option').map((o) => o.textContent).at(-1)).toBe('FastFaster replies, higher costOn')
  })

  it('without speed on offer (a shift’s pickers), no Fast row lists and a pick carries none, though the trigger names the choice as given', async () => {
    const onChange = vi.fn()
    const { unmount } = render(<ModelPicker choice={choiceForModel('claude-opus-5-5', true)} onChange={onChange} offerFast={false} />)
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · Fast')
    fireEvent.click(picker())
    expect(screen.getByRole('option', { name: 'Opus 5.5' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /^Fast/ })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Astra' }))
    expect(onChange).toHaveBeenCalledExactlyOnceWith(choiceForModel('gpt-6.2-astra'))
    unmount()

    // Fast on a model this Claude Code is too old for is main's to drop at start: no greyed row, and no pick made for it.
    onChange.mockClear()
    render(
      <ClaudeVersionProvider read={async () => '2.1.319'}>
        <ModelPicker choice={choiceForModel('claude-fable-5-2', true)} onChange={onChange} offerFast={false} />
      </ClaudeVersionProvider>,
    )
    fireEvent.click(picker())
    expect(await screen.findByRole('option', { name: 'Opus 5.5' })).toBeInTheDocument()
    await act(async () => {})
    expect(screen.queryByRole('option', { name: /^Fast/ })).not.toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })

  it("the new-session box has its own Effort dropdown, as a session's reply box does, listing the model's levels", async () => {
    await startBox('claude')
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5')
    expect(effortMenu()).toHaveAccessibleName('Effort: High')
    fireEvent.click(effortMenu())
    expect(screen.getAllByRole('menuitemradio').map((o) => o.textContent)).toEqual(['Low', 'Medium', 'High', 'Extra high', 'Max'])
    expect(screen.getByRole('menuitemradio', { name: 'High' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Max' }))
    expect(effortMenu()).toHaveAccessibleName('Effort: Max')
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5')
  })

  it('switching from Opus at High to a ChatGPT model keeps High, and the start sends it', async () => {
    const onStart = await startBox('claude')
    pickModel('GPT-6.2 Astra')
    expect(picker()).toHaveAccessibleName('Model: GPT-6.2 Astra')
    expect(effortMenu()).toHaveAccessibleName('Effort: High')
    fireEvent.click(effortMenu())
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Ultra' }))
    // Back to Claude: Ultra is not a Claude level, so Opus's default.
    pickModel('Opus 5.5')
    expect(effortMenu()).toHaveAccessibleName('Effort: High')
    pickModel('GPT-6.2 Sol')
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'go' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex', model: 'gpt-6.2-sol', effort: 'high' })))
  })

  it('a new Codex session names its effort, as Claude and Gemini do: never "Default effort"', async () => {
    await startBox('codex')
    expect(effortMenu()).toHaveAccessibleName('Effort: High')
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
    // No recent folder: a CLI session starts in Scratch, shown in the folder picker.
    renderWithDot(DOT_PREVIEWS.ready!, (s) => {
      settings = s
      return <SessionComposer mode={{ ...start, folders: async () => [], onStart, checkFolder, settings: s }} />
    })
    await screen.findByRole('button', { name: 'Folder: Scratch' })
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
      provider: 'claude', model: 'claude-opus-5-5', fast: false, effort: 'high', folder: '/Users/me/work', extraFolders: [],
      forkBlocked: { claude: null, codex: null, gemini: null, copilot: 'Copilot sessions do not support forks', dot: null }, live: false,
    }
    renderWithDot(DOT_PREVIEWS.ready!, (settings) => <SessionComposer mode={{ ...start, settings, child: { defaults, onCancel: () => {} } }} />)
    await act(async () => {})
    fireEvent.click(await screen.findByRole('button', { name: /^Model: / }))
    await screen.findByRole('option', { name: 'More' })
    expect(options()).not.toContain('Pip')
  })

  it('a dot run gets no RunSettings: nothing on it (model, effort, speed) changes mid-session', () => {
    const changes = { setFast: vi.fn(), setEffort: vi.fn(), setModel: vi.fn() }
    const dotRun = run({ id: 'r2', provider: 'dot', model: DOT_MODEL, effort: null, origin: 'orbit' })
    expect(runAgent(dotRun, changes)).toBeUndefined()
    // The same Orbit run on a catalog model does get them.
    expect(runAgent(run({ id: 'r3', provider: 'codex', model: 'gpt-6.2-sol', origin: 'orbit' }), changes)).toBeDefined()
  })

  it("a running session never switches into the dot: another provider's run is offered only its own models", () => {
    const codexRun = run({ id: 'r1', provider: 'codex', model: 'gpt-6.2-sol', origin: 'orbit' })
    expect(switchableModels(codexRun)).not.toContain(DOT_MODEL)
    expect(switchableModels(codexRun).length).toBeGreaterThan(0)
    expect(switchableModels(run({ id: 'r2', provider: 'dot', model: DOT_MODEL, origin: 'orbit' }))).toEqual([])
  })
})
