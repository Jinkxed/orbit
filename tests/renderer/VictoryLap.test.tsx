import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { partitionCards } from '../../src/renderer/board/boardCards'
import { useVictoryLap } from '../../src/renderer/board/useVictoryLap'
import { arrangeBoard, boardFamilies, EMPTY_LAYOUT } from '../../src/shared/board'
import { outsideRow } from './helpers'

const top = outsideRow({ id: 'parent', firstMessage: 'Harbor outline' })
const child = outsideRow({ id: 'child', firstMessage: 'Harbor notes', parentId: top.id })
const laps = '[data-victory-lap]'
const findLap = () => document.querySelector(laps)
const doneButton = () => screen.findByRole('button', { name: 'Mark Harbor outline done' })
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const previousCard = async () => within(await screen.findByRole('region', { name: 'Previous work' })).findByRole('listitem', { name: 'Harbor outline' })

beforeEach(() => {
  // jsdom lacks CSS.escape. These fixture keys contain no quotes or backslashes.
  vi.stubGlobal('CSS', { escape: (key: string) => key })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Home Victory lap', () => {
  it('runs once on the destination card after Done is recorded, and clears at animation end', async () => {
    const bridge = createFixtureBridge({ outside: [top, outsideRow({ id: 'other', firstMessage: 'A different session' })] })
    const save = bridge.outside.setDone
    let release!: () => void
    vi.spyOn(bridge.outside, 'setDone').mockImplementationOnce((id, done) => new Promise((resolve) => {
      release = () => resolve(save(id, done))
    }))
    render(<App bridge={bridge} />)
    fireEvent.click(await doneButton())
    expect(findLap()).toBeNull()
    await act(async () => release())
    const card = await previousCard()
    const lap = card.querySelector(laps)!
    expect(lap).toHaveAttribute('aria-hidden', 'true')
    expect(document.querySelectorAll(laps)).toHaveLength(1)
    fireEvent.animationEnd(lap.firstElementChild!)
    expect(findLap()).toBe(lap)
    fireEvent.animationEnd(lap)
    expect(findLap()).toBeNull()
    await act(async () => bridge.addOutside(outsideRow({ id: 'fresh' })))
    expect(findLap()).toBeNull()
    fireEvent.click(await doneButton())
    await waitFor(async () => expect(await doneButton()).toHaveAttribute('aria-pressed', 'false'))
    expect(findLap()).toBeNull()
  })

  it('looks up just the pending card on an unrelated update and follows a late native key', () => {
    const run = outsideRow({ id: 'harbor', kind: 'run', cardKey: 'run:harbor' })
    const page = { current: document.body.appendChild(document.createElement('div')) }
    const { rerender } = render(<div data-card-key={run.cardKey} />, { container: page.current })
    const snapshot = (row: typeof run) => {
      const families = boardFamilies([row, outsideRow({ id: 'unrelated' })], EMPTY_LAYOUT, Date.now())
      const cards = partitionCards(arrangeBoard(families, EMPTY_LAYOUT))
      const lookup = vi.spyOn(cards.byId, 'get')
      return { families, cards, lookup }
    }
    const { result, rerender: update } = renderHook(
      ({ families, cards }) => useVictoryLap(page, families, cards, EMPTY_LAYOUT),
      { initialProps: snapshot(run) },
    )
    const saved = result.current(run, true)!
    saved([run])
    const otherChange = snapshot(run)
    update(otherChange)
    expect(otherChange.lookup.mock.calls).toEqual([[run.id]])
    expect(findLap()).toBeNull()
    const done = { ...run, cardKey: 'claude:harbor', markedDoneAt: new Date().toISOString() }
    rerender(<div data-card-key={done.cardKey} />)
    const moved = snapshot(done)
    update(moved)
    expect(moved.lookup.mock.calls).toEqual([[run.id]])
    expect(findLap()).toBeInTheDocument()
    fireEvent.animationEnd(findLap()!)
    update(snapshot(done))
    expect(findLap()).toBeNull()
  })

  it.each(['row', 'layout', 'saved row', 'other group', 'visible duplicate', 'regroup', 'ungroup'])('keeps a pending lap only for its group with %s first', (first) => {
    const run = outsideRow({ id: 'harbor', kind: 'run', cardKey: 'run:harbor' })
    const done = { ...run, cardKey: 'claude:harbor', markedDoneAt: new Date().toISOString() }
    const other = outsideRow({ id: 'pier', markedDoneAt: done.markedDoneAt, lastActivityAt: run.lastActivityAt })
    const page = { current: document.body.appendChild(document.createElement('div')) }
    render(<div data-card-key="group:port" />, { container: page.current })
    const { result, rerender } = renderHook(({ row, key }) => {
      const layout = !key ? EMPTY_LAYOUT : { ...EMPTY_LAYOUT, groups: [{ id: 'port', label: 'Port' }], groupOf: { [other.cardKey]: 'port', [key]: 'port' } }
      const rows = [row, other]
      if (first === 'visible duplicate' && row.cardKey === run.cardKey) {
        rows.push(outsideRow({ id: 'duplicate', cardKey: done.cardKey }))
        layout.groupOf[done.cardKey] = 'port'
      }
      if (first === 'other group' && key === run.cardKey) {
        const open = outsideRow({ id: 'open' })
        rows.push(open)
        layout.groups.push({ id: 'bay', label: 'Bay' })
        layout.groupOf[done.cardKey] = layout.groupOf[open.cardKey] = 'bay'
      }
      const families = boardFamilies(rows, layout, Date.now())
      const cards = partitionCards(arrangeBoard(families, layout))
      return useVictoryLap(page, families, cards, layout)
    }, { initialProps: { row: run, key: run.cardKey } })
    const saved = result.current(run, true)!
    saved([run])
    if (first === 'ungroup') rerender({ row: run, key: '' })
    else if (first === 'saved row' || first === 'visible duplicate' || first === 'regroup') rerender({ row: { ...done, cardKey: run.cardKey }, key: done.cardKey })
    else if (first === 'layout') rerender({ row: run, key: done.cardKey })
    else rerender({ row: done, key: run.cardKey })
    expect(findLap()).toBeNull()
    if (first === 'regroup') rerender({ row: { ...done, cardKey: run.cardKey }, key: run.cardKey })
    else rerender({ row: done, key: done.cardKey })
    expect(document.querySelectorAll(laps)).toHaveLength(first === 'ungroup' || first === 'regroup' ? 0 : 1)
  })

  it('celebrates Mark all done once after a cancel, a partial completion, and a failed batch', async () => {
    const bridge = createFixtureBridge({ outside: [top, child] })
    const markAll = vi.spyOn(bridge.board, 'markDone').mockRejectedValueOnce(new Error('store is locked'))
    render(<App bridge={bridge} />)
    fireEvent.click(await doneButton())
    expect(findLap()).toBeNull()
    click('Cancel')
    expect(markAll).not.toHaveBeenCalled()
    expect(findLap()).toBeNull()
    fireEvent.click(await doneButton())
    click('Parent only')
    await waitFor(async () => expect(await doneButton()).toHaveAttribute('aria-pressed', 'true'))
    expect(findLap()).toBeNull()
    fireEvent.click(await doneButton())
    click('Mark all done')
    expect(await screen.findByRole('alert')).toHaveTextContent('store is locked')
    expect(findLap()).toBeNull()
    click('Mark all done')
    expect((await previousCard()).querySelector(laps)).toBe(findLap())
    expect(document.querySelectorAll(laps)).toHaveLength(1)
    expect(markAll).toHaveBeenLastCalledWith([{ type: 'outside', id: child.id }])
  })

  it('runs on the group perimeter only after the group is complete', async () => {
    const other = outsideRow({ id: 'other', firstMessage: 'A different session' })
    const bridge = createFixtureBridge({
      outside: [top, other],
      board: { groups: [{ id: 'harbor', label: 'Harbor' }], groupOf: { [top.cardKey]: 'harbor', [other.cardKey]: 'harbor' }, pinned: [] },
    })
    render(<App bridge={bridge} />)
    fireEvent.click(await doneButton())
    await waitFor(async () => expect(await doneButton()).toHaveAttribute('aria-pressed', 'true'))
    expect(findLap()).toBeNull()
    click('Mark A different session done')
    const group = await within(screen.getByRole('region', { name: 'Previous work' })).findByRole('listitem', { name: 'Harbor' })
    expect(findLap()?.parentElement).toBe(group)
  })

  it('traces the original outline once when the destination is folded', async () => {
    const bridge = createFixtureBridge({ outside: [top], settings: { 'ui.board.previousCollapsed': '1' } })
    render(<App bridge={bridge} />)
    fireEvent.click(await doneButton())
    await screen.findByRole('button', { name: 'Expand Previous work' })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark Harbor outline done' })).toBeNull())
    const outline = findLap()!
    expect(outline).toHaveAttribute('data-title', 'Harbor outline')
    expect(outline.parentElement).toHaveAttribute('data-home-board')
    fireEvent.animationEnd(outline)
    click('Expand Previous work')
    expect((await previousCard()).querySelector(laps)).toBeNull()
  })

  it('clears a running lap when the window hides and does not replay it when shown', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    render(<App bridge={createFixtureBridge({ outside: [top] })} />)
    fireEvent.click(await doneButton())
    await previousCard()
    expect(findLap()).toBeInTheDocument()
    visibility.mockReturnValue('hidden')
    fireEvent(document, new Event('visibilitychange'))
    expect(findLap()).toBeNull()
    visibility.mockReturnValue('visible')
    fireEvent(document, new Event('visibilitychange'))
    expect(findLap()).toBeNull()
  })

  it('skips the lap when reduced motion is requested', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
    render(<App bridge={createFixtureBridge({ outside: [top] })} />)
    fireEvent.click(await doneButton())
    await previousCard()
    expect(findLap()).toBeNull()
  })
})
