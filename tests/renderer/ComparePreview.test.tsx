import { createHash } from 'node:crypto'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { ComparePreview } from '../../src/renderer/compare/ComparePreview'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import { RunLog } from '../../src/renderer/goal/RunLog'
import type { ArtifactVersion, CompareRequest, OpinionPacket, ReviewPacket, RunEvent } from '../../src/shared/types'
import { goal, run, imageUrl } from './helpers'

const SENTINEL = 'SENTINEL-FIRST-ANSWER: charge 49 a seat'
const SHA_A = 'abcdef1234567890'.repeat(4)
const SHA_B = '0123456789abcdef'.repeat(4)

const message = (runId: string, seq: number, text: string, final: boolean, role: 'assistant' | 'user' = 'assistant'): RunEvent => ({
  runId,
  seq,
  cursor: seq,
  at: '2026-11-26T10:00:00.000Z',
  event: { type: 'message', role, text, final },
})

const opinionPacket = (overrides: Partial<OpinionPacket> = {}): OpinionPacket => ({
  goalId: 'g1',
  answeredRunId: 'r1',
  objective: 'Pricing model: settle the seat price',
  question: 'What should a seat cost?',
  decisions: [
    { id: 'd1', text: 'Three tiers, not four', madeBy: 'chad', source: null },
    { id: 'd2', text: 'annual discount is 15%', madeBy: 'generated', source: null },
  ],
  files: [
    { versionId: 'v1', path: '/orbit/projects/g1/costs.csv', sha256: SHA_A, changedSince: false },
    { versionId: 'v2', path: '/orbit/projects/g1/notes.md', sha256: SHA_B, changedSince: true },
  ],
  withheld: { answer: true, decisions: 2, files: 3 },
  folder: 'fresh',
  ...overrides,
})

const reviewPacket = (overrides: Partial<ReviewPacket> = {}): ReviewPacket => ({
  goalId: 'g1',
  target: { kind: 'answer', runId: 'r1' },
  objective: 'Pricing model: settle the seat price',
  requirement: 'What should a seat cost?',
  decisions: [{ id: 'd1', text: 'Three tiers, not four', madeBy: 'chad', source: null }],
  answerText: SENTINEL,
  file: null,
  ...overrides,
})

const claudeDefault = { provider: 'claude' as const, model: 'claude-opus-5-5', effort: 'high', fast: false }

function preview(kind: 'second_opinion' | 'review', packet: OpinionPacket | ReviewPacket, onSend = vi.fn().mockResolvedValue(undefined)) {
  const onCancel = vi.fn()
  render(<ComparePreview kind={kind} packet={packet} defaultChoice={claudeDefault} onCancel={onCancel} onSend={onSend} />)
  return { onSend, onCancel, dialog: screen.getByRole('dialog', { name: kind === 'review' ? 'Review' : 'Second opinion' }) }
}

const sent = (onSend: ReturnType<typeof vi.fn>, call = 0) => onSend.mock.calls[call]![0] as CompareRequest

/** The fixture app with one goal and a Codex run whose final answer is SENTINEL; comparisons are stubbed per test. */
function app(files: ArtifactVersion[] = []) {
  const bridge = createFixtureBridge({
    goals: [goal({ id: 'g1', title: 'Pricing model' })],
    runs: [run({ id: 'r1', goalId: 'g1', provider: 'codex', status: 'idle', hasOutput: true, outputSeenAt: '2026-11-26T10:01:00.000Z' })],
    events: [message('r1', 1, 'What should a seat cost?', false, 'user'), message('r1', 2, SENTINEL, true)],
    artifacts: files,
    settings: { 'ui.selected': 'g1' },
  })
  bridge.comparisons.previewOpinion = vi.fn().mockResolvedValue(opinionPacket())
  bridge.comparisons.previewReview = vi.fn().mockResolvedValue(reviewPacket())
  bridge.comparisons.start = vi.fn().mockResolvedValue(run({ id: 'c1', goalId: 'g1', provider: 'claude', status: 'starting' }))
  render(<App bridge={bridge} />)
  return bridge
}

