// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { upsertExternalSession, markFiled } from '../../../src/main/store/external'
import { createGoal, markDone } from '../../../src/main/store/goals'
import {
  appendEvent, createStepAndRun, getRun, goalRunJobs, latestRunFolder, listEventsForGoal, listEventsForRun, listPendingForGoal, openPending, setRunStatus,
  storedItemIds, touch, TOUCH_EVERY_MS,
} from '../../../src/main/store/runs'
import type { RunStatus } from '../../../src/shared/types'

let root: string
let db: DatabaseSync
let goalId: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-runs-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  goalId = createGoal(db, { title: 'Runs', icon: 'rocket', color: 'blue' }).id
})
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const newRun = () =>
  createStepAndRun(db, {
    goalId, instruction: 'Do it', action: null, provider: 'claude', model: 'claude-opus-5-5', effort: null,
    permissionProfile: 'auto', folder: '/tmp',
  }).id
const open = (runId: string, id = 'r1') => openPending(db, runId, { providerRequestId: id, kind: 'approval', prompt: {} })
const states = () => listPendingForGoal(db, goalId).map((p) => p.state)

describe('setRunStatus transition guard', () => {
  for (const terminal of ['failed', 'completed', 'interrupted'] as RunStatus[]) {
    it(`a ${terminal} run never moves without allowTerminal`, () => {
      const id = newRun()
      expect(setRunStatus(db, id, terminal, { error: 'first' })).toBe(true)
      for (const next of ['running', 'idle', 'failed', 'interrupted', 'completed'] as RunStatus[]) {
        expect(setRunStatus(db, id, next, { error: 'late' })).toBe(false)
      }
      expect(getRun(db, id)).toMatchObject({ status: terminal, error: 'first' })
    })
  }

  it('allowTerminal reopens an ended run', () => {
    const id = newRun()
    setRunStatus(db, id, 'failed', { error: 'boom' })
    expect(setRunStatus(db, id, 'running', { error: null, allowTerminal: true })).toBe(true)
    expect(getRun(db, id)).toMatchObject({ status: 'running', error: null })
  })

  it('ending a run expires open requests in the same call; staying active keeps them', () => {
    const id = newRun()
    open(id)
    setRunStatus(db, id, 'running')
    expect(states()).toEqual(['open'])
    setRunStatus(db, id, 'interrupted')
    expect(states()).toEqual(['expired'])
  })

  it('going idle keeps open requests open: only an ended run expires them', () => {
    const id = newRun()
    setRunStatus(db, id, 'running')
    open(id)
    expect(setRunStatus(db, id, 'idle')).toBe(true)
    expect(states()).toEqual(['open'])
    setRunStatus(db, id, 'completed')
    expect(states()).toEqual(['expired'])
  })

  it('a refused move expires nothing', () => {
    const id = newRun()
    setRunStatus(db, id, 'failed')
    open(id, 'late')
    expect(setRunStatus(db, id, 'interrupted')).toBe(false)
    expect(states()).toEqual(['open'])
  })
})

