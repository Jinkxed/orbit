import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Agents } from '../../src/renderer/agents/Agents'
import type { AgentsProps } from '../../src/renderer/agents/Agents'
import { managedActivity, runningNow } from '../../src/renderer/agents/running'
import type { RunningJob } from '../../src/renderer/agents/running'
import { sessionFamilies } from '../../src/shared/outside'
import { nextWords } from '../../src/renderer/agents/words'
import { App } from '../../src/renderer/App'
import { dotDisplayName } from '../../src/shared/dot'
import { createFixtureBridge, sampleSeed, sampleStanding, withAgentPreview, DOT_PREVIEWS, withDotPreview } from '../../src/renderer/fixtures/orbit.fixture'
import * as ticketChip from '../../src/renderer/board/TicketChip'
import * as overview from '../../src/renderer/agents/overview'
import * as jobs from '../../src/shared/jobs'
import { jobLabel } from '../../src/shared/jobs'
import { STANDING_REFRESH_AFTER_MS } from '../../src/shared/standing'
import type { StandingAgent, StandingList } from '../../src/shared/standing'
import { submittedDefinition, useManagedList } from '../../src/renderer/agents/ManagedAgents'
import { sentPrompts } from '../../src/renderer/composer/promptHistory'
import { REVIEWER, type DraftList, type PortableBridge } from '../../src/shared/portableAgents'
import type { BackgroundJob } from '../../src/shared/types'
import { deferred } from '../deferred'
import { broadcasts, outsideRow, run } from './helpers'

const NOW = Date.parse('2026-12-04T15:00:00')
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString()

function agent(partial: Partial<StandingAgent> & Pick<StandingAgent, 'key' | 'name'>): StandingAgent {
  return {
    provider: 'claude',
    source: 'claude-desktop',
    schedule: '30 6 * * 1-5',
    enabled: true,
    state: 'scheduled',
    lastRun: { id: 'r1', at: ago(60), result: 'ok', opens: true },
    nextRunAt: null,
    runs: [],
    opens: true,
    freshness: { kind: 'live' },
    ...partial,
  }
}

function dotAgent(over: Partial<StandingAgent> = {}) {
  return agent({
    key: 'dot:room-pip', name: 'Pip', provider: 'dot', source: 'dot', schedule: null, enabled: null,
    state: 'idle', session: { type: 'run', id: 'dot-pip' }, ...over,
  })
}

const job = (over: Partial<RunningJob> & Pick<RunningJob, 'key' | 'label'>): RunningJob => ({
  provider: 'claude',
  kind: 'agent',
  startedAt: ago(12),
  session: 'Orbit: agents tab gate',
  ref: { type: 'outside', id: 'o16' },
  ...over,
})

function renderAgents(props: Partial<AgentsProps> = {}) {
  const all: AgentsProps = {
    standing: { agents: [], problems: [] },
    errors: [],
    running: [],
    now: NOW,
    onRefresh: vi.fn(async () => {}),
    onOpen: vi.fn(async () => {}),
    onGoTo: vi.fn(),
    ...props,
  }
  render(<Agents {...all} />)
  return all
}

const region = (name: string) => screen.getByRole('region', { name })
const rowNames = (name: string) =>
  within(region(name))
    .getAllByRole('listitem')
    .filter((li) => li.hasAttribute('aria-label'))
    .map((li) => li.getAttribute('aria-label'))

