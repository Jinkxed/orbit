import { broadcasts, mockClipboard, outsideRow } from './helpers'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, DOT_PREVIEWS, sampleSeed, withDotPreview } from '../../src/renderer/fixtures/orbit.fixture'
import { dotDisplayName } from '../../src/shared/dot'
import { DOT_POLLING } from '../../src/renderer/board/SessionCard'
import type { ChangeEvent } from '../../src/shared/types'
import { findFamilyPanel, queryFamilyPanel, sessionRow, sideCount, sideRow } from './familyPanel'

/** The board composer, the session cards and the thread view together, on the fixture bridge. */
describe('Board sessions on the fixture bridge', () => {
  const open = (settings: Record<string, string> = {}) => {
    const seed = sampleSeed()
    const bridge = createFixtureBridge({ ...seed, settings: { ...seed.settings, ...settings } })
    render(<App bridge={bridge} />)
    return bridge
  }
  /** Sends from the board's composer once its folder has loaded. */
  const sendFromBoard = async (text: string) => {
    const box = await screen.findByRole('combobox', { name: 'Message' })
    await screen.findByRole('button', { name: /^Folder: (?!Choose)/ })
    fireEvent.change(box, { target: { value: text } })
    fireEvent.keyDown(box, { key: 'Enter' })
  }

  it('shows runs beside outside sessions, and the composer at the bottom', async () => {
    open()
    // Its open approval puts the working Claude run in Needs you.
    const needsYou = await screen.findByRole('region', { name: 'Needs you' })
    expect(await within(needsYou).findByRole('listitem', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
    expect(await screen.findByRole('listitem', { name: 'Docs site dark mode toggle' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Message' })).toHaveAttribute('placeholder', 'Ask Claude, Codex, Gemini or Copilot to do anything')
  })

  it("clicking a run's card opens its thread with tools folded and its approval", async () => {
    const bridge = open()
    fireEvent.click(await screen.findByRole('button', { name: 'Open Rename the billing webhook handlers' }))
    expect(await screen.findByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
    // Three reads before the first answer, three more (two edits and the tests) before the second.
    expect(screen.getByRole('button', { name: 'Searched for 1 pattern, read 2 files' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edited 2 files, ran 1 command' })).toBeInTheDocument()
    const card = screen.getByRole('group', { name: 'Needs you' })
    expect(within(card).getByText('git push -u origin rename-webhook-handlers')).toBeInTheDocument()
    expect(await bridge.settings.get('ui.selected')).toBe('session:run:l1')
    // Stop shows while it works; back returns to the board.
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Home' }))
    expect(await screen.findByRole('region', { name: 'Working' })).toBeInTheDocument()
  })

  it('sending from the board starts a session and opens its thread', async () => {
    const bridge = open()
    await sendFromBoard('Write the changelog for 2.4')
    expect(await screen.findByRole('heading', { name: 'Write the changelog for 2.4' })).toBeInTheDocument()
    expect((await bridge.sessions.list()).some((r) => r.firstMessage === 'Write the changelog for 2.4')).toBe(true)
  })

  it('a failed read of the New sessions setting starts nothing, keeps the text and says why', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const get = bridge.settings.get.bind(bridge.settings)
    bridge.settings.get = async (key) => (key === 'composer.openStarted' ? Promise.reject(new Error('locked')) : get(key))
    const start = vi.spyOn(bridge.sessions, 'start')
    render(<App bridge={bridge} />)
    await sendFromBoard('Write the changelog for 2.4')
    expect(await screen.findByText(/locked/)).toBeInTheDocument()
    expect(start).not.toHaveBeenCalled()
    expect(screen.getByRole('combobox', { name: 'Message' })).toHaveValue('Write the changelog for 2.4')
  })

  describe('with New sessions set to Run in background', () => {
    const openStaying = () => open({ 'composer.openStarted': 'stay' })

    it('sending from the board starts the session and stays on the board, its card in Working', async () => {
      const bridge = openStaying()
      await sendFromBoard('Write the changelog for 2.4')
      const working = await screen.findByRole('region', { name: 'Working' })
      expect(await within(working).findByRole('listitem', { name: 'Write the changelog for 2.4' })).toBeInTheDocument()
      expect((await bridge.sessions.list()).some((r) => r.firstMessage === 'Write the changelog for 2.4')).toBe(true)
      expect(screen.queryByRole('heading', { name: 'Write the changelog for 2.4' })).not.toBeInTheDocument()
      expect(screen.getByRole('tab', { name: 'Home' })).toHaveAttribute('aria-selected', 'true')
      expect(await bridge.settings.get('ui.selected')).not.toMatch(/^session:/)
      // The composer is ready for the next one.
      expect(screen.getByRole('combobox', { name: 'Message' })).toHaveValue('')
    })

    it("New Child Session starts one under the card and stays on the card's thread, back to replying; the child joins the panel", async () => {
      const bridge = openStaying()
      fireEvent.click(await screen.findByRole('button', { name: 'Open Docs site dark mode toggle' }))
      await screen.findByRole('heading', { name: 'Docs site dark mode toggle' })
      fireEvent.click(screen.getByRole('button', { name: 'New child session' }))
      await screen.findByRole('button', { name: 'Folder: docs-site' })
      const box = screen.getByRole('combobox', { name: 'Message' })
      fireEvent.change(box, { target: { value: 'Add a contrast check for the toggle' } })
      fireEvent.keyDown(box, { key: 'Enter' })
      const panel = await findFamilyPanel()
      await waitFor(() => expect(sideRow(panel, 'Add a contrast check for the toggle')).toBeInTheDocument())
      expect(sideCount(panel)).toBe(1)
      expect(sessionRow(panel)).toHaveAttribute('aria-current', 'true')
      expect(screen.getByRole('heading', { name: 'Docs site dark mode toggle' })).toBeInTheDocument()
      expect(screen.queryByText('New child session in this card')).not.toBeInTheDocument()
      expect(screen.getByRole('combobox', { name: 'Message' })).toHaveAttribute('placeholder', 'Reply')
      // The prompt went to the new session; the reply box starts empty, so Enter cannot send it again as a reply.
      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Message' })).toHaveValue(''))
      expect((await bridge.sessions.list()).find((r) => r.firstMessage === 'Add a contrast check for the toggle')).toBeDefined()
    })
  })

  it("New Child Session starts one under the card, joins the card's panel and opens; the board folds it under the card", async () => {
    const bridge = open()
    fireEvent.click(await screen.findByRole('button', { name: 'Open Docs site dark mode toggle' }))
    await screen.findByRole('heading', { name: 'Docs site dark mode toggle' })
    // A card with no side sessions shows no panel of them yet.
    expect(queryFamilyPanel()).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'New child session' }))
    await screen.findByText('New child session in this card')
    // A Codex session forks natively into Codex: the fork carries its history, then the prompt.
    await screen.findByRole('button', { name: 'Folder: docs-site' })
    fireEvent.click(screen.getByRole('radio', { name: 'Fork' }))
    const box = screen.getByRole('combobox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Add a contrast check for the toggle' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByRole('heading', { name: 'Add a contrast check for the toggle' })).toBeInTheDocument()
    const thread = await screen.findByRole('list', { name: 'Thread' })
    expect(within(thread).getByText('Add a dark mode toggle to the docs site header that remembers the choice.')).toBeInTheDocument()
    const panel = await findFamilyPanel()
    expect(sideCount(panel)).toBe(1)
    expect(sideRow(panel, 'Add a contrast check for the toggle')).toHaveAttribute('aria-current', 'true')
    const top = (await bridge.sessions.list()).concat(await bridge.outside.list()).find((r) => (r.title ?? r.firstMessage) === 'Docs site dark mode toggle')!
    const child = (await bridge.sessions.list()).find((r) => r.firstMessage === 'Add a contrast check for the toggle')!
    expect(child.parentId).toBe(top.id)
  })

  it('New Child Session stays offered on a card that already has side sessions, from any of its sessions', async () => {
    open()
    fireEvent.click((await screen.findAllByRole('button', { name: 'Open Orbit: approval signal' }))[0]!)
    await screen.findByRole('heading', { name: 'Orbit: approval signal' })
    const panel = await findFamilyPanel()
    // The card opened is a side session of "Orbit: child sessions", the family's top, which is pinned above its three.
    expect(sideCount(panel)).toBe(3)
    expect(sideRow(panel, 'Orbit: approval signal')).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('button', { name: 'New child session' })).toBeEnabled()
    fireEvent.click(sessionRow(panel))
    await screen.findByRole('heading', { name: 'Orbit: child sessions' })
    expect(screen.getByRole('button', { name: 'New child session' })).toBeEnabled()
    // Starting a fourth side session from here opens the card's composer, under the top session.
    fireEvent.click(screen.getByRole('button', { name: 'New child session' }))
    expect(await screen.findByText('New child session in this card')).toBeInTheDocument()
  })

  it("until the board lists a new child, its card's panel shows it as a pending row; then its own row, nothing else changes", async () => {
    const bridge = createFixtureBridge(sampleSeed())
    // The board's list lags the start: hold back the new run until released.
    const list = bridge.sessions.list.bind(bridge.sessions)
    let lag = true
    const known = new Set((await list()).map((r) => r.id))
    bridge.sessions.list = async () => (await list()).filter((r) => !lag || known.has(r.id))
    const listeners: ((e: ChangeEvent) => void)[] = []
    const onChange = bridge.onChange.bind(bridge)
    bridge.onChange = (cb) => {
      listeners.push(cb)
      return onChange(cb)
    }
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Open Docs site dark mode toggle' }))
    fireEvent.click(await screen.findByRole('button', { name: 'New child session' }))
    await screen.findByRole('button', { name: 'Folder: docs-site' })
    const box = screen.getByRole('combobox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Add a contrast check for the toggle' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByRole('heading', { name: 'Add a contrast check for the toggle' })).toBeInTheDocument()
    const panel = await findFamilyPanel()
    expect(sideCount(panel)).toBe(1)
    expect(sideRow(panel, 'Add a contrast check for the toggle')).toHaveAttribute('aria-current', 'true')
    // New Child Session stays offered for the card while the child is pending.
    expect(screen.getByRole('button', { name: 'New child session' })).toBeInTheDocument()
    lag = false
    act(() => listeners.forEach((cb) => cb({ kind: 'sessions' })))
    await waitFor(async () => expect((await bridge.sessions.list()).some((r) => r.firstMessage === 'Add a contrast check for the toggle')).toBe(true))
    await waitFor(() => expect(sideCount(panel)).toBe(1))
    expect(sideRow(panel, 'Add a contrast check for the toggle')).toHaveAttribute('aria-current', 'true')
  })

  it('replying to a Claude desktop session open in Claude sends into it; the outside card stays', async () => {
    const bridge = open()
    fireEvent.click(await screen.findByRole('button', { name: 'Open Summarize three competitor onboarding flows' }))
    expect(await screen.findByText('Add the time to first value for each.')).toBeInTheDocument()
    expect(screen.getByText(/Sends into the session open in Claude/)).toBeInTheDocument()
    const box = screen.getByRole('combobox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Also note which ones need a card' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    // The same session, never a copy: the reply lands in its thread after its history.
    const thread = await screen.findByRole('list', { name: 'Thread' })
    await waitFor(() => expect(within(thread).getByText('Also note which ones need a card')).toBeInTheDocument())
    expect(within(thread).getByText('Add the time to first value for each.')).toBeInTheDocument()
    expect(await bridge.settings.get('ui.selected')).not.toMatch(/^session:run:/)
    expect((await bridge.outside.list()).some((o) => o.id === 'o4')).toBe(true)
  })

  it('a terminal session shows its thread and offers its resume command', async () => {
    const { writeText } = mockClipboard()
    open()
    fireEvent.click(await screen.findByRole('button', { name: 'Open Quick question about date math' }))
    expect(await screen.findByText('Quick question about date math', { selector: 'p, div' })).toBeInTheDocument()
    expect(screen.getByText(/Adding a month to January 31/)).toBeInTheDocument()
    expect(screen.queryByText('claude --resume o7')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Connect in Terminal' }))
    expect(await screen.findByText('Copied')).toBeVisible()
    expect(writeText).toHaveBeenCalledWith('claude --resume o7')
    expect(screen.queryByRole('button', { name: /^Open in / })).not.toBeInTheDocument()
  })

  it.each([false, true])('keeps keyboard focus after the linked card changes identity (board updated first: %s)', async boardFirst => {
    const row = outsideRow({ provider: 'codex', id: 'moving', title: 'Review notes' })
    const bridge = createFixtureBridge({})
    const fire = broadcasts(bridge)
    bridge.outside.list = async () => [{ ...row }]
    render(<App bridge={bridge} />)
    const trigger = () => screen.getByRole('button', { name: 'More actions for Review notes' })
    fireEvent.click(await screen.findByRole('button', { name: 'More actions for Review notes' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Linked work' }))
    await screen.findByRole('dialog', { name: 'Linked work' })
    const patch = async () => {
      row.cardKey = 'codex:replacement'
      await fire({ kind: 'outside', outsideIds: [row.id] })
    }
    if (boardFirst) await patch()
    await fire({ kind: 'sessionLinksMoved', previous: 'orbit://session/codex/moving',
      replacement: 'orbit://session/codex/replacement', neighbors: [] })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    if (!boardFirst) await patch()
    await waitFor(() => expect(boardFirst ? trigger() : screen.getByRole('main')).toHaveFocus())
  })

  it.each(['card', 'side', 'grouped side'])('restores focus when a %s session moves columns during Linked work', async kind => {
    const side = kind !== 'card'
    const grouped = kind === 'grouped side'
    const parent = outsideRow({ id: 'parent', title: 'Review' })
    const row = outsideRow({ id: 'moving', title: 'Review notes', lastTurn: 'in_progress', parentId: side ? parent.id : null })
    const other = outsideRow({ id: 'other', title: 'Other' })
    const bridge = createFixtureBridge({ board: grouped ? {
      groups: [{ id: 'g', label: 'Notes' }], groupOf: { [parent.cardKey]: 'g', [other.cardKey]: 'g' }, pinned: [],
    } : undefined })
    const fire = broadcasts(bridge)
    bridge.outside.list = async () => [{ ...row }, parent, other]
    render(<App bridge={bridge} />)
    if (side) fireEvent.click(await screen.findByRole('button', { name: grouped ? '+1 side session' : '1 side session' }))
    const name = 'More actions for Review notes'
    const trigger = await screen.findByRole('button', { name })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Linked work' }))
    const dialog = await screen.findByRole('dialog', { name: 'Linked work' })
    row.lastTurn = 'completed'
    await fire({ kind: 'outside', outsideIds: [row.id] })
    expect(trigger).not.toBeInTheDocument()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.getByRole('button', { name: side ? 'More actions for Review' : name })).toHaveFocus())
  })

  it("a run's card marks done through the session calls, an outside card through the outside calls; each renames as its own kind", async () => {
    const bridge = open()
    const runDone = vi.spyOn(bridge.sessions, 'setDone')
    const outsideDone = vi.spyOn(bridge.outside, 'setDone')
    const rename = vi.spyOn(bridge.sessions, 'rename')
    const runCard = await screen.findByRole('listitem', { name: 'Docs site dark mode toggle' })
    fireEvent.click(within(runCard).getByRole('button', { name: 'Mark Docs site dark mode toggle done' }))
    await waitFor(() => expect(runDone).toHaveBeenCalledWith(expect.any(String), true))
    const outsideCard = await screen.findByRole('listitem', { name: 'Quick question about date math' })
    fireEvent.click(within(outsideCard).getByRole('button', { name: 'Mark Quick question about date math done' }))
    await waitFor(() => expect(outsideDone).toHaveBeenCalledWith('o7', true))
    expect(runDone).toHaveBeenCalledTimes(1)
    const renameCard = async (title: string, next: string) => {
      const card = await screen.findByRole('listitem', { name: title })
      fireEvent.click(within(card).getByRole('button', { name: `More actions for ${title}` }))
      fireEvent.click(within(card).getByRole('menuitem', { name: 'Rename' }))
      const field = within(card).getByRole('textbox', { name: 'Session name' })
      fireEvent.change(field, { target: { value: next } })
      fireEvent.keyDown(field, { key: 'Enter' })
    }
    await renameCard('Rename the billing webhook handlers', 'Billing webhooks')
    await waitFor(() => expect(rename).toHaveBeenCalledWith({ type: 'run', id: 'l1' }, 'Billing webhooks'))
    await renameCard('Pull the public pricing pages into a table', 'Pricing table')
    await waitFor(() => expect(rename).toHaveBeenLastCalledWith({ type: 'outside', id: 'o5' }, 'Pricing table'))
    expect(rename).toHaveBeenCalledTimes(2)
  })

  it("the dot's card, and a task folded under it, offer no New child session, and /clear is not offered on the dot's thread", async () => {
    const name = dotDisplayName(DOT_PREVIEWS.ready!)
    render(<App bridge={createFixtureBridge(withDotPreview(sampleSeed(), 'tasks'))} />)
    fireEvent.click(await screen.findByRole('button', { name: `Open ${name}` }))
    expect(await screen.findByRole('heading', { name })).toBeInTheDocument()
    // The card's panel is there (its folded task), so the view is on the card: still no child session under the dot.
    const panel = await findFamilyPanel()
    expect(screen.queryByRole('button', { name: 'New child session' })).not.toBeInTheDocument()
    const box = screen.getByRole('combobox', { name: 'Message' })
    fireEvent.change(box, { target: { value: '/cl' } })
    expect(screen.queryByRole('option', { name: /^\/clear/ })).not.toBeInTheDocument()
    fireEvent.change(box, { target: { value: '' } })
    fireEvent.click(sideRow(panel, 'Fix the flaky upload test'))
    expect(await screen.findByRole('heading', { name: 'Fix the flaky upload test' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New child session' })).not.toBeInTheDocument()
  })

  it("the dot's card offers Rename like every other session's card", async () => {
    const name = dotDisplayName(DOT_PREVIEWS.ready!)
    render(<App bridge={createFixtureBridge(withDotPreview(sampleSeed(), 'ready'))} />)
    const card = await screen.findByRole('listitem', { name })
    fireEvent.click(within(card).getByRole('button', { name: `More actions for ${name}` }))
    fireEvent.click(within(card).getByRole('menuitem', { name: 'Rename' }))
    expect(within(card).getByRole('textbox')).toHaveValue(name)
    const other = await screen.findByRole('listitem', { name: 'Docs site dark mode toggle' })
    fireEvent.click(within(other).getByRole('button', { name: 'More actions for Docs site dark mode toggle' }))
    expect(within(other).getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
  })

  it("the dot's card says when Orbit polls its conversation instead of hearing it live", async () => {
    const name = dotDisplayName(DOT_PREVIEWS.ready!)
    const view = render(<App bridge={createFixtureBridge(withDotPreview(sampleSeed(), 'polling'))} />)
    const card = await screen.findByRole('listitem', { name })
    await waitFor(() => expect(within(card).getByText(DOT_POLLING, { exact: false })).toBeInTheDocument())
    view.unmount()
    // Live: no such words.
    render(<App bridge={createFixtureBridge(withDotPreview(sampleSeed(), 'ready'))} />)
    const live = await screen.findByRole('listitem', { name })
    await act(async () => {})
    expect(within(live).queryByText(DOT_POLLING, { exact: false })).not.toBeInTheDocument()
  })

  it('the fixture\'s working research session shows its task list mid-way, with its background jobs', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const t = await bridge.sessions.thread({ type: 'outside', id: 'o4' })
    expect(t.tasks).toMatchObject({ turnOpen: true })
    expect(t.tasks!.jobs.map((j) => j.name)).toEqual(['Build approval box', 'codex review'])
    expect(t.tasks!.steps.map((s) => s.status)).toEqual(['completed', 'completed', 'completed', 'in_progress', 'pending', 'pending'])
  })
})
