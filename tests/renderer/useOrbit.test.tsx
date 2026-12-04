import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import { keep, useOrbit } from '../../src/renderer/state/useOrbit'
import type { ChangeEvent, RunEvent } from '../../src/shared/types'
import { goal, launching, outsideRow, run, slowDetail } from './helpers'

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

describe("useOrbit and main's launch", () => {
  const WORKTREE = '~/codex-elsewhere/worktrees/9a1c/app'

  /**
   * A board whose lists answer one way while main launches and another once it has: a run the last quit left working
   * that the launch settled, and a session whose worktree is named by `.git` until CODEX_HOME is in. `over` is the
   * launch having finished in main.
   */
  function board() {
    const bridge = createFixtureBridge({ goals: [goal({ id: 'g1', title: 'Pricing model' })], settings: { 'ui.selected': 'board' } })
    const state = { over: false }
    const lists = {
      goals: vi.spyOn(bridge.goals, 'list'),
      outside: vi.fn(async () => [outsideRow({ id: 'o1', folder: WORKTREE, worktree: { name: state.over ? '9a1c' : 'app', path: WORKTREE } })]),
      sessions: vi.fn(async () => [outsideRow({ id: 'r1', kind: 'run', provider: 'codex', lastTurn: state.over ? 'interrupted' : 'in_progress' })]),
      todos: vi.spyOn(bridge.todos, 'list'),
      layout: vi.spyOn(bridge.board, 'layout'),
    }
    bridge.outside.list = lists.outside
    bridge.sessions.list = lists.sessions
    const calls = () => Object.fromEntries(Object.entries(lists).map(([name, spy]) => [name, spy.mock.calls.length]))
    return { bridge, state, calls }
  }
  const settle = () => act(async () => new Promise<void>((r) => setTimeout(r, 20)))

  it('shows the lists as the last quit left them, then reads every one again when the launch finishes', async () => {
    const { bridge, state, calls } = board()
    const launch = launching(bridge)
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    await waitFor(() => expect(result.current.sessionRows).toHaveLength(1))
    expect(result.current.launched).toBe(false)
    expect(result.current.goals.map((g) => g.title)).toEqual(['Pricing model'])
    expect(result.current.sessionRows[0]!.lastTurn).toBe('in_progress')
    expect(result.current.outside[0]!.worktree).toEqual({ name: 'app', path: WORKTREE })
    await settle()
    expect(calls()).toEqual({ goals: 1, outside: 1, sessions: 1, todos: 1, layout: 1 })

    state.over = true
    await act(async () => launch.finish())
    await waitFor(() => expect(result.current.launched).toBe(true))
    // Main's events at the end of the launch read every early list again: what it settled replaces what the quit left.
    await waitFor(() => expect(result.current.sessionRows[0]!.lastTurn).toBe('interrupted'))
    await waitFor(() => expect(result.current.outside[0]!.worktree).toEqual({ name: '9a1c', path: WORKTREE }))
    await settle()
    expect(calls()).toEqual({ goals: 2, outside: 2, sessions: 2, todos: 2, layout: 2 })
    expect(result.current.error).toBeNull()
  })

  /** A goal (g1, its tab open) with a run, another whose tab is closed (g2), and the selection stored as given. */
  const twoGoals = (selected: string) =>
    createFixtureBridge({
      goals: [goal({ id: 'g1', title: 'Pricing model' }), goal({ id: 'g2', title: 'Board deck', tabPosition: 1, tabOpen: false })],
      runs: [run({ id: 'r1', goalId: 'g1', provider: 'codex', status: 'running' }), run({ id: 'r2', goalId: 'g2', provider: 'claude' })],
      events: [ev('r1', 1, 1, 'first')],
      settings: { 'ui.selected': selected },
    })

  /** The hook, with every state it rendered: a goal on screen with neither its detail nor the checking line is a flash. */
  function rendered(bridge: ReturnType<typeof createFixtureBridge>) {
    const flashes: string[] = []
    const hook = renderHook(() => {
      const orbit = useOrbit(bridge)
      if (orbit.ready && orbit.selected && !orbit.detail && !orbit.awaitsLaunch) flashes.push(orbit.selected.id)
      return orbit
    })
    return { ...hook, flashes }
  }

  it('a goal open at launch has its detail as the launch left it, and a later change reads it again', async () => {
    const bridge = twoGoals('g1')
    const state = { status: 'running' as 'running' | 'interrupted' | 'idle' }
    bridge.runs.listForGoal = vi.fn(async () => [run({ id: 'r1', goalId: 'g1', provider: 'codex', status: state.status })])
    const pages: ((e: ChangeEvent) => void)[] = []
    const subscribe = bridge.onChange
    bridge.onChange = (cb) => (pages.push(cb), subscribe(cb))
    const launch = launching(bridge)
    const { result } = renderHook(() => useOrbit(bridge))
    // The shell is ready on the lists; the goal's runs are held by main until its launch has checked them.
    await waitFor(() => expect(result.current.ready).toBe(true))
    await settle()
    expect(result.current.goals.map((g) => g.id)).toEqual(['g1', 'g2'])
    expect(result.current.detail).toBeNull()

    state.status = 'interrupted'
    await act(async () => launch.finish())
    await waitFor(() => expect(result.current.detail?.runs.map((r) => r.status)).toEqual(['interrupted']))

    // A change to the goal after the launch reads its detail again, as ever.
    state.status = 'idle'
    await act(async () => pages.forEach((cb) => cb({ kind: 'goals', goalId: 'g1' })))
    await waitFor(() => expect(result.current.detail?.runs.map((r) => r.status)).toEqual(['idle']))
  })

  it('a goal open at launch stays behind the checking line until its detail is in, not just until the launch finishes', async () => {
    const bridge = twoGoals('g1')
    const launch = launching(bridge)
    const detail = slowDetail(bridge)
    const { result, flashes } = rendered(bridge)
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.awaitsLaunch).toBe(true)

    await act(async () => launch.finish())
    await waitFor(() => expect(result.current.launched).toBe(true))
    await settle()
    // The launch is over and main has answered it, but the goal's runs are still on their way.
    expect(result.current.detail).toBeNull()
    expect(result.current.awaitsLaunch).toBe(true)

    await act(async () => detail.arrive())
    await waitFor(() => expect(result.current.detail?.runs.map((r) => r.id)).toEqual(['r1']))
    expect(result.current.awaitsLaunch).toBe(false)
    expect(flashes).toEqual([])
  })

  it('a goal picked on the early board shows at once, its closed tab opened here; the writes follow when main answers', async () => {
    const bridge = twoGoals('board')
    const pages: ((e: ChangeEvent) => void)[] = []
    const subscribe = bridge.onChange
    bridge.onChange = (cb) => (pages.push(cb), subscribe(cb))
    const launch = launching(bridge)
    const detail = slowDetail(bridge)
    const { result, flashes } = rendered(bridge)
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.view).toEqual({ kind: 'board' })

    let picked!: Promise<void>
    act(() => {
      picked = result.current.select({ kind: 'goal', id: 'g2' })
    })
    // No answer from main yet: the goal is on screen, behind the checking line, with its tab open.
    expect(result.current.selected?.id).toBe('g2')
    expect(result.current.goals.find((g) => g.id === 'g2')!.tabOpen).toBe(true)
    expect(result.current.awaitsLaunch).toBe(true)
    expect((await bridge.goals.list()).find((g) => g.id === 'g2')!.tabOpen).toBe(false)
    expect(await bridge.settings.get('ui.selected')).toBe('board')
    // The goals are read again while the launch still goes (a run's change): main's list still has the tab closed, and
    // the pick stays on screen all the same.
    await act(async () => pages.forEach((cb) => cb({ kind: 'goals' })))
    await settle()
    expect(result.current.selected?.id).toBe('g2')
    expect(result.current.goals.find((g) => g.id === 'g2')!.tabOpen).toBe(true)

    await act(async () => launch.finish())
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('g2'))
    expect((await bridge.goals.list()).find((g) => g.id === 'g2')!.tabOpen).toBe(true)
    await settle()
    // Still no empty goal while its runs are on their way.
    expect(result.current.awaitsLaunch).toBe(true)
    await act(async () => detail.arrive())
    await act(async () => picked)
    expect(result.current.detail?.runs.map((r) => r.id)).toEqual(['r2'])
    expect(result.current.awaitsLaunch).toBe(false)
    expect(flashes).toEqual([])
  })

  it('a goal picked after the launch shows at once, with no checking line while its detail loads', async () => {
    const bridge = twoGoals('board')
    const detail = slowDetail(bridge)
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.launched).toBe(true))
    await waitFor(() => expect(result.current.ready).toBe(true))
    let picked!: Promise<void>
    act(() => {
      picked = result.current.select({ kind: 'goal', id: 'g1' })
    })
    expect(result.current.selected?.id).toBe('g1')
    expect(result.current.awaitsLaunch).toBe(false)
    await act(async () => detail.arrive())
    await act(async () => picked)
    expect(result.current.detail?.runs.map((r) => r.id)).toEqual(['r1'])
  })

  it('a tab that will not open goes back to closed, and the pick rejects with why', async () => {
    const bridge = twoGoals('board')
    bridge.goals.setTabOpen = vi.fn().mockRejectedValue(new Error('Could not open the tab'))
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    let picked!: Promise<void>
    act(() => {
      picked = result.current.select({ kind: 'goal', id: 'g2' })
    })
    expect(result.current.selected?.id).toBe('g2')
    await act(async () => {
      await expect(picked).rejects.toThrow('Could not open the tab')
    })
    // The real tabs show again: the goal's is closed, so the board does.
    await waitFor(() => expect(result.current.goals.find((g) => g.id === 'g2')!.tabOpen).toBe(false))
    expect(result.current.selected).toBeNull()
    expect(result.current.view).toEqual({ kind: 'board' })
  })

  it('reads the lists once when the launch was already over (a window opened later)', async () => {
    const { bridge, calls } = board()
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.launched).toBe(true))
    await waitFor(() => expect(result.current.sessionRows).toHaveLength(1))
    await settle()
    expect(calls()).toEqual({ goals: 1, outside: 1, sessions: 1, todos: 1, layout: 1 })
  })

  it('a first goals read that fails still opens the shell, with its error', async () => {
    const { bridge } = board()
    bridge.goals.list = vi.fn().mockRejectedValue(new Error('The database is locked'))
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.error).toBe('The database is locked')
    expect(result.current.goals).toEqual([])
  })

  it('a launch that fails keeps its reason on screen and reads the lists again: what it settled before it failed shows', async () => {
    const { bridge, state, calls } = board()
    const launch = launching(bridge)
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.sessionRows).toHaveLength(1))
    expect(result.current.sessionRows[0]!.lastTurn).toBe('in_progress')
    // The check settled this run, then threw.
    state.over = true
    await act(async () => launch.fail('Orbit could not check the runs from last time'))
    await waitFor(() => expect(result.current.error).toBe('Orbit could not check the runs from last time'))
    await waitFor(() => expect(result.current.sessionRows[0]!.lastTurn).toBe('interrupted'))
    await settle()
    expect(result.current.launched).toBe(false)
    expect(calls()).toEqual({ goals: 2, outside: 2, sessions: 2, todos: 2, layout: 2 })
    // Later refreshes succeed; the launch's reason stays.
    expect(result.current.error).toBe('Orbit could not check the runs from last time')
  })

  it('after a launch that fails the board shows, whatever view was stored: nothing else can be read', async () => {
    const bridge = twoGoals('g1')
    const launch = launching(bridge)
    const { result } = renderHook(() => useOrbit(bridge))
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.selected?.id).toBe('g1')
    expect(result.current.awaitsLaunch).toBe(true)
    await act(async () => launch.fail('Orbit could not check the runs from last time'))
    await waitFor(() => expect(result.current.error).toBe('Orbit could not check the runs from last time'))
    await settle()
    expect(result.current.view).toEqual({ kind: 'board' })
    expect(result.current.selected).toBeNull()
    expect(result.current.awaitsLaunch).toBe(false)
    expect(result.current.goals.map((g) => g.id)).toEqual(['g1', 'g2'])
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
