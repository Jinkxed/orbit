import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ForYou } from '../../src/renderer/foryou/ForYou'
import type { ForYouProps } from '../../src/renderer/foryou/ForYou'
import { useToday } from '../../src/renderer/state/useToday'
import { todayLocal } from '../../src/shared/dates'
import type { TodoSuggestion } from '../../src/shared/types'
import { goal, todo } from './helpers'
import tooltipStyles from '../../src/design-system/HoverTooltip.module.css'

const originalTz = process.env.TZ

// 07:30 UTC on Dec 1 is 23:30 on Nov 30 in Los Angeles: the local day and the UTC day differ.
const NOW = Date.UTC(2026, 11, 1, 7, 30)

beforeEach(() => {
  process.env.TZ = 'America/Los_Angeles'
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(NOW)
})

afterEach(() => {
  vi.useRealTimers()
  if (originalTz === undefined) delete process.env.TZ
  else process.env.TZ = originalTz
})

const goals = [goal({ id: 'vale', title: 'Vale development', icon: 'chart-line' })]

function props(over: Partial<ForYouProps> = {}): ForYouProps {
  return {
    todos: [],
    suggestions: [],
    goals,
    // The shell passes useToday(); here the local day of the faked clock and zone.
    today: todayLocal(),
    focusQuickAdd: false,
    onFocused: vi.fn(),
    onCreate: vi.fn(async () => undefined),
    onUpdate: vi.fn(async () => undefined),
    onClose: vi.fn(async () => undefined),
    onReopen: vi.fn(async () => undefined),
    onUndo: vi.fn(async () => undefined),
    onOpenSource: vi.fn(async () => undefined),
    onAccept: vi.fn(async () => undefined),
    onDismiss: vi.fn(async () => undefined),
    onDismissTodo: vi.fn(async () => undefined),
    onDeleteTodo: vi.fn(async () => 'ev-del'),
    paused: null,
    onTell: vi.fn(async () => ({ reply: null })),
    onResume: vi.fn(async () => undefined),
    ...over,
  }
}

const regions = () => screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))
const section = (name: string) => within(screen.getByRole('region', { name }))

const dueToday = todo({ id: 'due', text: 'Follow up with Elvex', dueOn: '2026-11-30' })
const openOne = todo({ id: 'open', text: 'Separate PR for the retry logic' })
const doneOne = todo({ id: 'done', text: 'Send the board deck', state: 'done', closedAt: '2026-11-29T18:00:00.000Z', closedBy: 'chad' })
const pending: TodoSuggestion = {
  id: 's1',
  op: { op: 'close', id: 'open', why: 'done in Codex' },
  targetId: 'open',
  state: 'pending',
  createdAt: '2026-11-30T20:00:00.000Z',
}

