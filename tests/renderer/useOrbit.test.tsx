import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import { keep } from '../../src/renderer/state/useOrbit'
import type { ChangeEvent, RunEvent } from '../../src/shared/types'
import { goal, run } from './helpers'

const ev = (runId: string, seq: number, cursor: number, text: string): RunEvent => ({
  runId,
  seq,
  cursor,
  at: '2026-11-25T10:00:00.000Z',
  event: { type: 'message', role: 'assistant', text, final: true },
})

/** Whether the window has focus and the page is visible; jsdom has neither concept, so tests set them. */
function attended(focused: boolean, visibility: DocumentVisibilityState) {
  vi.spyOn(document, 'hasFocus').mockReturnValue(focused)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(visibility)
}
afterEach(() => vi.restoreAllMocks())

/** A fixture bridge whose change broadcasts the test drives by hand. */
function setup() {
  const bridge = createFixtureBridge({
    goals: [goal({ id: 'g1', title: 'Pricing model' }), goal({ id: 'g2', title: 'Board deck', tabPosition: 1 })],
    runs: [
      run({ id: 'r1', goalId: 'g1', provider: 'codex', status: 'running', outputSeenAt: '2026-11-25T10:00:00.000Z' }),
      run({ id: 'r2', goalId: 'g2', provider: 'claude', status: 'running' }),
    ],
    events: [ev('r1', 1, 1, 'first'), ev('r1', 2, 2, 'second')],
    settings: { 'ui.selected': 'g1' },
  })
  const listeners: ((e: ChangeEvent) => void)[] = []
  bridge.onChange = (cb) => {
    listeners.push(cb)
    return () => listeners.splice(listeners.indexOf(cb), 1)
  }
  const fire = (e: ChangeEvent) => act(async () => listeners.forEach((cb) => cb(e)))
  return { bridge, fire }
}

