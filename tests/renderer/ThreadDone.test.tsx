import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import type { OutsideRow, WorktreeCleanup } from '../../src/shared/types'
import { outsideRow } from './helpers'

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
    expect(onThread()).not.toBeInTheDocument()
    expect(await bridge.settings.get('ui.selected')).not.toMatch(/^session:/)
  })

  it('the bar actions are icons that name themselves: no visible words, the check pressed only once done', async () => {
    await openOn('t')
    for (const name of ['New child session', 'Mark done']) expect(screen.getByRole('button', { name })).toHaveTextContent(/^$/)
    expect(screen.getByRole('button', { name: 'Mark done' })).toHaveAttribute('aria-pressed', 'false')
  })

  it("from a side session's tab, marks only that side session done and stays on its thread", async () => {
    const side = outsideRow({ id: 'c', firstMessage: 'Side ask', parentId: 't' })
    const { setDone } = await openOn('c', [top, side])
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark done' })).toHaveAttribute('aria-pressed', 'true'))
    expect(setDone.mock.calls).toEqual([['c', true]])
    expect(onThread('Side ask')).toBeInTheDocument()
    // The top session is untouched: its own tab's check is still clear.
    fireEvent.click(screen.getByRole('tab', { name: /Tree ask/ }))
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
    fireEvent.click(screen.getByRole('tab', { name: /Tree ask/ }))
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
    const tree = { name: 'fix-login', path: '~/work/vale/.claude/worktrees/fix-login' }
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
