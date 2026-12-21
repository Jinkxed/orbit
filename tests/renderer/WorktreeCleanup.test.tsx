import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import type { FixtureSeed } from '../../src/renderer/fixtures/orbit.fixture'
import type { KeptWorktree, OutsideRow, WorktreeCleanup } from '../../src/shared/types'
import { EMPTY_LAYOUT } from '../../src/shared/board'
import { worktreeShared } from '../../src/renderer/state/useOrbit'
import { outsideRow } from './helpers'

const tree = { name: 'fix-login', path: '~/work/harbor/.claude/worktrees/fix-login' }
const kept = (over: Partial<KeptWorktree> = {}): WorktreeCleanup => ({
  status: 'kept',
  name: 'fix-login',
  branch: 'claude/foo',
  uncommitted: 0,
  unsaved: 0,
  running: 0,
  ...over,
})

/** Why a removal left the merged branch on its remote: the window says main's words as they are. */
const LEFT = 'The merged branch claude/foo is still on origin, for a reason main gives.'
const removed = (remoteLeft?: string): WorktreeCleanup => ({ status: 'removed', name: 'fix-login', branch: 'claude/foo', ...(remoteLeft && { remoteLeft }) })

/** The finished session most tests mark done, in the worktree. */
const treeRow = outsideRow({ id: 't', firstMessage: 'Tree ask', folder: tree.path, worktree: tree })

/**
 * The app on the fixture bridge with one finished session (in a worktree unless told otherwise), and a spy on cleanup.
 * A seed's `outside` replaces that one session; include treeRow to keep it.
 */
async function setup(opts: { row?: Partial<OutsideRow>; seed?: FixtureSeed } = {}) {
  const row = { ...treeRow, ...opts.row }
  const bridge = createFixtureBridge({ settings: { 'ui.selected': 'board' }, outside: [row], ...opts.seed })
  /** The fixture's own cleanup, for a test that wraps it. */
  const real = bridge.board.cleanUpWorktree
  const cleanUp = vi.spyOn(bridge.board, 'cleanUpWorktree')
  render(<App bridge={bridge} />)
  await screen.findByRole('listitem', { name: 'Tree ask' })
  const check = () => within(screen.getByRole('listitem', { name: 'Tree ask' })).getByRole('button', { name: 'Mark Tree ask done' })
  return { bridge, real, cleanUp, check }
}

/** The card's done check, pressed, once the card has moved to Previous work. */
const doneCard = () => waitFor(() => within(screen.getByRole('region', { name: 'Previous work' })).getByRole('listitem', { name: 'Tree ask' }))

