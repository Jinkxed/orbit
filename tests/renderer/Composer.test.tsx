import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClaudeVersionProvider } from '../../src/renderer/composer/claudeVersion'
import { Composer } from '../../src/renderer/composer/Composer'
import { GoalView } from '../../src/renderer/goal/GoalView'
import { sendMessage } from '../../src/renderer/composer/send'
import type { OrbitBridge, Run } from '../../src/shared/types'
import { goal, run, imageUrl } from './helpers'

const g = goal({ id: 'g1', title: 'Pricing model' })

function fakeRuns(overrides: Partial<OrbitBridge['runs']> = {}): OrbitBridge['runs'] {
  return {
    start: vi.fn().mockResolvedValue(run({ id: 'new', goalId: 'g1', provider: 'claude' })),
    continue: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn().mockResolvedValue(undefined),
    setFast: vi.fn().mockResolvedValue(undefined),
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
    <Composer
      lastRun={lastRun}
      busy={busy}
      onSend={(action, text, images) => sendMessage(runs, g, action, text, images)}
      onPreviewHandoff={(fromRunId) => runs.previewHandoff(g.id, fromRunId)}
    />,
  )
}

const type = (text: string) => fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: text } })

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
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(''))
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
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · Fast')
    // A Codex model offers fast mode too: it carries over.
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Astra' }))
    expect(picker()).toHaveAccessibleName('Model: GPT-6.2 Astra · Fast')
    // Haiku has no fast mode: the row is gone and the choice drops it.
    fireEvent.click(picker())
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    fireEvent.click(screen.getByRole('option', { name: 'Haiku 5.5' }))
    expect(picker()).toHaveAccessibleName('Model: Haiku 5.5')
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
    expect(screen.getByRole('button', { name: 'Model: Opus 5.5 · Fast' })).toBeDisabled()
  })

  it('continuing a run whose speed can change shows its model as words and a Fast toggle, which changes the run', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined)
    render(
      <Composer
        lastRun={run({ id: 'r9', goalId: 'g1', provider: 'claude' })}
        busy={false}
        onSend={vi.fn()}
        onPreviewHandoff={vi.fn()}
        speed={{ fast: false, onChange }}
      />,
    )
    expect(screen.getByText('Opus 5.5')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Model:/ })).toBeNull()
    const fast = screen.getByRole('button', { name: 'Fast mode' })
    expect(fast).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(fast)
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(true))
  })

  it('the Fast toggle is greyed, saying which Claude Code it needs, on a model this Mac is too old for', async () => {
    render(
      <ClaudeVersionProvider read={async () => '2.1.319'}>
        <Composer
          lastRun={run({ id: 'r9', goalId: 'g1', provider: 'claude', model: 'claude-fable-5-2' })}
          busy={false}
          onSend={vi.fn()}
          onPreviewHandoff={vi.fn()}
          speed={{ fast: false, onChange: vi.fn() }}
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
        <Composer
          lastRun={run({ id: 'r9', goalId: 'g1', provider: 'claude', model: 'claude-fable-5-2' })}
          busy={false}
          onSend={vi.fn()}
          onPreviewHandoff={vi.fn()}
          speed={{ fast: true, onChange }}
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
    // Another model on the same provider; a provider switch is a handoff (HandoffPreview.test.tsx).
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Astra' }))
    type('Review the pricing draft')
    fireEvent.click(screen.getByRole('button', { name: 'Start with Codex' }))
    await waitFor(() =>
      expect(runs.start).toHaveBeenCalledWith('g1', 'codex', 'Review the pricing draft', { model: 'gpt-6.2-astra', effort: null, fast: false }),
    )
    expect(runs.continue).not.toHaveBeenCalled()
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
    view.rerender(<Composer lastRun={last} busy onSend={vi.fn()} onPreviewHandoff={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Start with Claude' })).toBeDisabled()
  })

  it('Fast greys out on Fable 5.2 under an older Claude Code, says why, and drops when Fable is picked', async () => {
    const runs = fakeRuns()
    render(
      <ClaudeVersionProvider read={async () => '2.1.319'}>
        <Composer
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
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · Fast')
    // Fast on Opus carries nowhere it cannot run: Fable on this install drops it, even when picked before the
    // version read lands.
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    fireEvent.click(screen.getByRole('option', { name: 'Fable 5.2' }))
    await waitFor(() => expect(picker()).toHaveAccessibleName('Model: Fable 5.2'))
    fireEvent.click(picker())
    const fast = await screen.findByRole('option', { name: /^Fast.*Needs Claude Code 2\.1\.321\+$/ })
    expect(fast).toHaveAttribute('aria-disabled', 'true')
    expect(fast).toHaveAttribute('aria-description', 'This Mac has Claude Code 2.1.319. Update it to use fast mode here.')
    fireEvent.click(fast)
    expect(fast).toHaveAttribute('aria-checked', 'false')
    expect(picker()).toHaveAccessibleName('Model: Fable 5.2')
  })

  it('Fast is offered on Fable 5.2 once Claude Code is new enough', async () => {
    render(
      <ClaudeVersionProvider read={async () => '2.1.321'}>
        <Composer lastRun={null} busy={false} onSend={vi.fn()} onPreviewHandoff={vi.fn()} />
      </ClaudeVersionProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    fireEvent.click(screen.getByRole('option', { name: 'Fable 5.2' }))
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    await waitFor(() => expect(screen.getByRole('option', { name: /^Fast/ })).not.toHaveAttribute('aria-disabled'))
    fireEvent.click(screen.getByRole('option', { name: /^Fast/ }))
    expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName('Model: Fable 5.2 · Fast')
  })

  it('model picker lists the picker order first, the rest under More, and Fast last for a model that offers it', () => {
    renderComposer(fakeRuns(), null)
    fireEvent.click(screen.getByRole('button', { name: /Model: Opus 5.5/ }))
    const fast = 'FastFaster replies, higher costOff'
    const top = screen.getAllByRole('option').map((o) => o.textContent)
    expect(top).toEqual(['Opus 5.5', 'GPT-6.2 Sol', 'GPT-6.2 Astra', 'More', fast])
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
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(''))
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
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Retry this')
  })

  it('send is disabled with an empty message', () => {
    renderComposer(fakeRuns(), null)
    expect(screen.getByRole('button', { name: 'Start with Claude' })).toBeDisabled()
  })

  it('a new last run in the goal resets the composer to continue it', () => {
    const r1 = run({ id: 'r1', goalId: 'g1', provider: 'claude' })
    const r2 = run({ id: 'r2', goalId: 'g1', provider: 'codex' })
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
        onSetFast={vi.fn()}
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
    // Continuing r2: its model is fixed (words, no picker), only its speed can change.
    expect(screen.getByText('GPT-6.2 Sol')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Model:/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Fast mode' })).toBeInTheDocument()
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
        onSetFast={vi.fn()}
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
      stepAction: 'external',
      outside: { startedIn: 'claude', driven: false, lastTurn: 'completed', recordActivityAt: new Date(Date.now() - 5 * 60_000).toISOString(), sessionStartedAt: null, jobs: [], ...over },
      ...runOver,
    })

  afterEach(() => vi.useRealTimers())

  it('continue is blocked while the session is working where it started, and says why', () => {
    const runs = fakeRuns()
    render(
      <Composer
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
    // The session's own model is unknown; Orbit would continue it on the provider's default.
    expect(screen.getByRole('button', { name: 'Model: Opus 5.5 (session model unknown)' })).toBeDisabled()
    expect(screen.queryByText(/Unknown/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Still working|Active in the last/)).not.toBeInTheDocument()
    type('Pick it up')
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Claude' }))
    await waitFor(() => expect(runs.continue).toHaveBeenCalledWith('x1', 'Pick it up', []))
  })

  it('once Orbit drives it, it is an ordinary run with Stop while working', () => {
    render(
      <Composer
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
      outside: { startedIn: 'claude', driven: false, lastTurn: 'in_progress', recordActivityAt: new Date().toISOString(), sessionStartedAt: null, jobs: [] },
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
        onSetFast={vi.fn()}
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
