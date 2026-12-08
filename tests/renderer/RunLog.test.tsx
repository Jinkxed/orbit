import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFixtureBridge, sampleModels } from '../../src/renderer/fixtures/goals.fixture'
import { RunLog } from '../../src/renderer/goal/RunLog'
import { ModelsProvider } from '../../src/renderer/state/useModels'
import { everyAgent } from '../../src/shared/agents'
import { CLOSED_WHILE_ACTIVE } from '../../src/shared/runs'
import type { NormalizedEvent, Run, RunEvent } from '../../src/shared/types'
import { run, imageUrl } from './helpers'

const ev = (runId: string, seq: number, event: NormalizedEvent): RunEvent => ({
  runId,
  seq,
  cursor: seq,
  at: '2026-11-25T10:00:00.000Z',
  event,
})

const userMsg = (text: string): NormalizedEvent => ({ type: 'message', role: 'user', text, final: true })

afterEach(() => {
  vi.restoreAllMocks()
})

describe('RunLog recovery', () => {
  it('interrupted run shows the resume command for its provider', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const claude = run({ id: 'r1', goalId: 'g1', provider: 'claude', nativeRef: 'sess-abc', status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    const codex = run({ id: 'r2', goalId: 'g1', provider: 'codex', nativeRef: 'thr-xyz', status: 'interrupted', error: 'codex exited with code 1' })
    render(<RunLog imageUrl={imageUrl} runs={[claude, codex]} events={[]} />)
    expect(screen.getByText('Interrupted when Orbit closed')).toBeInTheDocument()
    expect(screen.getByText('codex exited with code 1')).toBeInTheDocument()
    expect(screen.getAllByText('Continue below to resume this session')).toHaveLength(2)
    expect(screen.getByText('claude --resume sess-abc')).toBeInTheDocument()
    expect(screen.getByText('codex resume thr-xyz')).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy claude --resume sess-abc' }))
    })
    expect(writeText).toHaveBeenCalledWith('claude --resume sess-abc')
    expect(screen.getByText('Copied')).toBeInTheDocument()
  })

  it('no resume command for a session id that is not a plain token', () => {
    const odd = run({ id: 'r1', goalId: 'g1', provider: 'claude', nativeRef: 'abc; rm -rf ~', status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    render(<RunLog imageUrl={imageUrl} runs={[odd]} events={[]} />)
    expect(screen.queryByText(/--resume/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Copy/ })).not.toBeInTheDocument()
    expect(screen.getByText('Continue below to resume this session')).toBeInTheDocument()
  })

  it('a message sent after the uncertain one closes it', () => {
    const r = run({ id: 'r1', goalId: 'g1', provider: 'claude', status: 'running' })
    const events = [
      ev('r1', 1, userMsg('Draft the memo')),
      ev('r1', 2, { type: 'delivery.uncertain', text: 'Draft the memo' }),
      ev('r1', 3, userMsg('Make it shorter')),
    ]
    render(<RunLog imageUrl={imageUrl} runs={[r]} events={events} onResolveDelivery={vi.fn()} />)
    expect(screen.queryByText('Orbit cannot confirm this was delivered')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send again' })).not.toBeInTheDocument()
  })

  it('no resume command without a session or for a run Orbit did not start', () => {
    const noRef = run({ id: 'r1', goalId: 'g1', provider: 'claude', nativeRef: null, status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    const external = run({ id: 'r2', goalId: 'g1', provider: 'codex', nativeRef: 'thr', origin: 'external', status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    render(<RunLog imageUrl={imageUrl} runs={[noRef, external]} events={[]} />)
    expect(screen.queryByText(/--resume|codex resume/)).not.toBeInTheDocument()
    expect(screen.getAllByText('Interrupted when Orbit closed')).toHaveLength(2)
  })

  it('send again continues once and resolves', async () => {
    const r = run({ id: 'r1', goalId: 'g1', provider: 'claude', status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    let release!: () => void
    const onResolveDelivery = vi.fn(() => new Promise<void>((res) => (release = res)))
    const events = [ev('r1', 1, userMsg('Draft the memo')), ev('r1', 2, { type: 'delivery.uncertain', text: 'Draft the memo' })]
    render(<RunLog imageUrl={imageUrl} runs={[r]} events={events} onResolveDelivery={onResolveDelivery} />)
    // The note follows the stored message it refers to.
    const message = screen.getByText('Draft the memo')
    const note = screen.getByText('Orbit cannot confirm this was delivered')
    expect(message.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // The block quotes what it refers to on one line, so it reads on its own.
    expect(screen.getByText('\u201cDraft the memo\u201d')).toBeInTheDocument()
    const again = screen.getByRole('button', { name: 'Send again' })
    // A double click in the same frame sends once.
    act(() => {
      fireEvent.click(again)
      fireEvent.click(again)
    })
    expect(onResolveDelivery).toHaveBeenCalledTimes(1)
    expect(onResolveDelivery).toHaveBeenCalledWith('r1', 'resend', 2)
    expect(again).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeDisabled()
    await act(async () => release())
  })

  it('dismiss resolves without sending', async () => {
    const r = run({ id: 'r1', goalId: 'g1', provider: 'codex', status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    const onResolveDelivery = vi.fn().mockResolvedValue(undefined)
    const events = [ev('r1', 1, userMsg('Draft it')), ev('r1', 2, { type: 'delivery.uncertain', text: 'Draft it' })]
    render(<RunLog imageUrl={imageUrl} runs={[r]} events={events} onResolveDelivery={onResolveDelivery} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    })
    expect(onResolveDelivery).toHaveBeenCalledTimes(1)
    expect(onResolveDelivery).toHaveBeenCalledWith('r1', 'dismiss', 2)
  })

  it('a failed resolve shows its error and offers the actions again', async () => {
    const r = run({ id: 'r1', goalId: 'g1', provider: 'codex', status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    const onResolveDelivery = vi.fn().mockRejectedValue(new Error('Run r1 has no native session to resume'))
    const events = [ev('r1', 1, userMsg('Draft it')), ev('r1', 2, { type: 'delivery.uncertain', text: 'Draft it' })]
    render(<RunLog imageUrl={imageUrl} runs={[r]} events={events} onResolveDelivery={onResolveDelivery} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send again' }))
    })
    expect(screen.getByRole('alert')).toHaveTextContent('Run r1 has no native session to resume')
    expect(screen.getByRole('button', { name: 'Send again' })).toBeEnabled()
  })

  it('resolved delivery shows no actions', () => {
    const r = run({ id: 'r1', goalId: 'g1', provider: 'claude', status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    const events = [
      ev('r1', 1, userMsg('Draft the memo')),
      ev('r1', 2, { type: 'delivery.uncertain', text: 'Draft the memo' }),
      ev('r1', 3, { type: 'delivery.resolved' }),
    ]
    render(<RunLog imageUrl={imageUrl} runs={[r]} events={events} onResolveDelivery={vi.fn()} />)
    expect(screen.queryByText('Orbit cannot confirm this was delivered')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send again' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument()
  })

  it('no resume line or command for a run with no session id or whose session record was missing', () => {
    const noRef = run({ id: 'r1', goalId: 'g1', provider: 'claude', nativeRef: null, status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    const missing = run({ id: 'r2', goalId: 'g1', provider: 'codex', nativeRef: 'thr', status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    const events = [ev('r2', 1, userMsg('Draft it')), ev('r2', 2, { type: 'recovery.record', record: 'missing' })]
    render(<RunLog imageUrl={imageUrl} runs={[noRef, missing]} events={events} />)
    expect(screen.getAllByText('Interrupted when Orbit closed')).toHaveLength(2)
    expect(screen.queryByText('Continue below to resume this session')).not.toBeInTheDocument()
    expect(screen.queryByText(/codex resume/)).not.toBeInTheDocument()
  })

  it('a record Orbit could not read says so and still offers to resume; a later readable record clears the note', () => {
    const r = run({ id: 'r1', goalId: 'g1', provider: 'claude', nativeRef: 'sess-abc', status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    const unreadable = [ev('r1', 1, userMsg('Draft it')), ev('r1', 2, { type: 'recovery.record', record: 'unreadable' })]
    const { rerender } = render(<RunLog imageUrl={imageUrl} runs={[r]} events={unreadable} />)
    expect(screen.getByText("Orbit could not read this session's record")).toBeInTheDocument()
    expect(screen.getByText('Continue below to resume this session')).toBeInTheDocument()
    expect(screen.getByText('claude --resume sess-abc')).toBeInTheDocument()
    rerender(<RunLog imageUrl={imageUrl} runs={[r]} events={[...unreadable, ev('r1', 3, { type: 'recovery.record', record: 'found' })]} />)
    expect(screen.queryByText("Orbit could not read this session's record")).not.toBeInTheDocument()
    expect(screen.getByText('Continue below to resume this session')).toBeInTheDocument()
  })

  it('a message that cannot be sent again offers only dismiss, and says how to send it', async () => {
    const r = run({ id: 'r1', goalId: 'g1', provider: 'claude', status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    const onResolveDelivery = vi.fn().mockResolvedValue(undefined)
    const events = [
      ev('r1', 1, userMsg('Draft it')),
      ev('r1', 2, userMsg('Shorter')),
      ev('r1', 3, { type: 'delivery.uncertain', text: 'Shorter', resend: 'none' }),
    ]
    render(<RunLog imageUrl={imageUrl} runs={[r]} events={events} onResolveDelivery={onResolveDelivery} />)
    expect(screen.getByText('Orbit cannot confirm this was delivered')).toBeInTheDocument()
    expect(screen.getByText('Start a new run to send it again')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send again' })).not.toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    })
    expect(onResolveDelivery).toHaveBeenCalledWith('r1', 'dismiss', 3)
  })

  it('a recovered message is labeled', () => {
    const r = run({ id: 'r1', goalId: 'g1', provider: 'claude', status: 'idle', hasOutput: true })
    const events = [
      ev('r1', 1, userMsg('Draft the memo')),
      ev('r1', 2, { type: 'message', role: 'assistant', text: 'Here is the memo', final: true, recovered: true }),
      ev('r1', 3, userMsg('Shorter')),
      ev('r1', 4, { type: 'message', role: 'assistant', text: 'Shorter memo', final: true }),
    ]
    render(<RunLog imageUrl={imageUrl} runs={[r]} events={events} />)
    expect(screen.getAllByText('Recovered after restart')).toHaveLength(1)
    expect(screen.getByText('Here is the memo')).toBeInTheDocument()
    // No interrupted block on a run that is not interrupted.
    expect(screen.queryByText('Continue below to resume this session')).not.toBeInTheDocument()
  })
  it("shows a Codex answer's file citations as the file's name, recovered or not", () => {
    const r = run({ id: 'r1', goalId: 'g1', provider: 'codex', status: 'idle', hasOutput: true })
    const cite = ':codex-file-citation{path="/out/tiers.xlsx" purpose="output"}'
    const events = [
      ev('r1', 1, { type: 'message', role: 'assistant', text: `Saved ${cite}`, final: true, recovered: true }),
      ev('r1', 2, { type: 'message', role: 'assistant', text: `Updated ${cite}`, final: true }),
    ]
    render(<RunLog imageUrl={imageUrl} runs={[r]} events={events} />)
    // Formatted as the thread formats it: each citation a code chip with the full path on hover.
    const chips = screen.getAllByText('tiers.xlsx')
    expect(chips).toHaveLength(2)
    for (const chip of chips) {
      expect(chip.tagName).toBe('CODE')
      // The chip is a link to the file, its path shown on hover.
      expect(chip.closest('a')).toHaveAttribute('title', '/out/tiers.xlsx')
      expect(chip.closest('a')).toHaveAttribute('href', '/out/tiers.xlsx')
    }
    expect(screen.getByText(/Updated/)).toBeInTheDocument()
    expect(screen.queryByText(/codex-file-citation/)).not.toBeInTheDocument()
  })
})

describe('RunLog shell commands', () => {
  it("shows the shell commands a message carried as commands with their output, apart from Chad's words", () => {
    const r = run({ id: 'r1', goalId: 'g1', provider: 'claude', status: 'idle' })
    const text = '<bash-input>git status</bash-input><bash-stdout>On branch main</bash-stdout><bash-stderr></bash-stderr>\n\nCommit it'
    render(<RunLog imageUrl={imageUrl} runs={[r]} events={[ev('r1', 1, userMsg(text))]} />)
    expect(screen.getByText('! git status')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Command output' })).toHaveTextContent('On branch main')
    expect(screen.getByText('Commit it')).toBeInTheDocument()
    expect(screen.queryByText(/bash-input/)).not.toBeInTheDocument()
  })
})

describe('RunLog outside sessions', () => {
  const observed = (over: Partial<NonNullable<Run['outside']>>) => ({
    startedIn: 'claude' as const,
    driven: false,
    lastTurn: 'completed' as const,
    recordActivityAt: '2026-11-25T10:05:00.000Z',
    sessionStartedAt: null,
    processRunning: null,
    jobs: [],
    ...over,
  })
  const answer = (text: string): NormalizedEvent => ({ type: 'message', role: 'assistant', text, final: true })

  it('a filed outside run shows where it started, its imported turn, where its approvals are and how to resume it, with no answer or comparison controls', () => {
    const claude = run({
      id: 'x1', goalId: 'g1', provider: 'claude', origin: 'external', model: 'unknown', stepAction: 'external', hasOutput: true,
      nativeRef: '00000000-0000-4000-8000-000000000001', outside: observed({ sessionStartedAt: '2026-11-20T09:05:00.000Z' }),
    })
    const codex = run({
      id: 'x2', goalId: 'g1', provider: 'codex', origin: 'external', model: 'unknown', stepAction: 'external',
      nativeRef: '019a0000-0000-7000-8000-0000000000aa', outside: observed({ startedIn: 'codex_app' }),
    })
    const terminal = run({
      id: 'x3', goalId: 'g1', provider: 'claude', origin: 'external', model: 'unknown', stepAction: 'external', status: 'running',
      nativeRef: '00000000-0000-4000-8000-000000000003', outside: observed({ startedIn: 'terminal', lastTurn: 'in_progress' }),
    })
    const events = [ev('x1', 1, userMsg('Placeholder question')), ev('x1', 2, answer('Placeholder answer')), ev('x2', 1, answer('Codex answer'))]
    render(<RunLog imageUrl={imageUrl} runs={[claude, codex, terminal]} events={events} now={Date.parse('2026-11-25T10:06:00.000Z')} onSecondOpinion={vi.fn()} onReview={vi.fn()} />)

    const head = (name: string) => within(screen.getByRole('group', { name }))
    expect(head('Run Claude · Started in Claude').getByText('Finished in Claude')).toBeInTheDocument()
    // The run's time is when it was filed; the session's own start is said apart.
    expect(head('Run Claude · Started in Claude').getByText(/^Session started Nov 20, /)).toBeInTheDocument()
    expect(head('Run Codex · Started in the Codex app').queryByText(/^Session started/)).not.toBeInTheDocument()
    expect(head('Run Codex · Started in the Codex app').getByText('Finished in the Codex app')).toBeInTheDocument()
    expect(head('Run Claude · Started in a terminal').getByText('Working')).toBeInTheDocument()
    expect(screen.getByText('Placeholder question')).toBeInTheDocument()
    expect(screen.getByText('Placeholder answer')).toBeInTheDocument()
    expect(screen.getByText('Approvals for this session are in Claude')).toBeInTheDocument()
    expect(screen.getByText('Approvals for this session are in the Codex app')).toBeInTheDocument()
    expect(screen.getByText('Approvals for this session are in a terminal')).toBeInTheDocument()
    expect(screen.getByText('claude --resume 00000000-0000-4000-8000-000000000001')).toBeInTheDocument()
    expect(screen.getByText('codex resume 019a0000-0000-7000-8000-0000000000aa')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Second opinion' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Review' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^(Allow|Approve|Decline|Deny)/ })).not.toBeInTheDocument()
  })

  it('an observed working session reads Working only while its turn is live, then stopped where it runs', () => {
    const observedRun = (processRunning: boolean | null) =>
      run({
        id: 'x1', goalId: 'g1', provider: 'claude', origin: 'external', model: 'unknown', stepAction: 'external', status: 'running',
        lastEventAt: '2026-11-25T10:05:00.000Z', outside: observed({ lastTurn: 'in_progress', processRunning }),
      })
    const at = (time: string) => Date.parse(`2026-11-25T${time}:00.000Z`)
    // No process signal: Working while its record was written in the last 30 minutes, then stopped.
    const { rerender } = render(<RunLog imageUrl={imageUrl} runs={[observedRun(null)]} events={[]} now={at('10:20')} />)
    expect(screen.getByText('Working')).toBeInTheDocument()
    rerender(<RunLog imageUrl={imageUrl} runs={[observedRun(null)]} events={[]} now={at('10:36')} />)
    expect(screen.getByText('Stopped in Claude')).toBeInTheDocument()
    expect(screen.queryByText(/last seen working/i)).not.toBeInTheDocument()
    // Its process runs: Working however long it has been silent; gone: stopped at once.
    rerender(<RunLog imageUrl={imageUrl} runs={[observedRun(true)]} events={[]} now={at('12:00')} />)
    expect(screen.getByText('Working')).toBeInTheDocument()
    rerender(<RunLog imageUrl={imageUrl} runs={[observedRun(false)]} events={[]} now={at('10:06')} />)
    expect(screen.getByText('Stopped in Claude')).toBeInTheDocument()
  })

  it('a continued outside run says which model Orbit continues it on, and its approvals are Orbit\'s now', () => {
    const r = run({
      id: 'x1', goalId: 'g1', provider: 'claude', origin: 'external', model: 'claude-opus-5-5', stepAction: 'external', status: 'running',
      outside: observed({ driven: true }),
    })
    const events = [ev('x1', 1, { type: 'external.driven', model: 'claude-opus-5-5', defaultModel: true })]
    render(<RunLog imageUrl={imageUrl} runs={[r]} events={events} />)
    expect(screen.getByRole('group', { name: 'Run Claude · Started in Claude' })).toBeInTheDocument()
    expect(screen.getByText('Continued in Orbit on Opus 5.5, the default model (the outside model is not recorded)')).toBeInTheDocument()
    expect(screen.queryByText(/Approvals for this session are in/)).not.toBeInTheDocument()
    expect(screen.queryByText(/--resume/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Finished in/)).not.toBeInTheDocument()
  })

  it('a continued outside run that finished gets the second opinion and review buttons', () => {
    const r = run({
      id: 'x1', goalId: 'g1', provider: 'claude', origin: 'external', model: 'claude-opus-5-5', stepAction: 'external', status: 'idle',
      outside: observed({ driven: true }),
    })
    render(<RunLog imageUrl={imageUrl} runs={[r]} events={[ev('x1', 1, answer('Placeholder answer'))]} onSecondOpinion={vi.fn()} onReview={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Second opinion' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Review' })).toBeInTheDocument()
  })
})

describe('RunLog run titles', () => {
  it('shows the session name ahead of the generated title, as written with no Generated tag', () => {
    const named = run({ id: 'n1', goalId: 'g1', provider: 'claude', title: 'Summarize the redlines', generatedTitle: 'MSA redline summary', sessionTitle: 'Vendor MSA redlines' })
    const generated = run({ id: 'n2', goalId: 'g1', provider: 'codex', title: 'Build the clause table', generatedTitle: 'Clause comparison table' })
    const { container } = render(<RunLog imageUrl={imageUrl} runs={[named, generated]} events={[]} />)
    const first = container.querySelector<HTMLElement>('#run-n1')!
    const second = container.querySelector<HTMLElement>('#run-n2')!
    expect(within(first).getByText('Vendor MSA redlines')).toBeInTheDocument()
    expect(within(first).queryByText('MSA redline summary')).not.toBeInTheDocument()
    expect(within(first).queryByText('Generated')).not.toBeInTheDocument()
    expect(within(second).getByText('Clause comparison table')).toBeInTheDocument()
    expect(within(second).getByText('Generated')).toBeInTheDocument()
  })
})

describe('RunLog speed', () => {
  it('a fast run says so after its model; one the CLI ran at standard speed says why and is labeled standard', () => {
    const fast = run({ id: 'r1', goalId: 'g1', provider: 'claude', fast: true })
    const fellBack = run({ id: 'r2', goalId: 'g1', provider: 'codex', fast: false })
    const why = 'Codex is running this session at standard speed: it did not accept the Fast tier for this model and account.'
    render(<RunLog imageUrl={imageUrl} runs={[fast, fellBack]} events={[ev('r2', 1, { type: 'speed.standard', message: why })]} />)
    expect(screen.getByText('Claude · Opus 5.5 · High · Fast')).toBeInTheDocument()
    expect(screen.getByText('Codex · GPT-6.2 Sol')).toBeInTheDocument()
    expect(screen.getByText(why)).toBeInTheDocument()
  })

  it("shows Orbit's own notice on the run", () => {
    const note = 'Skills from other providers load once this session is quiet.'
    render(<RunLog imageUrl={imageUrl} runs={[run({ id: 'r1', goalId: 'g1', provider: 'claude' })]} events={[ev('r1', 1, { type: 'notice', message: note })]} />)
    expect(screen.getByText(note)).toBeInTheDocument()
  })
})

describe('RunLog labels follow the catalog', () => {
  it('a run on a model main discovers after the first render shows its label, not its id', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), models: sampleModels() })
    const luna = run({ id: 'r1', goalId: 'g1', provider: 'codex', model: 'gpt-6-luna' })
    const driven = run({
      id: 'x1', goalId: 'g1', provider: 'claude', origin: 'external', model: 'claude-opus-4-8', stepAction: 'external', status: 'idle',
      outside: { startedIn: 'claude', driven: true, lastTurn: 'completed', recordActivityAt: '2026-11-25T10:05:00.000Z', sessionStartedAt: null, processRunning: null, jobs: [] },
    })
    const events = [ev('x1', 1, { type: 'external.driven', model: 'claude-opus-4-8', defaultModel: false })]
    render(
      <ModelsProvider bridge={bridge}>
        <RunLog imageUrl={imageUrl} runs={[luna, driven]} events={events} />
      </ModelsProvider>,
    )
    await waitFor(() => expect(screen.getByRole('group', { name: 'Run Codex · GPT-6 Luna' })).toBeInTheDocument())
    expect(screen.getByText('Continued in Orbit on Opus 4.8')).toBeInTheDocument()
  })
})
