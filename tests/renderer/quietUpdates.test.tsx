import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { BackgroundJob, ChangeEvent, OutsideRow } from '../../src/shared/types'
import { broadcasts, outsideRow } from './helpers'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed, sampleStanding } from '../../src/renderer/fixtures/orbit.fixture'
import * as boards from '../../src/renderer/board/Board'
import * as agents from '../../src/renderer/agents/Agents'
import * as running from '../../src/renderer/agents/running'
import * as outside from '../../src/shared/outside'
import * as threads from '../../src/renderer/thread/ThreadView'
import * as boxes from '../../src/renderer/composer/SessionComposer'
import * as tasks from '../../src/renderer/foryou/TodoRow'
import * as usage from '../../src/renderer/usage/UsageCorner'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function mount(selected: string, now?: Date) {
  vi.useFakeTimers({ now })
  const seed = sampleSeed()
  const bridge = createFixtureBridge({ ...seed, settings: { ...seed.settings, 'ui.selected': selected } })
  const broadcast = broadcasts(bridge)
  let tick = 0
  const list = bridge.sessions.list
  bridge.sessions.list = async (ids) => (await list(ids)).map((row) =>
    row.id === 'l2' ? { ...row, title: 'Other session ' + tick } : row)
  await act(async () => { render(<App bridge={bridge} />) })
  const fire = (event: ChangeEvent) => {
    tick++
    return broadcast(event)
  }
  return { bridge, fire }
}

it.each(['session:run:p1', 'for-you'])('keeps unrelated updates out of %s', async (view) => {
  const spies = [vi.spyOn(threads, 'ThreadView'), vi.spyOn(boxes, 'SessionComposer'), vi.spyOn(tasks, 'TodoRow'), vi.spyOn(usage, 'UsageCorner')]
  const { bridge, fire } = await mount(view)
  expect(spies.map((s) => s.mock.calls.length > 0)).toEqual([view !== 'for-you', true, view === 'for-you', true])
  const list = vi.spyOn(bridge.sessions, 'list')
  const changes: ChangeEvent[] = [{ kind: 'sessions', runIds: ['l2'] }, { kind: 'sessions' }]
  for (const event of changes) {
    spies.forEach((s) => s.mockClear())
    await fire(event)
    const counts = spies.map((s) => s.mock.calls.length)
    expect.soft(counts).toEqual([0, 0, 0, 0])
  }
  expect(list.mock.calls).toEqual([[['l2']], [undefined]])
  if (view !== 'for-you') {
    await fire({ kind: 'sessions', runIds: ['p1'] })
    expect(spies[0]).toHaveBeenCalled()
    expect(spies[1]).toHaveBeenCalled()
  }
})

it('only reads an outside transcript for its session', async () => {
  const { bridge, fire } = await mount('session:outside:o1')
  const read = vi.spyOn(bridge.sessions, 'thread')
  const activity = vi.spyOn(bridge.sessions, 'activity')
  const outside = vi.spyOn(bridge.outside, 'list')
  await fire({ kind: 'outside', outsideIds: ['o1'], listOnly: true, seenOnly: true })
  expect(activity).not.toHaveBeenCalled()
  expect(outside).toHaveBeenCalledExactlyOnceWith(['o1'])
  await fire({ kind: 'sessions', runIds: ['l2'] })
  expect(read).not.toHaveBeenCalled()
  for (const id of ['o2', 'o1']) {
    read.mockClear()
    await fire({ kind: 'outside', outsideIds: [id] })
    expect.soft(read).toHaveBeenCalledTimes(id === 'o1' ? 1 : 0)
  }
  read.mockClear()
  await fire({ kind: 'thread', key: 'outside:o1' })
  await fire({ kind: 'outside', outsideIds: ['o1'], listOnly: true })
  await fire({ kind: 'outside', listOnly: true })
  expect(read).toHaveBeenCalledOnce()
  read.mockClear()
  await fire({ kind: 'outside', pairedWithSessions: true })
  await fire({ kind: 'sessions' })
  expect(read).toHaveBeenCalledOnce()
})