describe('event sequence and last_event_at', () => {
  afterEach(() => vi.useRealTimers())

  it('numbers events per run from 1, and a reopened database continues from the stored maximum', () => {
    const a = newRun()
    const b = newRun()
    expect(appendEvent(db, a, { type: 'turn.started' })).toBe(1)
    expect(appendEvent(db, a, { type: 'turn.completed' })).toBe(2)
    expect(appendEvent(db, b, { type: 'turn.started' })).toBe(1)
    db.close()
    db = openDb(dbPath())
    expect(appendEvent(db, a, { type: 'turn.started' })).toBe(3)
    expect(listEventsForGoal(db, goalId).filter((e) => e.runId === a).map((e) => e.seq)).toEqual([1, 2, 3])
  })

  it('listEventsForRun reads a sequence window, optionally of one type', () => {
    const id = newRun()
    appendEvent(db, id, { type: 'message', role: 'user', text: 'go', final: true })
    appendEvent(db, id, { type: 'tool.started', name: 'Write', summary: 'a.md', paths: ['a.md'] })
    appendEvent(db, id, { type: 'message', role: 'assistant', text: 'done', final: true })
    appendEvent(db, id, { type: 'turn.completed' })
    expect(listEventsForRun(db, id).map((e) => e.type)).toEqual(['message', 'tool.started', 'message', 'turn.completed'])
    expect(listEventsForRun(db, id, { uptoSeq: 3, type: 'message' }).map((e) => e.type === 'message' && e.text)).toEqual(['go', 'done'])
    expect(listEventsForRun(db, id, { afterSeq: 1, type: 'tool.started' })).toHaveLength(1)
    expect(listEventsForRun(db, id, { afterSeq: 2, type: 'tool.started' })).toEqual([])
  })

  it('an event sets last_event_at; a heartbeat within TOUCH_EVERY_MS of the last write skips the database', () => {
    vi.useFakeTimers({ now: 1_000_000 })
    const id = newRun()
    const lastEventAt = () => getRun(db, id)!.lastEventAt
    vi.setSystemTime(2_000_000)
    appendEvent(db, id, { type: 'turn.started' })
    expect(lastEventAt()).toBe(new Date(2_000_000).toISOString())
    vi.setSystemTime(2_000_000 + TOUCH_EVERY_MS - 1)
    touch(db, id)
    expect(lastEventAt()).toBe(new Date(2_000_000).toISOString())
    vi.setSystemTime(2_000_000 + TOUCH_EVERY_MS)
    touch(db, id)
    expect(lastEventAt()).toBe(new Date(2_000_000 + TOUCH_EVERY_MS).toISOString())
  })
})

describe('latestRunFolder', () => {
  const run = (folder: string, action: string | null) =>
    createStepAndRun(db, {
      goalId, instruction: 'Do it', action, provider: 'claude', model: 'claude-opus-5-5', effort: null,
      permissionProfile: 'auto', folder,
    })

  it('skips second opinions and reviews, which run in comparison folders', () => {
    run('/repo', null)
    run('/orbit/comparisons/a', 'review')
    run('/orbit/comparisons/b', 'second_opinion')
    expect(latestRunFolder(db, goalId)).toBe('/repo')
  })

  it('keeps an adopt, which runs in the reviewed run\'s folder', () => {
    run('/repo', null)
    run('/repo2', 'adopt')
    expect(latestRunFolder(db, goalId)).toBe('/repo2')
  })

  it('is null when only comparisons ran', () => {
    run('/orbit/comparisons/a', 'review')
    expect(latestRunFolder(db, goalId)).toBeNull()
  })
})

