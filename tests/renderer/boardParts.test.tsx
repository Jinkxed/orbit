import { fireEvent, render, screen } from '@testing-library/react'
import { Circle } from 'lucide-react'
import { describe, expect, it, vi } from 'vitest'
import { HostBadge } from '../../src/renderer/board/brands'
import { CardIcon, ColumnHead, DoneCheck } from '../../src/renderer/board/status'
import { openGoalItems } from '../../src/renderer/MenuList'
import { goal } from './helpers'

describe('shared board parts', () => {
  it('openGoalItems lists goals that are not done and passes the picked id', () => {
    const onPick = vi.fn()
    const items = openGoalItems(
      [goal({ id: 'a', title: 'Alpha' }), goal({ id: 'b', title: 'Beta', status: 'done' }), goal({ id: 'c', title: 'Gamma', status: 'working' })],
      onPick,
    )
    expect(items.map((i) => i.label)).toEqual(['Alpha', 'Gamma'])
    items[1]!.onSelect()
    expect(onPick).toHaveBeenCalledWith('c')
  })

  it('DoneCheck keeps the board defaults and takes its own icon, words and class', () => {
    const onToggle = vi.fn()
    const { rerender } = render(<DoneCheck title="Launch notes" done={false} onToggle={onToggle} />)
    const board = screen.getByRole('button', { name: 'Mark Launch notes done' })
    expect(board).toHaveAttribute('aria-pressed', 'false')
    fireEvent.mouseEnter(board.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Mark done')
    fireEvent.mouseLeave(board.parentElement!)

    rerender(<DoneCheck title="Ship it" done icon={<Circle data-testid="ring" />} tooltip="Reopen" label="Reopen Ship it" className="extra" onToggle={onToggle} />)
    const row = screen.getByRole('button', { name: 'Reopen Ship it' })
    expect(row).toHaveAttribute('aria-pressed', 'true')
    expect(row.className).toMatch(/marked/)
    expect(row.className).toMatch(/extra/)
    expect(screen.getByTestId('ring')).toBeInTheDocument()
    fireEvent.click(row)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it("an accent DoneCheck names its action without a title and takes the accent only until it is done", () => {
    const { rerender } = render(<DoneCheck done={false} accent onToggle={vi.fn()} />)
    const check = screen.getByRole('button', { name: 'Mark done' })
    expect(check.className).toMatch(/accent/)
    expect(check).toHaveTextContent(/^$/)
    rerender(<DoneCheck done accent onToggle={vi.fn()} />)
    expect(check).toHaveAttribute('aria-pressed', 'true')
    expect(check.className).toMatch(/marked/)
    expect(check.className).not.toMatch(/accent/)
  })

  it('ColumnHead is a heading with a count, or a disclosure button when it toggles', () => {
    const onToggle = vi.fn()
    const { rerender } = render(<ColumnHead icon={<svg />} label="Working" count={3} />)
    expect(screen.getByRole('heading', { name: 'Working' })).toBeInTheDocument()
    expect(screen.getByText('3')).toBeInTheDocument()
    rerender(<ColumnHead icon={<svg />} label="Done this week" count={2} expanded={false} onToggle={onToggle} />)
    expect(screen.queryByRole('heading')).not.toBeInTheDocument()
    const toggle = screen.getByRole('button', { name: /Done this week/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('CardIcon in background is its own still icon in the Working color, saying how many jobs on hover', () => {
    const { container, rerender } = render(<CardIcon column="working" unseen={false} background={2} />)
    expect(screen.getByTitle('Working in background: 2 jobs')).toBeInTheDocument()
    const icon = container.querySelector('svg')!
    expect(icon).toHaveAttribute('stroke', 'var(--status-working)')
    expect(icon.getAttribute('class')).not.toMatch(/spin/)
    rerender(<CardIcon column="working" unseen={false} background={1} />)
    expect(screen.getByTitle('Working in background: 1 job')).toBeInTheDocument()
    // Plain Working keeps the spinning arc and no background words.
    rerender(<CardIcon column="working" unseen={false} background={0} />)
    expect(container.querySelector('svg')!.getAttribute('class')).toMatch(/spin/)
    expect(screen.queryByTitle(/in background/)).not.toBeInTheDocument()
  })

  it('HostBadge draws the mark and names the host for screen readers', () => {
    const { container } = render(<HostBadge provider="codex" size={12} />)
    expect(container.querySelector('svg')).toHaveAttribute('width', '12')
    expect(screen.getByText('OpenAI')).toBeInTheDocument()
  })
})
