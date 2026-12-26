import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { TERMINAL_CANCELLED } from '../../src/shared/terminal'
import type { OutsideRow } from '../../src/shared/types'
import { mockClipboard, outsideRow, run } from './helpers'

// jsdom cannot draw a terminal: the screens are stood in for, and what the panel asks of them is recorded.
const shown: string[] = []
vi.mock('../../src/renderer/terminal/liveTerminals', () => ({
  showTerminal: (_bridge: unknown, id: string) => void shown.push(id),
  hideTerminal: () => {},
  fitTerminal: () => {},
  focusTerminal: () => {},
  reclaimSharedSize: () => {},
}))

/** A session with a folder, its own per test: which panels are open is kept for the window, across views. */
let n = 0
const inFolder = () => outsideRow({ id: `f${++n}`, firstMessage: `Folder ask ${n}`, folder: '~/projects/ledger' })
const noFolder = outsideRow({ id: 'n', firstMessage: 'Nowhere ask', folder: null })

async function openOn(row: OutsideRow) {
  const bridge = createFixtureBridge({ settings: { 'ui.selected': `session:outside:${row.id}` }, outside: [row] })
  render(<App bridge={bridge} />)
  await screen.findByRole('heading', { name: row.firstMessage })
  return bridge
}

describe('the thread view terminal panel', () => {
  it('hands the current Copilot session off through its agent terminal', async () => {
    const r = run({ id: 'copilot-handoff', provider: 'copilot', model: 'copilot-default', title: 'Copilot handoff' })
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'session:run:copilot-handoff' }, runs: [r] })
    const open = vi.spyOn(bridge.terminals, 'open')
    render(<App bridge={bridge} />)
    await screen.findByRole('heading', { name: r.title! })
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))
    const panel = await screen.findByRole('region', { name: 'Terminal' })
    expect(await within(panel).findByRole('radio', { name: 'Copilot' })).toHaveAttribute('aria-checked', 'true')
    await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith({ type: 'run', id: r.id }, 'agent', 80, 24))
  })

  it('opens the shell for Copilot sign-in without starting another Copilot process', async () => {
    const r = run({
      id: 'copilot-sign-in', provider: 'copilot', model: 'copilot-default', title: 'Copilot needs sign-in',
      status: 'failed', error: 'Run copilot login in Terminal, then try again.',
    })
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'session:run:copilot-sign-in' }, runs: [r] })
    const open = vi.spyOn(bridge.terminals, 'open')
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Open Terminal to sign in' }))
    const panel = await screen.findByRole('region', { name: 'Terminal' })
    expect(await within(panel).findByText('Shell')).toBeInTheDocument()
    await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith({ type: 'run', id: r.id }, 'shell', 80, 24))
  })

  it('opens the live Claude prompt from the reply area without sending a peer message', async () => {
    const { writeText } = mockClipboard()
    const row = inFolder()
    const bridge = createFixtureBridge({ settings: { 'ui.selected': `session:outside:${row.id}` }, outside: [row] })
    const thread = bridge.sessions.thread
    vi.spyOn(bridge.sessions, 'thread').mockImplementation(async (...args) => ({
      ...await thread(...args), provider: 'claude', claudeTerminal: 'shared', resumeCommand: 'claude attach abcdef12',
      reply: { mode: 'blocked', message: 'Use the shared prompt' },
    }))
    const open = vi.spyOn(bridge.terminals, 'open')
    const reply = vi.spyOn(bridge.sessions, 'reply')
    render(<App bridge={bridge} />)
    const join = await screen.findByRole('button', { name: 'Reply in Claude' })
    expect(screen.queryByText('claude attach abcdef12')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Connect in Terminal' }))
    expect(await screen.findByText('Copied')).toBeVisible()
    expect(writeText).toHaveBeenCalledWith('claude attach abcdef12')
    expect(screen.queryByRole('combobox', { name: 'Message' })).toBeNull()
    expect(open).not.toHaveBeenCalled()
    fireEvent.click(join)
    await waitFor(() => expect(open).toHaveBeenCalledWith({ type: 'outside', id: row.id }, 'attach', 80, 24))
    expect(reply).not.toHaveBeenCalled()
  })

  it('opens from the top row and starts the session’s shell, the only choice for a session Orbit does not drive', async () => {
    const bridge = await openOn(inFolder())
    const open = vi.spyOn(bridge.terminals, 'open')
    const toggle = screen.getByRole('button', { name: 'Terminal' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(toggle)
    const panel = await screen.findByRole('region', { name: 'Terminal' })
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(open).toHaveBeenCalledWith({ type: 'outside', id: expect.stringMatching(/^f\d+$/) }, 'shell', 80, 24))
    expect(within(panel).queryByRole('radiogroup')).not.toBeInTheDocument()
    expect(within(panel).getByText('Shell')).toBeInTheDocument()
    await waitFor(() => expect(shown.length).toBeGreaterThan(0))
  })

  it('hiding keeps the terminal running; showing it again finds the same one rather than starting another', async () => {
    const bridge = await openOn(inFolder())
    const open = vi.spyOn(bridge.terminals, 'open')
    const close = vi.spyOn(bridge.terminals, 'close')
    const visible = vi.spyOn(bridge.terminals, 'visible')
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(visible).toHaveBeenCalledWith(expect.any(String), true))
    fireEvent.click(await screen.findByRole('button', { name: 'Hide terminal' }))
    expect(visible).toHaveBeenLastCalledWith(visible.mock.calls[0]![0], false)
    expect(screen.queryByRole('region', { name: 'Terminal' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))
    await screen.findByRole('region', { name: 'Terminal' })
    await screen.findByRole('button', { name: 'End this terminal' })
    expect(open).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
  })

  it('ending the terminal says so and offers to start it again', async () => {
    const bridge = await openOn(inFolder())
    const open = vi.spyOn(bridge.terminals, 'open')
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))
    fireEvent.click(await screen.findByRole('button', { name: 'End this terminal' }))
    const panel = screen.getByRole('region', { name: 'Terminal' })
    await within(panel).findByText('Ended')
    fireEvent.click(within(panel).getByRole('button', { name: 'Start again' }))
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2))
    await within(panel).findByRole('button', { name: 'End this terminal' })
  })

  it('a terminal Orbit closes and lets go (the session marked done) stays closed until Chad starts it again', async () => {
    const bridge = await openOn(inFolder())
    const open = vi.spyOn(bridge.terminals, 'open')
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))
    const panel = await screen.findByRole('region', { name: 'Terminal' })
    await within(panel).findByRole('button', { name: 'End this terminal' })
    const [t] = await bridge.terminals.list(open.mock.calls[0]![0])
    // Ended, then forgotten: as main's closeIdle does.
    await bridge.terminals.close(t!.id)
    await bridge.terminals.close(t!.id)
    await within(panel).findByText('Closed')
    expect(open).toHaveBeenCalledTimes(1)
    fireEvent.click(within(panel).getByRole('button', { name: 'Start again' }))
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2))
  })

  it('says why a terminal could not open, and starts nothing more until asked', async () => {
    const bridge = await openOn(inFolder())
    const open = vi.spyOn(bridge.terminals, 'open').mockRejectedValue(new Error('The folder /gone does not exist'))
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))
    const panel = await screen.findByRole('region', { name: 'Terminal' })
    expect(await within(panel).findByRole('alert')).toHaveTextContent('The folder /gone does not exist')
    expect(open).toHaveBeenCalledTimes(1)
    open.mockRestore()
    fireEvent.click(within(panel).getByRole('button', { name: 'Start again' }))
    await within(panel).findByRole('button', { name: 'End this terminal' })
  })

  it('an agent terminal still starting can be cancelled: it says so, quietly, and starts again when asked', async () => {
    const r = run({ id: 'term-1', provider: 'claude', title: 'Agent terminal ask' })
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'session:run:term-1' }, runs: [r] })
    render(<App bridge={bridge} />)
    await screen.findByRole('heading', { name: 'Agent terminal ask' })
    // Each start waits until the test settles it, so nothing here races a clock.
    const starts: { reject: (err: Error) => void }[] = []
    const open = vi.spyOn(bridge.terminals, 'open').mockImplementation(() => new Promise((_, reject) => void starts.push({ reject })))
    // As main answers a cancel: the start under way rejects with TERMINAL_CANCELLED.
    const cancel = vi.spyOn(bridge.terminals, 'cancel').mockImplementation(async () => {
      starts.at(-1)!.reject(new Error(`Error invoking remote method 'orbit:terminals:open': Error: ${TERMINAL_CANCELLED}`))
    })
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))
    const panel = await screen.findByRole('region', { name: 'Terminal' })
    await waitFor(() => expect(open).toHaveBeenCalledWith({ type: 'run', id: 'term-1' }, 'agent', 80, 24))
    expect(within(panel).getByText('Starting…')).toBeInTheDocument()
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }))
    expect(cancel).toHaveBeenCalledWith({ type: 'run', id: 'term-1' })
    await within(panel).findByText('Cancelled')
    // A cancel is Chad's own choice, not a failure.
    expect(within(panel).queryByRole('alert')).not.toBeInTheDocument()
    expect(within(panel).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
    expect(open).toHaveBeenCalledTimes(1)
    fireEvent.click(within(panel).getByRole('button', { name: 'Start again' }))
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2))
    expect(within(panel).getByText('Starting…')).toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
  })

  it('offers Cancel only for an agent start, not while the shell is the one starting', async () => {
    const r = run({ id: 'term-3', provider: 'claude', title: 'Agent terminal kinds' })
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'session:run:term-3' }, runs: [r] })
    render(<App bridge={bridge} />)
    await screen.findByRole('heading', { name: 'Agent terminal kinds' })
    // The agent cannot open; the shell's start then stays under way.
    const open = vi
      .spyOn(bridge.terminals, 'open')
      .mockImplementation((_ref, kind) => (kind === 'agent' ? Promise.reject(new Error('Orbit is working in this session')) : new Promise(() => {})))
    const cancel = vi.spyOn(bridge.terminals, 'cancel')
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))
    const panel = await screen.findByRole('region', { name: 'Terminal' })
    await within(panel).findByRole('alert')
    fireEvent.click(within(panel).getByRole('radio', { name: 'Shell' }))
    await waitFor(() => expect(open).toHaveBeenCalledWith(expect.anything(), 'shell', 80, 24))
    expect(within(panel).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
    // Back on the agent while the shell starts: nothing of the agent's is starting, so there is nothing to cancel.
    fireEvent.click(within(panel).getByRole('radio', { name: 'Claude Code' }))
    expect(within(panel).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('a start that failed for its own reason as Chad cancelled says why, as the failure it is', async () => {
    const r = run({ id: 'term-2', provider: 'claude', title: 'Agent terminal race' })
    const bridge = createFixtureBridge({ settings: { 'ui.selected': 'session:run:term-2' }, runs: [r] })
    render(<App bridge={bridge} />)
    await screen.findByRole('heading', { name: 'Agent terminal race' })
    let fail!: (err: Error) => void
    vi.spyOn(bridge.terminals, 'open').mockImplementation(() => new Promise((_, reject) => (fail = reject)))
    // The cancel reaches main after its start already failed: it does nothing there.
    vi.spyOn(bridge.terminals, 'cancel').mockResolvedValue()
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))
    const panel = await screen.findByRole('region', { name: 'Terminal' })
    fireEvent.click(await within(panel).findByRole('button', { name: 'Cancel' }))
    fail(new Error("Error invoking remote method 'orbit:terminals:open': Error: Orbit is working in this session"))
    expect(await within(panel).findByRole('alert')).toHaveTextContent('Orbit is working in this session')
    expect(within(panel).queryByText('Cancelled')).not.toBeInTheDocument()
  })

  it('a session with no known folder keeps the button’s place but hides it, out of the tab order', async () => {
    await openOn(noFolder)
    // Hidden from assistive tech, so it has no accessible name to find it by.
    expect(screen.queryByRole('button', { name: 'Terminal' })).not.toBeInTheDocument()
    const toggle = document.querySelector('button[aria-label="Terminal"]')!
    expect(toggle).toHaveAttribute('aria-hidden', 'true')
    expect(toggle).toHaveAttribute('tabindex', '-1')
    expect(toggle.className).toMatch(/hiddenInPlace/)
  })
})
