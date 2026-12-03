import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import { outsideRow } from './helpers'

const row = outsideRow({ id: 't', firstMessage: 'Tree ask' })

/** The app on the fixture bridge with one session, showing `selected` at launch, and a spy on thread loads. */
function launch(selected: string) {
  const bridge = createFixtureBridge({ goals: [], settings: { 'ui.selected': selected }, outside: [row] })
  const thread = vi.spyOn(bridge.sessions, 'thread')
  render(<App bridge={bridge} />)
  /** Each load's `opened`, in order: only Chad opening the view may check a guarded folder (and prompt). */
  const opened = () => thread.mock.calls.map(([, opts]) => opts?.opened === true)
  return { bridge, thread, opened }
}

describe('Whether a thread load is Chad opening the view', () => {
  it('the thread restored at launch is not: none of its loads ask to check a guarded folder', async () => {
    const { thread, opened } = launch('session:outside:t')
    await screen.findByRole('heading', { name: 'Tree ask', level: 1 })
    await waitFor(() => expect(thread).toHaveBeenCalled())
    expect(opened().every((o) => !o)).toBe(true)
  })

  it('clicking a card is: its first load asks, and the reloads after it do not', async () => {
    const { bridge, thread, opened } = launch('board')
    fireEvent.click(await screen.findByRole('button', { name: 'Open Tree ask' }))
    await screen.findByRole('heading', { name: 'Tree ask', level: 1 })
    await waitFor(() => expect(thread).toHaveBeenCalled())
    expect(opened()[0]).toBe(true)
    // A change main broadcasts reloads the view: not Chad opening it.
    const loads = thread.mock.calls.length
    await bridge.outside.setDone('t', false)
    await waitFor(() => expect(thread.mock.calls.length).toBeGreaterThan(loads))
    expect(opened().slice(1).every((o) => !o)).toBe(true)
  })
})
