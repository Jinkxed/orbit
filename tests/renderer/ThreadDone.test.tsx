import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { childPinKey } from '../../src/shared/board'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import type { OutsideRow, WorktreeCleanup } from '../../src/shared/types'
import { findFamilyPanel, sessionRow } from './familyPanel'
import { outsideRow } from './helpers'

const lap = '[data-victory-lap]'
const top = outsideRow({ id: 't', firstMessage: 'Tree ask' })

/** The open thread's heading, while that session's thread shows. */
const onThread = (title = 'Tree ask') => screen.queryByRole('heading', { name: title, level: 1 })

/** The app on the fixture bridge, opened on one session's thread. */
async function openOn(id: string, rows: OutsideRow[] = [top]) {
  const title = rows.find((r) => r.id === id)!.firstMessage
  const bridge = createFixtureBridge({ settings: { 'ui.selected': `session:outside:${id}` }, outside: rows })
  const setDone = vi.spyOn(bridge.outside, 'setDone')
  render(<App bridge={bridge} />)
  await screen.findByRole('heading', { name: title })
  return { bridge, setDone }
}

describe('Mark done from a session thread', () => {
  it('marks the card done and goes back to the board, where it sits in Previous work', async () => {
    const { bridge, setDone } = await openOn('t')
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    const previous = await screen.findByRole('region', { name: 'Previous work' })
    const card = await within(previous).findByRole('listitem', { name: 'Tree ask' })
    expect(within(card).getByRole('button', { name: 'Mark Tree ask done' })).toHaveAttribute('aria-pressed', 'true')
    expect(setDone).toHaveBeenCalledWith('t', true)
    expect(card.querySelector(lap)).toBeInTheDocument()
    expect(document.querySelectorAll(lap)).toHaveLength(1)
    fireEvent.animationEnd(card.querySelector(lap)!)
    await act(async () => bridge.addOutside(outsideRow({ id: 'new' })))
    const settings = screen.getByRole('button', { name: 'Settings' })
    fireEvent.click(settings)
    fireEvent.click(settings)
    expect(document.querySelector(lap)).toBeNull()
    expect(onThread()).not.toBeInTheDocument()
    expect(await bridge.settings.get('ui.selected')).not.toMatch(/^session:/)
  })

  it('waits on Home for a late board refresh, then celebrates just the saved card', async () => {
    const { bridge } = await openOn('t')
    const list = bridge.outside.list
    let release!: () => void
    const ready = new Promise<void>((resolve) => { release = resolve })
    vi.spyOn(bridge.outside, 'list').mockImplementationOnce(async (...args) => {
      await ready
      return list(...args)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    const previous = await screen.findByRole('region', { name: 'Previous work' })
    expect(document.querySelector(lap)).toBeNull()
    await act(async () => release())
    const card = await within(previous).findByRole('listitem', { name: 'Tree ask' })
    expect(card.querySelector(lap)).toBeInTheDocument()
  })

  it.each(['single', 'family', 'waiting side'])('traces the original %s card when Previous work is folded', async (path) => {
    const rows = [top]
    if (path !== 'single') rows.push(outsideRow({
      id: 'c', firstMessage: 'Side ask', parentId: 't', needsYou: path === 'waiting side',
    }))
    const bridge = createFixtureBridge({ settings: { 'ui.board.previousCollapsed': '1' }, outside: rows })
    render(<App bridge={bridge} />)
    const card = await screen.findByRole('listitem', { name: 'Tree ask' })
    const original = card.textContent
    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(new DOMRect(438, 237, 286, 84))
    if (path === 'waiting side') {
      fireEvent.click(within(card).getByRole('button', { name: 'Review Side ask' }))
      fireEvent.click(sessionRow(await findFamilyPanel()))
    } else {
      fireEvent.click(within(card).getByRole('button', { name: 'Open Tree ask' }))
    }
    await screen.findByRole('heading', { name: 'Tree ask' })
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    if (path !== 'single') fireEvent.click(await screen.findByRole('button', { name: 'Mark all done' }))
    await screen.findByRole('button', { name: 'Expand Previous work' })
    await waitFor(() => expect(document.querySelector(lap)).toHaveStyle({
      left: '438px', top: '237px', width: '286px', height: '84px',
    }))
    expect(document.querySelectorAll(lap)).toHaveLength(1)
    const animation = document.querySelector(lap)!
    expect(animation.querySelector('[inert]')?.textContent).toBe(original)
    expect(animation.querySelector('[data-card-key]')).toBeNull()
    fireEvent.animationEnd(animation)
    expect(document.querySelector(lap)).toBeNull()
  })

  it.each(['0', '1'])('keeps the next card visible through a Home reflow (Previous work folded %s)', async (folded) => {
    const outside = ['Above', 'Middle', 'Below'].map((name, i) => outsideRow({
      id: name, firstMessage: name, lastActivityAt: new Date(Date.now() - i * 60_000).toISOString(),
    }))
    const bridge = createFixtureBridge({ settings: { 'ui.board.previousCollapsed': folded }, outside })
    render(<App bridge={bridge} />)
    const middle = await screen.findByRole('listitem', { name: 'Middle' })
    vi.spyOn(middle, 'getBoundingClientRect').mockReturnValue(new DOMRect(438, 237, 286, 84))
    fireEvent.click(within(middle).getByRole('button', { name: 'Open Middle' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Mark done' }))
    const below = await screen.findByRole('listitem', { name: 'Below' })
    await waitFor(() => expect(below.previousElementSibling).toHaveAttribute('data-victory-lap'))
    const animation = below.previousElementSibling!
    expect(animation.previousElementSibling).toHaveAttribute('aria-label', 'Above')
    expect(animation).toHaveTextContent('Middle')
    expect(animation).toHaveStyle({ height: '84px' })
    fireEvent.animationEnd(animation)
    expect(animation).toBeEmptyDOMElement()
    expect(below.previousElementSibling).toBe(animation)
    fireEvent.animationEnd(animation)
    expect(below.previousElementSibling).toHaveAttribute('aria-label', 'Above')
  })

  it('shows the completed title when returning to folded Previous work without unfolding it', async () => {
    const bridge = createFixtureBridge({
      settings: { 'ui.selected': 'session:outside:t', 'ui.board.previousCollapsed': '1' }, outside: [top],
    })
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Mark done' }))
    await screen.findByRole('button', { name: 'Expand Previous work' })
    await waitFor(() => expect(document.querySelector(lap)).toHaveAttribute('data-title', 'Tree ask'))
  })

  it('celebrates a session outside the host filter without clearing the filter', async () => {
    localStorage.setItem('orbit.board.host', 'codex')
    await openOn('t')
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    await waitFor(() => expect(document.querySelector(lap)).toHaveAttribute('data-title', 'Tree ask'))
    expect(screen.getByRole('button', { name: 'OpenAI only' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('listitem', { name: 'Tree ask' })).toBeNull()
  })

  it('celebrates the displayed group when its last visible member finishes in a thread', async () => {
    localStorage.setItem('orbit.board.host', 'claude')
    const other = outsideRow({ id: 'other', provider: 'codex' })
    const bridge = createFixtureBridge({
      settings: { 'ui.selected': 'session:outside:t' },
      outside: [top, other],
      board: { groups: [{ id: 'tree', label: 'Tree' }], groupOf: { [top.cardKey]: 'tree', [other.cardKey]: 'tree' }, pinned: [] },
    })
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Mark done' }))
    const previous = await screen.findByRole('region', { name: 'Previous work' })
    const group = await within(previous).findByRole('listitem', { name: 'Tree' })
    expect(group.querySelector(lap)).toBeInTheDocument()
  })

  it('the bar actions are icons that name themselves: no visible words, the check pressed only once done', async () => {
    await openOn('t')
    for (const name of ['New child session', 'Mark done']) expect(screen.getByRole('button', { name })).toHaveTextContent(/^$/)
    expect(screen.getByRole('button', { name: 'Mark done' })).toHaveAttribute('aria-pressed', 'false')
  })

  it("from a side session, marks only that side session done and stays on its thread", async () => {
    const side = outsideRow({ id: 'c', firstMessage: 'Side ask', parentId: 't' })
    const { setDone } = await openOn('c', [top, side])
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark done' })).toHaveAttribute('aria-pressed', 'true'))
    expect(setDone.mock.calls).toEqual([['c', true]])
    expect(onThread('Side ask')).toBeInTheDocument()
    // The top session, pinned in the panel, is untouched: its own check is still clear.
    fireEvent.click(sessionRow(await findFamilyPanel()))
    await screen.findByRole('heading', { name: 'Tree ask' })
    expect(screen.getByRole('button', { name: 'Mark done' })).toHaveAttribute('aria-pressed', 'false')
  })

  it("each session's check shows its own done: a done top leaves its side session's clear, and the reverse", async () => {
    const active = new Date(Date.now() - 60_000).toISOString()
    const marked = { lastActivityAt: active, recordActivityAt: active, markedDoneAt: new Date().toISOString() }
    const side = outsideRow({ id: 'c', firstMessage: 'Side ask', parentId: 't', lastActivityAt: active, recordActivityAt: active })
    await openOn('c', [{ ...top, ...marked }, side])
    expect(screen.getByRole('button', { name: 'Mark done' })).toHaveAttribute('aria-pressed', 'false')
    cleanup()
    await openOn('c', [{ ...top, lastActivityAt: active, recordActivityAt: active }, { ...side, ...marked }])
    expect(screen.getByRole('button', { name: 'Mark done' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(sessionRow(await findFamilyPanel()))
    await screen.findByRole('heading', { name: 'Tree ask' })
    expect(screen.getByRole('button', { name: 'Mark done' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('a session already done shows its check pressed; pressing it reopens and stays on the thread', async () => {
    const active = new Date(Date.now() - 60_000).toISOString()
    const done = { ...top, lastActivityAt: active, recordActivityAt: active, markedDoneAt: new Date().toISOString() }
    const { setDone } = await openOn('t', [done])
    const check = screen.getByRole('button', { name: 'Mark done' })
    expect(check).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(check)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark done' })).toHaveAttribute('aria-pressed', 'false'))
    expect(setDone).toHaveBeenCalledWith('t', false)
    expect(onThread()).toBeInTheDocument()
  })

  it('a failed mark says why and stays on the thread', async () => {
    const { setDone } = await openOn('t')
    setDone.mockRejectedValueOnce(new Error('store is locked'))
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('store is locked')
    expect(onThread()).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mark done' })).toBeEnabled()
  })

  describe('a session in a worktree', () => {
    const tree = { name: 'fix-login', path: '~/work/harbor/.claude/worktrees/fix-login' }
    const inTree = { ...top, folder: tree.path, worktree: tree }
    /** Holds the worktree cleanup until the test settles it. */
    const holdCleanup = (bridge: Awaited<ReturnType<typeof openOn>>['bridge']) => {
      let settle: (c: WorktreeCleanup) => void = () => {}
      const cleanUp = vi.spyOn(bridge.board, 'cleanUpWorktree').mockImplementation(() => new Promise((r) => (settle = r)))
      return { cleanUp, settle: (c: WorktreeCleanup) => settle(c) }
    }

    it('leaves for the board once the mark is saved, without waiting on the cleanup', async () => {
      const { bridge } = await openOn('t', [inTree])
      const { cleanUp } = holdCleanup(bridge)
      fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
      await waitFor(() => expect(cleanUp).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(onThread()).not.toBeInTheDocument())
      expect(await screen.findByRole('region', { name: 'Previous work' })).toBeInTheDocument()
    })

    it('a card reopened on the board while its cleanup runs asks nothing about its worktree', async () => {
      const { bridge } = await openOn('t', [inTree])
      const { cleanUp, settle } = holdCleanup(bridge)
      fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
      await waitFor(() => expect(cleanUp).toHaveBeenCalledTimes(1))
      const previous = await screen.findByRole('region', { name: 'Previous work' })
      const card = await within(previous).findByRole('listitem', { name: 'Tree ask' })
      fireEvent.click(within(card).getByRole('button', { name: 'Mark Tree ask done' }))
      await waitFor(() => expect(within(previous).queryByRole('listitem', { name: 'Tree ask' })).not.toBeInTheDocument())
      // The kept result lands one microtask after it settles; act flushes it before the check.
      await act(async () => settle({ status: 'kept', name: 'fix-login', branch: 'claude/foo', uncommitted: 2, unsaved: 0, running: 0 }))
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
  })
})

describe('Marking a parent and its side sessions done', () => {
  const side = outsideRow({ id: 'c', firstMessage: 'Side ask', parentId: top.id })
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

  it('moves a folded card to Previous work after marking all 264 open descendants done, including a pinned child', async () => {
    const tree = { name: 'billing', path: '~/work/.claude/worktrees/billing' }
    const rows = Array.from({ length: 264 }, (_, i) => outsideRow({
      id: String(i), provider: 'codex', parentId: i ? '0' : top.id, worktree: tree, lastTurn: i === 1 ? 'in_progress' : 'completed',
    }))
    const finished = { ...side, markedDoneAt: new Date().toISOString() }
    const pin = childPinKey(rows[0]!.cardKey)
    const bridge = createFixtureBridge({
      outside: [top, ...rows, finished, outsideRow({ id: 'other' })],
      board: { groups: [], groupOf: {}, pinned: [pin] },
    })
    const batch = vi.spyOn(bridge.board, 'markDone')
    const clean = vi.spyOn(bridge.board, 'cleanUpWorktree')
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Mark Tree ask done' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('264 side sessions')
    expect(batch).not.toHaveBeenCalled()
    click('Mark all done')
    const previous = await screen.findByRole('region', { name: 'Previous work' })
    const card = await within(previous).findByRole('listitem', { name: 'Tree ask' })
    expect(within(card).getByRole('button', { name: 'Mark Tree ask done' })).toHaveAttribute('aria-pressed', 'true')
    expect((await bridge.board.layout()).pinned).toEqual([pin])
    expect(batch).toHaveBeenCalledTimes(1)
    expect(batch.mock.calls[0]![0].map((r) => r.id).sort()).toEqual([top, ...rows].map((r) => r.id).sort())
    expect(clean).toHaveBeenCalledTimes(1)
    expect((await bridge.outside.list()).filter((r) => !r.markedDoneAt).map((r) => r.id)).toEqual(['other'])
  })

  it('cancels without writing, allows parent only, then offers to finish the remaining child from the checked parent', async () => {
    const { bridge, setDone } = await openOn('t', [top, side])
    const trigger = screen.getByRole('button', { name: 'Mark done' })
    trigger.focus()
    click('Mark done')
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(setDone).not.toHaveBeenCalled()
    click('Mark done')
    click('Parent only')
    const recent = await screen.findByRole('region', { name: 'Recent · Idle' })
    const parent = await within(recent).findByRole('button', { name: 'Mark Tree ask done' })
    expect(parent).toHaveAttribute('aria-pressed', 'true')
    expect(document.querySelector(lap)).toBeNull()
    expect(setDone.mock.calls).toEqual([['t', true]])
    fireEvent.click(parent)
    expect(screen.getByRole('dialog')).toHaveTextContent('1 side session still open')
    const batch = vi.spyOn(bridge.board, 'markDone')
    await act(async () => bridge.addOutside(outsideRow({ id: 'new', parentId: 'c' })))
    expect(screen.getByRole('dialog')).toHaveTextContent('2 side sessions still open')
    click('Mark all done')
    await within(await screen.findByRole('region', { name: 'Previous work' })).findByRole('listitem', { name: 'Tree ask' })
    expect(batch.mock.calls[0]![0].map((ref) => ref.id).sort()).toEqual(['c', 'new'])
    expect((await bridge.outside.list()).every((r) => r.markedDoneAt)).toBe(true)
  })

  it('skips cleanup for a child that resumes while the first worktree is being checked', async () => {
    const tree = (name: string) => ({ name, path: `~/repo/.claude/worktrees/${name}` })
    const { bridge } = await openOn('t', [{ ...top, worktree: tree('one') }, { ...side, worktree: tree('two') }])
    let finish!: () => void
    const clean = vi.spyOn(bridge.board, 'cleanUpWorktree').mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ status: 'none' })
    }))
    click('Mark done')
    click('Mark all done')
    await waitFor(() => expect(clean).toHaveBeenCalledTimes(1))
    const list = bridge.outside.list
    const resumed = new Date(Date.now() + 1000).toISOString()
    vi.spyOn(bridge.outside, 'list').mockImplementation(async () => (await list()).map((r) => r.id === side.id ? { ...r, lastActivityAt: resumed } : r))
    await act(async () => bridge.addOutside(outsideRow({ id: 'other' })))
    const recent = screen.getByRole('region', { name: 'Recent · Idle' })
    expect(within(recent).getByRole('listitem', { name: 'Tree ask' })).toBeInTheDocument()
    await act(async () => finish())
    expect(clean).toHaveBeenCalledTimes(1)
  })

  it('keeps the parent thread open on a failed batch and returns to the board once saved', async () => {
    const { bridge } = await openOn('t', [top, side])
    vi.spyOn(bridge.board, 'markDone').mockRejectedValueOnce(new Error('store is locked'))
    click('Mark done')
    click('Mark all done')
    expect(await screen.findByRole('alert')).toHaveTextContent('store is locked')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    click('Mark all done')
    const previous = await screen.findByRole('region', { name: 'Previous work' })
    const card = await within(previous).findByRole('listitem', { name: 'Tree ask' })
    expect(card.querySelector(lap)).toBeInTheDocument()
    expect(document.querySelectorAll(lap)).toHaveLength(1)
    click('Mark Tree ask done')
    await within(screen.getByRole('region', { name: 'Recent · Idle' })).findByRole('listitem', { name: 'Tree ask' })
    click('Mark Tree ask done')
    await within(previous).findByRole('listitem', { name: 'Tree ask' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})
