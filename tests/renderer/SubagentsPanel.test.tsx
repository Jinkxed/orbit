import { SearchContext } from '../../src/renderer/search/SearchButton'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { Subagent } from '../../src/shared/subagents'
import type { SessionRef, ThreadItem } from '../../src/shared/thread'
import type { BackgroundJob, OrbitBridge } from '../../src/shared/types'
import { SessionSubagents as ControlledSessionSubagents, type SessionSubagentsProps } from '../../src/renderer/thread/SubagentsPanel'
import type { Crumb } from '../../src/renderer/tabs/Breadcrumb'
import type { JobOpener } from '../../src/renderer/thread/TaskList'
import { useCovered } from '../../src/renderer/state/covered'
import type { Placement } from '../../src/shared/outside'
import { outsideRow } from './helpers'
import { tooltipOf } from './tooltip'

const SESSION: SessionRef = { type: 'outside', id: 'o1' }
const at = new Date().toISOString()
const agent = (id: string, name: string, status: Subagent['status'], extra: Partial<Subagent> = {}): Subagent => ({
  id, name, status, startedAt: at, lastActiveAt: at, step: null, workflowRunId: null, depth: 1, ...extra,
})

/** A bridge whose session has these subagents, each conversation its prompt and one answer. */
function bridgeWith(list: () => Subagent[]) {
  const page = vi.fn(async (_ref: SessionRef, id: string) => ({
    messages: [
      { kind: 'user', id: `${id}:p`, text: `Prompt of ${id}`, at: null },
      { kind: 'assistant', id: `${id}:a`, text: `Answer of ${id}`, at: null },
    ] satisfies ThreadItem[],
    earlier: null,
  }))
  const bridge = { openLink: vi.fn(), sessions: { subagents: vi.fn(async () => list()), subagentPage: page } } as unknown as OrbitBridge
  return { bridge, page }
}

/** The session's own view as the caller gives it: a composer, and a jobs row that opens its subagent when it can. */
const SessionView = (job: BackgroundJob) =>
  function View(openJob: JobOpener | undefined) {
    const open = openJob?.(job)
    return (
      <div>
        <CoveredMark />
        <textarea aria-label="Reply" defaultValue="" />
        {open && (
          <button type="button" onClick={open}>
            Open job
          </button>
        )}
      </div>
    )
  }

/** Says whether the session's view is told it is covered (off screen), as ThreadView reads it. */
function CoveredMark() {
  return <span data-testid="covered">{String(useCovered())}</span>
}

const JOB: BackgroundJob = { id: 'a1', kind: 'agent', name: 'Survey', startedAt: at, activity: null }

/** Supply the window's choice in isolation from the app settings. */
function SessionSubagents({ initialOpen = null, ...props }: Omit<SessionSubagentsProps, 'sidebarOpen' | 'onSidebarOpenChange'> & {
  initialOpen?: boolean | null
}) {
  const [open, setOpen] = useState(initialOpen)
  return <ControlledSessionSubagents {...props} sidebarOpen={open} onSidebarOpenChange={setOpen} />
}

