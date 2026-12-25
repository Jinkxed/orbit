import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TicketChip, ticketLook, TicketMark } from '../../src/renderer/board/TicketChip'
import { OpenExternal } from '../../src/renderer/openExternal'
import { STATUS_LOOK } from '../../src/renderer/board/look'
import type { LinearTicket, TicketStateType } from '../../src/shared/tickets'

const ticket = (id: string, statusType: TicketStateType | null, over: Partial<LinearTicket> = {}): LinearTicket => ({
  id,
  title: `${id} title`,
  description: `${id} description`,
  url: `https://linear.app/example-workspace/issue/${id}/slug`,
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
  it('counts name-only Done results on the card, in the menu and on the pinned tab', () => {
    const tickets = [1, 2, 3, 4].map(n => ticket(`SAMPLE-${n}`, null, { status: 'Done' }))
    render(<><TicketChip tickets={tickets} /><TicketMark tickets={tickets} /></>)
    const chip = screen.getByRole('button', { name: '4 Linear tickets, 4 done' })
    const counts = screen.getAllByText('4/4')
    expect(counts).toHaveLength(2)
    for (const count of counts) expect(colorOf(count.parentElement!)).toBe('var(--status-done)')
    fireEvent.click(chip)
    const rows = within(screen.getByRole('menu')).getAllByRole('menuitem')
    expect(rows.map(row => row.getAttribute('aria-label'))).toEqual(tickets.map(t => `${t.id} · Done · ${t.title}`))
    for (const row of rows) expect(row.querySelector('svg')).toHaveAttribute('stroke', 'var(--status-done)')
    expect(tickets.every(t => t.statusType === null)).toBe(true)
  })

  it('uses exact standard names only when the connector omits the type', () => {
    const done = ticket('SAMPLE-1', null, { status: 'Done' })
    const active = ticket('SAMPLE-2', null, { status: 'In Progress' })
    const canceled = ticket('SAMPLE-3', null, { status: 'Canceled' })
    const custom = ticket('SAMPLE-4', null, { status: 'Almost Done' })
    const explicit = ticket('SAMPLE-5', 'backlog', { status: 'Done' })
    expect(ticketLook(done)).toEqual(ticketLook({ statusType: 'completed' }))
    expect(ticketLook(active)).toEqual(ticketLook({ statusType: 'started' }))
    expect(ticketLook(canceled).struck).toBe(true)
    expect(ticketLook({ statusType: null, status: 'cancelled' })).toEqual(ticketLook(canceled))
    expect(ticketLook({ statusType: null, status: 'Completed' })).toEqual(ticketLook(done))
    expect(ticketLook(custom)).toEqual(ticketLook({ statusType: null }))
    expect(ticketLook(explicit)).toEqual(ticketLook({ statusType: 'backlog' }))
    render(<TicketChip tickets={[done, active, canceled, custom, explicit]} />)
    expect(colorOf(screen.getByRole('button', { name: '5 Linear tickets, 2 done' }))).toBe('var(--status-working)')
  })

  it('replaces the single Done mark when a category arrives', () => {
    const done = ticket('SAMPLE-7', null, { status: 'Done' })
    const { rerender } = render(<TicketChip tickets={[done]} />)
    const chip = screen.getByRole('button', { name: 'Linear ticket SAMPLE-7, Done' })
    expect(colorOf(chip)).toBe('var(--status-done)')
    expect(chip.querySelector('.lucide-circle-check')).not.toBeNull()
    rerender(<TicketChip tickets={[{ ...done, statusType: 'backlog' }]} />)
    expect(colorOf(chip)).toBe('var(--fg-tertiary)')
    expect(chip.querySelector('.lucide-circle-dashed')).not.toBeNull()
  })

  it.each(['started', null] as const)('single ticket shows its id with started color (type %s)', statusType => {
    render(<TicketChip tickets={[ticket('SAMPLE-7548', statusType, { status: 'In Progress' })]} />)
    const chip = screen.getByRole('button', { name: 'Linear ticket SAMPLE-7548, In Progress' })
    expect(chip).toHaveTextContent('SAMPLE-7548')
    expect(colorOf(chip)).toBe('var(--status-working)')
    expect(chip.querySelector('svg')).not.toBeNull()
  })

  it('canceled is struck through', () => {
    render(<TicketChip tickets={[ticket('SAMPLE-5007', 'canceled')]} />)
    const chip = screen.getByRole('button', { name: 'Linear ticket SAMPLE-5007, Canceled' })
    expect(within(chip).getByText('SAMPLE-5007').className).toMatch(/struck/)
    expect(colorOf(chip)).toBe('var(--fg-tertiary)')
  })

  it('a ticket with no known state is named as such and stays tertiary', () => {
    render(<TicketChip tickets={[ticket('SAMPLE-5008', null)]} />)
    expect(colorOf(screen.getByRole('button', { name: 'Linear ticket SAMPLE-5008, state unknown' }))).toBe('var(--fg-tertiary)')
  })

  it('several show done/total and the aggregate color', () => {
    const { rerender } = render(
      <TicketChip tickets={[ticket('SAMPLE-5001', 'completed'), ticket('SAMPLE-5002', 'canceled'), ticket('SAMPLE-5003', 'completed')]} />,
    )
    let chip = screen.getByRole('button', { name: '3 Linear tickets, 3 done' })
    expect(chip).toHaveTextContent('3/3')
    expect(colorOf(chip)).toBe('var(--status-done)')

    rerender(<TicketChip tickets={[ticket('SAMPLE-5001', 'completed'), ticket('SAMPLE-5002', 'started'), ticket('SAMPLE-5003', 'backlog')]} />)
    chip = screen.getByRole('button', { name: '3 Linear tickets, 1 done' })
    expect(chip).toHaveTextContent('1/3')
    expect(colorOf(chip)).toBe('var(--status-working)')

    rerender(<TicketChip tickets={[ticket('SAMPLE-5001', 'completed'), ticket('SAMPLE-5003', 'backlog')]} />)
    chip = screen.getByRole('button', { name: '2 Linear tickets, 1 done' })
    expect(colorOf(chip)).toBe('var(--fg-tertiary)')
  })

  it("hover lists each ticket's status and description", () => {
    vi.useFakeTimers()
    render(
      <TicketChip
        tickets={[ticket('SAMPLE-5001', 'started', { description: 'Save the last completed batch to resume an import' }), ticket('SAMPLE-5002', 'completed', { description: null })]}
       
      />,
    )
    fireEvent.mouseEnter(screen.getByRole('button', { name: '2 Linear tickets, 1 done' }).parentElement!)
    // The list waits a beat, so passing over a title does not flash it.
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    act(() => vi.advanceTimersByTime(300))
    const rows = within(screen.getByRole('tooltip')).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('SAMPLE-5001')
    expect(rows[0]).toHaveTextContent('In Progress')
    expect(rows[0]).toHaveTextContent('Save the last completed batch to resume an import')
    // No description: its title stands in.
    expect(rows[1]).toHaveTextContent('SAMPLE-5002')
    expect(rows[1]).toHaveTextContent('Done')
    expect(rows[1]).toHaveTextContent('SAMPLE-5002 title')
  })

  it('one ticket: hover shows its state and description, and a click opens it in Linear with no menu', () => {
    vi.useFakeTimers()
    const openExternal = vi.fn()
    const outer = vi.fn()
    render(
      <OpenExternal.Provider value={openExternal}>
        <div onClick={outer}>
          <TicketChip tickets={[ticket('DEMO-4009', 'started', { description: 'Board host filter beside the search bar' })]} />
        </div>
      </OpenExternal.Provider>,
    )
    const chip = screen.getByRole('button', { name: 'Linear ticket DEMO-4009, In Progress' })
    expect(chip).not.toHaveAttribute('aria-haspopup')
    fireEvent.mouseEnter(chip.parentElement!)
    act(() => vi.advanceTimersByTime(300))
    const row = within(screen.getByRole('tooltip')).getByRole('listitem')
    expect(row).toHaveTextContent('DEMO-4009')
    expect(row).toHaveTextContent('In Progress')
    expect(row).toHaveTextContent('Board host filter beside the search bar')
    expect(chip).toHaveAccessibleDescription('DEMO-4009 title. Opens in Linear')
    fireEvent.click(chip)
    expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://linear.app/example-workspace/issue/DEMO-4009/slug')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(outer).not.toHaveBeenCalled()
  })

  it('one ticket with no known page opens nothing, but stays focusable so its state still reaches the keyboard', () => {
    const openExternal = vi.fn()
    render(
      <OpenExternal.Provider value={openExternal}>
        <TicketChip tickets={[ticket('SAMPLE-5009', 'backlog', { url: null })]} />
      </OpenExternal.Provider>,
    )
    const chip = screen.getByRole('button', { name: 'Linear ticket SAMPLE-5009, Backlog' })
    expect(chip).toHaveAttribute('aria-disabled', 'true')
    expect(chip).not.toBeDisabled()
    expect(chip).toHaveAccessibleDescription('SAMPLE-5009 title')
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
          <TicketChip tickets={[ticket('SAMPLE-5001', 'started'), ticket('SAMPLE-5002', 'backlog')]} />
        </div>
      </OpenExternal.Provider>,
    )
    const chip = screen.getByRole('button', { name: '2 Linear tickets, 0 done' })
    expect(chip).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(chip)
    expect(chip).toHaveAttribute('aria-expanded', 'true')
    const items = within(screen.getByRole('menu', { name: 'Linear tickets' })).getAllByRole('menuitem')
    // Named by id, state and title; each row shows what the hover list shows (id, state, description), read too.
    expect(items.map((i) => i.getAttribute('aria-label'))).toEqual(['SAMPLE-5001 · In Progress · SAMPLE-5001 title', 'SAMPLE-5002 · Backlog · SAMPLE-5002 title'])
    expect(items.map((i) => i.textContent)).toEqual(['SAMPLE-5001In ProgressSAMPLE-5001 description', 'SAMPLE-5002BacklogSAMPLE-5002 description'])
    expect(items[0]).toHaveAccessibleDescription('SAMPLE-5001 description')
    // Shown on the row, so no hover tooltip repeats it.
    fireEvent.mouseEnter(items[0]!)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    fireEvent.click(items[1]!)
    expect(openExternal).toHaveBeenCalledWith('https://linear.app/example-workspace/issue/SAMPLE-5002/slug')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(outer).not.toHaveBeenCalled()
  })

  it('a menu open on several tickets is gone when the list shrinks to one, and the hover list shows again', () => {
    vi.useFakeTimers()
    const { rerender } = render(<TicketChip tickets={[ticket('SAMPLE-5001', 'started'), ticket('SAMPLE-5002', 'backlog')]} />)
    fireEvent.click(screen.getByRole('button', { name: '2 Linear tickets, 0 done' }))
    expect(screen.getByRole('menu', { name: 'Linear tickets' })).toBeInTheDocument()
    rerender(<TicketChip tickets={[ticket('SAMPLE-5001', 'started')]} />)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    const chip = screen.getByRole('button', { name: 'Linear ticket SAMPLE-5001, In Progress' })
    expect(chip).not.toHaveAttribute('aria-expanded')
    fireEvent.mouseEnter(chip.parentElement!)
    act(() => vi.advanceTimersByTime(300))
    expect(screen.getByRole('tooltip')).toHaveTextContent('SAMPLE-5001 description')
  })

  it('no tickets renders nothing', () => {
    const { container, rerender } = render(<TicketChip tickets={[]} />)
    expect(container).toBeEmptyDOMElement()
    rerender(<TicketChip tickets={undefined} />)
    expect(container).toBeEmptyDOMElement()
  })
})
