// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forYouRunHooks, queueTurnEndings, turnKey, type QueueTarget } from '../../../src/main/foryou/queue'
import { observeFiledRuns, observeTrackedSessions } from '../../../src/main/outside/observe'
import type { AppState, OutsideSession } from '../../../src/main/outside/sources/types'
import { SessionWatcher } from '../../../src/main/outside/watcher'
import { fakeSource } from '../outside/fakeSources'
import { dbPath } from '../../../src/main/paths'
import type { ProviderHistory, ProviderHistoryTurn } from '../../../src/main/providers/types'
import { openDb } from '../../../src/main/store/db'
import { markFiled, setMarkedDone, setObservedRecord, upsertExternalSession } from '../../../src/main/store/external'
import { createRun, getRun } from '../../../src/main/store/runs'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { analyzedOnly, combineHooks, type RunHooks } from '../../../src/main/supervisor'
import { FOR_YOU_ENABLED_AT_KEY, FOR_YOU_MODE_KEY } from '../../../src/shared/foryou'
import type { Run } from '../../../src/shared/types'

let root: string
let folder: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-foryou-queue-'))
  process.env['ORBIT_HOME'] = root
  folder = join(root, 'work')
  mkdirSync(folder)
  db = openDb(dbPath())
  // Tasks was enabled a minute after BASE: turn(i) for i < 60 ended before it, turn(60) and later since.
  setSetting(db, FOR_YOU_ENABLED_AT_KEY, String(ENABLED_AT))
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