describe('Done cleans up the worktree a session ran in', () => {
  it('a worktree removed cleanly asks nothing', async () => {
    const { cleanUp, check } = await setup({ seed: { worktreeCleanup: { t: removed() } } })
    fireEvent.click(check())
    await doneCard()
    await waitFor(() => expect(cleanUp).toHaveBeenCalledTimes(1))
    expect(cleanUp).toHaveBeenCalledWith({ kind: 'outside', id: 't' }, false)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('a removal that left the merged branch on its remote says why, as news on the line under the navigation', async () => {
    const { cleanUp, check } = await setup({ seed: { worktreeCleanup: { t: removed(LEFT) } } })
    fireEvent.click(check())
    await doneCard()
    const line = await screen.findByText(LEFT)
    expect(line).toHaveAttribute('role', 'status')
    expect(cleanUp).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('a removal with no branch left on the remote shows nothing more', async () => {
    const { cleanUp, check } = await setup({ seed: { worktreeCleanup: { t: removed() } } })
    fireEvent.click(check())
    await doneCard()
    await waitFor(() => expect(cleanUp).toHaveBeenCalledTimes(1))
    // The cleanup's answer is applied once its call settles: let it, then look.
    await act(() => cleanUp.mock.results[0]!.value)
    expect(screen.queryByText(/is still on/)).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('the reason goes once the next action starts: reopening the card ends it', async () => {
    const { check } = await setup({ seed: { worktreeCleanup: { t: removed(LEFT) } } })
    fireEvent.click(check())
    const card = await doneCard()
    await screen.findByText(LEFT)
    fireEvent.click(within(card).getByRole('button', { name: 'Mark Tree ask done' }))
    await waitFor(() => expect(screen.queryByText(LEFT)).not.toBeInTheDocument())
  })

  it('Remove anyway says why too when its removal left the branch on the remote', async () => {
    const { real, cleanUp, check } = await setup({ seed: { worktreeCleanup: { t: kept({ uncommitted: 1 }) } } })
    cleanUp.mockImplementation(async (row, force) => {
      const answer = await real(row, force)
      return answer.status === 'removed' ? { ...answer, remoteLeft: LEFT } : answer
    })
    fireEvent.click(check())
    const dialog = await screen.findByRole('dialog', { name: 'Remove worktree fix-login?' })
    expect(screen.queryByText(LEFT)).not.toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove anyway' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(await screen.findByText(LEFT)).toHaveAttribute('role', 'status')
    expect(cleanUp).toHaveBeenLastCalledWith({ kind: 'outside', id: 't' }, true)
  })

  it('a session in no worktree never cleans up', async () => {
    const { cleanUp, check } = await setup({ row: { worktree: undefined } })
    fireEvent.click(check())
    const card = await doneCard()
    expect(within(card).getByRole('button', { name: 'Mark Tree ask done' })).toHaveAttribute('aria-pressed', 'true')
    expect(cleanUp).not.toHaveBeenCalled()
  })

  it('unchecking a done session in a worktree does not clean up', async () => {
    // Active a minute ago and marked done since, so it reads as done.
    const active = new Date(Date.now() - 60_000).toISOString()
    const { cleanUp } = await setup({
      row: { lastActivityAt: active, recordActivityAt: active, markedDoneAt: new Date().toISOString() },
      seed: { worktreeCleanup: { t: kept({ uncommitted: 1 }) } },
    })
    const card = await doneCard()
    const pressed = within(card).getByRole('button', { name: 'Mark Tree ask done' })
    expect(pressed).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(pressed)
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Recent · Idle' })).getByRole('listitem', { name: 'Tree ask' })).toBeInTheDocument())
    expect(cleanUp).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('a kept worktree asks once, naming only what would be lost; Keep worktree is the default and keeps it', async () => {
    const { cleanUp, check } = await setup({ seed: { worktreeCleanup: { t: kept({ uncommitted: 3, unsaved: 2, running: 0 }) } } })
    fireEvent.click(check())
    const dialog = await screen.findByRole('dialog', { name: 'Remove worktree fix-login?' })
    expect(within(dialog).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      '3 uncommitted files',
      '2 commits on claude/foo that are on no other branch or remote',
    ])
    expect(dialog).toHaveTextContent('This worktree still has:')
    expect(dialog).toHaveTextContent('Removing it deletes them.')
    expect(dialog).not.toHaveTextContent(/process/)
    expect(within(dialog).getByRole('button', { name: 'Keep worktree' })).toHaveFocus()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep worktree' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(cleanUp).toHaveBeenCalledTimes(1)
    expect(cleanUp).toHaveBeenCalledWith({ kind: 'outside', id: 't' }, false)
    // The card is done whatever the answer.
    await doneCard()
  })

  it('Escape keeps the worktree too', async () => {
    const { cleanUp, check } = await setup({ seed: { worktreeCleanup: { t: kept({ uncommitted: 1 }) } } })
    fireEvent.click(check())
    const dialog = await screen.findByRole('dialog', { name: 'Remove worktree fix-login?' })
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(cleanUp).toHaveBeenCalledTimes(1)
  })

  it('Remove anyway checks again, then removes it with force and closes', async () => {
    const { cleanUp, check } = await setup({ seed: { worktreeCleanup: { t: kept({ uncommitted: 3, unsaved: 2 }) } } })
    fireEvent.click(check())
    const dialog = await screen.findByRole('dialog', { name: 'Remove worktree fix-login?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove anyway' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(cleanUp.mock.calls).toEqual([
      [{ kind: 'outside', id: 't' }, false],
      [{ kind: 'outside', id: 't' }, false],
      [{ kind: 'outside', id: 't' }, true],
    ])
    await doneCard()
  })

  it('does not force removal if another card starts working in the tree during the recheck', async () => {
    const result = kept({ uncommitted: 1 })
    const { bridge, cleanUp, check } = await setup({ seed: { worktreeCleanup: { t: result } } })
    fireEvent.click(check())
    const dialog = await screen.findByRole('dialog', { name: 'Remove worktree fix-login?' })
    let finish!: () => void
    cleanUp.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(result) }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove anyway' }))
    await act(async () => bridge.addOutside(outsideRow({ id: 'other', worktree: tree })))
    await act(async () => finish())
    expect(within(dialog).getByRole('alert')).toHaveTextContent('A card open on the board')
    expect(cleanUp).not.toHaveBeenCalledWith(expect.anything(), true)
  })

  it('Remove anyway asks again, without removing, when the session now works in another worktree than the one asked about', async () => {
    const { real, cleanUp, check } = await setup({ seed: { worktreeCleanup: { t: kept({ uncommitted: 1 }) } } })
    fireEvent.click(check())
    const dialog = await screen.findByRole('dialog', { name: 'Remove worktree fix-login?' })
    cleanUp.mockImplementation(async (row, force) => (force ? real(row, force) : kept({ name: 'fix-signup' })))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove anyway' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The worktree changed since this asked')
    expect(cleanUp).not.toHaveBeenCalledWith({ kind: 'outside', id: 't' }, true)
    expect(await screen.findByRole('dialog', { name: 'Remove worktree fix-signup?' })).toBeInTheDocument()
  })

  it('Remove anyway asks again, without removing, when the worktree took on more work since it asked', async () => {
    const { real, cleanUp, check } = await setup({ seed: { worktreeCleanup: { t: kept({ uncommitted: 1 }) } } })
    fireEvent.click(check())
    const dialog = await screen.findByRole('dialog', { name: 'Remove worktree fix-login?' })
    expect(within(dialog).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['1 uncommitted file'])
    cleanUp.mockImplementation(async (row, force) => (force ? real(row, force) : kept({ uncommitted: 4, unsaved: 1 })))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove anyway' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The worktree changed since this asked')
    expect(within(dialog).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      '4 uncommitted files',
      '1 commit on claude/foo that is on no other branch or remote',
    ])
    expect(cleanUp).not.toHaveBeenCalledWith(expect.anything(), true)
  })

  it('a second worktree kept while the confirm is open waits its turn', async () => {
    const other = { name: 'fix-signup', path: '~/work/harbor/.claude/worktrees/fix-signup' }
    const { check } = await setup({
      seed: {
        outside: [treeRow, outsideRow({ id: 'u', firstMessage: 'Other ask', folder: other.path, worktree: other })],
        worktreeCleanup: { t: kept({ uncommitted: 1 }), u: kept({ name: 'fix-signup', unsaved: 2 }) },
      },
    })
    fireEvent.click(check())
    const first = await screen.findByRole('dialog', { name: 'Remove worktree fix-login?' })
    // The board sits behind the modal: its check is still there, hidden from the accessibility tree.
    fireEvent.click(screen.getByRole('button', { name: 'Mark Other ask done', hidden: true }))
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Previous work', hidden: true })).getAllByRole('listitem', { hidden: true })).toHaveLength(2))
    expect(screen.getByRole('dialog')).toBe(first)
    fireEvent.click(within(first).getByRole('button', { name: 'Keep worktree' }))
    expect(await screen.findByRole('dialog', { name: 'Remove worktree fix-signup?' })).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Keep worktree' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('leaves a worktree alone while another open card still works in it; the last one done cleans up', async () => {
    const { cleanUp, check } = await setup({
      seed: {
        outside: [treeRow, outsideRow({ id: 'u', firstMessage: 'Other ask', folder: tree.path, worktree: tree })],
        worktreeCleanup: { u: removed() },
      },
    })
    fireEvent.click(check())
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Previous work' })).getByRole('listitem', { name: 'Tree ask' })).toBeInTheDocument())
    expect(cleanUp).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Mark Other ask done' }))
    await waitFor(() => expect(cleanUp).toHaveBeenCalledExactlyOnceWith({ kind: 'outside', id: 'u' }, false))
  })

  it('a card whose folder the lists could not read asks main for its worktree with Chad\'s access, then cleans up', async () => {
    const { bridge, cleanUp, check } = await setup({
      row: { worktree: undefined, worktreeUnchecked: true, folder: `${tree.path}/src` },
      seed: { worktreeOf: { t: tree }, worktreeCleanup: { t: removed() } },
    })
    const read = vi.spyOn(bridge.board, 'worktreeOf')
    fireEvent.click(check())
    await doneCard()
    await waitFor(() => expect(cleanUp).toHaveBeenCalledExactlyOnceWith({ kind: 'outside', id: 't' }, false))
    expect(read).toHaveBeenCalledExactlyOnceWith({ kind: 'outside', id: 't' })
  })

  it('a Claude card with no worktree known asks main where its session works now, then cleans up there', async () => {
    const { bridge, cleanUp, check } = await setup({
      row: { worktree: undefined, folder: '~/work/harbor' },
      seed: { worktreeOf: { t: tree }, worktreeCleanup: { t: removed() } },
    })
    const read = vi.spyOn(bridge.board, 'worktreeOf')
    fireEvent.click(check())
    await doneCard()
    await waitFor(() => expect(cleanUp).toHaveBeenCalledExactlyOnceWith({ kind: 'outside', id: 't' }, false))
    expect(read).toHaveBeenCalledExactlyOnceWith({ kind: 'outside', id: 't' })
  })

  it("a Claude card's shown worktree gives way to main's read: one its session has left is not cleaned up", async () => {
    const { bridge, cleanUp, check } = await setup({ seed: { worktreeOf: {} } })
    const read = vi.spyOn(bridge.board, 'worktreeOf').mockResolvedValue(null)
    fireEvent.click(check())
    await doneCard()
    await waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith({ kind: 'outside', id: 't' }))
    expect(cleanUp).not.toHaveBeenCalled()
  })

  it('a Codex card with no worktree known asks main nothing: only a Claude session is followed into one', async () => {
    const { bridge, cleanUp, check } = await setup({ row: { worktree: undefined, provider: 'codex', cardKey: 'codex:t' } })
    const read = vi.spyOn(bridge.board, 'worktreeOf')
    fireEvent.click(check())
    await doneCard()
    expect(read).not.toHaveBeenCalled()
    expect(cleanUp).not.toHaveBeenCalled()
  })

  it('one read in no worktree cleans up nothing', async () => {
    const { cleanUp, check } = await setup({ row: { worktree: undefined, worktreeUnchecked: true } })
    fireEvent.click(check())
    await doneCard()
    expect(cleanUp).not.toHaveBeenCalled()
  })

  it('once read, it leaves the worktree alone while another open card, also unread, works inside it', async () => {
    const unread = { worktree: undefined, worktreeUnchecked: true as const }
    const { cleanUp, check } = await setup({
      seed: {
        outside: [
          { ...treeRow, ...unread, folder: tree.path },
          outsideRow({ id: 'u', firstMessage: 'Other ask', folder: `${tree.path}/docs`, ...unread }),
        ],
        worktreeOf: { t: tree, u: tree },
        worktreeCleanup: { u: removed() },
      },
    })
    fireEvent.click(check())
    await doneCard()
    expect(cleanUp).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Mark Other ask done' }))
    await waitFor(() => expect(cleanUp).toHaveBeenCalledExactlyOnceWith({ kind: 'outside', id: 'u' }, false))
  })

  it('a pinned card kept past its age still holds the worktree; unpinned, it has aged off and does not', async () => {
    const old = new Date(Date.now() - 40 * 24 * 3_600_000).toISOString()
    const stale = outsideRow({ id: 'u', firstMessage: 'Old ask', folder: tree.path, worktree: tree, lastActivityAt: old, recordActivityAt: old })
    const pinned = await setup({ seed: { outside: [treeRow, stale], board: { groups: [], groupOf: {}, pinned: [stale.cardKey] } } })
    fireEvent.click(pinned.check())
    await doneCard()
    expect(pinned.cleanUp).not.toHaveBeenCalled()
    cleanup()

    const unpinned = await setup({ seed: { outside: [treeRow, stale] } })
    fireEvent.click(unpinned.check())
    await waitFor(() => expect(unpinned.cleanUp).toHaveBeenCalledExactlyOnceWith({ kind: 'outside', id: 't' }, false))
  })

  it('one of each reads in the singular', async () => {
    const { check } = await setup({ seed: { worktreeCleanup: { t: kept({ uncommitted: 1, unsaved: 1, running: 1 }) } } })
    fireEvent.click(check())
    const dialog = await screen.findByRole('dialog', { name: 'Remove worktree fix-login?' })
    expect(within(dialog).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      '1 uncommitted file',
      '1 commit on claude/foo that is on no other branch or remote',
      '1 process still running in it',
    ])
  })

  it('a worktree with no branch names none, and several processes read in the plural', async () => {
    const { check } = await setup({ seed: { worktreeCleanup: { t: kept({ branch: null, unsaved: 4, running: 2 }) } } })
    fireEvent.click(check())
    const dialog = await screen.findByRole('dialog', { name: 'Remove worktree fix-login?' })
    expect(within(dialog).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      '4 commits that are on no other branch or remote',
      '2 processes still running in it',
    ])
  })

  it('a forced removal that fails shows why in the dialog, which stays open with its buttons back', async () => {
    const { real, cleanUp, check } = await setup({ seed: { worktreeCleanup: { t: kept({ running: 1 }) } } })
    let fail!: (err: Error) => void
    cleanUp.mockImplementation((row, force) => (force ? new Promise((_, reject) => (fail = reject)) : real(row, force)))
    fireEvent.click(check())
    const dialog = await screen.findByRole('dialog', { name: 'Remove worktree fix-login?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove anyway' }))
    // In flight: both buttons hold, and Escape does not close it.
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Remove anyway' })).toBeDisabled())
    expect(within(dialog).getByRole('button', { name: 'Keep worktree' })).toBeDisabled()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBe(dialog)

    fail(new Error("Error invoking remote method 'board:cleanUpWorktree': Error: git worktree remove failed: locked"))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('git worktree remove failed: locked')
    expect(screen.getByRole('dialog', { name: 'Remove worktree fix-login?' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Remove anyway' })).toBeEnabled()
    expect(within(dialog).getByRole('button', { name: 'Keep worktree' })).toBeEnabled()
  })

  it('a cleanup that fails before asking shows as the app error, and the card stays done', async () => {
    const { cleanUp, check } = await setup()
    cleanUp.mockRejectedValueOnce(new Error("Error invoking remote method 'board:cleanUpWorktree': Error: Could not delete the remote branch claude/foo"))
    fireEvent.click(check())
    const card = await doneCard()
    // The card that was checked has moved to Previous work as a new card, so the app shows the failure.
    expect(await screen.findByRole('alert')).toHaveTextContent(/^Could not delete the remote branch claude\/foo$/)
    expect(within(card).queryByRole('alert')).not.toBeInTheDocument()
    expect(within(card).getByRole('button', { name: 'Mark Tree ask done' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('a member of a group asks about its worktree from its own done check', async () => {
    const bridge = createFixtureBridge({
      settings: { 'ui.selected': 'board' },
      outside: [outsideRow({ id: 't', firstMessage: 'Tree ask', folder: tree.path, worktree: tree }), outsideRow({ id: 'u', firstMessage: 'Other ask', folder: '~/work/harbor' })],
      board: { groups: [{ id: 'g1', label: 'Harbor' }], groupOf: { 'claude:t': 'g1', 'claude:u': 'g1' }, pinned: [] },
      worktreeCleanup: { t: kept({ uncommitted: 2 }) },
    })
    const cleanUp = vi.spyOn(bridge.board, 'cleanUpWorktree')
    render(<App bridge={bridge} />)
    const members = await screen.findByRole('list', { name: 'Sessions in Harbor' })
    fireEvent.click(within(members).getByRole('button', { name: 'Mark Tree ask done' }))
    const dialog = await screen.findByRole('dialog', { name: 'Remove worktree fix-login?' })
    expect(within(dialog).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['2 uncommitted files'])
    expect(cleanUp).toHaveBeenCalledExactlyOnceWith({ kind: 'outside', id: 't' }, false)
  })

  it('reopening a card drops its worktree confirm still waiting in line', async () => {
    const other = { name: 'fix-signup', path: '~/work/harbor/.claude/worktrees/fix-signup' }
    const { check } = await setup({
      seed: {
        outside: [treeRow, outsideRow({ id: 'u', firstMessage: 'Other ask', folder: other.path, worktree: other })],
        worktreeCleanup: { t: kept({ uncommitted: 1 }), u: kept({ name: 'fix-signup', unsaved: 2 }) },
      },
    })
    fireEvent.click(check())
    const first = await screen.findByRole('dialog', { name: 'Remove worktree fix-login?' })
    fireEvent.click(screen.getByRole('button', { name: 'Mark Other ask done', hidden: true }))
    const otherDone = () => within(screen.getByRole('region', { name: 'Previous work', hidden: true })).getByRole('button', { name: 'Mark Other ask done', hidden: true })
    await waitFor(() => expect(otherDone()).toHaveAttribute('aria-pressed', 'true'))
    // Reopened before its turn: its confirm leaves the line.
    fireEvent.click(otherDone())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark Other ask done', hidden: true })).toHaveAttribute('aria-pressed', 'false'))
    fireEvent.click(within(first).getByRole('button', { name: 'Keep worktree' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })
})

describe('worktreeShared', () => {
  const now = Date.now()
  const at = (msAgo: number) => new Date(now - msAgo).toISOString()
  /** A card in the tree's worktree, last active a minute ago. */
  const card = (id: string) => outsideRow({ id, folder: tree.path, worktree: tree, lastActivityAt: at(60_000), recordActivityAt: at(60_000) })
  const a = card('a')
  const b = card('b')

  it('counts another open card in the same worktree, and not one marked done here before the rows show it', () => {
    expect(worktreeShared(b, [a, b], EMPTY_LAYOUT, new Map(), now)).toBe(true)
    // A was just marked done; the rows still read it open. B is the last one, so it cleans up.
    expect(worktreeShared(b, [a, b], EMPTY_LAYOUT, new Map([[a.cardKey, at(1_000)]]), now)).toBe(false)
  })

  it('counts a card marked done here again once it has worked since', () => {
    const resumed = { ...a, lastActivityAt: at(0), recordActivityAt: at(0) }
    expect(worktreeShared(b, [resumed, b], EMPTY_LAYOUT, new Map([[a.cardKey, at(1_000)]]), now)).toBe(true)
  })

  it('ignores cards in other worktrees and the card itself', () => {
    const elsewhere = outsideRow({ id: 'c', worktree: { name: 'x', path: '~/x' } })
    expect(worktreeShared(b, [b, elsewhere], EMPTY_LAYOUT, new Map(), now)).toBe(false)
  })
})