describe('Agents', () => {
  it('waits for the detailed list to land on an unconfigured draft when standing agents arrive first', async () => {
    const pending = deferred<DraftList>()
    const list = vi.fn(() => pending.promise)
    const bridge = createFixtureBridge()
    bridge.portable = { list } as unknown as PortableBridge
    const onFocused = vi.fn()
    renderAgents({ bridge, focus: { key: 'local-draft' }, onFocused })

    expect(list).toHaveBeenCalledExactlyOnceWith()
    expect(onFocused).not.toHaveBeenCalled()

    await act(async () => pending.resolve({
      drafts: [{
        id: 'local-draft', revision: 1, updatedAt: ago(0),
        definition: { schemaVersion: 2, name: 'Review the brief', instructions: 'Review work' },
      }],
      problems: [], model: null,
    }))
    expect(screen.getByRole('listitem', { name: 'Review the brief' })).toHaveAttribute('data-flash')
    expect(onFocused).toHaveBeenCalledTimes(1)
  })

  it('skips unchanged running jobs when the shell rebuilds its rows for another session', () => {
    const elapsed = vi.spyOn(jobs, 'formatElapsed')
    const standing = { agents: [], problems: [] }
    const view = (label: string, now: number) => <Agents standing={standing} errors={[]} now={now}
      running={[job({ key: 'a', label }), job({ key: 'b', label: 'Tests' })]}
      onRefresh={vi.fn()} onOpen={vi.fn()} onGoTo={vi.fn()} />
    try {
      const { rerender } = render(view('Review', NOW))
      expect(elapsed).toHaveBeenCalledTimes(2)
      rerender(view('Review', NOW + 10))
      expect(elapsed).toHaveBeenCalledTimes(2)
      rerender(view('Review changes', NOW + 20))
      expect(elapsed).toHaveBeenCalledTimes(3)
      expect(screen.getByText('Review changes')).toBeVisible()
    } finally { elapsed.mockRestore() }
  })

  it('combines sources by activity and counts each card once', () => {
    renderAgents({
      standing: sampleStanding(NOW),
      running: [job({ key: 'a', label: 'Gate review workflow', kind: 'workflow' }), job({ key: 'b', label: 'codex review', session: 'Harbor: review gate' })],
    })
    expect(screen.getByRole('heading', { name: 'Agents' })).toBeInTheDocument()
    expect(rowNames('Needs you')).toEqual(['Morning brief', 'Weekly report'])
    expect(rowNames('Running')).toEqual(['Fix the flaky retry test', 'Gate review workflow in Orbit: agents tab gate', 'codex review in Harbor: review gate'])
    expect(rowNames('Ran this week')).toEqual(['Dependency sweep', 'Bump the lint config'])
    expect(within(region('Needs you')).getByText('2')).toBeInTheDocument()
    expect(within(region('Running')).getByText('3')).toBeInTheDocument()
    expect(within(region('Ran this week')).getByText('2')).toBeInTheDocument()
  })

  it('offers a paused migration for scheduled and unscheduled sources on cards and in details', () => {
    const onDraft = vi.fn()
    const agents = [
      agent({ key: 'weekly', name: 'Report', state: 'paused', enabled: false }),
      agent({ key: 'once', name: 'One-time task', schedule: null }),
      agent({ key: 'cloud', name: 'Cloud task', source: 'codex-cloud', provider: 'codex', schedule: null, enabled: null }),
    ]
    const { onOpen, onGoTo } = renderAgents({ standing: { agents, problems: [] }, onDraft })
    for (const { name, schedule } of agents) {
      const card = within(screen.getByRole('listitem', { name }))
      fireEvent.click(card.getByRole('button', { name: 'Migrate to Orbit' }))
      const text = onDraft.mock.lastCall![0]
      expect(text).toContain(name)
      expect(text).toContain('paused Orbit Managed agent')
      expect(text).toContain('Leave the original unchanged')
      if (schedule) expect(text).toContain(schedule)
      else expect(text).not.toContain('recorded schedule')
    }
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(onOpen).not.toHaveBeenCalled()
    expect(onGoTo).not.toHaveBeenCalled()
    const fromCard = onDraft.mock.lastCall![0]
    fireEvent.click(screen.getByText('Cloud task'))
    const panel = within(screen.getByRole('complementary', { name: 'Cloud task' }))
    fireEvent.click(panel.getByRole('button', { name: 'Migrate to Orbit' }))
    expect(onDraft).toHaveBeenCalledTimes(4)
    expect(onDraft).toHaveBeenLastCalledWith(fromCard, 'cloud')
  })

  it('offers migration on external jobs without copying commands or loop prompts or duplicating managed work', () => {
    const onDraft = vi.fn()
    const managed = outsideRow({ kind: 'run', id: 'parent', startedByManagedAgent: true })
    renderAgents({ onDraft, byRun: new Map([[managed.id, managed]]), running: [
      job({ key: 'agent', label: 'Review changes' }),
      job({ key: 'workflow', kind: 'workflow', label: 'Collect results' }),
      job({ key: 'shell', kind: 'shell', label: 'Command text' }),
      job({ key: 'loop', kind: 'loop', label: 'Prompt text' }),
      job({ key: 'personal', label: 'Personal task', provider: 'dot' }),
      job({ key: 'child', label: 'Managed work', ref: { type: 'run', id: managed.id } }),
      job({ key: 'shift', kind: 'shift', label: 'Night shift', shift: { shiftRunId: 's', state: 'Working' } }),
    ] })
    const actions = screen.getAllByRole('button', { name: 'Migrate to Orbit' })
    expect(actions).toHaveLength(4)
    for (const button of actions) fireEvent.click(button)
    expect(onDraft.mock.calls.map(([, key]) => key)).toEqual(['agent', 'workflow', 'shell', 'loop'])
    for (const [text, kind] of onDraft.mock.calls) {
      expect(text).toContain(kind)
      expect(text).not.toMatch(/Review changes|Collect results|Command text|Prompt text|agents tab gate/)
    }
  })

  it('keeps the full title and a text status on narrow cards, with an independent action to open the agent', () => {
    const name = 'Daily review of outstanding requests across all workspaces'
    const paused = agent({ key: 'a', name, state: 'paused', enabled: false })
    renderAgents({ standing: { agents: [paused], problems: [] } })
    const card = within(screen.getByRole('listitem', { name }))
    expect(card.getByTitle(name)).toHaveTextContent(name)
    expect(card.getByText('Paused')).toBeVisible()
    expect(card.getByRole('button', { name: 'Open ' + name })).toBeEnabled()
  })

  it('distinguishes a one-time desktop task from a cloud task in the same section', () => {
    const standing: StandingList = {
      agents: [
        agent({ key: 'claude-desktop:once', name: 'Once at five', schedule: null, nextRunAt: '2026-12-04T17:00:00' }),
        agent({ key: 'codex-cloud:t1', name: 'Cloud task', provider: 'codex', source: 'codex-cloud', schedule: null, enabled: null, state: 'done' }),
      ],
      problems: [],
    }
    renderAgents({ standing })
    expect(rowNames('Ran this week')).toEqual(['Once at five', 'Cloud task'])
    const mark = (name: string) => within(screen.getByRole('listitem', { name })).getByRole('img')
    expect(mark('Once at five')).toHaveAccessibleName('3rd Party Agents')
    expect(mark('Cloud task')).toHaveAccessibleName('In the cloud')
  })

  it('says each row in words: the schedule, On or Paused, the last run, and the next run or how fresh', () => {
    const standing: StandingList = {
      agents: [
        agent({ key: 'k1', name: 'Morning brief', nextRunAt: '2026-12-05T06:30:00' }),
        agent({ key: 'k2', name: 'Dependency sweep', provider: 'codex', schedule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', enabled: false, state: 'paused' }),
        agent({
          key: 'k3',
          name: 'Weekly report',
          schedule: '0 8 * * 5',
          state: 'failed',
          lastRun: { id: 'r9', at: ago(60 * 26), result: 'failed', opens: true },
          freshness: { kind: 'as-of', at: ago(120) },
          nextRunAt: '2026-12-11T08:00:00',
        }),
        agent({ key: 'k4', name: 'Fresh task', schedule: 'every morning', lastRun: null }),
      ],
      problems: [],
    }
    renderAgents({ standing })
    const row = (name: string) => screen.getByRole('listitem', { name })
    expect(row('Morning brief')).toHaveTextContent('Weekdays 6:30')
    expect(row('Morning brief')).toHaveTextContent('On')
    expect(row('Morning brief')).toHaveTextContent('1h ago')
    expect(row('Morning brief')).toHaveTextContent('Next tomorrow 6:30 AM')
    expect(row('Dependency sweep')).toHaveTextContent('Daily 9:00')
    expect(row('Dependency sweep')).toHaveTextContent('Paused')
    expect(row('Dependency sweep')).not.toHaveTextContent('Next')
    // Known only as of a time: that, not a next run Orbit cannot vouch for.
    expect(row('Weekly report')).toHaveTextContent('Fridays 8:00')
    expect(row('Weekly report')).toHaveTextContent('Failed yesterday')
    expect(row('Weekly report')).toHaveTextContent('as of 2h ago')
    expect(row('Weekly report')).not.toHaveTextContent('Next')
    // A schedule it cannot say in words shows as written; an agent that has not run says so.
    expect(row('Fresh task')).toHaveTextContent('every morning')
    expect(row('Fresh task')).toHaveTextContent('Not run yet')
  })

  it('keeps main order, so a run waiting on Chad leads, in the board’s Needs you chip', () => {
    const standing: StandingList = {
      agents: [
        agent({ key: 'n', name: 'Waiting one', state: 'needs-you', lastRun: { id: 'r', at: ago(30), result: 'needs-you', opens: true } }),
        agent({ key: 'f', name: 'Failed one', state: 'failed', lastRun: { id: 'r', at: ago(30), result: 'failed', opens: true } }),
        agent({ key: 'o', name: 'Fine one' }),
      ],
      problems: [],
    }
    renderAgents({ standing })
    expect(rowNames('Needs you')).toEqual(['Waiting one', 'Failed one'])
    expect(rowNames('Ran this week')).toEqual(['Fine one'])
    const waiting = within(region('Needs you')).getByRole('listitem', { name: 'Waiting one' })
    expect(within(waiting).getByText('Needs you').closest('[data-color]')).toHaveAttribute('data-color', 'warning')
  })

  it('hides each empty section, and says so in one line when everything is empty', () => {
    const cloudOnly: StandingList = { agents: [agent({ key: 'codex-cloud:c', name: 'Cloud task', provider: 'codex', source: 'codex-cloud', schedule: null, enabled: null })], problems: [] }
    const first = render(
      <Agents standing={cloudOnly} errors={[]} running={[]} now={NOW} onRefresh={vi.fn()} onOpen={vi.fn()} onGoTo={vi.fn()} />,
    )
    expect(screen.queryByRole('region', { name: 'Needs you' })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Idle' })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Running' })).not.toBeInTheDocument()
    expect(region('Ran this week')).toHaveTextContent('Cloud task')
    // A cloud run has no schedule and no switch: neither cell says anything.
    expect(within(region('Ran this week')).getByRole('listitem', { name: 'Cloud task' })).not.toHaveTextContent(/On|Paused/)
    expect(screen.queryByText('Nothing is scheduled or running.')).not.toBeInTheDocument()
    first.unmount()

    const second = render(
      <Agents standing={{ agents: [], problems: [] }} errors={[]} running={[]} now={NOW} onRefresh={vi.fn()} onOpen={vi.fn()} onGoTo={vi.fn()} />,
    )
    expect(screen.queryAllByRole('region')).toEqual([])
    expect(screen.getByText('Nothing is scheduled or running.')).toBeInTheDocument()
    second.unmount()

    // Before the first read there is nothing to say yet, not "nothing".
    render(<Agents standing={null} errors={[]} running={[]} now={NOW} onRefresh={vi.fn()} onOpen={vi.fn()} onGoTo={vi.fn()} />)
    expect(screen.queryByText('Nothing is scheduled or running.')).not.toBeInTheDocument()
  })

  it('reports unreadable sources even when there are no status sections', () => {
    renderAgents({
      standing: {
        agents: [],
        problems: [
          { source: 'codex-app', message: 'the automations table has no rrule column' },
          { source: 'codex-cloud', message: 'codex cloud list exited 1' },
        ],
      },
    })
    expect(screen.queryAllByRole('region')).toHaveLength(0)
    expect(screen.getAllByRole('alert').map(el => el.textContent)).toEqual([
      "Couldn't read Codex automations: the automations table has no rrule column",
      "Couldn't read Codex Cloud: codex cloud list exited 1",
    ])
    expect(screen.queryByText('Nothing is scheduled or running.')).not.toBeInTheDocument()
  })

  it('unfolds a row’s runs on click, each with its result, and Open only on runs that open', () => {
    const props = renderAgents({ standing: sampleStanding(NOW) })
    const brief = within(region('Needs you')).getByRole('listitem', { name: 'Morning brief' })
    const toggle = within(brief).getByRole('button', { name: 'Runs of Morning brief' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('list', { name: 'Recent runs of Morning brief' })).not.toBeInTheDocument()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const runs = within(screen.getByRole('list', { name: 'Recent runs of Morning brief' })).getAllByRole('listitem')
    expect(runs).toHaveLength(4)
    expect(runs[0]).toHaveTextContent('Needs you')
    expect(runs[1]).toHaveTextContent('Done')
    // A finished run's check is the board's Done, in its color.
    expect(runs[1]!.querySelector('svg')).toHaveAttribute('stroke', 'var(--status-done)')
    expect(runs[3]).toHaveTextContent('Skipped')
    // The skipped run never ran, so nothing opens it.
    expect(within(runs[3]!).queryByRole('button', { name: /^Open/ })).not.toBeInTheDocument()
    fireEvent.click(within(runs[1]!).getByRole('button', { name: /^Open the run of/ }))
    expect(props.onOpen).toHaveBeenCalledWith('claude-desktop:morning-brief', 's-brief-3')
    fireEvent.click(toggle)
    expect(screen.queryByRole('list', { name: 'Recent runs of Morning brief' })).not.toBeInTheDocument()
  })

  it('tracks the focused provider run by id when timestamps match and the status changes', async () => {
    const onOpen = vi.fn(async () => {})
    const runs = ['first', 'second'].map(id => ({ id, at: ago(10), result: 'ok' as const, opens: true }))
    const view = (state: StandingAgent['state']) => <Agents
      standing={{ agents: [agent({ key: 'a', name: 'Digest', runs, state })], problems: [] }}
      errors={[]} running={[]} now={NOW} onRefresh={vi.fn()} onOpen={onOpen} onGoTo={vi.fn()} />
    const { rerender } = render(view('running'))
    fireEvent.click(screen.getByRole('button', { name: 'Runs of Digest' }))
    const second = () => screen.getAllByRole('button', { name: /Open the run of/ })[1]!
    second().focus()
    rerender(view('done'))
    expect(second()).toHaveFocus()
    await act(async () => { fireEvent.click(second()) })
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('a', 'second')
  })

  it('keeps a pending provider action and its error when a card moves between sections', async () => {
    const request = deferred()
    const onOpen = vi.fn(() => request.promise)
    const view = (state: StandingAgent['state']) => <Agents
      standing={{ agents: [agent({ key: 'a', name: 'Digest', state })], problems: [] }}
      errors={[]} running={[]} now={NOW} onRefresh={vi.fn()} onOpen={onOpen} onGoTo={vi.fn()} />
    const { rerender } = render(view('running'))
    const button = (name: string) => within(region(name)).getByRole('button', { name: 'Open Digest' })
    fireEvent.click(button('Running'))
    rerender(view('done'))
    expect(button('Ran this week')).toBeDisabled()
    fireEvent.click(button('Ran this week'))
    expect(onOpen).toHaveBeenCalledTimes(1)
    await act(async () => request.reject(new Error('Link unavailable')))
    expect(within(region('Ran this week')).getByRole('alert')).toHaveTextContent('Link unavailable')
    expect(button('Ran this week')).toBeEnabled()
  })

  it('Open asks main for the agent by key, and a failure shows why under its row', async () => {
    const onOpen = vi.fn(async (key: string) => {
      if (key === 'b') throw new Error('No link for this routine')
    })
    renderAgents({
      standing: { agents: [agent({ key: 'a', name: 'Opens fine' }), agent({ key: 'b', name: 'Will fail' }), agent({ key: 'c', name: 'Opens nothing', opens: false })], problems: [] },
      onOpen,
    })
    fireEvent.click(screen.getByRole('button', { name: 'Open Opens fine' }))
    expect(onOpen).toHaveBeenCalledWith('a')
    fireEvent.click(screen.getByRole('button', { name: 'Open Will fail' }))
    const failed = within(region('Ran this week')).getByRole('listitem', { name: 'Will fail' })
    expect(await within(failed).findByRole('alert')).toHaveTextContent('No link for this routine')
    expect(screen.queryByRole('button', { name: 'Open Opens nothing' })).not.toBeInTheDocument()
    // A row with no runs has nothing to unfold.
    expect(screen.queryByRole('button', { name: /^Runs of/ })).not.toBeInTheDocument()
  })

  it('a row whose only run is its last run does not unfold to repeat it', () => {
    const run = { id: 'r1', at: '2026-12-04T10:00:00.000Z', result: 'running' as const, opens: true }
    renderAgents({ standing: { agents: [agent({ key: 'a', name: 'One run', lastRun: run, runs: [run] })], problems: [] } })
    expect(screen.queryByRole('button', { name: 'Runs of One run' })).not.toBeInTheDocument()
  })

  it('A running job goes to its session, by its arrow or its title', () => {
    const j = job({ key: 'a', label: 'Gate review workflow', kind: 'workflow' })
    const props = renderAgents({ running: [j] })
    const row = within(region('Running')).getByRole('listitem')
    expect(row).toHaveTextContent('Running 12m')
    fireEvent.click(within(row).getByRole('button', { name: 'Go to session Orbit: agents tab gate' }))
    fireEvent.click(within(row).getByRole('button', { name: 'Orbit: agents tab gate' }))
    expect(props.onGoTo).toHaveBeenCalledTimes(2)
    expect(props.onGoTo).toHaveBeenCalledWith(j)
    expect(within(row).queryByRole('button', { name: /Linear ticket/ })).toBeNull()
  })

  it('keeps a recently active assistant out of the weekly count and hides its section when filtered', () => {
    const dot = dotAgent()
    const task = agent({ key: 'claude-desktop:brief', name: 'Brief' })
    renderAgents({ standing: { agents: [dot, task], problems: [] } })
    expect(rowNames('Personal Assistants')).toEqual(['Pip'])
    expect(rowNames('Ran this week')).toEqual(['Brief'])
    expect(within(region('Ran this week')).getByText('1')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Anthropic only' }))
    expect(screen.queryByRole('region', { name: 'Personal Assistants' })).toBeNull()
    expect(rowNames('Ran this week')).toEqual(['Brief'])
  })

  it('preserves status order in a saved group and returns an idle assistant to its own section on removal', async () => {
    const dot = dotAgent({ lastRun: null })
    const task = agent({ key: 'claude-desktop:brief', name: 'Brief' })
    localStorage.setItem('orbit.agents.groups.v1', JSON.stringify([{ id: 'g', label: 'Daily', members: [dot.key, task.key] }]))
    renderAgents({ standing: { agents: [dot, task], problems: [] } })
    expect(rowNames('Daily')).toEqual(['Brief', 'Pip'])
    expect(screen.queryByRole('region', { name: 'Personal Assistants' })).toBeNull()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove Pip from group' })))
    expect(rowNames('Personal Assistants')).toEqual(['Pip'])
    expect(rowNames('Ran this week')).toEqual(['Brief'])
  })

  it.each([['running', 'Running'], ['needs-you', 'Needs you']] as const)(
    'shows a %s assistant before the first timestamp arrives', (state, label) => {
      const dot = dotAgent({ state, lastRun: null })
      renderAgents({ standing: { agents: [dot], problems: [] } })
      const section = within(region('Personal Assistants'))
      expect(section.getByText(label)).toBeVisible()
      expect(section.queryByText('Not run yet')).toBeNull()
    },
  )

  it('the ChatGPT dot is marked as a cloud agent, says where it stands, and goes to its session in Orbit rather than opening an app', () => {
    const latest = { id: 'latest', at: ago(5), result: 'running' as const, opens: false }
    const dot = dotAgent({ state: 'running', lastRun: latest, runs: [latest] })
    const session = outsideRow({
      id: 'dot-pip', kind: 'run', provider: 'dot',
      tickets: [{ id: 'DEMO-43', title: 'Check the morning summary', description: null, url: null, status: null, statusType: null, updatedAt: null }],
    })
    const props = renderAgents({
      onDraft: vi.fn(),
      standing: { agents: [dot], problems: [{ source: 'dot', message: 'unused' }] },
      byRun: new Map([[session.id, session]]),
    })
    expect(screen.queryByRole('region', { name: 'Running' })).toBeNull()
    const row = within(region('Personal Assistants')).getByRole('listitem', { name: 'Pip' })
    expect(within(row).getByRole('img', { name: 'In the cloud' })).toBeVisible()
    expect(row).toHaveTextContent('Running 5m')
    expect(within(row).getByRole('button', { name: 'Linear ticket DEMO-43, state unknown' })).toBeVisible()
    expect(within(row).queryByRole('button', { name: 'Open Pip' })).not.toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: 'Migrate to Orbit' })).toBeNull()
    fireEvent.click(within(row).getByRole('button', { name: 'Go to Pip' }))
    expect(props.onGoTo).toHaveBeenCalledExactlyOnceWith({ ref: { type: 'run', id: 'dot-pip' } })
    expect(props.onOpen).not.toHaveBeenCalled()
    expect(screen.getByText("Couldn't read your ChatGPT dot: unused")).toBeInTheDocument()
    fireEvent.click(within(row).getByRole('button', { name: 'Pip' }))
    const panel = within(screen.getByRole('complementary', { name: 'Pip' }))
    expect(panel.queryByRole('button', { name: 'Migrate to Orbit' })).toBeNull()
    expect(panel.getByRole('button', { name: 'Go to Pip' })).toBeVisible()
  })

  it('Refresh fetches the cloud sources again, and a failed read shows above the sections', () => {
    const standing = sampleStanding(NOW)
    const props = renderAgents({ errors: ['codex cloud list failed', 'standing store unreadable'], standing })
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toEqual([
      'codex cloud list failed', 'standing store unreadable', "Couldn't read Claude scheduled tasks: " + standing.problems[0]!.message,
    ])
    fireEvent.click(screen.getByRole('button', { name: 'Refresh agents' }))
    expect(props.onRefresh).toHaveBeenCalledTimes(1)
  })

  it('a click while a refresh runs asks again, and the spinner follows the latest request alone', async () => {
    const answers: (() => void)[] = []
    const onRefresh = vi.fn(() => new Promise<void>((resolve) => answers.push(resolve)))
    renderAgents({ onRefresh })
    const button = screen.getByRole('button', { name: 'Refresh agents' })
    fireEvent.click(button)
    expect(button).toHaveAttribute('aria-busy', 'true')
    // The first fetch hangs: a second click still goes out, so main can stop it and start anew.
    fireEvent.click(button)
    expect(onRefresh).toHaveBeenCalledTimes(2)
    // The replaced one settling does not stop the spinner while the latest still runs.
    await act(async () => answers[0]!())
    expect(button).toHaveAttribute('aria-busy', 'true')
    await act(async () => answers[1]!())
    expect(button).toHaveAttribute('aria-busy', 'false')
  })

  it('a cloud run in progress known only as of a fetch reads "Running" alone; a live source’s is timed', () => {
    const running = { id: 'r1', at: ago(12), result: 'running' as const, opens: true }
    renderAgents({
      standing: {
        agents: [
          agent({ key: 'claude-desktop:live', name: 'Live task', state: 'running', lastRun: running }),
          agent({ key: 'claude-cloud:routine', name: 'Routine', source: 'claude-cloud', state: 'running', lastRun: running, freshness: { kind: 'as-of', at: ago(1) } }),
          agent({
            key: 'codex-cloud:t',
            name: 'Cloud task',
            provider: 'codex',
            source: 'codex-cloud',
            schedule: null,
            enabled: null,
            state: 'running',
            lastRun: running,
            runs: [running],
            freshness: { kind: 'as-of', at: ago(1) },
          }),
        ],
        problems: [],
      },
    })
    const row = (name: string) => within(region('Running')).getByRole('listitem', { name })
    expect(row('Live task')).toHaveTextContent('Running 12m')
    // Its run time is when it was last seen, not when it started: no elapsed time to give.
    expect(row('Routine')).toHaveTextContent(/Running(?! \d)/)
    expect(row('Routine')).not.toHaveTextContent('Running 12m')
    expect(row('Cloud task')).toHaveTextContent(/Running(?! \d)/)
    expect(row('Cloud task')).not.toHaveTextContent('Running 12m')
  })

  it('keeps provider order and sorts cloud tasks newest first within each status', () => {
    const cloud = (id: string, min: number | null, state: StandingAgent['state'] = 'done') =>
      agent({
        key: `codex-cloud:${id}`,
        name: id,
        provider: 'codex',
        source: 'codex-cloud',
        schedule: null,
        enabled: null,
        state,
        lastRun: min === null ? null : { id, at: ago(min), result: state === 'failed' ? 'failed' : 'ok', opens: true },
      })
    renderAgents({
      standing: {
        // Main's order: failed first, then the rest.
        agents: [
          agent({ key: 'n', name: 'Waiting one', state: 'needs-you', lastRun: { id: 'r', at: ago(300), result: 'needs-you', opens: true } }),
          agent({ key: 'o', name: 'Fine one', lastRun: { id: 'r', at: ago(5), result: 'ok', opens: true } }),
          cloud('Failed long ago', 600, 'failed'),
          cloud('Never ran', null),
          cloud('Older', 120),
          cloud('Newest', 3),
        ],
        problems: [],
      },
    })
    expect(rowNames('Needs you')).toEqual(['Waiting one', 'Failed long ago'])
    expect(rowNames('Ran this week')).toEqual(['Fine one', 'Newest', 'Older'])
    expect(rowNames('Idle')).toEqual(['Never ran'])
  })
})

