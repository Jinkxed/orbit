// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deferred } from '../../deferred'
import { dbPath } from '../../../src/main/paths'
import { CLAUDE_ROUTINES_URL, claudeCloudStanding } from '../../../src/main/standing/claudeCloud'
import { standingHub } from '../../../src/main/standing'
import { openDb } from '../../../src/main/store/db'
import { recordRoutines } from '../../../src/main/store/routines'
import { routineUrl, type Routine, type RoutineRun } from '../../../src/main/tickets/routines'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-claude-cloud-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const SEEN = Date.parse('2026-12-03T11:00:00.000Z')

const routine = (over: Partial<Routine> = {}): Routine => ({
  id: 'trig_a',
  name: 'Nightly dependency audit',
  cron: '0 9 * * 1-5',
  enabled: true,
  endedReason: null,
  suspensionReason: null,
  nextRunAt: '2026-12-04T09:00:00.000Z',
  lastRun: { status: 'ROUTINE_RUN_STATUS_SUCCEEDED', firedAt: '2026-12-02T09:00:00.000Z', finishedAt: null, sessionId: 'cse_1' },
  ...over,
})

const runOf = (id: string, createdAt: string, over: Partial<RoutineRun> = {}): RoutineRun => ({
  id,
  status: 'active',
  workerStatus: 'idle',
  createdAt,
  url: `https://claude.ai/code/session_${id}`,
  ...over,
})

const store = (r: Routine, runs?: RoutineRun[]) =>
  recordRoutines(db, { routines: [{ routine: r, at: SEEN }], lists: [], runs: runs ? [{ routineId: r.id, runs, at: SEEN }] : [] })

const reader = () => claudeCloudStanding(db, () => NOW)
const only = async () => {
  const agents = await reader().read()
  expect(agents).toHaveLength(1)
  return agents[0]
}

