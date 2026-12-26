import { act, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PreviousPages } from '../../src/renderer/board/previousPages'
import { savedLap } from '../../src/renderer/board/useVictoryLap'
import { EMPTY_LAYOUT } from '../../src/shared/board'
import { Board, type BoardProps } from '../../src/renderer/board/Board'
import { Covered } from '../../src/renderer/state/covered'
import * as signals from '../../src/renderer/state/signals'
import { PreviousPosition } from '../../src/renderer/board/PreviousWork'
import { sessionFamilies } from '../../src/shared/outside'
import { outsideRow } from './helpers'

const now = Date.parse('2026-11-30T12:00:00Z')
const rows = Array.from({ length: 370 }, (_, i) => outsideRow({
  id: 'past-' + i, title: 'Example ' + i, lastActivityAt: new Date(now - (1800 + i) * 60000).toISOString(),
  provider: i % 2 ? 'codex' : 'claude',
}))
const families = sessionFamilies(rows, now)
const board = (props: BoardProps = {}, covered = false) => (
  <Covered.Provider value={covered}>
    <Board now={now} families={families} {...props} />
  </Covered.Provider>
)
const mounted = () => [...document.querySelectorAll<HTMLElement>('[data-board-column="previous"] > [data-card-key]')]
const keys = () => mounted().map(el => el.dataset.cardKey)
const expected = (start: number, end: number) => rows.slice(start, end).map(r => r.cardKey)
beforeEach(() => vi.stubGlobal('CSS', { escape: (key: string) => key }))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// Give jsdom Home's single scrollport. Its child list moves as Home scrolls.
function viewport(root: HTMLElement) {
  Object.defineProperty(root, 'clientHeight', { value: 600 })
  const list = root.querySelector<HTMLElement>('[data-board-column="previous"]')!
  const read = vi.spyOn(list, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -root.scrollTop, 300, 37000))
  function scroll(top: number) {
    root.scrollTop = top
    fireEvent.scroll(root)
  }
  return { read, scroll }
}

it('keeps the count, draws only the nearest batches and skips a distant edit', () => {
  const signalsRendered = vi.spyOn(signals, 'CardSignals')
  const tasks = { selected: false, count: 0, select: vi.fn(), content: null }
  const view = render(board({ tasks }))
  expect(view.getByRole('button', { name: 'Show Previous work' })).toHaveTextContent('370')
  expect(keys()).toEqual(expected(0, 20))
  expect(signalsRendered).toHaveBeenCalledTimes(20)
  signalsRendered.mockClear()
  const edited = rows.slice()
  edited[369] = { ...rows[369]!, title: 'Oldest renamed' }
  view.rerender(board({ tasks, families: sessionFamilies(edited, now) }))
  expect(signalsRendered).not.toHaveBeenCalled()
  const { scroll } = viewport(view.container)
  scroll(1150)
  expect(keys()).toEqual(expected(0, 40))
  expect(signalsRendered).toHaveBeenCalledTimes(20)
  scroll(4500)
  expect(keys()).toEqual(expected(40, 60))
  scroll(36400)
  expect(keys()).toEqual(expected(360, 370))
  expect(view.getByText('Oldest renamed')).toBeInTheDocument()
  scroll(0)
  expect(keys()).toEqual(expected(0, 20))
  view.rerender(board({ tasks: { ...tasks, selected: true } }))
  expect(mounted()).toHaveLength(0)
  view.rerender(board({ fold: { collapsed: true, error: null, onChange: vi.fn() } }))
  expect(mounted()).toHaveLength(0)
})

it('uses measured page heights and suspends scroll reads while covered', () => {
  const view = render(board())
  const { read, scroll } = viewport(view.container)
  vi.spyOn(mounted()[19]!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 1900, 300, 700))
  view.rerender(board({}, true))
  read.mockClear()
  scroll(1300)
  expect(read).not.toHaveBeenCalled()
  view.rerender(board())
  expect(keys()).toEqual(expected(0, 20))
  scroll(1800)
  expect(keys()).toEqual(expected(0, 40))
})

