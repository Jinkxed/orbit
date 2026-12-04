import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TaskList } from '../../src/renderer/thread/TaskList'
import type { TaskStep } from '../../src/shared/taskList'
import type { SessionTasks } from '../../src/shared/thread'
import type { BackgroundJob } from '../../src/shared/types'

const STEPS: TaskStep[] = [
  { text: 'Read the record', status: 'completed' },
  { text: 'Parse the plan calls', status: 'completed' },
  { text: 'Show the list', status: 'in_progress' },
  { text: 'Write the report', status: 'pending' },
]
const tasks = (over: Partial<SessionTasks> = {}): SessionTasks => ({ steps: STEPS, turnOpen: true, jobs: [], ...over })

const NOW = Date.parse('2026-12-01T12:00:00.000Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()
/** An agent mid-step and a shell, as the main process stores them. */
const AGENT: BackgroundJob = {
  id: 'a1',
  kind: 'agent',
  name: 'Build approval box',
  startedAt: ago(7 * 60_000 + 5_000),
  activity: { tool: { name: 'Edit', summary: 'src/renderer/thread/TaskList.tsx' }, text: null, at: ago(20_000) },
}
const SHELL: BackgroundJob = { id: 'b1', kind: 'shell', name: 'codex review', startedAt: ago(40_000), activity: null }
const jobsList = () => screen.getByRole('list', { name: /running in background/ })
const jobRows = () => within(jobsList()).getAllByRole('listitem')

const rows = () => within(screen.getByRole('list', { name: 'Task list' })).getAllByRole('listitem')

afterEach(() => vi.useRealTimers())

describe('TaskList', () => {
  it('lists every step with its mark: done, in progress, to do', () => {
    render(<TaskList tasks={tasks()} />)
    expect(screen.getByRole('region', { name: 'Tasks' })).toBeInTheDocument()
    // Each row reads its mark, then its step.
    expect(rows().map((r) => r.textContent)).toEqual(['DoneRead the record', 'DoneParse the plan calls', 'In progressShow the list', 'To doWrite the report'])
    expect(rows().map((r) => r.getAttribute('data-status'))).toEqual(['completed', 'completed', 'in_progress', 'pending'])
    // Each mark is read out, not left to its icon.
    expect(within(rows()[0]!).getByText('Done', { selector: 'span' })).toBeInTheDocument()
    expect(within(rows()[2]!).getByText('In progress', { selector: 'span' })).toBeInTheDocument()
    expect(within(rows()[3]!).getByText('To do', { selector: 'span' })).toBeInTheDocument()
  })

  it('collapses to one line naming the count and the current step, and opens again', () => {
    render(<TaskList tasks={tasks()} />)
    const toggle = screen.getByRole('button', { name: /2 of 4 done/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('list', { name: 'Task list' })).not.toBeInTheDocument()
    expect(toggle).toHaveTextContent('2 of 4 done: Show the list')
    fireEvent.click(toggle)
    expect(rows()).toHaveLength(4)
  })

  it('lists the background jobs under the step in progress only, each with its kind, name, elapsed time and latest step', () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] })
    const { rerender } = render(<TaskList tasks={tasks({ jobs: [AGENT, SHELL] })} />)
    expect(within(rows()[2]!).getByRole('list', { name: '2 jobs running in background' })).toBeInTheDocument()
    expect(screen.getAllByRole('list', { name: /running in background/ })).toHaveLength(1)
    const [agent, shell] = jobRows()
    // Each row reads its kind, its name, how long it has run; a running agent's last tool call under it, in the thread's words.
    expect(agent).toHaveTextContent('AgentBuild approval box7mEdit src/renderer/thread/TaskList.tsx')
    expect(shell).toHaveTextContent(/^Commandcodex review40s$/)
    // The elapsed time moves on while it shows.
    act(() => void vi.advanceTimersByTime(25_000))
    expect(shell).toHaveTextContent(/^Commandcodex review1m$/)
    rerender(<TaskList tasks={tasks({ jobs: [SHELL] })} />)
    expect(jobsList()).toHaveAccessibleName('1 job running in background')
    rerender(<TaskList tasks={tasks({ jobs: [] })} />)
    expect(screen.queryByRole('list', { name: /running in background/ })).not.toBeInTheDocument()
  })

  it("shows an agent's last line of text when its latest step is not a tool call, and nothing when it has none", () => {
    const said: BackgroundJob = { ...AGENT, activity: { tool: null, text: 'Reading the approval flow first.', at: ago(1_000) } }
    const quiet: BackgroundJob = { ...AGENT, id: 'a2', name: 'Idle agent', startedAt: null, activity: null }
    render(<TaskList tasks={tasks({ jobs: [said, quiet] })} />)
    const [first, second] = jobRows()
    expect(first).toHaveTextContent(/Reading the approval flow first\.$/)
    // No start known: no elapsed time; no step yet: no second line.
    expect(second).toHaveTextContent(/^AgentIdle agent$/)
  })

  it('lists the jobs once, under the first step in progress, however many steps are in progress', () => {
    const two = STEPS.map((s) => ({ ...s, status: 'in_progress' as const }))
    render(<TaskList tasks={tasks({ steps: two, jobs: [SHELL] })} />)
    expect(screen.getAllByRole('list', { name: /running in background/ })).toHaveLength(1)
    expect(within(rows()[0]!).getByRole('list', { name: '1 job running in background' })).toBeInTheDocument()
  })

  it('shows a job nothing names as what it is', () => {
    render(<TaskList tasks={tasks({ jobs: [{ ...AGENT, name: null }, { ...SHELL, name: null }] })} />)
    expect(jobRows().map((r) => r.textContent)).toEqual([expect.stringContaining('Background agent'), expect.stringContaining('Background command')])
  })

  it('a loop job shows as Loop, named by its prompt, and one nothing names as a scheduled loop', () => {
    const loop: BackgroundJob = { id: '2ba80af3', kind: 'loop', name: 'say LOOP-TICK', startedAt: null, activity: null }
    render(<TaskList tasks={tasks({ steps: [], turnOpen: false, jobs: [loop, { ...loop, id: 'c3', name: null }] })} />)
    expect(jobRows().map((r) => r.textContent)).toEqual(['Loopsay LOOP-TICK', 'LoopScheduled loop'])
    // What it is, said to screen readers as the other rows say Agent or Command.
    expect(within(jobRows()[0]!).getByText('Loop')).toBeInTheDocument()
  })

  it('with no step in progress, lists the background jobs under the header, folded or open', () => {
    const done = STEPS.map((s) => ({ ...s, status: 'completed' as const }))
    render(<TaskList tasks={tasks({ steps: done, turnOpen: false, jobs: [AGENT, SHELL] })} />)
    const region = screen.getByRole('region', { name: 'Tasks' })
    const list = within(region).getByRole('list', { name: '2 jobs running in background' })
    // Not inside any step's row.
    expect(list.closest('li')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /4 of 4 done/ }))
    expect(screen.queryByRole('list', { name: 'Task list' })).not.toBeInTheDocument()
    expect(within(region).getByRole('list', { name: '2 jobs running in background' })).toBeInTheDocument()
  })

  it('a session with no task list that runs background jobs shows them alone under Running in background', () => {
    const { rerender } = render(<TaskList tasks={tasks({ steps: [], turnOpen: false, jobs: [SHELL] })} />)
    const region = screen.getByRole('region', { name: 'Background jobs' })
    expect(within(region).getByText('Running in background')).toBeInTheDocument()
    expect(within(region).getByRole('list', { name: '1 job running in background' })).toHaveTextContent('codex review')
    expect(screen.queryByRole('region', { name: 'Tasks' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    rerender(<TaskList tasks={tasks({ steps: [], turnOpen: true, jobs: [] })} />)
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })

  it('a fully done list stays while the turn runs, hides once it ends, and shows again when Chad expands it', () => {
    const done = STEPS.map((s) => ({ ...s, status: 'completed' as const }))
    const { rerender } = render(<TaskList tasks={tasks({ steps: done, turnOpen: true })} />)
    expect(screen.getByRole('region', { name: 'Tasks' })).toBeInTheDocument()
    // Background jobs still running keep it after the turn ends.
    rerender(<TaskList tasks={tasks({ steps: done, turnOpen: false, jobs: [SHELL] })} />)
    expect(screen.getByRole('region', { name: 'Tasks' })).toBeInTheDocument()
    rerender(<TaskList tasks={tasks({ steps: done, turnOpen: false })} />)
    expect(screen.queryByRole('region', { name: 'Tasks' })).not.toBeInTheDocument()
  })

  it('a list Chad expanded himself stays shown after it settles', () => {
    const { rerender } = render(<TaskList tasks={tasks()} />)
    const toggle = screen.getByRole('button', { name: /2 of 4 done/ })
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    const done = STEPS.map((s) => ({ ...s, status: 'completed' as const }))
    rerender(<TaskList tasks={tasks({ steps: done, turnOpen: false })} />)
    expect(rows()).toHaveLength(4)
    expect(screen.getByRole('button', { name: /4 of 4 done/ })).toBeInTheDocument()
  })
})