describe('nextWords', () => {
  // NOW is a Friday afternoon.
  it.each([
    ['later today, the time alone', '2026-12-04T18:30:00', '6:30 PM'],
    ['tomorrow, by that word', '2026-12-05T06:30:00', 'tomorrow 6:30 AM'],
    ['within the week, its weekday', '2026-12-07T09:00:00', 'Mon 9:00 AM'],
    ['a week or more out, its date', '2026-12-11T08:00:00', 'Dec 11, 8:00 AM'],
    ['already past, its date', '2026-12-03T08:00:00', 'Dec 3, 8:00 AM'],
  ])('%s', (_, iso, words) => {
    expect(nextWords(iso, NOW)).toBe(words)
  })
})

describe('the fixture bridge’s refresh', () => {
  afterEach(() => vi.restoreAllMocks())

  it('fetches only when forced or stale, stamps the cloud runs as known then, and broadcasts only what changed', async () => {
    let at = NOW
    vi.spyOn(Date, 'now').mockImplementation(() => at)
    const bridge = createFixtureBridge(sampleSeed(NOW))
    const heard = vi.fn()
    bridge.onChange((e) => e.kind === 'standing' && heard())
    const cloudAsOf = async () =>
      (await bridge.standing.list()).agents.filter((a) => a.source === 'codex-cloud').map((a) => a.freshness)

    // Never fetched: arriving fetches, and the cloud rows are known as of now.
    await expect(bridge.standing.refresh(false)).resolves.toBeUndefined()
    expect(heard).toHaveBeenCalledTimes(1)
    expect(await cloudAsOf()).toEqual([
      { kind: 'as-of', at: new Date(NOW).toISOString() },
      { kind: 'as-of', at: new Date(NOW).toISOString() },
    ])
    // A minute later the fetch is fresh: arriving again fetches nothing and says nothing.
    at = NOW + 60_000
    await bridge.standing.refresh(false)
    expect(heard).toHaveBeenCalledTimes(1)
    // Refresh fetches whatever the age.
    await bridge.standing.refresh(true)
    expect(heard).toHaveBeenCalledTimes(2)
    expect((await cloudAsOf())[0]).toEqual({ kind: 'as-of', at: new Date(at).toISOString() })
    // Past the limit, arriving fetches again.
    at += STANDING_REFRESH_AFTER_MS
    await bridge.standing.refresh(false)
    expect(heard).toHaveBeenCalledTimes(3)
  })

  it('a Codex Cloud sample carries its one run as both its last and its only run, as the reader builds it', () => {
    for (const a of sampleStanding(NOW).agents.filter((x) => x.source === 'codex-cloud')) {
      expect(a.runs).toEqual([a.lastRun])
      expect(a.key).toBe(`codex-cloud:${a.lastRun!.id}`)
      expect(a.provider).toBe('codex')
    }
  })
})

