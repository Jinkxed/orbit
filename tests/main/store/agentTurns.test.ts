// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { scanOutsideTurns } from '../../../src/main/hours'
import { dbPath } from '../../../src/main/paths'
import {
  execution,
  recordWait,
  markTurnsRead,
  pruneAgentTurns,
  sessionsToScan,
  upsertOutsideTurns,
} from '../../../src/main/store/agentTurns'
import { openDb } from '../../../src/main/store/db'
import { claudeHeldOnly, setClaudeRunning, upsertExternalSession } from '../../../src/main/store/external'
import { createRun } from '../../../src/main/store/runs'
import { OUTSIDE_STALE_AFTER_MS, turnLive } from '../../../src/shared/status'
import type { Run, RunStatus } from '../../../src/shared/types'

const executionMs = (...args: Parameters<typeof execution>) => execution(...args).agentMs

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-agent-turns-'))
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
const DAY0 = Date.UTC(2026, 11, 2)
/** A time on the test day, in hours and minutes after its midnight (UTC). */
const at = (h: number, m = 0) => DAY0 + h * HOUR + m * MIN
const DAY = { from: at(0), to: at(24) }

const newRun = (opts: { status?: RunStatus; origin?: Run['origin']; nativeRef?: string; provider?: Run['provider'] } = {}) =>
  createRun(db, {
    instruction: 'Do it', provider: opts.provider ?? 'claude', model: 'claude-opus-5-5', effort: null,
    permissionProfile: 'auto', folder: '/tmp', status: opts.status ?? 'completed', origin: opts.origin ?? 'orbit', nativeRef: opts.nativeRef ?? null,
  }).id

/** Appends events of the given types at the given times (with any more payload fields), in order, to the run. */
function events(runId: string, ...list: [type: string, at: number, payload?: object][]): void {
  for (const [type, time, payload] of list) {
    const { n } = db.prepare('SELECT coalesce(max(seq), 0) + 1 AS n FROM events WHERE run_id = ?').get(runId) as { n: number }
    db.prepare('INSERT INTO events (run_id, seq, type, payload, at) VALUES (?, ?, ?, ?, ?)').run(runId, n, type, JSON.stringify({ type, ...payload }), time)
  }
}

/** A listed outside session last active at `activity`, filed as `runId` when given. */
function outside(nativeRef: string, runId: string | null = null, provider: Run['provider'] = 'claude', activity = at(0)): void {
  const { id } = upsertExternalSession(db, { provider, nativeRef, folder: '/tmp', title: null, firstMessage: 'Ask', lastActivityAt: activity })
  if (runId) db.prepare("UPDATE external_sessions SET state = 'filed', run_id = ? WHERE id = ?").run(runId, id)
}

const ledger = () => db.prepare('SELECT provider, native_ref, started_at, ended_at FROM agent_turns ORDER BY started_at').all()

