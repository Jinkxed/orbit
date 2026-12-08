import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TicketChip, ticketLook } from '../../src/renderer/board/TicketChip'
import { OpenExternal } from '../../src/renderer/openExternal'
import { STATUS_LOOK } from '../../src/renderer/board/look'
import type { LinearTicket, TicketStateType } from '../../src/shared/tickets'

const ticket = (id: string, statusType: TicketStateType | null, over: Partial<LinearTicket> = {}): LinearTicket => ({
  id,
  title: `${id} title`,
  description: `${id} description`,
  url: `https://linear.app/sectionai/issue/${id}/slug`,
  status: statusType === null ? null : { triage: 'Triage', backlog: 'Backlog', unstarted: 'Todo', started: 'In Progress', completed: 'Done', canceled: 'Canceled' }[statusType],
  statusType,
  updatedAt: null,
  ...over,
})

/** The chip's color, as its style carries it. */
const colorOf = (el: HTMLElement) => el.style.getPropertyValue('--ticket-color')

afterEach(() => vi.useRealTimers())

describe('ticketLook', () => {
  it('backs every state with a mark, and colors started and completed by the board palette', () => {
    expect(ticketLook({ statusType: 'started' })).toMatchObject({ color: 'var(--status-working)', struck: false })
    expect(ticketLook({ statusType: 'completed' })).toMatchObject({ color: 'var(--status-done)', struck: false })
    expect(ticketLook({ statusType: 'canceled' })).toMatchObject({ color: 'var(--fg-tertiary)', struck: true })
    for (const type of ['triage', 'backlog', 'unstarted', null] as const) {
      expect(ticketLook({ statusType: type })).toMatchObject({ color: 'var(--fg-tertiary)', struck: false })
    }
    // Shape plus color: the open states that share a color do not all share a mark with started or done.
    const marks = new Set((['backlog', 'unstarted', 'started', 'completed', 'canceled'] as const).map((t) => ticketLook({ statusType: t }).Icon))
    expect(marks.size).toBe(5)
    // A started ticket on a working card sits beside the card's spinner: it must not be a second spinner.
    expect(ticketLook({ statusType: 'started' }).Icon).not.toBe(STATUS_LOOK.working.Icon)
  })
})

