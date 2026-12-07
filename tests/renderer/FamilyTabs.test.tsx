import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FamilyTabs, familyPanelProps } from '../../src/renderer/thread/FamilyTabs'
import type { Placement, SessionFamily } from '../../src/shared/outside'
import type { OutsideRow } from '../../src/shared/types'
import { tooltipOf } from './tooltip'

const row = (id: string, title: string): OutsideRow => ({
  id,
  kind: 'outside',
  provider: 'claude',
  title,
  sync: null,
  firstMessage: 'Placeholder ask',
  folder: null,
  lastActivityAt: '2026-11-30T12:00:00.000Z',
  suggestion: null,
  lastTurn: 'completed',
  recordActivityAt: null,
  opensIn: 'claude',
  resumeCommand: null,
  needsYou: false,
  seenAt: null,
  markedDoneAt: null,
  parentId: null,
  cardKey: `claude:${id}`,
})
const at = (column: Placement['column'], unseen = false): Placement => ({ column, lastSeenWorking: false, unseen, done: false, background: 0 })

function family(children: [OutsideRow, Placement][]): SessionFamily {
  return {
    row: row('p', 'Placeholder parent'),
    // The card is lifted to Needs you by a child; the parent itself is working.
    placement: at('needs_you'),
    ownPlacement: at('working'),
    ownDone: false,
    at: 0,
    children: children.map(([r, placement]) => ({ row: r, placement })),
    waitingOn: null,
  }
}

const tabNames = () => screen.getAllByRole('tab').map((t) => t.textContent)
const tabTitles = () => screen.getAllByRole('tab').map(tooltipOf)

