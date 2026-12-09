// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHours, HOURS_HORIZON_MS, HOURS_REUSE_MS, scanOutsideTurns } from '../../src/main/hours'
import { dbPath } from '../../src/main/paths'
import type { ProviderHistoryTurn } from '../../src/main/providers/types'
import { markTurnsRead, outsideTurnMs, upsertOutsideTurns } from '../../src/main/store/agentTurns'
import { openDb } from '../../src/main/store/db'
import { upsertExternalSession } from '../../src/main/store/external'
import { createRun } from '../../src/main/store/runs'
import type { WorkSchedule } from '../../src/shared/schedule'
import { OUTSIDE_STALE_AFTER_MS } from '../../src/shared/status'
import type { CliProvider, Provider, Run, RunStatus } from '../../src/shared/types'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-hours-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const MIN = 60_000
const HOUR = 60 * MIN
/** Monday 2026-11-30 00:00 UTC. */
const MONDAY = Date.UTC(2026, 10, 30)
/** A time in the test week: `day` days after Monday, at `h`:`m` UTC. */
const at = (day: number, h: number, m = 0) => MONDAY + day * 24 * HOUR + h * HOUR + m * MIN
const iso = (ms: number) => new Date(ms).toISOString()

const SCHEDULE: WorkSchedule = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', timeZone: 'UTC' }

const newRun = (opts: { status?: RunStatus; origin?: Run['origin']; nativeRef?: string } = {}) =>
  createRun(db, {
    instruction: 'Do it', provider: 'claude', model: 'claude-opus-5-5', effort: null,
    permissionProfile: 'auto', folder: '/tmp', status: opts.status ?? 'completed', origin: opts.origin ?? 'orbit', nativeRef: opts.nativeRef ?? null,
  }).id

function events(runId: string, ...list: [type: string, at: number][]): void {
  for (const [type, time] of list) {
    const { n } = db.prepare('SELECT coalesce(max(seq), 0) + 1 AS n FROM events WHERE run_id = ?').get(runId) as { n: number }
    db.prepare('INSERT INTO events (run_id, seq, type, payload, at) VALUES (?, ?, ?, ?, ?)').run(runId, n, type, JSON.stringify({ type }), time)
  }
}

/** An outside session whose record was last written at `activity`, filed as `runId` when given. */
function outside(provider: Provider, nativeRef: string, activity: number, runId: string | null = null): void {
  const { id } = upsertExternalSession(db, { provider, nativeRef, folder: '/tmp', title: null, firstMessage: 'Ask', lastActivityAt: activity })
  db.prepare('UPDATE external_sessions SET record_activity_at = ? WHERE id = ?').run(activity, id)
  if (runId) db.prepare("UPDATE external_sessions SET state = 'filed', run_id = ? WHERE id = ?").run(runId, id)
}

/** Moves an outside session's record activity, as the watcher does when it reads a newer write. */
const touchOutside = (nativeRef: string, activity: number) =>
  db.prepare('UPDATE external_sessions SET record_activity_at = ?, last_activity_at = ? WHERE native_ref = ?').run(activity, activity, nativeRef)

const turn = (
  startedAt: number,
  endedAt: number | null,
  status: ProviderHistoryTurn['status'] = endedAt === null ? 'in_progress' : 'completed',
  lastAt?: number | null,
): ProviderHistoryTurn => ({
  userText: 'Ask',
  status,
  assistantFinal: status === 'completed' ? 'Done' : null,
  startedAt: iso(startedAt),
  endedAt: endedAt === null ? null : iso(endedAt),
  ...(lastAt === undefined ? {} : { lastAt: lastAt === null ? null : iso(lastAt) }),
})

/** What a record read gives the scan: its turns, and whether another process still runs its last turn. */
type Record = { turns: ProviderHistoryTurn[]; openElsewhere?: boolean }

const ledger = () => db.prepare('SELECT provider, native_ref, started_at, ended_at FROM agent_turns ORDER BY native_ref, started_at').all()

/**
 * A readHistory over fixed records, keyed provider:nativeRef, that counts its reads: turns, a whole record, null (no
 * record found) or an error. A key not in the map reads as a record with no turns.
 */
function records(map: { [key: string]: ProviderHistoryTurn[] | Record | null | Error }) {
  const reads: string[] = []
  const readHistory = vi.fn(async (provider: Provider, nativeRef: string): Promise<Record | null> => {
    const key = `${provider}:${nativeRef}`
    reads.push(key)
    const value = map[key]
    if (value instanceof Error) throw value
    if (value === null) return null
    return Array.isArray(value) ? { turns: value } : (value ?? { turns: [] })
  })
  return { readHistory, reads }
}

