import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ClaudeVersionProvider } from '../../src/renderer/composer/claudeVersion'
import { EffortPicker, RunSettings, runAgent, type RunAgent, type RunSettingChanges } from '../../src/renderer/composer/RunSettings'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
import { setDiscovered, switchableModels } from '../../src/shared/models'
import { outsideRow, run } from './helpers'
import { renderWithAgents } from './renderWithAgents'
import { tooltipOf } from './tooltip'

function fakeChanges(): RunSettingChanges & { [K in keyof RunSettingChanges]: ReturnType<typeof vi.fn> } {
  return {
    setFast: vi.fn().mockResolvedValue(undefined),
    setEffort: vi.fn().mockResolvedValue(undefined),
    setModel: vi.fn().mockResolvedValue(undefined),
  }
}

/** A running session's settings on `provider`'s default model (or `agent.model`), as a thread's reply box shows them. */
const running = (agent: Partial<RunAgent> & Pick<RunAgent, 'effort'>, provider: 'claude' | 'codex' = 'claude') => {
  const model = agent.model ?? (provider === 'claude' ? 'claude-opus-5-5' : 'gpt-6.2-sol')
  return render(
    <RunSettings
      agent={{
        model,
        fast: false,
        models: switchableModels({ origin: 'orbit', outside: null, model }),
        onFast: vi.fn().mockResolvedValue(undefined),
        onEffort: vi.fn().mockResolvedValue(undefined),
        onModel: vi.fn().mockResolvedValue(undefined),
        ...agent,
      }}
    />,
  )
}
const effortMenu = () => screen.getByRole('button', { name: /^Effort:/ })

