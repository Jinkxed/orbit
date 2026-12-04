import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/renderer/composer/Composer'
import { sendMessage } from '../../src/renderer/composer/send'
import { RunLog } from '../../src/renderer/goal/RunLog'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/goals.fixture'
import type { HandoffPacket, OrbitBridge, Run, RunEvent } from '../../src/shared/types'
import { goal, run, imageUrl } from './helpers'

const g = goal({ id: 'g1', title: 'Pricing model' })
const SHA_SHOWN = 'abcdef1234567890'.repeat(4)

const packet = (overrides: Partial<HandoffPacket> = {}): HandoffPacket => ({
  goalId: 'g1',
  objective: 'Pricing model: Draft the pricing tiers',
  decisions: [
    { id: 'd1', text: 'Three tiers, not four', madeBy: 'chad', source: null },
    { id: 'd2', text: 'annual discount is 15%', madeBy: 'generated', source: null },
  ],
  openQuestions: [{ id: 'p1:0', text: 'Should the free tier stay?' }],
  files: [
    { versionId: 'v1', path: '/orbit/projects/g1/tiers.md', sha256: SHA_SHOWN, changedSince: true },
    { versionId: 'v2', path: '/orbit/projects/g1/notes.md', sha256: '0123456789ab'.repeat(5) + 'cdef', changedSince: false },
  ],
  fromRunId: 'r9',
  ...overrides,
})

function fakeRuns(): OrbitBridge['runs'] {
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
    previewHandoff: vi.fn().mockResolvedValue(packet()),
  }
}

function renderComposer(runs: OrbitBridge['runs'], lastRun: Run | null) {
  return render(
    <Composer goalId="g1"
      lastRun={lastRun}
      busy={false}
      onSend={(action, text, images) => sendMessage(runs, g, action, text, images)}
      onPreviewHandoff={(fromRunId) => runs.previewHandoff(g.id, fromRunId)}
    />,
  )
}

const type = (text: string) => fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: text } })

/** New run on the other provider than the last (Codex) run. */
function pickClaude() {
  fireEvent.click(screen.getByRole('button', { name: 'New run' }))
  fireEvent.click(screen.getByRole('button', { name: /Model: GPT-6.2 Sol/ }))
  fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
}

async function openPreview(runs: OrbitBridge['runs']) {
  renderComposer(runs, run({ id: 'r9', goalId: 'g1', provider: 'codex' }))
  pickClaude()
  type('Finish the tier table')
  fireEvent.click(screen.getByRole('button', { name: 'Hand off to Claude' }))
  return screen.findByRole('dialog', { name: 'Hand off to Claude' })
}