describe('ComparePreview', () => {
  it('opinion preview lists withheld items and never renders the answer', async () => {
    const bridge = app()
    expect(await screen.findByText(SENTINEL)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Second opinion' }))
    const dialog = await screen.findByRole('dialog', { name: 'Second opinion' })
    expect(bridge.comparisons.previewOpinion).toHaveBeenCalledWith('g1', 'r1')
    expect(within(dialog).queryByText(SENTINEL)).not.toBeInTheDocument()
    expect(dialog.textContent).not.toContain('SENTINEL')
    const withheld = within(dialog).getByRole('list', { name: 'Withheld' })
    expect(within(withheld).getByText('The first answer')).toBeInTheDocument()
    expect(within(withheld).getByText('2 decisions from it')).toBeInTheDocument()
    expect(within(withheld).getByText('3 files it wrote')).toBeInTheDocument()
    // What goes out: goal, question, decisions and source files.
    expect(within(dialog).getByText('Pricing model: settle the seat price')).toBeInTheDocument()
    expect(within(dialog).getByText('What should a seat cost?')).toBeInTheDocument()
    expect(within(dialog).getByText('Three tiers, not four')).toBeInTheDocument()
    expect(within(dialog).getByText('/orbit/projects/g1/costs.csv')).toBeInTheDocument()
    // The answered run was Codex, so the opinion defaults to Claude on its default model.
    expect(within(dialog).getByRole('button', { name: 'Model: Opus 5.5 · High' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Get second opinion' })).toBeInTheDocument()
  })

  it('a preview that fails to load shows its error and opens no dialog', async () => {
    const bridge = app()
    vi.mocked(bridge.comparisons.previewOpinion).mockRejectedValue(new Error('That run has no final answer'))
    expect(await screen.findByText(SENTINEL)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Second opinion' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('That run has no final answer')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('says which folder the opinion runs in', () => {
    preview('second_opinion', opinionPacket({ folder: 'fresh' }))
    expect(
      screen.getByText('Runs in a clean folder with copies of the source files, so it cannot see the first answer\'s files'),
    ).toBeInTheDocument()
  })

  it('says when the opinion runs in the original folder', () => {
    preview('second_opinion', opinionPacket({ folder: 'answered' }))
    expect(screen.getByText('Runs in the original folder (the first answer wrote no files)')).toBeInTheDocument()
  })

  it('in the original folder, offers no Remove on files, since removing cannot withhold them', () => {
    const { dialog } = preview('second_opinion', opinionPacket({ folder: 'answered' }))
    const files = within(dialog).getByRole('list', { name: 'Source files' })
    expect(within(files).queryByRole('button', { name: /Remove file/ })).not.toBeInTheDocument()
    expect(within(dialog).getByText('These files stay readable in the original folder')).toBeInTheDocument()
    // Decisions can still be left out.
    expect(within(dialog).getByRole('button', { name: 'Remove decision: Three tiers, not four' })).toBeInTheDocument()
  })

  it('in a fresh folder, files can be removed', () => {
    const { dialog } = preview('second_opinion', opinionPacket({ folder: 'fresh' }))
    expect(within(dialog).getByRole('button', { name: 'Remove file: /orbit/projects/g1/costs.csv' })).toBeInTheDocument()
    expect(within(dialog).queryByText('These files stay readable in the original folder')).not.toBeInTheDocument()
  })

  it('leaves out a file changed since it was recorded, and says so', async () => {
    const { dialog, onSend } = preview('second_opinion', opinionPacket())
    const files = within(dialog).getByRole('list', { name: 'Source files' })
    const changed = within(files).getByText('/orbit/projects/g1/notes.md').closest('li')!
    expect(within(changed).getByText('Changed since recorded; left out')).toBeInTheDocument()
    expect(within(changed).queryByRole('button', { name: /Include/ })).not.toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Get second opinion' }))
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    const req = sent(onSend)
    expect(req.removed.versionIds).toEqual(['v2'])
    expect(req.shown.files).toEqual([
      { versionId: 'v1', sha256: SHA_A, changedSince: false },
      { versionId: 'v2', sha256: SHA_B, changedSince: true },
    ])
    expect(req.shown.answerSha256).toBeNull()
    // The hash of exactly the question the preview showed.
    expect(req.shown.questionSha256).toBe(createHash('sha256').update('What should a seat cost?').digest('hex'))
    expect(req.target).toEqual({ kind: 'answer', runId: 'r1' })
    expect(req.kind).toBe('second_opinion')
  })

  it('review preview shows the exact answer text', async () => {
    const bridge = app()
    expect(await screen.findByText(SENTINEL)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Review' }))
    const dialog = await screen.findByRole('dialog', { name: 'Review' })
    expect(bridge.comparisons.previewReview).toHaveBeenCalledWith('g1', { kind: 'answer', runId: 'r1' })
    const block = within(dialog).getByRole('region', { name: 'Answer under review' })
    expect(block.textContent).toBe(SENTINEL)
    expect(within(dialog).getByText('What should a seat cost?')).toBeInTheDocument()
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Instructions' }), { target: { value: 'Check the math' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Request review' }))
    await waitFor(() => expect(bridge.comparisons.start).toHaveBeenCalledTimes(1))
    const req = vi.mocked(bridge.comparisons.start).mock.calls[0]![1]
    expect(req.kind).toBe('review')
    expect(req.note).toBe('Check the math')
    expect(req.provider).toBe('claude')
    // The hash of exactly the text the preview showed.
    expect(req.shown.answerSha256).toBe(createHash('sha256').update(SENTINEL).digest('hex'))
    expect(req.shown.questionSha256).toBeNull()
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Review' })).not.toBeInTheDocument())
  })

  it('reviews one file version by path and short hash', async () => {
    const bridge = app([
      {
        id: 'v1', artifactId: 'a1', goalId: 'g1', path: '/orbit/projects/g1/costs.csv', sha256: SHA_A, size: 10,
        runId: 'r1', recordedAt: '2026-11-26T10:00:00.000Z', changedSince: false,
      },
    ])
    vi.mocked(bridge.comparisons.previewReview).mockResolvedValue(
      reviewPacket({
        target: { kind: 'file', versionId: 'v1' },
        answerText: null,
        file: { versionId: 'v1', path: '/orbit/projects/g1/costs.csv', sha256: SHA_A },
      }),
    )
    const files = await screen.findByRole('list', { name: 'Files' })
    fireEvent.click(within(files).getByRole('button', { name: 'Review costs.csv' }))
    const dialog = await screen.findByRole('dialog', { name: 'Review' })
    expect(bridge.comparisons.previewReview).toHaveBeenCalledWith('g1', { kind: 'file', versionId: 'v1' })
    expect(within(dialog).getByText('/orbit/projects/g1/costs.csv')).toBeInTheDocument()
    expect(within(dialog).getByText(SHA_A.slice(0, 12))).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Request review' }))
    await waitFor(() => expect(bridge.comparisons.start).toHaveBeenCalledTimes(1))
    const req = vi.mocked(bridge.comparisons.start).mock.calls[0]![1]
    expect(req.target).toEqual({ kind: 'file', versionId: 'v1' })
    expect(req.shown.files).toEqual([{ versionId: 'v1', sha256: SHA_A, changedSince: false }])
    expect(req.shown.answerSha256).toBeNull()
  })

  it('removing a decision leaves it out of the request', async () => {
    const { dialog, onSend } = preview('review', reviewPacket({
      decisions: [
        { id: 'd1', text: 'Three tiers, not four', madeBy: 'chad', source: null },
        { id: 'd2', text: 'annual discount is 15%', madeBy: 'generated', source: null },
      ],
    }))
    expect(within(dialog).getByText('Your decision')).toBeInTheDocument()
    expect(within(dialog).getByText('Generated')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove decision: annual discount is 15%' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Request review' }))
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    const req = sent(onSend)
    expect(req.removed.decisionIds).toEqual(['d2'])
    // Everything shown goes back, removed or not, so main can check it against what it would send now.
    expect(req.shown.decisions.map((d) => d.id)).toEqual(['d1', 'd2'])
  })

  it('double click sends one request with one requestId', async () => {
    let settle!: () => void
    const onSend = vi.fn(() => new Promise<void>((resolve) => (settle = resolve)))
    const { dialog } = preview('second_opinion', opinionPacket(), onSend)
    const button = within(dialog).getByRole('button', { name: 'Get second opinion' })
    fireEvent.click(button)
    fireEvent.click(button)
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    expect(button).toBeDisabled()
    const id = sent(onSend).requestId
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    await act(async () => settle())
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it('a rejected send keeps the dialog open with the error, and a retry reuses the requestId', async () => {
    const onSend = vi.fn().mockRejectedValueOnce(new Error('A file changed since the preview')).mockResolvedValue(undefined)
    const { dialog } = preview('second_opinion', opinionPacket(), onSend)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Get second opinion' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('A file changed since the preview')
    expect(screen.getByRole('dialog', { name: 'Second opinion' })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Get second opinion' }))
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2))
    expect(sent(onSend, 1).requestId).toBe(sent(onSend, 0).requestId)
  })

  it('run log offers Second opinion and Review only on runs with a final answer', () => {
    const runs = [
      run({ id: 'r1', goalId: 'g1', provider: 'codex', title: 'Answered run' }),
      run({ id: 'r2', goalId: 'g1', provider: 'claude', title: 'Working run', status: 'running' }),
    ]
    const events = [message('r1', 1, 'Final words', true), message('r2', 1, 'Thinking out loud', false)]
    const onSecondOpinion = vi.fn()
    const onReview = vi.fn()
    render(<RunLog imageUrl={imageUrl} runs={runs} events={events} onSecondOpinion={onSecondOpinion} onReview={onReview} />)
    const [answered, working] = screen.getAllByRole('listitem')
    expect(within(answered!).getByRole('button', { name: 'Second opinion' })).toBeInTheDocument()
    expect(within(answered!).getByRole('button', { name: 'Review' })).toBeInTheDocument()
    expect(within(working!).queryByRole('button', { name: 'Second opinion' })).not.toBeInTheDocument()
    expect(within(working!).queryByRole('button', { name: 'Review' })).not.toBeInTheDocument()
    fireEvent.click(within(answered!).getByRole('button', { name: 'Review' }))
    expect(onReview).toHaveBeenCalledWith(runs[0])
    fireEvent.click(within(answered!).getByRole('button', { name: 'Second opinion' }))
    expect(onSecondOpinion).toHaveBeenCalledWith(runs[0])
  })

  it('a lookup candidate starts removed, as in a handoff', async () => {
    const { dialog, onSend } = preview('second_opinion', opinionPacket({
      decisions: [{ id: 'd9', text: 'Vendor says 30 days', madeBy: 'generated', source: 'lookup' }],
    }))
    expect(within(dialog).getByRole('button', { name: 'Include decision: Vendor says 30 days' })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Get second opinion' }))
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    expect(sent(onSend).removed.decisionIds).toEqual(['d9'])
  })

  it('preview buttons show busy while loading, and a load error sits by its run until the next attempt', async () => {
    const bridge = app()
    let fail: (e: Error) => void = () => {}
    vi.mocked(bridge.comparisons.previewOpinion).mockImplementationOnce(() => new Promise((_r, reject) => (fail = reject)))
    expect(await screen.findByText(SENTINEL)).toBeInTheDocument()
    const item = screen.getByRole('list', { name: 'Work log' }).querySelector('li')!
    const opinion = within(item).getByRole('button', { name: 'Second opinion' })
    fireEvent.click(opinion)
    await waitFor(() => expect(opinion).toHaveAttribute('aria-busy', 'true'))
    expect(opinion).toBeDisabled()
    expect(within(item).getByRole('button', { name: 'Review' })).toBeDisabled()
    await act(async () => fail(new Error('That run has no final answer')))
    expect(within(item).getByRole('alert')).toHaveTextContent('That run has no final answer')
    expect(opinion).not.toHaveAttribute('aria-busy', 'true')
    // The next attempt clears the old error.
    fireEvent.click(opinion)
    await screen.findByRole('dialog', { name: 'Second opinion' })
    expect(within(item).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('a file review that fails to load shows its error by that file', async () => {
    const bridge = app([
      {
        id: 'v1', artifactId: 'a1', goalId: 'g1', path: '/orbit/projects/g1/costs.csv', sha256: SHA_A, size: 10,
        runId: 'r1', recordedAt: '2026-11-26T10:00:00.000Z', changedSince: false,
      },
    ])
    vi.mocked(bridge.comparisons.previewReview).mockRejectedValue(new Error('The file is gone'))
    const files = await screen.findByRole('list', { name: 'Files' })
    fireEvent.click(within(files).getByRole('button', { name: 'Review costs.csv' }))
    expect(await within(files).findByRole('alert')).toHaveTextContent('The file is gone')
    expect(within(screen.getByRole('list', { name: 'Work log' })).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('run log hides the actions on a run that is working again and on comparison runs, not on adopt steps', () => {
    const runs = [
      run({ id: 'r1', goalId: 'g1', provider: 'codex', title: 'Answered then resumed', status: 'running' }),
      run({ id: 'c1', goalId: 'g1', provider: 'claude', title: 'A review', status: 'completed', stepAction: 'review' }),
      run({ id: 'c2', goalId: 'g1', provider: 'claude', title: 'An opinion', status: 'completed', stepAction: 'second_opinion' }),
      run({ id: 'c3', goalId: 'g1', provider: 'claude', title: 'Adopted', status: 'completed', stepAction: 'adopt' }),
    ]
    const events = runs.map((r, i) => message(r.id, i + 1, `Final from ${r.id}`, true))
    render(<RunLog imageUrl={imageUrl} runs={runs} events={events} onSecondOpinion={vi.fn()} onReview={vi.fn()} />)
    const offered = screen.getAllByRole('listitem').map((li) => within(li).queryByRole('button', { name: 'Review' }) !== null)
    expect(offered).toEqual([false, false, false, true])
  })
})
