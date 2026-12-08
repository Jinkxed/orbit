// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fileOutsideSession, looseRunRows, outsideRows } from '../../../src/main/outside/file'
import { searchSessions } from '../../../src/main/outside/sessionSearch'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { getExternalSession, upsertExternalSession } from '../../../src/main/store/external'
import { createGoal, listGoals } from '../../../src/main/store/goals'
import { approvalEvents, shownInThread } from '../../../src/main/approvals/wiring'
import {
  appendEvent, closePendingByProviderId, createStepAndRun, fileLooseRun, getRun, listEventsForGoal, listForGoal, listPendingForGoal, markOutputSeen, openPending,
  drivenActiveCount, drivenNow, runsNeedingScan, setGeneratedTitle, setNativeRef, setRunDone, setRunStatus, setWaitsOnYou,
} from '../../../src/main/store/runs'
import { search } from '../../../src/main/store/search'
import { isObserved } from '../../../src/shared/outside'
import { DOT_NOT_IN_GOALS } from '../../../src/shared/providerTraits'
import type { Provider } from '../../../src/shared/types'
import { HOME, looseRun } from '../outside/builders'
import { REAL_SOURCES } from '../outside/fakeSources'

const SOURCES = Object.values(REAL_SOURCES)

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-loose-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const goal = (title = 'Placeholder goal') => createGoal(db, { title, icon: 'target', color: 'fg-data-blue' }).id

const loose = (over: Parameters<typeof looseRun>[1] = {}) => looseRun(db, over)

const rows = () => looseRunRows(db, HOME, SOURCES)
const row = (id: string) => rows().find((r) => r.id === id)!

describe('goal-less runs in the store', () => {
  it('a run and its step can belong to no goal', () => {
    const run = loose()
    expect(run.goalId).toBeNull()
    expect(getRun(db, run.id)!.goalId).toBeNull()
    expect(db.prepare('SELECT goal_id FROM steps WHERE id = ?').get(run.stepId)).toEqual({ goal_id: null })
  })

  it('never shows in a goal: runs, events, pending, search hits or the goal list', () => {
    const g = goal()
    const run = loose({ instruction: 'Placeholder unique loose title' })
    appendEvent(db, run.id, { type: 'message', role: 'user', text: 'x', final: true })
    openPending(db, run.id, { providerRequestId: 'q', kind: 'approval', prompt: {} })
    expect(listForGoal(db, g)).toEqual([])
    expect(listEventsForGoal(db, g)).toEqual([])
    expect(listPendingForGoal(db, g)).toEqual([])
    expect(search(db, 'unique loose')).toEqual([])
    expect(listGoals(db).map((x) => x.id)).toEqual([g])
  })

  it('a loose run is never scanned for goal files', () => {
    const run = loose()
    setRunStatus(db, run.id, 'idle', { hasOutput: true })
    expect(runsNeedingScan(db, 0).map((r) => r.id)).not.toContain(run.id)
  })

  it('setRunDone marks and clears done; a run under a goal is refused', () => {
    const run = loose()
    expect(setRunDone(db, run.id, true, 5_000)).toBe(true)
    expect(row(run.id).markedDoneAt).toBe(new Date(5_000).toISOString())
    expect(setRunDone(db, run.id, false)).toBe(true)
    expect(row(run.id).markedDoneAt).toBeNull()
    const g = goal()
    fileLooseRun(db, run.id, g)
    expect(setRunDone(db, run.id, true)).toBe(false)
  })

  it('fileLooseRun moves the run and its step into a goal, and search finds it there', () => {
    const g = goal()
    const run = loose({ instruction: 'Placeholder filed loose title' })
    setRunDone(db, run.id, true)
    fileLooseRun(db, run.id, g)
    expect(getRun(db, run.id)!.goalId).toBe(g)
    expect(db.prepare('SELECT goal_id FROM steps WHERE id = ?').get(run.stepId)).toEqual({ goal_id: g })
    expect(listForGoal(db, g).map((r) => r.id)).toEqual([run.id])
    expect(search(db, 'filed loose')).toEqual([{ goalId: g, kind: 'run', refId: run.id, text: 'Placeholder filed loose title' }])
    expect(rows()).toEqual([])
  })

  it('filing moves every search row of the run under the goal, its generated title too (the trigger, not fileLooseRun)', () => {
    const g = goal()
    const run = loose({ instruction: 'Placeholder indexed loose ask' })
    setGeneratedTitle(db, run.id, 'Placeholder generated loose title')
    const indexed = () => db.prepare("SELECT goal_id, text FROM search_index WHERE kind = 'run' AND ref_id = ? ORDER BY text").all(run.id)
    expect(indexed()).toEqual([
      { goal_id: null, text: 'Placeholder generated loose title' },
      { goal_id: null, text: 'Placeholder indexed loose ask' },
    ])
    fileLooseRun(db, run.id, g)
    expect(indexed()).toEqual([
      { goal_id: g, text: 'Placeholder generated loose title' },
      { goal_id: g, text: 'Placeholder indexed loose ask' },
    ])
  })

  it('fileLooseRun refuses a run that has a goal, an unknown run and an unknown goal, changing nothing', () => {
    const g = goal()
    const run = loose()
    expect(() => fileLooseRun(db, run.id, 'nope')).toThrow(/Unknown goal/)
    expect(getRun(db, run.id)!.goalId).toBeNull()
    expect(() => fileLooseRun(db, 'nope', g)).toThrow(/Unknown run/)
    fileLooseRun(db, run.id, g)
    expect(() => fileLooseRun(db, run.id, goal('Other'))).toThrow(/already in a goal/)
    expect(getRun(db, run.id)!.goalId).toBe(g)
  })

  it("refuses to move the dot's run into a goal, or to start or file one of its runs there, changing nothing", () => {
    const g = goal()
    const run = loose({ provider: 'dot', folder: '' })
    expect(() => fileLooseRun(db, run.id, g)).toThrow(DOT_NOT_IN_GOALS)
    expect(getRun(db, run.id)!.goalId).toBeNull()
    expect(listForGoal(db, g)).toEqual([])
    // Any other path into a goal (an outside session filed under one) is refused where the run is made.
    expect(() =>
      createStepAndRun(db, { goalId: g, instruction: 'x', action: null, provider: 'dot', model: 'dot', effort: null, permissionProfile: 'auto', folder: '' }),
    ).toThrow(DOT_NOT_IN_GOALS)
    expect(listForGoal(db, g)).toEqual([])
  })
})

