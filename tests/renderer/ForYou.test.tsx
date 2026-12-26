import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ForYou } from '../../src/renderer/foryou/ForYou'
import type { ForYouProps } from '../../src/renderer/foryou/ForYou'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { usePendingReminders } from '../../src/renderer/links/usePendingReminders'
import { useToday } from '../../src/renderer/state/useToday'
import { todayLocal } from '../../src/shared/dates'
import { startingChoice } from '../../src/shared/models'
import * as taskLists from '../../src/shared/todos'
import { GROUP_NEEDS_HOUSEKEEPING } from '../../src/shared/todos'
import type { GroupSimilarResult, TaskGroup, TodoSuggestion } from '../../src/shared/types'
import { broadcasts, dt, todo } from './helpers'
import tooltipStyles from '../../src/design-system/HoverTooltip.module.css'
import { tooltipOf } from './tooltip'
import { deferred } from '../deferred'
import boardStyles from '../../src/renderer/board/Board.module.css'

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

const taskGroup = (over: Partial<TaskGroup> & Pick<TaskGroup, 'id' | 'name'>): TaskGroup => ({
  folder: null,
  extraFolders: [],
  createdBy: 'chad',
  createdAt: '2026-11-30T10:00:00.000Z',
  boardGroupId: null,
  openCount: 1,
  kind: 'yours',
  sentCount: 0,
  ...over,
})

function props(over: Partial<ForYouProps> = {}): ForYouProps {
  return {
    todos: [],
    counts: taskLists.openTaskCounts(over.todos ?? [], over.today ?? todayLocal()),
    suggestions: [],
    // The shell passes useToday(); here the local day of the faked clock and zone.
    today: todayLocal(),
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
    taskGroups: [],
    passRate: { ready: 0, screened: 0 },
    onCreateGroup: vi.fn(async (name: string) => taskGroup({ id: 'g-new', name })),
    onRenameGroup: vi.fn(async () => undefined),
    onSetGroupFolder: vi.fn(async () => undefined),
    onSetGroupExtraFolders: vi.fn(async (_id: string, folders: string[]) => folders),
    extraFolderDefaults: vi.fn(async () => []),
    onReloadGroups: vi.fn(async () => undefined),
    onSetExtraFolderDefaults: vi.fn(async (folders: string[]) => folders),
    onDissolveGroup: vi.fn(async () => 'batch-dissolve'),
    onMove: vi.fn(async () => undefined),
    onGroupSimilar: vi.fn(async () => ({ batchId: null, created: 0, joined: 0, considered: 0, total: 0 })),
    onUndoBatch: vi.fn(async () => undefined),
    onScreen: vi.fn(async () => ({})),
    onPreviewSend: vi.fn(async () => ({ rows: [], groupFolderGone: false })),
    onSend: vi.fn(async () => ({ started: [], failed: [], boardGroupId: null })),
    sendChoice: startingChoice('claude'),
    readPermission: vi.fn(async () => 'auto' as const),
    readFolder: vi.fn(async () => null),
    folders: vi.fn(async () => ['/Users/example/github/orbit']),
    chooseFolder: vi.fn(async () => null),
    runTitle: vi.fn(() => null),
    onOpenRun: vi.fn(),
    onStartTask: vi.fn(),
    onOpenOnHome: vi.fn(),
    ...over,
  }
}

const regions = () => screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))
/** The page itself: the element around the title that takes focus (tabIndex -1). */
const tasksPage = () => screen.getByRole('heading', { name: 'Tasks' }).closest<HTMLElement>('[tabindex="-1"]')!
const section = (name: string) => within(screen.getByRole('region', { name }))