describe('Hand off to', () => {
  it('switching provider shows Hand off to', () => {
    renderComposer(fakeRuns(), run({ id: 'r9', goalId: 'g1', provider: 'codex' }))
    fireEvent.click(screen.getByRole('button', { name: 'New run' }))
    // Same provider: a plain start.
    expect(screen.getByRole('button', { name: 'Start with Codex' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Model: GPT-6.2 Sol/ }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    expect(screen.getByRole('button', { name: 'Hand off to Claude' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Start with/ })).not.toBeInTheDocument()
  })

  it('with no prior run a new run is a plain start', () => {
    renderComposer(fakeRuns(), null)
    expect(screen.getByRole('button', { name: 'Start with Claude' })).toBeInTheDocument()
  })

  it('preview lists decisions and files and removing one excludes it', async () => {
    const runs = fakeRuns()
    const dialog = await openPreview(runs)
    expect(runs.previewHandoff).toHaveBeenCalledWith('g1', 'r9')
    expect(runs.start).not.toHaveBeenCalled()
    expect(within(dialog).getByText('Finish the tier table')).toBeInTheDocument()
    // The goal line the packet carries is shown too.
    expect(within(dialog).getByText('Pricing model: Draft the pricing tiers')).toBeInTheDocument()
    const decisions = within(dialog).getByRole('list', { name: 'Decisions' })
    expect(within(decisions).getByText('Three tiers, not four')).toBeInTheDocument()
    // Generated text stays verbatim (never title-cased) and labeled.
    const generated = within(decisions).getByText('annual discount is 15%').closest('li')!
    expect(within(generated).getByText('Generated')).toBeInTheDocument()
    expect(within(dialog).getByText('Should the free tier stay?')).toBeInTheDocument()
    const files = within(dialog).getByRole('list', { name: 'Files' })
    expect(within(files).getByText('/orbit/projects/g1/tiers.md')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove decision: Three tiers, not four' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove file: /orbit/projects/g1/notes.md' }))
    // A removed item can be put back.
    expect(within(dialog).getByRole('button', { name: 'Include decision: Three tiers, not four' })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }))

    await waitFor(() =>
      expect(runs.start).toHaveBeenCalledWith('g1', 'claude', 'Finish the tier table', {
        model: 'claude-opus-5-5',
        effort: 'high',
        fast: false,
        handoff: {
          fromRunId: 'r9',
          removed: { decisionIds: ['d1'], versionIds: ['v2'] },
          // Everything shown goes back, so main sends exactly the preview.
          decisions: [
            { id: 'd1', text: 'Three tiers, not four', madeBy: 'chad' },
            { id: 'd2', text: 'annual discount is 15%', madeBy: 'generated' },
          ],
          questionIds: ['p1:0'],
          files: [
            { versionId: 'v1', sha256: SHA_SHOWN, changedSince: true },
            { versionId: 'v2', sha256: packet().files[1]!.sha256, changedSince: false },
          ],
        },
      }),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByRole('combobox', { name: 'Message' })).toHaveValue('')
  })

  it('a lookup-found candidate is labeled and starts removed; Chad can include it', async () => {
    const runs = fakeRuns()
    vi.mocked(runs.previewHandoff).mockResolvedValue(
      packet({ decisions: [...packet().decisions, { id: 'd3', text: 'cap at 12 months', madeBy: 'generated', source: 'lookup' }] }),
    )
    const dialog = await openPreview(runs)
    const row = within(dialog).getByText('cap at 12 months').closest('li')!
    expect(within(row).getByText('Generated')).toBeInTheDocument()
    expect(within(row).getByText('Found by connector lookup')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Include decision: cap at 12 months' })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1))
    expect(vi.mocked(runs.start).mock.calls[0]![3].handoff?.removed.decisionIds).toEqual(['d3'])
  })

  it('a lookup-found candidate Chad includes is sent', async () => {
    const runs = fakeRuns()
    vi.mocked(runs.previewHandoff).mockResolvedValue(
      packet({ decisions: [{ id: 'd3', text: 'cap at 12 months', madeBy: 'generated', source: 'lookup' }] }),
    )
    const dialog = await openPreview(runs)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Include decision: cap at 12 months' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1))
    expect(vi.mocked(runs.start).mock.calls[0]![3].handoff?.removed.decisionIds).toEqual([])
  })

  it('a double click on Send sends once', async () => {
    const runs = fakeRuns()
    const dialog = await openPreview(runs)
    const send = within(dialog).getByRole('button', { name: 'Send' })
    // Both clicks land before React re-renders the disabled button.
    act(() => {
      send.click()
      send.click()
    })
    await waitFor(() => expect(runs.start).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 0))
    expect(runs.start).toHaveBeenCalledTimes(1)
  })

  it('changed-since file shows a warning and the hash shown is the hash sent', async () => {
    const runs = fakeRuns()
    const dialog = await openPreview(runs)
    const changed = within(dialog).getByText('/orbit/projects/g1/tiers.md').closest('li')!
    expect(within(changed).getByText('Changed since')).toBeInTheDocument()
    expect(within(changed).getByText(SHA_SHOWN.slice(0, 12))).toBeInTheDocument()
    const clean = within(dialog).getByText('/orbit/projects/g1/notes.md').closest('li')!
    expect(within(clean).queryByText('Changed since')).not.toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(runs.start).toHaveBeenCalled())
    const opts = vi.mocked(runs.start).mock.calls[0]![3]
    expect(opts.handoff?.files[0]).toEqual({ versionId: 'v1', sha256: SHA_SHOWN, changedSince: true })
  })

  it('a rejected send keeps the preview open with the error', async () => {
    const runs = fakeRuns()
    vi.mocked(runs.start).mockRejectedValue(new Error('A file version in the preview no longer exists; open the preview again'))
    const dialog = await openPreview(runs)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }))
    expect(await within(dialog).findByText(/no longer exists/)).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Message', hidden: true })).toHaveValue('Finish the tier table')
  })

  it('cancel closes the preview and starts nothing', async () => {
    const runs = fakeRuns()
    const dialog = await openPreview(runs)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(runs.start).not.toHaveBeenCalled()
  })

  it('same-provider new run sends no packet', async () => {
    const runs = fakeRuns()
    renderComposer(runs, run({ id: 'r9', goalId: 'g1', provider: 'codex' }))
    fireEvent.click(screen.getByRole('button', { name: 'New run' }))
    type('Another pass')
    fireEvent.click(screen.getByRole('button', { name: 'Start with Codex' }))
    await waitFor(() =>
      expect(runs.start).toHaveBeenCalledWith('g1', 'codex', 'Another pass', { model: 'gpt-6.2-sol', effort: null, fast: false }),
    )
    expect(runs.previewHandoff).not.toHaveBeenCalled()
  })

  it('the run log says a run was handed off and links the source run', () => {
    const source = run({ id: 'r9', goalId: 'g1', provider: 'codex' })
    const next = run({ id: 'r10', goalId: 'g1', provider: 'claude', handedOffFrom: 'r9' })
    render(<RunLog imageUrl={imageUrl} runs={[source, next]} events={[]} />)
    const link = screen.getByRole('link', { name: 'Handed off from Codex run' })
    expect(link).toHaveAttribute('href', '#run-r9')
    expect(document.getElementById('run-r9')).not.toBeNull()
  })

  it('a handed-off run shows the instruction with the sent context collapsed', () => {
    const r = run({ id: 'r10', goalId: 'g1', provider: 'claude', handedOffFrom: 'r9' })
    const context = '<orbit_context>\nContext from Orbit\nDecisions\n- Three tiers, not four\n</orbit_context>'
    const events: RunEvent[] = [
      {
        runId: 'r10',
        seq: 1,
        cursor: 1,
        at: '2026-11-25T10:00:00.000Z',
        event: {
          type: 'message',
          role: 'user',
          text: `Finish the tier table\n\n${context}`,
          final: true,
          handoff: { instruction: 'Finish the tier table', context, items: 3 },
        },
      },
    ]
    render(<RunLog imageUrl={imageUrl} runs={[r]} events={events} />)
    expect(screen.getByText('Finish the tier table')).toBeInTheDocument()
    const summary = screen.getByText('Context from Orbit (3 items)')
    const details = summary.closest('details')!
    expect(details.open).toBe(false)
    // The full packet is never inline as the message.
    expect(screen.queryByText(/Finish the tier table\s+<orbit_context>/)).not.toBeInTheDocument()
    fireEvent.click(summary)
    expect(details.open).toBe(true)
    expect(within(details).getByText(/- Three tiers, not four/)).toBeInTheDocument()
  })

  it('one sent item reads in the singular', () => {
    const r = run({ id: 'r10', goalId: 'g1', provider: 'claude' })
    const event = { type: 'message' as const, role: 'user' as const, text: 'x', final: true, handoff: { instruction: 'x', context: 'c', items: 1 } }
    render(<RunLog imageUrl={imageUrl} runs={[r]} events={[{ runId: 'r10', seq: 1, cursor: 1, at: '2026-11-25T10:00:00.000Z', event }]} />)
    expect(screen.getByText('Context from Orbit (1 item)')).toBeInTheDocument()
  })

  it('the fixture bridge stores a handoff run the same way main does', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const preview = await bridge.runs.previewHandoff('deck', 'd2')
    expect(preview.objective.startsWith('Q4 board deck: ')).toBe(true)
    const removedFile = preview.files[1]!.versionId
    const r = await bridge.runs.start('deck', 'claude', 'Speaker notes please', {
      model: 'claude-opus-5-5',
      effort: 'high',
      fast: false,
      handoff: {
        fromRunId: 'd2',
        removed: { decisionIds: [], versionIds: [removedFile] },
        decisions: preview.decisions.map(({ id, text, madeBy }) => ({ id, text, madeBy })),
        questionIds: [],
        files: preview.files.map(({ versionId, sha256, changedSince }) => ({ versionId, sha256, changedSince })),
      },
    })
    expect(r.handedOffFrom).toBe('d2')
    const first = (await bridge.runs.events('deck')).find((e) => e.runId === r.id)!.event
    expect(first.type === 'message' && first.handoff?.instruction).toBe('Speaker notes please')
    expect(first.type === 'message' && first.handoff?.items).toBe(preview.decisions.length + preview.files.length - 1)
    expect(first.type === 'message' && first.text.startsWith('Speaker notes please\n\n<orbit_context>')).toBe(true)
  })
})