describe('runningNow', () => {
  const bg = (id: string, kind: BackgroundJob['kind'], name: string | null, startedMin: number | null, extra: Partial<BackgroundJob> = {}): BackgroundJob => ({
    id,
    kind,
    name,
    startedAt: startedMin === null ? null : ago(startedMin),
    activity: null,
    ...extra,
  })

  it('lists every live job on every row with its session, newest first, unknown starts last', () => {
    const rows = [
      outsideRow({ id: 's1', title: 'Harbor: review gate', recordActivityAt: ago(2), jobs: [bg('j1', 'shell', 'codex review', 30), bg('j2', 'agent', null, null)] }),
      outsideRow({ id: 's2', provider: 'codex', firstMessage: 'Release notes', recordActivityAt: ago(1), jobs: [bg('j3', 'workflow', null, 5)] }),
      outsideRow({ id: 's3', kind: 'run', title: 'No jobs', recordActivityAt: ago(1) }),
    ]
    const running = runningNow(rows, NOW)
    expect(running.map((r) => [r.label, r.session, r.provider])).toEqual([
      [jobLabel({ kind: 'workflow', name: null }), 'Release notes', 'codex'],
      ['codex review', 'Harbor: review gate', 'claude'],
      ['Background agent', 'Harbor: review gate', 'claude'],
    ])
    expect(running[0]).toMatchObject({ key: 'outside:s2:j3', kind: 'workflow', ref: { type: 'outside', id: 's2' } })
  })

  it('leaves out jobs the cards no longer count: a record quiet past the stale limit, a loop past its end', () => {
    const rows = [
      outsideRow({ id: 'quiet', recordActivityAt: ago(7 * 60), jobs: [bg('j1', 'agent', 'Stale agent', 8 * 60)] }),
      outsideRow({
        id: 'loops',
        recordActivityAt: ago(7 * 60),
        jobs: [bg('l1', 'loop', 'check CI', 9 * 60, { until: ago(5) }), bg('l2', 'loop', 'watch deploy', 9 * 60, { until: new Date(NOW + 60_000).toISOString() })],
      }),
    ]
    expect(runningNow(rows, NOW).map((r) => r.label)).toEqual(['watch deploy'])
  })

  it('lists jobs from the board rows alone: a run row’s job goes to that run, an outside row’s to that session', () => {
    const rows = [
      outsideRow({ id: 'r7', kind: 'run', title: 'Billing: reconcile seats', cardKey: 'run:r7', recordActivityAt: ago(1), jobs: [bg('j1', 'shell', 'pnpm test', 4)] }),
      outsideRow({ id: 's1', title: 'Harbor: review gate', recordActivityAt: ago(2), jobs: [bg('b1', 'agent', 'Board agent', 10)] }),
    ]
    const running = runningNow(rows, NOW)
    expect(running.map((r) => [r.key, r.label, r.session])).toEqual([
      ['run:r7:j1', 'pnpm test', 'Billing: reconcile seats'],
      ['outside:s1:b1', 'Board agent', 'Harbor: review gate'],
    ])
    expect(running[0]!.ref).toEqual({ type: 'run', id: 'r7' })
    expect(running[1]!.ref).toEqual({ type: 'outside', id: 's1' })
    // A job names its session and nothing else.
    for (const r of running) expect(Object.keys(r).sort()).toEqual(['key', 'kind', 'label', 'provider', 'ref', 'session', 'startedAt'])
    // No rows, no jobs: nothing is read from anywhere else.
    expect(runningNow([], NOW)).toEqual([])
  })
})