it('reveals a distant card directly, filters the full list and retains keyboard focus on a jump', () => {
  const view = render(board({ focus: { cardKey: rows[368]!.cardKey } }))
  expect(mounted().find(el => el.dataset.cardKey === rows[368]!.cardKey)).toHaveAttribute('data-flash')
  expect(mounted().length).toBeLessThanOrEqual(40)
  view.rerender(board())
  const { scroll } = viewport(view.container)
  const button = mounted()[0]!.querySelector('button')!
  act(() => button.focus())
  scroll(36400)
  expect(button).toHaveFocus()
  expect(keys()).toContain(rows[369]!.cardKey)
  act(() => button.blur())
  scroll(0)
  fireEvent.click(view.getByRole('button', { name: 'OpenAI only' }))
  expect(keys()).toEqual(rows.filter(r => r.provider === 'codex').slice(0, 20).map(r => r.cardKey))
})

it('restores the visible card on Back even when a new card changed its index', () => {
  const previousPosition = new PreviousPosition()
  const view = render(board({ previousPosition }))
  const { scroll } = viewport(view.container)
  scroll(4500)
  const anchor = mounted()[5]!
  vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -30, 300, 100))
  view.rerender(<div />)
  expect(previousPosition.previous?.anchor).toMatchObject({ key: rows[45]!.cardKey, offset: -30 })
  const original = HTMLElement.prototype.getBoundingClientRect
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement) {
    if (this.dataset.cardKey === rows[45]!.cardKey) return new DOMRect(0, 4600 - view.container.scrollTop, 300, 100)
    if (this.dataset.boardColumn) return new DOMRect(0, -view.container.scrollTop, 300, 37100)
    return original.call(this)
  })
  view.container.scrollTop = 0
  const added = outsideRow({ id: 'added', lastActivityAt: new Date(now - 1700 * 60000).toISOString() })
  view.rerender(board({ previousPosition, families: sessionFamilies([added, ...rows], now) }))
  expect(keys()).toContain(rows[45]!.cardKey)
  expect(view.container.scrollTop).toBe(4630)
})

it('restores the shared Home scroll offset below a short Previous work column', () => {
  const previousPosition = new PreviousPosition()
  const props = { previousPosition, families: families.slice(0, 3) }
  const view = render(board(props))
  viewport(view.container).scroll(900)
  view.rerender(<div />)
  view.container.scrollTop = 0
  view.rerender(board(props))
  expect(view.container.scrollTop).toBe(900)
})

it('keeps the keyboard neighbor and the same focused card after a page boundary shifts', () => {
  const view = render(board())
  const { scroll } = viewport(view.container)
  const button = mounted()[19]!.querySelector('button')!
  act(() => button.focus())
  scroll(36400)
  expect(keys()).toContain(rows[20]!.cardKey)
  const added = outsideRow({ id: 'newest', lastActivityAt: new Date(now - 1700 * 60000).toISOString() })
  view.rerender(board({ families: sessionFamilies([added, ...rows], now) }))
  expect(button).toHaveFocus()
  expect(keys()).toContain(rows[369]!.cardKey)
})

it('keeps group and side session disclosure choices through unmounts', () => {
  const layout = { groups: [{ id: 'g', label: 'Trips' }], groupOf: { [rows[1]!.cardKey]: 'g', [rows[2]!.cardKey]: 'g' }, pinned: [] }
  const child = outsideRow({ id: 'child', parentId: rows[0]!.id, lastActivityAt: rows[0]!.lastActivityAt })
  const view = render(board({ layout, families: sessionFamilies([...rows, child], now) }))
  const { scroll } = viewport(view.container)
  fireEvent.click(view.getByRole('button', { name: '2 sessions' }))
  fireEvent.click(view.getByRole('button', { name: '1 side session' }))
  scroll(36400)
  expect(keys()).not.toContain('group:g')
  scroll(0)
  expect(view.getByRole('button', { name: '2 sessions' })).toHaveAttribute('aria-expanded', 'false')
  expect(view.getByRole('button', { name: '1 side session' })).toHaveAttribute('aria-expanded', 'true')
})