it('does not render the board on hide and catches up once when shown', async () => {
  const renders = vi.spyOn(boards, 'Board')
  await mount('board', new Date(2026, 10, 12, 12))
  expect(renders).toHaveBeenCalled()
  renders.mockClear()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  const visibility = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await visibility()
  await act(async () => { vi.advanceTimersByTime(120_000) })
  expect(renders).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  await visibility()
  expect(renders).toHaveBeenCalledOnce()
})

it('defers hidden reads and refreshes each dirty list once on show', async () => {
  const { bridge, fire } = await mount('session:run:p1')
  const reads = [
    vi.spyOn(bridge.sessions, 'list'), vi.spyOn(bridge.outside, 'list'), vi.spyOn(bridge.todos, 'list'),
    vi.spyOn(bridge.tasks, 'groups'), vi.spyOn(bridge.board, 'layout'), vi.spyOn(bridge.sessions, 'activity'),
    vi.spyOn(bridge.sessions, 'thread'),
  ]
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  for (let i = 0; i < 2; i++) {
    await fire({ kind: 'sessions', runIds: ['p1'] })
    await fire({ kind: 'outside' })
    await fire({ kind: 'todos' })
    await fire({ kind: 'board' })
  }
  expect.soft(reads.map((s) => s.mock.calls.length)).toEqual(reads.map(() => 0))
  reads.forEach((s) => s.mockClear())
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(reads.map((s) => s.mock.calls.length)).toEqual(reads.map(() => 1))
})

it('folds a pending Sites timer into the show refresh', async () => {
  const { bridge, fire } = await mount('sites')
  const read = vi.spyOn(bridge.sites, 'list')
  await fire({ kind: 'sessions' })
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  await fire({ kind: 'outside' })
  expect(read).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(read).toHaveBeenCalledTimes(1)
  await act(async () => vi.advanceTimersByTime(2000))
  expect(read).toHaveBeenCalledTimes(1)
})