let refs = 0
const nextRef = () => `0000000${refs}-0000-4000-8000-${String(++refs).padStart(12, '0')}`
const BASE = Date.parse('2026-11-30T10:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const ENABLED_AT = BASE + 60_000

/** The i-th turn: completed by default, ending i seconds after BASE with its own answer. */
const turn = (i: number, over: Partial<ProviderHistoryTurn> = {}): ProviderHistoryTurn => ({
  userText: `Placeholder question ${i}`,
  status: 'completed',
  assistantFinal: `Placeholder answer ${i}`,
  startedAt: null,
  endedAt: iso(BASE + i * 1_000),
  ...over,
})
const record = (turns: ProviderHistoryTurn[]): ProviderHistory => ({
  turns,
  lastActivityAt: iso(BASE + turns.length * 1_000 + 500),
  precision: 'ms',
})
const keyOf = (t: ProviderHistoryTurn) => turnKey(t.endedAt!, t.assistantFinal!)

interface InputRow {
  provider: string
  native_ref: string
  turn_key: string
  session_title: string | null
  folder: string | null
  final_text: string
  app_summary: string | null
  wrap_up: string | null
  queued_at: number
  consumed_at: number | null
}
const inputs = () => db.prepare('SELECT * FROM todo_inputs ORDER BY rowid').all() as unknown as InputRow[]

/** A tracked outside session's row and the target that queues for it. */
function trackedTarget(nativeRef = nextRef()): QueueTarget {
  const { id } = upsertExternalSession(db, {
    provider: 'claude',
    nativeRef,
    folder,
    title: 'Placeholder session',
    firstMessage: 'Placeholder ask',
    lastActivityAt: BASE,
    startedAt: null,
  })
  return { kind: 'session', id, provider: 'claude', nativeRef, title: 'Placeholder session', folder }
}

const sessionMark = (id: string) =>
  (db.prepare('SELECT followups_through AS m FROM external_sessions WHERE id = ?').get(id) as { m: string | null }).m

const appState = (over: Partial<AppState> = {}): AppState => ({
  title: null,
  desktopSessionId: null,
  lastFocusedAt: null,
  awaitingPerson: false,
  parentRef: null,
  cwd: null,
  scheduledTaskId: null,
  scheduled: false,
  startedAt: null,
  turnOpen: false,
  summary: { category: 'completed', needsAction: null, detail: 'Placeholder detail', turnRef: null },
  wrapUp: 'Placeholder wrap-up',
  ...over,
})

describe('turnKey', () => {
  it('is the first 16 hex characters of SHA-256 over the end time and the final answer', () => {
    const expected = createHash('sha256').update('2026-11-30T10:00:01.000Z\nPlaceholder answer').digest('hex').slice(0, 16)
    expect(turnKey('2026-11-30T10:00:01.000Z', 'Placeholder answer')).toBe(expected)
    expect(turnKey('2026-11-30T10:00:01.000Z', 'Another answer')).not.toBe(expected)
  })
})

describe('queueTurnEndings', () => {
  it('a session first seen with only turns from before Tasks was enabled queues nothing and is marked', () => {
    const target = trackedTarget()
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3, { status: 'in_progress', assistantFinal: null, endedAt: null })]))).toBe(0)
    expect(inputs()).toEqual([])
    expect(JSON.parse(sessionMark(target.id)!)).toEqual({ key: keyOf(turn(2)), endedAt: turn(2).endedAt })
    // The next completed turn is the first one queued.
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3)]))).toBe(1)
    expect(inputs().map((r) => r.turn_key)).toEqual([keyOf(turn(3))])
  })

  it('a new session first seen with a turn completed since Tasks was enabled queues it', () => {
    const target = trackedTarget()
    expect(queueTurnEndings(db, target, record([turn(1), turn(60), turn(61)]), appState())).toBe(2)
    expect(inputs().map((r) => r.final_text)).toEqual(['Placeholder answer 60', 'Placeholder answer 61'])
    expect(inputs()[1]).toMatchObject({ wrap_up: 'Placeholder wrap-up' })
    expect(JSON.parse(sessionMark(target.id)!)).toEqual({ key: keyOf(turn(61)), endedAt: turn(61).endedAt })
    expect(queueTurnEndings(db, target, record([turn(1), turn(60), turn(61)]))).toBe(0)
  })

  it('enabled_at is set the first time a turn ending is considered with Tasks on, never while off, and never reset', () => {
    db.prepare('DELETE FROM settings WHERE key = ?').run(FOR_YOU_ENABLED_AT_KEY)
    setSetting(db, FOR_YOU_MODE_KEY, 'off')
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    expect(getSetting(db, FOR_YOU_ENABLED_AT_KEY)).toBeNull()
    setSetting(db, FOR_YOU_MODE_KEY, 'edits')
    const before = Date.now()
    queueTurnEndings(db, target, record([turn(1)]))
    const set = Number(getSetting(db, FOR_YOU_ENABLED_AT_KEY))
    expect(set).toBeGreaterThanOrEqual(before)
    expect(set).toBeLessThanOrEqual(Date.now())
    queueTurnEndings(db, trackedTarget(), record([turn(1)]))
    expect(Number(getSetting(db, FOR_YOU_ENABLED_AT_KEY))).toBe(set)
  })

  it('a first sighting while Tasks is off queues nothing, even for turns since it was enabled, and is marked', () => {
    setSetting(db, FOR_YOU_MODE_KEY, 'off')
    const target = trackedTarget()
    expect(queueTurnEndings(db, target, record([turn(60), turn(61)]))).toBe(0)
    expect(JSON.parse(sessionMark(target.id)!)).toEqual({ key: keyOf(turn(61)), endedAt: turn(61).endedAt })
  })

  it('a first sighting with no completed turn yet queues the first one that completes', () => {
    const target = trackedTarget()
    expect(queueTurnEndings(db, target, record([turn(1, { status: 'in_progress', assistantFinal: null, endedAt: null })]))).toBe(0)
    expect(sessionMark(target.id)).not.toBeNull()
    expect(queueTurnEndings(db, target, record([turn(1)]))).toBe(1)
    expect(inputs().map((r) => r.final_text)).toEqual(['Placeholder answer 1'])
  })

  it('only completed turns after the mark are queued, once', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3)]))).toBe(2)
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3), turn(4)]))).toBe(1)
    const rows = inputs()
    expect(rows.map((r) => r.final_text)).toEqual(['Placeholder answer 2', 'Placeholder answer 3', 'Placeholder answer 4'])
    expect(rows[0]).toMatchObject({ provider: 'claude', native_ref: target.nativeRef, session_title: 'Placeholder session', folder, consumed_at: null })
    expect(JSON.parse(sessionMark(target.id)!)).toEqual({ key: keyOf(turn(4)), endedAt: turn(4).endedAt })
  })

  it('interrupted and in-progress turns are skipped', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    const turns = [
      turn(1),
      turn(2, { status: 'interrupted', assistantFinal: null }),
      turn(3, { status: 'failed', assistantFinal: null }),
      turn(4),
      turn(5, { status: 'in_progress', assistantFinal: null, endedAt: null }),
    ]
    expect(queueTurnEndings(db, target, record(turns))).toBe(1)
    expect(inputs().map((r) => r.final_text)).toEqual(['Placeholder answer 4'])
  })

  it("the Tasks session's own turns are never queued", () => {
    const nativeRef = nextRef()
    db.prepare('INSERT INTO for_you_session (provider, model, native_ref, started_at) VALUES (?, ?, ?, ?)').run('claude', 'haiku', nativeRef, BASE)
    const target = trackedTarget(nativeRef)
    expect(queueTurnEndings(db, target, record([turn(1)]))).toBe(0)
    expect(queueTurnEndings(db, target, record([turn(1), turn(2)]))).toBe(0)
    expect(inputs()).toEqual([])
    expect(sessionMark(target.id)).toBeNull()
  })

  it('text is capped at the last 4,000 characters', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    const long = `${'a'.repeat(5_000)}Placeholder ending`
    expect(queueTurnEndings(db, target, record([turn(1), turn(2, { assistantFinal: long })]))).toBe(1)
    const [row] = inputs()
    expect(row!.final_text).toHaveLength(4_000)
    expect(row!.final_text).toBe(long.slice(-4_000))
    // The key covers the whole answer, not the capped text.
    expect(row!.turn_key).toBe(turnKey(turn(2).endedAt!, long))
  })

  it('the app summary rides on the newest turn only', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3)]), appState())).toBe(2)
    const [older, newest] = inputs()
    expect(older).toMatchObject({ final_text: 'Placeholder answer 2', app_summary: null, wrap_up: null })
    expect(newest).toMatchObject({ final_text: 'Placeholder answer 3', wrap_up: 'Placeholder wrap-up' })
    expect(JSON.parse(newest!.app_summary!)).toEqual({ category: 'completed', needsAction: null, detail: 'Placeholder detail', turnRef: null })
  })

  it('the app summary is not attached when the record has moved on to a newer turn', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    const turns = [turn(1), turn(2), turn(3, { status: 'in_progress', assistantFinal: null, endedAt: null })]
    expect(queueTurnEndings(db, target, record(turns), appState())).toBe(1)
    expect(inputs()[0]).toMatchObject({ app_summary: null, wrap_up: null })
  })

  it('a re-read of the same history queues nothing new', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    const h = record([turn(1), turn(2), turn(3)])
    expect(queueTurnEndings(db, target, h)).toBe(2)
    expect(queueTurnEndings(db, target, h)).toBe(0)
    // A record read with its older turns out of the window (the mark's turn gone) still queues nothing it queued before.
    expect(queueTurnEndings(db, target, record([turn(3)]))).toBe(0)
    // An older record landing late (it ends before the mark) queues nothing and leaves the mark.
    expect(queueTurnEndings(db, target, record([turn(1), turn(2)]))).toBe(0)
    expect(JSON.parse(sessionMark(target.id)!)).toEqual({ key: keyOf(turn(3)), endedAt: turn(3).endedAt })
    expect(inputs()).toHaveLength(2)
  })

  it('while Tasks is off nothing is queued but the mark advances, so turning it back on never backfills', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    setSetting(db, FOR_YOU_MODE_KEY, 'off')
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3)]))).toBe(0)
    expect(inputs()).toEqual([])
    expect(JSON.parse(sessionMark(target.id)!)).toEqual({ key: keyOf(turn(3)), endedAt: turn(3).endedAt })
    setSetting(db, FOR_YOU_MODE_KEY, 'edits')
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3), turn(4)]))).toBe(1)
    expect(inputs().map((r) => r.final_text)).toEqual(['Placeholder answer 4'])
    // An unknown stored mode reads as the default (on).
    setSetting(db, FOR_YOU_MODE_KEY, 'something else')
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3), turn(4), turn(5)]))).toBe(1)
  })

  it('a completed turn with no recorded end is not queued (its key would not hold)', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    expect(queueTurnEndings(db, target, record([turn(1), turn(2, { endedAt: null })]))).toBe(0)
  })
})

