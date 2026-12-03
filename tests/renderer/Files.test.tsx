import { render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import { Files } from '../../src/renderer/goal/Files'
import type { ArtifactVersion } from '../../src/shared/types'
import { goal, run } from './helpers'

const version = (partial: Partial<ArtifactVersion> & Pick<ArtifactVersion, 'id' | 'path'>): ArtifactVersion => ({
  artifactId: `a-${partial.id}`,
  goalId: 'g1',
  sha256: 'abc',
  size: 120,
  runId: 'r1',
  recordedAt: '2026-11-25T10:00:00.000Z',
  changedSince: false,
  ...partial,
})

const runs = [run({ id: 'r1', goalId: 'g1', provider: 'claude', folder: '/orbit/projects/g1' })]

describe('Files', () => {
  it('files list shows changed-since tag', () => {
    render(
      <Files
        runs={runs}
        files={[
          version({ id: 'v1', path: '/orbit/projects/g1/notes/Redline-Summary.md', changedSince: true }),
          version({ id: 'v2', path: '/orbit/projects/g1/compare.md' }),
        ]}
      />,
    )
    const items = within(screen.getByRole('list', { name: 'Files' })).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    // Paths are relative to the run folder and keep their casing.
    expect(within(items[0]!).getByText('notes/Redline-Summary.md')).toBeInTheDocument()
    expect(within(items[0]!).getByText('Changed since')).toBeInTheDocument()
    expect(within(items[1]!).getByText('compare.md')).toBeInTheDocument()
    expect(within(items[1]!).queryByText('Changed since')).not.toBeInTheDocument()
  })

  it('a file outside the run folder shows its full path', () => {
    render(<Files runs={runs} files={[version({ id: 'v1', path: '/orbit/projects/g1-other/plan.md' })]} />)
    expect(screen.getByText('/orbit/projects/g1-other/plan.md')).toBeInTheDocument()
  })

  it('says so when a run hit the scan limit', () => {
    render(<Files runs={[{ ...runs[0]!, filesTruncated: true }]} files={[]} />)
    expect(screen.getByText('Scanned the first 5,000 files; some changes may be missing')).toBeInTheDocument()
  })

  it('shows nothing with no files and no limit hit', () => {
    const { container } = render(<Files runs={runs} files={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('the goal view shows the goal files from the bridge', async () => {
    render(
      <App
        bridge={createFixtureBridge({
          goals: [goal({ id: 'g1', title: 'Vendor contract' })],
          runs,
          artifacts: [version({ id: 'v1', path: '/orbit/projects/g1/compare.md', changedSince: true })],
          settings: { 'ui.selected': 'g1' },
        })}
      />,
    )
    const list = await screen.findByRole('list', { name: 'Files' })
    expect(within(list).getByText('compare.md')).toBeInTheDocument()
    expect(within(list).getByText('Changed since')).toBeInTheDocument()
  })

  it('a file changed since recorded cannot be reviewed until a run records it again', () => {
    const onReview = vi.fn()
    render(
      <Files
        runs={runs}
        onReview={onReview}
        files={[
          version({ id: 'v1', path: '/orbit/projects/g1/edited.md', changedSince: true }),
          version({ id: 'v2', path: '/orbit/projects/g1/clean.md' }),
        ]}
      />,
    )
    const edited = screen.getByRole('button', { name: 'Review edited.md' })
    expect(edited).toBeDisabled()
    expect(edited).toHaveAttribute('title', 'Changed since recorded. It can be reviewed once a run records it again.')
    expect(screen.getByRole('button', { name: 'Review clean.md' })).not.toBeDisabled()
  })
  it('a file a second opinion or review wrote is labeled and offers no review', () => {
    const onReview = vi.fn()
    render(
      <Files
        runs={[
          ...runs,
          run({ id: 'op', goalId: 'g1', provider: 'codex', folder: '/orbit/comparisons/op', stepAction: 'second_opinion' }),
        ]}
        files={[
          version({ id: 'v1', path: '/orbit/projects/g1/answer.md' }),
          version({ id: 'v2', path: '/orbit/comparisons/op/answer.md', runId: 'op' }),
        ]}
        onReview={onReview}
      />,
    )
    const items = within(screen.getByRole('list', { name: 'Files' })).getAllByRole('listitem')
    expect(within(items[0]!).getByRole('button', { name: 'Review answer.md' })).toBeInTheDocument()
    expect(within(items[0]!).queryByText('From second opinion')).not.toBeInTheDocument()
    expect(within(items[1]!).getByText('From second opinion')).toBeInTheDocument()
    expect(within(items[1]!).queryByRole('button', { name: /review/i })).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Review answer.md' })).toHaveLength(1)
  })
})