it('keeps redundant calendar drafts out of both the bell and portfolio, and restores them on configuration changes', async () => {
  const bridge = createFixtureBridge({})
  const data: DraftList = {
    drafts: ['linked', 'duplicate', 'other'].map(id => ({
      id, revision: 1, updatedAt: ago(0), definition: { schemaVersion: 2, name: id, instructions: 'Review work' },
    })),
    portfolio: { linked: { folder: '/Calendar', provider: 'codex', history: [] } },
    calendarDuplicates: { candidates: ['duplicate'], ids: ['duplicate'] },
    model: null, problems: [],
  }
  const list = vi.fn(async () => structuredClone(data))
  bridge.portable = { list } as unknown as PortableBridge
  const emit = broadcasts(bridge)
  const { result, rerender } = renderHook(details => useManagedList(bridge, details), { initialProps: false })
  await waitFor(() => expect(result.current.attention.duplicate?.reason).toBeNull())
  expect(list).toHaveBeenCalledExactlyOnceWith(undefined, 'status')
  rerender(true)
  await waitFor(() => expect(result.current.list.drafts.map(d => d.id)).toEqual(['linked', 'duplicate', 'other']))
  await emit({ kind: 'managed', agentId: 'linked' })
  expect(list).toHaveBeenLastCalledWith(['linked'])
  expect(list).toHaveBeenCalledTimes(3)
  await emit({ kind: 'portable', configuredId: 'linked' })
  expect(list).toHaveBeenLastCalledWith(['linked'])
  data.calendarDuplicates!.ids = []
  await emit({ kind: 'portable', configuredId: 'linked', calendar: true })
  expect(list).toHaveBeenLastCalledWith(['linked', 'duplicate'])
  expect(list).toHaveBeenCalledTimes(5)
  expect(result.current.attention.duplicate.reason).toBe('Review draft')
  expect(result.current.list.drafts).toHaveLength(3)
})

it('counts live managed families and follows a side session waiting for approval', () => {
  const active = outsideRow({ id: 'active', kind: 'run', startedByManagedAgent: true,
    lastActivityAt: ago(1), lastTurn: 'in_progress', processRunning: true })
  const rows = [active, { ...active, id: 'waiting', needsYou: true }, { ...active, id: 'manual', startedByManagedAgent: undefined },
    { ...active, id: 'ended', lastTurn: 'completed' as const }]
  const child = outsideRow({ id: 'child', parentId: 'ended', needsYou: true, waitingReason: 'approval', lastActivityAt: ago(1) })
  const work = managedActivity(sessionFamilies([...rows, child], NOW))
  expect(work.running.map(j => j.ref.id)).toEqual(['active'])
  expect(work.active.get('ended')?.waitingOn).toBe(child)
  const byRun = new Map(rows.map(row => [row.id, row]))
  const lookup = vi.spyOn(byRun, 'get')
  expect(overview.linkedWaits(new Set(['ended', 'waiting']), byRun, work.active, NOW)).toEqual({ ended: 'Approval', waiting: 'Needs you' })
  expect(lookup).toHaveBeenCalledTimes(2)
  const stillWorking = managedActivity(sessionFamilies([active, { ...child, parentId: 'active' }], NOW))
  expect(stillWorking.running.map(j => j.ref.id)).toEqual(['active'])
  renderAgents({ managedWork: work })
  expect(region('Running')).toHaveTextContent('Orbit session')
  expect(within(region('Running')).getByRole('img', { name: 'Orbit Managed' })).toBeVisible()
})

it('shows the ticket on the managed review target and keeps the parent ticket in session history', () => {
  const seed = withAgentPreview(sampleSeed(NOW), 'tickets', NOW)
  const parent = outsideRow({ id: 'l2', kind: 'run', startedByManagedAgent: true, lastActivityAt: ago(1), tickets: seed.runTickets!.l2 })
  const child = outsideRow({
    id: 'review', parentId: parent.id, needsYou: true, waitingReason: 'approval', lastActivityAt: ago(1),
    tickets: seed.runTickets!.d2,
  })
  const { onGoTo } = renderAgents({
    managedList: { list: seed.agentDrafts!, loading: false, attention: {}, refresh: vi.fn() },
    managedWork: managedActivity(sessionFamilies([parent, child], NOW)),
    byRun: new Map([[parent.id, parent]]),
  })
  const card = within(within(region('Needs you')).getByRole('listitem', { name: 'Product maintenance' }))
  expect(card.getByRole('button', { name: /Linear ticket DEMO-42/ })).toBeVisible()
  expect(card.queryByRole('button', { name: /Linear ticket DEMO-41/ })).toBeNull()
  fireEvent.click(card.getByRole('button', { name: 'Review session' }))
  expect(onGoTo).toHaveBeenCalledWith({ ref: { type: 'outside', id: 'review' } })
  fireEvent.click(card.getByRole('button', { name: 'Sessions of Product maintenance' }))
  const history = within(card.getByRole('list', { name: 'Recent sessions of Product maintenance' }))
  expect(history.getByRole('button', { name: /Linear ticket DEMO-41/ })).toBeVisible()
})