describe('RunSettings', () => {
  it("offers the run's own provider's models, and a pick switches the run's model", async () => {
    const onModel = vi.fn().mockResolvedValue(undefined)
    const onEffort = vi.fn().mockResolvedValue(undefined)
    running({ effort: 'high', onModel, onEffort })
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

  it('switches an existing Copilot session between advertised models', async () => {
    setDiscovered({ copilot: [
      { id: 'copilot-default', provider: 'copilot', label: 'Copilot default' },
      { id: 'copilot:one', provider: 'copilot', label: 'One' },
      { id: 'copilot:two', provider: 'copilot', label: 'Two' },
    ] })
    const changes = fakeChanges()
    const agent = runAgent(run({ id: 'copilot-run', provider: 'copilot', model: 'copilot:one', effort: null }), changes)!
    render(<RunSettings agent={agent} />)
    fireEvent.click(screen.getByRole('button', { name: 'Model: One (Copilot)' }))
    expect(screen.getAllByRole('menuitemradio').map(item => item.textContent)).toEqual(['One (Copilot)', 'Two (Copilot)'])
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Two (Copilot)' }))
    expect(changes.setModel).toHaveBeenCalledExactlyOnceWith('copilot-run', 'copilot:two')
  })

  it('a model switch main refuses is said beside the controls, and the next change clears it', async () => {
    const onModel = vi.fn().mockRejectedValueOnce(new Error('gpt-6.2-astra was refused: busy'))
    const onEffort = vi.fn().mockResolvedValue(undefined)
    running({ effort: null, onModel, onEffort }, 'codex')
    fireEvent.click(screen.getByRole('button', { name: 'Model: GPT-6.2 Sol' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'GPT-6.2 Astra' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('gpt-6.2-astra was refused: busy')
    fireEvent.click(effortMenu())
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Low' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(onEffort).toHaveBeenCalledWith('low')
  })

  it('a run with no other model of its provider to switch to shows its model as words', () => {
    running({ model: 'gemini-4-hydrogen', effort: 'high', models: switchableModels({ origin: 'orbit', outside: null, model: 'gemini-4-hydrogen' }) })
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
    renderWithAgents({ claude: 'missing', codex: 'installed', gemini: 'installed', copilot: 'missing' }, () => <RunSettings agent={{ ...agent('claude-opus-5-5'), onModel }} />)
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
    const agent = runAgent(run({ id: 'r9', provider: 'claude', model: 'claude-haiku-4-5-20251001', effort: null }), fakeChanges())
    expect(agent).toBeDefined()
    render(<RunSettings agent={agent!} />)
    fireEvent.click(screen.getByRole('button', { name: 'Model: Haiku 4.5' }))
    expect(screen.getAllByRole('menuitemradio').map((o) => o.textContent)).toContain('Opus 5.5')
    expect(screen.queryByRole('button', { name: /^Effort:/ })).toBeNull()
  })

  it('uses the selected effort icon and gives every level a distinct mark in the menu', () => {
    running({ effort: 'high' }, 'codex')
    const trigger = effortMenu()
    expect(trigger).toHaveTextContent(/^$/)
    expect(tooltipOf(trigger)).toBe('Effort: High')
    act(() => trigger.focus())
    expect(screen.getByRole('tooltip')).toHaveTextContent('Effort: High')
    fireEvent.click(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()
    const options = screen.getAllByRole('menuitemradio')
    const icons = options.map((item) => item.querySelector('svg')?.outerHTML)
    expect(icons).not.toContain(undefined)
    expect(new Set(icons).size).toBe(options.length)
    expect(trigger.querySelector('svg')).toEqual(screen.getByRole('menuitemradio', { name: 'High' }).querySelector('svg'))
  })

  it('distinguishes discovered efforts from the default even on a model with just two levels', () => {
    setDiscovered({ codex: [{ id: 'gpt-6.2-sol', provider: 'codex', label: 'Sol', efforts: ['minimal', 'low'], current: true }] })
    running({ effort: null }, 'codex')
    const defaultIcon = effortMenu().querySelector('svg')?.outerHTML
    fireEvent.click(effortMenu())
    const icons = screen.getAllByRole('menuitemradio').map((option) => option.querySelector('svg')?.outerHTML)
    expect(new Set([defaultIcon, ...icons]).size).toBe(3)
  })

  it('names a disabled picker on hover and distinguishes a retired level from the default', () => {
    const picker = (effort: string | null) => <EffortPicker compact disabled model="claude-opus-5-5" effort={effort} onPick={vi.fn()} />
    const { rerender } = render(picker(null))
    const gauge = effortMenu().querySelector('svg')?.outerHTML
    rerender(picker('retired'))
    expect(tooltipOf(effortMenu().parentElement!)).toBe('Effort: retired')
    expect(effortMenu().querySelector('svg')?.outerHTML).not.toBe(gauge)
  })

  it('shows an effort menu of its levels and a Fast toggle, each changing the run', async () => {
    const onFast = vi.fn().mockResolvedValue(undefined)
    const onEffort = vi.fn().mockResolvedValue(undefined)
    running({ effort: 'high', onFast, onEffort })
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
    running({ effort: 'high', onEffort })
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
    running({ effort: 'high', onEffort, onFast })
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
    running({ effort: null, onFast, onEffort }, 'codex')
    expect(effortMenu()).toHaveAccessibleName('Effort: Default effort')
    fireEvent.click(effortMenu())
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(6)
    expect(screen.getAllByRole('menuitemradio').filter((o) => o.getAttribute('aria-checked') === 'true')).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Fast mode' }))
    await waitFor(() => expect(onFast).toHaveBeenCalledWith(true))
    expect(onEffort).not.toHaveBeenCalled()
  })

  it('the Fast toggle is greyed, saying which Claude Code it needs, on a model this Mac is too old for', async () => {
    render(
      <ClaudeVersionProvider read={async () => '2.1.319'}>
        <RunSettings agent={{ model: 'claude-fable-5-2', fast: false, effort: 'high', models: [], onFast: vi.fn(), onEffort: vi.fn(), onModel: vi.fn() }} />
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
        <RunSettings agent={{ model: 'claude-fable-5-2', fast: true, effort: 'high', models: [], onFast: onChange, onEffort: vi.fn(), onModel: vi.fn() }} />
      </ClaudeVersionProvider>,
    )
    const fast = screen.getByRole('button', { name: 'Fast mode' })
    await waitFor(() => expect(fast).toHaveAttribute('aria-description', expect.stringContaining('Turn it off')))
    expect(fast).toHaveAttribute('aria-pressed', 'true')
    expect(fast).toBeEnabled()
    fireEvent.click(fast)
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(false))
  })

  describe('Fable 5.2 as an older Claude Code lists it, without fast mode', () => {
    const listedWithoutFast = () =>
      setDiscovered({
        claude: [
          { id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', fast: true, current: true },
          { id: 'claude-fable-5-2', provider: 'claude', label: 'Fable 5.2', current: true },
        ],
      })
    const fable = (version: string) => (
      <ClaudeVersionProvider read={async () => version}>
        <RunSettings agent={{ model: 'claude-fable-5-2', fast: false, effort: 'high', models: [], onFast: vi.fn(), onEffort: vi.fn(), onModel: vi.fn() }} />
      </ClaudeVersionProvider>
    )

    it('under a Claude Code below the version it needs, the run shows Fast greyed with that version', async () => {
      listedWithoutFast()
      render(fable('2.1.319'))
      // Once the version read lands: until then nothing says this Claude Code is too old.
      const toggle = await screen.findByRole('button', { name: 'Fast mode' })
      expect(toggle).toBeDisabled()
      expect(toggle).toHaveAttribute('aria-description', 'Fast mode needs Claude Code 2.1.321 or later; this Mac has 2.1.319')
    })

    it('under a Claude Code at that version that still lists none, the run shows no Fast', async () => {
      listedWithoutFast()
      render(fable('2.1.321'))
      await act(async () => {})
      expect(effortMenu()).toHaveAccessibleName('Effort: High')
      expect(screen.queryByRole('button', { name: 'Fast mode' })).toBeNull()
    })
  })
})

describe('runAgent', () => {
  it("binds the controls to the run: a level, model or speed picked changes that run, on its own provider's models", async () => {
    const changes = fakeChanges()
    const agent = runAgent(run({ id: 'r2', provider: 'codex' }), changes)
    expect(agent).toBeDefined()
    render(<RunSettings agent={agent!} />)
    // It ran at Codex's own default effort, which no level stands for.
    fireEvent.click(screen.getByRole('button', { name: 'Effort: Default effort' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Ultra' }))
    await waitFor(() => expect(changes.setEffort).toHaveBeenCalledWith('r2', 'ultra'))
    fireEvent.click(screen.getByRole('button', { name: 'Model: GPT-6.2 Sol' }))
    expect(screen.getAllByRole('menuitemradio').map((item) => item.textContent)).toEqual(['GPT-6.2 Sol', 'GPT-6.2 Astra', 'GPT-6.1 Terra'])
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'GPT-6.2 Astra' }))
    await waitFor(() => expect(changes.setModel).toHaveBeenCalledWith('r2', 'gpt-6.2-astra'))
    expect(changes.setFast).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Fast mode' }))
    await waitFor(() => expect(changes.setFast).toHaveBeenCalledWith('r2', true))
  })

  it('binds all three controls when the fixture continues an outside session', async () => {
    const bridge = createFixtureBridge({
      outside: [outsideRow({ id: 'x1', provider: 'codex', opensIn: 'codex' })],
    })
    const ref = await bridge.sessions.reply({ type: 'outside', id: 'x1' }, 'Continue here')
    expect(ref.type).toBe('run')
    const { run: continued } = await bridge.sessions.thread(ref)
    expect(continued).toMatchObject({
      origin: 'external', nativeRef: 'x1', outside: { startedIn: 'codex_app', driven: true },
    })
    const agent = runAgent(continued, bridge.runs)
    expect(agent).toBeDefined()
    render(<RunSettings agent={agent!} />)

    fireEvent.click(screen.getByRole('button', { name: 'Model: GPT-6.2 Sol' }))
    await act(async () => { fireEvent.click(screen.getByRole('menuitemradio', { name: 'GPT-6.2 Astra' })) })
    fireEvent.click(screen.getByRole('button', { name: 'Effort: High' }))
    await act(async () => { fireEvent.click(screen.getByRole('menuitemradio', { name: 'Low' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fast mode' })) })
    expect((await bridge.sessions.thread(ref)).run).toMatchObject({
      origin: 'external', nativeRef: 'x1', model: 'gpt-6.2-astra', effort: 'low', fast: true,
    })

    const observed = { ...continued!, outside: { ...continued!.outside!, driven: false } }
    expect(runAgent(observed, bridge.runs)).toBeUndefined()
  })

  it('gives no controls for an outside run without a session record, nor for none', () => {
    const changes = fakeChanges()
    expect(runAgent(null, changes)).toBeUndefined()
    expect(runAgent(run({ id: 'x1', provider: 'claude', origin: 'external' }), changes)).toBeUndefined()
  })
})