describe('SessionSubagents', () => {
  it('shows the session alone, with no panel, when it started no subagent', async () => {
    const { bridge } = bridgeWith(() => [])
    render(<SessionSubagents bridge={bridge} session={SESSION} provider="claude">{SessionView(JOB)}</SessionSubagents>)
    await vi.waitFor(() => expect(bridge.sessions.subagents).toHaveBeenCalled())
    expect(screen.queryByRole('complementary', { name: 'Subagents' })).toBeNull()
    expect(screen.getByRole('textbox', { name: 'Reply' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open job' })).toBeNull()
  })

  it('drops a working snapshot when the next family never loads and the first is revisited', async () => {
    const { bridge } = bridgeWith(() => [agent('a1', 'Survey', 'finished')])
    vi.mocked(bridge.sessions.subagents)
      .mockResolvedValueOnce([agent('a1', 'Survey', 'working')])
      .mockReturnValueOnce(new Promise(() => {}))
    const view = (id: string) => (
      <SessionSubagents bridge={bridge} session={{ ...SESSION, id }} familyKey={id} provider="claude">{SessionView(JOB)}</SessionSubagents>
    )
    const { rerender } = render(view('first'))
    await screen.findByText('Survey')
    rerender(view('other'))
    rerender(view('first'))
    expect(screen.queryByText('Survey')).toBeNull()
    await screen.findByRole('button', { name: 'Show subagents' })
    expect(screen.queryByRole('complementary')).toBeNull()
  })

  it('lists working subagents, then finished ones folded; one opens read only, and Session returns with the composer as left', async () => {
    const { bridge } = bridgeWith(() => [
      agent('a1', 'Survey', 'working', { step: { tool: { name: 'Read', summary: 'src/a.ts' }, text: null } }),
      agent('a2', 'Check layout', 'finished'),
      agent('wf/a3', 'Plan step', 'finished', { workflowRunId: 'wf' }),
      agent('a4', 'Slow path', 'stopped'),
    ])
    const search = vi.fn()
    render(
      <SearchContext.Provider value={{ search, today: '2026-12-08', onLand: vi.fn(), onOpenSession: vi.fn() }}>
        <SessionSubagents bridge={bridge} session={SESSION} provider="claude">{SessionView(JOB)}</SessionSubagents>
      </SearchContext.Provider>,
    )
    const panel = await screen.findByRole('complementary', { name: 'Subagents' })
    expect(within(panel).getByText('Survey')).toBeInTheDocument()
    expect(within(panel).getByText('Read a.ts')).toBeInTheDocument()
    expect(within(panel).queryByText('Check layout')).toBeNull()
    // Search finds a row inside the folded group, a workflow's named by its run.
    expect(within(panel).queryByRole('searchbox')).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: 'Search Session & children' }))
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.change(input, { target: { value: 'plan' } })
    expect(screen.getByRole('option')).toHaveTextContent('wf: Plan step')
    expect(search).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByText('Answer of wf/a3')).toBeInTheDocument()
    fireEvent.click(within(panel).getByRole('button', { name: /^Session$/ }))

    fireEvent.change(screen.getByRole('textbox', { name: 'Reply' }), { target: { value: 'half typed' } })
    fireEvent.click(within(panel).getByText('Survey'))
    expect(await screen.findByText('Answer of a1')).toBeInTheDocument()
    // The note no longer names the session: the breadcrumb does.
    expect(screen.getByText("This conversation is read-only.")).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Reply' })).toBeNull()
    expect(screen.getByTestId('covered')).toHaveTextContent('true')

    fireEvent.click(within(panel).getByRole('button', { name: /^Session$/ }))
    expect(screen.getByRole('textbox', { name: 'Reply' })).toHaveValue('half typed')
    expect(screen.getByTestId('covered')).toHaveTextContent('false')
    expect(screen.queryByText('Answer of a1')).toBeNull()
  })

  it('keeps the session view mounted when its first subagent appears', async () => {
    let list: Subagent[] = []
    const { bridge } = bridgeWith(() => list)
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      render(<SessionSubagents bridge={bridge} session={SESSION} provider="claude">{SessionView(JOB)}</SessionSubagents>)
      await vi.waitFor(() => expect(bridge.sessions.subagents).toHaveBeenCalled())
      fireEvent.change(screen.getByRole('textbox', { name: 'Reply' }), { target: { value: 'half typed' } })
      list = [agent('a1', 'Survey', 'working')]
      await vi.advanceTimersByTimeAsync(16_000)
      await screen.findByRole('complementary', { name: 'Subagents' })
      expect(screen.getByRole('textbox', { name: 'Reply' })).toHaveValue('half typed')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the sidebar closed when a subagent starts, and can open its job without opening the sidebar', async () => {
    let list: Subagent[] = []
    const { bridge } = bridgeWith(() => list)
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      render(<SessionSubagents bridge={bridge} session={SESSION} provider="claude" initialOpen={false}>{SessionView(JOB)}</SessionSubagents>)
      await vi.waitFor(() => expect(bridge.sessions.subagents).toHaveBeenCalled())
      expect(screen.queryByRole('button', { name: 'Show subagents' })).toBeNull()
      list = [agent('a1', 'Survey', 'working')]
      await vi.advanceTimersByTimeAsync(16_000)
      await screen.findByRole('button', { name: 'Show subagents' })
      expect(screen.queryByRole('complementary')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Open job' }))
      await screen.findByText('Answer of a1')
      expect(screen.queryByRole('complementary')).toBeNull()
      expect(screen.getByRole('button', { name: 'Show subagents' })).toBeVisible()
    } finally {
      vi.useRealTimers()
    }
  })

  it("shows a Codex session's sub-agents the same way, their steps in Codex's words", async () => {
    const { bridge } = bridgeWith(() => [agent('t1', 'Euler', 'working', { step: { tool: { name: 'exec_command', summary: 'pnpm test' }, text: null } })])
    render(<SessionSubagents bridge={bridge} session={SESSION} provider="codex">{SessionView(JOB)}</SessionSubagents>)
    const panel = await screen.findByRole('complementary', { name: 'Subagents' })
    expect(within(panel).getByText('Euler')).toBeInTheDocument()
    expect(within(panel).getByText(/pnpm test/)).toBeInTheDocument()
  })

  it("reads nothing for a provider whose subagents Orbit does not read", async () => {
    const { bridge } = bridgeWith(() => [agent('a1', 'Survey', 'working')])
    render(<SessionSubagents bridge={bridge} session={SESSION} provider="gemini">{SessionView(JOB)}</SessionSubagents>)
    await new Promise((r) => setTimeout(r, 20))
    expect(bridge.sessions.subagents).not.toHaveBeenCalled()
    expect(screen.queryByRole('complementary', { name: 'Subagents' })).toBeNull()
  })

  it("offers no opening for a job whose subagent has not been read", async () => {
    const { bridge } = bridgeWith(() => [agent('a2', 'Check layout', 'working')])
    render(<SessionSubagents bridge={bridge} session={SESSION} provider="claude">{SessionView(JOB)}</SessionSubagents>)
    await screen.findByRole('complementary', { name: 'Subagents' })
    expect(screen.queryByRole('button', { name: 'Open job' })).toBeNull()
  })

  it('opens a transcript file link through the same bridge as a session', async () => {
    const { bridge } = bridgeWith(() => [agent('a1', 'Survey', 'working')])
    bridge.sessions.subagentPage = async () => ({
      messages: [{ id: 'a', kind: 'assistant', text: '[Read notes](/tmp/example.md)', at: null }],
      earlier: null,
    })
    render(<SessionSubagents bridge={bridge} session={SESSION} provider="claude">{SessionView(JOB)}</SessionSubagents>)
    fireEvent.click(await screen.findByRole('button', { name: 'Open job' }))
    fireEvent.click(await screen.findByRole('link', { name: 'Read notes' }))
    expect(bridge.openLink).toHaveBeenCalledWith('/tmp/example.md', null)
  })

  it('offers a retry when a transcript is unavailable and loads earlier pages in order', async () => {
    const { bridge } = bridgeWith(() => [agent('a1', 'Survey', 'working')])
    const read = vi.fn<OrbitBridge['sessions']['subagentPage']>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ messages: [{ id: 'b', kind: 'assistant', text: 'Newest answer', at: null }], earlier: 'b' })
      .mockResolvedValueOnce({ messages: [{ id: 'a', kind: 'user', text: 'Original task', at: null }], earlier: null })
    bridge.sessions.subagentPage = read
    render(<SessionSubagents bridge={bridge} session={SESSION} provider="claude">{SessionView(JOB)}</SessionSubagents>)
    fireEvent.click(await screen.findByRole('button', { name: 'Open job' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Show earlier messages' }))
    await screen.findByText('Original task')
    expect(read).toHaveBeenLastCalledWith(SESSION, 'a1', 'b')
    expect(within(screen.getByRole('list', { name: 'Thread' })).getAllByRole('listitem').slice(0, 2).map((row) => row.textContent)).toEqual(['Original task', 'Newest answer'])
  })

  it('keeps the last list and backs off when a working session cannot be read', async () => {
    const { bridge } = bridgeWith(() => [agent('a1', 'Survey', 'working')])
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      render(<SessionSubagents bridge={bridge} session={SESSION} provider="claude">{SessionView(JOB)}</SessionSubagents>)
      await screen.findByRole('button', { name: 'Open job' })
      const list = vi.mocked(bridge.sessions.subagents)
      list.mockResolvedValue(null)
      await vi.advanceTimersByTimeAsync(11_000)
      expect(list).toHaveBeenCalledTimes(2)
      expect(screen.getByRole('button', { name: 'Open job' })).toBeVisible()
      await vi.advanceTimersByTimeAsync(8_000)
      expect(list).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads an open subagent again soon after it finishes, so its last answer shows, then returns to a slower poll', async () => {
    let status: Subagent['status'] = 'working'
    const { bridge, page } = bridgeWith(() => [agent('a1', 'Survey', status)])
    // Its last answer is written before its session hears it finished.
    let done = false
    page.mockImplementation(async (_ref: SessionRef, id: string) => ({
      messages: [{ kind: 'assistant', id: `${id}:a`, text: done ? 'Final answer' : `Answer of ${id}`, at: null }] satisfies ThreadItem[],
      earlier: null,
    }))
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      render(<SessionSubagents bridge={bridge} session={SESSION} provider="claude">{SessionView(JOB)}</SessionSubagents>)
      fireEvent.click(await screen.findByRole('button', { name: 'Open job' }))
      await screen.findByText('Answer of a1')
      done = true
      status = 'finished'
      await vi.advanceTimersByTimeAsync(7_000)
      expect(screen.getByText('Final answer')).toBeInTheDocument()
      const settled = page.mock.calls.length
      await vi.advanceTimersByTimeAsync(10_000)
      expect(page.mock.calls.length).toBe(settled)
      await vi.advanceTimersByTimeAsync(6_000)
      expect(page.mock.calls.length).toBe(settled + 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("opens a running job's subagent from the session's jobs list", async () => {
    const { bridge, page } = bridgeWith(() => [agent('a1', 'Survey', 'working'), agent('a2', 'Check layout', 'finished')])
    render(<SessionSubagents bridge={bridge} session={SESSION} provider="claude">{SessionView(JOB)}</SessionSubagents>)
    fireEvent.click(await screen.findByRole('button', { name: 'Open job' }))
    expect(await screen.findByText('Answer of a1')).toBeInTheDocument()
    expect(page).toHaveBeenCalledWith(SESSION, 'a1', null)
  })

  it('moves a subagent to Finished when a later read says it ended, without reopening the view', async () => {
    let status: Subagent['status'] = 'working'
    const { bridge } = bridgeWith(() => [agent('a1', 'Survey', status), agent('a2', 'Check layout', 'finished')])
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      render(<SessionSubagents bridge={bridge} session={SESSION} provider="claude">{SessionView(JOB)}</SessionSubagents>)
      const panel = await screen.findByRole('complementary', { name: 'Subagents' })
      expect(within(panel).getByText('Working')).toBeInTheDocument()
      const survey = within(panel).getByRole('button', { name: /^Survey/ })
      survey.focus()
      fireEvent.click(survey)
      status = 'finished'
      await vi.advanceTimersByTimeAsync(5_000)
      await vi.waitFor(() => expect(within(panel).queryByText('Working')).toBeNull())
      expect(screen.getByRole('region', { name: 'Subagent Survey' })).toHaveFocus()
      expect(within(panel).getByText('Finished')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  describe('with side sessions', () => {
    const place = (column: Placement['column'], over: Partial<Placement> = {}): Placement => ({ column, unseen: false, done: false, background: 0, ...over })
    const side = (id: string, title: string, placement: Placement) => ({ row: outsideRow({ id, title, parentId: 'o1' }), placement })
    const SIDES = [
      side('c1', 'Asks a question', place('needs_you')),
      side('c2', 'Runs the tests', place('working')),
      side('c3', 'Resting reply', place('recent', { unseen: true })),
      side('c4', 'Closed out', place('previous', { done: true })),
    ]
    const groupRows = (panel: HTMLElement, label: string) =>
      within(within(panel).getByRole('region', { name: label })).getAllByRole('listitem').map((li) => li.textContent)

    it('searches the same parent and siblings from a child and widens with the query intact', async () => {
      const { bridge } = bridgeWith(() => [])
      const search = vi.fn(async () => ({ sessions: [], sites: [], agents: [], tasks: [] }))
      const onShowSession = vi.fn()
      const topSession = { row: outsideRow({ id: 'o1', title: 'Parent task' }), ownPlacement: place('recent') }
      render(
        <SearchContext.Provider value={{ search, today: '2026-12-08', onLand: vi.fn(), onOpenSession: vi.fn() }}>
          <SessionSubagents bridge={bridge} session={{ type: 'outside', id: 'c2' }} provider={null}
            topSession={topSession} sides={SIDES} activeSideId="c2" onShowSession={onShowSession}>
            {SessionView(JOB)}
          </SessionSubagents>
        </SearchContext.Provider>,
      )
      const button = screen.getByRole('button', { name: 'Search Session & children' })
      fireEvent.click(button)
      expect(screen.getAllByRole('option')).toHaveLength(1 + SIDES.length)
      fireEvent.click(screen.getByRole('option', { name: /Parent task/ }))
      expect(onShowSession).toHaveBeenCalledWith(null)
      fireEvent.click(button)
      const input = screen.getByRole('combobox', { name: 'Search' })
      fireEvent.change(input, { target: { value: 'closed' } })
      expect(screen.getByRole('option')).toHaveTextContent('Closed out')
      expect(search).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Remove scope: Session & children' }))
      expect(input).toHaveValue('closed')
      expect(screen.queryByRole('option')).toBeNull()
      await waitFor(() => expect(search).toHaveBeenCalledWith('closed'))
    })

    it('lists them with subagents in one panel: Needs you, Working, Idle, then Finished folded, each side session marked', async () => {
      const { bridge } = bridgeWith(() => [agent('a1', 'Survey', 'working'), agent('a2', 'Check layout', 'finished')])
      render(<SessionSubagents bridge={bridge} session={SESSION} provider="claude" sides={SIDES}>{SessionView(JOB)}</SessionSubagents>)
      const panel = await screen.findByRole('complementary', { name: 'Side sessions and subagents' })
      await vi.waitFor(() => expect(within(panel).getByRole('button', { name: /^Survey/ })).toBeInTheDocument())
      expect(groupRows(panel, 'Needs you')).toEqual([expect.stringMatching(/^Asks a question/)])
      expect(groupRows(panel, 'Working')).toEqual([expect.stringMatching(/^Runs the tests/), expect.stringMatching(/^Survey/)])
      expect(groupRows(panel, 'Idle')).toEqual([expect.stringMatching(/^Resting reply/)])
      // Finished is folded: its heading opens it, a side session marked done first.
      fireEvent.click(within(panel).getByRole('button', { name: /Finished/ }))
      expect(groupRows(panel, 'Finished')).toEqual([expect.stringMatching(/^Closed out/), expect.stringMatching(/^Check layout/)])
      // Side sessions carry the mark; subagents do not.
      expect(within(panel).getAllByRole('img', { name: 'Side session' })).toHaveLength(4)
      expect(within(panel).getByRole('button', { name: /^Survey/ })).not.toHaveTextContent('Side session')
      fireEvent.click(within(panel).getByRole('button', { name: 'Hide side sessions and subagents' }))
      const rail = within(screen.getByRole('navigation', { name: 'Side sessions and subagents' }))
      expect(rail.getAllByRole('button').map(tooltipOf)).toEqual([
        'Asks a question · Needs you', 'Runs the tests · Working', 'Survey · Working', 'Resting reply · Idle · New output', 'Closed out · Done',
      ])
    })

    it('a side row shows that session in place of the top one; Session goes back; the one on screen is marked open', async () => {
      const { bridge } = bridgeWith(() => [agent('a1', 'Survey', 'working')])
      const onShowSession = vi.fn()
      const view = (activeSideId: string | null) => (
        <SessionSubagents bridge={bridge} session={SESSION} provider="claude" sides={SIDES} activeSideId={activeSideId} onShowSession={onShowSession}>
          {SessionView(JOB)}
        </SessionSubagents>
      )
      const { rerender } = render(view(null))
      const panel = await screen.findByRole('complementary', { name: 'Side sessions and subagents' })
      expect(within(panel).getByRole('button', { name: /^Session/ })).toHaveAttribute('aria-current', 'true')
      fireEvent.click(within(panel).getByRole('button', { name: /^Runs the tests/ }))
      expect(onShowSession).toHaveBeenLastCalledWith('c2')
      rerender(view('c2'))
      expect(within(panel).getByRole('button', { name: /^Runs the tests/ })).toHaveAttribute('aria-current', 'true')
      expect(within(panel).getByRole('button', { name: /^Session/ })).not.toHaveAttribute('aria-current')
      // A subagent opens over the side session; its row again closes the subagent without asking for the session anew.
      await vi.waitFor(() => fireEvent.click(within(panel).getByRole('button', { name: /^Survey/ })))
      expect(await screen.findByRole('region', { name: 'Subagent Survey' })).toBeInTheDocument()
      onShowSession.mockClear()
      fireEvent.click(within(panel).getByRole('button', { name: /^Runs the tests/ }))
      expect(screen.queryByRole('region', { name: 'Subagent Survey' })).toBeNull()
      expect(onShowSession).not.toHaveBeenCalled()
      fireEvent.click(within(panel).getByRole('button', { name: /^Session/ }))
      expect(onShowSession).toHaveBeenLastCalledWith(null)
    })

    it("lists the subagents of the session on screen: a side session's own, and a subagent open over one closes on another", async () => {
      const bySession: Record<string, Subagent[]> = { o1: [agent('t1', 'Top survey', 'working')], c2: [agent('s1', 'Side survey', 'working')] }
      const bridge = {
        openLink: vi.fn(),
        sessions: { subagents: vi.fn(async (ref: SessionRef) => bySession[ref.id] ?? []), subagentPage: vi.fn(async () => ({ messages: [], earlier: null })) },
      } as unknown as OrbitBridge
      const view = (ref: SessionRef, activeSideId: string | null) => (
        <SessionSubagents bridge={bridge} session={ref} provider="claude" sides={SIDES} activeSideId={activeSideId}>
          {SessionView(JOB)}
        </SessionSubagents>
      )
      const { rerender } = render(view(SESSION, null))
      const panel = await screen.findByRole('complementary', { name: 'Side sessions and subagents' })
      await vi.waitFor(() => fireEvent.click(within(panel).getByRole('button', { name: /^Top survey/ })))
      expect(await screen.findByRole('region', { name: 'Subagent Top survey' })).toBeInTheDocument()
      rerender(view({ type: 'outside', id: 'c2' }, 'c2'))
      expect(screen.queryByRole('region', { name: 'Subagent Top survey' })).toBeNull()
      expect(within(panel).queryByRole('button', { name: /^Top survey/ })).toBeNull()
      await vi.waitFor(() => expect(within(panel).getByRole('button', { name: /^Side survey/ })).toBeInTheDocument())
    })

    it('side sessions keep the order they were first listed in as the board reorders them by activity; a resting one shows no stale step', async () => {
      const { bridge } = bridgeWith(() => [])
      const working = (id: string, title: string, over: Partial<Placement> = {}) => ({
        row: outsideRow({ id, title, parentId: 'o1', step: { tool: { name: 'Read', summary: `${id}.ts` }, text: null } }),
        placement: place('working', over),
      })
      const view = (sides: typeof SIDES) => (
        <SessionSubagents bridge={bridge} session={SESSION} provider="claude" sides={sides}>
          {SessionView(JOB)}
        </SessionSubagents>
      )
      const [a, b] = [working('w1', 'First one'), working('w2', 'Second one', { background: 1 })]
      const { rerender } = render(view([a, b]))
      const panel = await screen.findByRole('complementary', { name: 'Side sessions' })
      expect(groupRows(panel, 'Working')).toEqual([expect.stringMatching(/^First one/), expect.stringMatching(/^Second one/)])
      rerender(view([b, a]))
      expect(groupRows(panel, 'Working')).toEqual([expect.stringMatching(/^First one/), expect.stringMatching(/^Second one/)])
      // Its turn over, only a background job left: no step from the turn that ended.
      expect(within(panel).getByRole('button', { name: /^First one/ })).toHaveTextContent('w1.ts')
      expect(within(panel).getByRole('button', { name: /^Second one/ })).not.toHaveTextContent('w2.ts')
    })

    it('a side session just started shows as working until it is listed, then by its own row', async () => {
      const { bridge } = bridgeWith(() => [])
      const view = (sides: typeof SIDES) => (
        <SessionSubagents bridge={bridge} session={SESSION} provider="claude" sides={sides} pending={{ id: 'c9', title: 'Just started' }} activeSideId="c9">
          {SessionView(JOB)}
        </SessionSubagents>
      )
      const { rerender } = render(view([]))
      const panel = await screen.findByRole('complementary', { name: 'Side sessions' })
      expect(groupRows(panel, 'Working')).toEqual([expect.stringMatching(/^Just started/)])
      expect(within(panel).getByRole('button', { name: /^Just started/ })).toHaveAttribute('aria-current', 'true')
      rerender(view([side('c9', 'Just started', place('working'))]))
      expect(within(panel).getAllByRole('button', { name: /^Just started/ })).toHaveLength(1)
    })

    it('keeps the parent and every side session on the collapsed panel as their states change', async () => {
      const { bridge } = bridgeWith(() => [])
      const onShowSession = vi.fn()
      const topSession = { row: outsideRow({ id: 'o1', title: 'Parent task' }), ownPlacement: place('recent') }
      const view = (sides: typeof SIDES, activeSideId: string | null) => (
        <SessionSubagents bridge={bridge} session={SESSION} provider={null} topSession={topSession} sides={sides}
          activeSideId={activeSideId} onShowSession={onShowSession}>{SessionView(JOB)}</SessionSubagents>
      )
      const { rerender } = render(view(SIDES.toReversed(), null))
      fireEvent.click(screen.getByRole('button', { name: 'Hide side sessions' }))
      const rail = within(screen.getByRole('navigation', { name: 'Side sessions' }))
      const buttons = rail.getAllByRole('button')
      expect(buttons.map(tooltipOf)).toEqual([
        'Parent task · Idle', 'Asks a question · Needs you', 'Runs the tests · Working', 'Resting reply · Idle · New output', 'Closed out · Done',
      ])
      expect(buttons[0]).toHaveAttribute('aria-current', 'true')
      fireEvent.click(buttons[2]!)
      expect(onShowSession).toHaveBeenCalledWith('c2')
      rerender(view(SIDES, 'c2'))
      const scroll = vi.fn()
      buttons[2]!.scrollIntoView = scroll
      const changed = [side('c3', 'Resting reply', place('working')), side('c2', 'Runs the tests', place('recent')), SIDES[0]!]
      rerender(view(changed, 'c2'))
      expect(rail.getAllByRole('button').map(tooltipOf)).toEqual([
        'Parent task · Idle', 'Asks a question · Needs you', 'Resting reply · Working', 'Runs the tests · Idle',
      ])
      expect(rail.getAllByRole('button')[3]).toBe(buttons[2])
      expect(buttons[2]).toHaveAttribute('aria-current', 'true')
      expect(scroll).toHaveBeenCalledTimes(1)
      rerender(view(changed.toReversed(), 'c2'))
      expect(scroll).toHaveBeenCalledTimes(1)
      rerender(view([side('c2', 'Runs the tests', place('recent')), SIDES[0]!], 'c2'))
      expect(rail.getAllByRole('button')[2]).toBe(buttons[2])
      expect(buttons[2]).toHaveAttribute('aria-current', 'true')
      expect(tooltipOf(buttons[2]!)).toBe('Runs the tests · Idle')
      fireEvent.click(buttons[0]!)
      expect(onShowSession).toHaveBeenLastCalledWith(null)
      expect(screen.getByRole('button', { name: 'Show side sessions' })).toBeInTheDocument()
    })

    it('moves an open tooltip with its icon when another session changes groups', () => {
      const { bridge } = bridgeWith(() => [])
      const view = (sides: typeof SIDES) => (
        <SessionSubagents bridge={bridge} session={SESSION} provider={null} sides={sides} initialOpen={false}>{SessionView(JOB)}</SessionSubagents>
      )
      const { rerender } = render(view([SIDES[2]!, SIDES[1]!]))
      const idle = screen.getByRole('button', { name: /Resting reply/ })
      const bounds = vi.spyOn(idle, 'getBoundingClientRect').mockReturnValue(new DOMRect(500, 80, 24, 24))
      fireEvent.mouseEnter(idle)
      const tip = screen.getByRole('tooltip')
      const top = parseFloat(tip.style.top)
      bounds.mockReturnValue(new DOMRect(500, 54, 24, 24))
      rerender(view([SIDES[2]!, side('c2', 'Runs the tests', place('recent'))]))
      expect(parseFloat(tip.style.top)).toBe(top - 26)
    })

    it('keeps an open subagent in view across collapse and lets the parent icon return to the draft', async () => {
      const { bridge } = bridgeWith(() => [agent('a1', 'Survey', 'working')])
      const topSession = { row: outsideRow({ id: 'o1', title: 'Parent task' }), ownPlacement: place('working') }
      render(<SessionSubagents bridge={bridge} session={SESSION} provider="claude" topSession={topSession}>{SessionView(JOB)}</SessionSubagents>)
      fireEvent.change(screen.getByRole('textbox', { name: 'Reply' }), { target: { value: 'draft' } })
      fireEvent.click(await screen.findByText('Survey'))
      await screen.findByText('Answer of a1')
      fireEvent.click(screen.getByRole('button', { name: 'Hide subagents' }))
      expect(screen.getByText('Answer of a1')).toBeInTheDocument()
      const survey = screen.getByRole('button', { name: 'Survey · Working' })
      expect(survey).toHaveAttribute('aria-current', 'true')
      fireEvent.click(screen.getByRole('button', { name: 'Parent task · Working' }))
      expect(screen.getByRole('textbox', { name: 'Reply' })).toHaveValue('draft')
      fireEvent.click(survey)
      await screen.findByText('Answer of a1')
      expect(screen.getByRole('button', { name: 'Show subagents' })).toBeInTheDocument()
    })

    it('names a stopped subagent accurately when collapsed', async () => {
      const { bridge } = bridgeWith(() => [agent('a1', 'Survey', 'stopped')])
      render(<SessionSubagents bridge={bridge} session={SESSION} provider="claude">{SessionView(JOB)}</SessionSubagents>)
      fireEvent.click(await screen.findByRole('button', { name: 'Show subagents' }))
      fireEvent.click(screen.getByRole('button', { name: /Finished/ }))
      fireEvent.click(screen.getByText('Survey'))
      fireEvent.click(screen.getByRole('button', { name: 'Hide subagents' }))
      expect(screen.getByRole('button', { name: 'Survey · Stopped' })).toHaveAttribute('aria-current', 'true')
    })

    it('shows the panel for side sessions of a provider whose subagents Orbit does not read, and reads none', async () => {
      const { bridge } = bridgeWith(() => [])
      render(<SessionSubagents bridge={bridge} session={SESSION} provider={null} sides={SIDES}>{SessionView(JOB)}</SessionSubagents>)
      const panel = await screen.findByRole('complementary', { name: 'Side sessions' })
      expect(within(panel).getAllByRole('img', { name: 'Side session' })).toHaveLength(3)
      expect(bridge.sessions.subagents).not.toHaveBeenCalled()
      // Hidden, it leaves a way to show it again, named for what it lists.
      fireEvent.click(within(panel).getByRole('button', { name: 'Hide side sessions' }))
      expect(screen.queryByRole('complementary', { name: 'Side sessions' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Show side sessions' }))
      expect(screen.getByRole('complementary', { name: 'Side sessions' })).toBeInTheDocument()
    })
  })

  describe('its breadcrumb', () => {
    /** Where the caller puts the breadcrumb (App's pinned row), beside the view. */
    function WithSlot({ children }: { children(into: HTMLElement | null): ReactNode }) {
      const [into, setInto] = useState<HTMLDivElement | null>(null)
      return (
        <>
          <div ref={setInto} />
          {children(into)}
        </>
      )
    }
    const crumbs = () => Array.from(screen.getByRole('navigation', { name: 'Breadcrumb' }).querySelectorAll('button, [aria-current]')).map((el) => el.textContent)
    const nav = () => screen.getByRole('navigation', { name: 'Breadcrumb' })
    const SIDES = [{ row: outsideRow({ id: 'c2', title: 'Runs the tests', parentId: 'o1' }), placement: { column: 'working' as const, unseen: false, done: false, background: 0 } }]

    it('a subagent open over the session is its last level; the session before it closes it, the draft as left', async () => {
      const { bridge } = bridgeWith(() => [agent('a1', 'Survey', 'working')])
      const home = vi.fn()
      const levels: Crumb[] = [{ label: 'Home', onOpen: home }, { label: 'Fix login' }]
      render(
        <WithSlot>
          {(into) => (
            <SessionSubagents bridge={bridge} session={SESSION} provider="claude" breadcrumb={{ levels, into }}>
              {SessionView(JOB)}
            </SessionSubagents>
          )}
        </WithSlot>,
      )
      const panel = await screen.findByRole('complementary', { name: 'Subagents' })
      expect(crumbs()).toEqual(['Home', 'Fix login'])
      expect(within(nav()).getByText('Fix login')).toHaveAttribute('aria-current', 'page')
      fireEvent.change(screen.getByRole('textbox', { name: 'Reply' }), { target: { value: 'half typed' } })
      fireEvent.click(within(panel).getByText('Survey'))
      expect(await screen.findByRole('region', { name: 'Subagent Survey' })).toBeInTheDocument()
      expect(crumbs()).toEqual(['Home', 'Fix login', 'Survey'])
      expect(within(nav()).getByText('Survey')).toHaveAttribute('aria-current', 'page')
      fireEvent.click(within(nav()).getByRole('button', { name: 'Fix login' }))
      expect(screen.queryByRole('region', { name: 'Subagent Survey' })).toBeNull()
      expect(screen.getByRole('textbox', { name: 'Reply' })).toHaveValue('half typed')
      expect(crumbs()).toEqual(['Home', 'Fix login'])
      fireEvent.click(within(nav()).getByRole('button', { name: 'Home' }))
      expect(home).toHaveBeenCalledOnce()
    })

    it('over a side session it is four levels: Home, the top session, the side session that closes it, then the subagent', async () => {
      const { bridge } = bridgeWith(() => [agent('a1', 'Survey', 'working')])
      const top = vi.fn()
      const levels: Crumb[] = [{ label: 'Home', onOpen: vi.fn() }, { label: 'Fix login', onOpen: top }, { label: 'Runs the tests' }]
      render(
        <WithSlot>
          {(into) => (
            <SessionSubagents bridge={bridge} session={{ type: 'outside', id: 'c2' }} provider="claude" sides={SIDES} activeSideId="c2" breadcrumb={{ levels, into }}>
              {SessionView(JOB)}
            </SessionSubagents>
          )}
        </WithSlot>,
      )
      const panel = await screen.findByRole('complementary', { name: 'Side sessions and subagents' })
      expect(crumbs()).toEqual(['Home', 'Fix login', 'Runs the tests'])
      await waitFor(() => fireEvent.click(within(panel).getByRole('button', { name: /^Survey/ })))
      await waitFor(() => expect(crumbs()).toEqual(['Home', 'Fix login', 'Runs the tests', 'Survey']))
      fireEvent.click(within(nav()).getByRole('button', { name: 'Runs the tests' }))
      expect(screen.queryByRole('region', { name: 'Subagent Survey' })).toBeNull()
      expect(crumbs()).toEqual(['Home', 'Fix login', 'Runs the tests'])
      fireEvent.click(within(nav()).getByRole('button', { name: 'Fix login' }))
      expect(top).toHaveBeenCalledOnce()
    })
  })
})
