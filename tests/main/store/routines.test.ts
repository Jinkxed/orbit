// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { STANDING_RUNS_MAX } from '../../../src/shared/standing'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { recordRoutines, storedRoutines } from '../../../src/main/store/routines'
import type { Routine, RoutineFinds, RoutineRun } from '../../../src/main/tickets/routines'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-routines-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const T = Date.parse('2026-12-03T11:00:00.000Z')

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

/** A list_runs result for trig_a, seen at `at`. */
const listRuns = (runs: RoutineRun[], at: number) => finds({ runs: [{ routineId: 'trig_a', runs, at }] })
const storedRunIds = () => storedRoutines(db)[0]?.runs.map((r) => r.id)

const finds = (over: Partial<RoutineFinds>): RoutineFinds => ({ routines: [], lists: [], runs: [], ...over })

describe('routine store', () => {
  it('round-trips a routine and its runs', () => {
    const runs = [runOf('cse_2', '2026-12-03T09:00:00.000Z'), runOf('cse_1', '2026-12-02T09:00:00.000Z')]
    expect(recordRoutines(db, finds({ routines: [{ routine: routine(), at: T }], runs: [{ routineId: 'trig_a', runs, at: T }] }))).toBe(true)
    expect(storedRoutines(db)).toEqual([{ ...routine(), seenAt: T, lastRunSeenAt: T, runs: runs.map((r) => ({ ...r, seenAt: T })) }])
    // Nothing new: nothing written.
    expect(recordRoutines(db, finds({ routines: [{ routine: routine(), at: T }], runs: [{ routineId: 'trig_a', runs, at: T }] }))).toBe(false)
    expect(recordRoutines(db, finds({}))).toBe(false)
  })

  it('keeps the newest sighting per routine whatever order they are stored in', () => {
    expect(recordRoutines(db, finds({ routines: [{ routine: routine({ name: 'Newer', enabled: false }), at: T + 1000 }] }))).toBe(true)
    expect(recordRoutines(db, finds({ routines: [{ routine: routine({ name: 'Older' }), at: T }] }))).toBe(false)
    expect(storedRoutines(db).map((r) => [r.name, r.enabled, r.seenAt])).toEqual([['Newer', false, T + 1000]])
    expect(recordRoutines(db, finds({ routines: [{ routine: routine({ name: 'Newest' }), at: T + 2000 }] }))).toBe(true)
    expect(storedRoutines(db).map((r) => r.name)).toEqual(['Newest'])
  })

  it('a newer sighting that does not carry next_run_at or last_run keeps the stored ones', () => {
    recordRoutines(db, finds({ routines: [{ routine: routine(), at: T }] }))
    const { nextRunAt: _next, lastRun: _last, ...bare } = routine({ name: 'From a list' })
    recordRoutines(db, finds({ routines: [{ routine: bare, at: T + 1000 }] }))
    const [stored] = storedRoutines(db)
    expect(stored.name).toBe('From a list')
    expect(stored.nextRunAt).toBe('2026-12-04T09:00:00.000Z')
    expect(stored.lastRun?.sessionId).toBe('cse_1')
    // The kept last run keeps the time it was seen, not the newer result's.
    expect([stored.seenAt, stored.lastRunSeenAt]).toEqual([T + 1000, T])
    // One that says there is none clears them.
    recordRoutines(db, finds({ routines: [{ routine: routine({ nextRunAt: null, lastRun: null }), at: T + 2000 }] }))
    expect(storedRoutines(db).map((r) => [r.nextRunAt, r.lastRun])).toEqual([[null, null]])
  })

  it('keeps runs read before the routine', () => {
    recordRoutines(db, listRuns([runOf('cse_new', '2026-12-03T09:00:00.000Z')], T + 1000))
    expect(storedRoutines(db)).toEqual([])
    recordRoutines(db, finds({ routines: [{ routine: routine(), at: T }] }))
    expect(storedRunIds()).toEqual(['cse_new'])
  })

  // A first page of the newest runs, then (asked with a cursor) a page of older ones: STANDING_RUNS_MAX on the first.
  const firstPage = Array.from({ length: STANDING_RUNS_MAX }, (_, i) => runOf(`cse_new${i}`, `2026-12-${String(20 - i).padStart(2, '0')}T09:00:00.000Z`))
  const olderPage = [runOf('cse_old0', '2026-11-02T09:00:00.000Z'), runOf('cse_old1', '2026-11-01T09:00:00.000Z')]

  it.each([
    ['the first page read first', [firstPage, olderPage]],
    ['the older page read first', [olderPage, firstPage]],
  ])('a later page of older runs never replaces the newest runs (%s)', (_, [a, b]) => {
    recordRoutines(db, finds({ routines: [{ routine: routine(), at: T }] }))
    // The older page is seen after the first, as paging goes; read order is the record order, either way.
    recordRoutines(db, listRuns(a, a === firstPage ? T + 1000 : T + 2000))
    recordRoutines(db, listRuns(b, b === firstPage ? T + 1000 : T + 2000))
    expect(storedRunIds()).toEqual(firstPage.map((r) => r.id))
  })

  it.each([
    ['the first page read first', false],
    ['the older page read first', true],
  ])('merges pages by run id, newest first, under the cap (%s)', (_, olderFirst) => {
    recordRoutines(db, finds({ routines: [{ routine: routine(), at: T }] }))
    const pages = [listRuns([runOf('cse_3', '2026-12-03T09:00:00.000Z'), runOf('cse_2', '2026-12-02T09:00:00.000Z')], T + 1000), listRuns(olderPage, T + 2000)]
    for (const page of olderFirst ? pages.reverse() : pages) expect(recordRoutines(db, page)).toBe(true)
    expect(storedRunIds()).toEqual(['cse_3', 'cse_2', 'cse_old0', 'cse_old1'])
    // The same pages again change nothing.
    for (const page of pages) expect(recordRoutines(db, page)).toBe(false)
  })

  it.each([
    ['the older result read first', false],
    ['the newer result read first', true],
  ])("keeps each run as its newest sighting showed it (%s)", (_, newerFirst) => {
    const sightings = [
      listRuns([runOf('cse_2', '2026-12-03T09:00:00.000Z', { workerStatus: 'running' }), runOf('cse_1', '2026-12-02T09:00:00.000Z')], T),
      listRuns([runOf('cse_2', '2026-12-03T09:00:00.000Z', { workerStatus: 'idle' })], T + 1000),
    ]
    recordRoutines(db, finds({ routines: [{ routine: routine(), at: T }] }))
    for (const s of newerFirst ? sightings.reverse() : sightings) recordRoutines(db, s)
    expect(storedRoutines(db)[0].runs.map((r) => [r.id, r.workerStatus, r.seenAt])).toEqual([
      ['cse_2', 'idle', T + 1000],
      ['cse_1', 'idle', T],
    ])
  })

  it.each([
    ['the status-bearing result read first', false],
    ['the URL-only result read first', true],
  ])('a newer sighting with no status keeps the known status and its time, and only updates the link (%s)', (_, urlFirst) => {
    const sightings = [
      listRuns([runOf('cse_2', '2026-12-03T09:00:00.000Z', { status: 'completed', workerStatus: 'idle', url: null })], T),
      listRuns([runOf('cse_2', '2026-12-03T09:00:00.000Z', { status: null, workerStatus: null, url: 'https://claude.ai/code/session_new' })], T + 1000),
    ]
    recordRoutines(db, finds({ routines: [{ routine: routine(), at: T }] }))
    for (const s of urlFirst ? sightings.reverse() : sightings) recordRoutines(db, s)
    expect(storedRoutines(db)[0].runs.map((r) => [r.status, r.workerStatus, r.url, r.seenAt])).toEqual([
      ['completed', 'idle', 'https://claude.ai/code/session_new', T],
    ])
    // A URL-only result with no link at all leaves the stored link, and a newer status-bearing one still replaces it.
    recordRoutines(db, listRuns([runOf('cse_2', '2026-12-03T09:00:00.000Z', { status: null, workerStatus: null, url: null })], T + 2000))
    expect(storedRoutines(db)[0].runs[0].url).toBe('https://claude.ai/code/session_new')
    recordRoutines(db, listRuns([runOf('cse_2', '2026-12-03T09:00:00.000Z', { status: 'failed', workerStatus: null })], T + 3000))
    expect(storedRoutines(db)[0].runs.map((r) => [r.status, r.seenAt])).toEqual([['failed', T + 3000]])
  })

  it('hides every stored routine behind a newer complete list of none', () => {
    recordRoutines(db, finds({ routines: [{ routine: routine(), at: T }, { routine: routine({ id: 'trig_b' }), at: T }] }))
    expect(recordRoutines(db, finds({ lists: [{ ids: [], at: T + 1000 }] }))).toBe(true)
    expect(storedRoutines(db)).toEqual([])
  })

  it('hides a routine the newest complete list left out, until a newer result shows it', () => {
    recordRoutines(
      db,
      finds({ routines: [{ routine: routine(), at: T }, { routine: routine({ id: 'trig_b', name: 'Weekly digest' }), at: T }] }),
    )
    expect(recordRoutines(db, finds({ lists: [{ ids: ['trig_b'], at: T + 1000 }] }))).toBe(true)
    expect(storedRoutines(db).map((r) => r.id)).toEqual(['trig_b'])
    // An older sighting of the deleted routine, read later, does not bring it back; nor does an older list.
    recordRoutines(db, finds({ routines: [{ routine: routine({ name: 'Stale' }), at: T + 500 }] }))
    expect(recordRoutines(db, finds({ lists: [{ ids: ['trig_a', 'trig_b'], at: T + 200 }] }))).toBe(false)
    expect(storedRoutines(db).map((r) => r.id)).toEqual(['trig_b'])
    // A result newer than the list shows it again.
    recordRoutines(db, finds({ routines: [{ routine: routine({ name: 'Back' }), at: T + 2000 }] }))
    expect(storedRoutines(db).map((r) => [r.id, r.name])).toEqual([
      ['trig_a', 'Back'],
      ['trig_b', 'Weekly digest'],
    ])
  })
})