it('mounts the offscreen destination for a completion arriving from a thread', () => {
  const row = rows[345]!
  const done = rows.map(r => r === row ? { ...r, markedDoneAt: new Date(now).toISOString() } : r)
  const reveal = vi.spyOn(Element.prototype, 'scrollIntoView')
  const view = render(board({ families: sessionFamilies(done, now), victoryLap: savedLap(row, EMPTY_LAYOUT, [row]) }))
  const card = mounted().find(el => el.dataset.cardKey === row.cardKey)
  expect(card).toBeDefined()
  expect(reveal.mock.instances).toContain(card)
  expect(mounted().length).toBeLessThanOrEqual(40)
  viewport(view.container).scroll(0)
  expect(keys()).toEqual(expected(0, 20))
  fireEvent.click(view.getByRole('button', { name: 'OpenAI only' }))
  expect(mounted()).toHaveLength(20)
  expect(keys()).not.toContain(row.cardKey)
})

it('indexes measured full and partial pages without walking intervening cards', () => {
  const pages = new PreviousPages()
  pages.measure(0, 41, 1700)
  pages.measure(2, 41, 700)
  expect(pages.offset(3, 41)).toBe(4400)
  pages.measure(0, 41, 1900)
  expect(pages.offset(3, 41)).toBe(4600)
  expect(pages.pageAt(3899, 41)).toBe(1)
  expect(pages.pageAt(3900, 41)).toBe(2)
  expect(pages.offset(3, 60)).toBe(5900)
  const offsets = vi.spyOn(pages, 'offset')
  pages.measure(990, 20000, 2500)
  expect(pages.pageAt(1982400, 20000)).toBe(991)
  expect(offsets.mock.calls.length).toBeLessThanOrEqual(12)
})

it.each([19, 20])('retains focus when %i cards grow past the first batch', count => {
  const view = render(board({ families: families.slice(0, count) }))
  const button = mounted()[count - 1]!.querySelector('button')!
  act(() => button.focus())
  const added = Array.from({ length: 21 - count }, (_, i) =>
    outsideRow({ id: 'added-' + i, lastActivityAt: new Date(now - 1700 * 60000).toISOString() }))
  view.rerender(board({ families: sessionFamilies([...added, ...rows.slice(0, count)], now) }))
  expect(button).toHaveFocus()
})

it('preserves a closed group at the top through filtering and Back', () => {
  const layout = { groups: [{ id: 'g', label: 'Trips' }], groupOf: { [rows[1]!.cardKey]: 'g', [rows[3]!.cardKey]: 'g' }, pinned: [] }
  const previousPosition = new PreviousPosition()
  const view = render(board({ layout, previousPosition }))
  const group = () => view.getByRole('button', { name: '2 sessions' })
  fireEvent.click(group())
  fireEvent.click(view.getByRole('button', { name: 'OpenAI only' }))
  expect(group()).toHaveAttribute('aria-expanded', 'false')
  view.rerender(<div />)
  view.rerender(board({ layout, previousPosition }))
  expect(group()).toHaveAttribute('aria-expanded', 'false')
})

it('restores the shared scroll position when Previous work was folded', () => {
  const props = { previousPosition: new PreviousPosition(), fold: { collapsed: true, error: null, onChange: vi.fn() } }
  const view = render(board(props))
  view.container.scrollTop = 850
  view.rerender(<div />)
  view.container.scrollTop = 0
  view.rerender(board(props))
  expect(view.container.scrollTop).toBe(850)
  expect(mounted()).toHaveLength(0)
})