describe('looseRunRows', () => {
  it('maps a working run with an open approval: needs you, in progress, kind run, folder home-relative', () => {
    const run = loose({ instruction: 'Placeholder working ask\nwith a second line' })
    setRunStatus(db, run.id, 'running')
    openPending(db, run.id, { providerRequestId: 'q', kind: 'approval', prompt: {} })
    expect(row(run.id)).toEqual({
      id: run.id,
      kind: 'run',
      provider: 'claude',
      title: 'Placeholder working ask with a second line',
      // No session or generated title: the card shows its instruction, which is no title.
      instructionTitle: true,
      sync: null,
      firstMessage: 'Placeholder working ask with a second line',
      folder: '~/projects/app',
      lastActivityAt: expect.any(String),
      suggestion: null,
      lastTurn: 'in_progress',
      recordActivityAt: null,
      // Orbit's supervisor runs it: its process runs.
      processRunning: true,
      opensIn: null,
      resumeCommand: null,
      needsYou: true,
      waitingReason: 'approval',
      seenAt: expect.any(String),
      markedDoneAt: null,
      parentId: null,
      cardKey: `run:${run.id}`,
      // Running with no native ref yet: nothing read so far, so its card waits on its cost (rowCost).
      cost: { usd: 0, unpriced: [], partial: true },
    })
  })

  it('names why it waits: an open approval, then an open question, then a question asked in text; none once answered', () => {
    const run = loose()
    setRunStatus(db, run.id, 'idle')
    expect(row(run.id)).toMatchObject({ needsYou: false })
    expect(row(run.id).waitingReason).toBeUndefined()
    setWaitsOnYou(db, run.id, Date.now())
    expect(row(run.id)).toMatchObject({ needsYou: true, waitingReason: 'text' })
    openPending(db, run.id, { providerRequestId: 'q', kind: 'question', prompt: {} })
    expect(row(run.id)).toMatchObject({ needsYou: true, waitingReason: 'question' })
    openPending(db, run.id, { providerRequestId: 'a', kind: 'approval', prompt: {} })
    expect(row(run.id)).toMatchObject({ needsYou: true, waitingReason: 'approval' })
    closePendingByProviderId(db, run.id, 'a')
    closePendingByProviderId(db, run.id, 'q')
    setWaitsOnYou(db, run.id, null)
    expect(row(run.id)).toMatchObject({ needsYou: false })
    expect(row(run.id).waitingReason).toBeUndefined()
  })

  it("an Orbit-started run's search text is its own instruction, not the title its tracked session row holds", () => {
    const run = loose({ provider: 'claude', instruction: 'Please refactor the billing module so the zebracorn invoices reconcile' })
    // Setting the ref tracks the session, whose row holds only the run's short title as its first message.
    setNativeRef(db, run.id, 'orbit-run-ref')
    setGeneratedTitle(db, run.id, 'Billing refactor')
    expect(row(run.id).firstMessage).toBe('Please refactor the billing module so the zebracorn invoices reconcile')
    expect(searchSessions(db, HOME, 'zebracorn invoices').map((h) => h.id)).toEqual([run.id])
    // Its index row: the title, the instruction, no outside session's message, the folder (whole: no home is set here).
    expect(db.prepare("SELECT text FROM session_search_index WHERE kind = 'loose' AND ref_id = ?").all(run.id)).toEqual([
      { text: `Billing refactor\nPlease refactor the billing module so the zebracorn invoices reconcile\n\n${HOME}/projects/app` },
    ])
  })

  it("keys a run's card by run id until its native ref is set, then by provider and ref, as an outside session is", () => {
    const run = loose({ provider: 'codex' })
    expect(row(run.id).cardKey).toBe(`run:${run.id}`)
    setNativeRef(db, run.id, '019a0000-0000-7000-8000-00000000c0de')
    expect(row(run.id).cardKey).toBe('codex:019a0000-0000-7000-8000-00000000c0de')
  })

  it('an answered or expired request no longer needs Chad', () => {
    const run = loose()
    setRunStatus(db, run.id, 'running')
    openPending(db, run.id, { providerRequestId: 'q', kind: 'approval', prompt: {} })
    setRunStatus(db, run.id, 'failed', { error: 'boom' })
    expect(row(run.id)).toMatchObject({ needsYou: false, lastTurn: 'failed' })
  })

  it('a finished Codex run opens in the Codex app and resumes by its thread id; a generated title wins', () => {
    const run = loose({ provider: 'codex' })
    setNativeRef(db, run.id, 'placeholder-thread-1')
    setRunStatus(db, run.id, 'idle', { hasOutput: true })
    setGeneratedTitle(db, run.id, 'Placeholder generated title')
    expect(row(run.id)).toMatchObject({
      title: 'Placeholder generated title',
      firstMessage: 'Placeholder loose ask',
      lastTurn: 'completed',
      opensIn: 'codex',
      resumeCommand: 'codex resume placeholder-thread-1',
      seenAt: null,
    })
  })

  it('a Claude run Orbit started opens in the Claude app (which imports it) and resumes in a terminal', () => {
    const run = loose()
    setNativeRef(db, run.id, 'fa241ef6-2160-48a7-a2ce-1a67b912eb4a')
    expect(row(run.id)).toMatchObject({ opensIn: 'claude', resumeCommand: 'claude --resume fa241ef6-2160-48a7-a2ce-1a67b912eb4a' })
  })

  it('unseen output reads as unseen until it is marked seen; a run with no output has nothing to see', () => {
    const run = loose()
    expect(row(run.id).seenAt).toBe(row(run.id).lastActivityAt)
    setRunStatus(db, run.id, 'idle', { hasOutput: true })
    expect(row(run.id).seenAt).toBeNull()
    markOutputSeen(db, run.id)
    expect(row(run.id).seenAt).toBe(row(run.id).lastActivityAt)
  })

  it('maps every status to a last turn', () => {
    const expected = { starting: 'in_progress', running: 'in_progress', idle: 'completed', completed: 'completed', interrupted: 'interrupted', failed: 'failed' } as const
    for (const [status, lastTurn] of Object.entries(expected)) {
      const run = loose()
      db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, run.id)
      expect(row(run.id).lastTurn).toBe(lastTurn)
    }
  })

  it('lists only goal-less runs, newest activity first', () => {
    const g = goal()
    const older = loose()
    const newer = loose()
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(1_000, older.id)
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(2_000, newer.id)
    const filed = loose()
    fileLooseRun(db, filed.id, g)
    expect(rows().map((r) => r.id)).toEqual([newer.id, older.id])
    expect(rows()[0]!.lastActivityAt).toBe(new Date(2_000).toISOString())
  })
})