describe('observation', () => {
  const deps = (read: (provider: string, ref: string) => Promise<ProviderHistory | null>, appStates?: Map<'claude' | 'codex', Map<string, AppState>>) => ({
    readHistory: vi.fn(read),
    log: vi.fn(),
    ...(appStates ? { appStates } : {}),
  })

  it('observeTrackedSessions queues for sessions marked done too', async () => {
    const target = trackedTarget()
    expect(setMarkedDone(db, target.id, true)).toBe(true)
    let h = record([turn(1)])
    const states = new Map([['claude' as const, new Map([[target.nativeRef, appState()]])]])
    const d = deps(async () => h, states)
    await observeTrackedSessions(db, d)
    expect(inputs()).toEqual([])
    h = record([turn(1), turn(2)])
    await observeTrackedSessions(db, d)
    const rows = inputs()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      provider: 'claude',
      native_ref: target.nativeRef,
      turn_key: keyOf(turn(2)),
      session_title: 'Placeholder session',
      folder,
      final_text: 'Placeholder answer 2',
      wrap_up: 'Placeholder wrap-up',
    })
  })

  it("a queue failure is logged and the board's observation still records the session", async () => {
    const target = trackedTarget()
    db.prepare('UPDATE external_sessions SET followups_through = ? WHERE id = ?').run('not json', target.id)
    const write = BASE + 5_000
    const d = deps(async () => ({ ...record([turn(1, { status: 'in_progress', assistantFinal: null, endedAt: null })]), lastActivityAt: iso(write) }))
    expect(await observeTrackedSessions(db, d)).toBe(true)
    const row = db.prepare('SELECT last_turn, record_activity_at FROM external_sessions WHERE id = ?').get(target.id) as { last_turn: string; record_activity_at: number }
    expect(row).toEqual({ last_turn: 'in_progress', record_activity_at: write })
    expect(d.log).toHaveBeenCalledWith(target.id, expect.stringContaining('Tasks failed'))
  })

  it('a tracked session with no title is queued under its first message', async () => {
    const nativeRef = nextRef()
    upsertExternalSession(db, { provider: 'claude', nativeRef, folder, title: null, firstMessage: 'Placeholder ask', lastActivityAt: BASE, startedAt: null })
    let h = record([turn(1)])
    const d = deps(async () => h)
    await observeTrackedSessions(db, d)
    h = record([turn(1), turn(2)])
    await observeTrackedSessions(db, d)
    expect(inputs()[0]).toMatchObject({ session_title: 'Placeholder ask' })
  })

  it("a watcher scan queues with the app's summary of the session it read", async () => {
    const nativeRef = nextRef()
    let activity = Date.now() - 60_000
    let h = record([turn(1)])
    const session = (): OutsideSession => ({
      provider: 'claude', nativeRef, folder: '/placeholder/work', title: 'Placeholder session', firstMessage: 'Placeholder ask', lastActivityAt: activity, startedAt: null,
    })
    const source = fakeSource('claude', {
      list: async () => [session()],
      appState: async () => new Map([[nativeRef, appState()]]),
      readHistory: async () => h,
    })
    const w = new SessionWatcher(db, { sources: [source], housekeeper: () => null, onChange: () => {}, log: () => {} })
    await w.scan()
    expect(inputs()).toEqual([])
    h = record([turn(1), turn(2)])
    activity += 1_000
    await w.scan()
    w.dispose()
    expect(inputs()).toEqual([expect.objectContaining({ native_ref: nativeRef, final_text: 'Placeholder answer 2', wrap_up: 'Placeholder wrap-up' })])
    expect(JSON.parse(inputs()[0]!.app_summary!)).toMatchObject({ category: 'completed', detail: 'Placeholder detail' })
  })

  it('observeFiledRuns queues a filed run', async () => {
    const nativeRef = nextRef()
    const { id } = upsertExternalSession(db, { provider: 'claude', nativeRef, folder, title: null, firstMessage: 'x', lastActivityAt: BASE, startedAt: null })
    const run = createRun(db, {
      instruction: 'Placeholder filed run', provider: 'claude', model: 'unknown', effort: null, permissionProfile: 'auto', folder,
    })
    db.prepare('UPDATE runs SET native_ref = ? WHERE id = ?').run(nativeRef, run.id)
    markFiled(db, id, run.id)
    setObservedRecord(db, run.id, { lastTurn: 'completed', recordActivityAt: null, importedThrough: null, jobsText: null })
    let h = record([turn(1)])
    const d = deps(async () => h)
    await observeFiledRuns(db, d)
    expect(inputs()).toEqual([])
    h = record([turn(1), turn(2)])
    await observeFiledRuns(db, d)
    expect(inputs()).toEqual([
      expect.objectContaining({ native_ref: nativeRef, session_title: 'Placeholder filed run', folder, final_text: 'Placeholder answer 2' }),
    ])
  })
})