describe('scanOutsideTurns', () => {
  it('reads the Claude and Codex sessions active within the horizon into the ledger', async () => {
    outside('claude', 'c1', at(2, 10))
    outside('codex', 'x1', at(2, 11))
    outside('gemini', 'g1', at(2, 11))
    // Last active before the horizon (eight days before now).
    outside('claude', 'old', at(2, 12) - HOURS_HORIZON_MS - 1)
    const { readHistory, reads } = records({
      'claude:c1': [turn(at(2, 9), at(2, 9, 20)), { ...turn(at(2, 9, 30), at(2, 9, 40)), startedAt: null }],
      'codex:x1': [turn(at(2, 10), at(2, 10, 45))],
    })

    await scanOutsideTurns({ db, readHistory, now: at(2, 12), log: () => {} })

    expect(reads.sort()).toEqual(['claude:c1', 'codex:x1'])
    // A turn with no known start is left out: it cannot be placed in the week.
    expect(ledger()).toEqual([
      { provider: 'claude', native_ref: 'c1', started_at: at(2, 9), ended_at: at(2, 9, 20) },
      { provider: 'codex', native_ref: 'x1', started_at: at(2, 10), ended_at: at(2, 10, 45) },
    ])
  })

  it("keeps each turn's provider identity, so a fork's copy of a turn counts once", async () => {
    outside('codex', 'parent', at(2, 10))
    outside('codex', 'fork', at(2, 11))
    const { readHistory } = records({
      'codex:parent': [{ ...turn(at(2, 9), at(2, 9, 30)), turnId: 't1' }],
      'codex:fork': [{ ...turn(at(2, 9), at(2, 9, 30)), turnId: 't1' }, { ...turn(at(2, 10), at(2, 10, 10)), turnId: 't2' }],
    })

    await scanOutsideTurns({ db, readHistory, now: at(2, 12), log: () => {} })

    expect(db.prepare('SELECT native_ref, turn_key FROM agent_turns ORDER BY native_ref, started_at').all()).toEqual([
      { native_ref: 'fork', turn_key: 't1' },
      { native_ref: 'fork', turn_key: 't2' },
      { native_ref: 'parent', turn_key: 't1' },
    ])
    expect(outsideTurnMs(db, at(2, 0), at(2, 12), at(2, 12))).toBe(40 * MIN)
  })

  it('reads the session of a run Orbit started, and the week counts only the turns Orbit did not drive', async () => {
    const run = newRun({ origin: 'orbit', nativeRef: 'c1' })
    events(run, ['turn.started', at(2, 9)], ['turn.completed', at(2, 9, 20)])
    outside('claude', 'c1', at(2, 10, 30), run)
    // Orbit's own turn, then one run in a terminal after Orbit handed the session back.
    const { readHistory } = records({ 'claude:c1': [turn(at(2, 9), at(2, 9, 20)), turn(at(2, 10), at(2, 10, 30))] })

    const result = await createHours({ db, schedule: () => SCHEDULE, calendar: () => ({ provider: 'claude', resetsAt: null }), readHistory, now: () => at(2, 12), log: () => {} }).get()

    expect(readHistory).toHaveBeenCalledTimes(1)
    expect(result.agentMs).toBe(50 * MIN)
  })

  it("reads the session of an Orbit run continued in a terminal, which has no listing, and counts the turn run there", async () => {
    const run = newRun({ origin: 'orbit', nativeRef: 'c1' })
    // Orbit's turn, then the answer of a turn run with `claude --resume`, imported into the run.
    events(run, ['turn.started', at(2, 9)], ['turn.completed', at(2, 9, 20)], ['message', at(2, 10, 40)])
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(at(2, 10, 40), run)
    const { readHistory } = records({ 'claude:c1': [turn(at(2, 9), at(2, 9, 20)), turn(at(2, 10), at(2, 10, 30))] })

    const result = await createHours({ db, schedule: () => SCHEDULE, calendar: () => ({ provider: 'claude', resetsAt: null }), readHistory, now: () => at(2, 12), log: () => {} }).get()

    expect(readHistory).toHaveBeenCalledTimes(1)
    expect(result.agentMs).toBe(50 * MIN)
  })

  it('does not mark a session read when no record is found for it, so the next scan reads it', async () => {
    outside('claude', 'c1', at(2, 10))
    const map: Parameters<typeof records>[0] = { 'claude:c1': null }
    const { readHistory, reads } = records(map)

    await scanOutsideTurns({ db, readHistory, now: at(2, 12), log: () => {} })
    expect(db.prepare('SELECT * FROM agent_turn_reads').all()).toEqual([])

    map['claude:c1'] = [turn(at(2, 9), at(2, 9, 30))]
    await scanOutsideTurns({ db, readHistory, now: at(2, 12, 1), log: () => {} })
    expect(reads).toEqual(['claude:c1', 'claude:c1'])
    expect(ledger()).toEqual([{ provider: 'claude', native_ref: 'c1', started_at: at(2, 9), ended_at: at(2, 9, 30) }])
  })

  it('does not mark a session read when its record cannot be read, so the next scan reads it', async () => {
    outside('claude', 'c1', at(2, 10))
    const map: Parameters<typeof records>[0] = { 'claude:c1': new Error('busy') }
    const { readHistory, reads } = records(map)

    await scanOutsideTurns({ db, readHistory, now: at(2, 12), log: () => {} })
    expect(db.prepare('SELECT * FROM agent_turn_reads').all()).toEqual([])

    map['claude:c1'] = [turn(at(2, 9), at(2, 9, 30))]
    await scanOutsideTurns({ db, readHistory, now: at(2, 12, 1), log: () => {} })
    expect(reads).toEqual(['claude:c1', 'claude:c1'])
    expect(db.prepare('SELECT native_ref, activity FROM agent_turn_reads').all()).toEqual([{ native_ref: 'c1', activity: at(2, 10) }])
  })

  it('stores a running turn open however quiet its session, counted to its last activity while quiet and to now once it writes again', async () => {
    outside('claude', 'c1', at(2, 9, 30))
    const { readHistory } = records({ 'claude:c1': [turn(at(2, 9), null)] })
    // Read while the session was quiet: the ledger keeps what the record says, and the sum ends it at its last activity.
    await scanOutsideTurns({ db, readHistory, now: at(2, 12), log: () => {} })
    expect(ledger()).toEqual([{ provider: 'claude', native_ref: 'c1', started_at: at(2, 9), ended_at: null }])
    expect(outsideTurnMs(db, at(2, 0), at(2, 12), at(2, 12))).toBe(30 * MIN)

    // The same turn wrote again: it was running all along.
    touchOutside('c1', at(2, 12, 5))
    await scanOutsideTurns({ db, readHistory, now: at(2, 12, 6), log: () => {} })
    expect(ledger()).toEqual([{ provider: 'claude', native_ref: 'c1', started_at: at(2, 9), ended_at: null }])
    expect(outsideTurnMs(db, at(2, 0), at(2, 12, 6), at(2, 12, 6))).toBe(3 * HOUR + 6 * MIN)
  })

  it('keeps open the last turn of a record another process still runs, though the record reads it interrupted', async () => {
    outside('codex', 'x1', at(2, 11, 50))
    const { readHistory } = records({ 'codex:x1': { turns: [turn(at(2, 10), at(2, 10, 30)), turn(at(2, 11), null, 'interrupted')], openElsewhere: true } })

    await scanOutsideTurns({ db, readHistory, now: at(2, 12), log: () => {} })

    expect(ledger()).toEqual([
      { provider: 'codex', native_ref: 'x1', started_at: at(2, 10), ended_at: at(2, 10, 30) },
      { provider: 'codex', native_ref: 'x1', started_at: at(2, 11), ended_at: null },
    ])
  })

  it('ends a turn that died mid-turn at its last line, not at the next turn started hours later', async () => {
    // Claude: the terminal closed mid-turn at 9:40, then `claude --continue` at 14:00.
    outside('claude', 'c1', at(2, 14, 30))
    // Codex: an interrupted turn with no recorded end, and no item times to place its last work: it counts nothing.
    outside('codex', 'x1', at(2, 14, 30))
    const { readHistory } = records({
      'claude:c1': [turn(at(2, 9), null, 'in_progress', at(2, 9, 40)), turn(at(2, 14), at(2, 14, 30))],
      'codex:x1': [turn(at(2, 9), null, 'interrupted', null), turn(at(2, 14), at(2, 14, 30))],
    })

    await scanOutsideTurns({ db, readHistory, now: at(2, 15), log: () => {} })

    expect(ledger()).toEqual([
      { provider: 'claude', native_ref: 'c1', started_at: at(2, 9), ended_at: at(2, 9, 40) },
      { provider: 'claude', native_ref: 'c1', started_at: at(2, 14), ended_at: at(2, 14, 30) },
      { provider: 'codex', native_ref: 'x1', started_at: at(2, 9), ended_at: at(2, 9) },
      { provider: 'codex', native_ref: 'x1', started_at: at(2, 14), ended_at: at(2, 14, 30) },
    ])
  })

  it('skips and logs a session whose record cannot be read, and still stores the others', async () => {
    outside('claude', 'bad', at(2, 10))
    outside('codex', 'good', at(2, 10))
    const { readHistory } = records({ 'claude:bad': new Error('transcript unreadable'), 'codex:good': [turn(at(2, 9), at(2, 9, 30))] })
    const log = vi.fn()

    await scanOutsideTurns({ db, readHistory, now: at(2, 12), log })

    expect(ledger()).toEqual([{ provider: 'codex', native_ref: 'good', started_at: at(2, 9), ended_at: at(2, 9, 30) }])
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0]![0])).toContain('transcript unreadable')
  })

  it('reads at most four records at once', async () => {
    for (let i = 0; i < 6; i++) outside('claude', `c${i}`, at(2, 10))
    let open = 0
    let most = 0
    const readHistory = vi.fn(async () => {
      most = Math.max(most, ++open)
      await new Promise((r) => setTimeout(r, 5))
      open--
      return { turns: [turn(at(2, 9), at(2, 9, 30))] }
    })

    await scanOutsideTurns({ db, readHistory, now: at(2, 12), log: () => {} })

    expect(readHistory).toHaveBeenCalledTimes(6)
    expect(most).toBe(4)
    expect(ledger()).toHaveLength(6)
  })

  it('keeps eight days of turns, whatever the week start: drops only turns that ended before that horizon', async () => {
    expect(HOURS_HORIZON_MS).toBe(8 * 24 * HOUR)
    const horizon = at(2, 12) - HOURS_HORIZON_MS
    db.prepare('INSERT INTO agent_turns (provider, native_ref, started_at, ended_at) VALUES (?, ?, ?, ?)').run('claude', 'old', horizon - 2 * HOUR, horizon - HOUR)
    db.prepare('INSERT INTO agent_turns (provider, native_ref, started_at, ended_at) VALUES (?, ?, ?, ?)').run('claude', 'span', horizon - HOUR, horizon + HOUR)
    db.prepare('INSERT INTO agent_turns (provider, native_ref, started_at, ended_at) VALUES (?, ?, ?, ?)').run('claude', 'lastweek', at(-1, 9), at(-1, 10))
    outside('claude', 'c1', at(2, 10))
    const { readHistory } = records({ 'claude:c1': [turn(at(2, 9), at(2, 9, 30))] })

    await scanOutsideTurns({ db, readHistory, now: at(2, 12), log: () => {} })

    // A turn that crosses into the horizon stays, and so does one from before this week's start.
    expect(ledger()).toEqual([
      { provider: 'claude', native_ref: 'c1', started_at: at(2, 9), ended_at: at(2, 9, 30) },
      { provider: 'claude', native_ref: 'lastweek', started_at: at(-1, 9), ended_at: at(-1, 10) },
      { provider: 'claude', native_ref: 'span', started_at: horizon - HOUR, ended_at: horizon + HOUR },
    ])
  })

  it('counts the open turn of a session it can no longer read to its last known activity, and prunes it in time', async () => {
    // Read last at 9:30 with a turn running; its listing then went (archived or dismissed), so nothing reads it again.
    upsertOutsideTurns(db, 'claude', 'gone', [{ startedAt: at(2, 9), endedAt: null }])
    markTurnsRead(db, 'claude', 'gone', at(2, 9, 30))
    const { readHistory } = records({})

    await scanOutsideTurns({ db, readHistory, now: at(2, 12), log: () => {} })
    expect(ledger()).toEqual([{ provider: 'claude', native_ref: 'gone', started_at: at(2, 9), ended_at: null }])
    expect(outsideTurnMs(db, at(2, 0), at(2, 12), at(2, 12))).toBe(30 * MIN)

    await scanOutsideTurns({ db, readHistory, now: at(2, 9, 30) + HOURS_HORIZON_MS + 1, log: () => {} })
    expect(ledger()).toEqual([])
  })

  it('writes nothing for a turn read again unchanged', async () => {
    outside('claude', 'c1', at(2, 10))
    const { readHistory } = records({ 'claude:c1': [turn(at(2, 9), at(2, 9, 30))] })
    await scanOutsideTurns({ db, readHistory, now: at(2, 12), log: () => {} })
    const changes = () => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
    const before = changes()
    upsertOutsideTurns(db, 'claude', 'c1', [{ startedAt: at(2, 9), endedAt: at(2, 9, 30) }])
    expect(changes()).toBe(before)
    upsertOutsideTurns(db, 'claude', 'c1', [{ startedAt: at(2, 9), endedAt: at(2, 9, 40) }])
    expect(changes()).toBe(before + 1)
  })

  it('ends a turn the record never ended at its last line, and keeps the last one open only while the session is live', async () => {
    outside('claude', 'live', at(2, 11, 50))
    outside('claude', 'dead', at(2, 9, 10))
    const { readHistory } = records({
      'claude:live': [turn(at(2, 10), null, 'interrupted', at(2, 10, 40)), turn(at(2, 11), null)],
      'claude:dead': [turn(at(2, 9), null)],
    })

    await scanOutsideTurns({ db, readHistory, now: at(2, 12), log: () => {} })

    expect(ledger()).toEqual([
      // Stored as the record says, running.
      { provider: 'claude', native_ref: 'dead', started_at: at(2, 9), ended_at: null },
      { provider: 'claude', native_ref: 'live', started_at: at(2, 10), ended_at: at(2, 10, 40) },
      { provider: 'claude', native_ref: 'live', started_at: at(2, 11), ended_at: null },
    ])
    // Its record went quiet hours ago mid-turn: the turn counts to the record's last write (10 minutes), not now; the
    // live session's last turn counts to now (an hour), after its 40 minutes.
    expect(outsideTurnMs(db, at(2, 0), at(2, 12), at(2, 12))).toBe(10 * MIN + 40 * MIN + HOUR)
  })

  it('ends a running turn at its last activity once its record is OUTSIDE_STALE_AFTER_MS quiet, as the board stops showing it live', async () => {
    outside('claude', 'edge', at(2, 11, 30))
    const { readHistory } = records({ 'claude:edge': [turn(at(2, 11), null)] })
    const stale = at(2, 11, 30) + OUTSIDE_STALE_AFTER_MS

    await scanOutsideTurns({ db, readHistory, now: stale, log: () => {} })

    expect(ledger()).toEqual([{ provider: 'claude', native_ref: 'edge', started_at: at(2, 11), ended_at: null }])
    expect(outsideTurnMs(db, at(2, 0), stale, stale - 1)).toBe(stale - 1 - at(2, 11))
    expect(outsideTurnMs(db, at(2, 0), stale, stale)).toBe(30 * MIN)
  })
})