describe('filing an outside session with no goal', () => {
  const session = () =>
    upsertExternalSession(db, {
      provider: 'codex',
      nativeRef: 'placeholder-thread-2',
      folder: `${HOME}/projects/outside`,
      title: 'Placeholder outside title',
      firstMessage: 'Placeholder outside ask',
      lastActivityAt: 1_000,
      startedIn: 'codex_app',
    }).id

  it('becomes a loose observed run, leaves the outside list, and shows as a run card', async () => {
    const id = session()
    const run = await fileOutsideSession(db, id, null, { readHistory: async () => null })
    expect(run).toMatchObject({ goalId: null, origin: 'external', nativeRef: 'placeholder-thread-2', folder: `${HOME}/projects/outside` })
    expect(isObserved(run)).toBe(true)
    expect(getExternalSession(db, id)).toMatchObject({ state: 'filed', runId: run.id })
    expect(outsideRows(db, HOME, SOURCES)).toEqual([])
    expect(rows().map((r) => [r.id, r.kind, r.title, r.opensIn])).toEqual([[run.id, 'run', 'Placeholder outside title', 'codex']])
    // A second call finds it filed and returns the same run.
    expect((await fileOutsideSession(db, id, null, { readHistory: async () => null })).id).toBe(run.id)
  })

  it('outside rows say they are outside sessions', () => {
    session()
    expect(outsideRows(db, HOME, SOURCES).map((r) => r.kind)).toEqual(['outside'])
  })
})

