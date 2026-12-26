import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as brands from '../../src/renderer/board/brands'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { SHOW_LINKS, type LinkRequest } from '../../src/renderer/links/LinkActions'
import { Attention, type AttentionProps } from '../../src/renderer/plan/Attention'
import { useOrbit } from '../../src/renderer/state/useOrbit'
import { childPinKey, EMPTY_LAYOUT, groupCardKey, pinnedOnBoard } from '../../src/shared/board'
import * as outside from '../../src/shared/outside'
import type { BoardLayout, OutsideRow } from '../../src/shared/types'
import { broadcasts, outsideRow } from './helpers'

const actions = () => ({
  onViewSession: vi.fn(),
  onSetRowDone: vi.fn(async () => {}),
  onUseReply: vi.fn(),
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
  expect(row('Parent analysis').getByText('Working')).toBeInTheDocument()
  fireEvent.click(row('Independent work').getByRole('button', { name: 'Open Independent work' }))
  expect(props.onViewSession).toHaveBeenLastCalledWith(other)

  const resumed = { ...question, needsYou: false, lastTurn: 'in_progress', processRunning: true } satisfies OutsideRow
  rerender(view([parent, resumed, approval, other], props))
  expect(row('Decision on options').getByText('Working')).toBeInTheDocument()
  select('Needs You')
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  expect(row('Approve source read').getByText('Approval')).toBeInTheDocument()
})

it('distinguishes idle, final reply and marked done and includes direct child and group-member pins', async () => {
  const idle = session('idle', 'Idle work', { lastTurn: null })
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
  expect(row('Idle work').getByText('Idle')).toBeInTheDocument()
  expect(row('Finished reply').getByText('Final reply')).toBeInTheDocument()
  expect(row('Reviewed work').getByText('Done')).toBeInTheDocument()
  expect(row('Reviewed work').getByText('Pinned')).toBeInTheDocument()
  expect(row('Unpinned done work').getByText('Done')).toBeInTheDocument()
  expect(row('Idle work').queryByText('Pinned')).toBeNull()
  await act(async () => fireEvent.click(row('Reviewed work').getByRole('button', { name: 'Mark Reviewed work done', pressed: true })))
  await act(async () => fireEvent.click(row('Idle work').getByRole('button', { name: 'Mark Idle work done', pressed: false })))
  expect(props.onSetRowDone.mock.calls).toEqual([[done, false], [idle, true]])

  select('Pinned')
  expect(screen.getAllByRole('listitem')).toHaveLength(2)
  expect(row('Pinned side session').getByText('Pinned')).toBeInTheDocument()
  expect(row('Reviewed work').getByText('Done')).toBeInTheDocument()
})

it('passes durable session links and imports only after choosing a destination', () => {
  const final = session('outcome', 'Finished reply', { provider: 'codex' })
  const starting = session('run-start', 'Starting work', { kind: 'run', cardKey: 'run:run-start', lastTurn: null })
  const before = actions()
  const current = actions()
  const { rerender } = render(view([final, starting], before))
  select('Recent')
  const show = vi.fn((event: Event) => (event as CustomEvent<LinkRequest>).detail.address)
  window.addEventListener(SHOW_LINKS, show)
  onTestFinished(() => window.removeEventListener(SHOW_LINKS, show))
  fireEvent.click(row('Finished reply').getByRole('button', { name: 'Linked work' }))
  expect(show).toHaveReturnedWith({ url: 'orbit://session/codex/outcome' })
  expect(row('Starting work').queryByRole('button', { name: 'Linked work' })).toBeNull()

  const trigger = row('Finished reply').getByRole('button', { name: 'Use latest reply from Finished reply' })
  fireEvent.click(trigger)
  expect(before.onUseReply).not.toHaveBeenCalled()
  rerender(view([final, starting], current))
  const menu = () => screen.getByRole('menu', { name: 'Use latest reply from Finished reply' })
  fireEvent.keyDown(menu(), { key: 'Enter' })
  expect(current.onUseReply).toHaveBeenCalledExactlyOnceWith(final, 'day')
  expect(trigger).toHaveFocus()
  fireEvent.click(trigger)
  fireEvent.click(within(menu()).getByRole('menuitem', { name: 'Review inbox replies' }))
  expect(current.onUseReply).toHaveBeenLastCalledWith(final, 'workflows')
  expect(before.onUseReply).not.toHaveBeenCalled()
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
  const rowRenders = vi.spyOn(brands, 'HostMark')
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  onTestFinished(() => { vi.restoreAllMocks() })
  const props = actions()
  function ProjectedAttention() {
    const { projection } = useOrbit(bridge)
    return <Attention families={projection.families} layout={projection.layout} {...props} />
  }
  await act(async () => { render(<ProjectedAttention />) })
  expect(rows.size).toBe(170)
  expect(screen.getAllByRole('listitem')).toHaveLength(170)
  expect(familyReads).toHaveBeenCalledTimes(20)
  expect(rowRenders).toHaveBeenCalledTimes(170)

  const rename = (id: string, title: string) => rows.set(id, { ...rows.get(id)!, title })
  const clear = () => { list.mockClear(); familyReads.mockClear(); rowRenders.mockClear() }
  clear()
  rename('child-3-5', 'Visible update')
  await fire({ kind: 'outside', outsideIds: ['child-3-5'] })
  expect(list.mock.calls).toEqual([[['child-3-5']]])
  expect(familyReads.mock.calls.map(([family]) => family.row.id)).toEqual(['parent-3'])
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
  expect(rowRenders).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(list).toHaveBeenCalledTimes(1)
  expect(familyReads.mock.calls.map(([family]) => family.row.id)).toEqual(['parent-12'])
  expect(rowRenders).toHaveBeenCalledTimes(1)
  expect(row('Caught up').getByRole('button', { name: 'Open Caught up' })).toBeInTheDocument()

  select('Working')
  clear()
  rename('child-19-6', 'Off-tab update')
  await fire({ kind: 'outside', outsideIds: ['child-19-6'] })
  expect(familyReads.mock.calls.map(([family]) => family.row.id)).toEqual(['parent-19'])
  expect(rowRenders).not.toHaveBeenCalled()
})
