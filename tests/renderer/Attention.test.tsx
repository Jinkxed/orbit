import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Board, type BoardOrder } from '../../src/renderer/board/Board'
import * as cards from '../../src/renderer/board/SessionCard'
import * as brands from '../../src/renderer/board/brands'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { SHOW_LINKS, type LinkRequest } from '../../src/renderer/links/LinkActions'
import { Attention, type AttentionProps } from '../../src/renderer/plan/Attention'
import { useOrbit } from '../../src/renderer/state/useOrbit'
import { childPinKey, EMPTY_LAYOUT, groupCardKey, pinnedOnBoard } from '../../src/shared/board'
import * as board from '../../src/shared/board'
import * as outside from '../../src/shared/outside'
import type { BoardLayout, OutsideRow } from '../../src/shared/types'
import { broadcasts, outsideRow } from './helpers'

const actions = () => ({
  onViewSession: vi.fn(),
  onSetRowDone: vi.fn(async () => {}),
  onOpenOutside: vi.fn(async () => {}),
  board: { pin: vi.fn(async () => {}) },
  now: Date.now(),
} satisfies Omit<AttentionProps, 'families' | 'layout'>)

const session = (id: string, title: string, options?: Partial<OutsideRow>): OutsideRow => outsideRow({ id, title, ...options })
const tab = (name: string) => screen.getByRole('tab', { name })
const select = (name: string) => fireEvent.click(tab(name))
const row = (name: string) => within(screen.getByRole('listitem', { name }))
const view = (rows: OutsideRow[], props = actions(), layout: BoardLayout = EMPTY_LAYOUT) =>
  <Attention families={outside.sessionFamilies(rows, Date.now(), pinnedOnBoard(layout))} layout={layout} {...props} />

it('keeps every tab usable at zero with keyboard navigation and one panel', () => {
  render(view([]))
  expect(screen.getAllByRole('tab')).toEqual(['Needs You', 'Working', 'Recent', 'Pinned'].map(tab))
  for (const item of screen.getAllByRole('tab')) expect(item).toHaveAccessibleDescription('0')
  expect(tab('Needs You')).toHaveAttribute('aria-selected', 'true')
  tab('Needs You').focus()
  fireEvent.keyDown(tab('Needs You'), { key: 'ArrowRight' })
  expect(tab('Working')).toHaveFocus()
  select('Working')
  expect(screen.getByRole('tabpanel', { name: 'Working' })).toHaveTextContent('No sessions are working right now.')
  select('Pinned')
  expect(screen.getByRole('tabpanel', { name: 'Pinned' })).toHaveTextContent('No pinned sessions.')
  expect(screen.getAllByRole('tabpanel')).toHaveLength(1)
})

it('shows each waiting child and ongoing independent work, opening the exact rows', () => {
  const parent = session('parent', 'Parent analysis', { lastTurn: 'in_progress', processRunning: true })
  const question = session('question', 'Decision on options', { parentId: parent.id, needsYou: true, waitingReason: 'question' })
  const approval = session('approval', 'Approve source read', { parentId: parent.id, needsYou: true, waitingReason: 'approval' })
  const other = session('other', 'Independent work', { lastTurn: 'in_progress', processRunning: true })
  const props = actions()
  const { rerender } = render(view([parent, question, approval, other], props))
  expect(screen.getAllByRole('listitem').map(item => item.getAttribute('aria-label'))).toEqual(['Approve source read', 'Decision on options'])
  expect(row('Decision on options').getByText('Parent analysis')).toBeInTheDocument()
  fireEvent.click(row('Decision on options').getByRole('button', { name: 'Open Decision on options' }))
  expect(props.onViewSession).toHaveBeenCalledExactlyOnceWith(question)

  select('Working')
  expect(row('Parent analysis').getByRole('button', { name: 'Open Parent analysis' })).toBeVisible()
  fireEvent.click(row('Independent work').getByRole('button', { name: 'Open Independent work' }))
  expect(props.onViewSession).toHaveBeenLastCalledWith(other)

  const resumed = { ...question, needsYou: false, lastTurn: 'in_progress', processRunning: true } satisfies OutsideRow
  rerender(view([parent, resumed, approval, other], props))
  expect(row('Decision on options').getByRole('button', { name: 'Open Decision on options' })).toBeVisible()
  select('Needs You')
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  expect(row('Approve source read').getByText('Approval')).toBeInTheDocument()
})