describe('claudeCloudStanding', () => {
  it('maps a stored routine to a standing agent as of its result', async () => {
    store(routine(), [runOf('cse_1', '2026-12-02T09:00:01.000Z'), runOf('cse_0', '2026-12-01T09:00:01.000Z', { url: null })])
    expect(await only()).toEqual({
      key: 'claude-cloud:trig_a',
      provider: 'claude',
      source: 'claude-cloud',
      name: 'Nightly dependency audit',
      schedule: '0 9 * * 1-5',
      enabled: true,
      state: 'scheduled',
      lastRun: { id: 'cse_1', at: '2026-12-02T09:00:00.000Z', result: 'ok', opens: true },
      nextRunAt: '2026-12-04T09:00:00.000Z',
      runs: [
        { id: 'cse_1', at: '2026-12-02T09:00:01.000Z', result: 'ok', opens: true },
        { id: 'cse_0', at: '2026-12-01T09:00:01.000Z', result: 'ok', opens: false },
      ],
      opens: true,
      freshness: { kind: 'as-of', at: new Date(SEEN).toISOString() },
    })
    expect(reader().id).toBe('claude-cloud')
  })

  it.each([
    ['a failed last run', routine({ lastRun: { status: 'ROUTINE_RUN_STATUS_FAILED', firedAt: '2026-12-02T09:00:00.000Z', finishedAt: null, sessionId: null } }), 'failed', 'failed'],
    ['a running last run', routine({ lastRun: { status: 'ROUTINE_RUN_STATUS_RUNNING', firedAt: '2026-12-03T10:59:00.000Z', finishedAt: null, sessionId: null } }), 'running', 'running'],
    ['a disabled routine', routine({ enabled: false }), 'paused', 'ok'],
    ['an ended routine', routine({ endedReason: 'ENDED_BY_USER' }), 'paused', 'ok'],
    ['a suspended routine', routine({ suspensionReason: 'SUSPENDED_BILLING' }), 'paused', 'ok'],
    ['a run-once routine that ran and is off', routine({ cron: null, enabled: false }), 'done', 'ok'],
    ['a run-once routine not run yet', routine({ cron: null, lastRun: null }), 'scheduled', null],
    ['a run-once routine that ran with no run ahead', routine({ cron: null, nextRunAt: '2026-12-02T09:00:00.000Z' }), 'done', 'ok'],
    ['a run-once routine that ran with its run ahead', routine({ cron: null }), 'scheduled', 'ok'],
  ])('%s', async (_, r, state, lastResult) => {
    store(r)
    const agent = await only()
    expect(agent.state).toBe(state)
    expect(agent.lastRun?.result ?? null).toBe(lastResult)
  })

  it('keeps a next run only while it is ahead and the routine runs', async () => {
    store(routine({ nextRunAt: '2026-12-03T11:30:00.000Z' }))
    expect((await only()).nextRunAt).toBeNull()
    store({ ...routine({ id: 'trig_b', enabled: false }) })
    const paused = (await reader().read()).find((a) => a.key === 'claude-cloud:trig_b')
    expect(paused?.nextRunAt).toBeNull()
  })

  it('takes the newest stored run as the last run when the trigger named none, and maps run statuses', async () => {
    store(routine({ lastRun: null }), [
      runOf('cse_2', '2026-12-03T09:00:00.000Z', { workerStatus: 'running' }),
      runOf('cse_1', '2026-12-02T09:00:00.000Z', { status: 'failed' }),
    ])
    const agent = await only()
    expect(agent.lastRun).toEqual({ id: 'cse_2', at: '2026-12-03T09:00:00.000Z', result: 'running', opens: true })
    expect(agent.runs.map((r) => r.result)).toEqual(['running', 'failed'])
    expect(agent.state).toBe('running')
  })

  it('takes the newer of the trigger\'s last run and the newest listed run, and the trigger\'s word on the same run', async () => {
    // list_runs, seen after the trigger, shows a run newer than the one the trigger named.
    store(routine(), [runOf('cse_2', '2026-12-03T09:00:01.000Z', { workerStatus: 'running' }), runOf('cse_1', '2026-12-02T09:00:01.000Z')])
    expect((await only()).lastRun).toEqual({ id: 'cse_2', at: '2026-12-03T09:00:01.000Z', result: 'running', opens: true })
    // The trigger, seen after list_runs, names a run newer than every listed one.
    const lastRun = { status: 'ROUTINE_RUN_STATUS_FAILED', firedAt: '2026-12-03T10:00:00.000Z', finishedAt: null, sessionId: 'cse_3' }
    store(routine({ id: 'trig_b', lastRun }), [runOf('cse_2', '2026-12-03T09:00:01.000Z', { workerStatus: 'running' })])
    const b = (await reader().read()).find((a) => a.key === 'claude-cloud:trig_b')
    expect(b?.lastRun).toEqual({ id: 'cse_3', at: '2026-12-03T10:00:00.000Z', result: 'failed', opens: false })
  })

  it('links a run to its stored page, anything else to the routines page, and never to a page off claude.ai', async () => {
    // A page off claude.ai reaches the store as no page: the parse keeps only claude.ai's (routineUrl).
    store(routine(), [runOf('cse_1', '2026-12-02T09:00:01.000Z'), runOf('cse_x', '2026-12-01T09:00:01.000Z', { url: routineUrl('https://evil.example/x') })])
    const r = reader()
    expect((await r.read())[0]!.runs.map((run) => [run.id, run.opens])).toEqual([
      ['cse_1', true],
      ['cse_x', false],
    ])
    expect(await r.link('trig_a', 'cse_1')).toBe('https://claude.ai/code/session_cse_1')
    expect(await r.link('trig_a', 'cse_unknown')).toBe(CLAUDE_ROUTINES_URL)
    expect(await r.link('trig_a', 'cse_x')).toBe(CLAUDE_ROUTINES_URL)
    expect(await r.link('trig_missing')).toBeNull()
  })

  it("opens a routine on its latest run's page, or the routines page when that run has none", async () => {
    // The trigger's last run, cse_1, is listed with its page.
    store(routine(), [runOf('cse_1', '2026-12-02T09:00:01.000Z'), runOf('cse_0', '2026-12-01T09:00:01.000Z')])
    // trig_b's latest run is listed without a page; trig_c has no run at all.
    store(routine({ id: 'trig_b', lastRun: null }), [runOf('cse_b2', '2026-12-02T09:00:01.000Z', { url: null }), runOf('cse_b1', '2026-12-01T09:00:01.000Z')])
    store(routine({ id: 'trig_c', lastRun: null }))
    // trig_d's trigger names a run newer than any listed: it has no page.
    const lastRun = { status: 'ROUTINE_RUN_STATUS_SUCCEEDED', firedAt: '2026-12-03T09:00:00.000Z', finishedAt: null, sessionId: 'cse_d2' }
    store(routine({ id: 'trig_d', lastRun }), [runOf('cse_d1', '2026-12-02T09:00:01.000Z')])
    const r = reader()
    expect(await r.link('trig_a')).toBe('https://claude.ai/code/session_cse_1')
    expect(await r.link('trig_b')).toBe(CLAUDE_ROUTINES_URL)
    expect(await r.link('trig_c')).toBe(CLAUDE_ROUTINES_URL)
    expect(await r.link('trig_d')).toBe(CLAUDE_ROUTINES_URL)
  })

  /** trig_a's last run cse_1 as its trigger said it (status), and as list_runs said it (workerStatus), each seen at its time. */
  function sightings(trigger: { status: string; at: number }, listed: { workerStatus: string; at: number }) {
    const lastRun = { status: trigger.status, firedAt: '2026-12-03T10:00:00.000Z', finishedAt: null, sessionId: 'cse_1' }
    recordRoutines(db, {
      routines: [{ routine: routine({ lastRun }), at: trigger.at }],
      lists: [],
      runs: [{ routineId: 'trig_a', runs: [runOf('cse_1', '2026-12-03T10:00:01.000Z', { workerStatus: listed.workerStatus })], at: listed.at }],
    })
  }

  it('shows a run as its fresher sighting has it: a trigger that said running, then a list that says it ended', async () => {
    sightings({ status: 'ROUTINE_RUN_STATUS_RUNNING', at: SEEN }, { workerStatus: 'idle', at: SEEN + 60_000 })
    const agent = await only()
    expect(agent.lastRun).toEqual({ id: 'cse_1', at: '2026-12-03T10:00:00.000Z', result: 'ok', opens: true })
    expect(agent.state).toBe('scheduled')
    // As of the list, the freshest result behind the row.
    expect(agent.freshness).toEqual({ kind: 'as-of', at: new Date(SEEN + 60_000).toISOString() })
  })

  it('shows a run as its fresher sighting has it: a list that said running, then a trigger that says it ended', async () => {
    sightings({ status: 'ROUTINE_RUN_STATUS_SUCCEEDED', at: SEEN + 60_000 }, { workerStatus: 'running', at: SEEN })
    const agent = await only()
    expect(agent.lastRun?.result).toBe('ok')
    expect(agent.state).toBe('scheduled')
    expect(agent.freshness).toEqual({ kind: 'as-of', at: new Date(SEEN + 60_000).toISOString() })
  })

  it("keeps the trigger's result when a newer list shows the run with no status, taking only its page", async () => {
    const lastRun = { status: 'ROUTINE_RUN_STATUS_FAILED', firedAt: '2026-12-03T10:00:00.000Z', finishedAt: null, sessionId: 'cse_1' }
    recordRoutines(db, {
      routines: [{ routine: routine({ lastRun }), at: SEEN }],
      lists: [],
      runs: [{ routineId: 'trig_a', runs: [runOf('cse_1', '2026-12-03T10:00:01.000Z', { status: null, workerStatus: null })], at: SEEN + 60_000 }],
    })
    const agent = await only()
    expect(agent.lastRun).toEqual({ id: 'cse_1', at: '2026-12-03T10:00:00.000Z', result: 'failed', opens: true })
    expect(agent.state).toBe('failed')
    // The expanded history agrees with the row, keeping the listing's time and page.
    expect(agent.runs).toEqual([{ id: 'cse_1', at: '2026-12-03T10:00:01.000Z', result: 'failed', opens: true }])
    expect(await reader().link('trig_a')).toBe('https://claude.ai/code/session_cse_1')
  })

  it('reads nothing from an empty store', async () => {
    expect(await reader().read()).toEqual([])
  })
})

