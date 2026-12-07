import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClaudeVersionProvider } from '../../src/renderer/composer/claudeVersion'
import { Composer } from '../../src/renderer/composer/Composer'
import { CommandList, FileList } from '../../src/renderer/composer/useSlashMenu'
import type { FileListing } from '../../src/shared/files'
import type { CommandListing, CommandTarget, SlashCommand } from '../../src/shared/commands'
import { RunSettings, runAgent, type RunAgent } from '../../src/renderer/composer/RunSettings'
import { GoalView } from '../../src/renderer/goal/GoalView'
import { sendMessage } from '../../src/renderer/composer/send'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import { ModelsProvider } from '../../src/renderer/state/useModels'
import type { OrbitBridge, Run } from '../../src/shared/types'
import { everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
import { setDiscovered, switchableModels } from '../../src/shared/models'
import { goal, run, imageUrl } from './helpers'
import { renderWithAgents } from './renderWithAgents'

const g = goal({ id: 'g1', title: 'Pricing model' })

function fakeRuns(overrides: Partial<OrbitBridge['runs']> = {}): OrbitBridge['runs'] {
  return {
    start: vi.fn().mockResolvedValue(run({ id: 'new', goalId: 'g1', provider: 'claude' })),
    continue: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn().mockResolvedValue(undefined),
    setFast: vi.fn().mockResolvedValue(undefined),
    setEffort: vi.fn().mockResolvedValue(undefined),
    setModel: vi.fn().mockResolvedValue(undefined),
    resolveDelivery: vi.fn().mockResolvedValue({ ok: true }),
    listForGoal: vi.fn().mockResolvedValue([]),
    events: vi.fn().mockResolvedValue([]),
    markSeen: vi.fn().mockResolvedValue(undefined),
    previewHandoff: vi.fn(),
    ...overrides,
  }
}

function renderComposer(runs: OrbitBridge['runs'], lastRun: Run | null, busy = false) {
  return render(
    <Composer goalId="g1"
      lastRun={lastRun}
      busy={busy}
      onSend={(action, text, images) => sendMessage(runs, g, action, text, images)}
      onPreviewHandoff={(fromRunId) => runs.previewHandoff(g.id, fromRunId)}
    />,
  )
}

const type = (text: string) => fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: text } })