describe('storedItemIds', () => {
  const tool = (itemId: string) => ({ type: 'tool.started' as const, name: 'command', summary: 'ls', itemId })
  const said = (itemId: string) => ({ type: 'message' as const, role: 'assistant' as const, text: 'ok', final: true, itemId })
  /** In id order: the set is what counts, not the order SQLite returns it in. */
  const ids = (runId: string) => storedItemIds(db, runId).sort()

  it('reads the item ids from the turn of the last stored item on, each once, and none for a run without any', () => {
    const run = newRun()
    expect(ids(run)).toEqual([])
    appendEvent(db, run, { type: 'message', role: 'user', text: 'go', final: true })
    expect(ids(run)).toEqual([])
    for (const e of [{ type: 'turn.started' as const }, tool('exec-0'), said('msg-0'), { type: 'turn.completed' as const }]) appendEvent(db, run, e)
    expect(ids(run)).toEqual(['exec-0', 'msg-0'])
    for (const e of [{ type: 'turn.started' as const }, tool('exec-1'), tool('exec-1'), said('msg-1')]) appendEvent(db, run, e)
    expect(ids(run)).toEqual(['exec-1', 'msg-1'])
  })

  it('a turn.started after the last stored item does not narrow it: that turn has shown nothing yet', () => {
    const run = newRun()
    for (const e of [{ type: 'turn.started' as const }, tool('exec-0'), said('msg-0'), { type: 'turn.completed' as const }, { type: 'turn.started' as const }]) {
      appendEvent(db, run, e)
    }
    expect(ids(run)).toEqual(['exec-0', 'msg-0'])
  })

  it('reads the turn ids of the turn.started events in the same window, and none from turn starts without one', () => {
    const run = newRun()
    for (const e of [{ type: 'turn.started' as const, turnId: 'turn-0' }, tool('exec-0'), { type: 'turn.completed' as const }]) appendEvent(db, run, e)
    for (const e of [{ type: 'turn.started' as const, turnId: 'turn-1' }, tool('exec-1'), said('msg-1')]) appendEvent(db, run, e)
    expect(ids(run)).toEqual(['exec-1', 'msg-1', 'turn-1'])
    // A later turn that has shown nothing yet still names itself.
    appendEvent(db, run, { type: 'turn.completed' })
    appendEvent(db, run, { type: 'turn.started', turnId: 'turn-2' })
    expect(ids(run)).toEqual(['exec-1', 'msg-1', 'turn-1', 'turn-2'])
    const plain = newRun()
    for (const e of [{ type: 'turn.started' as const }, tool('exec-9')]) appendEvent(db, plain, e)
    expect(ids(plain)).toEqual(['exec-9'])
  })

  it('items stored with no turn.started before them are all read', () => {
    const run = newRun()
    appendEvent(db, run, tool('exec-0'))
    appendEvent(db, run, said('msg-0'))
    expect(ids(run)).toEqual(['exec-0', 'msg-0'])
  })
})

describe('goalRunJobs', () => {
  const JOBS = [{ id: 'j1', kind: 'shell', name: 'pnpm test', startedAt: '2026-12-04T14:00:00.000Z', activity: null }]
  /** A run under `goal` with an outside session filed as it; `jobs` stored on that session, as the watcher stores them. */
  const filed = (goal: string | null, ref: string, jobs: unknown[] | null, extra: { desktopRunning?: number; instruction?: string } = {}) => {
    const run = createStepAndRun(db, {
      goalId: goal, instruction: extra.instruction ?? `Session ${ref}`, action: null, provider: 'claude', model: 'claude-opus-5-5', effort: null,
      permissionProfile: 'auto', folder: '/tmp', origin: 'external', nativeRef: ref, status: 'idle',
    })
    const { id } = upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder: '/tmp', title: null, firstMessage: 'hi', lastActivityAt: 1 })
    markFiled(db, id, run.id)
    db.prepare('UPDATE external_sessions SET background_job_list = ?, record_activity_at = ?, desktop_running = ? WHERE id = ?').run(
      jobs ? JSON.stringify(jobs) : null, Date.parse('2026-12-04T14:30:00Z'), extra.desktopRunning ?? null, id,
    )
    return run.id
  }

  it("lists a done goal's session with jobs, and none without jobs, with their process gone, or outside any goal", () => {
    const done = createGoal(db, { title: 'Shipped', icon: 'rocket', color: 'blue' }).id
    const withJobs = filed(done, 'n-done', JOBS, { instruction: 'Reconcile seats' })
    markDone(db, done)
    filed(goalId, 'n-quiet', null)
    filed(goalId, 'n-dead', JOBS, { desktopRunning: 0 })
    filed(null, 'n-loose', JOBS)
    expect(goalRunJobs(db)).toEqual([
      {
        runId: withJobs, goalId: done, provider: 'claude', nativeRef: 'n-done', title: 'Reconcile seats', jobs: JOBS,
        recordActivityAt: '2026-12-04T14:30:00.000Z',
      },
    ])
  })

  it('leaves out a session Orbit drives while a turn runs in Orbit: its record is not read then', () => {
    const run = filed(goalId, 'n-driven', JOBS)
    db.prepare('UPDATE external_sessions SET driven_at = 1 WHERE run_id = ?').run(run)
    expect(goalRunJobs(db).map((j) => j.runId)).toEqual([run])
    setRunStatus(db, run, 'running')
    expect(goalRunJobs(db)).toEqual([])
  })
})
