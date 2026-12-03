// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { msg } from '../helpers'
import { looseRunRows } from '../../../src/main/outside/file'
import { RELEASE_SLACK_MS } from '../../../src/main/outside/observe'
import type { OutsideSession } from '../../../src/main/outside/sources/types'
import { SessionWatcher } from '../../../src/main/outside/watcher'
import { dbPath } from '../../../src/main/paths'
import { FakeAdapter } from '../../../src/main/providers/fake'
import type { ProviderHistory, ProviderHistoryTurn } from '../../../src/main/providers/types'
import { openDb } from '../../../src/main/store/db'
import { createGoal, listGoals } from '../../../src/main/store/goals'
import { getRun, listEventsForRun, listForGoal, setNativeRef, setWaitsOnYou, TOUCH_EVERY_MS } from '../../../src/main/store/runs'
import {
  claudeHeldOnly, getExternalSession, jobsText, markDriven, setClaudeRunning, setOwnRecord, setTrackedRecord, upsertExternalSession,
} from '../../../src/main/store/external'
import { markQuit, RunSupervisor } from '../../../src/main/supervisor'
import { goalPlacement, isObserved, RECENT_MS, sessionPlacement } from '../../../src/shared/outside'
import { runState } from '../../../src/shared/runs'
import { BACKGROUND_STALE_AFTER_MS } from '../../../src/shared/status'
import type { BackgroundJob } from '../../../src/shared/types'
import { REAL_SOURCES, watcherDeps } from './fakeSources'

