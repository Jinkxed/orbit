import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Board } from '../../src/renderer/board/Board'
import { GitChip } from '../../src/renderer/board/GitChip'
import { EMPTY_LAYOUT, keptOnBoard } from '../../src/shared/board'
import type { GitProgress } from '../../src/shared/git'
import { sessionFamilies } from '../../src/shared/outside'
import type { OutsideRow, Worktree } from '../../src/shared/types'
import { outsideRow } from './helpers'

const git = (over: Pick<GitProgress, 'state'> & Partial<GitProgress>): GitProgress => ({
  branch: 'feature',
  head: 'a1b2c3d',
  changed: 0,
  ahead: 0,
  base: 'main',
  gone: false,
  ...over,
})

const tree: Worktree = { name: 'fix-login', path: '~/work/vale/.claude/worktrees/fix-login' }

/** The chip's visible words, as drawn (the screen reader's copy is separate). */
const face = (chip: Element) => chip.querySelector('[data-git-face]')!.textContent

/** The chip's wrapper, by its state. */
const chipOf = (container: Element) => container.querySelector<HTMLElement>('[data-git]')!

/** The tooltip's lines, after hovering the chip. */
function tipLines(chip: Element): string[] {
  fireEvent.mouseEnter(chip)
  return [...screen.getByRole('tooltip').children].map((line) => line.textContent ?? '')
}

describe('GitChip', () => {
  it('a clean branch shows the branch alone, with no state word and no color of its own', () => {
    const { container } = render(<GitChip git={git({ branch: 'main', state: 'clean' })} density="card" />)
    const chip = chipOf(container)
    expect(chip).toHaveAttribute('data-git', 'clean')
    expect(face(chip)).toBe('main')
    expect(chip.style.getPropertyValue('--git-color')).toBe('')
    expect(screen.getByText('Branch main')).toBeInTheDocument()
    expect(tipLines(chip)).toEqual(['Branch main', 'Nothing to commit'])
  })

  it('uncommitted work shows the count of changed files in the Working color', () => {
    const { container } = render(<GitChip git={git({ state: 'uncommitted', changed: 2 })} density="card" />)
    const chip = chipOf(container)
    expect(face(chip)).toBe('feature · 2 uncommitted')
    expect(chip.style.getPropertyValue('--git-color')).toBe('var(--status-working)')
    expect(screen.getByText('Branch feature, 2 uncommitted')).toBeInTheDocument()
    expect(tipLines(chip)).toEqual(['Branch feature', '2 files changed, not committed'])
  })

  it('one changed file and one commit read in the singular', () => {
    const { container, unmount } = render(<GitChip git={git({ state: 'uncommitted', changed: 1 })} density="card" />)
    expect(tipLines(chipOf(container))).toEqual(['Branch feature', '1 file changed, not committed'])
    unmount()
    const again = render(<GitChip git={git({ state: 'committed', ahead: 1 })} density="card" />)
    expect(tipLines(chipOf(again.container))).toEqual(['Branch feature', '1 commit not on main'])
  })

  it('committed work says committed, and the tooltip counts commits not on the base', () => {
    const { container } = render(<GitChip git={git({ state: 'committed', ahead: 3 })} density="card" />)
    const chip = chipOf(container)
    expect(face(chip)).toBe('feature · committed')
    expect(chip.style.getPropertyValue('--git-color')).toBe('var(--fg-secondary)')
    expect(tipLines(chip)).toEqual(['Branch feature', '3 commits not on main'])
  })

  it('without a base branch the tooltip says the base branch', () => {
    const { container } = render(<GitChip git={git({ state: 'committed', ahead: 2, base: null })} density="card" />)
    expect(tipLines(chipOf(container))).toEqual(['Branch feature', '2 commits not on the base branch'])
  })

  it('merged work says merged in the Done color', () => {
    const { container } = render(<GitChip git={git({ state: 'merged' })} density="card" />)
    const chip = chipOf(container)
    expect(face(chip)).toBe('feature · merged')
    expect(chip.style.getPropertyValue('--git-color')).toBe('var(--fg-system-success)')
    expect(tipLines(chip)).toEqual(['Branch feature', 'Merged into main'])
  })

  it('a detached HEAD shows its short sha in the branch place, and says detached on hover and to a screen reader', () => {
    const { container } = render(<GitChip git={git({ branch: null, head: 'e7d41b0', state: 'clean' })} density="card" />)
    const chip = chipOf(container)
    expect(face(chip)).toBe('e7d41b0')
    expect(screen.getByText('Detached at e7d41b0')).toBeInTheDocument()
    expect(tipLines(chip)).toEqual(['Detached at e7d41b0', 'Nothing to commit'])
  })

  it('a removed worktree says so and the chip dims; a folder still there does neither', () => {
    const { container, unmount } = render(<GitChip git={git({ state: 'merged', gone: true })} density="card" />)
    const chip = chipOf(container)
    expect(chip.className).toMatch(/gone/)
    expect(face(chip)).toBe('feature · merged')
    expect(screen.getByText('Branch feature, merged, worktree removed')).toBeInTheDocument()
    expect(tipLines(chip)).toEqual(['Branch feature', 'Merged into main', 'Worktree removed'])
    unmount()
    const there = render(<GitChip git={git({ state: 'merged' })} density="card" />)
    expect(chipOf(there.container).className).not.toMatch(/gone/)
    expect(tipLines(chipOf(there.container))).toEqual(['Branch feature', 'Merged into main'])
  })

  it('is an inline span in the line, never a block', () => {
    const { container } = render(<GitChip git={git({ state: 'clean' })} density="card" />)
    expect(chipOf(container).tagName).toBe('SPAN')
    expect(container.querySelectorAll('[data-git] div')).toHaveLength(0)
  })

  it('a card chip takes the card line size, a header chip the header line size', () => {
    const card = render(<GitChip git={git({ state: 'clean' })} density="card" />)
    const small = chipOf(card.container)
    expect(small.className).toMatch(/card/)
    expect(small.querySelector('svg')).toHaveAttribute('width', '12')
    expect(small.querySelector('[data-git-face] > span')!.className).toMatch(/bodyXs/)
    card.unmount()
    const header = render(<GitChip git={git({ state: 'clean' })} density="header" />)
    const large = chipOf(header.container)
    expect(large.className).toMatch(/header/)
    expect(large.querySelector('svg')).toHaveAttribute('width', '14')
    expect(large.querySelector('[data-git-face] > span')!.className).toMatch(/bodySm/)
  })
})

