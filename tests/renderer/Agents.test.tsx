import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Agents } from '../../src/renderer/agents/Agents'
import type { AgentsProps } from '../../src/renderer/agents/Agents'
import { managedActivity, liveRunningAgents, runningNow } from '../../src/renderer/agents/running'
import type { RunningJob } from '../../src/renderer/agents/running'
import { sessionFamilies } from '../../src/shared/outside'
import { nextWords } from '../../src/renderer/agents/words'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed, sampleStanding } from '../../src/renderer/fixtures/orbit.fixture'
import * as jobs from '../../src/shared/jobs'
import { jobLabel } from '../../src/shared/jobs'
import { STANDING_REFRESH_AFTER_MS } from '../../src/shared/standing'
import type { StandingAgent, StandingList } from '../../src/shared/standing'
import type { BackgroundJob } from '../../src/shared/types'
import { deferred } from '../deferred'
import { outsideRow, run } from './helpers'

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

  it('shows 3rd Party Agents, In the cloud and Running now, each in the order given', () => {
    renderAgents({
      standing: sampleStanding(NOW),
      running: [job({ key: 'a', label: 'Gate review workflow', kind: 'workflow' }), job({ key: 'b', label: 'codex review', session: 'Harbor: review gate' })],
    })
    expect(screen.getByRole('heading', { name: 'Agents' })).toBeInTheDocument()
    expect(rowNames('3rd Party Agents')).toEqual(['Morning brief', 'Weekly report', 'Dependency sweep'])
    expect(rowNames('In the cloud')).toEqual(['Fix the flaky retry test', 'Bump the lint config'])
    expect(rowNames('Running now')).toEqual(['Gate review workflow in Orbit: agents tab gate', 'codex review in Harbor: review gate'])
    // Each head counts its rows, as a board column's does.
    expect(within(region('3rd Party Agents')).getByText('3')).toBeInTheDocument()
    expect(within(region('Running now')).getByText('2')).toBeInTheDocument()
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

  it('places a row by its source, so a one-time desktop task, which has no schedule, shows under 3rd Party Agents', () => {
    const standing: StandingList = {
      agents: [
        agent({ key: 'claude-desktop:once', name: 'Once at five', schedule: null, nextRunAt: '2026-12-04T17:00:00' }),
        agent({ key: 'codex-cloud:t1', name: 'Cloud task', provider: 'codex', source: 'codex-cloud', schedule: null, enabled: null, state: 'done' }),
      ],
      problems: [],
    }
    renderAgents({ standing })
    expect(rowNames('3rd Party Agents')).toEqual(['Once at five'])
    expect(rowNames('In the cloud')).toEqual(['Cloud task'])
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
    const row = (name: string) => within(region('3rd Party Agents')).getByRole('listitem', { name })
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
    expect(rowNames('3rd Party Agents')).toEqual(['Waiting one', 'Failed one', 'Fine one'])
    const waiting = within(region('3rd Party Agents')).getByRole('listitem', { name: 'Waiting one' })
    expect(within(waiting).getByText('Needs you').closest('[data-color]')).toHaveAttribute('data-color', 'warning')
  })

  it('hides each empty section, and says so in one line when everything is empty', () => {
    const cloudOnly: StandingList = { agents: [agent({ key: 'codex-cloud:c', name: 'Cloud task', provider: 'codex', source: 'codex-cloud', schedule: null, enabled: null })], problems: [] }
    const first = render(
      <Agents standing={cloudOnly} errors={[]} running={[]} now={NOW} onRefresh={vi.fn()} onOpen={vi.fn()} onGoTo={vi.fn()} />,
    )
    expect(screen.queryByRole('region', { name: '3rd Party Agents' })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Running now' })).not.toBeInTheDocument()
    expect(region('In the cloud')).toHaveTextContent('Cloud task')
    // A cloud run has no schedule and no switch: neither cell says anything.
    expect(within(region('In the cloud')).getByRole('listitem', { name: 'Cloud task' })).not.toHaveTextContent(/On|Paused/)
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

  it('says which source could not be read, in its section, even when that section has no rows', () => {
    renderAgents({
      standing: {
        agents: [],
        problems: [
          { source: 'codex-app', message: 'the automations table has no rrule column' },
          { source: 'codex-cloud', message: 'codex cloud list exited 1' },
        ],
      },
    })
    expect(region('3rd Party Agents')).toHaveTextContent("Couldn't read Codex automations: the automations table has no rrule column")
    expect(region('In the cloud')).toHaveTextContent("Couldn't read Codex Cloud: codex cloud list exited 1")
    expect(screen.queryByText('Nothing is scheduled or running.')).not.toBeInTheDocument()
  })

  it('unfolds a row’s runs on click, each with its result, and Open only on runs that open', () => {
    const props = renderAgents({ standing: sampleStanding(NOW) })
    const brief = within(region('3rd Party Agents')).getByRole('listitem', { name: 'Morning brief' })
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
    const failed = within(region('3rd Party Agents')).getByRole('listitem', { name: 'Will fail' })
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

  it('Running now goes to a job’s session, by its arrow or its title', () => {
    const j = job({ key: 'a', label: 'Gate review workflow', kind: 'workflow' })
    const props = renderAgents({ running: [j] })
    const row = within(region('Running now')).getByRole('listitem')
    expect(row).toHaveTextContent('Running 12m')
    fireEvent.click(within(row).getByRole('button', { name: 'Go to session Orbit: agents tab gate' }))
    fireEvent.click(within(row).getByRole('button', { name: 'Orbit: agents tab gate' }))
    expect(props.onGoTo).toHaveBeenCalledTimes(2)
    expect(props.onGoTo).toHaveBeenCalledWith(j)
  })

  it('the ChatGPT dot is In the cloud, says where it stands, and goes to its session in Orbit rather than opening an app', () => {
    const latest = { id: 'latest', at: ago(5), result: 'running' as const, opens: false }
    const dot = agent({
      key: 'dot:room-pip',
      name: 'Pip',
      provider: 'dot',
      source: 'dot',
      schedule: null,
      enabled: null,
      state: 'running',
      lastRun: latest,
      runs: [latest],
      session: { type: 'run', id: 'dot-pip' },
    })
    const props = renderAgents({ standing: { agents: [dot], problems: [{ source: 'dot', message: 'unused' }] } })
    expect(rowNames('In the cloud')).toEqual(['Pip'])
    const row = within(region('In the cloud')).getByRole('listitem', { name: 'Pip' })
    expect(row).toHaveTextContent('Running 5m')
    expect(within(row).queryByRole('button', { name: 'Open Pip' })).not.toBeInTheDocument()
    fireEvent.click(within(row).getByRole('button', { name: 'Go to Pip' }))
    expect(props.onGoTo).toHaveBeenCalledExactlyOnceWith({ ref: { type: 'run', id: 'dot-pip' } })
    expect(props.onOpen).not.toHaveBeenCalled()
    // A dot that failed says so where its row would be.
    expect(within(region('In the cloud')).getByText("Couldn't read your ChatGPT dot: unused")).toBeInTheDocument()
  })

  it('Refresh fetches the cloud sources again, and a failed read shows above the sections', () => {
    const props = renderAgents({ errors: ['codex cloud list failed', 'standing store unreadable'], standing: sampleStanding(NOW) })
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toEqual(['codex cloud list failed', 'standing store unreadable'])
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

  it('a running cloud run known only as of a fetch reads "Running" alone; a live source’s is timed', () => {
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
    const row = (section: string, name: string) => within(region(section)).getByRole('listitem', { name })
    expect(row('3rd Party Agents', 'Live task')).toHaveTextContent('Running 12m')
    // Its run time is when it was last seen, not when it started: no elapsed time to give.
    expect(row('3rd Party Agents', 'Routine')).toHaveTextContent(/Running(?! \d)/)
    expect(row('3rd Party Agents', 'Routine')).not.toHaveTextContent('Running 12m')
    expect(row('In the cloud', 'Cloud task')).toHaveTextContent(/Running(?! \d)/)
    expect(row('In the cloud', 'Cloud task')).not.toHaveTextContent('Running 12m')
  })

  it('sorts In the cloud newest first by its last run, whatever main’s order, and leaves 3rd Party Agents in main’s', () => {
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
    expect(rowNames('In the cloud')).toEqual(['Newest', 'Older', 'Failed long ago', 'Never ran'])
    expect(rowNames('3rd Party Agents')).toEqual(['Waiting one', 'Fine one'])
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

it('counts live managed families and follows a side session waiting for approval', () => {
  const active = outsideRow({ id: 'active', kind: 'run', startedByManagedAgent: true,
    lastActivityAt: ago(1), lastTurn: 'in_progress', processRunning: true })
  const rows = [active, { ...active, id: 'waiting', needsYou: true }, { ...active, id: 'manual', startedByManagedAgent: undefined },
    { ...active, id: 'ended', lastTurn: 'completed' as const }]
  const child = outsideRow({ id: 'child', parentId: 'ended', needsYou: true, waitingReason: 'approval', lastActivityAt: ago(1) })
  const work = managedActivity(sessionFamilies([...rows, child], NOW))
  expect(work.running.map(j => j.ref.id)).toEqual(['active'])
  expect(work.active.get('ended')?.waitingOn).toBe(child)
  const stillWorking = managedActivity(sessionFamilies([active, { ...child, parentId: 'active' }], NOW))
  expect(stillWorking.running.map(j => j.ref.id)).toEqual(['active'])
  renderAgents({ managedWork: work })
  expect(screen.getByRole('region', { name: 'Running now' })).toHaveTextContent('Orbit session')
})

describe('liveRunningAgents', () => {
  const list = (...agents: StandingAgent[]): StandingList => ({ agents, problems: [] })
  const runningRun = { id: 'now', at: ago(3), result: 'running' as const, opens: true }

  it('counts each live standing agent mid-run, nothing else', () => {
    const standing = list(
      agent({ key: 'live-run', name: 'Live and running', state: 'running', lastRun: runningRun }),
      agent({ key: 'live-run-2', name: 'Also running', source: 'codex-app', provider: 'codex', state: 'running', lastRun: runningRun }),
      agent({ key: 'sched', name: 'Only scheduled' }),
      agent({ key: 'waits', name: 'Waits on Chad', state: 'needs-you' }),
      agent({ key: 'paused', name: 'Paused', state: 'paused', enabled: false }),
    )
    expect(liveRunningAgents(standing, [])).toBe(2)
  })

  it('leaves out a run known only as of a fetch, which may have ended since', () => {
    const cloud = agent({ key: 'codex-cloud:t', name: 'Cloud run', source: 'codex-cloud', state: 'running', freshness: { kind: 'as-of', at: ago(240) } })
    expect(liveRunningAgents(list(cloud), [])).toBe(0)
  })

  it('counts none before the standing list is read', () => {
    expect(liveRunningAgents(null, [job({ key: 'a', label: 'one' })])).toBe(0)
  })

  it('leaves out an agent that is an Orbit session while Running now has its jobs, so the dot counts once', () => {
    const dot = agent({ key: 'dot:room', name: 'your dot', source: 'dot', provider: 'dot', schedule: null, enabled: null, state: 'running', session: { type: 'run', id: 'dot-run' } })
    const dotTask = job({ key: 'run:dot-run:t1', label: 'Delegated task', ref: { type: 'run', id: 'dot-run' } })
    const elsewhere = job({ key: 'outside:o16:j1', label: 'Other job' })
    // Its task runs: the task is what counts.
    expect(liveRunningAgents(list(dot), [dotTask, elsewhere])).toBe(0)
    // Running with no job (the dot typing): the agent itself counts.
    expect(liveRunningAgents(list(dot), [elsewhere])).toBe(1)
  })
})

describe('the Agents tab in the app', () => {
  it('shows what runs as a count on its tab before the tab is opened: the board’s jobs and live standing runs', async () => {
    const seed = sampleSeed()
    seed.outside = []
    const recent = new Date(Date.now() - 60_000).toISOString()
    const shell: BackgroundJob = { id: 'j-seats', kind: 'shell', name: 'pnpm test', startedAt: recent, activity: null }
    seed.runs = [run({ id: 'r-seats', provider: 'claude', title: 'Reconcile seats', nativeRef: 'n-seats', status: 'running', startedAt: recent, lastEventAt: recent })]
    seed.runJobs = { 'r-seats': [shell] }
    // One live standing agent mid-run, one cloud run known only as of a fetch, one only scheduled: only the first counts.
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
    render(<App bridge={bridge} />)
    // Home shows; the tab was never opened, and its count says what runs: the run's job and the live agent.
    const tab = await screen.findByRole('tab', { name: /^Agents/ })
    await waitFor(() => expect(tab.textContent).toBe('Agents2'))
    expect(screen.queryByRole('heading', { name: 'Agents' })).not.toBeInTheDocument()
    // The window asked only for what main holds: no list, which would read a store before the session scan does.
    expect(held).toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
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

  it('opens from its tab with the sample: every section, and Go to session shows that session', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const open = vi.spyOn(bridge.standing, 'open')
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: /^Agents/ }))
    expect(await screen.findByRole('heading', { name: 'Agents' })).toBeInTheDocument()
    await waitFor(() => expect(rowNames('3rd Party Agents')).toEqual(['Morning brief', 'Weekly report', 'Dependency sweep']))
    expect(region('3rd Party Agents')).toHaveTextContent("Couldn't read Claude scheduled tasks")
    expect(rowNames('In the cloud')).toEqual(['Fix the flaky retry test', 'Bump the lint config'])
    const running = rowNames('Running now')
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
    const row = await within(await screen.findByRole('region', { name: 'Running now' })).findByRole('listitem', { name: 'pnpm test in Reconcile seats' })
    expect(rowNames('Running now').filter((n) => n === 'pnpm test in Reconcile seats')).toHaveLength(1)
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
    await waitFor(() => expect(rowNames('3rd Party Agents')).toEqual(['Morning brief', 'Weekly report', 'Dependency sweep']))
    expect(screen.queryByText('standing store unreadable')).not.toBeInTheDocument()
  })

  it('Refresh rereads the sources of Running now and keeps a row read failure visible until retry', async () => {
    const bridge = createFixtureBridge(sampleSeed())
    const refresh = vi.spyOn(bridge.standing, 'refresh').mockResolvedValue(undefined)
    const shifts = vi.spyOn(bridge.shifts, 'state')
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('tab', { name: /^Agents/ }))
    await screen.findByRole('region', { name: '3rd Party Agents' })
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