const mcpList = (data: unknown[], has_more = false, at = NOW) => ({
  at,
  result: { content: [{ type: 'text', text: JSON.stringify({ status: 200, json: JSON.stringify({ data, has_more }) }) }] },
})

describe('manual routine refresh', () => {
  it('reads on every click, including a first discovery and a deletion, without calling Claude on tab entry', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(mcpList([{ id: 'new', name: 'Morning', prompt: 'private' }])).mockResolvedValueOnce(mcpList([], false, NOW + 2))
    const hub = standingHub([claudeCloudStanding(db, () => NOW, fetch)], { onChange: vi.fn() })
    await hub.refresh()
    expect((await hub.list()).agents).toEqual([])
    expect(fetch).not.toHaveBeenCalled()
    await hub.refresh(true)
    expect((await hub.list()).agents.map(a => a.name)).toEqual(['Morning'])
    expect(JSON.stringify(await hub.list())).not.toContain('private')
    // A session saw this routine after the click, before the complete response.
    recordRoutines(db, { routines: [{ routine: routine(), at: NOW + 1 }], lists: [], runs: [] })
    await hub.refresh(true)
    expect(await hub.list()).toEqual({ agents: [], problems: [] })
    expect(await reader().read()).toEqual([])
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it.each([mcpList([], true), mcpList([{ id: 'b' }, {}]), { at: NOW, result: { ...mcpList([]).result, isError: true } }, null])(
    'preserves the snapshot and flags an unsuccessful or incomplete response until a good refresh',
    async (response) => {
      store(routine())
      const fetch = vi.fn().mockResolvedValueOnce(response).mockResolvedValueOnce(mcpList([]))
      const hub = standingHub([claudeCloudStanding(db, () => NOW, fetch)], { onChange: vi.fn() })
      await hub.refresh(true)
      await hub.invalidate('claude-cloud')
      expect(await hub.list()).toMatchObject({ agents: [{ key: 'claude-cloud:trig_a' }], problems: [{ source: 'claude-cloud' }] })
      await hub.refresh(true)
      expect(await hub.list()).toEqual({ agents: [], problems: [] })
    },
  )

  it('ignores a superseded answer, and a transport error never exposes raw provider data', async () => {
    store(routine())
    const delayed = deferred<unknown>()
    const fetch = vi.fn().mockReturnValueOnce(delayed.promise).mockRejectedValueOnce(new Error('private'))
    const hub = standingHub([claudeCloudStanding(db, () => NOW, fetch)], { onChange: vi.fn() })
    const first = hub.refresh(true)
    await hub.refresh(true)
    expect(fetch.mock.calls[0][0].aborted).toBe(true)
    delayed.resolve(mcpList([]))
    await first
    expect(await hub.list()).toMatchObject({ agents: [{ key: 'claude-cloud:trig_a' }], problems: [{ source: 'claude-cloud' }] })
    expect(JSON.stringify(await hub.list())).not.toContain('private')
  })
})