it('matches the original wait calculation on randomized overlapping turns and sorts shared waits once', () => {
  let seed = 17
  const random = (n: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n
  const groups = new Map<string, { start: number; end: number }[]>()
  for (let i = 0; i < 10; i++) {
    const worker = 'codex:w' + i
    const spans: { start: number; end: number }[] = []
    groups.set(worker, spans)
    const waits = Array.from({ length: 100 }, (_, j) => {
      const start = random(10000)
      const end = j % 23 ? start + random(100) : null
      db.prepare('INSERT INTO agent_waits VALUES (?,?,?,?)').run(worker, 'wait' + j, start, end)
      return { start, end }
    })
    for (let j = 0; j < 100; j++) {
      const startedAt = random(10000)
      const endedAt = startedAt + random(600)
      const pauses = [{ start: startedAt + 10, end: startedAt + 25 }]
      upsertOutsideTurns(db, 'codex', 'w' + i, [{ startedAt, endedAt, turnKey: worker + '-' + j, timing: { pauses } }])
      // Original calculation: copy each worker's eligible waits into each turn, then split.
      let start = Math.max(1000, startedAt)
      const end = Math.min(9000, endedAt)
      const all = [...pauses, ...waits.filter((w) => w.start < 9000 && (w.end ?? 10000) > 1000 && (w.end !== null || w.start >= startedAt))]
      for (const pause of all.sort((a, b) => a.start - b.start)) {
        if (pause.start >= end) break
        if (pause.start > start) spans.push({ start, end: pause.start })
        start = Math.max(start, pause.end ?? end)
      }
      if (start < end) spans.push({ start, end })
    }
  }
  let total = 0
  for (const spans of groups.values()) {
    let through = -Infinity
    for (const { start, end } of spans.sort((a, b) => a.start - b.start)) {
      total += Math.max(0, end - Math.max(start, through))
      through = Math.max(through, end)
    }
  }
  const sort = vi.spyOn(Array.prototype, 'sort')
  let sorted: number
  try {
    expect(executionMs(db, 1000, 9000, 10000)).toBe(total)
    sorted = sort.mock.contexts.filter((list) => Array.isArray(list) && list.some((p) => p?.worker?.startsWith('codex:w'))).length
  } finally {
    sort.mockRestore()
  }
  expect(sorted).toBeLessThanOrEqual(10)
})

describe('upsertOutsideTurns', () => {
  it('stores each turn once by its start, and a later read moves its end', () => {
    upsertOutsideTurns(db, 'claude', 's1', [{ startedAt: at(9), endedAt: null }, { startedAt: at(10), endedAt: at(10, 5) }])
    upsertOutsideTurns(db, 'claude', 's1', [{ startedAt: at(9), endedAt: at(9, 20) }])

    expect(ledger()).toEqual([
      { provider: 'claude', native_ref: 's1', started_at: at(9), ended_at: at(9, 20) },
      { provider: 'claude', native_ref: 's1', started_at: at(10), ended_at: at(10, 5) },
    ])
  })

  it("stores a turn's provider identity, '' when the record gives none", () => {
    upsertOutsideTurns(db, 'codex', 's1', [{ startedAt: at(9), endedAt: at(9, 10), turnKey: 'turn-1' }, { startedAt: at(10), endedAt: null }])
    expect(db.prepare('SELECT turn_key FROM agent_turns ORDER BY started_at').all()).toEqual([{ turn_key: 'turn-1' }, { turn_key: '' }])
  })

  it('keeps apart two turns of one session that start in the same whole second, by their identity', () => {
    // Codex records starts in whole seconds: two turns of one thread can share one.
    upsertOutsideTurns(db, 'codex', 's1', [
      { startedAt: at(9), endedAt: at(9, 10), turnKey: 'turn-1' },
      { startedAt: at(9), endedAt: at(9, 20), turnKey: 'turn-2' },
    ])
    // Read again, each keeps its own row and takes its own new end.
    upsertOutsideTurns(db, 'codex', 's1', [{ startedAt: at(9), endedAt: at(9, 30), turnKey: 'turn-2' }])

    expect(db.prepare('SELECT turn_key, ended_at FROM agent_turns ORDER BY turn_key').all()).toEqual([
      { turn_key: 'turn-1', ended_at: at(9, 10) },
      { turn_key: 'turn-2', ended_at: at(9, 30) },
    ])
    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(30 * MIN)
  })

  it('keeps sessions apart: the same start in two sessions or providers is two turns', () => {
    upsertOutsideTurns(db, 'claude', 's1', [{ startedAt: at(9), endedAt: at(9, 10) }])
    upsertOutsideTurns(db, 'claude', 's2', [{ startedAt: at(9), endedAt: at(9, 10) }])
    upsertOutsideTurns(db, 'codex', 's1', [{ startedAt: at(9), endedAt: at(9, 10) }])

    expect(ledger()).toHaveLength(3)
  })
})

describe('Orbit execution', () => {
  it('ends a turn at the next completion, failure or turn start of its run', () => {
    const run = newRun()
    events(run, ['turn.started', at(10)], ['message', at(10, 10)], ['turn.completed', at(10, 30)], ['turn.started', at(11)], ['run.failed', at(11, 10)])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(40 * MIN)
  })

  it('ends a turn the next turn start follows with no completion at its last event before that start', () => {
    const run = newRun()
    events(run, ['turn.started', at(10)], ['tool.started', at(10, 10)], ['turn.started', at(10, 15)], ['turn.completed', at(10, 20)])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(15 * MIN)
  })

  it("counts a subagent's file write as its turn's work", () => {
    const run = newRun()
    events(run, ['turn.started', at(10)], ['tool.started', at(10, 5)], ['files.written', at(10, 12)], ['turn.started', at(10, 30)], ['turn.completed', at(10, 40)])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(22 * MIN)
  })

  it("counts a thought as its turn's work: a turn stopped while it thought ends at its last thought", () => {
    const run = newRun()
    events(run, ['turn.started', at(10)], ['tool.started', at(10, 5)], ['thought', at(10, 18), { text: 'Checking the layout' }], ['turn.started', at(10, 30)], ['turn.completed', at(10, 40)])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(18 * MIN + 10 * MIN)
  })

  it('ends an unfinished turn at its last work, not at messages imported later nor at a takeover', () => {
    // An Orbit run continued elsewhere, then taken back: its turn's last tool call was 40 minutes in, the other
    // session's answers were imported as messages after that, and Orbit's next turn started hours later.
    const run = newRun()
    events(
      run,
      ['turn.started', at(10)], ['tool.started', at(10, 20)], ['tool.started', at(10, 40)], ['message', at(10, 50)], ['message', at(11, 5)],
      ['external.driven', at(12, 59)], ['message', at(12, 59)], ['turn.started', at(13)], ['turn.completed', at(13, 10)],
    )

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(50 * MIN)
  })

  it('ends an unfinished turn at its last live answer or request, never at an answer imported from its record', () => {
    // Its last live work: an answer at 10:25 on one run, a request answered at 10:35 on the other.
    const answered = newRun({ status: 'interrupted' })
    events(
      answered,
      ['turn.started', at(10)], ['tool.started', at(10, 5)], ['message', at(10, 25), { role: 'assistant' }], ['message', at(10, 26), { role: 'user' }],
      ['message', at(12), { role: 'assistant', replayed: true }],
    )
    const asked = newRun({ status: 'interrupted' })
    events(asked, ['turn.started', at(10)], ['request.opened', at(10, 30)], ['request.closed', at(10, 35)])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(25 * MIN + 30 * MIN)
  })

  it('counts an unfinished turn with no event of its own as nothing', () => {
    const run = newRun()
    events(run, ['turn.started', at(10)], ['message', at(10, 30)], ['turn.started', at(11)], ['turn.completed', at(11, 10)])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(10 * MIN)
  })

  it('counts an open turn on an active run to now', () => {
    const run = newRun({ status: 'running' })
    events(run, ['turn.started', at(10)], ['tool.started', at(10, 5)])

    expect(executionMs(db, DAY.from, DAY.to, at(10, 25))).toBe(25 * MIN)
  })

  it('ends an open turn on a run that is no longer active at its last event that is not a message', () => {
    const run = newRun({ status: 'interrupted' })
    events(run, ['turn.started', at(10)], ['tool.started', at(10, 5)], ['message', at(10, 12)])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(5 * MIN)
  })

  it('counts an open turn with no event of its own on a run no longer active as nothing', () => {
    const run = newRun({ status: 'failed' })
    events(run, ['turn.started', at(10)], ['message', at(10, 12)])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(0)
  })

  it('clips a turn spanning the start or the end of the range', () => {
    const run = newRun()
    events(run, ['turn.started', at(-1)], ['turn.completed', at(1)], ['turn.started', at(23)], ['turn.completed', at(25)])

    expect(executionMs(db, DAY.from, DAY.to, at(26))).toBe(2 * HOUR)
  })

  it('leaves out turns wholly outside the range', () => {
    const run = newRun()
    events(run, ['turn.started', at(-3)], ['turn.completed', at(-2)], ['turn.started', at(25)], ['turn.completed', at(26)])

    expect(executionMs(db, DAY.from, DAY.to, at(27))).toBe(0)
  })

  it('adds simultaneous side sessions and counts only the time their parent is working', () => {
    const parent = newRun({ nativeRef: 'leader' })
    events(parent, ['turn.started', at(9)], ['turn.completed', at(10)])
    for (const nativeRef of ['one', 'two']) {
      const child = newRun({ nativeRef, provider: 'codex' })
      db.prepare("UPDATE runs SET parent_ref='claude:leader' WHERE id=?").run(child)
      events(child, ['turn.started', at(9), { turnId: nativeRef }], ['turn.completed', at(10)])
      upsertOutsideTurns(db, 'codex', nativeRef, [{ startedAt: at(9), endedAt: at(10), turnKey: nativeRef }])
    }
    expect(executionMs(db, at(9), at(10), at(11))).toBe(3 * HOUR)
    recordWait(db, 'claude:leader', 'side', true, at(9, 30))
    recordWait(db, 'claude:leader', 'side', false, at(10))
    expect(executionMs(db, at(9), at(10), at(11))).toBe(150 * MIN)
    expect(executionMs(db, at(9, 30), at(10), at(11))).toBe(HOUR)
  })

  it('adds parallel runs up', () => {
    for (const run of [newRun(), newRun({ provider: 'codex' })]) events(run, ['turn.started', at(10)], ['turn.completed', at(11)])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(2 * HOUR)
  })

  it("ends a turn whose end a reattach replayed at the provider's completion time, not when Orbit stored it", () => {
    // A Codex turn that finished at 10:20 while Orbit was closed; Orbit relaunched at 18:00 and replayed its end.
    const run = newRun({ provider: 'codex' })
    events(run, ['turn.started', at(10)], ['turn.completed', at(18), { completedAt: new Date(at(10, 20)).toISOString() }])
    const failed = newRun({ provider: 'codex' })
    events(failed, ['turn.started', at(11)], ['run.failed', at(18), { message: 'boom', completedAt: new Date(at(11, 5)).toISOString() }])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(25 * MIN)
  })

  it("starts a turn whose start a reattach replayed at the provider's start time, not when Orbit stored it", () => {
    // A Codex turn that ran 10:00 to 10:40 while Orbit was closed; Orbit relaunched at 11:00 and replayed it.
    const run = newRun({ provider: 'codex' })
    events(
      run,
      ['turn.started', at(11), { turnId: 't1', startedAt: new Date(at(10)).toISOString(), replayed: true }],
      ['turn.completed', at(11), { completedAt: new Date(at(10, 40)).toISOString(), replayed: true }],
    )

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(40 * MIN)
    // The closing read runs after the week ended, once the launch has replayed the start and the end.
    expect(executionMs(db, DAY.from, at(10, 30), at(23))).toBe(30 * MIN)
    // Stored after the range starts, it still counts only its part inside the range.
    expect(executionMs(db, at(10, 30), DAY.to, at(23))).toBe(10 * MIN)
  })

  it('starts a replayed turn with no start time of its own when Orbit stored it', () => {
    // Running when Orbit relaunched at 11:00, its start unknown: only what Orbit then saw live counts.
    const run = newRun({ provider: 'codex', status: 'running' })
    events(run, ['turn.started', at(11), { turnId: 't1', replayed: true }], ['tool.started', at(11, 5)])

    expect(executionMs(db, DAY.from, DAY.to, at(11, 30))).toBe(30 * MIN)
  })

  it('reads a run from its last turn started before the range, as the earlier turns all ended before it', () => {
    const run = newRun()
    events(
      run,
      ['turn.started', at(-30)], ['turn.completed', at(-29)],
      ['turn.started', at(-5)], ['tool.started', at(-4)],
      ['turn.started', at(-1)], ['turn.completed', at(1)],
      ['turn.started', at(2)], ['turn.completed', at(2, 30)],
    )

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(HOUR + 30 * MIN)
  })

  it('ends a turn whose replayed end carries no completion time at its last work before that end', () => {
    // A Claude turn its keeper finished while Orbit was closed: its result replayed at 08:00 the next morning.
    const run = newRun()
    events(run, ['turn.started', at(22)], ['tool.started', at(22, 4)], ['message', at(32)], ['turn.completed', at(32), { replayed: true }])
    // One with no work of its own before its replayed end counts nothing.
    const quiet = newRun()
    events(quiet, ['turn.started', at(21)], ['message', at(32)], ['run.failed', at(32), { message: 'boom', replayed: true }])

    expect(executionMs(db, at(0), at(48), at(40))).toBe(4 * MIN)
  })

  it('ends a turn whose replayed end carries no completion time at its last live work, never at work replayed with it', () => {
    // The keeper's buffered tool call and result both reached Orbit at its relaunch at 08:00: neither says when it happened.
    const run = newRun()
    events(run, ['turn.started', at(22)], ['tool.started', at(22, 4)], ['tool.started', at(32), { replayed: true }], ['turn.completed', at(32), { replayed: true }])

    expect(executionMs(db, at(0), at(48), at(40))).toBe(4 * MIN)
  })

  it("never ends a turn at an older keeper generation's work, which a launch stores marked historical", () => {
    // Orbit quit mid-turn after work at 22:04; at its 08:00 relaunch it stored an older generation's tool call.
    const run = newRun({ status: 'interrupted' })
    events(run, ['turn.started', at(22)], ['tool.started', at(22, 4)], ['tool.started', at(32), { historical: true, replayed: true }])

    expect(executionMs(db, at(0), at(48), at(40))).toBe(4 * MIN)
  })

  it("does not take a restart's notes on a run (its record's state, an uncertain delivery) for its turn's work", () => {
    // Orbit quit mid-turn at about 10:05 and relaunched at 18:00, finding the record missing and the send unconfirmed.
    const run = newRun({ status: 'interrupted' })
    events(
      run,
      ['turn.started', at(10)], ['tool.started', at(10, 5)],
      ['recovery.record', at(18), { record: 'missing' }], ['delivery.uncertain', at(18), { text: 'Do it' }], ['delivery.resolved', at(18, 30)],
    )

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(5 * MIN)
  })

  it('is zero with no runs', () => {
    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(0)
  })
})

describe('combined execution', () => {
  it('keeps the full turn and its wait across duplicate live starts 1.864 seconds apart', () => {
    const run = newRun({ provider: 'codex', nativeRef: 's' })
    const id = { turnId: 'same' }
    events(run, ['turn.started', at(9), id], ['request.opened', at(9) + 1000, { providerRequestId: 'q' }],
      ['turn.started', at(9) + 1864, id], ['request.closed', at(9, 20), { providerRequestId: 'q' }],
      ['turn.completed', at(10)])
    expect(execution(db, at(8), at(11), at(11))).toEqual({ agentMs: 40 * MIN + 1000, partial: false })
    // A reporting boundary after the duplicate must still see the earlier request.
    expect(executionMs(db, at(9, 10), at(11), at(11))).toBe(40 * MIN)
  })

  it('counts a provider start 1.864 seconds later and its fork once without restoring concurrent waits', () => {
    const run = newRun({ nativeRef: 'parent' })
    events(run, ['turn.started', at(9)], ['request.opened', at(9, 10), { providerRequestId: 'a', kind: 'approval' }],
      ['request.opened', at(9, 15), { providerRequestId: 'q', kind: 'question' }],
      ['request.closed', at(9, 20), { providerRequestId: 'a' }], ['request.closed', at(9, 40), { providerRequestId: 'q' }],
      ['turn.completed', at(10)])
    for (const ref of ['fork', 'parent']) {
      upsertOutsideTurns(db, 'claude', ref, [{ startedAt: at(9) + 1864, endedAt: at(10), turnKey: 'same' }])
    }
    expect(executionMs(db, at(9), at(10), at(11))).toBe(30 * MIN)
    const child = newRun({ nativeRef: 'child', provider: 'gemini' })
    db.prepare("UPDATE runs SET parent_ref='claude:parent' WHERE id=?").run(child)
    events(child, ['turn.started', at(9, 5)], ['request.opened', at(9, 25)], ['turn.completed', at(10)])
    outside('grandchild', null, 'gemini')
    db.prepare("UPDATE external_sessions SET parent_ref='child' WHERE native_ref='grandchild'").run()
    // Independent sessions on the same provider with identical timestamps still add.
    for (const ref of ['grandchild', 'other']) {
      upsertOutsideTurns(db, 'gemini', ref, [{ startedAt: at(9, 20), endedAt: at(9, 30) }])
    }
    // Parent 30 + child 20 + grandchild 10 + unrelated session 10.
    expect(executionMs(db, at(9), at(10), at(11))).toBe(70 * MIN)
  })

  it('keeps an original approval when a fork was read first, with independent work after the fork', () => {
    for (const ref of ['copy', 'original']) {
      upsertOutsideTurns(db, 'claude', ref, [
        { startedAt: at(9), endedAt: at(10), turnKey: 'prior' },
        { startedAt: at(11), endedAt: at(12), turnKey: ref },
      ])
    }
    recordWait(db, 'claude:original', 'approval', true, at(9, 20))
    recordWait(db, 'claude:original', 'approval', false, at(9, 50))
    expect(executionMs(db, at(8), at(13), at(13))).toBe(150 * MIN)
  })

  it('clips a hook wait at the boundary and keeps it after the provider closes its turn', () => {
    upsertOutsideTurns(db, 'codex', 's', [{ startedAt: at(-1), endedAt: at(1) }])
    recordWait(db, 'codex:s', 'approval', true, at(-1, 30))
    pruneAgentTurns(db, at(0))
    recordWait(db, 'codex:s', 'approval', true, at(0, 5))
    expect(executionMs(db, at(0), at(0, 15), at(0, 15))).toBe(0)
    recordWait(db, 'codex:s', 'approval', false, at(0, 20))
    expect(executionMs(db, at(0), at(2), at(2))).toBe(40 * MIN)
  })

  it('cuts off an abandoned run at its last work when stopped overnight or left open', () => {
    for (const status of ['running', 'interrupted', 'failed'] as const) {
      const id = newRun({ status })
      events(id, ['turn.started', at(22)], ['thought', at(22, 5)])
      if (status === 'failed') events(id, ['run.failed', at(32)])
    }
    expect(execution(db, at(0), at(33), at(33))).toEqual({ agentMs: 15 * MIN, partial: true })
  })


  it('leaves out only the outside turns Orbit drove, so turns run elsewhere after Orbit handed the session back count again', () => {
    const run = newRun({ origin: 'external', nativeRef: 's1' })
    outside('s1', run)
    upsertOutsideTurns(db, 'claude', 's1', [
      { startedAt: at(9), endedAt: at(9, 20) },
      // Orbit's own turn, as the record shows it a moment after Orbit started it.
      { startedAt: at(12) + 400, endedAt: at(12, 30) },
      // Continued in a terminal after Orbit handed it back (markContinuedElsewhere).
      { startedAt: at(14), endedAt: at(14, 30) },
    ])
    events(run, ['external.driven', at(11)], ['turn.started', at(12)], ['turn.completed', at(12, 30)])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(80 * MIN)
  })

  it('leaves out an outside turn starting exactly at a takeover, and one whose end crosses the first turn Orbit drove', () => {
    const run = newRun({ origin: 'external', nativeRef: 's1' })
    outside('s1', run)
    upsertOutsideTurns(db, 'claude', 's1', [
      { startedAt: at(10, 30), endedAt: at(11, 10) },
      { startedAt: at(12), endedAt: at(12, 20) },
    ])
    events(run, ['external.driven', at(11)], ['turn.started', at(11)], ['turn.completed', at(11, 10)], ['turn.started', at(12)], ['turn.completed', at(12, 20)])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(30 * MIN)
  })

  it('counts a turn replayed after the reporting period only from its Orbit run', () => {
    const run = newRun({ nativeRef: 's1' })
    upsertOutsideTurns(db, 'claude', 's1', [{ startedAt: at(10), endedAt: at(11) }])
    events(
      run,
      ['turn.started', at(25), { startedAt: new Date(at(10)).toISOString(), replayed: true }],
      ['turn.completed', at(25), { completedAt: new Date(at(11)).toISOString(), replayed: true }],
    )
    expect(executionMs(db, DAY.from, DAY.to, at(25))).toBe(HOUR)
  })

  it("leaves out a Codex turn its record starts in the whole second before Orbit's turn start", () => {
    const run = newRun({ origin: 'external', nativeRef: 'x1', provider: 'codex' })
    outside('x1', run, 'codex')
    upsertOutsideTurns(db, 'codex', 'x1', [{ startedAt: at(12), endedAt: at(12, 10) }])
    events(run, ['external.driven', at(12) + 650], ['turn.started', at(12) + 700], ['turn.completed', at(12, 10)])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(10 * MIN - 700)
  })

  it('counts the turns of a run Orbit started only where Orbit did not drive them', () => {
    const run = newRun({ origin: 'orbit', nativeRef: 's1' })
    outside('s1', run)
    upsertOutsideTurns(db, 'claude', 's1', [{ startedAt: at(9), endedAt: at(10) }, { startedAt: at(11), endedAt: at(11, 30) }])
    events(run, ['turn.started', at(9)], ['turn.completed', at(10)])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(90 * MIN)
  })

  it('leaves out the turns Orbit drove of an unfiled row that names a run Orbit started', () => {
    const run = newRun({ origin: 'orbit', nativeRef: 's1', provider: 'codex' })
    outside('s1', null, 'codex')
    upsertOutsideTurns(db, 'codex', 's1', [{ startedAt: at(9), endedAt: at(10) }])
    events(run, ['turn.started', at(9)], ['turn.completed', at(10)])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(HOUR)
  })

  it("counts once the turns a fork copied from its parent, by the provider's turn identity the copies share", () => {
    upsertOutsideTurns(db, 'codex', 'parent', [{ startedAt: at(9), endedAt: at(9, 30), turnKey: 't1' }, { startedAt: at(10), endedAt: at(10, 30), turnKey: 't2' }])
    // The fork copied both, then ran one of its own.
    upsertOutsideTurns(db, 'codex', 'fork', [
      { startedAt: at(9), endedAt: at(9, 30), turnKey: 't1' },
      { startedAt: at(10), endedAt: at(10, 30), turnKey: 't2' },
      { startedAt: at(11), endedAt: at(11, 20), turnKey: 't3' },
    ])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(80 * MIN)
  })

  it('counts turns of unrelated sessions with identical times each on their own, keyed or not', () => {
    upsertOutsideTurns(db, 'codex', 'a', [{ startedAt: at(9), endedAt: at(9, 30), turnKey: 'ta' }])
    upsertOutsideTurns(db, 'codex', 'b', [{ startedAt: at(9), endedAt: at(9, 30), turnKey: 'tb' }])
    // Turns with no identity are never merged, closed or open.
    upsertOutsideTurns(db, 'claude', 'c', [{ startedAt: at(12), endedAt: at(12, 10) }])
    upsertOutsideTurns(db, 'claude', 'd', [{ startedAt: at(12), endedAt: at(12, 10) }])
    upsertOutsideTurns(db, 'codex', 'e', [{ startedAt: at(22), endedAt: null }])
    upsertOutsideTurns(db, 'codex', 'f', [{ startedAt: at(22), endedAt: null }])
    markTurnsRead(db, 'codex', 'e', at(22, 50))
    markTurnsRead(db, 'codex', 'f', at(22, 50))

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(60 * MIN + 20 * MIN + 2 * HOUR)
  })

  it('drops every copy of a turn Orbit drove, and only those: an unrelated turn with the same times still counts', () => {
    const run = newRun({ origin: 'orbit', nativeRef: 'parent', provider: 'codex' })
    events(run, ['turn.started', at(9)], ['turn.completed', at(9, 30)])
    upsertOutsideTurns(db, 'codex', 'parent', [{ startedAt: at(9), endedAt: at(9, 30), turnKey: 't1' }])
    upsertOutsideTurns(db, 'codex', 'fork', [{ startedAt: at(9), endedAt: at(9, 30), turnKey: 't1' }])
    upsertOutsideTurns(db, 'codex', 'other', [{ startedAt: at(9), endedAt: at(9, 30), turnKey: 't9' }])
    // A keyless turn with the same times, in a session Orbit never drove.
    upsertOutsideTurns(db, 'codex', 'plain', [{ startedAt: at(9), endedAt: at(9, 30) }])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(90 * MIN)
  })

  it('counts a session not filed, and one no longer listed', () => {
    outside('s1', null, 'codex')
    upsertOutsideTurns(db, 'codex', 's1', [{ startedAt: at(9), endedAt: at(9, 30) }])
    upsertOutsideTurns(db, 'claude', 'gone', [{ startedAt: at(10), endedAt: at(10, 15) }])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(45 * MIN)
  })

  it('counts an open turn to now while its session is fresh, and clips turns to the range', () => {
    upsertOutsideTurns(db, 'claude', 's1', [
      { startedAt: at(-1), endedAt: at(0, 30) },
      { startedAt: at(-3), endedAt: at(-2) },
      { startedAt: at(22), endedAt: null },
    ])
    markTurnsRead(db, 'claude', 's1', at(22, 50))

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(30 * MIN + HOUR)
    markTurnsRead(db, 'claude', 's1', at(25, 50))
    expect(executionMs(db, DAY.from, DAY.to, at(26))).toBe(30 * MIN + 2 * HOUR)
  })

  it('ends an open turn no later than the start of the next turn of its session', () => {
    // Read open, then its prompt fell out of Claude's read window: later reads list only the turns after it, so its
    // row is never closed.
    upsertOutsideTurns(db, 'claude', 's1', [{ startedAt: at(9), endedAt: null }])
    upsertOutsideTurns(db, 'claude', 's1', [{ startedAt: at(10), endedAt: at(10, 30) }, { startedAt: at(22), endedAt: null }])
    markTurnsRead(db, 'claude', 's1', at(22, 50))
    // Another session's later turn is no bound on it: open, last active at 9:20, it counts to then.
    upsertOutsideTurns(db, 'claude', 's2', [{ startedAt: at(9), endedAt: null }])
    markTurnsRead(db, 'claude', 's2', at(9, 20))
    upsertOutsideTurns(db, 'claude', 's3', [{ startedAt: at(9, 5), endedAt: at(9, 6) }])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(HOUR + 30 * MIN + HOUR + 20 * MIN + MIN)
  })

  it('ends an open turn at its session\'s last known activity once that is OUTSIDE_STALE_AFTER_MS old', () => {
    // Read last at 9:30, then its listing went (archived or dismissed): the read mark is all that is known.
    upsertOutsideTurns(db, 'claude', 'marked', [{ startedAt: at(9), endedAt: null }])
    markTurnsRead(db, 'claude', 'marked', at(9, 30))
    // Listed, last active 10:10, its record never read since.
    outside('listed', null, 'claude', at(10, 10))
    upsertOutsideTurns(db, 'claude', 'listed', [{ startedAt: at(10), endedAt: null }])
    // Neither: it ends where it started.
    upsertOutsideTurns(db, 'claude', 'unknown', [{ startedAt: at(11), endedAt: null }])

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(30 * MIN + 10 * MIN)
    // The newer of the read mark and the listing counts.
    markTurnsRead(db, 'claude', 'listed', at(10, 5))
    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(30 * MIN + 10 * MIN)
    // Fresh until OUTSIDE_STALE_AFTER_MS after that activity, then ended at it.
    expect(executionMs(db, DAY.from, DAY.to, at(9, 30) + OUTSIDE_STALE_AFTER_MS - 1)).toBe(
      at(9, 30) + OUTSIDE_STALE_AFTER_MS - 1 - at(9),
    )
  })

  it('stops at the last activity even when a process holds the session overnight', () => {
    // One long command: the record last written at 9:10, the process still holding the session at 23:00.
    outside('long', null, 'claude', at(9, 10))
    upsertOutsideTurns(db, 'claude', 'long', [{ startedAt: at(9), endedAt: null }])
    setClaudeRunning(db, ['long'], true)

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(10 * MIN)
  })

  it('ends an open Claude turn at its last activity once its process is known gone, however fresh that activity is', () => {
    outside('died', null, 'claude', at(9, 10))
    upsertOutsideTurns(db, 'claude', 'died', [{ startedAt: at(9), endedAt: null }])
    setClaudeRunning(db, ['died'], false)

    expect(executionMs(db, DAY.from, DAY.to, at(9, 15))).toBe(10 * MIN)
  })

  it('keeps the freshness rule for an open turn whose process is unknown, and bounds a held one by its next turn', () => {
    outside('unknown', null, 'claude', at(9, 10))
    upsertOutsideTurns(db, 'claude', 'unknown', [{ startedAt: at(9), endedAt: null }])
    setClaudeRunning(db, ['unknown'], null)
    expect(executionMs(db, DAY.from, DAY.to, at(9, 15))).toBe(15 * MIN)

    // Held, read open, then a later turn: the first still ends where the next starts.
    outside('held', null, 'claude', at(12, 30))
    upsertOutsideTurns(db, 'claude', 'held', [{ startedAt: at(11), endedAt: null }, { startedAt: at(12), endedAt: at(12, 30) }])
    setClaudeRunning(db, ['held'], true)
    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(10 * MIN + HOUR + 30 * MIN)
  })

  it("requires both freshness and liveness for an open turn", () => {
    for (const [i, running] of ([true, false, null] as const).entries()) {
      for (const [j, quiet] of [MIN, OUTSIDE_STALE_AFTER_MS].entries()) {
        db.prepare('DELETE FROM agent_turns').run()
        const ref = `s${i}${j}`
        outside(ref, null, 'claude', at(9, 10))
        upsertOutsideTurns(db, 'claude', ref, [{ startedAt: at(9), endedAt: null }])
        setClaudeRunning(db, [ref], running)
        const now = at(9, 10) + quiet
        const live = quiet < OUTSIDE_STALE_AFTER_MS && turnLive(running, new Date(at(9, 10)).toISOString(), now)
        expect(executionMs(db, DAY.from, DAY.to, now), `${String(running)}, quiet ${quiet}`).toBe((live ? now : at(9, 10)) - at(9))
      }
    }
  })

  it("stops counting a held turn to now once a launch's first registry read no longer shows its process", () => {
    // Held when Orbit last ran; the process exited while Orbit was closed.
    outside('s1', null, 'claude', at(9, 10))
    upsertOutsideTurns(db, 'claude', 's1', [{ startedAt: at(9), endedAt: null }])
    setClaudeRunning(db, ['s1'], true)
    claudeHeldOnly(db, new Set())

    expect(executionMs(db, DAY.from, DAY.to, at(23))).toBe(10 * MIN)
  })
})

describe('pruneAgentTurns', () => {
  it('drops turns that ended before the horizon, open turns whose session was last active before it and no live process holds, and older read marks', () => {
    upsertOutsideTurns(db, 'claude', 's1', [
      { startedAt: at(1), endedAt: at(2) },
      { startedAt: at(3), endedAt: at(5) },
      { startedAt: at(6), endedAt: null },
    ])
    upsertOutsideTurns(db, 'claude', 's2', [{ startedAt: at(4), endedAt: null }])
    markTurnsRead(db, 'claude', 's1', at(6))
    markTurnsRead(db, 'claude', 's2', at(3))
    // Open, read before the horizon, but listed as active after it: it stays.
    outside('s3', null, 'claude', at(5))
    upsertOutsideTurns(db, 'claude', 's3', [{ startedAt: at(2), endedAt: null }])
    markTurnsRead(db, 'claude', 's3', at(2, 30))
    // Open, last active before the horizon, but a live process still holds it: it still counts to now, so it stays.
    outside('s4', null, 'claude', at(1, 30))
    upsertOutsideTurns(db, 'claude', 's4', [{ startedAt: at(1), endedAt: null }])
    setClaudeRunning(db, ['s4'], true)

    pruneAgentTurns(db, at(4, 30))

    expect(ledger()).toEqual([
      { provider: 'claude', native_ref: 's4', started_at: at(1), ended_at: null },
      { provider: 'claude', native_ref: 's3', started_at: at(2), ended_at: null },
      { provider: 'claude', native_ref: 's1', started_at: at(3), ended_at: at(5) },
      // s2's open turn went: its session was last active at its start, 4:00 (newer than its read mark), before the horizon.
      { provider: 'claude', native_ref: 's1', started_at: at(6), ended_at: null },
    ])
    expect(db.prepare('SELECT native_ref FROM agent_turn_reads').all()).toEqual([{ native_ref: 's1' }])
  })
})

describe('sessionsToScan', () => {
  it('lists sessions active within the horizon whose activity is past their read mark, or that have none', () => {
    outside('new', null, 'claude', at(10))
    outside('moved', null, 'codex', at(11))
    outside('same', null, 'claude', at(12))
    outside('old', null, 'claude', at(1))
    outside('gemini', null, 'gemini', at(10))
    markTurnsRead(db, 'codex', 'moved', at(9))
    markTurnsRead(db, 'claude', 'same', at(12))

    const names = sessionsToScan(db, at(2)).map((s) => s.nativeRef).sort()

    // Activity well before the last scan still counts once it is past the mark: the watcher may record it late.
    expect(names).toEqual(['moved', 'new'])
  })

  it('lists the session of a run Orbit started, whose turns may have run elsewhere', () => {
    const run = newRun({ origin: 'orbit', nativeRef: 's1' })
    outside('s1', run, 'claude', at(10))

    expect(sessionsToScan(db, at(2)).map((s) => s.nativeRef)).toEqual(['s1'])
  })

  it("lists the session of a run Orbit started that has no listing, once the run's last event moves past its read mark", () => {
    // Continued in a terminal: the watcher lists no session Orbit runs, and what it said lands as imported events.
    const run = newRun({ origin: 'orbit', nativeRef: 's1', provider: 'codex' })
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(at(12), run)
    markTurnsRead(db, 'codex', 's1', at(10))

    expect(sessionsToScan(db, at(2))).toEqual([{ provider: 'codex', nativeRef: 's1', activity: at(12), mark: at(12) }])
    markTurnsRead(db, 'codex', 's1', at(12))
    expect(sessionsToScan(db, at(2))).toEqual([])
    // Not before the horizon, even while it runs, and once for a session listed too, at its newer activity.
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(at(13), run)
    expect(sessionsToScan(db, at(14))).toEqual([])
    db.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(run)
    expect(sessionsToScan(db, at(2))).toHaveLength(1)
    db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(run)
    outside('s1', null, 'codex', at(14))
    expect(sessionsToScan(db, at(2))).toEqual([{ provider: 'codex', nativeRef: 's1', activity: at(14), mark: at(14) }])
  })

  it('includes active runs to observe child work during waits', () => {
    const filed = newRun({ status: 'running', origin: 'external', nativeRef: 'filed' })
    outside('filed', filed, 'claude', at(10))
    // An unfiled listing of a session a running Orbit run started.
    const started = newRun({ status: 'starting', origin: 'orbit', nativeRef: 'started', provider: 'codex' })
    outside('started', null, 'codex', at(10))
    markTurnsRead(db, 'codex', 'started', at(9))
    outside('idle', null, 'claude', at(10))

    expect(sessionsToScan(db, at(2)).map((s) => s.nativeRef).sort()).toEqual(['filed', 'idle', 'started'])
    expect(db.prepare("SELECT activity FROM agent_turn_reads WHERE native_ref = 'started'").get()).toEqual({ activity: at(9) })

    db.prepare("UPDATE runs SET status = 'idle' WHERE id IN (?, ?)").run(filed, started)
    expect(sessionsToScan(db, at(2)).map((s) => s.nativeRef).sort()).toEqual(['filed', 'idle', 'started'])
  })

  it('does not list a session again for an open turn while its activity holds', () => {
    outside('s1', null, 'claude', at(10))
    upsertOutsideTurns(db, 'claude', 's1', [{ startedAt: at(9), endedAt: null }])
    markTurnsRead(db, 'claude', 's1', at(10))

    expect(sessionsToScan(db, at(2))).toEqual([])
  })
})

describe('hours scan candidates', () => {
  const jobs = (time: number) => JSON.stringify([{ activity: { at: new Date(time).toISOString() } }])
  const updateJobs = (ref: string, time: number) => db.prepare("UPDATE external_sessions SET background_job_list = ? WHERE native_ref = ?").run(jobs(time), ref)
  const totalChanges = () => Number(db.prepare('SELECT total_changes() AS n').get()!.n)

  it('groups only indexed recent rows as both historical sources grow, and seeks at the horizon boundary', () => {
    outside('edge', null, 'claude', at(10))
    outside('job-edge', null, 'codex', at(2))
    updateJobs('job-edge', at(10))
    const native = newRun({ nativeRef: 'edge', provider: 'codex' })
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(at(10), native)

    const prepare = vi.spyOn(db, 'prepare')
    const first = sessionsToScan(db, at(10))
    const sql = prepare.mock.calls.find(([query]) => query.startsWith('WITH recent AS'))![0]
    prepare.mockRestore()
    expect(first).toEqual([
      { provider: 'claude', nativeRef: 'edge', activity: at(10), mark: at(10) },
      { provider: 'codex', nativeRef: 'edge', activity: at(10), mark: at(10) },
      { provider: 'codex', nativeRef: 'job-edge', activity: at(2), mark: at(10) },
    ])
    expect(sessionsToScan(db, at(10) + 1)).toEqual([])
    let grouped = 0
    db.function('count_hours_candidate', value => { grouped++; return value })
    const counted = db.prepare(sql.replace('max(run_at)', 'max(count_hours_candidate(run_at))'))
    expect(counted.all(at(10))).toEqual(first)
    expect(grouped).toBe(3)

    db.exec(`BEGIN;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
      INSERT INTO external_sessions(id,provider,native_ref,first_message,last_activity_at,created_at)
        SELECT 'old-list-' || i,'codex','old-ref-' || i,'Ask',1,1 FROM n;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
      INSERT INTO runs(id,instruction,provider,native_ref,status,last_event_at)
        SELECT 'old-run-' || i,'Ask','codex','old-ref-' || i,'idle',1 FROM n;
      COMMIT;
      ANALYZE;`)
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(at(10)).map(row => row.detail).join('\n')
    expect(plan).toMatch(/SEARCH es USING INDEX idx_hours_external_mark \(<expr>>\?\)/)
    expect(plan).toMatch(/SEARCH runs USING COVERING INDEX idx_hours_run_event \(last_event_at>\?\)/)
    expect(plan).toMatch(/SEARCH es USING INDEX sqlite_autoindex_external_sessions_2 \(provider=\? AND native_ref=\?\)/)
    grouped = 0
    expect(counted.all(at(10))).toEqual(first)
    expect(grouped).toBe(3)
    for (const s of first) markTurnsRead(db, s.provider, s.nativeRef, s.mark, false, at(10), s.activity)
    grouped = 0
    const before = totalChanges()
    expect(counted.all(at(10))).toEqual([])
    expect(totalChanges()).toBe(before)
    expect(grouped).toBe(3)
    // Only an expanded horizon needs to group the historical data.
    expect(sessionsToScan(db, 1)).toHaveLength(20_003)
  })

  it('reads child movement and late parent events once each without advancing the record clock', async () => {
    outside('parent', null, 'codex', at(2))
    const history = vi.fn(async () => ({ turns: [] }))
    const scan = () => scanOutsideTurns({ db, readHistory: history, now: at(22) })
    const times = () => db.prepare(`SELECT activity, m.record_activity_at AS readRecord, es.record_activity_at AS record
      FROM agent_turn_reads m JOIN external_sessions es USING (provider, native_ref)`).get()

    db.prepare('UPDATE external_sessions SET record_activity_at = ? WHERE native_ref = ?').run(at(3), 'parent')
    await scan()
    expect(times()).toEqual({ activity: at(3), readRecord: at(3), record: at(3) })
    const before = totalChanges()
    updateJobs('parent', at(14))
    expect(totalChanges() - before).toBe(2)
    await scan()
    await scan()
    expect(history).toHaveBeenCalledTimes(2)
    expect(times()).toEqual({ activity: at(14), readRecord: at(3), record: at(3) })

    db.prepare('UPDATE external_sessions SET record_activity_at = ? WHERE native_ref = ?').run(at(4), 'parent')
    await scan()
    await scan()
    expect(history).toHaveBeenCalledTimes(3)
    expect(times()).toEqual({ activity: at(14), readRecord: at(4), record: at(4) })
    expect(sessionsToScan(db, at(14))).toEqual([])
    expect(sessionsToScan(db, at(14) + 1)).toEqual([])

    updateJobs('parent', at(15))
    db.prepare('UPDATE external_sessions SET desktop_running = 0 WHERE native_ref = ?').run('parent')
    expect(sessionsToScan(db, at(14))).toEqual([])
    db.prepare('UPDATE external_sessions SET driven_at = ? WHERE native_ref = ?').run(at(2), 'parent')
    expect(sessionsToScan(db, at(14))).toEqual([{ provider: 'codex', nativeRef: 'parent', activity: at(4), mark: at(15) }])
  })

  it('matches full historical selection with overlapping provider refs, partial reads and horizon changes', () => {
    type Candidate = { provider: Run['provider']; nativeRef: string; activity: number; mark: number }
    const listings: Candidate[] = []
    const runs: Omit<Candidate, 'mark'>[] = []
    const marks = new Map<string, { mark: number; parent: number; since: number }>()
    const key = ({ provider, nativeRef }: Pick<Candidate, 'provider' | 'nativeRef'>) => `${provider}:${nativeRef}`
    for (const provider of ['claude', 'codex', 'gemini'] as const) {
      for (let i = 0; i < 12; i++) {
        const nativeRef = 'overlap-' + i
        if (i % 6 !== 0) {
          const activity = at(i)
          const jobAt = at((3 * i) % 17)
          const gone = i % 4 === 0
          outside(nativeRef, null, provider, activity)
          db.prepare(`UPDATE external_sessions SET background_job_list = ?, desktop_running = ?
            WHERE provider = ? AND native_ref = ?`).run(jobs(jobAt), gone ? 0 : 1, provider, nativeRef)
          listings.push({ provider, nativeRef, activity, mark: Math.max(activity, gone ? 0 : jobAt) })
        }
        for (let j = 0; j < i % 3; j++) {
          const activity = at((i * 2 + j) % 15)
          const run = newRun({ nativeRef, provider, origin: 'external' })
          db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(activity, run)
          runs.push({ provider, nativeRef, activity })
        }
        if (i % 3 !== 0) {
          const parent = at(i - 1)
          const mark = Math.max(parent, at((2 * i) % 17))
          const since = at(i % 5)
          markTurnsRead(db, provider, nativeRef, mark, i % 2 === 0, since, parent)
          marks.set(key({ provider, nativeRef }), { parent, mark, since })
        }
      }
    }

    const ordered = (rows: Candidate[]) => rows.sort((a, b) => key(a).localeCompare(key(b)))
    for (const horizon of [at(13), at(8), at(3), at(0)]) {
      const expected = new Map(listings.filter(s => s.provider !== 'gemini')
        .map(({ provider, nativeRef, activity, mark }) => [key({ provider, nativeRef }), { provider, nativeRef, activity, mark }]))
      for (const run of runs) {
        if (run.activity < horizon || run.provider === 'gemini') continue
        const existing = expected.get(key(run))
        expected.set(key(run), {
          ...run, activity: Math.max(run.activity, existing?.activity ?? 0), mark: Math.max(run.activity, existing?.mark ?? 0),
        })
      }
      const due = [...expected].flatMap(([id, row]) => {
        const read = marks.get(id)
        return row.mark >= horizon && (!read || read.since > horizon || row.mark > read.mark || row.activity > read.parent) ? [row] : []
      })
      expect(ordered(sessionsToScan(db, horizon))).toEqual(ordered(due))
    }
  })

  it('backfills job clocks on upgrade and establishes a separate parent mark on the next eligible read', async () => {
    outside('legacy', null, 'codex', at(2))
    updateJobs('legacy', at(12))
    markTurnsRead(db, 'codex', 'legacy', at(12), true, at(1), at(2))
    db.exec(`DROP INDEX idx_hours_external_mark;
      DROP TRIGGER hours_jobs_insert;
      DROP TRIGGER hours_jobs_update;
      ALTER TABLE external_sessions DROP COLUMN hours_job_at;
      ALTER TABLE agent_turn_reads DROP COLUMN record_activity_at;`)
    db.close()
    db = openDb(dbPath())
    expect(db.prepare('SELECT hours_job_at FROM external_sessions').get()).toEqual({ hours_job_at: at(12) })
    expect(db.prepare('SELECT read_since, partial FROM agent_turn_reads').get()).toEqual({ read_since: at(1), partial: 1 })
    expect(sessionsToScan(db, at(12))).toEqual([{ provider: 'codex', nativeRef: 'legacy', activity: at(2), mark: at(12) }])
    markTurnsRead(db, 'codex', 'legacy', at(12), false, at(1), at(2))
    expect(sessionsToScan(db, at(12))).toEqual([])
    expect(sessionsToScan(db, at(0))).toHaveLength(1)
  })
})