describe('createHours', () => {
  const hours = (over: {
    now: () => number
    readHistory?: ReturnType<typeof records>['readHistory']
    weeklyResetsAt?: () => number | null | undefined
    provider?: () => CliProvider
    discoverOutsideSessions?: () => Promise<boolean>
    schedule?: () => WorkSchedule
  }) =>
    createHours({
      db,
      schedule: over.schedule ?? (() => SCHEDULE),
      calendar: () => ({ provider: over.provider?.() ?? 'claude', resetsAt: over.weeklyResetsAt ? over.weeklyResetsAt() : null }),
      ...(over.discoverOutsideSessions ? { discoverOutsideSessions: over.discoverOutsideSessions } : {}),
      readHistory: over.readHistory ?? records({}).readHistory,
      now: over.now,
      log: () => {},
    })

  it('reports no ratio before any scheduled time has elapsed, and still the agent hours', async () => {
    events(newRun(), ['turn.started', at(0, 7)], ['turn.completed', at(0, 7, 30)])

    expect(await hours({ now: () => at(0, 8) }).get()).toEqual({ weekStart: MONDAY, agentMs: 30 * MIN, humanMs: 0, ratio: null, previousRatio: null })
  })

  it('sums Orbit runs and outside sessions over the week against the scheduled hours so far', async () => {
    // Before the week: not counted.
    events(newRun(), ['turn.started', at(-1, 10)], ['turn.completed', at(-1, 12)])
    events(newRun(), ['turn.started', at(1, 10)], ['turn.completed', at(1, 13)])
    outside('claude', 'c1', at(1, 12))
    const { readHistory } = records({ 'claude:c1': [turn(at(1, 11), at(1, 12))] })

    // Tuesday 13:00: Monday's 8 hours and Tuesday's 4.
    const result = await hours({ now: () => at(1, 13), readHistory }).get()

    expect(result).toEqual({ weekStart: MONDAY, agentMs: 4 * HOUR, humanMs: 12 * HOUR, ratio: 4 / 12, previousRatio: null })
  })

  it('starts the week at the default agent\'s weekly reset when it has one', async () => {
    const resetsAt = at(8, 16) // next Tuesday 16:00: this week began Tuesday 16:00
    events(newRun(), ['turn.started', at(1, 15)], ['turn.completed', at(1, 17)])

    const result = await hours({ now: () => at(2, 10), weeklyResetsAt: () => resetsAt }).get()

    expect(result.weekStart).toBe(at(1, 16))
    expect(result.agentMs).toBe(HOUR)
    // Tuesday 16:00 to 17:00, then Wednesday 09:00 to 10:00.
    expect(result.humanMs).toBe(2 * HOUR)
  })

  it('freezes the full week before pruning on a late reopening and replaces only that comparison at the next reset', async () => {
    let now = at(0, 12)
    let schedule = SCHEDULE
    const { readHistory } = records({
      'claude:early': [turn(at(0, 9), at(0, 11))],
      'codex:late': [turn(at(2, 9), at(2, 11))],
    })
    const service = () => hours({ now: () => now, schedule: () => schedule, readHistory })
    outside('claude', 'early', at(0, 11))
    expect(await service().get()).toMatchObject({ ratio: 2 / 3, previousRatio: null })

    // Both an unread outside session and an Orbit turn that crosses the boundary arrived after the last read.
    outside('codex', 'late', at(2, 11))
    events(newRun(), ['turn.started', at(6, 23)], ['turn.completed', at(7, 2)])
    now = at(12, 12)
    schedule = { ...SCHEDULE, end: '13:00' }
    expect(await service().get()).toMatchObject({ ratio: 2 / 20, previousRatio: 5 / 40 })
    expect(ledger()).toEqual([])

    // A restart and later record changes cannot revise last week's frozen ratio.
    events(newRun(), ['turn.started', at(3, 9)], ['turn.completed', at(3, 11)])
    expect((await service().get()).previousRatio).toBe(5 / 40)
    now = at(14, 0)
    expect((await service().get()).previousRatio).toBe(2 / 20)
    expect(db.prepare('SELECT count(*) AS n FROM weekly_hours').get()).toEqual({ n: 1 })
  })

  it('uses the saved provider boundary until usage arrives after restart, and drops the comparison on a realignment or skipped week', async () => {
    let now = at(3, 12)
    let reset: number | null | undefined = at(8, 16)
    const service = () => hours({ now: () => now, weeklyResetsAt: () => reset })
    await service().get()
    now = at(9, 12)
    reset = undefined
    expect(await service().get()).toMatchObject({ weekStart: at(8, 16), previousRatio: 0 })
    reset = at(15, 16)
    expect((await service().get()).previousRatio).toBe(0)
    reset = null
    expect(await service().get()).toMatchObject({ weekStart: at(7, 0), previousRatio: null })
    now = at(28, 12)
    expect((await service().get()).previousRatio).toBeNull()
  })

  it('waits for discovery and retries an unreadable closing record before freezing its ratio', async () => {
    let now = at(1, 12)
    let discovered = false
    const map: Parameters<typeof records>[0] = { 'claude:found': new Error('record busy') }
    const { readHistory } = records(map)
    const discoverOutsideSessions = vi.fn(async () => {
      if (discovered) outside('claude', 'found', at(0, 11))
      return discovered
    })
    const h = hours({ now: () => now, readHistory, discoverOutsideSessions })
    await h.get()
    expect(discoverOutsideSessions).not.toHaveBeenCalled()
    events(newRun(), ['turn.started', at(8, 9)], ['turn.completed', at(8, 11)])
    now = at(10, 17)
    expect(await h.get()).toMatchObject({ agentMs: 2 * HOUR, previousRatio: null })
    discovered = true
    now += HOURS_REUSE_MS
    expect((await h.get()).previousRatio).toBeNull()
    map['claude:found'] = [turn(at(0, 10), at(0, 11))]
    now += HOURS_REUSE_MS
    expect((await h.get()).previousRatio).toBe(1 / 40)
    now += HOURS_REUSE_MS
    await h.get()
    expect(discoverOutsideSessions).toHaveBeenCalledTimes(3)
  })

  it('uses Monday while the newly preferred provider has no weekly reset of its own', async () => {
    let provider: CliProvider = 'claude'
    let reset: number | undefined = at(8, 16)
    const h = hours({ now: () => at(3, 12), provider: () => provider, weeklyResetsAt: () => reset })
    expect((await h.get()).weekStart).toBe(at(1, 16))
    provider = 'codex'
    reset = undefined
    expect((await h.get()).weekStart).toBe(MONDAY)
  })

  it('reads a session again only once its record has moved', async () => {
    let now = at(2, 12)
    outside('claude', 'c1', at(2, 10))
    outside('codex', 'x1', at(2, 10))
    const { readHistory, reads } = records({ 'claude:c1': [turn(at(2, 9), at(2, 10))], 'codex:x1': [turn(at(2, 9), at(2, 9, 30))] })
    const h = hours({ now: () => now, readHistory })

    expect((await h.get()).agentMs).toBe(90 * MIN)
    now = at(2, 13)
    expect((await h.get()).agentMs).toBe(90 * MIN)
    expect(reads.sort()).toEqual(['claude:c1', 'codex:x1'])

    touchOutside('c1', at(2, 12, 50))
    now = at(2, 14)
    await h.get()
    expect(reads.slice(2)).toEqual(['claude:c1'])
  })

  it('does not read a session again while its activity has not moved, even just after the last scan', async () => {
    let now = at(2, 12)
    // Active five minutes before the first scan.
    outside('claude', 'c1', at(2, 11, 55))
    const { readHistory, reads } = records({ 'claude:c1': [turn(at(2, 11), at(2, 11, 55))] })
    const h = hours({ now: () => now, readHistory })

    expect((await h.get()).agentMs).toBe(55 * MIN)
    now = at(2, 12, 5)
    expect((await h.get()).agentMs).toBe(55 * MIN)
    expect(reads).toEqual(['claude:c1'])

    touchOutside('c1', at(2, 12, 6))
    now = at(2, 12, 10)
    await h.get()
    expect(reads).toEqual(['claude:c1', 'claude:c1'])
  })

  it('answers the last result for 30 s while the schedule and week start hold, and works it out again after', async () => {
    let now = at(2, 12)
    let schedule = SCHEDULE
    let resetsAt: number | null = null
    outside('claude', 'c1', at(2, 10))
    const { readHistory } = records({ 'claude:c1': [turn(at(2, 9), at(2, 10))] })
    const h = hours({ now: () => now, readHistory, schedule: () => schedule, weeklyResetsAt: () => resetsAt })
    const first = await h.get()
    events(newRun(), ['turn.started', at(2, 11)], ['turn.completed', at(2, 11, 30)])

    now = at(2, 12) + HOURS_REUSE_MS - 1
    expect(HOURS_REUSE_MS).toBe(30_000)
    expect(await h.get()).toBe(first)
    // A schedule read anew but equal is the same schedule.
    schedule = { ...SCHEDULE, days: [...SCHEDULE.days] }
    expect(await h.get()).toBe(first)

    schedule = { ...SCHEDULE, end: '18:00' }
    const changed = await h.get()
    expect(changed).not.toBe(first)
    expect(changed.agentMs).toBe(90 * MIN)

    resetsAt = at(8, 0)
    const moved = await h.get()
    expect(moved.weekStart).toBe(at(1, 0))
    expect(moved).not.toBe(changed)

    now += HOURS_REUSE_MS
    expect(await h.get()).not.toBe(moved)
  })

  it('counts an open turn to now while its session is fresh and to its last activity after, without reading it again', async () => {
    let now = at(2, 11)
    outside('claude', 'c1', at(2, 10, 40))
    const { readHistory, reads } = records({ 'claude:c1': [turn(at(2, 10), null)] })
    const h = hours({ now: () => now, readHistory })

    expect((await h.get()).agentMs).toBe(HOUR)
    now = at(2, 11, 5)
    expect((await h.get()).agentMs).toBe(65 * MIN)
    // The record went quiet past the live window: the turn ends at its last write.
    now = at(2, 15)
    expect((await h.get()).agentMs).toBe(40 * MIN)
    expect(reads).toEqual(['claude:c1'])
  })

  it('reads a session whose activity the watcher recorded after a later scan', async () => {
    let now = at(2, 12)
    const { readHistory, reads } = records({ 'claude:late': [turn(at(2, 10), at(2, 11))] })
    const h = hours({ now: () => now, readHistory })
    await h.get()

    // Written at 11:00, an hour before that scan, but listed only now.
    outside('claude', 'late', at(2, 11))
    now = at(2, 13)
    expect((await h.get()).agentMs).toBe(HOUR)
    expect(reads).toEqual(['claude:late'])
  })

  it('still counts turns from before the week start when the week start moves earlier', async () => {
    let now = at(2, 12)
    let resetsAt: number | null = at(8, 16) // the week began Tuesday 16:00
    // Monday: one session already in the ledger, one never read yet.
    outside('claude', 'read', at(0, 10))
    upsertOutsideTurns(db, 'claude', 'read', [{ startedAt: at(0, 9), endedAt: at(0, 10) }])
    markTurnsRead(db, 'claude', 'read', at(0, 10))
    outside('claude', 'unread', at(0, 12))
    const { readHistory } = records({ 'claude:unread': [turn(at(0, 11), at(0, 12))] })
    const h = hours({ now: () => now, readHistory, weeklyResetsAt: () => resetsAt })

    expect((await h.get()).agentMs).toBe(0)
    // No usage read now: the week starts Monday.
    resetsAt = null
    now = at(2, 12, 1)
    const result = await h.get()
    expect(result.weekStart).toBe(MONDAY)
    expect(result.agentMs).toBe(2 * HOUR)
  })

  it('counts the open turn of a session no longer listed to its last read, not to now', async () => {
    upsertOutsideTurns(db, 'claude', 'gone', [{ startedAt: at(2, 9), endedAt: null }])
    markTurnsRead(db, 'claude', 'gone', at(2, 9, 30))

    expect((await hours({ now: () => at(2, 12) }).get()).agentMs).toBe(30 * MIN)
  })

  it('computes its own result for a call with another schedule or week start made while one runs', async () => {
    outside('claude', 'c1', at(2, 10))
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let open = 0
    let most = 0
    const readHistory = vi.fn(async () => {
      most = Math.max(most, ++open)
      await gate
      open--
      return { turns: [turn(at(2, 9), at(2, 10))] }
    })
    let schedule = SCHEDULE
    const h = hours({ now: () => at(2, 12), readHistory, schedule: () => schedule })

    const first = h.get()
    schedule = { ...SCHEDULE, end: '18:00' }
    const second = h.get()
    release()

    // Monday and Tuesday to 17:00 and Wednesday to noon, then the same to 18:00.
    expect((await first).humanMs).toBe(19 * HOUR)
    expect((await second).humanMs).toBe(21 * HOUR)
    expect((await second).agentMs).toBe(HOUR)
    // The second waited for the first: never two scans at once.
    expect(most).toBe(1)
  })

  it('runs one scan at a time: calls that arrive while one runs share it', async () => {
    outside('claude', 'c1', at(2, 10))
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const readHistory = vi.fn(async () => {
      await gate
      return { turns: [turn(at(2, 9), at(2, 10))] }
    })
    const h = hours({ now: () => at(2, 12), readHistory })

    const both = Promise.all([h.get(), h.get()])
    release()
    const [a, b] = await both

    expect(readHistory).toHaveBeenCalledTimes(1)
    expect(a).toEqual(b)
    expect(a.agentMs).toBe(HOUR)
  })

  it('counts an open turn that started nine days ago while its session is still active', async () => {
    const now = at(2, 12)
    outside('claude', 'long', now - MIN)
    upsertOutsideTurns(db, 'claude', 'long', [{ startedAt: now - 9 * 24 * HOUR, endedAt: null }])
    markTurnsRead(db, 'claude', 'long', now - MIN)

    // From the week's start (Monday) to now.
    expect((await hours({ now: () => now }).get()).agentMs).toBe(now - MONDAY)
  })

  it('still answers from the ledger and the events when the scan cannot write', async () => {
    events(newRun(), ['turn.started', at(2, 9)], ['turn.completed', at(2, 10)])
    upsertOutsideTurns(db, 'claude', 'kept', [{ startedAt: at(2, 8), endedAt: at(2, 8, 30) }])
    outside('claude', 'c1', at(2, 10))
    db.exec("CREATE TRIGGER no_writes BEFORE INSERT ON agent_turns BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    const { readHistory } = records({ 'claude:c1': [turn(at(2, 9), at(2, 9, 20))] })
    const log = vi.fn()

    const result = await createHours({ db, schedule: () => SCHEDULE, calendar: () => ({ provider: 'claude', resetsAt: null }), readHistory, now: () => at(2, 12), log }).get()

    expect(result.agentMs).toBe(90 * MIN)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('disk full'))
    expect(db.prepare('SELECT * FROM agent_turn_reads').all()).toEqual([])
  })

  it('never fails: with every record unreadable it still counts Orbit runs', async () => {
    events(newRun(), ['turn.started', at(2, 9)], ['turn.completed', at(2, 10)])
    outside('claude', 'c1', at(2, 10))
    const readHistory = vi.fn(async () => {
      throw new Error('no transcript')
    })

    await expect(hours({ now: () => at(2, 12), readHistory }).get()).resolves.toMatchObject({ agentMs: HOUR })
  })
})
