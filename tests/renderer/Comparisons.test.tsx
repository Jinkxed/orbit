import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createFixtureBridge, sampleModels } from '../../src/renderer/fixtures/goals.fixture'
import { Comparisons } from '../../src/renderer/goal/Comparisons'
import type { ComparisonsProps } from '../../src/renderer/goal/Comparisons'
import { ModelsProvider } from '../../src/renderer/state/useModels'
import { everyAgent } from '../../src/shared/agents'
import type { ArtifactVersion, Comparison, PendingRequest, Run, RunEvent } from '../../src/shared/types'
import { run } from './helpers'

const SHA_OLD = 'aaaaaaaaaaaa'.padEnd(64, '1')
const SHA_NEW = 'bbbbbbbbbbbb'.padEnd(64, '2')

const final = (runId: string, seq: number, text: string): RunEvent => ({
  runId,
  seq,
  cursor: seq,
  at: '2026-11-26T10:00:00.000Z',
  event: { type: 'message', role: 'assistant', text, final: true },
})

const comparison = (partial: Partial<Comparison> & Pick<Comparison, 'id' | 'runId' | 'kind'>): Comparison => ({
  goalId: 'g1',
  stepId: `step-${partial.runId}`,
  sourceRunId: 'r1',
  target: { kind: 'answer', runId: 'r1' },
  targetSha256: null,
  snapshotPath: null,
  answerText: 'Three tiers at 49',
  targetPath: null,
  createdAt: '2026-11-26T10:00:00.000Z',
  ...partial,
})

const version = (partial: Partial<ArtifactVersion> & Pick<ArtifactVersion, 'id'>): ArtifactVersion => ({
  artifactId: 'a1',
  goalId: 'g1',
  path: '/orbit/projects/g1/pricing.md',
  sha256: SHA_OLD,
  size: 10,
  runId: 'r1',
  recordedAt: '2026-11-26T09:00:00.000Z',
  changedSince: false,
  ...partial,
})

const original = run({ id: 'r1', goalId: 'g1', provider: 'claude', title: 'Price the seats' })

function renderPanel(props: Partial<ComparisonsProps>) {
  const all: ComparisonsProps = {
    comparisons: [],
    runs: [original],
    events: [],
    files: [],
    onAdopt: vi.fn().mockResolvedValue(undefined),
    onSnapshotText: vi.fn().mockResolvedValue({ text: null, truncated: false }),
    onRevealSnapshot: vi.fn(),
    ...props,
  }
  const view = render(<Comparisons {...all} />)
  return { ...all, view }
}