describe('Composer', () => {
  it('composer defaults to last run provider and calls continue', async () => {
    const runs = fakeRuns()
    const last = run({ id: 'r9', goalId: 'g1', provider: 'codex' })
    renderComposer(runs, last)
    // Continuing keeps the run's model, so the picker shows it and is locked.
    expect(screen.getByRole('button', { name: /Model: GPT-6.2 Sol/ })).toBeDisabled()
    type('Tighten the second section')
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Codex' }))
    await waitFor(() => expect(runs.continue).toHaveBeenCalledWith('r9', 'Tighten the second section', []))
    expect(runs.start).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Message' })).toHaveValue(''))
  })

  it('Fast turns on in the model menu, stays open, carries to a model with fast mode, and drops on one without', async () => {
    const runs = fakeRuns()
    renderComposer(runs, null)
    const picker = () => screen.getByRole('button', { name: /^Model: / })
    fireEvent.click(picker())
    const fast = () => screen.getByRole('option', { name: /^Fast/ })
    expect(fast()).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(fast())
    // The menu stays open for the toggle; the trigger says the speed.
    expect(fast()).toHaveAttribute('aria-checked', 'true')
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · High · Fast')
    // A Codex model offers fast mode too: it carries over (the effort does not, across providers).
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Astra' }))
    expect(picker()).toHaveAccessibleName('Model: GPT-6.2 Astra · Fast')
    // Haiku has no fast mode: the row is gone and the choice drops it.
    fireEvent.click(picker())
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    fireEvent.click(screen.getByRole('option', { name: 'Haiku 5.5' }))
    expect(picker()).toHaveAccessibleName('Model: Haiku 5.5 · High')
    fireEvent.click(picker())
    expect(screen.queryByRole('option', { name: /^Fast/ })).toBeNull()
    // Back on Opus, Fast is off until turned on again, here from the keyboard; on, it goes with the start.
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    fireEvent.click(picker())
    expect(fast()).toHaveAttribute('aria-checked', 'false')
    const list = screen.getByRole('listbox', { name: 'Model' })
    // Fast is the last row, and ArrowDown stops at the last row, wherever More is open.
    for (let i = 0; i < 12; i++) fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(fast()).toHaveAttribute('aria-checked', 'true')
    type('Outline the deck')
    fireEvent.click(screen.getByRole('button', { name: 'Start with Claude' }))
    await waitFor(() =>
      expect(runs.start).toHaveBeenCalledWith('g1', 'claude', 'Outline the deck', { model: 'claude-opus-5-5', effort: 'high', fast: true }),
    )
  })

  it('continuing a fast run shows its speed on the locked picker', () => {
    renderComposer(fakeRuns(), run({ id: 'r9', goalId: 'g1', provider: 'claude', fast: true }))
    expect(screen.getByRole('button', { name: 'Model: Opus 5.5 · High · Fast' })).toBeDisabled()
  })

  const continuing = (agent: Partial<RunAgent> & Pick<RunAgent, 'effort'>, provider: 'claude' | 'codex' = 'claude') =>
    render(
      <Composer goalId="g1"
        lastRun={run({ id: 'r9', goalId: 'g1', provider })}
        busy={false}
        onSend={vi.fn()}
        onPreviewHandoff={vi.fn()}
        agent={{
          model: provider === 'claude' ? 'claude-opus-5-5' : 'gpt-6.2-sol',
          fast: false,
          models: switchableModels({ origin: 'orbit', outside: null, model: agent.model ?? (provider === 'claude' ? 'claude-opus-5-5' : 'gpt-6.2-sol') }),
          onFast: vi.fn().mockResolvedValue(undefined),
          onEffort: vi.fn().mockResolvedValue(undefined),
          onModel: vi.fn().mockResolvedValue(undefined),
          ...agent,
        }}
      />,
    )
  const effortMenu = () => screen.getByRole('button', { name: /^Effort:/ })

  it("continuing a run offers its own provider's models, and a pick switches the run's model", async () => {
    const onModel = vi.fn().mockResolvedValue(undefined)
    const onEffort = vi.fn().mockResolvedValue(undefined)
    continuing({ effort: 'high', onModel, onEffort })
    const model = screen.getByRole('button', { name: 'Model: Opus 5.5' })
    fireEvent.click(model)
    // Claude's models in picker order, the run's own checked; no Codex or Gemini model is offered.
    const items = screen.getAllByRole('menuitemradio')
    expect(items.map((o) => o.textContent)).toEqual(['Opus 5.5', 'Fable 5.2', 'Sonnet 5.5', 'Haiku 5.5'])
    expect(screen.getByRole('menuitemradio', { name: 'Opus 5.5' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Sonnet 5.5' }))
    await waitFor(() => expect(onModel).toHaveBeenCalledWith('claude-sonnet-5-5'))
    expect(screen.queryByRole('menu', { name: 'Model' })).toBeNull()
    expect(onEffort).not.toHaveBeenCalled()
  })

  it("a model switch main refuses is said beside the controls, and the next change clears it", async () => {
    const onModel = vi.fn().mockRejectedValueOnce(new Error('gpt-6.2-astra was refused: busy'))
    const onEffort = vi.fn().mockResolvedValue(undefined)
    continuing({ effort: null, onModel, onEffort }, 'codex')
    fireEvent.click(screen.getByRole('button', { name: 'Model: GPT-6.2 Sol' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'GPT-6.2 Astra' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('gpt-6.2-astra was refused: busy')
    fireEvent.click(effortMenu())
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Low' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(onEffort).toHaveBeenCalledWith('low')
  })

  it('a run with no other model of its provider to switch to shows its model as words', () => {
    continuing({ model: 'gemini-4-hydrogen', effort: 'high', models: switchableModels({ origin: 'orbit', outside: null, model: 'gemini-4-hydrogen' }) })
    expect(screen.getByText('Gemini 4 Hydrogen')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Model:/ })).toBeNull()
    expect(effortMenu()).toHaveAccessibleName('Effort: High')
  })

  it("the model menu leaves a hidden provider's run on words, and greys the models while its agent is not installed", async () => {
    const agent = (model: string): RunAgent => ({
      model, fast: false, effort: null, models: switchableModels({ origin: 'orbit', outside: null, model }),
      onFast: vi.fn(), onEffort: vi.fn(), onModel: vi.fn().mockResolvedValue(undefined),
    })
    const hidden = renderWithAgents(everyAgent('installed'), () => <RunSettings agent={agent('gpt-6.2-sol')} />, { [HIDDEN_KEY]: '["codex"]' })
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Model:/ })).toBeNull())
    expect(screen.getByText('GPT-6.2 Sol')).toBeInTheDocument()
    hidden.unmount()

    const onModel = vi.fn()
    renderWithAgents({ claude: 'missing', codex: 'installed', gemini: 'installed' }, () => <RunSettings agent={{ ...agent('claude-opus-5-5'), onModel }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Model: Opus 5.5' }))
    await waitFor(() => expect(screen.getByRole('menuitemradio', { name: 'Sonnet 5.5' })).toHaveAttribute('aria-disabled', 'true'))
    expect(screen.getByRole('menuitemradio', { name: 'Sonnet 5.5' })).toHaveAttribute('aria-description', 'Not installed')
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Sonnet 5.5' }))
    expect(onModel).not.toHaveBeenCalled()
  })

  it('a run on a model that takes no effort still switches model; only its Effort menu is left out', () => {
    setDiscovered({
      claude: [
        { id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', fast: true, current: true },
        { id: 'claude-haiku-4-5-20251001', provider: 'claude', label: 'Haiku 4.5', efforts: [], current: true },
      ],
    })
    const agent = runAgent(run({ id: 'r9', goalId: 'g1', provider: 'claude', model: 'claude-haiku-4-5-20251001', effort: null }), fakeRuns())
    expect(agent).toBeDefined()
    render(<RunSettings agent={agent!} />)
    fireEvent.click(screen.getByRole('button', { name: 'Model: Haiku 4.5' }))
    expect(screen.getAllByRole('menuitemradio').map((o) => o.textContent)).toContain('Opus 5.5')
    expect(screen.queryByRole('button', { name: /^Effort:/ })).toBeNull()
  })

  it('continuing a run shows an effort menu of its levels and a Fast toggle, each changing the run', async () => {
    const onFast = vi.fn().mockResolvedValue(undefined)
    const onEffort = vi.fn().mockResolvedValue(undefined)
    continuing({ effort: 'high', onFast, onEffort })
    expect(effortMenu()).toHaveAccessibleName('Effort: High')
    fireEvent.click(effortMenu())
    expect(screen.getAllByRole('menuitemradio').map((o) => o.textContent)).toEqual(['Low', 'Medium', 'High', 'Extra high', 'Max'])
    expect(screen.getByRole('menuitemradio', { name: 'High' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Max' }))
    await waitFor(() => expect(onEffort).toHaveBeenCalledWith('max'))
    // On its own, a level pick closes the menu.
    expect(screen.queryByRole('menu', { name: 'Effort' })).toBeNull()
    const fast = screen.getByRole('button', { name: 'Fast mode' })
    expect(fast).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(fast)
    await waitFor(() => expect(onFast).toHaveBeenCalledWith(true))
    expect(onEffort).toHaveBeenCalledTimes(1)
  })

  it('a fast run on a model that no longer offers fast mode still shows the toggle, pressed, to turn it off', async () => {
    setDiscovered({ codex: [{ id: 'gpt-6.2-sol', provider: 'codex', label: 'GPT-6.2 Sol', current: true }] })
    const onFast = vi.fn().mockResolvedValue(undefined)
    const { rerender } = render(
      <RunSettings agent={{ model: 'gpt-6.2-sol', fast: true, effort: null, models: ['gpt-6.2-sol'], onFast, onEffort: vi.fn(), onModel: vi.fn() }} />,
    )
    const fast = screen.getByRole('button', { name: 'Fast mode' })
    expect(fast).toHaveAttribute('aria-pressed', 'true')
    expect(fast).toBeEnabled()
    expect(fast).toHaveAttribute('aria-description', 'This model no longer offers fast mode. Turn it off to run at standard speed')
    fireEvent.click(fast)
    await waitFor(() => expect(onFast).toHaveBeenCalledWith(false))
    // Once off, nothing turns it back on: the toggle goes.
    rerender(<RunSettings agent={{ model: 'gpt-6.2-sol', fast: false, effort: null, models: ['gpt-6.2-sol'], onFast, onEffort: vi.fn(), onModel: vi.fn() }} />)
    expect(screen.queryByRole('button', { name: 'Fast mode' })).toBeNull()
  })

  it('a level picked while another is still on its way is sent too, in the order picked, even back to the one shown', async () => {
    let settle!: () => void
    const onEffort = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((r) => (settle = r)))
      .mockResolvedValue(undefined)
    continuing({ effort: 'high', onEffort })
    for (const level of ['Low', 'Max', 'High']) {
      fireEvent.click(effortMenu())
      fireEvent.click(screen.getByRole('menuitemradio', { name: level }))
    }
    expect(onEffort.mock.calls).toEqual([['low'], ['max'], ['high']])
    settle()
  })

  it("an earlier pick's refusal is not left beside a later change that applied", async () => {
    let refuse!: (err: Error) => void
    const onEffort = vi.fn().mockImplementationOnce(() => new Promise<void>((_, reject) => (refuse = reject)))
    const onFast = vi.fn().mockResolvedValue(undefined)
    continuing({ effort: 'high', onEffort, onFast })
    fireEvent.click(effortMenu())
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Low' }))
    fireEvent.click(screen.getByRole('button', { name: 'Fast mode' }))
    await waitFor(() => expect(onFast).toHaveBeenCalledWith(true))
    refuse(new Error('Low refused'))
    await new Promise((r) => setTimeout(r, 10))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('a run at its CLI default effort says so, selects no level, and Fast changes only the speed', async () => {
    const onFast = vi.fn().mockResolvedValue(undefined)
    const onEffort = vi.fn().mockResolvedValue(undefined)
    continuing({ effort: null, onFast, onEffort }, 'codex')
    expect(effortMenu()).toHaveAccessibleName('Effort: Default effort')
    fireEvent.click(effortMenu())
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(6)
    expect(screen.getAllByRole('menuitemradio').filter((o) => o.getAttribute('aria-checked') === 'true')).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Fast mode' }))
    await waitFor(() => expect(onFast).toHaveBeenCalledWith(true))
    expect(onEffort).not.toHaveBeenCalled()
  })

  it('a picked effort or Fast the model no longer offers after discovery goes to its default and off, shown and sent', async () => {
    const runs = fakeRuns()
    const bridge = createFixtureBridge({ agents: everyAgent('installed') })
    render(
      <ModelsProvider bridge={bridge}>
        <Composer goalId="g1"
          lastRun={null}
          busy={false}
          onSend={(action, text, images) => sendMessage(runs, g, action, text, images)}
          onPreviewHandoff={(fromRunId) => runs.previewHandoff(g.id, fromRunId)}
        />
      </ModelsProvider>,
    )
    await act(async () => {})
    const picker = () => screen.getByRole('button', { name: /^Model: / })
    fireEvent.click(picker())
    fireEvent.click(screen.getByRole('option', { name: /^Effort/ }))
    fireEvent.click(screen.getByRole('option', { name: 'Max' }))
    fireEvent.click(screen.getByRole('option', { name: /^Fast/ }))
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · Max · Fast')
    // Discovery now lists Opus 5.5 with fewer levels and no fast mode.
    act(() => bridge.setModels({ claude: [{ id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', efforts: ['low', 'medium', 'high'], current: true }] }))
    await waitFor(() => expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · High'))
    type('Plan the launch')
    fireEvent.click(screen.getByRole('button', { name: 'Start with Claude' }))
    await waitFor(() => expect(runs.start).toHaveBeenCalledWith('g1', 'claude', 'Plan the launch', { model: 'claude-opus-5-5', effort: 'high', fast: false }))
  })

  it('New run starts at the effort picked for it', async () => {
    const runs = fakeRuns()
    renderComposer(runs, run({ id: 'r9', goalId: 'g1', provider: 'claude' }))
    fireEvent.click(screen.getByRole('button', { name: 'New run' }))
    fireEvent.click(screen.getByRole('button', { name: /Model: Opus 5.5/ }))
    fireEvent.click(screen.getByRole('option', { name: /^Effort/ }))
    fireEvent.click(screen.getByRole('option', { name: 'Max' }))
    type('Think hard about the pricing draft')
    fireEvent.click(screen.getByRole('button', { name: 'Start with Claude' }))
    await waitFor(() =>
      expect(runs.start).toHaveBeenCalledWith('g1', 'claude', 'Think hard about the pricing draft', { model: 'claude-opus-5-5', effort: 'max', fast: false }),
    )
  })

  it('the Fast toggle is greyed, saying which Claude Code it needs, on a model this Mac is too old for', async () => {
    render(
      <ClaudeVersionProvider read={async () => '2.1.319'}>
        <Composer goalId="g1"
          lastRun={run({ id: 'r9', goalId: 'g1', provider: 'claude', model: 'claude-fable-5-2' })}
          busy={false}
          onSend={vi.fn()}
          onPreviewHandoff={vi.fn()}
          agent={{ model: 'claude-fable-5-2', fast: false, effort: 'high', models: [], onFast: vi.fn(), onEffort: vi.fn(), onModel: vi.fn() }}
        />
      </ClaudeVersionProvider>,
    )
    const fast = screen.getByRole('button', { name: 'Fast mode' })
    await waitFor(() => expect(fast).toBeDisabled())
    expect(fast).toHaveAttribute('aria-description', 'Fast mode needs Claude Code 2.1.321 or later; this Mac has 2.1.319')
  })

  it('a fast run on a Claude Code too old for it shows Fast on and lets it be turned off', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined)
    render(
      <ClaudeVersionProvider read={async () => '2.1.319'}>
        <Composer goalId="g1"
          lastRun={run({ id: 'r9', goalId: 'g1', provider: 'claude', model: 'claude-fable-5-2' })}
          busy={false}
          onSend={vi.fn()}
          onPreviewHandoff={vi.fn()}
          agent={{ model: 'claude-fable-5-2', fast: true, effort: 'high', models: [], onFast: onChange, onEffort: vi.fn(), onModel: vi.fn() }}
        />
      </ClaudeVersionProvider>,
    )
    const fast = screen.getByRole('button', { name: 'Fast mode' })
    await waitFor(() => expect(fast).toHaveAttribute('aria-description', expect.stringContaining('Turn it off')))
    expect(fast).toHaveAttribute('aria-pressed', 'true')
    expect(fast).toBeEnabled()
    fireEvent.click(fast)
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(false))
  })

  it('New run starts a run with the picked model when nothing is running', async () => {
    const runs = fakeRuns()
    const last = run({ id: 'r9', goalId: 'g1', provider: 'codex' })
    renderComposer(runs, last)
    fireEvent.click(screen.getByRole('button', { name: 'New run' }))
    fireEvent.click(screen.getByRole('button', { name: /Model: GPT-6.2 Sol/ }))
    // Another model on the same provider; a provider switch is a handoff (HandoffPreview.test.tsx). The last run ran
    // at Codex's own default effort, and so does Astra: Orbit names none.
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Astra' }))
    type('Review the pricing draft')
    fireEvent.click(screen.getByRole('button', { name: 'Start with Codex' }))
    await waitFor(() =>
      expect(runs.start).toHaveBeenCalledWith('g1', 'codex', 'Review the pricing draft', { model: 'gpt-6.2-astra', effort: null, fast: false }),
    )
    expect(runs.continue).not.toHaveBeenCalled()
  })

  it("New run after a run on a model its CLI no longer lists starts on the provider's available default, never the retired model", async () => {
    setDiscovered({
      codex: [
        { id: 'gpt-6.2-sol', provider: 'codex', label: 'GPT-6.2 Sol', fast: true, current: true },
        { id: 'gpt-6.2-astra', provider: 'codex', label: 'GPT-6.2 Astra', current: true },
        { id: 'gpt-6-sol', provider: 'codex', label: 'GPT-6 Sol', current: false, retired: true },
      ],
    })
    const runs = fakeRuns()
    renderComposer(runs, run({ id: 'r9', goalId: 'g1', provider: 'codex', model: 'gpt-6-sol', effort: 'high' }))
    // Continuing shows the run's own model, locked.
    expect(screen.getByRole('button', { name: /^Model: GPT-6 Sol/ })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'New run' }))
    const picker = screen.getByRole('button', { name: /^Model: / })
    expect(picker).toHaveAccessibleName('Model: GPT-6.2 Sol · High')
    fireEvent.click(picker)
    fireEvent.click(screen.getByRole('option', { name: /^More/ }))
    expect(screen.queryByRole('option', { name: 'GPT-6 Sol' })).toBeNull()
    type('Review the pricing draft')
    fireEvent.click(screen.getByRole('button', { name: 'Start with Codex' }))
    await waitFor(() =>
      expect(runs.start).toHaveBeenCalledWith('g1', 'codex', 'Review the pricing draft', { model: 'gpt-6.2-sol', effort: 'high', fast: false }),
    )
  })

  it('changing model while the last run is working cannot start a run', async () => {
    const runs = fakeRuns()
    const last = run({ id: 'r1', goalId: 'g1', provider: 'claude', status: 'running' })
    renderComposer(runs, last, true)
    const picker = screen.getByRole('button', { name: /Model: Opus 5.5/ })
    const newRun = screen.getByRole('button', { name: 'New run' })
    expect(picker).toBeDisabled()
    expect(newRun).toBeDisabled()
    fireEvent.click(picker)
    fireEvent.click(newRun)
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Start with/ })).not.toBeInTheDocument()
    type('Also cover the appendix')
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Claude' }))
    await waitFor(() => expect(runs.continue).toHaveBeenCalledWith('r1', 'Also cover the appendix', []))
    expect(runs.start).not.toHaveBeenCalled()
  })

  it('another run working in the goal also blocks a new run, even when the last run is idle', () => {
    renderComposer(fakeRuns(), run({ id: 'r1', goalId: 'g1', provider: 'claude', status: 'idle' }), true)
    expect(screen.getByRole('button', { name: 'New run' })).toBeDisabled()
  })

  it('a run that starts while New run is open locks the start button', () => {
    const last = run({ id: 'r1', goalId: 'g1', provider: 'claude' })
    const view = renderComposer(fakeRuns(), last)
    fireEvent.click(screen.getByRole('button', { name: 'New run' }))
    type('Draft it')
    expect(screen.getByRole('button', { name: 'Start with Claude' })).not.toBeDisabled()
    view.rerender(<Composer goalId="g1" lastRun={last} busy onSend={vi.fn()} onPreviewHandoff={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Start with Claude' })).toBeDisabled()
  })

  it('Fast greys out on Fable 5.2 under an older Claude Code, says why, and drops when Fable is picked', async () => {
    const runs = fakeRuns()
    render(
      <ClaudeVersionProvider read={async () => '2.1.319'}>
        <Composer goalId="g1"
          lastRun={null}
          busy={false}
          onSend={(action, text, images) => sendMessage(runs, g, action, text, images)}
          onPreviewHandoff={(fromRunId) => runs.previewHandoff(g.id, fromRunId)}
        />
      </ClaudeVersionProvider>,
    )
    const picker = () => screen.getByRole('button', { name: /^Model: / })
    fireEvent.click(picker())
    fireEvent.click(screen.getByRole('option', { name: /^Fast/ }))
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · High · Fast')
    // Fast on Opus carries nowhere it cannot run: Fable on this install drops it, even when picked before the
    // version read lands.
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    fireEvent.click(screen.getByRole('option', { name: 'Fable 5.2' }))
    await waitFor(() => expect(picker()).toHaveAccessibleName('Model: Fable 5.2 · High'))
    fireEvent.click(picker())
    const fast = await screen.findByRole('option', { name: /^Fast.*Needs Claude Code 2\.1\.321\+$/ })
    expect(fast).toHaveAttribute('aria-disabled', 'true')
    expect(fast).toHaveAttribute('aria-description', 'This Mac has Claude Code 2.1.319. Update it to use fast mode here.')
    fireEvent.click(fast)
    expect(fast).toHaveAttribute('aria-checked', 'false')
    expect(picker()).toHaveAccessibleName('Model: Fable 5.2 · High')
  })

  it('Fast is offered on Fable 5.2 once Claude Code is new enough', async () => {
    render(
      <ClaudeVersionProvider read={async () => '2.1.321'}>
        <Composer goalId="g1" lastRun={null} busy={false} onSend={vi.fn()} onPreviewHandoff={vi.fn()} />
      </ClaudeVersionProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    fireEvent.click(screen.getByRole('option', { name: 'Fable 5.2' }))
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    await waitFor(() => expect(screen.getByRole('option', { name: /^Fast/ })).not.toHaveAttribute('aria-disabled'))
    fireEvent.click(screen.getByRole('option', { name: /^Fast/ }))
    expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: Fable 5.2 · High · Fast')
  })

  describe('Fable 5.2 as an older Claude Code lists it, without fast mode', () => {
    const listedWithoutFast = () =>
      setDiscovered({
        claude: [
          { id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', fast: true, current: true },
          { id: 'claude-fable-5-2', provider: 'claude', label: 'Fable 5.2', current: true },
        ],
      })
    const pickFable = () => {
      fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
      fireEvent.click(screen.getByRole('option', { name: 'More' }))
      fireEvent.click(screen.getByRole('option', { name: 'Fable 5.2' }))
      fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    }
    const composer = (version: string, agent?: RunAgent) => (
      <ClaudeVersionProvider read={async () => version}>
        <Composer goalId="g1"
          lastRun={agent ? run({ id: 'r9', goalId: 'g1', provider: 'claude', model: 'claude-fable-5-2' }) : null}
          busy={false}
          onSend={vi.fn()}
          onPreviewHandoff={vi.fn()}
          {...(agent ? { agent } : {})}
        />
      </ClaudeVersionProvider>
    )
    const agent = { model: 'claude-fable-5-2', fast: false, effort: 'high', models: [], onFast: vi.fn(), onEffort: vi.fn(), onModel: vi.fn() }

    it('under a Claude Code below the version it needs, the picker and the run show Fast greyed with that version', async () => {
      listedWithoutFast()
      const view = render(composer('2.1.319'))
      pickFable()
      const fast = await screen.findByRole('option', { name: /^Fast.*Needs Claude Code 2\.1\.321\+$/ })
      expect(fast).toHaveAttribute('aria-disabled', 'true')
      view.unmount()
      render(composer('2.1.319', agent))
      // Once the version read lands: until then nothing says this Claude Code is too old.
      const toggle = await screen.findByRole('button', { name: 'Fast mode' })
      expect(toggle).toBeDisabled()
      expect(toggle).toHaveAttribute('aria-description', 'Fast mode needs Claude Code 2.1.321 or later; this Mac has 2.1.319')
    })

    it('under a Claude Code at that version that still lists none, neither shows Fast', async () => {
      listedWithoutFast()
      const view = render(composer('2.1.321'))
      // Once the version read has landed: Effort shows, and Fast never does.
      await act(async () => {})
      pickFable()
      expect(screen.getByRole('option', { name: /^Effort/ })).toBeInTheDocument()
      expect(screen.queryByRole('option', { name: /^Fast/ })).toBeNull()
      view.unmount()
      render(composer('2.1.321', agent))
      await act(async () => {})
      expect(screen.queryByRole('button', { name: 'Fast mode' })).toBeNull()
    })
  })

  it('model picker lists the picker order first, the rest under More, then Effort, and Fast last for a model that offers it', () => {
    renderComposer(fakeRuns(), null)
    fireEvent.click(screen.getByRole('button', { name: /Model: Opus 5.5/ }))
    const effort = 'EffortHigh'
    const fast = 'FastFaster replies, higher costOff'
    const top = screen.getAllByRole('option').map((o) => o.textContent)
    expect(top).toEqual(['Opus 5.5', 'GPT-6.2 Sol', 'GPT-6.2 Astra', 'More', effort, fast])
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Opus 5.5',
      'GPT-6.2 Sol',
      'GPT-6.2 Astra',
      'More',
      'Fable 5.2',
      'Sonnet 5.5',
      'Haiku 5.5',
      'GPT-6.1 Terra',
      'Gemini 4 Hydrogen',
      effort,
      fast,
    ])
  })

  it('with no runs yet the composer starts a Claude run on the default model', async () => {
    const runs = fakeRuns()
    renderComposer(runs, null)
    type('Outline the deck')
    fireEvent.click(screen.getByRole('button', { name: 'Start with Claude' }))
    await waitFor(() =>
      expect(runs.start).toHaveBeenCalledWith('g1', 'claude', 'Outline the deck', { model: 'claude-opus-5-5', effort: 'high', fast: false }),
    )
  })

  it('send button disabled while a send is in flight', async () => {
    let release: () => void = () => {}
    const runs = fakeRuns({ continue: vi.fn(() => new Promise<void>((r) => (release = r))) })
    const last = run({ id: 'r1', goalId: 'g1', provider: 'claude', status: 'running' })
    renderComposer(runs, last)
    type('Also check the appendix')
    const send = screen.getByRole('button', { name: 'Continue with Claude' })
    // A double click lands before React re-renders the disabled state.
    fireEvent.click(send)
    fireEvent.click(send)
    expect(send).toBeDisabled()
    expect(runs.continue).toHaveBeenCalledTimes(1)
    expect(runs.start).not.toHaveBeenCalled()
    await act(async () => release())
    // Delivered: the text clears, and the next message can be sent.
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Message' })).toHaveValue(''))
    type('One more thing')
    expect(send).not.toBeDisabled()
    expect(runs.continue).toHaveBeenCalledTimes(1)
  })

  it('a failed send keeps the text and shows the error', async () => {
    const runs = fakeRuns({ continue: vi.fn().mockRejectedValue(new Error('codex not found at /x')) })
    renderComposer(runs, run({ id: 'r1', goalId: 'g1', provider: 'codex' }))
    type('Retry this')
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Codex' }))
    expect(await screen.findByText('codex not found at /x')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Message' })).toHaveValue('Retry this')
  })

  it('send is disabled with an empty message', () => {
    renderComposer(fakeRuns(), null)
    expect(screen.getByRole('button', { name: 'Start with Claude' })).toBeDisabled()
  })

  it('a new last run in the goal resets the composer to continue it, and a level picked there changes that run', async () => {
    const r1 = run({ id: 'r1', goalId: 'g1', provider: 'claude' })
    const r2 = run({ id: 'r2', goalId: 'g1', provider: 'codex' })
    const onSetEffort = vi.fn().mockResolvedValue(undefined)
    const onSetFast = vi.fn().mockResolvedValue(undefined)
    const onSetModel = vi.fn().mockResolvedValue(undefined)
    const view = (runs: Run[]) => (
      <GoalView
        imageUrl={imageUrl}
        goal={g}
        runs={runs}
        events={[]}
        pending={[]}
        decisions={[]}
        files={[]}
        comparisons={[]}
        onRecordDecision={vi.fn()}
        onConfirmDecision={vi.fn()}
        onDismissDecision={vi.fn()}
        onOpenExternal={vi.fn()}
        onAnswer={vi.fn()}
        onSend={vi.fn()}
        onPreviewHandoff={vi.fn()}
        onPreviewOpinion={vi.fn()}
        onPreviewReview={vi.fn()}
        onStartComparison={vi.fn()}
        onAdopt={vi.fn()}
        onSnapshotText={vi.fn()}
        onRevealSnapshot={vi.fn()}
        onStop={vi.fn()}
        runChanges={{ setFast: onSetFast, setEffort: onSetEffort, setModel: onSetModel }}
        onMarkSeen={vi.fn()}
        onMarkDone={vi.fn()}
        onReopen={vi.fn()}
      />
    )
    const { rerender } = render(view([r1]))
    fireEvent.click(screen.getByRole('button', { name: 'New run' }))
    expect(screen.getByRole('button', { name: 'Start with Claude' })).toBeInTheDocument()
    rerender(view([r1, r2]))
    expect(screen.getByRole('button', { name: 'Continue with Codex' })).toBeInTheDocument()
    // Continuing r2: its model, effort and speed all change, its provider does not. It ran at Codex's own default
    // effort, which no level stands for.
    expect(screen.getByRole('button', { name: 'Fast mode' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Effort: Default effort' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Ultra' }))
    await waitFor(() => expect(onSetEffort).toHaveBeenCalledWith('r2', 'ultra'))
    fireEvent.click(screen.getByRole('button', { name: 'Model: GPT-6.2 Sol' }))
    expect(screen.getAllByRole('menuitemradio').map((item) => item.textContent)).toEqual(['GPT-6.2 Sol', 'GPT-6.2 Astra', 'GPT-6.1 Terra'])
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'GPT-6.2 Astra' }))
    await waitFor(() => expect(onSetModel).toHaveBeenCalledWith('r2', 'gpt-6.2-astra'))
    expect(onSetFast).not.toHaveBeenCalled()
  })

  it('Escape or Tab closes the model picker; Escape hands focus back to the button', () => {
    renderComposer(fakeRuns(), null)
    const button = screen.getByRole('button', { name: /Model: Opus 5.5/ })
    fireEvent.click(button)
    fireEvent.keyDown(screen.getByRole('listbox', { name: 'Model' }), { key: 'Escape' })
    expect(screen.queryByRole('listbox', { name: 'Model' })).not.toBeInTheDocument()
    expect(button).toHaveFocus()
    fireEvent.click(button)
    fireEvent.keyDown(screen.getByRole('listbox', { name: 'Model' }), { key: 'Tab' })
    expect(screen.queryByRole('listbox', { name: 'Model' })).not.toBeInTheDocument()
  })

  describe('main line', () => {
    const view = (runs: Run[], onSend = vi.fn().mockResolvedValue(undefined)) => (
      <GoalView
        imageUrl={imageUrl}
        goal={g}
        runs={runs}
        events={[]}
        pending={[]}
        decisions={[]}
        files={[]}
        comparisons={[]}
        onRecordDecision={vi.fn()}
        onConfirmDecision={vi.fn()}
        onDismissDecision={vi.fn()}
        onOpenExternal={vi.fn()}
        onAnswer={vi.fn()}
        onSend={onSend}
        onPreviewHandoff={vi.fn()}
        onPreviewOpinion={vi.fn()}
        onPreviewReview={vi.fn()}
        onStartComparison={vi.fn()}
        onAdopt={vi.fn()}
        onSnapshotText={vi.fn().mockResolvedValue({ text: null, truncated: false })}
        onRevealSnapshot={vi.fn()}
        onStop={vi.fn()}
        runChanges={{ setFast: vi.fn(), setEffort: vi.fn(), setModel: vi.fn() }}
        onMarkSeen={vi.fn()}
        onMarkDone={vi.fn()}
        onReopen={vi.fn()}
      />
    )

    it('composer continues the main-line run while a review is running', async () => {
      const onSend = vi.fn().mockResolvedValue(undefined)
      const main = run({ id: 'r1', goalId: 'g1', provider: 'claude', status: 'idle' })
      const review = run({ id: 'c1', goalId: 'g1', provider: 'codex', status: 'running', stepAction: 'review' })
      render(view([main, review], onSend))
      // Continuing the main-line run: its model, not the review's.
      expect(screen.getByText('Opus 5.5')).toBeInTheDocument()
      type('Tighten the intro')
      fireEvent.click(screen.getByRole('button', { name: 'Continue with Claude' }))
      await waitFor(() => expect(onSend).toHaveBeenCalledWith({ kind: 'continue', runId: 'r1' }, 'Tighten the intro', []))
      // The running review neither blocks a new run nor is the composer's to stop.
      expect(screen.getByRole('button', { name: 'New run' })).not.toBeDisabled()
    })

    it('composer is not blocked by a running second opinion', () => {
      const main = run({ id: 'r1', goalId: 'g1', provider: 'codex', status: 'completed' })
      const opinion = run({ id: 'c1', goalId: 'g1', provider: 'claude', status: 'starting', stepAction: 'second_opinion' })
      render(view([main, opinion]))
      expect(screen.getByRole('button', { name: 'New run' })).not.toBeDisabled()
      expect(screen.getByRole('button', { name: 'Continue with Codex' })).toBeInTheDocument()
    })

    it('an adopt step is main line: the composer continues it and waits on it', () => {
      const main = run({ id: 'r1', goalId: 'g1', provider: 'claude', status: 'completed' })
      const review = run({ id: 'c1', goalId: 'g1', provider: 'codex', status: 'completed', stepAction: 'review' })
      const adopt = run({ id: 'c2', goalId: 'g1', provider: 'claude', status: 'running', stepAction: 'adopt' })
      render(view([main, review, adopt]))
      expect(screen.getByRole('button', { name: 'New run' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Continue with Claude' })).toBeInTheDocument()
    })
  })
})

describe('Composer on an outside session', () => {
  const outside = (over: Partial<NonNullable<Run['outside']>>, runOver: Partial<Run> = {}): Run =>
    run({
      id: 'x1',
      goalId: 'g1',
      provider: 'claude',
      origin: 'external',
      model: 'unknown',
      // As main records one: an outside session's effort is its own app's.
      effort: null,
      stepAction: 'external',
      outside: { startedIn: 'claude', driven: false, lastTurn: 'completed', recordActivityAt: new Date(Date.now() - 5 * 60_000).toISOString(), sessionStartedAt: null, processRunning: null, jobs: [], ...over },
      ...runOver,
    })

  afterEach(() => vi.useRealTimers())

  it('continue is blocked while the session is working where it started, and says why', () => {
    const runs = fakeRuns()
    render(
      <Composer goalId="g1"
        lastRun={outside({ startedIn: 'terminal', lastTurn: 'in_progress' }, { status: 'running' })}
        busy={false}
        onSend={(action, text, images) => sendMessage(runs, g, action, text, images)}
        onPreviewHandoff={vi.fn()}
      />,
    )
    type('Pick it up')
    expect(screen.getByRole('button', { name: 'Continue with Claude' })).toBeDisabled()
    expect(screen.getByText('Still working in a terminal')).toBeInTheDocument()
    // Starting a separate run in the goal stays possible.
    expect(screen.getByRole('button', { name: 'New run' })).toBeEnabled()
  })

  it('a write in the last 2 minutes blocks continue until 2 minutes have passed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const runs = fakeRuns()
    const wrote = Date.now() - 30_000
    renderComposer(runs, outside({ startedIn: 'codex_app', recordActivityAt: new Date(wrote).toISOString() }, { provider: 'codex' }))
    type('Pick it up')
    expect(screen.getByRole('button', { name: 'Continue with Codex' })).toBeDisabled()
    expect(screen.getByText('Active in the last 2 minutes')).toBeInTheDocument()
    await act(async () => vi.advanceTimersByTime(91_000))
    expect(screen.queryByText('Active in the last 2 minutes')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Codex' }))
    await waitFor(() => expect(runs.continue).toHaveBeenCalledWith('x1', 'Pick it up', []))
  })

  it('continue on an idle outside session goes to that run', async () => {
    const runs = fakeRuns()
    renderComposer(runs, outside({}))
    // The session's own model is unknown; Orbit would continue it on the provider's default, naming no effort.
    expect(screen.getByRole('button', { name: 'Model: Opus 5.5 (session model unknown)' })).toBeDisabled()
    expect(screen.queryByText(/Unknown/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Still working|Active in the last/)).not.toBeInTheDocument()
    type('Pick it up')
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Claude' }))
    await waitFor(() => expect(runs.continue).toHaveBeenCalledWith('x1', 'Pick it up', []))
  })

  it('a run Orbit drives offers Stop between turns while its session has a loop scheduled, and not without one', () => {
    const loop = { id: '2ba80af3', kind: 'loop' as const, name: 'say LOOP-TICK', startedAt: null, activity: null }
    const onStop = vi.fn()
    const { rerender } = render(
      <Composer goalId="g1" lastRun={outside({ driven: true, jobs: [loop] }, { status: 'idle', model: 'claude-opus-5-5' })} busy={false} onSend={vi.fn()} onStop={onStop} onPreviewHandoff={vi.fn()} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(onStop).toHaveBeenCalledTimes(1)
    rerender(<Composer goalId="g1" lastRun={outside({ driven: true, jobs: [] }, { status: 'idle', model: 'claude-opus-5-5' })} busy={false} onSend={vi.fn()} onStop={onStop} onPreviewHandoff={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  })

  it('a run whose last Stop left something running (a goal still active) offers Stop again (R4)', () => {
    const onStop = vi.fn()
    render(<Composer goalId="g1" lastRun={run({ id: 'r1', goalId: 'g1', status: 'interrupted', provider: 'codex', stopUnfinished: true })} busy={false} onSend={vi.fn()} onStop={onStop} onPreviewHandoff={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(onStop).toHaveBeenCalledTimes(1)
  })

  it('while a Stop is under way it says Stopping, disabled, instead of offering Stop again', () => {
    render(
      <Composer goalId="g1" lastRun={outside({ driven: true, lastTurn: 'in_progress' }, { status: 'running', model: 'claude-opus-5-5', stopping: true })} busy onSend={vi.fn()} onStop={vi.fn()} onPreviewHandoff={vi.fn()} />,
    )
    expect(screen.getByRole('button', { name: 'Stopping' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
    // Nothing goes into the run meanwhile: Send is off, and the box says why.
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'One more thing' } })
    expect(screen.getByRole('button', { name: /^Continue with/ })).toBeDisabled()
    expect(screen.getAllByText('Stopping')).toHaveLength(2)
  })

  it('once Orbit drives it, it is an ordinary run with Stop while working', () => {
    render(
      <Composer goalId="g1"
        lastRun={outside({ driven: true, lastTurn: 'in_progress' }, { status: 'running', model: 'claude-opus-5-5' })}
        busy
        onSend={vi.fn()}
        onStop={vi.fn()}
        onPreviewHandoff={vi.fn()}
      />,
    )
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
    expect(screen.queryByText(/Still working/)).not.toBeInTheDocument()
  })
})

describe('GoalView with an outside session', () => {
  it('an observed outside run says where its approvals are and offers no Stop', () => {
    const x = run({
      id: 'x1', goalId: 'g1', provider: 'claude', origin: 'external', model: 'unknown', stepAction: 'external', status: 'running',
      outside: { startedIn: 'claude', driven: false, lastTurn: 'in_progress', recordActivityAt: new Date().toISOString(), sessionStartedAt: null, processRunning: null, jobs: [] },
    })
    const onStop = vi.fn()
    render(
      <GoalView
        imageUrl={imageUrl}
        goal={g}
        runs={[x]}
        events={[]}
        pending={[]}
        decisions={[]}
        files={[]}
        comparisons={[]}
        onRecordDecision={vi.fn()}
        onConfirmDecision={vi.fn()}
        onDismissDecision={vi.fn()}
        onOpenExternal={vi.fn()}
        onAnswer={vi.fn()}
        onSend={vi.fn()}
        onPreviewHandoff={vi.fn()}
        onPreviewOpinion={vi.fn()}
        onPreviewReview={vi.fn()}
        onStartComparison={vi.fn()}
        onAdopt={vi.fn()}
        onSnapshotText={vi.fn()}
        onRevealSnapshot={vi.fn()}
        onStop={onStop}
        runChanges={{ setFast: vi.fn(), setEffort: vi.fn(), setModel: vi.fn() }}
        onMarkSeen={vi.fn()}
        onMarkDone={vi.fn()}
        onReopen={vi.fn()}
      />,
    )
    expect(screen.getByText('Approvals for this session are in Claude')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
    expect(screen.getByText('Still working in Claude')).toBeInTheDocument()
  })
})

describe("the goal composer's / menu", () => {
  const COMMANDS: SlashCommand[] = [{ name: 'review', description: 'Review uncommitted changes, or what you describe', source: 'codex' }]
  const box = () => screen.getByRole('combobox', { name: 'Message' })
  const commandMenu = () => screen.findByRole('listbox', { name: 'Commands' })
  function renderWithList(lastRun: Run | null, runs = fakeRuns()) {
    const list = vi.fn(async (_target: CommandTarget): Promise<CommandListing> => ({ commands: COMMANDS, heldElsewhere: false }))
    render(
      <CommandList.Provider value={list}>
        <Composer
          goalId="g1"
          lastRun={lastRun}
          busy={false}
          onSend={(action, text, images, command) => sendMessage(runs, g, action, text, images, command)}
          onPreviewHandoff={vi.fn()}
        />
      </CommandList.Provider>,
    )
    return { list, runs }
  }

  it("continuing lists the run's commands, without /model; Enter completes and Command Enter sends", async () => {
    const { list, runs } = renderWithList(run({ id: 'r9', goalId: 'g1', provider: 'codex' }))
    type('/')
    const options = within(await commandMenu()).getAllByRole('option')
    expect(list).toHaveBeenCalledWith({ runId: 'r9' })
    expect(options.map((o) => o.textContent)).toEqual([expect.stringMatching(/^\/review.*Codex$/)])
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(box()).toHaveValue('/review ')
    type('/review the pricing table')
    fireEvent.keyDown(box(), { key: 'Enter', metaKey: true })
    await waitFor(() => expect(runs.continue).toHaveBeenCalledWith('r9', '/review the pricing table', [], 'review'))
  })

  it('a handoff to another provider has no menu: its first message is never read as a command (A4)', async () => {
    const { list } = renderWithList(run({ id: 'r9', goalId: 'g1', provider: 'codex' }))
    fireEvent.click(screen.getByRole('button', { name: 'New run' }))
    fireEvent.click(screen.getByRole('button', { name: /Model: GPT-6.2 Sol/ }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    expect(screen.getByRole('button', { name: 'Hand off to Claude' })).toBeInTheDocument()
    list.mockClear()
    type('/')
    await Promise.resolve()
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
    expect(list).not.toHaveBeenCalled()
  })

  it("a new run lists the goal's provider's commands and offers /model, which opens the picker", async () => {
    const { list, runs } = renderWithList(run({ id: 'r9', goalId: 'g1', provider: 'codex' }))
    fireEvent.click(screen.getByRole('button', { name: 'New run' }))
    type('/')
    const options = within(await commandMenu()).getAllByRole('option')
    expect(list).toHaveBeenLastCalledWith({ goalId: 'g1', provider: 'codex' })
    expect(options[0]).toHaveTextContent('/modelPick the modelOrbit')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(await screen.findByRole('listbox', { name: 'Model' })).toHaveFocus()
    expect(box()).toHaveValue('')
    expect(runs.start).not.toHaveBeenCalled()
  })

  it("continuing, a provider's own /model is completed and sent as text, not Orbit's picker", async () => {
    const runs = fakeRuns()
    const list = vi.fn(async (): Promise<CommandListing> => ({ commands: [{ name: 'model', description: 'Set the model', source: 'builtin' as const }], heldElsewhere: false }))
    render(
      <CommandList.Provider value={list}>
        <Composer goalId="g1" lastRun={run({ id: 'r9', goalId: 'g1', provider: 'claude' })} busy={false} onSend={(action, text, images, command) => sendMessage(runs, g, action, text, images, command)} onPreviewHandoff={vi.fn()} />
      </CommandList.Provider>,
    )
    type('/mo')
    expect(within(await commandMenu()).getByRole('option')).toHaveTextContent('/modelSet the modelBuilt-in')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(box()).toHaveValue('/model ')
    fireEvent.keyDown(box(), { key: 'Enter', metaKey: true })
    await waitFor(() => expect(runs.continue).toHaveBeenCalledWith('r9', '/model', [], 'model'))
    expect(screen.queryByRole('listbox', { name: 'Model' })).not.toBeInTheDocument()
  })

  it("lists the run's folder's files on @, completes mid-text, and closes when the box lets go of focus", async () => {
    const runs = fakeRuns()
    const files = vi.fn(async (_target: CommandTarget): Promise<FileListing> => ({ files: ['README.md', 'src/app.ts'], truncated: false }))
    render(
      <FileList.Provider value={files}>
        <Composer goalId="g1" lastRun={run({ id: 'r9', goalId: 'g1', provider: 'codex' })} busy={false} onSend={(action, text, images, command) => sendMessage(runs, g, action, text, images, command)} onPreviewHandoff={vi.fn()} />
      </FileList.Provider>,
    )
    fireEvent.change(box(), { target: { value: 'look at @app now' } })
    ;(box() as HTMLTextAreaElement).setSelectionRange('look at @app'.length, 'look at @app'.length)
    fireEvent.select(box())
    const listbox = await screen.findByRole('listbox', { name: 'Files' })
    expect(files).toHaveBeenCalledWith({ runId: 'r9' })
    expect(within(listbox).getAllByRole('option')).toHaveLength(1)
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(box()).toHaveValue('look at @src/app.ts now')
    expect((box() as HTMLTextAreaElement).selectionStart).toBe('look at @src/app.ts '.length)
    fireEvent.change(box(), { target: { value: 'and @READ' } })
    await screen.findByRole('listbox', { name: 'Files' })
    fireEvent.blur(box())
    expect(screen.queryByRole('listbox', { name: 'Files' })).not.toBeInTheDocument()
    expect(box()).toHaveValue('and @READ')
  })

  it('a goal with no runs starts on the picked provider, and the target follows the picker', async () => {
    const { list } = renderWithList(null)
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Sol' }))
    type('/')
    await commandMenu()
    expect(list).toHaveBeenCalledWith({ goalId: 'g1', provider: 'codex' })
  })
})