let root: string
let folder: string
let db: DatabaseSync
let claude: FakeAdapter
let codex: FakeAdapter
let sup: RunSupervisor
let goalId: string
/** What the fake Claude listing returns: Orbit's sessions show up in it, as the real transcripts folder lists them. */
let listed: OutsideSession[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-own-runs-'))
  process.env['ORBIT_HOME'] = root
  folder = join(root, 'work')
  mkdirSync(folder)
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  codex = new FakeAdapter('codex')
  sup = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini') }, () => {})
  goalId = createGoal(db, { title: 'Placeholder goal', icon: 'target', color: 'fg-data-blue' }).id
  listed = []
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const iso = (ms: number) => new Date(ms).toISOString()
const MIN = 60_000

const turn = (over: Partial<ProviderHistoryTurn> = {}): ProviderHistoryTurn => ({
  userText: 'Placeholder ask',
  status: 'completed',
  assistantFinal: 'Placeholder answer',
  startedAt: null,
  endedAt: iso(Date.now() - 30 * MIN),
  ...over,
})

const agent = (name: string): BackgroundJob => ({ id: `agent-${name}`, kind: 'agent', name, startedAt: null, activity: null })

function watcher(supervisor: RunSupervisor = sup): SessionWatcher {
  return new SessionWatcher(
    db,
    watcherDeps({
      listClaude: async () => listed,
      listCodex: null,
      housekeeper: () => null,
      readHistory: (p, ref) => sup.readHistory(p, ref),
      onChange: () => {},
      orbitHold: (runId) => supervisor.orbitHold(runId),
      releaseWhenIdle: (runId) => supervisor.releaseWhenIdle(runId),
      log: () => {},
    }),
  )
}

/**
 * A run Orbit started (in the goal, or goal-less with goalId null) whose one turn ended in Orbit `endedAgo` ago, its
 * session listed with `history` as its record. Orbit's process still holds it unless `releasedAgo` says when it let go.
 */
async function orbitRun(
  history: Omit<ProviderHistory, 'precision'>,
  opts: { goal?: string | null; endedAgo?: number; releasedAgo?: number } = {},
): Promise<string> {
  const run = await sup.startRun(opts.goal === undefined ? goalId : opts.goal, 'claude', msg('Placeholder ask'), { folder })
  claude.emit(run.id, { type: 'message', role: 'assistant', text: 'Placeholder answer', final: true })
  claude.emit(run.id, { type: 'turn.completed' })
  const ended = Date.now() - (opts.endedAgo ?? 30 * MIN)
  db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(ended, run.id)
  if (opts.releasedAgo !== undefined) {
    claude.live.delete(run.id)
    claude.goneAt.set(run.id, Date.now() - opts.releasedAgo)
  }
  const nativeRef = getRun(db, run.id)!.nativeRef!
  claude.history.set(nativeRef, history)
  const activity = history.lastActivityAt ? Date.parse(history.lastActivityAt) : Date.now()
  listed.push({ provider: 'claude', nativeRef, folder, title: null, firstMessage: 'Placeholder ask', lastActivityAt: activity, startedIn: 'claude' })
  return run.id
}

const signatureOf = (runId: string): string | null => (db.prepare('SELECT record_sig FROM external_sessions WHERE run_id = ?').get(runId) as { record_sig: string | null }).record_sig
const goal = () => listGoals(db).find((g) => g.id === goalId)!
const loose = (id: string) => looseRunRows(db, '/home', Object.values(REAL_SOURCES)).find((r) => r.id === id)!

describe('sessions Orbit started, read between its turns', () => {
  it('reads Working when its record shows a turn in progress written by another process after Orbit let it go', async () => {
    const id = await orbitRun(
      { turns: [turn(), turn({ userText: 'Asked in Claude', status: 'in_progress', assistantFinal: null, endedAt: null })], lastActivityAt: iso(Date.now() - 1_000) },
      { releasedAgo: 20 * MIN },
    )
    expect(getRun(db, id)!.status).toBe('idle')
    await watcher().scan()
    const run = getRun(db, id)!
    expect(run.status).toBe('running')
    expect(isObserved(run)).toBe(true)
    expect(runState(run, Date.now()).text).toBe('Working')
    expect(goal().status).toBe('working')
    expect(goalPlacement(goal(), Date.now()).column).toBe('working')
    // Orbit's own turn is not imported again.
    expect(listEventsForRun(db, id).filter((e) => e.type === 'message' && e.role === 'assistant')).toHaveLength(1)
  })

  it('a goal-less run continued elsewhere sits in Working on the board and imports the turn that finished there', async () => {
    const at = Date.now() - 5 * MIN
    const id = await orbitRun(
      { turns: [turn(), turn({ userText: 'Asked in a terminal', assistantFinal: 'Answered there', endedAt: iso(at) })], lastActivityAt: iso(at) },
      { goal: null, releasedAgo: 20 * MIN },
    )
    await watcher().scan()
    const run = getRun(db, id)!
    expect(isObserved(run)).toBe(true)
    expect(run.status).toBe('idle')
    const texts = listEventsForRun(db, id).flatMap((e) => (e.type === 'message' ? [e.text] : []))
    expect(texts.slice(-2)).toEqual(['Asked in a terminal', 'Answered there'])
    expect(texts.filter((t) => t === 'Placeholder answer')).toHaveLength(1)
    expect(loose(id).lastActivityAt).toBe(iso(at))

    // Now working there again: the card moves to Working.
    claude.history.set(run.nativeRef!, {
      turns: [turn(), turn({ userText: 'Asked in a terminal', assistantFinal: 'Answered there', endedAt: iso(at) }), turn({ status: 'in_progress', assistantFinal: null, endedAt: null })],
      lastActivityAt: iso(Date.now() - 1_000),
    })
    listed[0] = { ...listed[0]!, lastActivityAt: Date.now() - 1_000 }
    await watcher().scan()
    expect(getRun(db, id)!.status).toBe('running')
    expect(sessionPlacement(loose(id), Date.now())?.column).toBe('working')
  })

  it('reads In background with the names of the agents its record shows still running, while Orbit runs no turn', async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 2 * MIN), jobs: [agent('Review the diff'), agent('Run the suite')] })
    await watcher().scan()
    const run = getRun(db, id)!
    // Orbit's own process still holds it: the run stays Orbit's, idle, with its jobs.
    expect(isObserved(run)).toBe(false)
    expect(run.outside).toMatchObject({ driven: true })
    expect(run.status).toBe('idle')
    expect(run.outside!.jobs.map((j) => j.name)).toEqual(['Review the diff', 'Run the suite'])
    expect(runState(run, Date.now()).text).toBe('Working in background')
    expect(goal()).toMatchObject({ status: 'working', background: 2, jobs: ['Review the diff', 'Run the suite'] })
    expect(goalPlacement(goal(), Date.now())).toMatchObject({ column: 'working', background: 2 })
  })

  it('a goal-less run with agents running sits in Working, in background, on the board', async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 2 * MIN), jobs: [agent('Review the diff')] }, { goal: null })
    await watcher().scan()
    expect(sessionPlacement(loose(id), Date.now())).toMatchObject({ column: 'working', background: 1, jobs: ['Review the diff'] })
  })

  it("jobs a goal-less run's record listed long ago stay gone when Orbit's own event is newer", async () => {
    const old = Date.now() - BACKGROUND_STALE_AFTER_MS - MIN
    const id = await orbitRun({ turns: [turn({ endedAt: iso(old) })], lastActivityAt: iso(old), jobs: [agent('Review the diff')] }, { goal: null, endedAgo: Date.now() - old })
    await watcher().scan()
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(Date.now(), id)
    expect(getRun(db, id)!.outside!.jobs.map((j) => j.name)).toEqual(['Review the diff'])
    expect(sessionPlacement(loose(id), Date.now())).toMatchObject({ column: 'recent', background: 0 })
  })

  it("leaves Orbit's own active turn alone: its record is not read and its state is the supervisor's", async () => {
    const id = await orbitRun({ turns: [turn({ status: 'in_progress', assistantFinal: null, endedAt: null })], lastActivityAt: iso(Date.now() - 1_000), jobs: [agent('Review the diff')] })
    await watcher().scan()
    claude.emit(id, { type: 'turn.started' })
    expect(getRun(db, id)!.status).toBe('running')
    const reads = claude.callsOf('readHistory').length
    listed[0] = { ...listed[0]!, lastActivityAt: Date.now() }
    await watcher().scan()
    expect(claude.callsOf('readHistory')).toHaveLength(reads)
    const run = getRun(db, id)!
    expect(run).toMatchObject({ status: 'running', outside: { driven: true, jobs: [] } })
    expect(runState(run, Date.now()).text).toBe('Working')
  })

  it("a goal-less run's card reads Orbit's live turn, not the record it read before that turn began", async () => {
    const id = await orbitRun({ turns: [turn({ endedAt: iso(Date.now() - RECENT_MS) })], lastActivityAt: iso(Date.now() - RECENT_MS) }, { goal: null, endedAgo: RECENT_MS })
    // Its record not read yet: no record time, whatever Orbit's events say.
    expect(loose(id).recordActivityAt).toBeNull()
    await watcher().scan()
    // Read between turns: the record's last write is a day old.
    expect(Date.now() - Date.parse(loose(id).recordActivityAt!)).toBeGreaterThanOrEqual(RECENT_MS)
    claude.emit(id, { type: 'turn.started' })
    claude.emit(id, { type: 'message', role: 'assistant', text: 'Working on it', final: false })
    expect(sessionPlacement(loose(id), Date.now())).toMatchObject({ column: 'working', lastSeenWorking: false })
  })

  it("a turn in progress while Orbit's own process holds the session stays Orbit's", async () => {
    const id = await orbitRun({ turns: [turn(), turn({ status: 'in_progress', assistantFinal: null, endedAt: null })], lastActivityAt: iso(Date.now() - 1_000) })
    // An earlier process of Orbit's ended long ago; the one holding it now is Orbit's too (a background job woke it).
    claude.goneAt.set(id, Date.now() - 20 * 60_000)
    await watcher().scan()
    expect(getRun(db, id)).toMatchObject({ status: 'idle', outside: { driven: true } })
  })

  it("a turn Orbit's process left open when it was stopped is not read as continued elsewhere", async () => {
    // Written just before the process was stopped, and its exit lines within the slack after.
    const id = await orbitRun(
      { turns: [turn(), turn({ status: 'in_progress', assistantFinal: null, endedAt: null })], lastActivityAt: iso(Date.now() - 10 * MIN + RELEASE_SLACK_MS - 1_000) },
      { releasedAgo: 10 * MIN, endedAgo: 11 * MIN },
    )
    await watcher().scan()
    expect(getRun(db, id)).toMatchObject({ status: 'idle', outside: { driven: true } })
  })

  it('only exit lines after Orbit let it go (no new turn) leave it Orbit\'s', async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 1_000) }, { releasedAgo: 20 * MIN })
    await watcher().scan()
    expect(getRun(db, id)).toMatchObject({ status: 'idle', outside: { driven: true } })
  })

  it('Orbit continuing a run that was continued elsewhere takes it back: its own state wins again', async () => {
    const at = Date.now() - 5 * MIN
    const id = await orbitRun(
      { turns: [turn(), turn({ userText: 'Asked in a terminal', assistantFinal: 'Answered there', endedAt: iso(at) })], lastActivityAt: iso(at) },
      { releasedAgo: 20 * MIN },
    )
    await watcher().scan()
    expect(isObserved(getRun(db, id)!)).toBe(true)
    await sup.continueRun(id, msg('Back in Orbit'))
    const run = getRun(db, id)!
    expect(isObserved(run)).toBe(false)
    expect(run).toMatchObject({ status: 'running', outside: { driven: true } })
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['Back in Orbit'])
    expect(runState(run, Date.now()).text).toBe('Working')
  })

  it("Orbit's question, answered elsewhere in a turn then interrupted there, waits on no one, even once Orbit takes the session back", async () => {
    const id = await orbitRun(
      { turns: [turn(), turn({ userText: 'Answered in a terminal', status: 'in_progress', assistantFinal: null, endedAt: null })], lastActivityAt: iso(Date.now() - 1_000) },
      { releasedAgo: 20 * MIN },
    )
    // Orbit judged its own turn to end on a question.
    setWaitsOnYou(db, id, Date.now())
    expect(goal().status).toBe('needs_you')
    await watcher().scan()
    expect(isObserved(getRun(db, id)!)).toBe(true)
    // The turn there is interrupted: nothing is imported, yet the question was answered.
    const at = Date.now() - 500
    claude.history.set(getRun(db, id)!.nativeRef!, {
      turns: [turn(), turn({ userText: 'Answered in a terminal', status: 'interrupted', assistantFinal: null, endedAt: iso(at) })],
      lastActivityAt: iso(at),
    })
    listed[0] = { ...listed[0]!, lastActivityAt: at }
    await watcher().scan()
    const run = getRun(db, id)!
    expect(run).toMatchObject({ status: 'idle', waitsOnYou: false })
    expect(listEventsForRun(db, id).filter((e) => e.type === 'message' && e.role === 'assistant')).toHaveLength(1)
    expect(goal().status).not.toBe('needs_you')
    expect(runState(run, Date.now()).text).toBe('Finished in a terminal')
    // Orbit's judgment was dropped, not only outranked: Orbit driving the session again does not revive it.
    markDriven(db, id, Date.now())
    expect(getRun(db, id)!.waitsOnYou).toBe(false)
  })

  it("a judgment of Orbit's own turn that lands after the session was continued elsewhere does not count", async () => {
    const at = Date.now() - 5 * MIN
    const id = await orbitRun(
      { turns: [turn(), turn({ userText: 'Asked in a terminal', assistantFinal: 'Answered there', endedAt: iso(at) })], lastActivityAt: iso(at) },
      { releasedAgo: 20 * MIN },
    )
    await watcher().scan()
    expect(isObserved(getRun(db, id)!)).toBe(true)
    // The waiting job queued when Orbit's turn ended stores its answer only now.
    setWaitsOnYou(db, id, Date.now())
    expect(getRun(db, id)!.waitsOnYou).toBe(false)
    expect(goal().status).not.toBe('needs_you')
  })

  it("a session another process holds while Orbit's idle process still holds it is observed, its turns imported, and Orbit's process released", async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 20 * MIN) })
    const w = watcher()
    await w.scan()
    expect(getRun(db, id)).toMatchObject({ outside: { driven: true } })
    // Claude opens it and answers there; the listing has not moved yet, but a session another process holds is read
    // each scan.
    const ref = getRun(db, id)!.nativeRef!
    claude.history.set(ref, { turns: [turn(), turn({ userText: 'Asked in Claude', assistantFinal: 'Answered in Claude', endedAt: iso(Date.now() - 1_000) })], lastActivityAt: iso(Date.now() - 1_000) })
    setClaudeRunning(db, [ref], true)
    await w.scan()
    const run = getRun(db, id)!
    expect(isObserved(run)).toBe(true)
    expect(listEventsForRun(db, id).flatMap((e) => (e.type === 'message' ? [e.text] : [])).slice(-2)).toEqual(['Asked in Claude', 'Answered in Claude'])
    expect(claude.releasing.has(id)).toBe(true)
  })

  it('turns written while Orbit was closed are imported at the next launch, read once whatever the listing says', async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 30 * MIN) }, { releasedAgo: 40 * MIN })
    const w = watcher()
    await w.scan()
    expect(signatureOf(id)).not.toBeNull()
    // Orbit quit 25 minutes ago, with no process of its holding the session; Claude answered there since. The listing
    // does not move (its cursor already passed).
    claude.goneAt.delete(id)
    markQuit(db, Date.now() - 25 * MIN)
    const ref = getRun(db, id)!.nativeRef!
    claude.history.set(ref, { turns: [turn(), turn({ userText: 'While closed', assistantFinal: 'Answered while closed', endedAt: iso(Date.now() - 10 * MIN) })], lastActivityAt: iso(Date.now() - 10 * MIN) })
    // The same launch skips it: its listing did not move.
    await w.scan()
    expect(isObserved(getRun(db, id)!)).toBe(false)
    // Relaunch: a new supervisor reads the last quit, and the first scan reads it once.
    const relaunched = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini') }, () => {})
    await watcher(relaunched).scan()
    expect(isObserved(getRun(db, id)!)).toBe(true)
    expect(listEventsForRun(db, id).flatMap((e) => (e.type === 'message' ? [e.text] : [])).slice(-1)).toEqual(['Answered while closed'])
  })

  it("a turn Orbit's process left open at a crash is not read as elsewhere: its prompt is Orbit's", async () => {
    const id = await orbitRun({ turns: [], lastActivityAt: iso(Date.now() - 30 * MIN) }, { releasedAgo: 40 * MIN })
    claude.goneAt.delete(id)
    const ref = getRun(db, id)!.nativeRef!
    claude.history.set(ref, { turns: [turn({ status: 'in_progress', assistantFinal: null, endedAt: null })], lastActivityAt: iso(Date.now() - 1_000) })
    await watcher().scan()
    expect(getRun(db, id)).toMatchObject({ status: 'idle', outside: { driven: true } })
  })

  it("Orbit's own stopped process: a write after it let go is read as elsewhere, one before it is not", async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 30 * MIN) })
    await claude.stop(id)
    expect(sup.orbitHold(id)).toMatchObject({ held: false })
    const ref = getRun(db, id)!.nativeRef!
    claude.history.set(ref, { turns: [turn(), turn({ userText: 'Before', assistantFinal: 'Too early', endedAt: iso(Date.now() - 60 * MIN) })], lastActivityAt: iso(Date.now() - 60 * MIN) })
    listed[0] = { ...listed[0]!, lastActivityAt: Date.now() - 60 * MIN }
    await watcher().scan()
    expect(isObserved(getRun(db, id)!)).toBe(false)
    claude.goneAt.set(id, Date.now() - 20 * MIN)
    claude.history.set(ref, { turns: [turn(), turn({ userText: 'After', assistantFinal: 'Answered later', endedAt: iso(Date.now() - 1_000) })], lastActivityAt: iso(Date.now() - 1_000) })
    listed[0] = { ...listed[0]!, lastActivityAt: Date.now() - 1_000 }
    await watcher().scan()
    expect(isObserved(getRun(db, id)!)).toBe(true)
  })

  it('a record that cannot be found keeps what was read before', async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 2 * MIN), jobs: [agent('Review the diff')] })
    await watcher().scan()
    expect(getRun(db, id)!.outside!.jobs).toHaveLength(1)
    claude.history.delete(getRun(db, id)!.nativeRef!)
    await watcher().scan()
    expect(getRun(db, id)!.outside!.jobs).toHaveLength(1)
  })

  it('a turn Orbit starts hides the jobs its record showed between turns', async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 2 * MIN), jobs: [agent('Review the diff')] })
    await watcher().scan()
    expect(getRun(db, id)!.outside!.jobs).toHaveLength(1)
    await sup.continueRun(id, msg('Next'))
    expect(db.prepare('SELECT background_job_list FROM external_sessions WHERE run_id = ?').get(id)).toEqual({ background_job_list: null })
    claude.emit(id, { type: 'turn.completed' })
    expect(getRun(db, id)).toMatchObject({ status: 'idle', outside: { jobs: [] } })
  })

  it('keeps one session row per run: a fresh start under a new session moves it', async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 2 * MIN) })
    const rows = () => db.prepare('SELECT native_ref FROM external_sessions WHERE run_id = ?').all(id) as { native_ref: string }[]
    expect(rows()).toHaveLength(1)
    setNativeRef(db, id, '11111111-2222-4333-8444-555555555555')
    expect(rows()).toEqual([{ native_ref: '11111111-2222-4333-8444-555555555555' }])
    expect(listForGoal(db, goalId).filter((r) => r.id === id)).toHaveLength(1)
  })

  it("Orbit taking back a session continued elsewhere never continues through its stale idle process", async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 20 * MIN) })
    const ref = getRun(db, id)!.nativeRef!
    claude.history.set(ref, { turns: [turn(), turn({ userText: 'Asked in Claude', assistantFinal: 'Answered in Claude', endedAt: iso(Date.now() - 5 * MIN) })], lastActivityAt: iso(Date.now() - 5 * MIN) })
    setClaudeRunning(db, [ref], true)
    await watcher().scan()
    expect(isObserved(getRun(db, id)!)).toBe(true)
    expect(claude.live.has(id)).toBe(true)
    // Claude closed it; Orbit continues: its old process is stopped first, so the resume reads the session afresh.
    setClaudeRunning(db, [ref], false)
    await sup.continueRun(id, msg('Back here'))
    const order = claude.calls.filter((c) => c.method === 'stop' || c.method === 'resume' || c.method === 'send').map((c) => c.method)
    expect(order).toEqual(['stop', 'resume', 'send'])
  })

  it('a session Orbit drives is not read again while its listing has not moved and nothing else holds it', async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 20 * MIN) })
    const w = watcher()
    await w.scan()
    const reads = claude.callsOf('readHistory').length
    await w.scan()
    expect(claude.callsOf('readHistory')).toHaveLength(reads)
    expect(getRun(db, id)).toMatchObject({ outside: { driven: true } })
  })

  it("a short turn another process finished while Orbit's idle process holds the session is imported", async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 20 * MIN) })
    expect(claude.live.has(id)).toBe(true)
    const ref = getRun(db, id)!.nativeRef!
    const ended = Date.now() - 10_000
    claude.history.set(ref, { turns: [turn(), turn({ userText: 'Quick one', assistantFinal: 'Quick answer', endedAt: iso(ended) })], lastActivityAt: iso(ended) })
    listed[0] = { ...listed[0]!, lastActivityAt: ended }
    await watcher().scan()
    expect(isObserved(getRun(db, id)!)).toBe(true)
    expect(listEventsForRun(db, id).flatMap((e) => (e.type === 'message' ? [e.text] : [])).slice(-1)).toEqual(['Quick answer'])
    // Another process wrote it: Orbit's idle process is released.
    expect(claude.releasing.has(id)).toBe(true)
  })

  it("Orbit's own turn, its answer stored, is not read as another process's while its process holds the session", async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 20 * MIN) }, { endedAgo: 25 * MIN })
    const ref = getRun(db, id)!.nativeRef!
    // A background job woke Orbit's process: its answer reached Orbit as the turn ran.
    claude.emit(id, { type: 'turn.started' })
    claude.emit(id, { type: 'message', role: 'assistant', text: 'Woken answer', final: true })
    claude.emit(id, { type: 'turn.completed' })
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(Date.now() - 20 * MIN, id)
    claude.history.set(ref, { turns: [turn(), turn({ userText: 'notification', assistantFinal: 'Woken answer', endedAt: iso(Date.now() - 10_000) })], lastActivityAt: iso(Date.now() - 10_000) })
    listed[0] = { ...listed[0]!, lastActivityAt: Date.now() - 10_000 }
    await watcher().scan()
    expect(getRun(db, id)).toMatchObject({ outside: { driven: true } })
  })

  it('a holder an older launch recorded, with nothing written since Orbit\'s last word, leaves the run Orbit\'s', async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 40 * MIN) }, { endedAgo: 30 * MIN })
    setClaudeRunning(db, [getRun(db, id)!.nativeRef!], true)
    await watcher().scan()
    expect(getRun(db, id)).toMatchObject({ status: 'idle', outside: { driven: true } })
    // The next launch's first registry read, which does not show it held, marks it gone.
    expect(claudeHeldOnly(db, new Set())).toBe(1)
    expect(db.prepare('SELECT desktop_running FROM external_sessions WHERE run_id = ?').get(id)).toEqual({ desktop_running: 0 })
  })

  it("a released child's events never move a run that is observed now", async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 20 * MIN) })
    const ref = getRun(db, id)!.nativeRef!
    claude.history.set(ref, { turns: [turn(), turn({ userText: 'Asked in Claude', assistantFinal: 'Answered in Claude', endedAt: iso(Date.now() - 5 * MIN) })], lastActivityAt: iso(Date.now() - 5 * MIN) })
    setClaudeRunning(db, [ref], true)
    await watcher().scan()
    const before = listEventsForRun(db, id).length
    claude.emit(id, { type: 'turn.started' })
    claude.emit(id, { type: 'message', role: 'assistant', text: 'From the old process', final: true })
    claude.emit(id, { type: 'turn.completed' })
    expect(listEventsForRun(db, id)).toHaveLength(before)
    expect(getRun(db, id)!.status).toBe('idle')
  })

  it("at relaunch the first registry read marks every session it does not show held gone; a driven run's jobs ignore it", async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 2 * MIN) })
    const ownRef = getRun(db, id)!.nativeRef!
    // An outside session a dead desktop process held, its jobs stored by an earlier launch.
    const outsideRef = '22222222-3333-4444-8555-666666666666'
    const { id: outside } = upsertExternalSession(db, { provider: 'claude', nativeRef: outsideRef, folder, title: null, firstMessage: 'x', lastActivityAt: Date.now() - MIN })
    setTrackedRecord(db, outside, { lastTurn: 'completed', recordActivityAt: Date.now() - MIN, awaitingUser: false, jobsText: jobsText([agent('Old agent')]), sig: null })
    setClaudeRunning(db, [ownRef, outsideRef], true)
    setOwnRecord(db, id, { lastTurn: 'completed', recordActivityAt: Date.now() - MIN, jobsText: jobsText([agent('Own agent')]) })
    // The registry shows only another session held: both are gone. The outside session's jobs died with its process;
    // the driven run's run in Orbit's own process, which the registry never shows.
    expect(claudeHeldOnly(db, new Set(['33333333-3333-4444-8555-666666666666']))).toBe(2)
    expect(getExternalSession(db, outside)).toMatchObject({ processRunning: false, jobs: [] })
    expect(getRun(db, id)!.outside!.jobs).toHaveLength(1)
    // Shown held: left as it is.
    setClaudeRunning(db, [outsideRef], true)
    expect(claudeHeldOnly(db, new Set([outsideRef]))).toBe(0)
  })

  it("a foreign answer that ended inside the slack while Orbit's process holds the session is read again, then imported", async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 20 * MIN) })
      const ref = getRun(db, id)!.nativeRef!
      const ended = Date.now() - 2_000
      claude.history.set(ref, { turns: [turn(), turn({ userText: 'Quick one', assistantFinal: 'Quick answer', endedAt: iso(ended) })], lastActivityAt: iso(ended) })
      listed[0] = { ...listed[0]!, lastActivityAt: ended }
      const w = watcher()
      await w.scan()
      expect(isObserved(getRun(db, id)!)).toBe(false)
      expect(signatureOf(id)).toBeNull()
      // The slack passes with nothing new written and the listing unmoved: read again, and now it is another's.
      vi.setSystemTime(Date.now() + RELEASE_SLACK_MS)
      await w.scan()
      expect(isObserved(getRun(db, id)!)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it("a released child's heartbeat never touches a run that is observed now", async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 20 * MIN) })
    const ref = getRun(db, id)!.nativeRef!
    claude.history.set(ref, { turns: [turn(), turn({ userText: 'Asked in Claude', assistantFinal: 'Answered in Claude', endedAt: iso(Date.now() - 5 * MIN) })], lastActivityAt: iso(Date.now() - 5 * MIN) })
    setClaudeRunning(db, [ref], true)
    await watcher().scan()
    const before = getRun(db, id)!.lastEventAt
    // Past the heartbeat throttle, so a heartbeat that reached the run would move its last activity.
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + TOUCH_EVERY_MS + 1_000)
      claude.emit(id, { type: 'heartbeat' })
      expect(getRun(db, id)!.lastEventAt).toBe(before)
    } finally {
      vi.useRealTimers()
    }
  })

  it("a turn another process finished while Orbit's process held the session, unread until that process stopped, is imported", async () => {
    const id = await orbitRun({ turns: [turn()], lastActivityAt: iso(Date.now() - 20 * MIN) })
    const ref = getRun(db, id)!.nativeRef!
    const ended = Date.now() - 3 * MIN
    claude.history.set(ref, { turns: [turn(), turn({ userText: 'Quick one', assistantFinal: 'Quick answer', endedAt: iso(ended) })], lastActivityAt: iso(ended) })
    listed[0] = { ...listed[0]!, lastActivityAt: ended }
    // No scan while Orbit's process held it; the process stops a minute later, after the turn ended.
    await claude.stop(id)
    claude.goneAt.set(id, Date.now() - MIN)
    await watcher().scan()
    expect(isObserved(getRun(db, id)!)).toBe(true)
    expect(listEventsForRun(db, id).flatMap((e) => (e.type === 'message' ? [e.text] : [])).slice(-1)).toEqual(['Quick answer'])
  })
})