it('distinguishes idle, final reply and marked done and includes direct child and group-member pins', async () => {
  const idle = session('idle', 'Idle work', { lastTurn: null, seenAt: new Date(Date.now() + 60_000).toISOString() })
  const final = session('outcome', 'Finished reply')
  const done = session('done', 'Reviewed work', { markedDoneAt: new Date(Date.now() + 60_000).toISOString() })
  const child = session('child', 'Pinned side session', { parentId: idle.id })
  const archived = session('archive', 'Unpinned done work', { markedDoneAt: done.markedDoneAt })
  const groupId = 'research'
  const layout = {
    groups: [{ id: groupId, label: 'Research' }],
    groupOf: { [done.cardKey]: groupId },
    pinned: [childPinKey(child.cardKey), groupCardKey(groupId)],
  }
  const props = actions()
  render(view([idle, final, done, child, archived], props, layout))

  select('Recent')
  expect(row('Idle work').queryByText('New output')).toBeNull()
  expect(row('Finished reply').getByText('New output')).toBeInTheDocument()
  expect(row('Reviewed work').getByRole('button', { name: 'Unpin Research', pressed: true })).toBeVisible()
  expect(row('Unpinned done work').getByRole('button', { name: 'Mark Unpinned done work done', pressed: true })).toBeVisible()
  expect(row('Idle work').getByRole('button', { name: 'Pin Idle work', pressed: false })).toBeVisible()
  await act(async () => fireEvent.click(row('Reviewed work').getByRole('button', { name: 'Mark Reviewed work done', pressed: true })))
  await act(async () => fireEvent.click(row('Idle work').getByRole('button', { name: 'Mark Idle work done', pressed: false })))
  expect(props.onSetRowDone.mock.calls).toEqual([[done, false], [idle, true]])

  select('Pinned')
  expect(screen.getAllByRole('listitem')).toHaveLength(2)
  await act(async () => fireEvent.click(row('Pinned side session').getByRole('button', { name: 'Unpin Pinned side session' })))
  await act(async () => fireEvent.click(row('Reviewed work').getByRole('button', { name: 'Unpin Research' })))
  expect(props.board.pin.mock.calls).toEqual([[childPinKey(child.cardKey), false], [groupCardKey(groupId), false]])
})