describe('FamilyTabs', () => {
  it('shows the card first, then its side sessions, the open one selected, each with its status', () => {
    render(
      <FamilyTabs
        family={family([
          [row('c1', 'Placeholder working child'), at('working')],
          [row('c2', 'Placeholder waiting child'), at('needs_you')],
          [row('g', 'Placeholder unseen grandchild'), at('recent', true)],
        ])}
        activeId="c2"
        onSelect={() => {}}
      />,
    )

    // Each tab says its status after its title: working, waiting on Chad, or new output (CardIcon's own words, first).
    expect(tabNames()).toEqual([
      'Placeholder parent, Working',
      'Placeholder working child, Working',
      'Placeholder waiting child, Needs you',
      'New outputPlaceholder unseen grandchild',
    ])
    expect(screen.getByRole('tab', { name: /waiting child/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: /Placeholder parent/ })).toHaveAttribute('aria-selected', 'false')
    // Every tab controls the thread panel, and the open one is the tab that labels it.
    const panel = familyPanelProps('c2')
    for (const tab of screen.getAllByRole('tab')) expect(tab).toHaveAttribute('aria-controls', panel.id)
    expect(screen.getByRole('tab', { name: /waiting child/ })).toHaveAttribute('id', panel['aria-labelledby'])
  })

  it("a session's tab leads its title with its Linear tickets, read only (the tab is the button)", () => {
    const ticket = { id: 'INT-2601', title: 'Seat counts', description: null, url: 'https://linear.app/s/issue/INT-2601/x', status: 'In Progress', statusType: 'started' as const, updatedAt: null }
    render(<FamilyTabs family={family([[{ ...row('c1', 'Placeholder child'), tickets: [ticket] }, at('working')]])} activeId="p" onSelect={() => {}} />)
    const tab = screen.getByRole('tab', { name: /Placeholder child/ })
    expect(tab.textContent).toBe('INT-2601Placeholder child, Working')
    // No button of its own inside the tab: a click is the tab's.
    expect(tab.querySelector('button')).toBeNull()
    expect(screen.getByRole('tab', { name: /Placeholder parent/ }).textContent).not.toContain('INT-')
  })

  it('a session working in background shows that icon and says so with its job count', () => {
    render(<FamilyTabs family={family([[row('c1', 'Placeholder child'), { ...at('working'), background: 2 }]])} activeId="p" onSelect={() => {}} />)
    const tab = screen.getByRole('tab', { name: /Placeholder child/ })
    expect(tab).toHaveTextContent('Placeholder child, Working in background: 2 jobs')
    expect(tab.querySelector('[title="Working in background: 2 jobs"]')).not.toBeNull()
  })

  it("a tab working in background reads out its jobs' count, never their names; the names show on hover", () => {
    const loop = 'Looping: Check the session-cost implementers in the worktree and run the full suite'
    render(
      <FamilyTabs
        family={family([[row('c1', 'Placeholder child'), { ...at('working'), background: 2, jobs: [loop, 'Run typecheck'] }]])}
        activeId="p"
        onSelect={() => {}}
      />,
    )
    const tab = screen.getByRole('tab', { name: /Placeholder child/ })
    expect(tab.textContent).toBe('Placeholder child, Working in background: 2 jobs')
    // The hover's title is hidden from screen readers, so no description reads the loop's prompt aloud either.
    expect(tab.querySelector(`[title="Working in background: 2 jobs: ${loop}, Run typecheck"]`)).toHaveAttribute('aria-hidden', 'true')
  })

  it('opens a tab on click, but not the one already open', () => {
    const onSelect = vi.fn()
    render(<FamilyTabs family={family([[row('c1', 'Placeholder child'), at('recent')]])} activeId="p" onSelect={onSelect} />)

    fireEvent.click(screen.getByRole('tab', { name: /Placeholder parent/ }))
    fireEvent.click(screen.getByRole('tab', { name: /Placeholder child/ }))

    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect.mock.calls[0]![0].id).toBe('c1')
  })

  it('keeps each tab in place as the board reorders by activity, and adds a new side session at the end', () => {
    const a = row('a', 'Placeholder A')
    const b = row('b', 'Placeholder B')
    const { rerender } = render(<FamilyTabs family={family([[a, at('recent')], [b, at('recent')]])} activeId="p" onSelect={() => {}} />)
    // B worked since: the board lists it first now, and C is new.
    rerender(<FamilyTabs family={family([[row('c', 'Placeholder C'), at('working')], [b, at('working')], [a, at('recent')]])} activeId="p" onSelect={() => {}} />)

    expect(tabTitles()).toEqual(['Placeholder parent', 'Placeholder A', 'Placeholder B', 'Placeholder C'])
  })

  it('a session just started shows as a pending working tab, selected, and its own tab takes that place once listed', () => {
    const onSelect = vi.fn()
    const kids: [OutsideRow, Placement][] = [[row('c1', 'Placeholder child'), at('recent')]]
    const { rerender } = render(
      <FamilyTabs family={family(kids)} activeId="new" onSelect={onSelect} pending={{ id: 'new', title: 'Placeholder new ask' }} />,
    )
    expect(tabTitles()).toEqual(['Placeholder parent', 'Placeholder child', 'Placeholder new ask'])
    const pendingTab = screen.getByRole('tab', { name: /Placeholder new ask/ })
    expect(pendingTab).toHaveAttribute('aria-selected', 'true')
    expect(pendingTab).toHaveAttribute('tabindex', '0')
    expect(pendingTab).toHaveAttribute('id', familyPanelProps('new')['aria-labelledby'])
    expect(pendingTab.textContent).toContain('Working')
    fireEvent.click(pendingTab)
    expect(onSelect).not.toHaveBeenCalled()
    // The board lists it, with a generated title, before a side session that started earlier in the list order.
    rerender(
      <FamilyTabs
        family={family([[row('new', 'Placeholder generated title'), at('working')], ...kids])}
        activeId="new"
        onSelect={onSelect}
        pending={{ id: 'new', title: 'Placeholder new ask' }}
      />,
    )
    expect(tabTitles()).toEqual(['Placeholder parent', 'Placeholder child', 'Placeholder generated title'])
    expect(screen.getByRole('tab', { name: /generated title/ })).toHaveAttribute('aria-selected', 'true')
  })

  it('with the open session not among its tabs, none is selected and the first still takes keyboard focus', () => {
    render(<FamilyTabs family={family([[row('c1', 'Placeholder child'), at('recent')]])} activeId="elsewhere" onSelect={() => {}} />)
    const [parent, child] = screen.getAllByRole('tab')
    expect(screen.getAllByRole('tab').every((t) => t.getAttribute('aria-selected') === 'false')).toBe(true)
    expect(parent).toHaveAttribute('tabindex', '0')
    expect(child).toHaveAttribute('tabindex', '-1')
  })

  it('moves focus between tabs with the arrow keys (wrapping), Home and End', () => {
    render(<FamilyTabs family={family([[row('c1', 'Placeholder child'), at('recent')]])} activeId="p" onSelect={() => {}} />)
    const [parent, child] = screen.getAllByRole('tab')
    parent!.focus()

    fireEvent.keyDown(parent!, { key: 'ArrowRight' })
    expect(child).toHaveFocus()
    fireEvent.keyDown(child!, { key: 'ArrowRight' })
    expect(parent).toHaveFocus()
    fireEvent.keyDown(parent!, { key: 'ArrowLeft' })
    expect(child).toHaveFocus()
    fireEvent.keyDown(child!, { key: 'Home' })
    expect(parent).toHaveFocus()
    fireEvent.keyDown(parent!, { key: 'End' })
    expect(child).toHaveFocus()
  })
})