describe('useOrbit refresh', () => {
  it('an event for another goal does not refetch the selected goal events', async () => {
    const { bridge, fire } = setup()
    const events = vi.spyOn(bridge.runs, 'events')
    render(<App bridge={bridge} />)
    expect(await screen.findByText('second')).toBeInTheDocument()
    events.mockClear()
    await fire({ kind: 'goals', goalId: 'g2' })
    await waitFor(() => expect(screen.getByRole('tab', { name: /Board deck/ })).toBeInTheDocument())
    expect(events).not.toHaveBeenCalled()
  })

  it("a broadcast for the selected goal reads its files again even while a run works", async () => {
    const { bridge, fire } = setup()
    const current = vi.spyOn(bridge.artifacts, 'current')
    render(<App bridge={bridge} />)
    expect(await screen.findByText('second')).toBeInTheDocument()
    current.mockClear()
    await fire({ kind: 'goals', goalId: 'g1' })
    await waitFor(() => expect(current).toHaveBeenCalledWith('g1'))
  })

  it('an event for the selected goal fetches only events after the last loaded cursor and appends them', async () => {
    const { bridge, fire } = setup()
    const events = vi.spyOn(bridge.runs, 'events')
    render(<App bridge={bridge} />)
    expect(await screen.findByText('second')).toBeInTheDocument()
    events.mockClear()
    events.mockResolvedValueOnce([ev('r1', 3, 7, 'third')])
    await fire({ kind: 'goals', goalId: 'g1' })
    await waitFor(() => expect(screen.getByText('third')).toBeInTheDocument())
    expect(events).toHaveBeenCalledTimes(1)
    expect(events).toHaveBeenCalledWith('g1', 2)
    expect(screen.getByText('first')).toBeInTheDocument()
    expect(screen.getByText('second')).toBeInTheDocument()
  })

  it('an action error stays visible after the refresh that follows it', async () => {
    const { bridge } = setup()
    bridge.goals.markDone = vi.fn().mockRejectedValue(new Error('Could not mark the goal done'))
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Mark done' }))
    expect(await screen.findByText('Could not mark the goal done')).toBeInTheDocument()
    // Later refreshes succeed; the error stays until the next action starts.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(screen.getByText('Could not mark the goal done')).toBeInTheDocument()
  })

  it('viewing a goal with unseen final output marks it seen once', async () => {
    const bridge = createFixtureBridge({
      goals: [goal({ id: 'g1', title: 'Pricing model' })],
      runs: [run({ id: 'r1', goalId: 'g1', provider: 'claude', status: 'idle', hasOutput: true, outputSeenAt: null })],
      settings: { 'ui.selected': 'g1' },
    })
    const markSeen = vi.spyOn(bridge.runs, 'markSeen')
    attended(true, 'visible')
    render(<App bridge={bridge} />)
    await waitFor(() => expect(markSeen).toHaveBeenCalledWith('r1'))
    await waitFor(async () => expect((await bridge.goals.list())[0]!.status).toBe('ready'))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(markSeen).toHaveBeenCalledTimes(1)
  })

  const unseen = () =>
    createFixtureBridge({
      goals: [goal({ id: 'g1', title: 'Pricing model' })],
      runs: [run({ id: 'r1', goalId: 'g1', provider: 'claude', status: 'idle', hasOutput: true, outputSeenAt: null })],
      settings: { 'ui.selected': 'g1' },
    })

  it('output is not marked seen while the window is unfocused; focusing it marks it seen', async () => {
    const bridge = unseen()
    const markSeen = vi.spyOn(bridge.runs, 'markSeen')
    attended(false, 'visible')
    render(<App bridge={bridge} />)
    await screen.findByText('Pricing model', { selector: 'h1' })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(markSeen).not.toHaveBeenCalled()

    attended(true, 'visible')
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => expect(markSeen).toHaveBeenCalledWith('r1'))
    expect(markSeen).toHaveBeenCalledTimes(1)
  })

  it('output is not marked seen while Settings covers the goal; Back marks it seen', async () => {
    const bridge = unseen()
    const markSeen = vi.spyOn(bridge.runs, 'markSeen')
    attended(false, 'visible')
    render(<App bridge={bridge} />)
    await screen.findByText('Pricing model', { selector: 'h1' })
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    await screen.findByRole('heading', { name: 'Settings' })
    attended(true, 'visible')
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(markSeen).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(markSeen).toHaveBeenCalledWith('r1'))
    expect(markSeen).toHaveBeenCalledTimes(1)
  })

  it('output is not marked seen while the page is hidden; becoming visible marks it seen', async () => {
    const bridge = unseen()
    const markSeen = vi.spyOn(bridge.runs, 'markSeen')
    attended(true, 'hidden')
    render(<App bridge={bridge} />)
    await screen.findByText('Pricing model', { selector: 'h1' })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(markSeen).not.toHaveBeenCalled()

    attended(true, 'visible')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => expect(markSeen).toHaveBeenCalledWith('r1'))
  })

  it("the goal's check holds while its mark is saving: a second click sends nothing", async () => {
    const { bridge } = setup()
    let finish: () => void = () => {}
    const markDone = vi.fn(() => new Promise<void>((r) => (finish = r)))
    bridge.goals.markDone = markDone
    render(<App bridge={bridge} />)
    const check = await screen.findByRole('button', { name: 'Mark done' })
    fireEvent.click(check)
    await waitFor(() => expect(check).toBeDisabled())
    fireEvent.click(check)
    expect(markDone).toHaveBeenCalledTimes(1)
    await act(async () => finish())
    await waitFor(() => expect(check).toBeEnabled())
  })

  it('an action refreshes through the change broadcast it causes, not a refresh of its own', async () => {
    const { bridge, fire } = setup()
    const reopen = vi.spyOn(bridge.goals, 'reopen')
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Mark done' }))
    // setup() holds the broadcasts back: until one fires, nothing refreshes the view.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(screen.getByRole('button', { name: 'Mark done' })).toBeInTheDocument()
    await fire({ kind: 'goals' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark done' })).toHaveAttribute('aria-pressed', 'true'))
    // Pressed again, the goal's check reopens it.
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    await waitFor(() => expect(reopen).toHaveBeenCalledTimes(1))
  })

  it('the minute timer refreshes goals only, and not while the page is hidden', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const { bridge } = setup()
      render(<App bridge={bridge} />)
      expect(await screen.findByText('second')).toBeInTheDocument()
      const list = vi.spyOn(bridge.goals, 'list')
      const events = vi.spyOn(bridge.runs, 'events')
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
      await act(async () => {
        vi.advanceTimersByTime(60_000)
      })
      expect(list).not.toHaveBeenCalled()
      hidden.mockReturnValue(false)
      await act(async () => {
        vi.advanceTimersByTime(60_000)
      })
      await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
      expect(events).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('each load asks only for events past the highest cursor it holds', async () => {
    const { bridge, fire } = setup()
    const events = vi.spyOn(bridge.runs, 'events')
    render(<App bridge={bridge} />)
    expect(await screen.findByText('second')).toBeInTheDocument()
    expect(events).toHaveBeenCalledWith('g1', 0)
    events.mockClear()
    events.mockResolvedValueOnce([ev('r1', 3, 7, 'third')])
    await fire({ kind: 'goals', goalId: 'g1' })
    expect(await screen.findByText('third')).toBeInTheDocument()
    events.mockResolvedValueOnce([])
    await fire({ kind: 'goals', goalId: 'g1' })
    await waitFor(() => expect(events).toHaveBeenLastCalledWith('g1', 7))
    expect(screen.getAllByText(/^(first|second|third)$/)).toHaveLength(3)
  })
})

describe('keep', () => {
  it('returns the held rows when the new ones are equal, else the new ones', () => {
    const held = [{ id: 'a', n: 1 }]
    expect(keep(held, [{ id: 'a', n: 1 }])).toBe(held)
    const changed = [{ id: 'a', n: 2 }]
    expect(keep(held, changed)).toBe(changed)
    const first = [{ id: 'a' }]
    expect(keep(undefined, first)).toBe(first)
  })
})