it('shares the session menu, durable links and updated callbacks without offering reply imports', async () => {
  const final = session('outcome', 'Finished reply', { provider: 'codex' })
  const starting = session('run-start', 'Starting work', { kind: 'run', cardKey: 'run:run-start', lastTurn: null, opensIn: null })
  const before = actions()
  const current = actions()
  const { rerender } = render(view([final, starting], before))
  select('Recent')
  const show = vi.fn((event: Event) => (event as CustomEvent<LinkRequest>).detail.address)
  window.addEventListener(SHOW_LINKS, show)
  onTestFinished(() => window.removeEventListener(SHOW_LINKS, show))
  expect(screen.queryByRole('button', { name: /Use latest reply/ })).toBeNull()
  expect(row('Starting work').queryByRole('button', { name: /More actions/ })).toBeNull()
  fireEvent.click(row('Finished reply').getByRole('button', { name: /More actions/ }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Linked work' }))
  expect(show).toHaveReturnedWith({ url: 'orbit://session/codex/outcome' })
  rerender(view([final, starting], current))
  fireEvent.click(row('Finished reply').getByRole('button', { name: 'Open Finished reply' }))
  expect(current.onViewSession).toHaveBeenCalledExactlyOnceWith(final)
  expect(before.onViewSession).not.toHaveBeenCalled()
})

it('keeps Home and Plan in the same working order through tool calls, navigation and new arrivals', () => {
  const order: BoardOrder = new Map()
  const props = actions()
  const working = (id: string, seconds: number) => {
    const at = new Date(props.now - seconds * 1000).toISOString()
    return session(id, id, { lastTurn: 'in_progress', processRunning: true, recordActivityAt: at, lastActivityAt: at })
  }
  const a = working('Alpha', 1), b = working('Beta', 2), c = working('Gamma', 3)
  const renderView = (home: boolean, rows: OutsideRow[]) => {
    const shared = { ...props, order, families: outside.sessionFamilies(rows, props.now, pinnedOnBoard(EMPTY_LAYOUT)), layout: EMPTY_LAYOUT }
    return home ? <Board {...shared} board={undefined} /> : <Attention {...shared} />
  }
  const { rerender } = render(renderView(true, [a, b, c]))
  const titles = () => Array.from(document.querySelectorAll('[data-card-key]'), li => li.getAttribute('aria-label'))
  const initial = ['Alpha', 'Beta', 'Gamma']
  expect(titles()).toEqual(initial)
  const homeClass = screen.getByRole('listitem', { name: 'Alpha' }).className
  rerender(renderView(false, [a, b, working('Gamma', 0)]))
  select('Working')
  expect(titles()).toEqual(initial)
  expect(screen.getByRole('listitem', { name: 'Alpha' }).className).toBe(homeClass)
  expect(screen.queryByText('Use reply')).toBeNull()
  rerender(renderView(false, [a, working('Beta', 0), c]))
  expect(titles()).toEqual(initial)
  const d = working('Delta', 4)
  rerender(renderView(false, [a, b, c, d]))
  expect(titles()).toEqual(['Delta', ...initial])
  rerender(renderView(true, [a, b, working('Gamma', 0), d]))
  expect(titles()).toEqual(['Delta', ...initial])
})

it('holds individual working children in place when another child becomes newest', () => {
  const props = actions()
  const parent = session('parent', 'Parent')
  const child = (id: string, seconds: number) => {
    const at = new Date(props.now - seconds * 1000).toISOString()
    return session(id, id, { parentId: parent.id, lastTurn: 'in_progress', processRunning: true, lastActivityAt: at, recordActivityAt: at })
  }
  const show = (age: number) => view([parent, child('First', 1), child('Second', age)], props)
  const { rerender } = render(show(2))
  select('Working')
  const titles = () => screen.getAllByRole('listitem').map(li => li.getAttribute('aria-label'))
  expect(titles()).toEqual(['First', 'Second'])
  rerender(show(0))
  expect(titles()).toEqual(['First', 'Second'])
})

it('unpins the actual group when the parent of a grouped child is absent', async () => {
  const props = actions()
  const child = session('child', 'Independent child', { parentId: 'missing-parent' })
  const other = session('other', 'Other')
  const group = groupCardKey('research')
  render(view([child, other], props, {
    groups: [{ id: 'research', label: 'Research' }],
    groupOf: { [child.cardKey]: 'research', [other.cardKey]: 'research' }, pinned: [group],
  }))
  select('Pinned')
  await act(async () => fireEvent.click(row('Independent child').getByRole('button', { name: 'Unpin Research' })))
  expect(props.board.pin).toHaveBeenCalledExactlyOnceWith(group, false)
})

it('classifies one affected family and renders one changed child at scale, including hidden catch-up', async () => {
  const rows = new Map<string, OutsideRow>()
  for (let i = 0; i < 20; i++) {
    const parent = session(`parent-${i}`, `Parent ${i}`, { needsYou: true })
    rows.set(parent.id, parent)
    for (let j = 0; j < (i < 10 ? 8 : 7); j++) {
      const child = session(`child-${i}-${j}`, `Child ${i}.${j}`, { parentId: parent.id, needsYou: true })
      rows.set(child.id, child)
    }
  }
  const bridge = createFixtureBridge()
  const fire = broadcasts(bridge)
  const list = vi.spyOn(bridge.outside, 'list').mockImplementation(async ids => ids ? ids.flatMap(id => rows.get(id) ?? []) : [...rows.values()])
  const familyReads = vi.spyOn(outside, 'familyMembers')
  const arrange = vi.spyOn(board, 'arrangeBoard')
  const cardRenders = vi.spyOn(cards, 'SessionCard')
  const rowRenders = vi.spyOn(brands, 'HostBadge')
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  onTestFinished(() => { vi.restoreAllMocks() })
  const props = actions()
  function ProjectedAttention() {
    const { projection } = useOrbit(bridge)
    return <Attention families={projection.families} layout={projection.layout} {...props} now={projection.now} />
  }
  await act(async () => { render(<ProjectedAttention />) })
  expect(rows.size).toBe(170)
  expect(screen.getAllByRole('listitem')).toHaveLength(170)
  expect(familyReads).toHaveBeenCalledTimes(20)
  expect(cardRenders).toHaveBeenCalledTimes(170)
  expect(rowRenders).toHaveBeenCalledTimes(170)

  const rename = (id: string, title: string) => rows.set(id, { ...rows.get(id)!, title })
  const clear = () => { arrange.mockClear(); list.mockClear(); familyReads.mockClear(); cardRenders.mockClear(); rowRenders.mockClear() }
  clear()
  rename('child-3-5', 'Visible update')
  await fire({ kind: 'outside', outsideIds: ['child-3-5'] })
  expect(list.mock.calls).toEqual([[['child-3-5']]])
  expect(familyReads.mock.calls.map(([family]) => family.row.id)).toEqual(['parent-3'])
  expect(cardRenders).toHaveBeenCalledTimes(1)
  expect(rowRenders).toHaveBeenCalledTimes(1)
  expect(row('Visible update').getByRole('button', { name: 'Open Visible update' })).toBeInTheDocument()

  clear()
  hidden.mockReturnValue(true)
  for (const title of ['Pending update', 'Caught up']) {
    rename('child-12-6', title)
    await fire({ kind: 'outside', outsideIds: ['child-12-6'] })
  }
  expect(list).not.toHaveBeenCalled()
  expect(familyReads).not.toHaveBeenCalled()
  expect(cardRenders).not.toHaveBeenCalled()
  expect(rowRenders).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(list).toHaveBeenCalledTimes(1)
  expect(familyReads.mock.calls.map(([family]) => family.row.id)).toEqual(['parent-12'])
  expect(cardRenders).toHaveBeenCalledTimes(1)
  expect(rowRenders).toHaveBeenCalledTimes(1)
  expect(row('Caught up').getByRole('button', { name: 'Open Caught up' })).toBeInTheDocument()

  select('Working')
  clear()
  rename('child-19-6', 'Off-tab update')
  await fire({ kind: 'outside', outsideIds: ['child-19-6'] })
  expect(familyReads.mock.calls.map(([family]) => family.row.id)).toEqual(['parent-19'])
  expect(arrange).not.toHaveBeenCalled()
  expect(cardRenders).not.toHaveBeenCalled()
  expect(rowRenders).not.toHaveBeenCalled()
})

it('mounts only the requested pages of Recent and keeps the full count', () => {
  const rows = Array.from({ length: 210 }, (_, i) => session(String(i), 'Result ' + i))
  const cards = vi.spyOn(brands, 'HostBadge')
  onTestFinished(() => { vi.restoreAllMocks() })
  render(view(rows))
  expect(tab('Recent')).toHaveAccessibleDescription('210')
  select('Recent')
  expect(cards).toHaveBeenCalledTimes(100)
  fireEvent.click(screen.getByRole('button', { name: 'Show more sessions' }))
  expect(cards).toHaveBeenCalledTimes(200)
  fireEvent.click(screen.getByRole('button', { name: 'Show more sessions' }))
  expect(cards).toHaveBeenCalledTimes(210)
  expect(screen.queryByText('Show more sessions')).toBeNull()
})
