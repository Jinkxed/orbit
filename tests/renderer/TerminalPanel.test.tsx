import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import type { OutsideRow } from '../../src/shared/types'
import { outsideRow } from './helpers'

// jsdom cannot draw a terminal: the screens are stood in for, and what the panel asks of them is recorded.
const shown: string[] = []
vi.mock('../../src/renderer/terminal/liveTerminals', () => ({
  showTerminal: (_bridge: unknown, id: string) => void shown.push(id),
  hideTerminal: () => {},
  fitTerminal: () => {},
  focusTerminal: () => {},
}))

/** A session with a folder, its own per test: which panels are open is kept for the window, across views. */
let n = 0
const inFolder = () => outsideRow({ id: `f${++n}`, firstMessage: `Folder ask ${n}`, folder: '~/projects/ledger' })
const noFolder = outsideRow({ id: 'n', firstMessage: 'Nowhere ask', folder: null })

async function openOn(row: OutsideRow) {
  const bridge = createFixtureBridge({ goals: [], settings: { 'ui.selected': `session:outside:${row.id}` }, outside: [row] })
  render(<App bridge={bridge} />)
  await screen.findByRole('heading', { name: row.firstMessage })
  return bridge
}

describe('the thread view terminal panel', () => {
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
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1))
    fireEvent.click(await screen.findByRole('button', { name: 'Hide terminal' }))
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