describe('the session card', () => {
  const NOW = Date.parse('2026-12-03T12:00:00.000Z')
  const at = (min: number) => new Date(NOW - min * 60_000).toISOString()
  const session = (over: Partial<OutsideRow> & Pick<OutsideRow, 'id'>): OutsideRow =>
    outsideRow({ folder: '~/work/vale', lastActivityAt: at(2), recordActivityAt: at(2), ...over })
  const show = (outside: OutsideRow[]) =>
    render(<Board goals={[]} onOpen={vi.fn()} now={NOW} families={sessionFamilies(outside, NOW, keptOnBoard(EMPTY_LAYOUT))} />)
  /** The card's foot line: the span that holds the folder. */
  const footOf = (card: Element) => card.querySelector('[title="~/work/vale"]')!.parentElement!

  it('shows the git chip on the foot line after the folder, leaving the title row its worktree badge', () => {
    show([session({ id: 'g', firstMessage: 'Git ask', worktree: tree, git: git({ state: 'uncommitted', changed: 2 }) })])
    const card = screen.getByRole('listitem', { name: 'Git ask' })
    const chip = card.querySelector('[data-git="uncommitted"]')!
    expect(face(chip)).toBe('feature · 2 uncommitted')
    // folder · chip · status as one line of text, the chip inline in it.
    const foot = footOf(card)
    expect(foot.tagName).toBe('SPAN')
    expect(chip.parentElement).toBe(foot)
    expect(foot.textContent).toBe('Claudevale · feature · 2 uncommittedBranch feature, 2 uncommitted · 2m ago')
    // The title row keeps its worktree badge beside the host mark; the chip is not in that corner.
    const badge = card.querySelector('[data-worktree="fix-login"]')!
    expect(badge.nextElementSibling).toBe(card.querySelector('[data-host]'))
    expect(badge.parentElement!.contains(chip)).toBe(false)
  })

  it('a card without git keeps its foot line text exactly, with the folder path on the folder only', () => {
    show([session({ id: 'n', firstMessage: 'Plain ask' })])
    const card = screen.getByRole('listitem', { name: 'Plain ask' })
    const foot = footOf(card)
    // As before git: the provider for screen readers, then folder · age.
    expect(foot.textContent).toBe('Claudevale · 2m ago')
    expect(foot).not.toHaveAttribute('title')
    expect(card.querySelectorAll('[title="~/work/vale"]')).toHaveLength(1)
    expect(card.querySelector('[title="~/work/vale"]')!.textContent).toBe('vale')
    expect(card.querySelector('[data-git]')).toBeNull()
  })

  it('a card without a folder has no leading separator', () => {
    show([session({ id: 'f', firstMessage: 'No folder', folder: null })])
    const card = screen.getByRole('listitem', { name: 'No folder' })
    const foot = card.querySelector('[class*="meta"]')!
    expect(foot.textContent).toBe('Claude2m ago')
  })

  it('keeps only the worktree badge without git, and shows neither without both', () => {
    show([session({ id: 'w', firstMessage: 'Tree ask', worktree: tree }), session({ id: 'n', firstMessage: 'Plain ask' })])
    const treeCard = screen.getByRole('listitem', { name: 'Tree ask' })
    expect(treeCard.querySelector('[data-worktree="fix-login"]')).not.toBeNull()
    expect(treeCard.querySelector('[data-git]')).toBeNull()
    const plain = screen.getByRole('listitem', { name: 'Plain ask' })
    expect(plain.querySelector('[data-worktree]')).toBeNull()
    expect(plain.querySelector('[data-git]')).toBeNull()
  })
})