describe('TicketChip', () => {
  it('single ticket shows its id with started color', () => {
    render(<TicketChip tickets={[ticket('INT-2548', 'started')]} />)
    const chip = screen.getByRole('button', { name: 'Linear ticket INT-2548, In Progress' })
    expect(chip).toHaveTextContent('INT-2548')
    expect(colorOf(chip)).toBe('var(--status-working)')
    expect(chip.querySelector('svg')).not.toBeNull()
  })

  it('canceled is struck through', () => {
    render(<TicketChip tickets={[ticket('INT-7', 'canceled')]} />)
    const chip = screen.getByRole('button', { name: 'Linear ticket INT-7, Canceled' })
    expect(within(chip).getByText('INT-7').className).toMatch(/struck/)
    expect(colorOf(chip)).toBe('var(--fg-tertiary)')
  })

  it('a ticket with no known state is named as such and stays tertiary', () => {
    render(<TicketChip tickets={[ticket('INT-8', null)]} />)
    expect(colorOf(screen.getByRole('button', { name: 'Linear ticket INT-8, state unknown' }))).toBe('var(--fg-tertiary)')
  })

  it('several show done/total and the aggregate color', () => {
    const { rerender } = render(
      <TicketChip tickets={[ticket('INT-1', 'completed'), ticket('INT-2', 'canceled'), ticket('INT-3', 'completed')]} />,
    )
    let chip = screen.getByRole('button', { name: '3 Linear tickets, 3 done' })
    expect(chip).toHaveTextContent('3/3')
    expect(colorOf(chip)).toBe('var(--status-done)')

    rerender(<TicketChip tickets={[ticket('INT-1', 'completed'), ticket('INT-2', 'started'), ticket('INT-3', 'backlog')]} />)
    chip = screen.getByRole('button', { name: '3 Linear tickets, 1 done' })
    expect(chip).toHaveTextContent('1/3')
    expect(colorOf(chip)).toBe('var(--status-working)')

    rerender(<TicketChip tickets={[ticket('INT-1', 'completed'), ticket('INT-3', 'backlog')]} />)
    chip = screen.getByRole('button', { name: '2 Linear tickets, 1 done' })
    expect(colorOf(chip)).toBe('var(--fg-tertiary)')
  })

  it("hover lists each ticket's status and description", () => {
    vi.useFakeTimers()
    render(
      <TicketChip
        tickets={[ticket('INT-1', 'started', { description: 'Atlas cannot migrate views' }), ticket('INT-2', 'completed', { description: null })]}
       
      />,
    )
    fireEvent.mouseEnter(screen.getByRole('button', { name: '2 Linear tickets, 1 done' }).parentElement!)
    // The list waits a beat, so passing over a title does not flash it.
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    act(() => vi.advanceTimersByTime(300))
    const rows = within(screen.getByRole('tooltip')).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('INT-1')
    expect(rows[0]).toHaveTextContent('In Progress')
    expect(rows[0]).toHaveTextContent('Atlas cannot migrate views')
    // No description: its title stands in.
    expect(rows[1]).toHaveTextContent('INT-2')
    expect(rows[1]).toHaveTextContent('Done')
    expect(rows[1]).toHaveTextContent('INT-2 title')
  })

  it('one ticket: hover shows its state and description, and a click opens it in Linear with no menu', () => {
    vi.useFakeTimers()
    const openExternal = vi.fn()
    const outer = vi.fn()
    render(
      <OpenExternal.Provider value={openExternal}>
        <div onClick={outer}>
          <TicketChip tickets={[ticket('TOOL-9', 'started', { description: 'Board host filter beside the search bar' })]} />
        </div>
      </OpenExternal.Provider>,
    )
    const chip = screen.getByRole('button', { name: 'Linear ticket TOOL-9, In Progress' })
    expect(chip).not.toHaveAttribute('aria-haspopup')
    fireEvent.mouseEnter(chip.parentElement!)
    act(() => vi.advanceTimersByTime(300))
    const row = within(screen.getByRole('tooltip')).getByRole('listitem')
    expect(row).toHaveTextContent('TOOL-9')
    expect(row).toHaveTextContent('In Progress')
    expect(row).toHaveTextContent('Board host filter beside the search bar')
    expect(chip).toHaveAccessibleDescription('TOOL-9 title. Opens in Linear')
    fireEvent.click(chip)
    expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://linear.app/sectionai/issue/TOOL-9/slug')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(outer).not.toHaveBeenCalled()
  })

  it('one ticket with no known page opens nothing, but stays focusable so its state still reaches the keyboard', () => {
    const openExternal = vi.fn()
    render(
      <OpenExternal.Provider value={openExternal}>
        <TicketChip tickets={[ticket('INT-9', 'backlog', { url: null })]} />
      </OpenExternal.Provider>,
    )
    const chip = screen.getByRole('button', { name: 'Linear ticket INT-9, Backlog' })
    expect(chip).toHaveAttribute('aria-disabled', 'true')
    expect(chip).not.toBeDisabled()
    expect(chip).toHaveAccessibleDescription('INT-9 title')
    fireEvent.click(chip)
    expect(openExternal).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('several: click opens a menu and choosing a ticket opens its url', () => {
    const openExternal = vi.fn()
    const outer = vi.fn()
    render(
      // A click on the chip is its own: it never reaches a card or row around it.
      <OpenExternal.Provider value={openExternal}>
        <div onClick={outer}>
          <TicketChip tickets={[ticket('INT-1', 'started'), ticket('INT-2', 'backlog')]} />
        </div>
      </OpenExternal.Provider>,
    )
    const chip = screen.getByRole('button', { name: '2 Linear tickets, 0 done' })
    expect(chip).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(chip)
    expect(chip).toHaveAttribute('aria-expanded', 'true')
    const items = within(screen.getByRole('menu', { name: 'Linear tickets' })).getAllByRole('menuitem')
    // Named by id, state and title; each row shows what the hover list shows (id, state, description), read too.
    expect(items.map((i) => i.getAttribute('aria-label'))).toEqual(['INT-1 · In Progress · INT-1 title', 'INT-2 · Backlog · INT-2 title'])
    expect(items.map((i) => i.textContent)).toEqual(['INT-1In ProgressINT-1 description', 'INT-2BacklogINT-2 description'])
    expect(items[0]).toHaveAccessibleDescription('INT-1 description')
    // Shown on the row, so no hover tooltip repeats it.
    fireEvent.mouseEnter(items[0]!)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    fireEvent.click(items[1]!)
    expect(openExternal).toHaveBeenCalledWith('https://linear.app/sectionai/issue/INT-2/slug')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(outer).not.toHaveBeenCalled()
  })

  it('a menu open on several tickets is gone when the list shrinks to one, and the hover list shows again', () => {
    vi.useFakeTimers()
    const { rerender } = render(<TicketChip tickets={[ticket('INT-1', 'started'), ticket('INT-2', 'backlog')]} />)
    fireEvent.click(screen.getByRole('button', { name: '2 Linear tickets, 0 done' }))
    expect(screen.getByRole('menu', { name: 'Linear tickets' })).toBeInTheDocument()
    rerender(<TicketChip tickets={[ticket('INT-1', 'started')]} />)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    const chip = screen.getByRole('button', { name: 'Linear ticket INT-1, In Progress' })
    expect(chip).not.toHaveAttribute('aria-expanded')
    fireEvent.mouseEnter(chip.parentElement!)
    act(() => vi.advanceTimersByTime(300))
    expect(screen.getByRole('tooltip')).toHaveTextContent('INT-1 description')
  })

  it('no tickets renders nothing', () => {
    const { container, rerender } = render(<TicketChip tickets={[]} />)
    expect(container).toBeEmptyDOMElement()
    rerender(<TicketChip tickets={undefined} />)
    expect(container).toBeEmptyDOMElement()
  })
})