describe('Orbit runs', () => {
  const newRun = (nativeRef: string | null): Run => {
    const run = createRun(db, {
      instruction: 'Placeholder run', provider: 'claude', model: 'unknown', effort: null, permissionProfile: 'auto', folder,
    })
    if (nativeRef) db.prepare('UPDATE runs SET native_ref = ? WHERE id = ?').run(nativeRef, run.id)
    return getRun(db, run.id)!
  }

  it('passes the stored Codex turn id to the next Tasks read, including same-second answers', async () => {
    const run = { ...newRun(nextRef()), provider: 'codex' as const }
    const first = turn(61, { turnId: 'first' })
    const second = turn(61, { turnId: 'second', assistantFinal: 'Second answer' })
    const readHistory = vi.fn().mockResolvedValueOnce(record([first])).mockResolvedValueOnce(record([first, second]))
    const hooks = forYouRunHooks(db, { readHistory, log: vi.fn() })
    hooks.onRunStarted!(run)
    hooks.onTurnCompleted!(run, 1)
    await vi.waitFor(() => expect(inputs()).toHaveLength(1))
    hooks.onTurnCompleted!(run, 2)
    await vi.waitFor(() => expect(inputs()).toHaveLength(2))
    expect(readHistory).toHaveBeenLastCalledWith('codex', run.nativeRef, 'first')
  })

  it("a new run's first completed turn is queued, read through its adapter", async () => {
    const nativeRef = nextRef()
    const h = record([turn(1)])
    const readHistory = vi.fn(async () => h)
    const hooks = forYouRunHooks(db, { readHistory, log: vi.fn() })
    const run = newRun(null)
    hooks.onRunStarted!(run)
    db.prepare('UPDATE runs SET native_ref = ? WHERE id = ?').run(nativeRef, run.id)
    hooks.onTurnCompleted!(getRun(db, run.id)!, 1)
    await vi.waitFor(() => expect(inputs()).toHaveLength(1))
    expect(readHistory).toHaveBeenCalledWith('claude', nativeRef)
    expect(inputs()[0]).toMatchObject({ native_ref: nativeRef, session_title: 'Placeholder run', final_text: 'Placeholder answer 1' })
  })

  it('while Tasks is off a run\'s record is not read, and turning it back on queues only turns after', async () => {
    const nativeRef = nextRef()
    const h = { current: record([turn(61)]) }
    const readHistory = vi.fn(async () => h.current)
    const hooks = forYouRunHooks(db, { readHistory, log: vi.fn() })
    const run = newRun(nativeRef)
    hooks.onRunStarted!(run)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(BASE + 61_500)
      setSetting(db, FOR_YOU_MODE_KEY, 'off')
      hooks.onTurnCompleted!(getRun(db, run.id)!, 1)
      expect(readHistory).not.toHaveBeenCalled()
      setSetting(db, FOR_YOU_MODE_KEY, 'edits')
      h.current = record([turn(61), turn(62)])
      hooks.onTurnCompleted!(getRun(db, run.id)!, 2)
      await vi.waitFor(() => expect(inputs()).toHaveLength(1))
      expect(inputs()[0]).toMatchObject({ final_text: 'Placeholder answer 62' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a run without a native ref is skipped', () => {
    const readHistory = vi.fn(async () => record([turn(1)]))
    const hooks = forYouRunHooks(db, { readHistory, log: vi.fn() })
    hooks.onTurnCompleted!(newRun(null), 1)
    expect(readHistory).not.toHaveBeenCalled()
  })

  it("the ChatGPT dot's turns never feed Tasks: its record is not read, nothing is queued or marked", async () => {
    const readHistory = vi.fn(async () => record([turn(61), turn(62)]))
    // As the app wires them: the hooks hear only of runs whose turns Orbit analyzes.
    const hooks = analyzedOnly(forYouRunHooks(db, { readHistory, log: vi.fn() }))
    const created = createRun(db, { instruction: 'Placeholder note', provider: 'dot', model: 'dot', effort: null, permissionProfile: 'auto', folder })
    db.prepare("UPDATE runs SET native_ref = 'room-1' WHERE id = ?").run(created.id)
    const run = getRun(db, created.id)!
    hooks.onRunStarted!(run)
    hooks.onTurnCompleted!(run, 1)
    // The hooks ask for a run's record before they return, and queue only once it is read: no read now is no read ever.
    expect(readHistory).not.toHaveBeenCalled()
    // Even read directly, its record queues nothing and leaves no mark.
    expect(queueTurnEndings(db, { kind: 'run', id: run.id, provider: 'dot', nativeRef: 'room-1', title: 'Pip', folder }, record([turn(63)]))).toBe(0)
    expect(inputs()).toEqual([])
    expect(db.prepare('SELECT followups_through AS m FROM runs WHERE id = ?').get(run.id)).toEqual({ m: null })
  })

  it('skips Copilot turns in both the run hooks and the history queue', () => {
    const readHistory = vi.fn(async () => record([turn(61)]))
    const hooks = forYouRunHooks(db, { readHistory, log: vi.fn() })
    const run = { ...newRun(nextRef()), provider: 'copilot' as const }
    hooks.onRunStarted!(run)
    hooks.onTurnCompleted!(run, 1)
    expect(readHistory).not.toHaveBeenCalled()
    const target = { ...trackedTarget(), provider: run.provider }
    expect(queueTurnEndings(db, target, record([turn(61)]))).toBe(0)
    expect(inputs()).toEqual([])
    expect(sessionMark(target.id)).toBeNull()
    expect(db.prepare('SELECT followups_through AS m FROM runs WHERE id = ?').get(run.id)).toEqual({ m: null })
  })

  it('a history read that fails is logged and queues nothing', async () => {
    const log = vi.fn()
    const hooks = forYouRunHooks(db, { readHistory: async () => { throw new Error('Placeholder failure') }, log })
    hooks.onTurnCompleted!(newRun(nextRef()), 1)
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('Placeholder failure')))
    expect(inputs()).toEqual([])
  })

  it('combineHooks calls each hook in order, and one that throws does not stop the rest', () => {
    const calls: string[] = []
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const a: RunHooks = { onTurnCompleted: (run, upto) => void calls.push(`a ${run.id} ${upto}`), onRunStarted: () => { throw new Error('boom') } }
    const b: RunHooks = { onTurnCompleted: (run, upto) => void calls.push(`b ${run.id} ${upto}`), onRunStarted: (run) => void calls.push(`b started ${run.id}`) }
    const combined = combineHooks(a, b)
    const run = newRun(null)
    combined.onTurnCompleted!(run, 7)
    combined.onRunStarted!(run)
    combined.onTurnEnded!(run, 7)
    expect(calls).toEqual([`a ${run.id} 7`, `b ${run.id} 7`, `b started ${run.id}`])
    expect(error).toHaveBeenCalledTimes(1)
    error.mockRestore()
  })

  it('combineHooks forwards onCardMoved to each hook in order, past one that throws', () => {
    const calls: string[] = []
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const a: RunHooks = { onCardMoved: (run) => { calls.push(`a ${run.id}`); throw new Error('boom') } }
    const b: RunHooks = {}
    const c: RunHooks = { onCardMoved: (run) => void calls.push(`c ${run.id}`) }
    const run = newRun(null)
    combineHooks(a, b, c).onCardMoved!(run)
    expect(calls).toEqual([`a ${run.id}`, `c ${run.id}`])
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`onCardMoved hook failed for run ${run.id}: boom`))
    error.mockRestore()
  })
})