describe('ForYou', () => {
  it('sections in order: Due, Open, Suggested only when it has items, Done this week collapsed', () => {
    const { rerender } = render(<ForYou {...props({ todos: [dueToday, openOne, doneOne] })} />)
    expect(regions()).toEqual(['Due', 'Open', 'Done this week'])
    expect(section('Due').getByText('Follow up with Elvex')).toBeInTheDocument()
    expect(section('Open').getByText('Separate PR for the retry logic')).toBeInTheDocument()
    // Done this week starts collapsed: its rows are hidden until it is opened.
    const toggle = section('Done this week').getByRole('button', { name: /Done this week/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Send the board deck')).not.toBeInTheDocument()

    rerender(<ForYou {...props({ todos: [dueToday, openOne, doneOne], suggestions: [pending] })} />)
    expect(regions()).toEqual(['Due', 'Open', 'Suggested', 'Done this week'])
    expect(section('Suggested').getByText(/Close "Separate PR for the retry logic"/)).toBeInTheDocument()
  })

  it('suggestions call onAccept and onDismiss with their id', async () => {
    const p = props({ todos: [openOne], suggestions: [pending] })
    render(<ForYou {...p} />)
    fireEvent.click(section('Suggested').getByRole('button', { name: 'Accept' }))
    expect(p.onAccept).toHaveBeenCalledWith('s1')
    // One action at a time: a click while Accept is in flight is refused; once it settles, Dismiss goes through.
    const dismiss = section('Suggested').getByRole('button', { name: 'Dismiss' })
    fireEvent.click(dismiss)
    expect(p.onDismiss).not.toHaveBeenCalled()
    await act(async () => {})
    fireEvent.click(dismiss)
    expect(p.onDismiss).toHaveBeenCalledWith('s1')
  })

  it('due today uses the local date', () => {
    // Due on Nov 30, the previous UTC date but today in Los Angeles; due on Dec 1, today in UTC but tomorrow locally.
    const previousUtc = todo({ id: 'a', text: 'Due on the local day', dueOn: '2026-11-30' })
    const utcToday = todo({ id: 'b', text: 'Due tomorrow locally', dueOn: '2026-12-01' })
    render(<ForYou {...props({ todos: [previousUtc, utcToday] })} />)
    expect(section('Due').getByText('Due on the local day')).toBeInTheDocument()
    expect(section('Due').getByText('Today')).toBeInTheDocument()
    expect(section('Open').getByText('Due tomorrow locally')).toBeInTheDocument()
    expect(section('Open').getByText('Tomorrow')).toBeInTheDocument()
  })

  it('sections move at local midnight without a new list', () => {
    // The day comes from useToday, which waits on a timer to the next local midnight.
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const tomorrow = todo({ id: 'a', text: 'Due at midnight', dueOn: '2026-12-01' })
    // Closed 00:30 Nov 24 local: in the last 7 days on Nov 30 (Nov 24 to 30), out of them on Dec 1.
    const oldDone = todo({ id: 'b', text: 'Closed a week ago', state: 'done', closedAt: '2026-11-24T08:30:00.000Z' })
    vi.setSystemTime(Date.UTC(2026, 11, 1, 7, 58)) // 23:58 local
    const p = props({ todos: [tomorrow, oldDone] })
    function WithToday() {
      return <ForYou {...p} today={useToday()} />
    }
    render(<WithToday />)
    expect(section('Open').getByText('Due at midnight')).toBeInTheDocument()
    expect(regions()).toContain('Done this week')

    act(() => {
      vi.advanceTimersByTime(3 * 60_000) // 00:01 local on Dec 1
    })
    expect(section('Due').getByText('Due at midnight')).toBeInTheDocument()
    expect(regions()).not.toContain('Done this week')
  })

  it('quick add saves on Enter with no model call', async () => {
    const p = props()
    render(<ForYou {...p} />)
    const input = screen.getByRole('textbox', { name: 'New todo' })
    fireEvent.change(input, { target: { value: '  Follow up with Elvex ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(p.onCreate).toHaveBeenCalledWith({ text: 'Follow up with Elvex', dueOn: null, goalId: null })
    await waitFor(() => expect(input).toHaveValue(''))
  })

  it('quick add carries an optional due date and goal', async () => {
    const p = props()
    render(<ForYou {...p} />)
    fireEvent.change(screen.getByLabelText('Due date'), { target: { value: '2026-12-03' } })
    fireEvent.click(screen.getByRole('button', { name: 'Goal: none' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Vale development' }))
    const input = screen.getByRole('textbox', { name: 'New todo' })
    fireEvent.change(input, { target: { value: 'Check the Vale dashboard on iOS' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(p.onCreate).toHaveBeenCalledWith({ text: 'Check the Vale dashboard on iOS', dueOn: '2026-12-03', goalId: 'vale' })
    // Saved: the date and goal reset for the next one.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Goal: none' })).toBeInTheDocument())
    expect(screen.getByLabelText('Due date')).toHaveValue('')
  })

  it('quick add ignores an empty line', () => {
    const p = props()
    render(<ForYou {...p} />)
    const input = screen.getByRole('textbox', { name: 'New todo' })
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(p.onCreate).not.toHaveBeenCalled()
  })

  it('quick add takes focus each time New todo asks for it, and spends each request', () => {
    // The shell clears the request once onFocused reports it spent; a later New todo sets it again.
    const onFocused = vi.fn()
    const { rerender } = render(<ForYou {...props({ focusQuickAdd: false, onFocused })} />)
    const input = screen.getByRole('textbox', { name: 'New todo' })
    expect(input).not.toHaveFocus()
    rerender(<ForYou {...props({ focusQuickAdd: true, onFocused })} />)
    expect(input).toHaveFocus()
    expect(onFocused).toHaveBeenCalledTimes(1)
    rerender(<ForYou {...props({ focusQuickAdd: false, onFocused })} />)
    input.blur()
    rerender(<ForYou {...props({ focusQuickAdd: true, onFocused })} />)
    expect(input).toHaveFocus()
    expect(onFocused).toHaveBeenCalledTimes(2)
  })

  it('arriving from New todo focuses quick add on mount', () => {
    const onFocused = vi.fn()
    render(<ForYou {...props({ focusQuickAdd: true, onFocused })} />)
    expect(screen.getByRole('textbox', { name: 'New todo' })).toHaveFocus()
    expect(onFocused).toHaveBeenCalledTimes(1)
  })

  it('typing on the tab goes to quick add', () => {
    // Keys reach the page once it has focus (a click on its blank space focuses it).
    render(<ForYou {...props({ todos: [openOne] })} />)
    const page = screen.getByRole('heading', { name: 'Tasks' }).parentElement!
    page.focus()
    fireEvent.keyDown(page, { key: 'f' })
    expect(screen.getByRole('textbox', { name: 'New todo' })).toHaveFocus()
  })

  it('on arrival the page takes focus, but not from a field being typed in or an open menu', () => {
    const view = render(<ForYou {...props()} />)
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Tasks' }).parentElement)
    view.unmount()

    const field = document.createElement('input')
    document.body.appendChild(field)
    field.focus()
    const again = render(<ForYou {...props()} />)
    expect(field).toHaveFocus()
    again.unmount()
    field.remove()

    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    menu.tabIndex = -1
    document.body.appendChild(menu)
    menu.focus()
    render(<ForYou {...props()} />)
    expect(menu).toHaveFocus()
    menu.remove()
  })

  it('typing in a field, on a button or with a modifier stays where it is', () => {
    render(<ForYou {...props({ todos: [openOne] })} />)
    const quick = screen.getByRole('textbox', { name: 'New todo' })
    const date = screen.getByLabelText('Due date')
    date.focus()
    fireEvent.keyDown(date, { key: 'f' })
    expect(date).toHaveFocus()
    const edit = screen.getByRole('button', { name: 'Edit Separate PR for the retry logic' })
    edit.focus()
    fireEvent.keyDown(edit, { key: 'f' })
    expect(edit).toHaveFocus()
    const page = screen.getByRole('heading', { name: 'Tasks' }).parentElement!
    page.focus()
    fireEvent.keyDown(page, { key: 'k', metaKey: true })
    fireEvent.keyDown(page, { key: 'Enter' })
    expect(page).toHaveFocus()
    expect(quick).not.toHaveFocus()
  })

  it('a session row shows its host mark and title and opens it', () => {
    const fromSession = todo({
      id: 's',
      text: 'Check the Vale dashboard on iOS',
      origin: 'session',
      source: { provider: 'claude', nativeRef: 'abc', title: 'Vale development', opens: true },
    })
    const p = props({ todos: [fromSession] })
    render(<ForYou {...p} />)
    const row = within(screen.getByRole('listitem', { name: 'Check the Vale dashboard on iOS' }))
    const open = row.getByRole('button', { name: 'Open Vale development' })
    expect(open.querySelector('svg')).not.toBeNull()
    expect(row.getByText('Anthropic')).toBeInTheDocument()
    fireEvent.click(open)
    expect(p.onOpenSource).toHaveBeenCalledWith('s')
  })

  it('a source with no open target shows plain text', () => {
    const terminal = todo({
      id: 't',
      text: 'Rerun the migration',
      origin: 'session',
      source: { provider: 'codex', nativeRef: 'r', title: 'Terminal session', opens: false },
    })
    const manual = todo({ id: 'm', text: 'Call the vendor' })
    render(<ForYou {...props({ todos: [terminal, manual] })} />)
    const row = within(screen.getByRole('listitem', { name: 'Rerun the migration' }))
    expect(row.getByText('Terminal session')).toBeInTheDocument()
    expect(row.queryByRole('button', { name: /Open/ })).not.toBeInTheDocument()
    // A follow-up Chad added names no source: its due date takes that slot (Chad, 2026-11-30).
    const manualRow = within(screen.getByRole('listitem', { name: 'Call the vendor' }))
    expect(manualRow.queryByText('your own')).not.toBeInTheDocument()
    expect(manualRow.getByRole('button', { name: 'Add a due date to Call the vendor' })).toBeInTheDocument()
  })

  it('a todo linked to a goal shows its glyph, named', () => {
    render(<ForYou {...props({ todos: [todo({ id: 'g', text: 'Ship it', goalId: 'vale' })] })} />)
    expect(within(screen.getByRole('listitem', { name: 'Ship it' })).getByLabelText('Goal: Vale development')).toBeInTheDocument()
  })

  it('a Tasks change shows "by Tasks" and undo calls onUndo(eventId)', () => {
    const byForYou = todo({ id: 'f', text: 'Separate PR for the retry logic', createdBy: 'for_you', lastEvent: { id: 'ev-7', by: 'for_you', kind: 'added' } })
    const mine = todo({ id: 'c', text: 'Mine', lastEvent: { id: 'ev-8', by: 'chad', kind: 'added' } })
    const p = props({ todos: [byForYou, mine] })
    render(<ForYou {...p} />)
    const row = within(screen.getByRole('listitem', { name: 'Separate PR for the retry logic' }))
    expect(row.getByText('by Tasks')).toBeInTheDocument()
    fireEvent.click(row.getByRole('button', { name: 'Undo' }))
    expect(p.onUndo).toHaveBeenCalledWith('ev-7')
    const own = within(screen.getByRole('listitem', { name: 'Mine' }))
    expect(own.queryByText('by Tasks')).not.toBeInTheDocument()
    expect(own.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })

  it('checking a row closes it; reopening from Done this week works', () => {
    const p = props({ todos: [openOne, doneOne] })
    render(<ForYou {...p} />)
    fireEvent.click(section('Open').getByRole('button', { name: 'Close Separate PR for the retry logic' }))
    expect(p.onClose).toHaveBeenCalledWith('open')

    fireEvent.click(section('Done this week').getByRole('button', { name: /Done this week/ }))
    const reopen = section('Done this week').getByRole('button', { name: 'Reopen Send the board deck' })
    expect(reopen).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(reopen)
    expect(p.onReopen).toHaveBeenCalledWith('done')
  })

  it('editing text in place saves on Enter and cancels on Escape', () => {
    const p = props({ todos: [openOne] })
    render(<ForYou {...p} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit Separate PR for the retry logic' }))
    let input = screen.getByRole('textbox', { name: 'Todo text' })
    fireEvent.change(input, { target: { value: 'Separate PR for retries' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Todo text' })).not.toBeInTheDocument()
    expect(p.onUpdate).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Edit Separate PR for the retry logic' }))
    input = screen.getByRole('textbox', { name: 'Todo text' })
    fireEvent.change(input, { target: { value: ' Separate PR for retries ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(p.onUpdate).toHaveBeenCalledWith('open', { text: 'Separate PR for retries' })
  })

  it('a row sets, changes and clears its due date in place of "your own"', () => {
    const p = props({ todos: [openOne, dueToday] })
    render(<ForYou {...p} />)
    expect(screen.queryByText('your own')).not.toBeInTheDocument()

    // No date yet: a quiet control names what it does.
    fireEvent.click(screen.getByRole('button', { name: 'Add a due date to Separate PR for the retry logic' }))
    fireEvent.change(screen.getByLabelText('Due date for Separate PR for the retry logic'), { target: { value: '2026-12-03' } })
    expect(p.onUpdate).toHaveBeenCalledWith('open', { dueOn: '2026-12-03' })

    // A date shows as its label and changes from there; clearing it removes the date.
    const due = screen.getByRole('button', { name: 'Change the due date of Follow up with Elvex' })
    expect(due).toHaveTextContent('Today')
    fireEvent.change(screen.getByLabelText('Due date for Follow up with Elvex'), { target: { value: '' } })
    expect(p.onUpdate).toHaveBeenCalledWith('due', { dueOn: null })

    // Its tooltip says what a click does.
    fireEvent.mouseEnter(due.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Change the due date')
  })

  it('a closed row shows its date as text with no control', () => {
    const closed = todo({ id: 'c', text: 'Send the deck', state: 'done', dueOn: '2026-11-30', closedAt: '2026-11-30T10:00:00.000Z', closedBy: 'chad' })
    render(<ForYou {...props({ todos: [closed] })} />)
    fireEvent.click(screen.getByRole('button', { name: /Done this week/ }))
    expect(screen.queryByRole('button', { name: /due date/ })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Due date for Send the deck')).not.toBeInTheDocument()
  })

  it('Undo and Dismiss are quiet ghost buttons with no fill; Accept stays secondary', () => {
    const byForYou = todo({ id: 'f', text: 'From Tasks', lastEvent: { id: 'ev-1', by: 'for_you', kind: 'added' } })
    render(<ForYou {...props({ todos: [byForYou], suggestions: [pending] })} />)
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('data-hierarchy', 'ghost')
    expect(section('Suggested').getByRole('button', { name: 'Dismiss' })).toHaveAttribute('data-hierarchy', 'ghost')
    expect(section('Suggested').getByRole('button', { name: 'Accept' })).toHaveAttribute('data-hierarchy', 'secondary')
  })

  it('the check stays enabled while its close is in flight, and a second click is refused', async () => {
    let settle!: () => void
    const p = props({ todos: [openOne], onClose: vi.fn(() => new Promise<void>((r) => (settle = r))) })
    render(<ForYou {...p} />)
    const check = screen.getByRole('button', { name: 'Close Separate PR for the retry logic' })
    fireEvent.click(check)
    expect(check).toBeEnabled()
    fireEvent.click(check)
    expect(p.onClose).toHaveBeenCalledTimes(1)
    await act(async () => settle())
  })

  it('quick add keeps its fields enabled and focused while a save is in flight, and saves once', async () => {
    let settle!: () => void
    const p = props({ onCreate: vi.fn(() => new Promise<void>((r) => (settle = r))) })
    render(<ForYou {...p} />)
    const input = screen.getByRole('textbox', { name: 'New todo' })
    input.focus()
    fireEvent.change(input, { target: { value: 'Call the vendor' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input).toBeEnabled()
    expect(input).toHaveFocus()
    expect(screen.getByLabelText('Due date')).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Goal: none' })).toBeEnabled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(p.onCreate).toHaveBeenCalledTimes(1)
    await act(async () => settle())
    expect(input).toHaveValue('')
  })

  it('the Suggested text is not a tooltip wrapper: only the check sits in one, sized to the check', () => {
    const byForYou = todo({ id: 'f', text: 'From Tasks' })
    render(<ForYou {...props({ todos: [byForYou], suggestions: [pending] })} />)
    const suggestionText = section('Suggested').getByText(/Close "/)
    expect(suggestionText).not.toHaveClass(tooltipStyles.trigger)
    const wrapper = screen.getByRole('button', { name: 'Close From Tasks' }).parentElement
    expect(wrapper).toHaveClass(tooltipStyles.trigger)
    expect(wrapper).not.toHaveClass(tooltipStyles.fill)
  })

  it('an action that fails shows its error on the row', async () => {
    const p = props({ todos: [openOne], onClose: vi.fn(async () => Promise.reject(new Error('The store is locked'))) })
    render(<ForYou {...p} />)
    fireEvent.click(screen.getByRole('button', { name: 'Close Separate PR for the retry logic' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The store is locked')
  })
  it('the More menu on an open row lists Dismiss and Delete; Dismiss calls onDismissTodo(id)', async () => {
    const p = props({ todos: [openOne] })
    render(<ForYou {...p} />)
    const more = screen.getByRole('button', { name: 'More actions for Separate PR for the retry logic' })
    expect(more).toHaveAttribute('data-hierarchy', 'ghost')
    expect(more).toHaveAttribute('aria-haspopup', 'menu')
    fireEvent.mouseEnter(more.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('More')
    fireEvent.click(more)
    const menu = screen.getByRole('menu', { name: 'Actions for Separate PR for the retry logic' })
    expect(within(menu).getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Dismiss', 'Delete'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Dismiss' }))
    expect(p.onDismissTodo).toHaveBeenCalledWith('open')
    expect(p.onDeleteTodo).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    await act(async () => {})
  })

  it('a done row in Done this week offers only Delete', () => {
    render(<ForYou {...props({ todos: [doneOne] })} />)
    fireEvent.click(screen.getByRole('button', { name: /Done this week/ }))
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Send the board deck' }))
    const menu = screen.getByRole('menu', { name: 'Actions for Send the board deck' })
    expect(within(menu).getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Delete'])
  })

  it('a dismissed row shows "dismissed" and its menu offers only Delete', () => {
    const dismissed = todo({ id: 'x', text: 'Not needed', state: 'dismissed', closedAt: '2026-11-30T10:00:00.000Z', closedBy: 'chad' })
    render(<ForYou {...props({ todos: [dismissed] })} />)
    fireEvent.click(screen.getByRole('button', { name: /Done this week/ }))
    const row = within(screen.getByRole('listitem', { name: 'Not needed' }))
    expect(row.getByText('dismissed')).toBeInTheDocument()
    fireEvent.click(row.getByRole('button', { name: 'More actions for Not needed' }))
    expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Delete'])
  })

  it('right-clicking a row opens the same menu at the pointer', () => {
    const p = props({ todos: [openOne] })
    render(<ForYou {...p} />)
    fireEvent.contextMenu(screen.getByRole('listitem', { name: 'Separate PR for the retry logic' }), { clientX: 120, clientY: 80 })
    const menu = screen.getByRole('menu', { name: 'Actions for Separate PR for the retry logic' })
    expect(within(menu).getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Dismiss', 'Delete'])
    // The positioned anchor around the menu sits at the pointer.
    let anchor: HTMLElement | null = menu
    while (anchor && !anchor.style.left) anchor = anchor.parentElement
    expect(anchor?.style.left).toBe('120px')
    expect(anchor?.style.top).toBe('80px')
    // Escape closes it; a right-click in the text editor keeps the native menu.
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit Separate PR for the retry logic' }))
    fireEvent.contextMenu(screen.getByRole('textbox', { name: 'Todo text' }))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('Delete calls onDeleteTodo(id), shows a line with Undo that calls onUndo with the returned event id', async () => {
    const p = props({ todos: [openOne] })
    render(<ForYou {...p} />)
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Separate PR for the retry logic' }))
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' })))
    expect(p.onDeleteTodo).toHaveBeenCalledWith('open')
    const line = screen.getByRole('status')
    expect(line).toHaveTextContent('Deleted "Separate PR for the retry logic".')
    const undo = within(line).getByRole('button', { name: 'Undo' })
    expect(undo).toHaveAttribute('data-hierarchy', 'ghost')
    await act(async () => fireEvent.click(undo))
    expect(p.onUndo).toHaveBeenCalledWith('ev-del')
    expect(screen.queryByText(/Deleted "/)).not.toBeInTheDocument()
  })

  it('the deleted line goes away after 8 seconds and a second delete replaces it', async () => {
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(NOW)
    const ids = ['ev-a', 'ev-b']
    const p = props({ todos: [openOne, dueToday], onDeleteTodo: vi.fn(async () => ids.shift()!) })
    render(<ForYou {...p} />)
    const remove = async (text: string) => {
      fireEvent.click(screen.getByRole('button', { name: `More actions for ${text}` }))
      await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' })))
    }
    await remove('Separate PR for the retry logic')
    expect(screen.getByRole('status')).toHaveTextContent('Deleted "Separate PR for the retry logic".')
    act(() => vi.advanceTimersByTime(5000))
    await remove('Follow up with Elvex')
    expect(screen.getAllByRole('status')).toHaveLength(1)
    expect(screen.getByRole('status')).toHaveTextContent('Deleted "Follow up with Elvex".')
    // The replacement gets its own 8 seconds.
    act(() => vi.advanceTimersByTime(7999))
    expect(screen.getByRole('status')).toHaveTextContent('Deleted "Follow up with Elvex".')
    act(() => vi.advanceTimersByTime(1))
    expect(screen.queryByText(/Deleted "/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
    expect(p.onUndo).not.toHaveBeenCalled()
  })

  it('a dismiss or delete that fails shows its error on the row', async () => {
    const p = props({
      todos: [openOne, dueToday],
      onDismissTodo: vi.fn(async () => Promise.reject(new Error('Dismiss failed'))),
      onDeleteTodo: vi.fn(async () => Promise.reject(new Error('Delete failed'))),
    })
    render(<ForYou {...p} />)
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Separate PR for the retry logic' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Dismiss' }))
    const open = within(screen.getByRole('listitem', { name: 'Separate PR for the retry logic' }))
    expect(await open.findByRole('alert')).toHaveTextContent('Dismiss failed')
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Follow up with Elvex' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    const due = within(screen.getByRole('listitem', { name: 'Follow up with Elvex' }))
    expect(await due.findByRole('alert')).toHaveTextContent('Delete failed')
    expect(screen.queryByText(/Deleted "/)).not.toBeInTheDocument()
  })

  it('Tell Tasks sends, shows the reply above the box, and clears on the next message', async () => {
    let second!: (v: { reply: string | null }) => void
    const onTell = vi
      .fn<ForYouProps['onTell']>()
      .mockResolvedValueOnce({ reply: 'Added a follow-up for the Elvex call.' })
      .mockImplementationOnce(() => new Promise((r) => (second = r)))
    render(<ForYou {...props({ todos: [openOne, doneOne], onTell })} />)
    const box = screen.getByRole('textbox', { name: 'Tell Tasks' })
    // The box sits at the bottom of the tab, after every section.
    const sections = screen.getAllByRole('region')
    expect(sections.at(-1)!.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.change(box, { target: { value: 'remind me to call Elvex Thursday' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onTell).toHaveBeenCalledWith('remind me to call Elvex Thursday')
    const reply = await screen.findByText('Added a follow-up for the Elvex call.')
    expect(box).toHaveValue('')
    expect(reply.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // The next message clears the last reply at once, before its own reply arrives.
    fireEvent.change(box, { target: { value: 'never mind' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onTell).toHaveBeenLastCalledWith('never mind')
    expect(screen.queryByText('Added a follow-up for the Elvex call.')).not.toBeInTheDocument()
    await act(async () => second({ reply: 'Removed it.' }))
    expect(screen.getByText('Removed it.')).toBeInTheDocument()
  })

  it('Tell Tasks acknowledges a message the session answered with no reply line', async () => {
    const onTell = vi.fn<ForYouProps['onTell']>().mockResolvedValueOnce({ reply: null })
    render(<ForYou {...props({ onTell })} />)
    const box = screen.getByRole('textbox', { name: 'Tell Tasks' })
    fireEvent.change(box, { target: { value: 'move the Elvex call to Friday' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByRole('status')).toHaveTextContent('Sent.')
    expect(box).toHaveValue('')
  })

  it('Tell Tasks ignores an empty line and shows a failure in place of the reply', async () => {
    const onTell = vi.fn<ForYouProps['onTell']>().mockRejectedValueOnce(new Error('Tasks is off'))
    render(<ForYou {...props({ onTell })} />)
    const box = screen.getByRole('textbox', { name: 'Tell Tasks' })
    fireEvent.change(box, { target: { value: '   ' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onTell).not.toHaveBeenCalled()
    fireEvent.change(box, { target: { value: 'close the Elvex one' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Tasks is off')
    // A failed message stays in the box, so it can be sent again.
    expect(box).toHaveValue('close the Elvex one')
  })

  it('a paused runner shows its reason and Retry calls resume', () => {
    const p = props({ todos: [openOne], paused: 'the reply was not one JSON object' })
    const { rerender } = render(<ForYou {...p} />)
    expect(screen.getByText('Tasks is paused: the reply was not one JSON object.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(p.onResume).toHaveBeenCalledTimes(1)
    rerender(<ForYou {...p} paused={null} />)
    expect(screen.queryByText(/Tasks is paused/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })
})