const dueToday = todo({ id: 'due', text: 'Follow up with Northwind', dueOn: '2026-11-30' })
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
    expect(section('Due').getByText('Follow up with Northwind')).toBeInTheDocument()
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
    fireEvent.change(input, { target: { value: '  Follow up with Northwind ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(p.onCreate).toHaveBeenCalledWith({ text: 'Follow up with Northwind', dueOn: null })
    await waitFor(() => expect(input).toHaveValue(''))
  })

  it('quick add carries an optional due date', async () => {
    const p = props()
    render(<ForYou {...p} />)
    fireEvent.change(screen.getByLabelText('Due date'), { target: { value: '2026-12-03' } })
    const input = screen.getByRole('textbox', { name: 'New todo' })
    fireEvent.change(input, { target: { value: 'Check the Harbor dashboard on iOS' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(p.onCreate).toHaveBeenCalledWith({ text: 'Check the Harbor dashboard on iOS', dueOn: '2026-12-03' })
    // Saved: the date resets for the next one.
    await waitFor(() => expect(input).toHaveValue(''))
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

  it('typing on the tab goes to quick add', () => {
    // Keys reach the page once it has focus (a click on its blank space focuses it).
    render(<ForYou {...props({ todos: [openOne] })} />)
    const page = tasksPage()
    page.focus()
    fireEvent.keyDown(page, { key: 'f' })
    expect(screen.getByRole('textbox', { name: 'New todo' })).toHaveFocus()
  })

  it('on arrival the page takes focus, but not from a field being typed in or an open menu', () => {
    const view = render(<ForYou {...props()} />)
    expect(document.activeElement).toBe(tasksPage())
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
    const page = tasksPage()
    page.focus()
    fireEvent.keyDown(page, { key: 'k', metaKey: true })
    fireEvent.keyDown(page, { key: 'Enter' })
    expect(page).toHaveFocus()
    expect(quick).not.toHaveFocus()
  })

  it('a session row shows its host mark and title and opens it', () => {
    const fromSession = todo({
      id: 's',
      text: 'Check the Harbor dashboard on iOS',
      origin: 'session',
      source: { provider: 'claude', nativeRef: 'abc', title: 'Harbor development', runId: null, opens: true },
    })
    const p = props({ todos: [fromSession] })
    render(<ForYou {...p} />)
    const row = within(screen.getByRole('listitem', { name: 'Check the Harbor dashboard on iOS' }))
    const open = row.getByRole('button', { name: 'Open Harbor development' })
    expect(open.querySelector('svg')).not.toBeNull()
    expect(row.getByText('Anthropic')).toBeInTheDocument()
    fireEvent.click(open)
    expect(p.onOpenSource).toHaveBeenCalledWith('s')
  })

  it('a source session Orbit ran (and still lists) opens its thread in Orbit, titled as Orbit shows it', () => {
    const fromRun = todo({
      id: 'o',
      text: 'Bring backlog tickets to the 1:1',
      origin: 'session',
      source: { provider: 'codex', nativeRef: 'thread-1', title: null, runId: 'run-7', opens: true },
    })
    const p = props({ todos: [fromRun], runTitle: vi.fn((id: string) => (id === 'run-7' ? 'Review leadership 3Ps' : null)) })
    render(<ForYou {...p} />)
    const row = within(screen.getByRole('listitem', { name: 'Bring backlog tickets to the 1:1' }))
    const open = row.getByRole('button', { name: 'Open Review leadership 3Ps' })
    expect(tooltipOf(open)).toBe('Open session')
    expect(row.queryByText('Codex session')).not.toBeInTheDocument()
    fireEvent.click(open)
    expect(p.onOpenRun).toHaveBeenCalledWith('run-7')
    expect(p.onOpenSource).not.toHaveBeenCalled()
  })

  it('a source run Orbit no longer lists falls back to opening the session in its app', () => {
    const fromGoneRun = todo({
      id: 'g',
      text: 'Check the deploy',
      origin: 'session',
      source: { provider: 'codex', nativeRef: 'thread-2', title: null, runId: 'run-gone', opens: true },
    })
    const p = props({ todos: [fromGoneRun] })
    render(<ForYou {...p} />)
    const open = within(screen.getByRole('listitem', { name: 'Check the deploy' })).getByRole('button', { name: 'Open Codex session' })
    expect(tooltipOf(open)).toBe('Open in its app')
    fireEvent.click(open)
    expect(p.onOpenSource).toHaveBeenCalledWith('g')
    expect(p.onOpenRun).not.toHaveBeenCalled()
  })

  it("an open task's play button hands its text to the prompt box; a closed task has none", () => {
    const p = props({ todos: [openOne, doneOne] })
    render(<ForYou {...p} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start a session on Separate PR for the retry logic' }))
    expect(p.onStartTask).toHaveBeenCalledWith('Separate PR for the retry logic')
    expect(screen.queryByRole('button', { name: 'Start a session on Send the board deck' })).not.toBeInTheDocument()
  })

  it('a source with no open target shows plain text', () => {
    const terminal = todo({
      id: 't',
      text: 'Rerun the migration',
      origin: 'session',
      source: { provider: 'codex', nativeRef: 'r', title: 'Terminal session', runId: null, opens: false },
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
    const due = screen.getByRole('button', { name: 'Change the due date of Follow up with Northwind' })
    expect(due).toHaveTextContent('Today')
    fireEvent.change(screen.getByLabelText('Due date for Follow up with Northwind'), { target: { value: '' } })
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
  it('the More menu on an open row lists Move to, the other kinds, Dismiss and Delete; Dismiss calls onDismissTodo(id)', async () => {
    const p = props({ todos: [openOne] })
    render(<ForYou {...p} />)
    const more = screen.getByRole('button', { name: 'More actions for Separate PR for the retry logic' })
    expect(more).toHaveAttribute('data-hierarchy', 'ghost')
    expect(more).toHaveAttribute('aria-haspopup', 'menu')
    fireEvent.mouseEnter(more.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('More')
    fireEvent.click(more)
    const menu = screen.getByRole('menu', { name: 'Actions for Separate PR for the retry logic' })
    expect(within(menu).getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Move to', 'Move to Agent backlog', 'Move to Checks', 'Dismiss', 'Delete'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Dismiss' }))
    expect(p.onDismissTodo).toHaveBeenCalledWith('open')
    expect(p.onDeleteTodo).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    await act(async () => {})
  })

  it('an open Auto row has an X beside its check that dismisses it; a Manual row has none', async () => {
    const auto = todo({ id: 'auto', text: 'Rerun the flaky suite', origin: 'session' })
    const manual = todo({ id: 'manual', text: 'Call the vendor' })
    const p = props({ todos: [auto, manual] })
    render(<ForYou {...p} />)
    const row = within(screen.getByRole('listitem', { name: 'Rerun the flaky suite' }))
    const x = row.getByRole('button', { name: 'Dismiss Rerun the flaky suite' })
    expect(x).toHaveAttribute('data-hierarchy', 'ghost')
    // It sits right after the check, before the text.
    expect(row.getByRole('button', { name: 'Close Rerun the flaky suite' }).compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(x.compareDocumentPosition(row.getByRole('button', { name: 'Edit Rerun the flaky suite' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.mouseEnter(x.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Dismiss')
    fireEvent.click(x)
    await act(async () => {})
    expect(p.onDismissTodo).toHaveBeenCalledWith('auto')
    expect(p.onClose).not.toHaveBeenCalled()
    expect(within(screen.getByRole('listitem', { name: 'Call the vendor' })).queryByRole('button', { name: /^Dismiss/ })).toBeNull()
  })

  it("an Auto row's X is disabled while the row's close is in flight", async () => {
    let finish = () => {}
    const onClose = vi.fn(() => new Promise<undefined>((r) => (finish = () => r(undefined))))
    render(<ForYou {...props({ todos: [todo({ id: 'auto', text: 'Rerun the flaky suite', origin: 'session' })], onClose })} />)
    const x = screen.getByRole('button', { name: 'Dismiss Rerun the flaky suite' })
    expect(x).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Close Rerun the flaky suite' }))
    expect(x).toBeDisabled()
    await act(async () => finish())
    expect(x).toBeEnabled()
  })

  it('a done or dismissed Auto row has no X', () => {
    const closed = { origin: 'session', closedAt: '2026-11-30T10:00:00.000Z', closedBy: 'chad' } as const
    const done = todo({ ...closed, id: 'c', text: 'Old auto', state: 'done' })
    const dismissed = todo({ ...closed, id: 'd', text: 'Ignored auto', state: 'dismissed' })
    render(<ForYou {...props({ todos: [done, dismissed] })} />)
    fireEvent.click(screen.getByRole('button', { name: /Done this week/ }))
    for (const name of ['Old auto', 'Ignored auto']) {
      expect(within(screen.getByRole('listitem', { name })).queryByRole('button', { name: /^Dismiss/ })).toBeNull()
    }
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
    expect(within(menu).getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Move to', 'Move to Agent backlog', 'Move to Checks', 'Dismiss', 'Delete'])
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
    await remove('Follow up with Northwind')
    expect(screen.getAllByRole('status')).toHaveLength(1)
    expect(screen.getByRole('status')).toHaveTextContent('Deleted "Follow up with Northwind".')
    // The replacement gets its own 8 seconds.
    act(() => vi.advanceTimersByTime(7999))
    expect(screen.getByRole('status')).toHaveTextContent('Deleted "Follow up with Northwind".')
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
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Follow up with Northwind' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    const due = within(screen.getByRole('listitem', { name: 'Follow up with Northwind' }))
    expect(await due.findByRole('alert')).toHaveTextContent('Delete failed')
    expect(screen.queryByText(/Deleted "/)).not.toBeInTheDocument()
  })

  /** Tell Tasks' box: the shared composer, in its group at the bottom of the tab. */
  const tellBox = () => within(screen.getByRole('group', { name: 'Tell Tasks' })).getByRole('combobox', { name: 'Tell Tasks' })

  it('Tell Tasks is the shared composer: it sends, shows the reply above the box, and clears on the next message', async () => {
    let second!: (v: { reply: string | null }) => void
    const onTell = vi
      .fn<ForYouProps['onTell']>()
      .mockResolvedValueOnce({ reply: 'Added a follow-up for the Northwind call.' })
      .mockImplementationOnce(() => new Promise((r) => (second = r)))
    render(<ForYou {...props({ todos: [openOne, doneOne], onTell })} />)
    // No one-line box of its own any more.
    expect(screen.queryByRole('textbox', { name: 'Tell Tasks' })).not.toBeInTheDocument()
    const box = tellBox()
    expect(box).toHaveAttribute('placeholder', 'Tell Tasks...')
    // The box sits at the bottom of the tab, after every section.
    const sections = screen.getAllByRole('region')
    expect(sections.at(-1)!.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.change(box, { target: { value: 'remind me to call Northwind Thursday' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onTell).toHaveBeenCalledWith('remind me to call Northwind Thursday', [])
    const reply = await screen.findByText('Added a follow-up for the Northwind call.')
    await waitFor(() => expect(box).toHaveValue(''))
    expect(reply.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // The next message clears the last reply at once, before its own reply arrives, and says Tasks is reading it.
    fireEvent.change(box, { target: { value: 'never mind' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onTell).toHaveBeenLastCalledWith('never mind', [])
    expect(screen.queryByText('Added a follow-up for the Northwind call.')).not.toBeInTheDocument()
    expect(await screen.findByText('Tasks is reading it')).toBeInTheDocument()
    await act(async () => second({ reply: 'Removed it.' }))
    expect(screen.getByText('Removed it.')).toBeInTheDocument()
    expect(screen.queryByText('Tasks is reading it')).not.toBeInTheDocument()
  })

  it('Tell Tasks acknowledges a message the session answered with no reply line', async () => {
    const onTell = vi.fn<ForYouProps['onTell']>().mockResolvedValueOnce({ reply: null })
    render(<ForYou {...props({ onTell })} />)
    const box = tellBox()
    fireEvent.change(box, { target: { value: 'move the Northwind call to Friday' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByRole('status')).toHaveTextContent('Sent.')
    await waitFor(() => expect(box).toHaveValue(''))
  })

  it('Tell Tasks ignores an empty line and shows a failure, keeping the text', async () => {
    const onTell = vi.fn<ForYouProps['onTell']>().mockRejectedValueOnce(new Error('Tasks is off'))
    render(<ForYou {...props({ onTell })} />)
    const box = tellBox()
    fireEvent.change(box, { target: { value: '   ' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onTell).not.toHaveBeenCalled()
    fireEvent.change(box, { target: { value: 'close the Northwind one' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Tasks is off')
    // A failed message stays in the box, so it can be sent again.
    expect(box).toHaveValue('close the Northwind one')
  })

  it("Tell Tasks' folder chips are the Tasks default extra folders: read once, and saved as they change", async () => {
    const extraFolderDefaults = vi.fn(async () => ['/Users/example/github/site'])
    // Main keeps the folder as its real path.
    const onSetExtraFolderDefaults = vi.fn(async (folders: string[]) => folders.map((f) => (f === '/Users/example/github/orbit' ? '/Volumes/user/orbit' : f)))
    render(<ForYou {...props({ extraFolderDefaults, onSetExtraFolderDefaults })} />)
    const tell = within(screen.getByRole('group', { name: 'Tell Tasks' }))
    const chips = () => within(tell.getByRole('list', { name: 'Extra folders' })).getAllByRole('listitem')
    await waitFor(() => expect(chips().map((c) => c.getAttribute('title'))).toEqual(['/Users/example/github/site']))
    expect(extraFolderDefaults).toHaveBeenCalledTimes(1)
    fireEvent.click(tell.getByRole('button', { name: 'Add (Tell Tasks)' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add folder' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'orbit' }))
    await waitFor(() => expect(onSetExtraFolderDefaults).toHaveBeenCalledWith(['/Users/example/github/site', '/Users/example/github/orbit']))
    await waitFor(() => expect(chips().map((c) => c.getAttribute('title'))).toEqual(['/Users/example/github/site', '/Volumes/user/orbit']))
    fireEvent.click(tell.getByRole('button', { name: 'Remove folder site' }))
    await waitFor(() => expect(onSetExtraFolderDefaults).toHaveBeenLastCalledWith(['/Volumes/user/orbit']))
    await waitFor(() => expect(chips()).toHaveLength(1))
  })

  /** Opens Tell Tasks' + menu and returns its Add folder row. */
  const addFolderRow = () => {
    fireEvent.click(within(screen.getByRole('group', { name: 'Tell Tasks' })).getByRole('button', { name: 'Add (Tell Tasks)' }))
    return screen.getByRole('menuitem', { name: 'Add folder' })
  }

  it("Tell Tasks' folders cannot change until the saved defaults are read, so no save drops them", async () => {
    const read = deferred<string[]>()
    const onSetExtraFolderDefaults = vi.fn(async (folders: string[]) => folders)
    render(<ForYou {...props({ extraFolderDefaults: () => read.promise, onSetExtraFolderDefaults })} />)
    expect(addFolderRow()).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add folder' }))
    expect(screen.queryByRole('menu', { name: 'Add folder' })).not.toBeInTheDocument()
    await act(async () => read.resolve(['/Users/example/github/site']))
    expect(screen.getByRole('menuitem', { name: 'Add folder' })).not.toHaveAttribute('aria-disabled')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add folder' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'orbit' }))
    // The saved one is kept: the list saved is the read one plus the new one.
    await waitFor(() => expect(onSetExtraFolderDefaults).toHaveBeenCalledWith(['/Users/example/github/site', '/Users/example/github/orbit']))
  })

  it('Tell Tasks says so when the Tasks default extra folders cannot be read, and Retry reads them again', async () => {
    const extraFolderDefaults = vi
      .fn<() => Promise<string[]>>()
      .mockRejectedValueOnce(new Error('The saved Tasks extra folders could not be read'))
      .mockResolvedValueOnce(['/Users/example/github/site'])
    const onSetExtraFolderDefaults = vi.fn(async (folders: string[]) => folders)
    render(<ForYou {...props({ extraFolderDefaults, onSetExtraFolderDefaults })} />)
    const tell = within(screen.getByRole('group', { name: 'Tell Tasks' }))
    const alert = await tell.findByRole('alert')
    expect(alert).toHaveTextContent('Could not read the default extra folders: The saved Tasks extra folders could not be read')
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(within(tell.getByRole('list', { name: 'Extra folders' })).getAllByRole('listitem').map((c) => c.getAttribute('title'))).toEqual(['/Users/example/github/site']))
    expect(tell.queryByRole('alert')).not.toBeInTheDocument()
    expect(extraFolderDefaults).toHaveBeenCalledTimes(2)
    expect(onSetExtraFolderDefaults).not.toHaveBeenCalled()
  })

  it('after a failed read Tell Tasks can set a new list: the first save is exactly what Chad picked and ends the error', async () => {
    const extraFolderDefaults = vi.fn(async (): Promise<string[]> => {
      throw new Error('The saved Tasks extra folders could not be read')
    })
    const onSetExtraFolderDefaults = vi.fn(async (folders: string[]) => folders)
    render(<ForYou {...props({ extraFolderDefaults, onSetExtraFolderDefaults })} />)
    const tell = within(screen.getByRole('group', { name: 'Tell Tasks' }))
    expect(await tell.findByRole('alert')).toHaveTextContent('Could not read the default extra folders')
    // The error stays on screen until he acts: no list is made up meanwhile.
    expect(tell.queryByRole('list', { name: 'Extra folders' })).not.toBeInTheDocument()
    expect(addFolderRow()).not.toHaveAttribute('aria-disabled')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add folder' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'orbit' }))
    await waitFor(() => expect(onSetExtraFolderDefaults).toHaveBeenCalledWith(['/Users/example/github/orbit']))
    expect(onSetExtraFolderDefaults).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(tell.queryByRole('alert')).not.toBeInTheDocument())
    expect(within(tell.getByRole('list', { name: 'Extra folders' })).getAllByRole('listitem').map((c) => c.getAttribute('title'))).toEqual(['/Users/example/github/orbit'])
    expect(extraFolderDefaults).toHaveBeenCalledTimes(1)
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

describe('ForYou task groups', () => {
  const release = taskGroup({ id: 'g1', name: 'Retry and release' })
  const auto = todo({
    id: 'a1',
    text: 'Check the flaky watcher test',
    origin: 'session',
    createdBy: 'for_you',
    source: { provider: 'claude', nativeRef: 'n1', title: 'Watcher work', runId: null, opens: true },
  })
  const manual = todo({ id: 'm1', text: 'Ask Morgan about the queue' })
  const cards = () => within(screen.getByRole('list', { name: 'Task groups' }))
  const card = (name: string) => within(cards().getByRole('listitem', { name }))

  it('an Auto row is tagged Auto and a Manual one Manual', () => {
    render(<ForYou {...props({ todos: [auto, manual] })} />)
    expect(within(screen.getByRole('listitem', { name: auto.text })).getByText('Auto')).toBeInTheDocument()
    expect(within(screen.getByRole('listitem', { name: auto.text })).queryByText('Manual')).toBeNull()
    expect(within(screen.getByRole('listitem', { name: manual.text })).getByText('Manual')).toBeInTheDocument()
  })

  it('an Auto task with a current screen shows its verdict, the reason on hover; a Manual one never does', () => {
    const screened = { ...auto, screen: { id: 's1', verdict: 'not_needed' as const, reason: 'Fixed in DEMO-4066.', rewrite: null, at: '2026-11-30T10:00:00.000Z' } }
    // A Manual task carrying a screen (it was Auto when screened) shows none.
    const manualScreened = { ...manual, screen: { ...screened.screen, verdict: 'ready' as const } }
    render(<ForYou {...props({ todos: [screened, manualScreened] })} />)
    const verdict = within(screen.getByRole('listitem', { name: auto.text })).getByRole('note', { name: 'Not needed: Fixed in DEMO-4066.' })
    expect(verdict).toHaveTextContent('Not needed')
    expect(tooltipOf(verdict)).toBe('Fixed in DEMO-4066.')
    expect(within(screen.getByRole('listitem', { name: manual.text })).queryByText('Ready')).toBeNull()
  })

  it('a sent task shows Sent and the session title, which opens its thread', () => {
    const sent = { ...manual, sent: { runId: 'run-9', at: '2026-11-30T12:00:00.000Z', failed: false } }
    const p = props({ todos: [sent], runTitle: vi.fn((id: string) => (id === 'run-9' ? 'Queue question for Jack' : null)) })
    render(<ForYou {...p} />)
    const row = within(screen.getByRole('listitem', { name: manual.text }))
    expect(row.getByText('Sent')).toBeInTheDocument()
    fireEvent.click(row.getByRole('button', { name: 'Open Queue question for Jack' }))
    expect(p.onOpenRun).toHaveBeenCalledWith('run-9')
  })

  it('a task whose session failed shows Failed in the needs-you tint, still opening that session, and its card offers Screen and send', () => {
    const failed = { ...auto, groupId: 'g1', sent: { runId: 'run-9', at: '2026-11-30T12:00:00.000Z', failed: true } }
    const p = props({ todos: [failed], taskGroups: [{ ...release, openCount: 1, sentCount: 0 }], runTitle: vi.fn(() => 'Retry PR') })
    render(<ForYou {...p} />)
    const tag = card('Retry and release').getByText('Failed')
    expect(tag.closest('[data-color]')).toHaveAttribute('data-color', 'warning')
    expect(card('Retry and release').queryByText('Sent')).toBeNull()
    fireEvent.click(card('Retry and release').getByRole('button', { name: 'Open Retry PR' }))
    expect(p.onOpenRun).toHaveBeenCalledWith('run-9')
    expect(card('Retry and release').getByRole('button', { name: 'Screen and send' })).toBeInTheDocument()
  })

  it('a grouped task keeps its tags and source on its text line, as an ungrouped one does', () => {
    render(<ForYou {...props({ todos: [{ ...auto, groupId: 'g1' }], taskGroups: [release] })} />)
    const line = card('Retry and release').getByRole('button', { name: `Edit ${auto.text}` }).parentElement!
    expect(within(line).getByText('Auto')).toBeInTheDocument()
    expect(within(line).getByText(/Watcher work/)).toBeInTheDocument()
  })

  it('every grouped task shows its own source, not only the first in the card', () => {
    const from = (id: string, text: string, title: string) =>
      todo({ id, text, origin: 'session', groupId: 'g1', source: { provider: 'claude', nativeRef: id, title, runId: null, opens: true } })
    const todos = [from('a', 'Rerun the export', 'Export job'), from('b', 'Rerun the import', 'Import job')]
    render(<ForYou {...props({ todos, taskGroups: [{ ...release, openCount: 2 }] })} />)
    expect(card('Retry and release').getByRole('button', { name: 'Open Export job' })).toBeInTheDocument()
    expect(card('Retry and release').getByRole('button', { name: 'Open Import job' })).toBeInTheDocument()
  })

  it('a task whose group is not in the loaded list shows under Open as ungrouped, never vanishing', () => {
    const orphan = { ...auto, groupId: 'g-unloaded' }
    render(<ForYou {...props({ todos: [orphan, manual], taskGroups: [release] })} />)
    expect(section('Open').getByText(auto.text)).toBeInTheDocument()
    expect(section('Open').getByText(manual.text)).toBeInTheDocument()
  })

  it('a grouped task shows in its card and not under Open; Due and Open list only tasks in no group', () => {
    const grouped = { ...auto, groupId: 'g1' }
    const groupedDue = todo({ id: 'd1', text: 'Due but grouped', dueOn: '2026-11-30', groupId: 'g1' })
    render(<ForYou {...props({ todos: [grouped, groupedDue, manual], taskGroups: [release] })} />)
    expect(card('Retry and release').getByText(auto.text)).toBeInTheDocument()
    expect(card('Retry and release').getByText('Due but grouped')).toBeInTheDocument()
    // A grouped Auto task keeps its X in the card; a grouped Manual one has none.
    expect(card('Retry and release').getByRole('button', { name: `Dismiss ${auto.text}` })).toBeInTheDocument()
    expect(card('Retry and release').queryByRole('button', { name: 'Dismiss Due but grouped' })).toBeNull()
    expect(section('Open').queryByText(auto.text)).toBeNull()
    expect(section('Open').getByText(manual.text)).toBeInTheDocument()
    expect(regions()).not.toContain('Due')
  })

  it('a group with no open tasks leaves the group list; its closed tasks stay in Done this week', () => {
    const closed = todo({ id: 'c1', text: 'Shipped it', state: 'done', closedAt: '2026-11-30T18:00:00.000Z', closedBy: 'chad', groupId: 'g1' })
    render(<ForYou {...props({ todos: [closed], taskGroups: [{ ...release, openCount: 0, sentCount: 1 }] })} />)
    expect(screen.queryByRole('list', { name: 'Task groups' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Done this week/ }))
    expect(section('Done this week').getByText('Shipped it')).toBeInTheDocument()
  })

  it('Move to lists the groups, New group... and No group; picking a group calls onMove', async () => {
    const p = props({ todos: [manual], taskGroups: [release] })
    render(<ForYou {...p} />)
    fireEvent.click(screen.getByRole('button', { name: `More actions for ${manual.text}` }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to' }))
    const menu = screen.getByRole('menu', { name: `Move ${manual.text} to` })
    expect(within(menu).getAllByRole('menuitemradio').map((i) => i.textContent)).toEqual(['Retry and release', 'New group...', 'No group'])
    expect(within(menu).getByRole('menuitemradio', { name: 'No group' })).toHaveAttribute('aria-checked', 'true')
    await act(async () => fireEvent.click(within(menu).getByRole('menuitemradio', { name: 'Retry and release' })))
    expect(p.onMove).toHaveBeenCalledWith('m1', 'g1')
    // The next open starts on the actions again.
    fireEvent.click(screen.getByRole('button', { name: `More actions for ${manual.text}` }))
    expect(screen.getByRole('menu', { name: `Actions for ${manual.text}` })).toBeInTheDocument()
  })

  it('Move to > New group... asks a name, then creates the group with the task in it in one call', async () => {
    const p = props({ todos: [manual] })
    render(<ForYou {...p} />)
    fireEvent.click(screen.getByRole('button', { name: `More actions for ${manual.text}` }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'New group...' }))
    const name = screen.getByRole('textbox', { name: 'New group name' })
    fireEvent.change(name, { target: { value: '  iOS checks ' } })
    await act(async () => fireEvent.keyDown(name, { key: 'Enter' }))
    expect(p.onCreateGroup).toHaveBeenCalledWith('iOS checks', ['m1'])
    expect(p.onMove).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: 'New group name' })).toBeNull()
  })

  it('Group similar calls the bridge, names what it did, and Undo calls onUndoBatch with its batch', async () => {
    let finish!: (r: GroupSimilarResult) => void
    const p = props({ onGroupSimilar: vi.fn(() => new Promise<GroupSimilarResult>((r) => (finish = r))) })
    render(<ForYou {...p} />)
    fireEvent.click(screen.getByRole('button', { name: 'Group similar' }))
    expect(p.onGroupSimilar).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Grouping...' })).toBeInTheDocument()
    await act(async () => finish({ batchId: 'batch-7', created: 2, joined: 5, considered: 12, total: 12 }))
    expect(screen.getByRole('status')).toHaveTextContent('Made 2 groups, added 5 tasks.')
    // It looked at every task, so it says nothing of how many.
    expect(screen.getByRole('status')).not.toHaveTextContent('Looked at')
    await act(async () => fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' })))
    expect(p.onUndoBatch).toHaveBeenCalledWith('batch-7')
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('Group similar that placed nothing says so with no Undo', async () => {
    render(<ForYou {...props()} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Group similar' })))
    expect(screen.getByRole('status')).toHaveTextContent('Nothing to group.')
    expect(within(screen.getByRole('status')).queryByRole('button', { name: 'Undo' })).toBeNull()
  })

  it('Group similar with housekeeping off shows the exact reason inline', async () => {
    render(<ForYou {...props({ onGroupSimilar: vi.fn(async () => Promise.reject(new Error(GROUP_NEEDS_HOUSEKEEPING))) })} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Group similar' })))
    expect(screen.getByRole('alert')).toHaveTextContent('Group similar needs housekeeping (Settings > General)')
  })

  it('the header shows the week pass rate, and nothing when no task was screened', () => {
    const { rerender } = render(<ForYou {...props({ passRate: { ready: 18, screened: 25 } })} />)
    expect(screen.getByText('Screened this week: 18 of 25 ready')).toBeInTheDocument()
    rerender(<ForYou {...props({ passRate: { ready: 0, screened: 0 } })} />)
    expect(screen.queryByText(/Screened this week/)).toBeNull()
  })

  it('a card shows Screen and send while it has open unsent tasks; Sent: N and Open on Home once sent to a live Home group', () => {
    const sent = { ...auto, groupId: 'g1', sent: { runId: 'r1', at: '2026-11-30T12:00:00.000Z', failed: false } }
    const p = props({ todos: [sent, { ...manual, groupId: 'g1' }], taskGroups: [{ ...release, boardGroupId: 'bg-1', openCount: 2, sentCount: 1 }] })
    const { rerender } = render(<ForYou {...p} />)
    expect(card('Retry and release').getByText('Sent: 1')).toBeInTheDocument()
    expect(card('Retry and release').getByRole('button', { name: 'Screen and send' })).toBeInTheDocument()
    fireEvent.click(card('Retry and release').getByRole('button', { name: 'Open on Home' }))
    expect(p.onOpenOnHome).toHaveBeenCalledWith('bg-1')

    // Every open task sent: no Screen and send. Its Home group gone: no Open on Home, Sent: N stays.
    rerender(<ForYou {...props({ todos: [sent], taskGroups: [{ ...release, sentCount: 1 }] })} />)
    expect(card('Retry and release').queryByRole('button', { name: 'Screen and send' })).toBeNull()
    expect(card('Retry and release').queryByRole('button', { name: 'Open on Home' })).toBeNull()
    expect(card('Retry and release').getByText('Sent: 1')).toBeInTheDocument()
  })

  it('a card renames in place and its menu dissolves it, with Undo of the dissolve', async () => {
    const p = props({ todos: [{ ...manual, groupId: 'g1' }], taskGroups: [release] })
    render(<ForYou {...p} />)
    fireEvent.click(card('Retry and release').getByRole('button', { name: 'Rename Retry and release' }))
    const field = screen.getByRole('textbox', { name: 'Group name' })
    fireEvent.change(field, { target: { value: 'Release work' } })
    await act(async () => fireEvent.keyDown(field, { key: 'Enter' }))
    expect(p.onRenameGroup).toHaveBeenCalledWith('g1', 'Release work')

    fireEvent.click(card('Retry and release').getByRole('button', { name: 'More actions for Retry and release' }))
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Dissolve' })))
    expect(p.onDissolveGroup).toHaveBeenCalledWith('g1')
    expect(screen.getByRole('status')).toHaveTextContent('Dissolved "Retry and release".')
    await act(async () => fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' })))
    expect(p.onUndoBatch).toHaveBeenCalledWith('batch-dissolve')
  })

  it('Screen and send opens the dialog for that group', async () => {
    const p = props({ todos: [{ ...auto, groupId: 'g1' }, { ...manual, groupId: 'g1' }], taskGroups: [{ ...release, openCount: 2 }] })
    render(<ForYou {...p} />)
    await act(async () => fireEvent.click(card('Retry and release').getByRole('button', { name: 'Screen and send' })))
    expect(screen.getByRole('dialog', { name: 'Send "Retry and release"' })).toBeInTheDocument()
    expect(p.onScreen).toHaveBeenCalledWith('g1')
    expect(p.onPreviewSend).toHaveBeenCalledWith('g1')
  })

  it("a card's Sent: N is the group's count from the store, not the tasks loaded here", async () => {
    // Its sent tasks closed long ago are not in the list; the store still counts them.
    render(<ForYou {...props({ todos: [{ ...manual, groupId: 'g1' }], taskGroups: [{ ...release, sentCount: 4 }] })} />)
    expect(card('Retry and release').getByText('Sent: 4')).toBeInTheDocument()
  })

  it('a group with no open task is in no card and not offered by Move to', async () => {
    const shipped = taskGroup({ id: 'g2', name: 'Shipped work', openCount: 0, sentCount: 3 })
    render(<ForYou {...props({ todos: [manual, { ...auto, groupId: 'g1' }], taskGroups: [release, shipped] })} />)
    expect(card('Retry and release').getByText(auto.text)).toBeInTheDocument()
    expect(cards().queryByRole('listitem', { name: 'Shipped work' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: `More actions for ${manual.text}` }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to' }))
    const menu = screen.getByRole('menu', { name: `Move ${manual.text} to` })
    expect(within(menu).getAllByRole('menuitemradio').map((i) => i.textContent)).toEqual(['Retry and release', 'New group...', 'No group'])
  })

  it('Group similar that looked at only the newest tasks says how many', async () => {
    const p = props({ onGroupSimilar: vi.fn(async () => ({ batchId: 'batch-8', created: 1, joined: 3, considered: 80, total: 112 })) })
    render(<ForYou {...p} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Group similar' })))
    expect(screen.getByRole('status')).toHaveTextContent('Made 1 group, added 3 tasks. Looked at the 80 newest.')
  })

  it('Group similar that placed nothing among the newest says both', async () => {
    render(<ForYou {...props({ onGroupSimilar: vi.fn(async () => ({ batchId: null, created: 0, joined: 0, considered: 80, total: 95 })) })} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Group similar' })))
    expect(screen.getByRole('status')).toHaveTextContent('Nothing to group. Looked at the 80 newest.')
  })

  it('Group similar and a dissolve leave one line, which replaces the last and goes away after 8 seconds', async () => {
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(NOW)
    const p = props({
      todos: [openOne, { ...manual, groupId: 'g1' }],
      taskGroups: [release],
      onGroupSimilar: vi.fn(async () => ({ batchId: 'batch-7', created: 1, joined: 2, considered: 2, total: 2 })),
    })
    render(<ForYou {...p} />)
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Separate PR for the retry logic' }))
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' })))
    act(() => vi.advanceTimersByTime(5000))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Group similar' })))
    expect(screen.getAllByRole('status')).toHaveLength(1)
    expect(screen.getByRole('status')).toHaveTextContent('Made 1 group, added 2 tasks.')
    act(() => vi.advanceTimersByTime(7999))
    expect(screen.getByRole('status')).toHaveTextContent('Made 1 group, added 2 tasks.')
    act(() => vi.advanceTimersByTime(1))
    expect(screen.queryByRole('status')).toBeNull()

    fireEvent.click(card('Retry and release').getByRole('button', { name: 'More actions for Retry and release' }))
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Dissolve' })))
    expect(screen.getByRole('status')).toHaveTextContent('Dissolved "Retry and release".')
    act(() => vi.advanceTimersByTime(8000))
    expect(screen.queryByRole('status')).toBeNull()
    expect(p.onUndo).not.toHaveBeenCalled()
    expect(p.onUndoBatch).not.toHaveBeenCalled()
  })
})

describe('ForYou dragging tasks to group them', () => {
  const release = taskGroup({ id: 'g1', name: 'Retry and release' })
  const source = { provider: 'claude' as const, nativeRef: 'sess-1', title: 'Retry logic', runId: null, opens: false }
  const first = todo({ id: 't1', text: 'Write the retry test', origin: 'session', source })
  const second = todo({ id: 't2', text: 'Ship the retry fix', origin: 'session', source })
  const other = todo({ id: 't3', text: 'Call the vendor' })
  const grouped = todo({ id: 't4', text: 'Tag the release', groupId: 'g1' })
  const done = todo({ id: 't5', text: 'Send the deck', state: 'done', closedAt: '2026-11-29T18:00:00.000Z', closedBy: 'chad' })
  const rowOf = (text: string) => screen.getByRole('listitem', { name: text })
  const groupCard = (name: string) => within(screen.getByRole('list', { name: 'Task groups' })).getByRole('listitem', { name })
  /** Drags `from` and drops it on `to`, as the pointer would: over, then the drop, then the drag's end. */
  const dragOnto = async (from: HTMLElement, to: HTMLElement) => {
    const dataTransfer = dt()
    fireEvent.dragStart(from, { dataTransfer })
    fireEvent.dragOver(to, { dataTransfer })
    await act(async () => fireEvent.drop(to, { dataTransfer }))
    fireEvent.dragEnd(from, { dataTransfer })
  }

  it('a task dropped on another task in no group makes a group of the two, named for the session both came from', async () => {
    const p = props({ todos: [first, second, other] })
    render(<ForYou {...p} />)
    await dragOnto(rowOf('Write the retry test'), rowOf('Ship the retry fix'))
    expect(p.onCreateGroup).toHaveBeenCalledExactlyOnceWith('Retry logic', ['t1', 't2'])
    expect(p.onMove).not.toHaveBeenCalled()
  })

  it('tasks from different sessions (or none) make a group named "New group", whose name opens for editing once it lists', async () => {
    const p = props({ todos: [first, other] })
    const { rerender } = render(<ForYou {...p} />)
    await dragOnto(rowOf('Call the vendor'), rowOf('Write the retry test'))
    expect(p.onCreateGroup).toHaveBeenCalledExactlyOnceWith('New group', ['t3', 't1'])
    // The tab reads the groups again after the change; the new card then opens its name field on the default name.
    const made = taskGroup({ id: 'g-new', name: 'New group', openCount: 2 })
    const inGroup = [
      { ...first, groupId: 'g-new' },
      { ...other, groupId: 'g-new' },
    ]
    rerender(<ForYou {...p} todos={inGroup} taskGroups={[made]} />)
    const field = within(groupCard('New group')).getByRole('textbox', { name: 'Group name' })
    expect(field).toHaveValue('New group')
    expect(field).toHaveFocus()
    fireEvent.change(field, { target: { value: 'Vendor and retry' } })
    await act(async () => fireEvent.keyDown(field, { key: 'Enter' }))
    expect(p.onRenameGroup).toHaveBeenCalledExactlyOnceWith('g-new', 'Vendor and retry')
    // Named once: a later read of the groups does not open the field again, nor does the card coming back after it left.
    rerender(<ForYou {...p} todos={inGroup} taskGroups={[{ ...made, name: 'Vendor and retry' }]} />)
    expect(within(groupCard('Vendor and retry')).queryByRole('textbox', { name: 'Group name' })).toBeNull()
    rerender(<ForYou {...p} todos={[first, other]} taskGroups={[]} />)
    rerender(<ForYou {...p} todos={inGroup} taskGroups={[{ ...made, name: 'Vendor and retry' }]} />)
    expect(within(groupCard('Vendor and retry')).queryByRole('textbox', { name: 'Group name' })).toBeNull()
  })

  it('the group a drop makes has Screen and send over both tasks, as one Group similar made does', async () => {
    // The tab's own state as main answers it: createGroup moves the tasks into the new group, then the lists read again.
    let todos = [first, second]
    let groups: TaskGroup[] = []
    const p = props({
      onCreateGroup: vi.fn(async (name: string, ids?: string[]) => {
        const made = taskGroup({ id: 'g-new', name, openCount: ids?.length ?? 0 })
        todos = todos.map((t) => (ids?.includes(t.id) ? { ...t, groupId: made.id } : t))
        groups = [made]
        return made
      }),
    })
    const { rerender } = render(<ForYou {...p} todos={todos} taskGroups={groups} />)
    await dragOnto(rowOf('Write the retry test'), rowOf('Ship the retry fix'))
    rerender(<ForYou {...p} todos={todos} taskGroups={groups} />)
    const made = within(groupCard('Retry logic'))
    expect(made.getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['Write the retry test', 'Ship the retry fix'])
    fireEvent.keyDown(made.getByRole('textbox', { name: 'Group name' }), { key: 'Escape' })
    fireEvent.click(made.getByRole('button', { name: 'Screen and send' }))
    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByText('Write the retry test')).toBeInTheDocument()
    expect(dialog.getByText('Ship the retry fix')).toBeInTheDocument()
  })

  it('a task dropped on a group card, or on a task in that group, joins the group', async () => {
    const p = props({ todos: [other, first, grouped], taskGroups: [release] })
    render(<ForYou {...p} />)
    await dragOnto(rowOf('Call the vendor'), groupCard('Retry and release'))
    expect(p.onMove).toHaveBeenLastCalledWith('t3', 'g1')
    // A task in a group refuses the drop; the card around it takes it.
    await dragOnto(rowOf('Write the retry test'), rowOf('Tag the release'))
    expect(p.onMove).toHaveBeenLastCalledWith('t1', 'g1')
    expect(p.onMove).toHaveBeenCalledTimes(2)
    expect(p.onCreateGroup).not.toHaveBeenCalled()
  })

  it('a grouped task dropped on Open leaves its group (Due does not take it); dropped on a task in no group it makes a new group with it', async () => {
    const due = todo({ id: 't6', text: 'Renew the cert', dueOn: '2026-11-30' })
    const p = props({ todos: [other, due, grouped], taskGroups: [release] })
    render(<ForYou {...p} />)
    await dragOnto(rowOf('Tag the release'), screen.getByRole('region', { name: 'Open' }))
    expect(p.onMove).toHaveBeenCalledExactlyOnceWith('t4', null)
    // Due's head and space take no drop: a task with no due day would land in Open, not where it was dropped.
    await dragOnto(rowOf('Tag the release'), screen.getByRole('region', { name: 'Due' }))
    expect(p.onMove).toHaveBeenCalledTimes(1)
    await dragOnto(rowOf('Tag the release'), rowOf('Renew the cert'))
    expect(p.onCreateGroup).toHaveBeenLastCalledWith('New group', ['t4', 't6'])
    await dragOnto(rowOf('Tag the release'), rowOf('Call the vendor'))
    expect(p.onCreateGroup).toHaveBeenLastCalledWith('New group', ['t4', 't3'])
    expect(p.onMove).toHaveBeenCalledTimes(1)
  })

  it('uses the group visible at drop time when its card loads during a drag', async () => {
    const p = props({ todos: [other, grouped], taskGroups: [] })
    const { rerender } = render(<ForYou {...p} />)
    const dataTransfer = dt()
    fireEvent.dragStart(rowOf('Tag the release'), { dataTransfer })
    rerender(<ForYou {...p} taskGroups={[release]} />)
    const open = screen.getByRole('region', { name: 'Open' })
    fireEvent.dragOver(open, { dataTransfer })
    await act(async () => fireEvent.drop(open, { dataTransfer }))
    expect(p.onMove).toHaveBeenCalledExactlyOnceWith('t4', null)
  })

  it('a task whose group has no card here lists in Open and counts as in no group: it groups by a drop, and Open refuses it', async () => {
    // Its group is not live (no open task counted yet, or read before the todos): no card, so it shows under Open.
    const stale = todo({ id: 't7', text: 'Rotate the keys', groupId: 'g-gone' })
    const p = props({ todos: [other, stale, grouped], taskGroups: [release, taskGroup({ id: 'g-gone', name: 'Gone', openCount: 0 })] })
    render(<ForYou {...p} />)
    expect(within(screen.getByRole('region', { name: 'Open' })).getByRole('listitem', { name: 'Rotate the keys' })).toBeInTheDocument()
    await dragOnto(rowOf('Tag the release'), rowOf('Rotate the keys'))
    expect(p.onCreateGroup).toHaveBeenCalledExactlyOnceWith('New group', ['t4', 't7'])
    await dragOnto(rowOf('Call the vendor'), rowOf('Rotate the keys'))
    expect(p.onCreateGroup).toHaveBeenLastCalledWith('New group', ['t3', 't7'])
    const dataTransfer = dt()
    fireEvent.dragStart(rowOf('Rotate the keys'), { dataTransfer })
    fireEvent.dragOver(screen.getByRole('region', { name: 'Open' }), { dataTransfer })
    expect(screen.getByRole('region', { name: 'Open' }).className).not.toContain(boardStyles.dropSpace)
    await act(async () => fireEvent.drop(screen.getByRole('region', { name: 'Open' }), { dataTransfer }))
    expect(p.onMove).not.toHaveBeenCalled()
  })

  it('drops are one at a time: while one saves, every target stays dark and takes no drop, then takes drops again', async () => {
    let finish!: (g: TaskGroup) => void
    const onCreateGroup = vi.fn(() => new Promise<TaskGroup>((resolve) => (finish = resolve)))
    const p = props({ todos: [first, second, other], taskGroups: [release], onCreateGroup })
    render(<ForYou {...p} />)
    await dragOnto(rowOf('Write the retry test'), rowOf('Ship the retry fix'))
    expect(onCreateGroup).toHaveBeenCalledTimes(1)
    const dataTransfer = dt()
    fireEvent.dragStart(rowOf('Call the vendor'), { dataTransfer })
    fireEvent.dragOver(groupCard('Retry and release'), { dataTransfer })
    expect(groupCard('Retry and release').className).not.toContain(boardStyles.dropTarget)
    await act(async () => fireEvent.drop(groupCard('Retry and release'), { dataTransfer }))
    fireEvent.dragEnd(rowOf('Call the vendor'), { dataTransfer })
    expect(p.onMove).not.toHaveBeenCalled()
    await act(async () => finish(taskGroup({ id: 'g-new', name: 'Retry logic', openCount: 2 })))
    await dragOnto(rowOf('Call the vendor'), groupCard('Retry and release'))
    expect(p.onMove).toHaveBeenCalledExactlyOnceWith('t3', 'g1')
  })

  it('names the group for the session when the first task has an empty title and the second has one', async () => {
    const p = props({ todos: [{ ...first, source: { ...source, title: '' } }, second] })
    render(<ForYou {...p} />)
    await dragOnto(rowOf('Write the retry test'), rowOf('Ship the retry fix'))
    expect(p.onCreateGroup).toHaveBeenCalledExactlyOnceWith('Retry logic', ['t1', 't2'])
  })

  it('a group a drop made that loads with no card (its tasks closed meanwhile) never opens its name later', async () => {
    const p = props({ todos: [first, other] })
    const { rerender } = render(<ForYou {...p} />)
    await dragOnto(rowOf('Call the vendor'), rowOf('Write the retry test'))
    const made = taskGroup({ id: 'g-new', name: 'New group', openCount: 0 })
    rerender(<ForYou {...p} taskGroups={[made]} />)
    // An undo brings its tasks back: the card shows, with its name, not an open field.
    rerender(<ForYou {...p} todos={[{ ...first, groupId: 'g-new' }, { ...other, groupId: 'g-new' }]} taskGroups={[{ ...made, openCount: 2 }]} />)
    expect(within(groupCard('New group')).queryByRole('textbox', { name: 'Group name' })).toBeNull()
  })

  it('a drop that would change nothing is refused and never lights its target: on itself, its own group, or Open when in no group', async () => {
    const p = props({ todos: [other, grouped], taskGroups: [release] })
    render(<ForYou {...p} />)
    const pairs: [HTMLElement, HTMLElement][] = [
      [rowOf('Call the vendor'), rowOf('Call the vendor')],
      [rowOf('Call the vendor'), screen.getByRole('region', { name: 'Open' })],
      [rowOf('Tag the release'), groupCard('Retry and release')],
      [rowOf('Tag the release'), rowOf('Tag the release')],
    ]
    for (const [from, to] of pairs) {
      const dataTransfer = dt()
      fireEvent.dragStart(from, { dataTransfer })
      fireEvent.dragOver(to, { dataTransfer })
      expect(to.className).not.toContain(boardStyles.dropSpace)
      expect(to.className).not.toContain(boardStyles.dropTarget)
      await act(async () => fireEvent.drop(to, { dataTransfer }))
      fireEvent.dragEnd(from, { dataTransfer })
    }
    expect(p.onMove).not.toHaveBeenCalled()
    expect(p.onCreateGroup).not.toHaveBeenCalled()
  })

  it('the target a task is held over lights up until the drag leaves it or ends', () => {
    render(<ForYou {...props({ todos: [first, other], taskGroups: [release] })} />)
    const dataTransfer = dt()
    fireEvent.dragStart(rowOf('Call the vendor'), { dataTransfer })
    fireEvent.dragOver(rowOf('Write the retry test'), { dataTransfer })
    expect(rowOf('Write the retry test').className).toContain(boardStyles.dropSpace)
    fireEvent.dragLeave(rowOf('Write the retry test'), { dataTransfer, relatedTarget: document.body })
    expect(rowOf('Write the retry test').className).not.toContain(boardStyles.dropSpace)
    fireEvent.dragOver(rowOf('Write the retry test'), { dataTransfer })
    expect(rowOf('Write the retry test').className).toContain(boardStyles.dropSpace)
    // The drag ends anywhere (here the window): the target goes dark.
    act(() => void window.dispatchEvent(new Event('dragend')))
    expect(rowOf('Write the retry test').className).not.toContain(boardStyles.dropSpace)
  })

  it('a group card lights for a task that would join it, and Open for a grouped task that would leave its group', () => {
    render(<ForYou {...props({ todos: [other, grouped], taskGroups: [release] })} />)
    const free = dt()
    fireEvent.dragStart(rowOf('Call the vendor'), { dataTransfer: free })
    fireEvent.dragOver(groupCard('Retry and release'), { dataTransfer: free })
    expect(groupCard('Retry and release').className).toContain(boardStyles.dropTarget)
    fireEvent.dragEnd(rowOf('Call the vendor'), { dataTransfer: free })
    const inGroup = dt()
    fireEvent.dragStart(rowOf('Tag the release'), { dataTransfer: inGroup })
    fireEvent.dragOver(screen.getByRole('region', { name: 'Open' }), { dataTransfer: inGroup })
    expect(screen.getByRole('region', { name: 'Open' }).className).toContain(boardStyles.dropSpace)
  })

  it('a task dropped on a closed task (Done this week) is refused: no group with a closed task', async () => {
    const p = props({ todos: [other, done] })
    render(<ForYou {...p} />)
    fireEvent.click(screen.getByRole('button', { name: /Done this week/ }))
    await dragOnto(rowOf('Call the vendor'), rowOf('Send the deck'))
    expect(p.onCreateGroup).not.toHaveBeenCalled()
    expect(p.onMove).not.toHaveBeenCalled()
  })

  it('text dragged out of a task being edited starts no task drag', async () => {
    const p = props({ todos: [other, first] })
    render(<ForYou {...p} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit Call the vendor' }))
    const field = within(rowOf('Call the vendor')).getByRole('textbox', { name: 'Todo text' })
    // A selection dragged from the field: its dragstart bubbles to the row, which must not take it as the task.
    await dragOnto(field, rowOf('Write the retry test'))
    expect(p.onCreateGroup).not.toHaveBeenCalled()
  })

  it('a drag that is not a task (a session card, a file) is never taken', async () => {
    const p = props({ todos: [first, other] })
    render(<ForYou {...p} />)
    const target = rowOf('Write the retry test')
    const files = dt(['Files'])
    fireEvent.dragOver(target, { dataTransfer: files })
    await act(async () => fireEvent.drop(target, { dataTransfer: files }))
    // A task drag is under way, but what reaches the target carries no task type (dropped from elsewhere).
    fireEvent.dragStart(rowOf('Call the vendor'), { dataTransfer: dt() })
    const card = dt(['application/x-orbit-card'])
    fireEvent.dragOver(target, { dataTransfer: card })
    expect(target.className).not.toContain(boardStyles.dropSpace)
    await act(async () => fireEvent.drop(target, { dataTransfer: card }))
    expect(p.onCreateGroup).not.toHaveBeenCalled()
  })

  it('only open tasks drag, and not while their text is being typed', () => {
    render(<ForYou {...props({ todos: [other, done] })} />)
    fireEvent.click(screen.getByRole('button', { name: /Done this week/ }))
    expect(rowOf('Send the deck')).not.toHaveAttribute('draggable', 'true')
    expect(rowOf('Call the vendor')).toHaveAttribute('draggable', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Edit Call the vendor' }))
    expect(rowOf('Call the vendor')).not.toHaveAttribute('draggable', 'true')
  })

  it('a drop that fails says why at the top of the list', async () => {
    const p = props({ todos: [first, other], onCreateGroup: vi.fn(async () => Promise.reject(new Error('Unknown todo t1'))) })
    render(<ForYou {...p} />)
    await dragOnto(rowOf('Call the vendor'), rowOf('Write the retry test'))
    expect(screen.getByRole('alert')).toHaveTextContent('Unknown todo t1')
  })
})

describe('ForYou by kind', () => {
  const src = (nativeRef: string, title: string | null) => ({ provider: 'claude' as const, nativeRef, title, runId: null, opens: false })
  const mine = todo({ id: 'm1', text: 'Call the vendor' })
  const agentA = todo({ id: 'a1', text: 'Add the retry', kind: 'agent', origin: 'session', source: src('s-a', 'Retry logic') })
  const agentB = todo({ id: 'a2', text: 'Cover the 429 path', kind: 'agent' })
  const checkA = todo({ id: 'c1', text: 'Open the workbook', kind: 'check', origin: 'session', source: src('s-seats', 'Seat counts') })
  const checkB = todo({ id: 'c2', text: 'Try December', kind: 'check', origin: 'session', source: src('s-seats', 'Seat counts') })
  const checkNone = todo({ id: 'c3', text: 'Look at the push copy', kind: 'check' })
  const all = [mine, agentA, agentB, checkA, checkB, checkNone]
  const openSection = (name: string) => fireEvent.click(section(name).getByRole('button', { name: new RegExp(name) }))

  it('Due and Open list only Yours; the Agent backlog and Checks are collapsed sections with their counts', () => {
    render(<ForYou {...props({ todos: all })} />)
    expect(regions()).toEqual(['Open', 'Agent backlog', 'Checks'])
    expect(section('Open').getByText('Call the vendor')).toBeInTheDocument()
    expect(section('Open').queryByText('Add the retry')).toBeNull()
    for (const [name, count] of [['Agent backlog', '2'], ['Checks', '3']] as const) {
      const toggle = section(name).getByRole('button', { name: new RegExp(name) })
      expect(toggle).toHaveAttribute('aria-expanded', 'false')
      expect(toggle).toHaveTextContent(count)
    }
    expect(screen.queryByText('Add the retry')).toBeNull()
    expect(screen.queryByText('Open the workbook')).toBeNull()
  })

  it('only builds the task lists of expanded sections and reuses them while other sections toggle', () => {
    const agents = vi.spyOn(taskLists, 'kindTodos')
    const checks = vi.spyOn(taskLists, 'checksBySession')
    try {
      render(<ForYou {...props({ todos: all })} />)
      expect(agents).not.toHaveBeenCalled()
      expect(checks).not.toHaveBeenCalled()
      openSection('Agent backlog')
      expect(agents).toHaveBeenCalledTimes(1)
      expect(checks).not.toHaveBeenCalled()
      openSection('Checks')
      expect(agents).toHaveBeenCalledTimes(1)
      expect(checks).toHaveBeenCalledTimes(1)
    } finally {
      agents.mockRestore()
      checks.mockRestore()
    }
  })

  it('a section with nothing in it renders nothing', () => {
    render(<ForYou {...props({ todos: [agentA, { ...checkA, state: 'done', closedAt: '2026-11-30T18:00:00.000Z' }] })} />)
    expect(regions()).toEqual(['Open', 'Done this week', 'Agent backlog'])
  })

  it('the Agent backlog opens to its tasks, each with Play', () => {
    const p = props({ todos: all })
    render(<ForYou {...p} />)
    openSection('Agent backlog')
    expect(section('Agent backlog').getByText('Add the retry')).toBeInTheDocument()
    expect(section('Agent backlog').getByText('Cover the 429 path')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Start a session on Add the retry' }))
    expect(p.onStartTask).toHaveBeenCalledWith('Add the retry')
  })

  it('Checks opens to the checks under their session titles, with a No session group last', () => {
    render(<ForYou {...props({ todos: all })} />)
    openSection('Checks')
    const groups = section('Checks').getAllByRole('list')
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual(['Seat counts', 'No session'])
    expect(within(groups[0]!).getByText('Try December')).toBeInTheDocument()
    expect(within(groups[0]!).getByText('Open the workbook')).toBeInTheDocument()
    expect(within(groups[1]!).getByText('Look at the push copy')).toBeInTheDocument()
    // The session is named once, in its heading, not on every check.
    expect(screen.getAllByText('Seat counts')).toHaveLength(1)
  })

  it('a session heading that fails to open says why', async () => {
    const opens = { ...checkA, source: { ...checkA.source!, opens: true } }
    const p = props({ todos: [opens], onOpenSource: vi.fn(async () => Promise.reject(new Error('Session not found'))) })
    render(<ForYou {...p} />)
    openSection('Checks')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open Seat counts' })))
    expect(p.onOpenSource).toHaveBeenCalledWith('c1')
    expect(screen.getByRole('alert')).toHaveTextContent('Session not found')
  })

  it('a check has tick and dismiss', async () => {
    const p = props({ todos: [checkA] })
    render(<ForYou {...p} />)
    openSection('Checks')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Close Open the workbook' })))
    expect(p.onClose).toHaveBeenCalledWith('c1')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss Open the workbook' }))
    expect(p.onDismissTodo).toHaveBeenCalledWith('c1')
  })

  it('a tick or dismiss that fails on a check shows its error on the row', async () => {
    const p = props({
      todos: [checkA, checkB],
      onClose: vi.fn(async () => Promise.reject(new Error('Close failed'))),
      onDismissTodo: vi.fn(async () => Promise.reject(new Error('Dismiss failed'))),
    })
    render(<ForYou {...p} />)
    openSection('Checks')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Close Open the workbook' })))
    expect(await within(screen.getByRole('listitem', { name: 'Open the workbook' })).findByRole('alert')).toHaveTextContent('Close failed')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Dismiss Try December' })))
    expect(await within(screen.getByRole('listitem', { name: 'Try December' })).findByRole('alert')).toHaveTextContent('Dismiss failed')
  })

  it('More > Move to Agent backlog changes the kind; a task offers the kinds it is not', () => {
    const p = props({ todos: all })
    render(<ForYou {...p} />)
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Call the vendor' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Agent backlog' }))
    expect(p.onUpdate).toHaveBeenCalledWith('m1', { kind: 'agent' })
    openSection('Agent backlog')
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Add the retry' }))
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Move to', 'Move to Yours', 'Move to Checks', 'Dismiss', 'Delete'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Yours' }))
    expect(p.onUpdate).toHaveBeenCalledWith('a1', { kind: 'yours' })
  })

  it('Group similar in the Agent backlog groups the agent kind; the head groups Yours', async () => {
    const p = props({ todos: all })
    render(<ForYou {...p} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Group similar' })))
    expect(p.onGroupSimilar).toHaveBeenLastCalledWith('yours')
    openSection('Agent backlog')
    await act(async () => fireEvent.click(section('Agent backlog').getByRole('button', { name: 'Group similar' })))
    expect(p.onGroupSimilar).toHaveBeenLastCalledWith('agent')
  })

  it('a group card lists in the section of its kind (TaskGroup.kind, as main reads it)', () => {
    const group = taskGroup({ id: 'g-agent', name: 'Retry work', openCount: 2, kind: 'agent' })
    const grouped = [{ ...agentA, groupId: 'g-agent' }, { ...agentB, groupId: 'g-agent' }]
    render(<ForYou {...props({ todos: [mine, ...grouped], taskGroups: [group] })} />)
    expect(screen.queryByRole('listitem', { name: 'Retry work' })).toBeNull()
    openSection('Agent backlog')
    expect(within(section('Agent backlog').getByRole('list', { name: 'Agent task groups' })).getByRole('listitem', { name: 'Retry work' })).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Task groups' })).toBeNull()
  })

  it('Move to offers only the groups of the task kind', () => {
    const yoursGroup = taskGroup({ id: 'g-y', name: 'Mine group' })
    const agentGroup = taskGroup({ id: 'g-a', name: 'Agent group', kind: 'agent' })
    const todos = [mine, { ...agentA, groupId: 'g-a' }, { ...todo({ id: 'm2', text: 'Another' }), groupId: 'g-y' }, agentB]
    render(<ForYou {...props({ todos, taskGroups: [yoursGroup, agentGroup] })} />)
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Call the vendor' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to' }))
    expect(within(screen.getByRole('menu')).getAllByRole('menuitemradio').map((i) => i.textContent)).toEqual(['Mine group', 'New group...', 'No group'])
  })

  it('a task is not dropped across kinds: on a task, or a group card, of another kind', async () => {
    const group = taskGroup({ id: 'g-a', name: 'Agent group', kind: 'agent' })
    const p = props({ todos: [mine, { ...agentA, groupId: 'g-a' }, agentB, todo({ id: 'm2', text: 'Another' })], taskGroups: [group] })
    render(<ForYou {...p} />)
    openSection('Agent backlog')
    const dataTransfer = dt()
    const drop = async (from: string, to: HTMLElement) => {
      fireEvent.dragStart(screen.getByRole('listitem', { name: from }), { dataTransfer })
      fireEvent.dragOver(to, { dataTransfer })
      await act(async () => fireEvent.drop(to, { dataTransfer }))
      fireEvent.dragEnd(screen.getByRole('listitem', { name: from }), { dataTransfer })
    }
    // Yours onto an Agent group card, an agent task onto a Yours task: neither groups.
    await drop('Call the vendor', screen.getByRole('listitem', { name: 'Agent group' }))
    await drop('Cover the 429 path', screen.getByRole('listitem', { name: 'Another' }))
    expect(p.onMove).not.toHaveBeenCalled()
    expect(p.onCreateGroup).not.toHaveBeenCalled()
    // An agent task onto the Agent group joins it.
    await drop('Cover the 429 path', screen.getByRole('listitem', { name: 'Agent group' }))
    expect(p.onMove).toHaveBeenCalledExactlyOnceWith('a2', 'g-a')
  })

  it('Done this week shows why a task closed, of any kind', () => {
    const stale = todo({ id: 'x1', text: 'Stale check', kind: 'check', state: 'dismissed', closedAt: '2026-11-30T18:00:00.000Z', closedBy: 'for_you', closeWhy: 'stale' })
    const marked = todo({ id: 'x2', text: 'Finished in its session', kind: 'agent', state: 'done', closedAt: '2026-11-29T18:00:00.000Z', closedBy: 'for_you', closeWhy: 'session marked done' })
    render(<ForYou {...props({ todos: [stale, marked] })} />)
    fireEvent.click(screen.getByRole('button', { name: /Done this week/ }))
    expect(within(screen.getByRole('listitem', { name: 'Stale check' })).getByText('stale')).toBeInTheDocument()
    expect(within(screen.getByRole('listitem', { name: 'Finished in its session' })).getByText('session marked done')).toBeInTheDocument()
  })

  it('a landing on a task in a collapsed section opens that section only', () => {
    render(<ForYou {...props({ todos: all, focus: { key: 'c3' } })} />)
    expect(section('Checks').getByText('Look at the push copy')).toBeInTheDocument()
    expect(section('Agent backlog').getByRole('button', { name: /Agent backlog/ })).toHaveAttribute('aria-expanded', 'false')
  })

  it('opens the collapsed section for a task group addressed by its own ID', () => {
    const group = taskGroup({ id: 'g-check', name: 'Verify the fix', kind: 'check' })
    const check = todo({ id: 'check-in-group', text: 'Check the recovery path', kind: 'check', groupId: group.id })
    render(<ForYou {...props({ todos: [check], taskGroups: [group], focus: { key: 'task:g-check' } })} />)
    const card = section('Checks').getByRole('listitem', { name: group.name })
    expect(card).toHaveAttribute('data-land-key', 'task:g-check')
    expect(card).toHaveAttribute('data-flash')
  })

  it('waits for pending reminders and flashes only the matching reminder ID', () => {
    const onFocused = vi.fn()
    const initial = props({ reminders: null, focus: { key: 'reminder:second' }, onFocused })
    const view = render(<ForYou {...initial} />)
    expect(onFocused).not.toHaveBeenCalled()
    const reminder = { id: 'first', message: 'Review draft', dueAt: NOW + 3_600_000, taskId: null, link: 'orbit://session/claude/example-session' }
    view.rerender(<ForYou {...initial} reminders={[reminder, { ...reminder, id: 'second' }]} />)
    const items = section('Reminders').getAllByRole('listitem')
    expect(items[0]).not.toHaveAttribute('data-flash')
    expect(items[1]).toHaveAttribute('data-flash')
    expect(onFocused).toHaveBeenCalledTimes(1)
  })

  it('waits for the current Tasks visit to read its reminder before consuming the landing', async () => {
    const bridge = createFixtureBridge()
    const emit = broadcasts(bridge)
    const old = { id: 'first', message: 'Review the first draft', dueAt: NOW + 3_600_000, taskId: null, link: 'orbit://session/claude/example-session' }
    const next = deferred<(typeof old)[]>()
    const read = vi.spyOn(bridge.links!, 'reminders').mockResolvedValueOnce([old]).mockReturnValueOnce(next.promise)
    const onFocused = vi.fn()
    const focus = { key: 'reminder:second' }
    const initial = props({ onFocused })
    function Page({ active, follow }: { active: boolean; follow?: boolean }) {
      const reminders = usePendingReminders(bridge, active)
      return active ? <ForYou {...initial} reminders={reminders} focus={follow ? focus : null} /> : null
    }

    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    try {
      const view = render(<Page active />)
      await screen.findByText(old.message)
      view.rerender(<Page active={false} />)
      await emit({ kind: 'reminders', ids: ['second'] })
      expect(read.mock.calls).toEqual([[undefined]])

      hidden.mockReturnValue(true)
      view.rerender(<Page active follow />)
      expect(screen.queryByText(old.message)).not.toBeInTheDocument()
      expect(onFocused).not.toHaveBeenCalled()
      expect(read.mock.calls).toEqual([[undefined]])

      hidden.mockReturnValue(false)
      fireEvent(document, new Event('visibilitychange'))
      expect(read.mock.calls).toEqual([[undefined], [undefined]])
      expect(onFocused).not.toHaveBeenCalled()
      await act(async () => next.resolve([{ ...old, id: 'second', message: 'Review the second draft' }]))
      expect(section('Reminders').getByRole('listitem')).toHaveAttribute('data-flash')
      expect(onFocused).toHaveBeenCalledTimes(1)
    } finally {
      hidden.mockRestore()
    }
  })

  it('a suggested add with no kind (stored before kinds) reads as Yours, never undefined', () => {
    const old = { id: 's9', op: { op: 'add', text: 'Email the vendor', due: null, from: null }, targetId: null, state: 'pending', createdAt: '2026-11-30T20:00:00.000Z' } as unknown as TodoSuggestion
    const added: TodoSuggestion = { ...old, id: 's10', op: { op: 'add', text: 'Open the workbook later', due: null, from: null, kind: 'check' } }
    render(<ForYou {...props({ suggestions: [old, added] })} />)
    expect(section('Suggested').getByText('Add "Email the vendor" as yours')).toBeInTheDocument()
    expect(section('Suggested').getByText('Add "Open the workbook later" as a check')).toBeInTheDocument()
  })
})