describe('a tool approval open in Orbit', () => {
  const waitingOn = (provider: Provider, ref: string) => (p: Provider, r: string) => p === provider && r === ref

  it('puts an outside session in Needs you while it waits, by provider and native ref', () => {
    upsertExternalSession(db, { provider: 'claude', nativeRef: 'sess-wait', folder: null, title: 'T', firstMessage: 'x', lastActivityAt: Date.now() })
    expect(outsideRows(db, HOME, SOURCES)[0]!.needsYou).toBe(false)
    expect(outsideRows(db, HOME, SOURCES, { waiting: waitingOn('claude', 'sess-wait') })[0]!.needsYou).toBe(true)
    expect(outsideRows(db, HOME, SOURCES, { waiting: waitingOn('codex', 'sess-wait') })[0]!.needsYou).toBe(false)
  })

  it('puts a goal-less run (a filed outside session) in Needs you while it waits', () => {
    const run = loose({ provider: 'codex' })
    setNativeRef(db, run.id, 'thread-wait')
    expect(looseRunRows(db, HOME, SOURCES, { waiting: waitingOn('codex', 'thread-wait') }).find((r) => r.id === run.id)).toMatchObject({
      needsYou: true,
      waitingReason: 'approval',
    })
    expect(row(run.id).needsYou).toBe(false)
    // Over a question it asked in text, the held approval is the reason.
    setRunStatus(db, run.id, 'idle')
    setWaitsOnYou(db, run.id, Date.now())
    expect(row(run.id).waitingReason).toBe('text')
    expect(looseRunRows(db, HOME, SOURCES, { waiting: waitingOn('codex', 'thread-wait') }).find((r) => r.id === run.id)!.waitingReason).toBe('approval')
  })
})