describe('the Agents tab in the app', () => {
  it('opens verified tickets independently of the managed, outside and running session actions', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    onTestFinished(() => { vi.useRealTimers() })
    const seed = withAgentPreview(sampleSeed(NOW), 'tickets', NOW)
    // An explicit session link takes precedence over a native automation run.
    seed.standing!.agents[0].session = { type: 'outside', id: 'o8' }
    const bridge = createFixtureBridge(seed)
    const open = vi.spyOn(bridge, 'openExternal').mockResolvedValue(undefined)
    await act(async () => { render(<App bridge={bridge} />) })
    const ran = within(region('Ran this week'))
    const managed = within(ran.getByRole('listitem', { name: 'Product maintenance' }))
    const external = within(ran.getByRole('listitem', { name: 'Billing reconciliation' }))

    fireEvent.click(managed.getByRole('button', { name: 'Linear ticket DEMO-41, In Progress' }))
    expect(open).toHaveBeenLastCalledWith('https://linear.app/example-workspace/issue/DEMO-41')
    expect(managed.queryByRole('button', { name: /Linear ticket DEMO-42/ })).toBeNull()
    fireEvent.click(managed.getByRole('button', { name: 'Sessions of Product maintenance' }))
    const history = within(managed.getByRole('list', { name: 'Recent sessions of Product maintenance' }))
    fireEvent.click(history.getByRole('button', { name: 'Linear ticket DEMO-42, Done' }))
    expect(open).toHaveBeenLastCalledWith('https://linear.app/example-workspace/issue/DEMO-42')

    fireEvent.click(external.getByRole('button', { name: 'Linear ticket DEMO-27, In Progress' }))
    expect(open).toHaveBeenLastCalledWith('https://linear.app/example-workspace/issue/DEMO-27')
    const running = within(within(region('Running')).getByRole('listitem', { name: 'codex review in Harbor: review gate' }))
    fireEvent.click(running.getByRole('button', { name: '5 Linear tickets, 3 done' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /DEMO-33/ }))
    expect(open).toHaveBeenLastCalledWith('https://linear.app/example-workspace/issue/DEMO-33')
    expect(screen.queryByRole('complementary', { name: 'Product maintenance' })).toBeNull()
    expect(await bridge.settings.get('ui.selected')).toBe('agents')

    fireEvent.click(managed.getByRole('button', { name: 'Latest session' }))
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('session:run:l2'))
    fireEvent.click(screen.getByRole('tab', { name: /^Agents/ }))
    const standing = within(await screen.findByRole('listitem', { name: 'Billing reconciliation' }))
    fireEvent.click(standing.getByRole('button', { name: 'Go to Billing reconciliation' }))
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('session:outside:o8'))
  })

  it('updates only the affected ticket card on named outside patches and ignores unlinked runs', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    onTestFinished(() => { vi.useRealTimers() })
    const seed = withAgentPreview(sampleSeed(NOW), 'tickets', NOW)
    expect(seed.standing!.agents[0].session).toBeUndefined()
    seed.standing!.agents.push(agent({ key: 'unlinked', name: 'Check DEMO-27', source: 'codex-cloud', provider: 'codex',
      lastRun: { id: 'fixture-o8', at: ago(1), result: 'ok', opens: true } }))
    const bridge = createFixtureBridge(seed)
    const emit = broadcasts(bridge)
    const original = seed.outside!.find(row => row.id === 'o8')!.tickets![0]!
    let tickets = [original]
    let otherTitle = 'Before patch'
    const list = bridge.outside.list
    const outside = vi.spyOn(bridge.outside, 'list').mockImplementation(async ids =>
      (await list(ids)).map(row => row.id === 'o8' ? { ...row, tickets } : row.id === 'o7' ? { ...row, title: otherTitle } : row))
    const sessions = vi.spyOn(bridge.sessions, 'list')
    const drafts = vi.spyOn(bridge.portable!, 'list')
    const chip = vi.spyOn(ticketChip, 'TicketChip')
    onTestFinished(() => chip.mockRestore())
    await act(async () => { render(<App bridge={bridge} />) })
    const card = within(screen.getByRole('listitem', { name: 'Billing reconciliation' }))
    expect(card.getByRole('button', { name: 'Linear ticket DEMO-27, In Progress' })).toBeVisible()
    const unlinked = within(screen.getByRole('listitem', { name: 'Check DEMO-27' }))
    expect(unlinked.queryByRole('button', { name: /Linear ticket/ })).toBeNull()
    for (const spy of [chip, outside, sessions, drafts]) spy.mockClear()

    otherTitle = 'After patch'
    await emit({ kind: 'outside', outsideIds: ['o7'] })
    expect(chip).not.toHaveBeenCalled()
    tickets = [{ ...original, status: 'Done', statusType: 'completed' }]
    await emit({ kind: 'outside', outsideIds: ['o8'] })
    expect(chip.mock.calls.map(([props]) => props.tickets)).toEqual([tickets])
    expect(card.getByRole('button', { name: 'Linear ticket DEMO-27, Done' })).toBeVisible()
    tickets = []
    await emit({ kind: 'outside', outsideIds: ['o8'] })
    expect(card.queryByRole('button', { name: /Linear ticket/ })).toBeNull()
    expect(card.getByRole('button', { name: 'Latest run' })).toBeVisible()
    expect(outside.mock.calls).toEqual([[['o7']], [['o8']], [['o8']]])
    expect(sessions).not.toHaveBeenCalled()
    expect(drafts).not.toHaveBeenCalled()
  })

  it('shares live attention across navigation and the bell before visiting Agents and lands on the right card', async () => {
    const seed = sampleSeed()
    seed.standing = { agents: [agent({
      key: 'brief', name: 'Morning brief', state: 'failed', source: 'claude-cloud', freshness: { kind: 'as-of', at: ago(180) },
    })], problems: [] }
    const bridge = createFixtureBridge({ ...seed, notifications: [], update: undefined })
    // At startup the hub is empty until the first scan broadcasts and list() fills unread sources.
    bridge.standing.held = async () => ({ agents: [], problems: [] })
    const data: DraftList = {
      drafts: ['Summary', 'Checks'].map((name, i) => ({
        id: String(i), revision: 1, updatedAt: ago(0), definition: { schemaVersion: 2, name, instructions: 'Review work' },
      })),
      portfolio: { '1': { folder: '/Project', provider: 'claude', history: [
        { id: 'first', trigger: 'manual', at: NOW, outcome: 'handed_off', runId: 'linked', sessionLink: null, activeMs: null, costUsd: null },
      ] } },
      model: null, problems: [],
    }
    const list = vi.fn(async () => structuredClone(data))
    bridge.portable = { list } as unknown as PortableBridge
    const emit = broadcasts(bridge)
    render(<App bridge={bridge} />)
    const tab = await screen.findByRole('tab', { name: /Agents 1 needs you/ })
    await emit({ kind: 'standing' })
    expect(tab).toHaveAccessibleName(/Agents 2 need you/)
    expect(list).toHaveBeenCalledExactlyOnceWith(undefined, 'status')
    const project = vi.spyOn(overview, 'agentNotices')
    try {
      await act(async () => { await bridge.sessions.rename({ type: 'run', id: 'p1' }, 'Renamed report') })
      expect(await screen.findByText('Renamed report')).toBeVisible()
      await act(async () => {
        expect(await bridge.pending.answer('pend-push', { kind: 'approval', decision: 'decline' })).toEqual({ ok: true })
      })
      expect(project).not.toHaveBeenCalled()
    } finally { project.mockRestore() }
    await emit({ kind: 'managed-coverage', agentIds: ['1'] })
    await emit({ kind: 'sessions', runIds: ['other'] })
    await emit({ kind: 'sessions', runIds: ['linked'] })
    expect(list).toHaveBeenCalledTimes(1)
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    try {
      data.portfolio!['1']!.history[0]!.outcome = 'failed'
      await emit({ kind: 'sessions', runIds: ['linked'], settledAgentIds: ['1'] })
      await emit({ kind: 'sessions', runIds: ['linked'], settledAgentIds: ['1'] })
      expect(list).toHaveBeenCalledTimes(1)
      hidden.mockReturnValue(false)
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      expect(list).toHaveBeenCalledTimes(2)
      expect(list).toHaveBeenLastCalledWith(['1'], 'status')
    } finally { hidden.mockRestore() }
    expect(tab).toHaveAccessibleName(/Agents 3 need you/)
    // A failed background read must not consume the next landing before the detailed read finishes.
    list.mockRejectedValueOnce(new Error('Status unavailable'))
    await emit({ kind: 'managed', agentId: '1' })
    expect(list).toHaveBeenCalledTimes(3)
    const bell = () => fireEvent.click(screen.getByRole('button', { name: /^Notifications/ }))
    const notices = () => within(screen.getByRole('list', { name: 'Agents needing you' }))
    bell()
    expect(notices().getAllByRole('button')).toHaveLength(3)
    expect(notices().getByRole('button', { name: /Morning brief.*Failed · as of/ })).toBeVisible()
    expect(screen.queryByText('No notifications')).toBeNull()
    fireEvent.click(notices().getByRole('button', { name: /Summary.*Review draft/ }))
    const draft = await screen.findByRole('listitem', { name: 'Summary' })
    expect(draft).toHaveAttribute('data-flash')
    expect(list).toHaveBeenCalledTimes(4)
    expect(list).toHaveBeenLastCalledWith()
    const coverage = vi.spyOn(overview, 'agentNotices')
    try {
      data.portfolio!['1']!.history[0]!.costUsd = 1
      await emit({ kind: 'managed-coverage', agentIds: ['1'] })
      expect(list).toHaveBeenLastCalledWith(['1'])
      expect(coverage).not.toHaveBeenCalled()
    } finally { coverage.mockRestore() }
    expect(within(draft).getByRole('button', { name: 'Linked work' })).toBeInTheDocument()
    fireEvent.click(within(draft).getByRole('button', { name: /Review draft/ }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Unsaved changes' } })
    bell()
    fireEvent.click(notices().getByRole('button', { name: /Checks.*Failed/ }))
    expect(screen.getByLabelText('Name')).toHaveValue('Unsaved changes')
    expect(screen.getByText(/Close the editor to see Checks/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    expect(screen.getByRole('listitem', { name: 'Checks' })).toHaveAttribute('data-flash')
    data.portfolio!['1']!.history[0]!.outcome = 'completed'
    await emit({ kind: 'managed', agentId: '1' })
    expect(tab).toHaveAccessibleName(/Agents 2 need you/)
    list.mockClear()
    await emit({ kind: 'portable', configuredId: '1' })
    expect(list).toHaveBeenCalledExactlyOnceWith(['1'])
    fireEvent.click(screen.getByRole('button', { name: 'Managed by Orbit' }))
    expect(screen.queryByText('Morning brief')).toBeNull()
    bell()
    expect(notices().getAllByRole('button')).toHaveLength(2)
    fireEvent.click(notices().getByRole('button', { name: /Morning brief/ }))
    expect(screen.getByRole('listitem', { name: 'Morning brief' })).toHaveAttribute('data-flash')
  })

  it('keeps running jobs and standing runs off the tab until something needs attention', async () => {
    const seed = sampleSeed()
    seed.outside = []
    const recent = new Date(Date.now() - 60_000).toISOString()
    const shell: BackgroundJob = { id: 'j-seats', kind: 'shell', name: 'pnpm test', startedAt: recent, activity: null }
    seed.runs = [run({ id: 'r-seats', provider: 'claude', title: 'Reconcile seats', nativeRef: 'n-seats', status: 'running', startedAt: recent, lastEventAt: recent })]
    seed.runJobs = { 'r-seats': [shell] }
    const now = { id: 'now', at: recent, result: 'running' as const, opens: true }
    seed.standing = {
      agents: [
        agent({ key: 'claude-desktop:brief', name: 'Morning brief', state: 'running', lastRun: now, runs: [now] }),
        agent({ key: 'codex-cloud:t', name: 'Cloud run', source: 'codex-cloud', provider: 'codex', schedule: null, enabled: null, state: 'running', freshness: { kind: 'as-of', at: recent } }),
        agent({ key: 'claude-desktop:weekly', name: 'Weekly' }),
      ],
      problems: [],
    }
    const bridge = createFixtureBridge(seed)
    const list = vi.spyOn(bridge.standing, 'list')
    const held = vi.spyOn(bridge.standing, 'held')
    const emit = broadcasts(bridge)
    await act(async () => { render(<App bridge={bridge} />) })
    const tab = screen.getByRole('tab', { name: 'Agents' })
    expect(tab.textContent).toBe('Agents')
    expect(screen.queryByRole('heading', { name: 'Agents' })).not.toBeInTheDocument()
    // The window asked only for what main holds: no list, which would read a store before the session scan does.
    expect(held).toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()

    list.mockResolvedValue({ agents: [...seed.standing.agents, agent({ key: 'review', name: 'Report', state: 'needs-you' })], problems: [] })
    await emit({ kind: 'standing' })
    expect(tab).toHaveAccessibleName('Agents 1 needs you')
    expect(tab.textContent).toBe('Agents1')
    fireEvent.click(tab)
    expect(await screen.findByRole('listitem', { name: 'Morning brief' })).toBeVisible()
    expect(within(region('Needs you')).getByText('Report')).toBeVisible()
  })

  it('recognizes exported definitions without intercepting interview questions', () => {
    const json = JSON.stringify(REVIEWER)
    expect(submittedDefinition(json)).toEqual(REVIEWER)
    expect(submittedDefinition(json.replace('schemaVersion', 'schema\\u0056ersion'))).toEqual(REVIEWER)
    expect(submittedDefinition('```json\n' + json + '\n```')).toEqual(REVIEWER)
    expect(submittedDefinition(json + ' Can you adapt this?')).toBeUndefined()
    expect(submittedDefinition(json + ' Adapt to {summary}')).toBeUndefined()
    expect(submittedDefinition(json + ', can you adapt this?')).toBeUndefined()
    expect(submittedDefinition('{"schemaVersion":2,}\nHow can I fix this?')).toBeUndefined()
    expect(() => submittedDefinition(json + '\n' + json)).toThrow(/JSON/)
    expect(() => submittedDefinition('{"schema\\u0056ersion":2')).toThrow(/JSON/)
    expect(() => submittedDefinition(json.slice(0, -1))).toThrow(/JSON/)
    expect(() => submittedDefinition('{"schemaVersion":2,"instructions":"{project}"')).toThrow(/JSON/)
    expect(submittedDefinition('{"nested":' + json + '}')).toBeUndefined()
    expect(() => submittedDefinition('{"schemaVersion":2,')).toThrow(/JSON/)
  })

  it('can review an export when the selected provider cannot start interviews', async () => {
    const bridge = createFixtureBridge(withDotPreview(withAgentPreview(sampleSeed(), 'tickets'), 'ready'))
    const start = vi.spyOn(bridge.sessions, 'start')
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: /^Agents/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^Model: / }))
    fireEvent.click(await screen.findByRole('option', { name: dotDisplayName(DOT_PREVIEWS.ready!) }))
    const box = screen.getByRole('combobox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Start a report' } })
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    fireEvent.change(box, { target: { value: JSON.stringify(REVIEWER) } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByLabelText('Name')).toHaveValue(REVIEWER.name)
    expect(start).not.toHaveBeenCalled()
  })

  it('reviews a submitted agent definition locally and keeps invalid input and unsaved work', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    bridge.portable = {
      list: async () => ({ drafts: [], problems: [], model: null }),
      save: vi.fn(), generate: vi.fn(), preview: vi.fn(), openHost: vi.fn(), archive: vi.fn(),
      importFile: vi.fn(), exportFile: vi.fn(), history: vi.fn(),
    }
    const start = vi.spyOn(bridge.sessions, 'start')
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: /^Agents/ }))
    const box = await screen.findByRole('combobox', { name: 'Message' })
    await screen.findByRole('button', { name: /^Folder: (?!Choose)/ })
    const send = (value: string) => {
      fireEvent.change(box, { target: { value } })
      fireEvent.keyDown(box, { key: 'Enter' })
    }
    const bad = '{"schemaVersion":2}'
    send(bad)
    await screen.findByText(/Expected an agent name/)
    expect(box).toHaveValue(bad)
    const definition = { schemaVersion: 2, name: 'Weekly digest', instructions: 'Review project notes' }
    send(JSON.stringify(definition))
    expect(await screen.findByLabelText('Name')).toHaveValue(definition.name)
    await waitFor(() => expect(box).toHaveValue(''))
    expect(sentPrompts()).not.toContain(JSON.stringify(definition))
    fireEvent.click(screen.getByRole('button', { name: 'Navigate back' }))
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByLabelText('Name')).toHaveValue(definition.name)
    send('Start another interview')
    await screen.findByText(/Save or close the current draft/)
    expect(box).toHaveValue('Start another interview')
    send(JSON.stringify({ ...definition, name: 'Replacement' }))
    await screen.findByText(/Close the editor before importing/)
    expect(screen.getByLabelText('Name')).toHaveValue(definition.name)
    expect(start).not.toHaveBeenCalled()
    expect(bridge.portable.save).not.toHaveBeenCalled()
    expect(bridge.portable.importFile).not.toHaveBeenCalled()
  })

  it('interviews from its own composer, preserving Home and opening the conversation even with background starts', async () => {
    const seed = sampleSeed()
    const bridge = createFixtureBridge({ ...seed, settings: { ...seed.settings, 'composer.openStarted': 'stay' } })
    bridge.portable = {
      list: async () => ({ drafts: [], problems: [], model: null }),
      save: vi.fn(), generate: vi.fn(), preview: vi.fn(), openHost: vi.fn(), archive: vi.fn(),
      importFile: vi.fn(), exportFile: vi.fn(), history: vi.fn(),
    }
    const start = vi.spyOn(bridge.sessions, 'start')
    render(<App bridge={bridge} />)
    const home = await screen.findByRole('combobox', { name: 'Message' })
    fireEvent.change(home, { target: { value: 'Keep this thought' } })
    const agents = async () => fireEvent.click(await screen.findByRole('tab', { name: /^Agents/ }))
    await agents()
    expect(screen.queryByText('New agent')).toBeNull()
    const question = 'Describe the work you want to hand off'
    expect(await screen.findByPlaceholderText(question)).toBeVisible()
    expect(start).not.toHaveBeenCalled()
    expect(screen.queryByText('Draft with AI')).toBeNull()
    expect(screen.queryByText('Cancel')).toBeNull()
    const text = 'Help me triage escalations'
    fireEvent.change(await screen.findByPlaceholderText(question), { target: { value: text } })
    fireEvent.click(screen.getByRole('tab', { name: /^Home/ }))
    expect(await screen.findByRole('combobox', { name: 'Message' })).toHaveValue('Keep this thought')
    await agents()
    const box = await screen.findByPlaceholderText(question)
    expect(box).toHaveValue(text)
    await screen.findByRole('button', { name: /^Folder: (?!Choose)/ })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByRole('heading', { name: text })).toBeInTheDocument()
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ text, agentInterview: true, folder: 'scratch' }))
    await agents()
    expect(await screen.findByPlaceholderText(question)).toHaveValue('')
    expect(screen.queryByText('New agent')).toBeNull()
  })

  it('keeps distinct background jobs separate even when their safe descriptions match', async () => {
    const seed = sampleSeed()
    const recent = new Date(Date.now() - 60_000).toISOString()
    const shells: BackgroundJob[] = ['alpha', 'beta'].map(id => ({
      id, name: 'Command ' + id, kind: 'shell', startedAt: recent, activity: null,
    }))
    seed.runs = [run({ id: 'test-run', nativeRef: 'job-migration', provider: 'claude', title: 'Project', status: 'running', startedAt: recent, lastEventAt: recent })]
    seed.runJobs = { 'test-run': shells }
    render(<App bridge={createFixtureBridge(seed)} />)
    fireEvent.click(await screen.findByRole('tab', { name: /^Agents/ }))
    const box = await screen.findByPlaceholderText<HTMLTextAreaElement>('Describe the work you want to hand off')
    for (const name of ['Command alpha in Project', 'Command beta in Project']) {
      const card = within(await screen.findByRole('listitem', { name }))
      fireEvent.click(card.getByRole('button', { name: 'Migrate to Orbit' }))
    }
    expect(box.value.match(/Help me migrate/g)).toHaveLength(2)
    expect(box.value).not.toMatch(/alpha|beta|test-run|Project/)
  })

  it('prefills the Agents composer once from a cloud card and waits for Send', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const start = vi.spyOn(bridge.sessions, 'start')
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: /^Agents/ }))
    const box = await screen.findByPlaceholderText<HTMLTextAreaElement>('Describe the work you want to hand off')
    fireEvent.change(box, { target: { value: 'Keep this instruction.' } })
    const card = within(await screen.findByRole('listitem', { name: 'Bump the lint config' }))
    const migrate = card.getByRole('button', { name: 'Migrate to Orbit' })
    fireEvent.click(migrate)
    await waitFor(() => expect(box).toHaveFocus())
    const text = box.value
    expect(text).toMatch(/^Keep this instruction\.\n\nHelp me migrate/)
    expect(text).toContain('Bump the lint config')
    expect(text).toContain('Codex Cloud')
    fireEvent.click(migrate)
    expect(box).toHaveValue(text)
    expect(start).not.toHaveBeenCalled()
  })

  it('opens from its tab with the sample: every section, and Go to session shows that session', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const open = vi.spyOn(bridge.standing, 'open')
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: /^Agents/ }))
    expect(await screen.findByRole('heading', { name: 'Agents' })).toBeInTheDocument()
    await waitFor(() => expect(rowNames('Needs you')).toEqual(['Morning brief', 'Weekly report']))
    expect(screen.getByRole('listitem', { name: 'Dependency sweep' })).toBeVisible()
    expect(screen.getByText(/Couldn't read Claude scheduled tasks/)).toBeVisible()
    expect(screen.getByRole('listitem', { name: 'Bump the lint config' })).toBeVisible()
    const running = rowNames('Running')
    expect(running).toContain('Fix the flaky retry test')
    expect(running).toContain('Gate review workflow in Orbit: agents tab gate')
    expect(running).toContain('codex review in Harbor: review gate')

    fireEvent.click(screen.getByRole('button', { name: 'Open Weekly report' }))
    await waitFor(() => expect(open).toHaveBeenCalledWith('claude-cloud:trig_01weekly', undefined))

    fireEvent.click(screen.getByRole('button', { name: 'Go to session Orbit: agents tab gate' }))
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toMatch(/^session:outside:.*o16$/))
  })

  it('lists a job of a run on the board, and Go to session opens that run’s thread', async () => {
    const seed = sampleSeed()
    const recent = new Date(Date.now() - 60_000).toISOString()
    const shell: BackgroundJob = { id: 'j-seats', kind: 'shell', name: 'pnpm test', startedAt: recent, activity: null }
    seed.runs = [...(seed.runs ?? []), run({ id: 'r-seats', provider: 'claude', title: 'Reconcile seats', nativeRef: 'n-seats', status: 'running', startedAt: recent, lastEventAt: recent })]
    seed.runJobs = { ...seed.runJobs, 'r-seats': [shell] }
    const bridge = createFixtureBridge(seed)
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: /^Agents/ }))
    const row = await within(await screen.findByRole('region', { name: 'Running' })).findByRole('listitem', { name: 'pnpm test in Reconcile seats' })
    expect(rowNames('Running').filter((n) => n === 'pnpm test in Reconcile seats')).toHaveLength(1)
    fireEvent.click(within(row).getByRole('button', { name: 'Go to session Reconcile seats' }))
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('session:run:r-seats'))
    await waitFor(() => expect(document.querySelector('nav[aria-label="Breadcrumb"] [aria-current="page"]')).toHaveTextContent('Reconcile seats'))
  })

  it('Refresh reads the list again, so a read that failed clears once one succeeds, though nothing changed', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const list = bridge.standing.list.bind(bridge.standing)
    // The store fails every read (the launch read and the tab's arrival read) until it recovers.
    let unreadable = true
    vi.spyOn(bridge.standing, 'list').mockImplementation(() => (unreadable ? Promise.reject(new Error('standing store unreadable')) : list()))
    // A fetch that changes nothing broadcasts nothing.
    vi.spyOn(bridge.standing, 'refresh').mockResolvedValue(undefined)
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: /^Agents/ }))
    expect(await screen.findByText('standing store unreadable')).toBeInTheDocument()
    unreadable = false
    fireEvent.click(screen.getByRole('button', { name: 'Refresh agents' }))
    await waitFor(() => expect(rowNames('Needs you')).toEqual(['Morning brief', 'Weekly report']))
    expect(screen.getByRole('listitem', { name: 'Dependency sweep' })).toBeVisible()
    expect(screen.queryByText('standing store unreadable')).not.toBeInTheDocument()
  })

  it('Refresh rereads the sources of Running and keeps a row read failure visible until retry', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const refresh = vi.spyOn(bridge.standing, 'refresh').mockResolvedValue(undefined)
    const shifts = vi.spyOn(bridge.shifts, 'state')
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: /^Agents/ }))
    await screen.findByRole('region', { name: 'Needs you' })
    expect(refresh.mock.calls).toEqual([[false]])
    const scanned = deferred()
    const scan = vi.spyOn(bridge.outside, 'scan').mockReturnValueOnce(scanned.promise)
    const outside = vi.spyOn(bridge.outside, 'list')
    const sessions = vi.spyOn(bridge.sessions, 'list').mockRejectedValueOnce(new Error('session rows unavailable'))
    const shiftsReads = shifts.mock.calls.length
    shifts.mockRejectedValueOnce(new Error('shift state unavailable'))
    const snapshot = deferred<Awaited<ReturnType<typeof bridge.outside.list>>>()
    outside.mockReturnValueOnce(snapshot.promise)

    const button = screen.getByRole('button', { name: 'Refresh agents' })
    fireEvent.click(button)
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(refresh).toHaveBeenLastCalledWith(true)
    expect(scan).toHaveBeenCalledTimes(1)
    expect(outside).not.toHaveBeenCalled()
    await act(async () => scanned.resolve())
    const recent = new Date(Date.now() - 60_000).toISOString()
    await act(async () => snapshot.resolve([outsideRow({
      id: 'manual-read',
      title: 'Index rebuild',
      jobs: [{ id: 'index', kind: 'shell', name: 'rebuild index', startedAt: recent, activity: null }],
    })]))
    expect(await screen.findByRole('listitem', { name: 'rebuild index in Index rebuild' })).toBeInTheDocument()
    expect(screen.getByText(/session rows unavailable/)).toBeInTheDocument()
    expect(screen.getByText(/shift state unavailable/)).toBeInTheDocument()
    expect(outside).toHaveBeenCalledWith(undefined)
    expect(sessions).toHaveBeenCalledWith(undefined)
    expect(shifts).toHaveBeenCalledTimes(shiftsReads + 1)

    fireEvent.click(button)
    await waitFor(() => expect(button).toHaveAttribute('aria-busy', 'false'))
    expect(screen.queryByText(/session rows unavailable|shift state unavailable/)).toBeNull()
  })
})

it('opens the latest available provider run directly from its activity card', async () => {
  const props = renderAgents({ standing: sampleStanding(NOW) })
  const brief = screen.getByRole('listitem', { name: 'Morning brief' })
  fireEvent.click(within(brief).getByText('Latest run'))
  await waitFor(() => expect(props.onOpen).toHaveBeenCalledExactlyOnceWith('claude-desktop:morning-brief', 's-brief-4'))
})