describe('Comparisons', () => {
  it('comparison shows both answers labeled by provider', () => {
    renderPanel({
      runs: [original, run({ id: 'c1', goalId: 'g1', provider: 'codex', status: 'completed', stepAction: 'second_opinion' })],
      comparisons: [comparison({ id: 'cmp1', runId: 'c1', kind: 'second_opinion' })],
      events: [final('c1', 1, 'Two tiers at 59')],
    })
    const left = screen.getByRole('group', { name: 'Original' })
    const right = screen.getByRole('group', { name: 'Second opinion' })
    expect(within(left).getByText('Claude · Opus 5.5 · High')).toBeInTheDocument()
    expect(within(left).getByText('Three tiers at 49')).toBeInTheDocument()
    expect(within(right).getByText('Codex · GPT-6.2 Sol')).toBeInTheDocument()
    expect(within(right).getByText('Two tiers at 59')).toBeInTheDocument()
  })

  it("shows a Codex answer's file citations as the file's name in both columns", () => {
    renderPanel({
      runs: [original, run({ id: 'c1', goalId: 'g1', provider: 'codex', status: 'completed', stepAction: 'second_opinion' })],
      comparisons: [comparison({ id: 'cmp1', runId: 'c1', kind: 'second_opinion', answerText: 'Saved :codex-file-citation{path="/out/tiers.xlsx" purpose="output"}' })],
      events: [final('c1', 1, 'See :codex-file-citation{path="/out/tiers.xlsx" sheet="Prices" range="B2"}.')],
    })
    const cited = within(screen.getByRole('group', { name: 'Original' })).getByText('tiers.xlsx')
    expect(cited.tagName).toBe('CODE')
    // Each cited file is a link to it, its path shown on hover.
    expect(cited.closest('a')).toHaveAttribute('title', '/out/tiers.xlsx')
    expect(within(screen.getByRole('group', { name: 'Second opinion' })).getByText('tiers.xlsx · Prices B2').closest('a')).toHaveAttribute('title', '/out/tiers.xlsx')
    expect(screen.queryByText(/codex-file-citation/)).not.toBeInTheDocument()
  })

  it('lists comparisons newest first and leaves adopt steps out of the list', () => {
    renderPanel({
      runs: [
        original,
        run({ id: 'c1', goalId: 'g1', provider: 'codex', stepAction: 'second_opinion' }),
        run({ id: 'c2', goalId: 'g1', provider: 'codex', stepAction: 'review' }),
        run({ id: 'c3', goalId: 'g1', provider: 'claude', stepAction: 'adopt' }),
      ],
      comparisons: [
        comparison({ id: 'cmp1', runId: 'c1', kind: 'second_opinion' }),
        comparison({ id: 'cmp2', runId: 'c2', kind: 'review' }),
        comparison({ id: 'cmp3', runId: 'c3', kind: 'adopt', sourceRunId: 'c2' }),
      ],
    })
    const items = within(screen.getByRole('list', { name: 'Comparisons' })).getAllByRole('article')
    expect(items.map((i) => i.getAttribute('aria-label'))).toEqual(['Review of Price the seats', 'Second opinion on Price the seats'])
  })

  it('working comparison shows its status', () => {
    renderPanel({
      runs: [original, run({ id: 'c1', goalId: 'g1', provider: 'codex', status: 'running', lastEventAt: new Date().toISOString(), stepAction: 'review' })],
      comparisons: [comparison({ id: 'cmp1', runId: 'c1', kind: 'review' })],
      events: [{ ...final('c1', 1, 'half a thought'), event: { type: 'message', role: 'assistant', text: 'half a thought', final: false } }],
    })
    const right = screen.getByRole('group', { name: 'Review' })
    expect(within(right).getByText('Working')).toBeInTheDocument()
    expect(within(right).queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Adopt selected' })).not.toBeInTheDocument()
    // The original stays visible while the review works.
    expect(within(screen.getByRole('group', { name: 'Original' })).getByText('Three tiers at 49')).toBeInTheDocument()
  })

  it('review findings adopt only the selected ones', async () => {
    let settle: () => void = () => {}
    const onAdopt = vi.fn(() => new Promise<void>((r) => (settle = r)))
    const reviewRun = run({ id: 'c1', goalId: 'g1', provider: 'codex', status: 'completed', stepAction: 'review' })
    const reviewCmp = comparison({ id: 'cmp1', runId: 'c1', kind: 'review' })
    const events = [final('c1', 1, 'Mostly sound.\n\nFindings\n1. Raise Pro to 59\n2. Drop the free tier\n3. Say annual is 15% off')]
    const { view, ...props } = renderPanel({ runs: [original, reviewRun], comparisons: [reviewCmp], events, onAdopt })
    const adopt = screen.getByRole('button', { name: 'Adopt selected' })
    expect(adopt).toBeDisabled()
    const boxes = screen.getAllByRole('checkbox')
    expect(boxes).toHaveLength(3)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Raise Pro to 59' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Say annual is 15% off' }))
    expect(adopt).not.toBeDisabled()
    // A double click starts one adopt; the button stays locked until it settles.
    fireEvent.click(adopt)
    fireEvent.click(adopt)
    expect(onAdopt).toHaveBeenCalledTimes(1)
    expect(onAdopt).toHaveBeenCalledWith('c1', ['f1', 'f3'], expect.stringMatching(/^[0-9a-f-]{36}$/))
    expect(adopt).toBeDisabled()
    await act(async () => settle())
    // Main broadcasts the adopt step; the next load carries it.
    const adoptRun = run({ id: 'c2', goalId: 'g1', provider: 'claude', stepAction: 'adopt', title: 'Apply review findings to "Price t', generatedTitle: 'Apply pricing fixes' })
    view.rerender(
      <Comparisons
        {...props}
        runs={[original, reviewRun, adoptRun]}
        comparisons={[reviewCmp, comparison({ id: 'cmp2', runId: 'c2', kind: 'adopt', sourceRunId: 'c1' })]}
      />,
    )
    const right = screen.getByRole('group', { name: 'Review' })
    expect(within(right).getByText('Adopted as a new step')).toBeInTheDocument()
    expect(within(right).getByText('Apply pricing fixes')).toBeInTheDocument()
  })

  it('a review whose findings the parser cannot read still offers the whole answer', () => {
    renderPanel({
      runs: [original, run({ id: 'c1', goalId: 'g1', provider: 'codex', status: 'completed', stepAction: 'review' })],
      comparisons: [comparison({ id: 'cmp1', runId: 'c1', kind: 'review' })],
      events: [final('c1', 1, 'Looks fine to me overall')],
    })
    expect(screen.getByRole('checkbox', { name: 'Looks fine to me overall' })).toBeInTheDocument()
  })

  it('file review keeps showing the snapshot after the file changed', async () => {
    const onSnapshotText = vi.fn().mockResolvedValue({ text: 'Basic 10, Pro 20', truncated: false })
    const onRevealSnapshot = vi.fn()
    const { view, ...props } = renderPanel({
      runs: [original, run({ id: 'c1', goalId: 'g1', provider: 'codex', status: 'running', stepAction: 'review' })],
      comparisons: [
        comparison({
          id: 'cmp1',
          runId: 'c1',
          kind: 'review',
          target: { kind: 'file', versionId: 'v1' },
          targetSha256: SHA_OLD,
          snapshotPath: `/orbit/snapshots/${SHA_OLD}/pricing.md`,
          targetPath: '/orbit/projects/g1/pricing.md',
          answerText: null,
        }),
      ],
      // The file was edited and recorded again after the review started.
      files: [version({ id: 'v2', sha256: SHA_NEW })],
      onSnapshotText,
      onRevealSnapshot,
    })
    const left = screen.getByRole('group', { name: 'Original' })
    // Relative to the folder of the run that wrote it; the full path is the title.
    expect(within(left).getByText('pricing.md')).toHaveAttribute('title', '/orbit/projects/g1/pricing.md')
    expect(within(left).getByText(SHA_OLD.slice(0, 12))).toBeInTheDocument()
    expect(await within(left).findByText('Basic 10, Pro 20')).toBeInTheDocument()
    expect(onSnapshotText).toHaveBeenCalledWith('cmp1')
    expect(within(left).getByText('Changed since review')).toBeInTheDocument()
    fireEvent.click(within(left).getByRole('button', { name: 'Open snapshot' }))
    expect(onRevealSnapshot).toHaveBeenCalledWith('cmp1')
    // A refresh with a new reader function does not read the snapshot again.
    view.rerender(<Comparisons {...props} onSnapshotText={vi.fn()} />)
    expect(onSnapshotText).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Basic 10, Pro 20')).toBeInTheDocument()
  })

  it('a file edited by hand since the review shows the changed tag before any new version is recorded', async () => {
    const onSnapshotText = vi.fn().mockResolvedValue({ text: 'Basic 10, Pro 20', truncated: false })
    renderPanel({
      runs: [original, run({ id: 'c1', goalId: 'g1', provider: 'codex', stepAction: 'review' })],
      comparisons: [
        comparison({
          id: 'cmp1',
          runId: 'c1',
          kind: 'review',
          target: { kind: 'file', versionId: 'v1' },
          targetSha256: SHA_OLD,
          snapshotPath: `/orbit/snapshots/${SHA_OLD}/pricing.md`,
          targetPath: '/orbit/projects/g1/pricing.md',
          answerText: null,
        }),
      ],
      // Same recorded version as reviewed, but the file on disk no longer hashes to it.
      files: [version({ id: 'v1', changedSince: true })],
      onSnapshotText,
    })
    const left = screen.getByRole('group', { name: 'Original' })
    expect(await within(left).findByText('Basic 10, Pro 20')).toBeInTheDocument()
    expect(within(left).getByText('Changed since review')).toBeInTheDocument()
  })

  it('an unchanged file review has no changed tag, and a binary snapshot shows path and hash only', async () => {
    const onSnapshotText = vi.fn().mockResolvedValue({ text: null, truncated: false })
    renderPanel({
      runs: [original, run({ id: 'c1', goalId: 'g1', provider: 'codex', stepAction: 'review' })],
      comparisons: [
        comparison({
          id: 'cmp1',
          runId: 'c1',
          kind: 'review',
          target: { kind: 'file', versionId: 'v1' },
          targetSha256: SHA_OLD,
          snapshotPath: `/orbit/snapshots/${SHA_OLD}/logo.png`,
          targetPath: '/orbit/projects/g1/logo.png',
          answerText: null,
        }),
      ],
      files: [version({ id: 'v1', path: '/orbit/projects/g1/logo.png' })],
      onSnapshotText,
    })
    await waitFor(() => expect(onSnapshotText).toHaveBeenCalledWith('cmp1'))
    const left = screen.getByRole('group', { name: 'Original' })
    expect(within(left).getByText('logo.png')).toBeInTheDocument()
    expect(within(left).queryByText('Changed since review')).not.toBeInTheDocument()
    expect(within(left).queryByRole('region')).not.toBeInTheDocument()
  })

  describe('comparison status', () => {
    const pendingFor = (runId: string, state: PendingRequest['state']): PendingRequest => ({
      id: `p-${runId}`, runId, providerRequestId: 'q1', kind: 'approval', prompt: {}, state,
    })
    const headOf = (status: Partial<Run>, pending: PendingRequest[] = []) => {
      renderPanel({
        runs: [original, run({ id: 'c1', goalId: 'g1', provider: 'codex', stepAction: 'second_opinion', ...status })],
        comparisons: [comparison({ id: 'cmp1', runId: 'c1', kind: 'second_opinion' })],
        events: [final('c1', 1, 'Two tiers at 59')],
        pending,
      })
      return within(screen.getByRole('group', { name: 'Second opinion' }))
    }

    it('a comparison that answered and went idle reads Finished, not Waiting for you', () => {
      const right = headOf({ status: 'idle', hasOutput: true })
      expect(right.getByText('Finished')).toBeInTheDocument()
      expect(right.queryByText('Waiting for you')).not.toBeInTheDocument()
    })

    it('a completed comparison reads Finished', () => {
      expect(headOf({ status: 'completed', hasOutput: true }).getByText('Finished')).toBeInTheDocument()
    })

    it('a failed comparison reads Failed', () => {
      expect(headOf({ status: 'failed', error: null }).getByText('Failed')).toBeInTheDocument()
    })

    it('an interrupted comparison reads Interrupted', () => {
      expect(headOf({ status: 'interrupted' }).getByText('Interrupted')).toBeInTheDocument()
    })

    it('a comparison with an open pending request reads Waiting for you', () => {
      const right = headOf({ status: 'idle', hasOutput: true }, [pendingFor('c1', 'open')])
      expect(right.getByText('Waiting for you')).toBeInTheDocument()
      expect(right.queryByText('Finished')).not.toBeInTheDocument()
    })

    it('a comparison whose turn ended on a question written as text reads Waiting for you', () => {
      const right = headOf({ status: 'idle', hasOutput: true, waitsOnYou: true })
      expect(right.getByText('Waiting for you')).toBeInTheDocument()
      expect(right.queryByText('Finished')).not.toBeInTheDocument()
    })

    it('a comparison running again with the flag still set reads Working, not Waiting for you', () => {
      const right = headOf({ status: 'running', lastEventAt: new Date().toISOString(), waitsOnYou: true })
      expect(right.getByText('Working')).toBeInTheDocument()
      expect(right.queryByText('Waiting for you')).not.toBeInTheDocument()
    })

    it('an answered request or another run\'s open request does not make it wait', () => {
      const right = headOf({ status: 'idle', hasOutput: true }, [pendingFor('c1', 'answered'), pendingFor('r1', 'open')])
      expect(right.getByText('Finished')).toBeInTheDocument()
    })
  })
})

describe('Comparisons labels follow the catalog', () => {
  it('a run on a model main discovers after the first render shows its label, not its id', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed'), models: sampleModels() })
    const review = run({ id: 'r2', goalId: 'g1', provider: 'codex', model: 'gpt-6-luna', title: 'Review' })
    render(
      <ModelsProvider bridge={bridge}>
        <Comparisons
          comparisons={[comparison({ id: 'c1', runId: 'r2', kind: 'review' })]}
          runs={[original, review]}
          events={[]}
          files={[]}
          onAdopt={vi.fn()}
          onSnapshotText={vi.fn()}
          onRevealSnapshot={vi.fn()}
        />
      </ModelsProvider>,
    )
    await waitFor(() => expect(screen.getByText('Codex · GPT-6 Luna')).toBeInTheDocument())
  })
})