describe('drivenNow', () => {
  it('is true only while a run Orbit drives under that session is starting or running', async () => {
    const run = loose({ provider: 'codex' })
    setNativeRef(db, run.id, 'thread-mine')
    setRunStatus(db, run.id, 'running')
    expect(drivenNow(db, 'codex', 'thread-mine')).toBe(true)
    expect(drivenNow(db, 'claude', 'thread-mine')).toBe(false)
    expect(drivenNow(db, 'codex', 'thread-other')).toBe(false)
    setRunStatus(db, run.id, 'completed')
    expect(drivenNow(db, 'codex', 'thread-mine')).toBe(false)
  })

  it('is false for a filed outside session Orbit only observes, whatever its status', async () => {
    const id = upsertExternalSession(db, { provider: 'claude', nativeRef: 'sess-observed', folder: null, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    const run = await fileOutsideSession(db, id, null, { readHistory: async () => null })
    setRunStatus(db, run.id, 'running')
    expect(drivenNow(db, 'claude', 'sess-observed')).toBe(false)
  })
})

describe('drivenActiveCount', () => {
  const ALL = ['claude', 'codex', 'gemini'] as const

  it('counts only runs Orbit drives through a starting or running turn', async () => {
    expect(drivenActiveCount(db, ALL)).toBe(0)
    const a = loose({ provider: 'codex' })
    const b = loose({ provider: 'claude' })
    const c = loose({ provider: 'claude' })
    setRunStatus(db, a.id, 'running')
    setRunStatus(db, c.id, 'idle')
    // b stays starting: it counts.
    expect(drivenActiveCount(db, ALL)).toBe(2)
    const id = upsertExternalSession(db, { provider: 'claude', nativeRef: 'sess-count', folder: null, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    const observed = await fileOutsideSession(db, id, null, { readHistory: async () => null })
    setRunStatus(db, observed.id, 'running')
    expect(drivenActiveCount(db, ALL)).toBe(2)
    setRunStatus(db, a.id, 'completed')
    setRunStatus(db, b.id, 'interrupted', { error: 'x' })
    expect(drivenActiveCount(db, ALL)).toBe(0)
  })

  it('counts only the providers asked for', () => {
    setRunStatus(db, loose({ provider: 'gemini' }).id, 'running')
    setRunStatus(db, loose({ provider: 'claude' }).id, 'running')
    loose({ provider: 'codex' })
    expect(drivenActiveCount(db, ['gemini'])).toBe(1)
    expect(drivenActiveCount(db, ['claude', 'codex'])).toBe(2)
    expect(drivenActiveCount(db, [])).toBe(0)
  })
})

describe('a goal whose filed run has an open outside approval', () => {
  it('reads Needs you, and only while the approval is open', async () => {
    const g = goal('Waiting goal')
    const id = upsertExternalSession(db, { provider: 'claude', nativeRef: 'sess-goal', folder: null, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    const run = await fileOutsideSession(db, id, g, { readHistory: async () => null })
    const statusOf = (waitingSessions: { provider: Provider; sessionId: string }[]) => listGoals(db, { waitingSessions }).find((x) => x.id === g)!.status
    expect(statusOf([])).not.toBe('needs_you')
    expect(statusOf([{ provider: 'claude', sessionId: 'sess-goal' }])).toBe('needs_you')
    expect(statusOf([{ provider: 'codex', sessionId: 'sess-goal' }])).not.toBe('needs_you')
    expect(run.goalId).toBe(g)
    const reasonOf = (waitingSessions: { provider: Provider; sessionId: string }[]) => listGoals(db, { waitingSessions }).find((x) => x.id === g)!.waitingReason
    expect(reasonOf([{ provider: 'claude', sessionId: 'sess-goal' }])).toBe('approval')
    expect(reasonOf([])).toBeUndefined()
  })
})

describe('approval wiring', () => {
  it('a session with an outside row gets its thread event and one outside board event', () => {
    const id = upsertExternalSession(db, { provider: 'claude', nativeRef: 'w-out', folder: null, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    expect(approvalEvents(db, 'claude', 'w-out')).toEqual({ events: [{ kind: 'thread', key: `outside:${id}` }, { kind: 'outside' }], unlisted: false })
  })

  it('a goal-less run gets its thread event and one sessions event; a goal run its goal event', async () => {
    const run = loose({ provider: 'codex' })
    setNativeRef(db, run.id, 'w-run')
    expect(approvalEvents(db, 'codex', 'w-run')).toEqual({ events: [{ kind: 'thread', key: `run:${run.id}` }, { kind: 'sessions' }], unlisted: false })
    const g = goal()
    fileLooseRun(db, run.id, g)
    expect(approvalEvents(db, 'codex', 'w-run').events.at(-1)).toEqual({ kind: 'goals', goalId: g })
  })

  it('a session Orbit has not listed yet is unlisted, with no events', () => {
    expect(approvalEvents(db, 'claude', 'never-seen')).toEqual({ events: [], unlisted: true })
  })

  it('shownInThread is whether any of its thread keys is watched', () => {
    const id = upsertExternalSession(db, { provider: 'codex', nativeRef: 'w-shown', folder: null, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    expect(shownInThread(db, (key) => key === `outside:${id}`, 'codex', 'w-shown')).toBe(true)
    expect(shownInThread(db, () => false, 'codex', 'w-shown')).toBe(false)
    expect(shownInThread(db, () => true, 'codex', 'never-seen')).toBe(false)
  })
})
