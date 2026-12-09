import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SideSessionsLink } from '../../src/renderer/thread/SideSessionsLink'
import type { Placement, SessionFamily } from '../../src/shared/outside'
import type { OutsideRow } from '../../src/shared/types'

const NOW = Date.parse('2026-11-30T12:00:00.000Z')

const row = (id: string, title: string, minutesAgo: number): OutsideRow => ({
  id,
  kind: 'outside',
  provider: 'claude',
  title,
  sync: null,
  firstMessage: 'Placeholder ask',
  folder: null,
  extraFolders: [],
  lastActivityAt: new Date(NOW - minutesAgo * 60_000).toISOString(),
  lastTurn: 'completed',
  recordActivityAt: null,
  opensIn: 'claude',
  resumeCommand: null,
  processRunning: null,
  needsYou: false,
  seenAt: null,
  markedDoneAt: null,
  parentId: null,
  cardKey: `claude:${id}`,
})
const at = (column: Placement['column']): Placement => ({ column, unseen: false, done: false, background: 0 })

const family: SessionFamily = {
  row: row('p', 'Placeholder parent', 30),
  placement: at('needs_you'),
  ownPlacement: at('recent'),
  at: 0,
  children: [
    { row: row('c1', 'Placeholder waiting child', 5), placement: at('needs_you') },
    { row: row('c2', 'Placeholder quiet child', 50), placement: at('recent') },
  ],
  waitingOn: null,
}

function setup(activeId = 'p', of: SessionFamily = family) {
  const onView = vi.fn()
  const onOpen = vi.fn()
  const onSetDone = vi.fn(async (_row: OutsideRow, _done: boolean) => {})
  render(<SideSessionsLink family={of} activeId={activeId} now={NOW} onView={onView} onOpen={onOpen} onSetDone={onSetDone} />)
  const link = screen.getByRole('button', { name: '2 side sessions: show them' })
  return { link, onView, onOpen, onSetDone, list: () => screen.queryByRole('list', { name: 'Sessions on this card' }) }
}

const titles = (list: HTMLElement) => within(list).getAllByRole('listitem').map((li) => within(li).getAllByRole('button')[0]!.textContent)

afterEach(() => vi.useRealTimers())

describe('SideSessionsLink', () => {
  it('counts the side sessions and shows none until asked', () => {
    const { link, list } = setup()
    expect(link.textContent).toBe('+2 side sessions')
    expect(link).toHaveAttribute('aria-expanded', 'false')
    expect(list()).toBeNull()
  })

  it("on the top session, a click lists its side sessions as the card does: title, age, and the app's out-arrow", () => {
    const { link, list, onOpen } = setup('p')
    fireEvent.click(link)
    expect(link).toHaveAttribute('aria-expanded', 'true')
    expect(titles(list()!)).toEqual(['Placeholder waiting child', 'Placeholder quiet child'])
    expect(within(list()!).getByText('5m ago')).toBeInTheDocument()
    fireEvent.click(within(list()!).getByRole('button', { name: 'Open Placeholder quiet child in Claude' }))
    expect(onOpen).toHaveBeenCalledWith('c2')
  })

  it("shows each listed session's own done check, lit when done, and marks only the one clicked", async () => {
    const doneChild = { ...family.children[1]!, placement: { ...at('previous'), done: true } }
    const { link, list, onSetDone } = setup('c1', { ...family, children: [family.children[0]!, doneChild] })
    fireEvent.click(link)
    const shown = within(list()!)
    expect(shown.getByRole('button', { name: 'Mark Placeholder parent done' })).toHaveAttribute('aria-pressed', 'false')
    expect(shown.getByRole('button', { name: 'Mark Placeholder quiet child done' })).toHaveAttribute('aria-pressed', 'true')
    // The session on screen is not listed: its own check is the thread's.
    expect(shown.queryByRole('button', { name: 'Mark Placeholder waiting child done' })).toBeNull()
    fireEvent.click(shown.getByRole('button', { name: 'Mark Placeholder parent done' }))
    await waitFor(() => expect(onSetDone).toHaveBeenCalledTimes(1))
    expect(onSetDone).toHaveBeenCalledWith(expect.objectContaining({ id: 'p' }), true)
  })

  it('a failed mark from a list opened by hover says why there, the list kept open past the pointer leaving', async () => {
    vi.useFakeTimers()
    const { link, list, onSetDone } = setup()
    let fail: (err: Error) => void = () => {}
    onSetDone.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
    const root = link.parentElement!
    fireEvent.pointerEnter(root)
    act(() => vi.advanceTimersByTime(300))
    fireEvent.click(within(list()!).getByRole('button', { name: 'Mark Placeholder quiet child done' }))
    fireEvent.pointerLeave(root)
    act(() => vi.advanceTimersByTime(1_000))
    expect(list()).not.toBeNull()
    await act(async () => fail(new Error('store is locked')))
    expect(screen.getByRole('alert')).toHaveTextContent('store is locked')
  })

  it('on a side session, the list leads with the top session and leaves out the one on screen', () => {
    const { link, list } = setup('c1')
    fireEvent.click(link)
    expect(titles(list()!)).toEqual(['Placeholder parent', 'Placeholder quiet child'])
  })

  it("picking a title opens that session's thread and closes the list", () => {
    const { link, list, onView } = setup()
    fireEvent.click(link)
    fireEvent.click(within(list()!).getByRole('button', { name: 'Open Placeholder waiting child' }))
    expect(onView).toHaveBeenCalledWith(family.children[0]!.row)
    expect(list()).toBeNull()
  })

  it('resting the pointer opens the list and leaving closes it; a click keeps it until Escape', () => {
    vi.useFakeTimers()
    const { link, list } = setup()
    const root = link.parentElement!
    fireEvent.pointerEnter(root)
    expect(list()).toBeNull()
    act(() => vi.advanceTimersByTime(250))
    expect(list()).not.toBeNull()
    fireEvent.pointerLeave(root)
    act(() => vi.advanceTimersByTime(200))
    expect(list()).toBeNull()

    // A pass that never rests opens nothing.
    fireEvent.pointerEnter(root)
    fireEvent.pointerLeave(root)
    act(() => vi.advanceTimersByTime(500))
    expect(list()).toBeNull()

    fireEvent.click(link)
    fireEvent.pointerLeave(root)
    act(() => vi.advanceTimersByTime(500))
    expect(list()).not.toBeNull()
    fireEvent.keyDown(link, { key: 'Escape' })
    expect(list()).toBeNull()
    expect(link).toHaveFocus()
  })

  it('a second click closes a list a click opened', () => {
    const { link, list } = setup()
    fireEvent.click(link)
    fireEvent.click(link)
    expect(list()).toBeNull()
  })
})