it('updates only the named family on Sites and defers sorting running jobs until Agents is visible', async () => {
  vi.useFakeTimers()
  const now = Date.parse('2026-11-21T13:00:00Z')
  vi.setSystemTime(now)
  const at = new Date(now).toISOString()
  const seed = sampleSeed(now)
  const standing = { ...sampleStanding(now).agents[0]!, provider: 'claude', source: 'claude-desktop', state: 'running', freshness: { kind: 'live' } } as const
  const bridge = createFixtureBridge({
    ...seed,
    settings: { ...seed.settings, 'ui.selected': 'sites' },
    standing: { problems: [], agents: [
      { ...standing, key: 'standing:outside', name: 'Watching files', session: { type: 'outside', id: 'synthetic-0000' } },
      { ...standing, key: 'standing:shift', name: 'Shift schedule', session: { type: 'run', id: 'worker' } },
      { ...standing, key: 'standing:solo', name: 'Independent schedule' },
    ] },
  })
  const fire = broadcasts(bridge)
  const inspected = new Set<string>()
  const watchesJobs = (row: OutsideRow, jobs?: BackgroundJob[]) => Object.defineProperty(row, 'jobs', {
    enumerable: true,
    get() {
      inspected.add(row.id)
      return jobs
    },
  })
  const rows = Array.from({ length: 2_000 }, (_, i) =>
    watchesJobs(outsideRow({ id: 'synthetic-' + i.toString().padStart(4, '0'), lastActivityAt: at })))
  rows[0] = watchesJobs(outsideRow({ id: rows[0]!.id, lastActivityAt: at }), [
    { id: 'short', kind: 'loop', name: 'Short check', activity: null, startedAt: at, until: new Date(now + 60_000).toISOString() },
    { id: 'watch', kind: 'loop', name: 'Watch sample files', activity: null, startedAt: at },
  ])
  const outsideList = vi.spyOn(bridge.outside, 'list').mockImplementation(async ids =>
    ids ? rows.filter(row => ids.includes(row.id)) : rows.slice())
  bridge.sessions.list = async () => [
    outsideRow({ id: 'managed', kind: 'run', startedByManagedAgent: true, processRunning: true, lastTurn: 'in_progress', lastActivityAt: at }),
    outsideRow({ id: 'worker', kind: 'run', lastActivityAt: at, title: 'Report worker' }),
  ]
  bridge.shifts.state = async () => ({
    groups: [], queued: [], past: [], active: [{
      id: 'demo-shift', name: 'Sample shift', startedAt: at, stopped: false,
      items: [{ id: 'task', task: 'Check report', folder: '/tmp/demo', model: null, effort: null, check: null,
        phase: 'checking', phaseDetail: null, runId: 'worker', changes: null, summary: null }],
    }],
  })
  const familyBuilds = vi.spyOn(outside, 'familiesFromPlacements')
  const boardRenders = vi.spyOn(boards, 'Board')
  const agentRenders = vi.spyOn(agents, 'Agents')
  const readWorkers = vi.spyOn(running, 'activeShiftWorkers')
  const linkWorkers = vi.spyOn(running, 'linkedShiftWorkers')
  const formatWorkers = vi.spyOn(running, 'shiftWorkers')
  const buildDetails = vi.fn()
  const createBackgroundWork = running.backgroundWork
  vi.spyOn(running, 'backgroundWork').mockImplementation(() => {
    const activity = createBackgroundWork()
    const details = activity.details
    activity.details = compare => {
      buildDetails()
      return details(compare)
    }
    return activity
  })

  await act(async () => { render(<App bridge={bridge} />) })
  const agentsTab = () => screen.getByRole('tab', { name: /^Agents/ })
  expect(agentsTab()).toHaveTextContent(/^Agents$/)
  expect(buildDetails).not.toHaveBeenCalled()
  const renamed = rows[250]!
  rows[250] = watchesJobs({ ...renamed, title: 'Renamed synthetic row' })
  inspected.clear()
  familyBuilds.mockClear()
  outsideList.mockClear()
  await fire({ kind: 'outside', outsideIds: [renamed.id] })
  expect(outsideList.mock.calls).toEqual([[[renamed.id]]])
  expect([...inspected]).toEqual([renamed.id])
  expect(familyBuilds.mock.calls.map(([placements]) => [...placements.keys()])).toEqual([[renamed.id]])
  expect(buildDetails).not.toHaveBeenCalled()
  expect(boardRenders).not.toHaveBeenCalled()
  expect(agentRenders).not.toHaveBeenCalled()
  expect(agentsTab()).toHaveTextContent(/^Agents$/)

  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  const visibility = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await visibility()
  outsideList.mockClear()
  vi.setSystemTime(now + 120_000)
  await fire({ kind: 'outside', outsideIds: [renamed.id] })
  expect(outsideList).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  await visibility()
  expect(outsideList.mock.calls).toEqual([[undefined]])
  expect(agentsTab()).toHaveTextContent(/^Agents$/)
  expect(buildDetails).not.toHaveBeenCalled()

  await fire({ kind: 'shifts' })
  expect(readWorkers).not.toHaveBeenCalled()
  expect(linkWorkers).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(agentsTab()) })
  expect(readWorkers).toHaveBeenCalledTimes(1)
  expect(buildDetails).toHaveBeenCalled()
  expect(screen.getByText('Watch sample files')).toBeVisible()
  expect(screen.getByText('Sample shift')).toBeVisible()
  expect(screen.queryByText('Short check')).not.toBeInTheDocument()

  buildDetails.mockClear()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Settings' })) })
  expect(screen.getByText('Watch sample files')).toBeInTheDocument()
  expect(screen.getByText('Sample shift')).toBeInTheDocument()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Back' })) })
  expect(screen.getByText('Watch sample files')).toBeVisible()
  expect(buildDetails).not.toHaveBeenCalled()
  expect(formatWorkers).toHaveBeenCalledTimes(1)
  expect(linkWorkers).toHaveBeenCalledTimes(1)
  await act(async () => vi.advanceTimersByTime(60_000))
  expect(linkWorkers).toHaveBeenCalledTimes(1)
  rows[250] = watchesJobs({ ...rows[250]!, title: 'Renamed again' })
  inspected.clear()
  await fire({ kind: 'outside', outsideIds: [renamed.id] })
  expect([...inspected]).toEqual([renamed.id])
  expect(readWorkers).toHaveBeenCalledTimes(1)
  expect(formatWorkers).toHaveBeenCalledTimes(1)
  expect(buildDetails).not.toHaveBeenCalled()
})
