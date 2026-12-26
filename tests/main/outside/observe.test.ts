// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fileOutsideSession } from '../../../src/main/outside/file'
import * as runs from '../../../src/main/store/runs'
import { applyOwnRecord, applyRecord, OBSERVE_PER_SCAN, observeTrackedSessions, refreshJobs, runningStep } from '../../../src/main/outside/observe'
import type { OutsideSession } from '../../../src/main/outside/sources/types'
import { watcherDeps } from './fakeSources'
import { SessionWatcher } from '../../../src/main/outside/watcher'
import type { Housekeeper } from '../../../src/main/housekeeping'
import { dbPath } from '../../../src/main/paths'
import { SUBAGENT_QUIET_MS } from '../../../src/main/providers/codex/subagents'
import { FakeAdapter } from '../../../src/main/providers/fake'
import type { ProviderHistory, ProviderHistoryTurn } from '../../../src/main/providers/types'
import { openDb } from '../../../src/main/store/db'
import { getExternalSession, markDismissed, markDriven, markFiled, markOutsideResultSeen, observedRecord, setClaudeRunning, setObservedRecord, unmarkDriven, upsertExternalSession } from '../../../src/main/store/external'
import {
  appendEvent, createRun, getRun, listEventsForRun, listBoardRuns, listOpenPendingForRun, openPending, setRunStatus, setWaitsOnYou,
} from '../../../src/main/store/runs'
import { ROUTE_SWITCH_REFUSED, RunSupervisor } from '../../../src/main/supervisor'
import { runState } from '../../../src/shared/runs'
import { DEFAULT_MODEL, setDiscovered } from '../../../src/shared/models'
import { BACKGROUND_STALE_AFTER_MS, OUTSIDE_STALE_AFTER_MS } from '../../../src/shared/status'
import type { BackgroundJob, Provider, Run } from '../../../src/shared/types'
import { fakeJobs } from '../../fakeJobs'
import { msg } from '../helpers'

let root: string
let folder: string
let db: DatabaseSync
let claude: FakeAdapter
let codex: FakeAdapter
let gemini: FakeAdapter
let dot: FakeAdapter
let sup: RunSupervisor
/** How many times the supervisor and the watcher told the views a run changed. */
let broadcasts: number

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-observe-'))
  process.env['ORBIT_HOME'] = root
  folder = join(root, 'outside-folder')
  mkdirSync(folder)
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  codex = new FakeAdapter('codex')
  gemini = new FakeAdapter('gemini')
  dot = new FakeAdapter('dot')
  broadcasts = 0
  sup = new RunSupervisor(db, { claude, codex, gemini, copilot: new FakeAdapter('copilot'), dot }, () => void broadcasts++)
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

let refs = 0
const nextRef = () => `0000000${refs}-0000-4000-8000-${String(++refs).padStart(12, '0')}`

const iso = (ms: number) => new Date(ms).toISOString()

/** A turn's recorded end stays the same however often the record is read. */
const ENDED = iso(Date.now() - 10 * 60_000)

const turn = (over: Partial<ProviderHistoryTurn> = {}): ProviderHistoryTurn => ({
  userText: 'Placeholder question',
  status: 'completed',
  assistantFinal: 'Placeholder answer',
  startedAt: null,
  endedAt: ENDED,
  ...over,
})

const adapterFor = (provider: Provider) => ({ claude, codex, gemini, copilot: new FakeAdapter('copilot'), dot })[provider]

/** Calls that would start or drive a CLI (anything but reading the record). */
const driving = (a: FakeAdapter) => a.calls.filter((c) => c.method !== 'readHistory')

/** Files an outside session whose record holds `history`, the way Chad's click does. */
async function fileWith(history: Omit<ProviderHistory, 'precision'> & Partial<Pick<ProviderHistory, 'precision'>>, over: Partial<OutsideSession> = {}): Promise<Run> {
  const s: OutsideSession = {
    provider: 'claude',
    nativeRef: nextRef(),
    folder,
    title: 'Placeholder outside session',
    firstMessage: 'Placeholder outside ask',
    lastActivityAt: Date.now() - 60_000,
    startedIn: 'claude',
    ...over,
  }
  adapterFor(s.provider).history.set(s.nativeRef, history)
  const { id } = upsertExternalSession(db, s)
  const run = await fileOutsideSession(db, id, { readHistory: (p, ref) => sup.readHistory(p, ref), log: () => {} })
  return getRun(db, run.id)!
}

function watcher(housekeeper: Housekeeper | null = null): SessionWatcher {
  return new SessionWatcher(db, watcherDeps({
    listClaude: null,
    listCodex: null,
    housekeeper: () => housekeeper,
    readHistory: (p, ref) => sup.readHistory(p, ref),
    onChange: () => {},
    onRunChange: () => void broadcasts++,
    log: () => {},
  }))
}

/** An observed run filed straight in the store (no record read yet), for applyRecord on its own. */
function createObserved(): string {
  const ref = nextRef()
  const { id } = upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder, title: null, firstMessage: 'x', lastActivityAt: Date.now() - 60_000 })
  const run = createRun(db, {
    instruction: 'x', provider: 'claude', model: 'unknown', effort: null, permissionProfile: 'auto', folder,
  })
  db.prepare('UPDATE runs SET native_ref = ? WHERE id = ?').run(ref, run.id)
  markFiled(db, id, run.id)
  setObservedRecord(db, run.id, { lastTurn: 'completed', recordActivityAt: null, importedThrough: null, jobsText: null })
  return run.id
}

const messages = (runId: string) => listEventsForRun(db, runId, { type: 'message' })
/** The run's external.driven markers: Orbit taking the session over. */
const drivenMarkers = (runId: string) => listEventsForRun(db, runId).filter((e) => e.type === 'external.driven')

describe('observing filed outside sessions', () => {
  it('asks for messages only when matching imports and detecting a continuation', async () => {
    const history = { precision: 'ms' as const, turns: [turn()], lastActivityAt: iso(Date.now() + 1000) }
    const filed = await fileWith(history)
    const own = await sup.startRun('claude', msg('Draft'), { folder })
    claude.emit(own.id, { type: 'turn.completed' })
    const events = vi.spyOn(runs, 'listEventsForRun')
    try {
      applyRecord(db, filed.id, history)
      applyOwnRecord(db, own.id, history, { held: true, releasedAt: 0 })
      expect(events.mock.calls.map(([, id, opts]) => [id, opts])).toEqual([
        [filed.id, { type: 'message' }], [own.id, { type: 'message' }],
      ])
    } finally {
      events.mockRestore()
    }
  })

  it('a new completed turn in the record appears in its thread', async () => {
    const run = await fileWith({ turns: [turn({ userText: 'First question', assistantFinal: 'First answer' })], lastActivityAt: iso(Date.now() - 10 * 60_000) })
    db.prepare('UPDATE runs SET output_seen_at = ? WHERE id = ?').run(Date.now(), run.id)
    const w = watcher()

    // Nothing new in the record: nothing changes, and seen output stays seen.
    await w.scan()
    expect(messages(run.id)).toHaveLength(2)
    expect(getRun(db, run.id)!.outputSeenAt).not.toBeNull()

    const activity = Date.now() - 5 * 60_000
    claude.history.set(run.nativeRef!, {
      turns: [
        turn({ userText: 'First question', assistantFinal: 'First answer' }),
        turn({ userText: 'Second question', assistantFinal: 'Second answer', endedAt: iso(activity) }),
      ],
      lastActivityAt: iso(activity),
    })
    broadcasts = 0
    await w.scan()

    expect(messages(run.id)).toEqual([
      { type: 'message', role: 'user', text: 'First question', final: true, replayed: true },
      { type: 'message', role: 'assistant', text: 'First answer', final: true, replayed: true },
      { type: 'message', role: 'user', text: 'Second question', final: true, replayed: true },
      { type: 'message', role: 'assistant', text: 'Second answer', final: true, replayed: true },
    ])
    const after = getRun(db, run.id)!
    // New output to see; the run's last activity is the record's, not the scan's.
    expect(after).toMatchObject({ status: 'idle', hasOutput: true, outputSeenAt: null, lastEventAt: iso(activity) })
    expect(after.outside).toMatchObject({ startedIn: 'claude', driven: false, lastTurn: 'completed', recordActivityAt: iso(activity) })
    expect(broadcasts).toBe(1)

    // A rescan of the same record imports nothing twice.
    await w.scan()
    expect(messages(run.id)).toHaveLength(4)
    expect(driving(claude)).toEqual([])
  })

  it('a completed turn with no recorded end, newer than the mark, is imported once at the record activity', async () => {
    const run = await fileWith({
      // An older completed turn with no end, before the imported one: never imported later.
      turns: [turn({ userText: 'Old unended', assistantFinal: 'Old unended answer', endedAt: null }), turn({ userText: 'First question', assistantFinal: 'First answer' })],
      lastActivityAt: ENDED,
    })
    const w = watcher()
    await w.scan()
    expect(messages(run.id).map((m) => m.type === 'message' && m.text)).toEqual(['First question', 'First answer'])

    const activity = Date.now() - 4 * 60_000
    claude.history.set(run.nativeRef!, {
      turns: [
        turn({ userText: 'Old unended', assistantFinal: 'Old unended answer', endedAt: null }),
        turn({ userText: 'First question', assistantFinal: 'First answer' }),
        turn({ userText: 'Unended question', assistantFinal: 'Unended answer', endedAt: null }),
      ],
      lastActivityAt: iso(activity),
    })
    await w.scan()
    expect(messages(run.id).map((m) => m.type === 'message' && m.text)).toEqual(['First question', 'First answer', 'Unended question', 'Unended answer'])
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: true })

    // Read again, and with a later turn after it: the unended turn is never imported twice.
    await w.scan()
    const later = Date.now() - 3 * 60_000
    claude.history.set(run.nativeRef!, {
      turns: [
        turn({ userText: 'Old unended', assistantFinal: 'Old unended answer', endedAt: null }),
        turn({ userText: 'First question', assistantFinal: 'First answer' }),
        turn({ userText: 'Unended question', assistantFinal: 'Unended answer', endedAt: null }),
        turn({ userText: 'Third question', assistantFinal: 'Third answer', endedAt: iso(later) }),
      ],
      lastActivityAt: iso(later),
    })
    await w.scan()
    await w.scan()
    expect(messages(run.id).map((m) => m.type === 'message' && m.text)).toEqual([
      'First question', 'First answer', 'Unended question', 'Unended answer', 'Third question', 'Third answer',
    ])
  })

  it('a Codex turn ending in the same second as the mark is imported, and nothing twice', async () => {
    const second = Math.floor((Date.now() - 10 * 60_000) / 1000) * 1000
    const run = await fileWith(
      { turns: [turn({ userText: 'First question', assistantFinal: 'First answer', endedAt: iso(second) })], lastActivityAt: iso(second), precision: 's' },
      { provider: 'codex', nativeRef: '019a0000-0000-7000-8000-0000000000cc', startedIn: 'terminal' },
    )
    codex.history.set(run.nativeRef!, {
      turns: [
        turn({ userText: 'First question', assistantFinal: 'First answer', endedAt: iso(second) }),
        turn({ userText: 'Quick follow-up', assistantFinal: 'Quick answer', endedAt: iso(second) }),
      ],
      lastActivityAt: iso(second),
      precision: 's',
    })
    const w = watcher()
    await w.scan()
    await w.scan()
    expect(messages(run.id).map((m) => m.type === 'message' && m.text)).toEqual(['First question', 'First answer', 'Quick follow-up', 'Quick answer'])
  })

  it('a Codex turn imported with its live voice delegation wrapper is not imported again once the record unwraps it', async () => {
    // Before the adapter unwrapped delegations, a delegated turn was imported with the wrapper around the request.
    const wrapped = '<realtime_delegation>\n  <input>First question</input>\n  <transcript_delta>user: First question</transcript_delta>\n</realtime_delegation>'
    const second = Math.floor((Date.now() - 10 * 60_000) / 1000) * 1000
    const run = await fileWith(
      { turns: [turn({ userText: wrapped, assistantFinal: 'First answer', endedAt: iso(second) })], lastActivityAt: iso(second), precision: 's' },
      { provider: 'codex', nativeRef: '019a0000-0000-7000-8000-0000000000dd', startedIn: 'terminal' },
    )
    codex.history.set(run.nativeRef!, {
      turns: [
        turn({ userText: 'First question', assistantFinal: 'First answer', endedAt: iso(second) }),
        turn({ userText: 'Quick follow-up', assistantFinal: 'Quick answer', endedAt: iso(second) }),
      ],
      lastActivityAt: iso(second),
      precision: 's',
    })
    const w = watcher()
    await w.scan()
    await w.scan()
    expect(messages(run.id).map((m) => m.type === 'message' && m.text)).toEqual([wrapped, 'First answer', 'Quick follow-up', 'Quick answer'])
  })

  it('matches an already imported Codex answer with a memory footer against the normalized history', async () => {
    const at = iso(Math.floor((Date.now() - 10 * 60_000) / 1000) * 1000)
    const first = turn({ userText: 'First question', assistantFinal: 'First answer', endedAt: at })
    const stored = `${first.assistantFinal}<oai-mem-citation><citation_entries></citation_entries><rollout_ids></rollout_ids></oai-mem-citation>`
    const run = await fileWith(
      { turns: [{ ...first, assistantFinal: stored }], lastActivityAt: at, precision: 's' },
      { provider: 'codex', nativeRef: '019a0000-0000-7000-8000-0000000000cc', startedIn: 'terminal' },
    )
    const next = turn({ userText: 'Follow-up', assistantFinal: 'Next answer', endedAt: at })
    const history: ProviderHistory = { turns: [first, next], lastActivityAt: at, precision: 's' }
    applyRecord(db, run.id, history)
    applyRecord(db, run.id, history)
    expect(messages(run.id).map((m) => m.type === 'message' && m.text)).toEqual(['First question', stored, 'Follow-up', 'Next answer'])
  })

  it('does not import a clean reply ending with a literal citation example twice', async () => {
    const at = iso(Math.floor((Date.now() - 60_000) / 1000) * 1000)
    const text = 'Example: <oai-mem-citation><citation_entries></citation_entries><rollout_ids></rollout_ids></oai-mem-citation>'
    const history: ProviderHistory = { turns: [turn({ userText: 'Show me', assistantFinal: text, endedAt: at })], lastActivityAt: at, precision: 's' }
    const run = await fileWith(history, { provider: 'codex', nativeRef: '019a0000-0000-7000-8000-0000000000cc', startedIn: 'terminal' })
    applyRecord(db, run.id, history)
    applyRecord(db, run.id, history)
    expect(messages(run.id).map((m) => m.type === 'message' && m.text)).toEqual(['Show me', text])
  })

  it('the same question and answer asked again hours later is imported again', async () => {
    const first = Date.now() - 5 * 3_600_000
    const run = await fileWith({ turns: [turn({ endedAt: iso(first) })], lastActivityAt: iso(first) })
    expect(messages(run.id)).toHaveLength(2)

    const again = Date.now() - 10 * 60_000
    claude.history.set(run.nativeRef!, { turns: [turn({ endedAt: iso(first) }), turn({ endedAt: iso(again) })], lastActivityAt: iso(again) })
    const w = watcher()
    await w.scan()
    await w.scan()
    expect(messages(run.id).map((m) => m.type === 'message' && m.text)).toEqual([
      'Placeholder question', 'Placeholder answer', 'Placeholder question', 'Placeholder answer',
    ])
  })

  it('a slow read of an older record landing after a newer one changes nothing', () => {
    const run = createObserved()
    const newer = Date.now() - 5 * 60_000
    expect(
      applyRecord(db, run, { precision: 'ms', turns: [turn(), turn({ userText: 'Newer', assistantFinal: 'Newer answer', endedAt: iso(newer) })], lastActivityAt: iso(newer) }),
    ).toBe(true)
    const before = { run: getRun(db, run)!, record: observedRecord(db, run) }

    // Read before the newer one, it lands after: the in-progress turn it shows is long done.
    const older = Date.now() - 8 * 60_000
    expect(
      applyRecord(db, run, { precision: 'ms', turns: [turn(), turn({ status: 'in_progress', assistantFinal: null, endedAt: null })], lastActivityAt: iso(older) }),
    ).toBe(false)
    expect(getRun(db, run)).toEqual(before.run)
    expect(observedRecord(db, run)).toEqual(before.record)
  })

  it('a failed Codex child lookup keeps the stored jobs still heard from, never one that had aged out', () => {
    const run = createObserved()
    const now = Date.now()
    const agent = (id: string, startedAt: number, activityAt: number | null): BackgroundJob => ({
      id, kind: 'agent', name: id, startedAt: iso(startedAt),
      activity: activityAt === null ? null : { tool: null, text: null, at: iso(activityAt) },
    })
    const fresh = agent('fresh', now - 2 * SUBAGENT_QUIET_MS, now - 60_000)
    const freshStart = agent('fresh-start', now - 60_000, null)
    const quiet = agent('quiet', now - 60_000, now - SUBAGENT_QUIET_MS - 60_000)
    const quietStart = agent('quiet-start', now - SUBAGENT_QUIET_MS - 60_000, null)
    setObservedRecord(db, run, { lastTurn: 'completed', recordActivityAt: null, importedThrough: null, jobsText: JSON.stringify([fresh, freshStart, quiet, quietStart]) })
    // The parent wrote just now, but its children could not be listed.
    applyRecord(db, run, { precision: 'ms', turns: [turn()], lastActivityAt: iso(now), jobsUnread: true })
    expect(JSON.parse(observedRecord(db, run)!.jobsText!)).toEqual([fresh, freshStart])
  })

  it('an in-progress record shows working while its turn is live, and stops working once it is not', async () => {
    const run = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000) })
    expect(getRun(db, run.id)!.status).toBe('idle')

    const activity = Date.now() - 60_000
    claude.history.set(run.nativeRef!, {
      turns: [turn(), turn({ userText: 'Still going', status: 'in_progress', assistantFinal: null, endedAt: null })],
      lastActivityAt: iso(activity),
    })
    await watcher().scan()

    const working = getRun(db, run.id)!
    expect(working).toMatchObject({ status: 'running', lastEventAt: iso(activity) })
    expect(working.outside).toMatchObject({ lastTurn: 'in_progress' })
    const state = (now: number) => {
      vi.setSystemTime(now)
      return runState(getRun(db, run.id)!, now).text
    }
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      expect(state(Date.now())).toBe('Working')
      // An outside session is not Orbit's to hear from every few seconds: with no process signal, its record decides,
      // working through a short quiet and stopped after a long one, never "working" while silent.
      expect(state(activity + OUTSIDE_STALE_AFTER_MS - 60_000)).toBe('Working')
      expect(state(activity + OUTSIDE_STALE_AFTER_MS + 1000)).toBe('Stopped in Claude')
      // Its Claude process runs (the registry): working however long the record is silent.
      setClaudeRunning(db, [run.nativeRef!], true)
      expect(state(activity + 3 * OUTSIDE_STALE_AFTER_MS)).toBe('Working')
      // Gone: stopped at once.
      setClaudeRunning(db, [run.nativeRef!], false)
      expect(state(activity + 1000)).toBe('Stopped in Claude')
      setClaudeRunning(db, [run.nativeRef!], null)
    } finally {
      vi.useRealTimers()
    }

    // The turn finishes in the official app: the run is idle with the new answer.
    claude.history.set(run.nativeRef!, {
      turns: [turn(), turn({ userText: 'Still going', assistantFinal: 'Done now', endedAt: iso(Date.now() - 30_000) })],
      lastActivityAt: iso(Date.now() - 30_000),
    })
    await watcher().scan()
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: true })
    expect(messages(run.id).at(-1)).toEqual({ type: 'message', role: 'assistant', text: 'Done now', final: true, replayed: true })
  })

  it("a filed session's running turn stores its latest step; a step that moved is a change, and the turn's end clears it", () => {
    const run = createObserved()
    const running = (step: ProviderHistory['step'], at: number): ProviderHistory => ({
      turns: [turn({ status: 'in_progress', assistantFinal: null, endedAt: null })],
      lastActivityAt: iso(at),
      precision: 'ms',
      ...(step ? { step } : {}),
    })
    const at = Date.now() - 30_000
    const edit = { tool: { name: 'Edit', summary: 'SessionCard.tsx' }, text: null }
    expect(applyRecord(db, run, running(edit, at))).toBe(true)
    expect(JSON.parse(observedRecord(db, run)!.stepText!)).toEqual(edit)
    expect(applyRecord(db, run, running(edit, at))).toBe(false)
    // Only the step moved (the record's newest write the same): still a change the board must see.
    expect(applyRecord(db, run, running({ tool: null, text: 'Running the tests' }, at))).toBe(true)
    expect(JSON.parse(observedRecord(db, run)!.stepText!)).toEqual({ tool: null, text: 'Running the tests' })
    expect(applyRecord(db, run, { turns: [turn()], lastActivityAt: iso(at + 1_000), precision: 'ms' })).toBe(true)
    expect(observedRecord(db, run)!.stepText).toBeNull()
    // Continued in Orbit: its step is Orbit's own events' from then, so what the record showed is dropped.
    applyRecord(db, run, running(edit, at + 2_000))
    markDriven(db, run, Date.now())
    expect(db.prepare('SELECT session_step FROM external_sessions WHERE run_id = ?').get(run)).toEqual({ session_step: null })
  })

  it('a filed session whose turn ended with jobs still running works in background', async () => {
    const run = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 60_000) })
    claude.history.set(run.nativeRef!, { turns: [turn()], lastActivityAt: iso(Date.now() - 30_000), jobs: fakeJobs(2) })
    await watcher().scan()
    expect(getRun(db, run.id)!.outside).toMatchObject({ jobs: fakeJobs(2) })
    expect(runState(getRun(db, run.id)!, Date.now()).text).toBe('Working in background')
    // The jobs report back: it is no longer working.
    claude.history.set(run.nativeRef!, { turns: [turn()], lastActivityAt: iso(Date.now() - 10_000) })
    await watcher().scan()
    expect(getRun(db, run.id)!.outside!.jobs).toEqual([])
    expect(runState(getRun(db, run.id)!, Date.now()).text).not.toBe('Working in background')
  })

  describe('a last turn that asks in text', () => {
    const ASK = 'Placeholder plan. Which of the two placeholder options should I take?'
    /** A housekeeper answering the waiting task with `waits()`, counting its calls. */
    function judging(waits: () => boolean) {
      const calls: string[] = []
      const hk: Housekeeper = {
        async run<T>(task: string) {
          calls.push(task)
          return { value: { waiting: waits() } as T, model: 'fake', backend: 'claude', ms: 1 }
        },
      }
      return { hk, calls }
    }
    const asking = (at: number): Omit<ProviderHistory, 'precision'> => ({ turns: [turn({ assistantFinal: ASK, endedAt: iso(at) })], lastActivityAt: iso(at) })
    async function scanAndJudge(w: SessionWatcher): Promise<void> {
      await w.scan()
      await w.waitingSettled()
    }

    it('in a filed session Orbit only observes waits on Chad, until a newer record', async () => {
      const at = Date.now() - 60_000
      const run = await fileWith(asking(at))
      db.prepare('UPDATE runs SET output_seen_at = ? WHERE id = ?').run(Date.now(), run.id)
      expect(getRun(db, run.id)!.waitsOnYou).toBe(false)

      const { hk, calls } = judging(() => true)
      broadcasts = 0
      await scanAndJudge(watcher(hk))
      expect(calls).toEqual(['waiting'])
      expect(getRun(db, run.id)!.waitsOnYou).toBe(true)
      expect(broadcasts).toBeGreaterThan(0)
      // Its status line says so too, not that it finished in its thread.
      expect(runState(getRun(db, run.id)!, Date.now())).toEqual({ text: 'Waiting for you', tone: 'tertiary' })
      // A reply that failed to reach it (its continuation failed before resume) reads Failed, not still waiting.
      db.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").run(run.id)
      expect(runState(getRun(db, run.id)!, Date.now()).text).toBe('Failed')
      db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(run.id)

      // Orbit continues it: its own turns are judged as they end, so the session's judgment stops counting.
      markDriven(db, run.id, Date.now())
      expect(getRun(db, run.id)!.waitsOnYou).toBe(false)
      unmarkDriven(db, run.id)
      expect(getRun(db, run.id)!.waitsOnYou).toBe(true)

      // A newer record (Chad answered where it runs) stops the judgment counting at once, before it is judged again.
      const later = Date.now() - 30_000
      applyRecord(db, run.id, {
        turns: [turn({ assistantFinal: ASK, endedAt: iso(at) }), turn({ userText: 'Option one', assistantFinal: 'Done.', endedAt: iso(later) })],
        lastActivityAt: iso(later),
        precision: 'ms',
      })
      expect(getRun(db, run.id)!.waitsOnYou).toBe(false)
      expect(runState(getRun(db, run.id)!, Date.now()).text).toBe('Finished in Claude')
    })

    it('in a filed session puts its board card in Needs you', async () => {
      const at = Date.now() - 60_000
      const nativeRef = nextRef()
      claude.history.set(nativeRef, asking(at))
      const { id } = upsertExternalSession(db, {
        provider: 'claude', nativeRef, folder, title: 'Placeholder loose session', firstMessage: 'x', lastActivityAt: at, startedIn: 'claude',
      })
      const run = await fileOutsideSession(db, id, { readHistory: (p, ref) => sup.readHistory(p, ref), log: () => {} })
      const reason = () => listBoardRuns(db).find((r) => r.run.id === run.id)!.waitingReason
      expect(reason()).toBeUndefined()

      await scanAndJudge(watcher(judging(() => true).hk))
      expect(reason()).toBe('text')
    })

    it("Orbit's own judgment counts only while Orbit drives the session; observed, only its record's does", () => {
      const runId = createObserved()
      setWaitsOnYou(db, runId, true)
      expect(getRun(db, runId)!.waitsOnYou).toBe(false)
      markDriven(db, runId, Date.now())
      expect(getRun(db, runId)!.waitsOnYou).toBe(true)
      unmarkDriven(db, runId)
      expect(getRun(db, runId)!.waitsOnYou).toBe(false)
    })
  })

  it('continue is refused while the record shows a turn in progress or a write in the last 2 minutes', async () => {
    const run = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000) })

    claude.history.set(run.nativeRef!, {
      turns: [turn(), turn({ status: 'in_progress', assistantFinal: null, endedAt: null })],
      lastActivityAt: iso(Date.now() - 10 * 60_000),
    })
    await expect(sup.continueRun(run.id, msg('Placeholder follow-up'))).rejects.toThrow('Still working in Claude')
    // The refusal read the record fresh and showed what it found.
    expect(getRun(db, run.id)).toMatchObject({ status: 'running' })

    claude.history.set(run.nativeRef!, { turns: [turn({ endedAt: iso(Date.now() - 30_000) })], lastActivityAt: iso(Date.now() - 30_000) })
    await expect(sup.continueRun(run.id, msg('Placeholder follow-up'))).rejects.toThrow('Active in the last 2 minutes')

    // A turn left in progress, silent long past the window with no process signal, reads stopped; yet it may still run
    // where it was started, so Orbit keeps out however long ago it was last written.
    const quiet = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 50 * 60_000) })
    claude.history.set(quiet.nativeRef!, {
      turns: [turn(), turn({ status: 'in_progress', assistantFinal: null, endedAt: null })],
      lastActivityAt: iso(Date.now() - 40 * 60_000),
    })
    await expect(sup.continueRun(quiet.id, msg('Placeholder follow-up'))).rejects.toThrow('Its last turn never finished in Claude')

    // A finished turn whose background jobs still run: its process wakes when they end, so it is busy too.
    const background = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000) })
    claude.history.set(background.nativeRef!, { turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000), jobs: fakeJobs(1) })
    await expect(sup.continueRun(background.id, msg('Placeholder follow-up'))).rejects.toThrow('Working in background in Claude')
    // The read was applied: the filed run carries the count, so every check on it sees the job.
    expect(getRun(db, background.id)!.outside).toMatchObject({ jobs: fakeJobs(1) })
    expect(runState(getRun(db, background.id)!, Date.now()).text).toBe('Working in background')

    // No readable record: nothing to check against, so no continue.
    const missing = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000) })
    claude.history.delete(missing.nativeRef!)
    await expect(sup.continueRun(missing.id, msg('Placeholder follow-up'))).rejects.toThrow("Orbit cannot read this session's record")

    // Nothing was sent, nothing resumed, Chad's text was not stored, and the runs are still observed.
    expect(driving(claude)).toEqual([])
    expect(messages(run.id).some((m) => m.type === 'message' && m.text === 'Placeholder follow-up')).toBe(false)
    expect(getRun(db, run.id)!.outside).toMatchObject({ driven: false })
    expect(getRun(db, run.id)!.model).toBe('unknown')
  })

  it('continue on an idle external run resumes the same session once', async () => {
    const run = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 5 * 60_000) }, { provider: 'codex', nativeRef: '019a0000-0000-7000-8000-0000000000aa', startedIn: 'codex_app' })
    expect(run.outside).toMatchObject({ startedIn: 'codex_app', driven: false })

    // Two clicks at once: one takeover, the other refused.
    const results = await Promise.allSettled([sup.continueRun(run.id, msg('Pick it up here')), sup.continueRun(run.id, msg('Pick it up here'))])
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])

    expect(codex.callsOf('resume')).toHaveLength(1)
    expect(codex.callsOf('resume')[0]!.cfg).toMatchObject({
      runId: run.id,
      nativeRef: '019a0000-0000-7000-8000-0000000000aa',
      folder,
      // The outside session's model is unknown: Orbit continues on the provider's default model.
      model: DEFAULT_MODEL.codex.model,
    })
    expect(codex.callsOf('send')).toEqual([{ method: 'send', runId: run.id, text: 'Pick it up here' }])
    expect(codex.callsOf('start')).toEqual([])

    const driven = getRun(db, run.id)!
    expect(driven).toMatchObject({ status: 'running', model: DEFAULT_MODEL.codex.model, origin: 'external' })
    expect(driven.outside).toMatchObject({ driven: true })
    expect(drivenMarkers(run.id)).toEqual([{ type: 'external.driven', model: DEFAULT_MODEL.codex.model, defaultModel: true }])

    // From now on Orbit's own events drive it: the watcher no longer reads or changes it.
    const reads = codex.callsOf('readHistory').length
    codex.history.set(run.nativeRef!, { turns: [turn(), turn({ userText: 'Elsewhere', assistantFinal: 'Elsewhere answer' })], lastActivityAt: iso(Date.now()) })
    await watcher().scan()
    expect(codex.callsOf('readHistory')).toHaveLength(reads)
    expect(messages(run.id).some((m) => m.type === 'message' && m.text === 'Elsewhere answer')).toBe(false)
    expect(getRun(db, run.id)!.status).toBe('running')

    // A later continue is an ordinary Orbit continue: no second takeover, no fresh record check.
    codex.emit(run.id, { type: 'turn.completed' })
    await sup.continueRun(run.id, msg('And one more'))
    expect(codex.callsOf('readHistory')).toHaveLength(reads)
    expect(drivenMarkers(run.id)).toHaveLength(1)
  })

  it.each([true, undefined])('inherits Codex speed (%s) and persists explicit Standard on resume', async (reportedFast) => {
    const run = await fileWith(
      { turns: [turn()], lastActivityAt: ENDED, model: 'gpt-6.2-sol' },
      { provider: 'codex', startedIn: 'codex_app' },
    )
    codex.reportedFast = () => reportedFast
    const tellSpeed = vi.fn()
    codex.setFast = tellSpeed

    await sup.continueRun(run.id, msg('Pick it up here'))
    expect(codex.callsOf('resume')[0]!.cfg).not.toHaveProperty('fast')
    expect(tellSpeed).not.toHaveBeenCalled()
    expect(getRun(db, run.id)).toMatchObject({ fast: reportedFast === true, fastKnown: reportedFast !== undefined })

    sup.setFast(run.id, false)
    expect(tellSpeed).toHaveBeenCalledWith(run.id, false)
    expect(getRun(db, run.id)).toMatchObject({ fast: false, fastKnown: true })
    codex.emit(run.id, { type: 'turn.completed' })
    await codex.stop(run.id)
    await sup.continueRun(run.id, msg('Continue at Standard'))
    expect(codex.callsOf('resume').at(-1)!.cfg).toMatchObject({ nativeRef: run.nativeRef, fast: false })
  })

  it('drops inherited Fast when a model picked during takeover does not support it', async () => {
    setDiscovered({ codex: [{ id: 'standard-only', provider: 'codex', label: 'Standard only', current: true }] })
    const run = await fileWith(
      { turns: [turn()], lastActivityAt: ENDED, model: 'gpt-6.2-sol' },
      { provider: 'codex', startedIn: 'codex_app' },
    )
    codex.reportedFast = () => true
    codex.beforeResume = () => sup.setModel(run.id, 'standard-only')
    codex.setFast = vi.fn()
    await sup.continueRun(run.id, msg('Continue on a different model'))
    expect(getRun(db, run.id)).toMatchObject({ model: 'standard-only', fast: false, fastKnown: true })
    expect(codex.setFast).toHaveBeenCalledWith(run.id, false)
  })

  it('applies settings picked during takeover and carries them into a later resume of the same external session', async () => {
    const run = await fileWith(
      { turns: [turn()], lastActivityAt: ENDED, model: 'gpt-6.2-sol' },
      { provider: 'codex', startedIn: 'codex_app' },
    )
    await expect(sup.setModel(run.id, 'gpt-6.2-astra')).rejects.toThrow('while the session continues outside Orbit')
    await expect(sup.setEffort(run.id, 'low')).rejects.toThrow('Effort is not available')
    expect(() => sup.setFast(run.id, true)).toThrow('Fast mode is not available')

    // Like a disconnected adapter, accept picks made before resume but apply them only once the session is live.
    const applied = vi.fn()
    codex.reportedFast = () => false
    codex.setModel = (id, model) => { if (codex.live.has(id)) applied('model', model) }
    codex.setEffort = (id, effort) => { if (codex.live.has(id)) applied('effort', effort) }
    codex.setFast = (id, fast) => { if (codex.live.has(id)) applied('fast', fast) }
    codex.beforeResume = async () => {
      codex.beforeResume = undefined
      await sup.setModel(run.id, 'gpt-6.2-astra')
      await sup.setEffort(run.id, 'low')
      sup.setFast(run.id, true)
    }
    await sup.continueRun(run.id, msg('Pick it up here'))
    expect(codex.callsOf('send')).toEqual([{ method: 'send', runId: run.id, text: 'Pick it up here' }])
    expect(codex.callsOf('resume')[0]!.cfg).not.toHaveProperty('fast')
    expect(applied.mock.calls).toEqual([['model', 'gpt-6.2-astra'], ['fast', true], ['effort', 'low']])
    expect(getRun(db, run.id)).toMatchObject({
      origin: 'external', nativeRef: run.nativeRef,
      outside: { startedIn: 'codex_app', driven: true },
      model: 'gpt-6.2-astra', effort: 'low', fast: true,
    })
    await expect(sup.setModel(run.id, 'claude-opus-5-5')).rejects.toThrow('is not a codex model')
    await expect(sup.setModel(run.id, 'openrouter/auto')).rejects.toThrow(ROUTE_SWITCH_REFUSED)

    codex.emit(run.id, { type: 'turn.completed' })
    await codex.stop(run.id)
    await sup.continueRun(run.id, msg('And one more'))
    expect(codex.callsOf('resume').at(-1)!.cfg).toMatchObject({
      nativeRef: run.nativeRef, model: 'gpt-6.2-astra', effort: 'low', fast: true,
    })
  })

  it("continuing uses the session's own model when its record shows it", async () => {
    const run = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000), model: 'claude-opus-5-5' })
    // Stored when observed, so the picker shows it.
    expect(run.model).toBe('claude-opus-5-5')

    await sup.continueRun(run.id, msg('Pick it up here'))
    expect(claude.callsOf('resume')[0]!.cfg.model).toBe('claude-opus-5-5')
    expect(getRun(db, run.id)!.model).toBe('claude-opus-5-5')
    expect(drivenMarkers(run.id)).toEqual([{ type: 'external.driven', model: 'claude-opus-5-5', defaultModel: false }])
  })

  it('a takeover that fails before resuming is undone: the run shows the error and observation resumes', async () => {
    const run = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000) })
    // The folder check fails before the adapter is touched.
    rmSync(folder, { recursive: true, force: true })
    await sup.continueRun(run.id, msg('Pick it up here'))

    const failed = getRun(db, run.id)!
    expect(failed).toMatchObject({ status: 'failed', error: expect.stringContaining('Folder not found') })
    // Orbit wrote nothing to the session: it is observed again, on the model it had.
    expect(failed.outside).toMatchObject({ driven: false })
    expect(failed.model).toBe('unknown')
    expect(driving(claude)).toEqual([])

    // Observed again, the record unchanged: the failure stays in view.
    const reads = claude.callsOf('readHistory').length
    await watcher().scan()
    expect(claude.callsOf('readHistory').length).toBeGreaterThan(reads)
    expect(getRun(db, run.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('Folder not found') })

    claude.history.set(run.nativeRef!, {
      turns: [turn(), turn({ userText: 'Elsewhere', assistantFinal: 'Elsewhere answer', endedAt: iso(Date.now() - 5 * 60_000) })],
      lastActivityAt: iso(Date.now() - 5 * 60_000),
    })
    await watcher().scan()
    expect(messages(run.id).at(-1)).toMatchObject({ text: 'Elsewhere answer' })
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: true })

    // A later continue takes it over again.
    mkdirSync(folder)
    await sup.continueRun(run.id, msg('Try again'))
    expect(getRun(db, run.id)!.outside).toMatchObject({ driven: true })
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['Try again'])
  })

  it('a takeover that fails once resume was attempted stays driven: the session is stopped and the run fails', async () => {
    const run = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000) })
    claude.sendError = new Error('Placeholder send failure')
    await sup.continueRun(run.id, msg('Pick it up here'))

    const failed = getRun(db, run.id)!
    expect(failed).toMatchObject({ status: 'failed', error: expect.stringContaining('Placeholder send failure') })
    // The resumed session may live on (or a timed-out turn may still run): Orbit keeps driving it, never observes it
    // beside a session it touched, and stops its own side.
    expect(failed.outside).toMatchObject({ driven: true })
    expect(failed.model).toBe(DEFAULT_MODEL.claude.model)
    expect(claude.callsOf('resume')).toHaveLength(1)
    expect(claude.callsOf('stop')).toEqual([{ method: 'stop', runId: run.id }])
    expect(claude.live.has(run.id)).toBe(false)

    // The watcher reads a driven run between Orbit's turns, but its record (written before Orbit took it, by no other
    // process since) leaves it Orbit's: still driven and failed.
    await watcher().scan()
    expect(getRun(db, run.id)).toMatchObject({ status: 'failed', outside: { driven: true } })
    expect(driving(claude).filter((c) => c.method === 'resume')).toHaveLength(1)

    // A stop that fails too is only best effort: the run still fails with the send's error.
    const second = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000) })
    const stop = vi.spyOn(claude, 'stop').mockRejectedValue(new Error('Placeholder stop failure'))
    await sup.continueRun(second.id, msg('Pick it up here'))
    stop.mockRestore()
    expect(getRun(db, second.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('Placeholder send failure') })
    expect(getRun(db, second.id)!.outside).toMatchObject({ driven: true })

    // A later continue is an ordinary Orbit continue on the driven run.
    claude.sendError = undefined
    await sup.continueRun(run.id, msg('Try again'))
    expect(claude.callsOf('send').map((c) => c.text).at(-1)).toBe('Try again')
    expect(drivenMarkers(run.id)).toHaveLength(1)
  })

  it('a Codex takeover that fails once resume was attempted keeps the thread mapped so a late turn still records', async () => {
    const run = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000) }, { provider: 'codex', startedIn: 'codex_app' })
    codex.sendError = new Error('Placeholder turn/start timeout')
    await sup.continueRun(run.id, msg('Pick it up here'))

    expect(getRun(db, run.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('Placeholder turn/start timeout') })
    expect(getRun(db, run.id)!.outside).toMatchObject({ driven: true })
    expect(codex.callsOf('resume')).toHaveLength(1)
    expect(codex.callsOf('stop')).toHaveLength(0)
  })

  it('continue is allowed after a turn interrupted or failed where it started, once 2 minutes are quiet', async () => {
    const interrupted = await fileWith(
      { turns: [turn({ status: 'interrupted', assistantFinal: null })], lastActivityAt: iso(Date.now() - 10 * 60_000) },
      { startedIn: 'terminal' },
    )
    await sup.continueRun(interrupted.id, msg('Carry on'))
    expect(claude.callsOf('resume').map((c) => c.cfg.runId)).toEqual([interrupted.id])

    const failed = await fileWith({ turns: [turn({ status: 'failed', assistantFinal: null })], lastActivityAt: iso(Date.now() - 60_000) })
    await expect(sup.continueRun(failed.id, msg('Carry on'))).rejects.toThrow('Active in the last 2 minutes')
    // Two quiet minutes later, the record unchanged.
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 2 * 60_000)
      await sup.continueRun(failed.id, msg('Carry on'))
    } finally {
      vi.useRealTimers()
    }
    expect(claude.callsOf('resume').map((c) => c.cfg.runId)).toEqual([interrupted.id, failed.id])
  })

  it('observation skips a Claude transcript and a Codex thread that did not change', async () => {
    const run = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000) })
    const thread = await fileWith(
      { turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000) },
      { provider: 'codex', nativeRef: '019a0000-0000-7000-8000-0000000000bb', startedIn: 'terminal', lastActivityAt: Date.now() - 10 * 60_000 },
    )
    let listedClaude: OutsideSession[] = []
    let listed: OutsideSession[] = []
    const w = new SessionWatcher(db, watcherDeps({
      listClaude: async () => listedClaude,
      listCodex: async () => listed,
      housekeeper: () => null,
      readHistory: (p, ref) => sup.readHistory(p, ref),
      onChange: () => {},
      log: () => {},
    }))
    const reads = (a: FakeAdapter) => a.callsOf('readHistory').length
    await w.scan()
    const [c0, x0] = [reads(claude), reads(codex)]
    await w.scan()
    // Nothing changed in either listing: no record is read again.
    expect([reads(claude), reads(codex)]).toEqual([c0, x0])

    // The transcript is listed as written since: it is read again.
    listedClaude = [{ provider: 'claude', nativeRef: run.nativeRef!, folder, title: null, firstMessage: 'x', lastActivityAt: Date.now(), startedIn: 'claude' }]
    claude.history.set(run.nativeRef!, { turns: [turn(), turn({ userText: 'Next', assistantFinal: 'Next answer', endedAt: iso(Date.now() - 4 * 60_000) })], lastActivityAt: iso(Date.now() - 4 * 60_000) })
    await w.scan()
    expect(reads(claude)).toBe(c0 + 1)
    expect(messages(run.id).at(-1)).toMatchObject({ text: 'Next answer' })
    expect(reads(codex)).toBe(x0)

    // thread/list shows the thread updated: it is read again.
    listed = [{ provider: 'codex', nativeRef: thread.nativeRef!, folder, title: null, firstMessage: 'x', lastActivityAt: Date.now() - 60_000, startedIn: 'terminal' }]
    await w.scan()
    expect(reads(codex)).toBe(x0 + 1)
    await w.scan()
    expect(reads(codex)).toBe(x0 + 1)
  })

  it("a filed run keeps its filing time and records the session's own start, from the listing or the record", async () => {
    const started = Date.now() - 3 * 24 * 3_600_000
    const listedRun = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000) }, { startedAt: started })
    expect(Date.now() - Date.parse(listedRun.startedAt)).toBeLessThan(5_000)
    expect(listedRun.outside?.sessionStartedAt).toBe(iso(started))

    const fromRecord = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000), startedAt: iso(started - 1000) })
    expect(fromRecord.outside?.sessionStartedAt).toBe(iso(started - 1000))

    const unknown = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000) })
    expect(unknown.outside?.sessionStartedAt).toBeNull()
  })

  it('external run never shows answer buttons for its approvals', async () => {
    const run = await fileWith({ turns: [turn()], lastActivityAt: iso(Date.now() - 10 * 60_000) })
    // Even if a request were somehow recorded against it, Orbit cannot answer it: the official app holds it.
    appendEvent(db, run.id, { type: 'request.opened', providerRequestId: 'req-1', kind: 'approval', prompt: {} })
    openPending(db, run.id, { providerRequestId: 'req-1', kind: 'approval', prompt: {} })
    const pending = listOpenPendingForRun(db, run.id)[0]!
    await expect(sup.answer(pending.id, { kind: 'approval', decision: 'accept' })).resolves.toEqual({ ok: false, reason: 'expired' })
    expect(driving(claude)).toEqual([])
    // Stop is not Orbit's to give either.
    setRunStatus(db, run.id, 'running')
    await expect(sup.interrupt(run.id)).rejects.toThrow('Stop it in Claude')
    expect(driving(claude)).toEqual([])
  })

  it('restart reconcile leaves an observed outside run alone', async () => {
    const run = await fileWith({ turns: [turn(), turn({ status: 'in_progress', assistantFinal: null, endedAt: null })], lastActivityAt: iso(Date.now() - 60_000) })
    expect(getRun(db, run.id)!.status).toBe('running')
    const reads = claude.callsOf('readHistory').length
    await sup.reconcileAfterRestart()
    expect(getRun(db, run.id)).toMatchObject({ status: 'running', error: null })
    expect(claude.callsOf('readHistory')).toHaveLength(reads)
  })

  it('a resumed old session among more than OBSERVE_PER_SCAN observed runs is read on the next scan', async () => {
    const runs: Run[] = []
    for (let i = 0; i < 60; i++) {
      // Oldest first: the first filed has the oldest record and listed activity.
      const at = Date.now() - (200 - i) * 60_000
      runs.push(await fileWith({ turns: [turn({ endedAt: iso(at) })], lastActivityAt: iso(at) }, { lastActivityAt: at }))
    }
    const old = runs[0]!
    let listedClaude: OutsideSession[] = []
    const w = new SessionWatcher(db, watcherDeps({
      listClaude: async () => listedClaude,
      listCodex: null,
      housekeeper: () => null,
      readHistory: (p, ref) => sup.readHistory(p, ref),
      onChange: () => {},
      log: () => {},
    }))
    const reads = () => new Set(claude.callsOf('readHistory').map((c) => c.nativeRef))
    // Two scans read every record once; a third reads none.
    await w.scan()
    await w.scan()
    expect(reads().size).toBe(60)
    claude.calls.length = 0
    await w.scan()
    expect(reads().size).toBe(0)

    // The oldest session is resumed outside: its transcript is listed as written now.
    const now = Date.now()
    listedClaude = [{ provider: 'claude', nativeRef: old.nativeRef!, folder, title: null, firstMessage: 'x', lastActivityAt: now, startedIn: 'claude' }]
    claude.history.set(old.nativeRef!, {
      turns: [turn({ endedAt: iso(Date.now() - 200 * 60_000) }), turn({ userText: 'Back again', assistantFinal: 'Back answer', endedAt: iso(now - 1000) })],
      lastActivityAt: iso(now - 1000),
    })
    await w.scan()
    expect(reads().has(old.nativeRef!)).toBe(true)
    expect(messages(old.id).at(-1)).toMatchObject({ text: 'Back answer' })
  })

  it('each scan observes at most OBSERVE_PER_SCAN outside runs, most recently active first', async () => {
    const runs: Run[] = []
    for (let i = 0; i < OBSERVE_PER_SCAN + 2; i++) {
      // Oldest first: the last two filed are the most recently active. The listed activity matches the record's, so
      // sessions filed within one millisecond never tie.
      const at = Date.now() - (100 - i) * 60_000
      runs.push(await fileWith({ turns: [turn()], lastActivityAt: iso(at) }, { lastActivityAt: at }))
    }
    claude.calls.length = 0
    await watcher().scan()
    const read = new Set(claude.callsOf('readHistory').map((c) => c.nativeRef))
    expect(read.size).toBe(OBSERVE_PER_SCAN)
    expect(read.has(runs[0]!.nativeRef!)).toBe(false)
    expect(read.has(runs[1]!.nativeRef!)).toBe(false)
    expect(read.has(runs.at(-1)!.nativeRef!)).toBe(true)
  })
})

describe('tracked sessions (not filed)', () => {
  const track = (over: Partial<OutsideSession> = {}) =>
    upsertExternalSession(db, {
      provider: 'claude',
      nativeRef: nextRef(),
      folder,
      title: null,
      firstMessage: 'Placeholder ask',
      lastActivityAt: Date.now() - 60_000,
      startedAt: null,
      ...over,
    }).id
  const history = (status: ProviderHistoryTurn['status'], activity: number): ProviderHistory => ({
    turns: [turn({ status, assistantFinal: status === 'completed' ? 'Placeholder answer' : null })],
    lastActivityAt: iso(activity),
    precision: 'ms',
  })
  const deps = (read: (provider: string, ref: string) => Promise<ProviderHistory | null>, listed?: Set<'claude' | 'codex'>) => ({
    readHistory: vi.fn(read),
    listed,
    log: vi.fn(),
  })

  it('stores the last turn and newest write of each live session, read only', async () => {
    const id = track()
    const write = Date.now() - 30_000
    const d = deps(async () => history('in_progress', write))
    expect(await observeTrackedSessions(db, d)).toBe(true)
    expect(getExternalSession(db, id)).toMatchObject({ state: 'new', lastTurn: 'in_progress', recordActivityAt: write, runId: null })
    // Nothing changed on a second read: no change reported.
    expect(await observeTrackedSessions(db, d)).toBe(false)
  })

  it('stores that the last turn waits on a question, and clears it once answered', async () => {
    const id = track()
    const write = Date.now() - 30_000
    await observeTrackedSessions(db, deps(async () => ({ ...history('in_progress', write), awaitingUser: true })))
    expect(getExternalSession(db, id)!.awaitingUser).toBe(true)
    expect(await observeTrackedSessions(db, deps(async () => history('in_progress', write + 1_000)))).toBe(true)
    expect(getExternalSession(db, id)!.awaitingUser).toBe(false)
  })

  it('stores the background jobs still running after the turn ended, and clears them once they end', async () => {
    const id = track()
    const write = Date.now() - 30_000
    expect(await observeTrackedSessions(db, deps(async () => ({ ...history('completed', write), jobs: fakeJobs(2) })))).toBe(true)
    expect(getExternalSession(db, id)!.jobs).toHaveLength(2)
    // Only the count moved: still a change the board must see.
    expect(await observeTrackedSessions(db, deps(async () => ({ ...history('completed', write), jobs: fakeJobs(1) })))).toBe(true)
    expect(getExternalSession(db, id)!.jobs).toHaveLength(1)
    expect(await observeTrackedSessions(db, deps(async () => history('completed', write + 1_000)))).toBe(true)
    expect(getExternalSession(db, id)!.jobs).toHaveLength(0)
  })

  it("stores the running turn's latest step, reports a change when only the step moved, and clears it once the turn ends", async () => {
    const id = track()
    const write = Date.now() - 30_000
    const at = (step: ProviderHistory['step']) => deps(async () => ({ ...history('in_progress', write), ...(step ? { step } : {}) }))
    const edit = { tool: { name: 'Edit', summary: 'SessionCard.tsx' }, text: null }
    expect(await observeTrackedSessions(db, at(edit))).toBe(true)
    expect(getExternalSession(db, id)!.step).toEqual(edit)
    expect(await observeTrackedSessions(db, at(edit))).toBe(false)
    expect(await observeTrackedSessions(db, at({ tool: { name: 'Bash', summary: 'pnpm test' }, text: null }))).toBe(true)
    expect(getExternalSession(db, id)!.step).toEqual({ tool: { name: 'Bash', summary: 'pnpm test' }, text: null })
    expect(await observeTrackedSessions(db, deps(async () => history('completed', write + 1_000)))).toBe(true)
    expect(getExternalSession(db, id)!.step).toBeNull()
  })

  it("stores when the running turn began with its step, before it shows one too, and drops it once the turn ends", async () => {
    const id = track()
    const write = Date.now() - 30_000
    const begun = iso(write - 90_000)
    const running = (step?: ProviderHistory['step']) =>
      deps(async () => ({ ...history('in_progress', write), turns: [turn({ status: 'in_progress', assistantFinal: null, endedAt: null, startedAt: begun })], ...(step ? { step } : {}) }))
    // Nothing done yet: the start alone, so the card times the turn from its first second.
    expect(await observeTrackedSessions(db, running())).toBe(true)
    expect(getExternalSession(db, id)!.step).toEqual({ tool: null, text: null, startedAt: begun })
    const edit = { tool: { name: 'Edit', summary: 'SessionCard.tsx' }, text: null }
    expect(await observeTrackedSessions(db, running(edit))).toBe(true)
    expect(getExternalSession(db, id)!.step).toEqual({ ...edit, startedAt: begun })
    expect(await observeTrackedSessions(db, running(edit))).toBe(false)
    expect(await observeTrackedSessions(db, deps(async () => ({ ...history('completed', write + 1_000), turns: [turn({ startedAt: begun })] })))).toBe(true)
    expect(getExternalSession(db, id)!.step).toBeNull()
  })

  it('stores the jobs by name with the count, and reports a change when only an agent moved on', async () => {
    const id = track()
    const write = Date.now() - 30_000
    const job = (summary: string): BackgroundJob => ({
      id: 'a1',
      kind: 'agent',
      name: 'Build approval box',
      startedAt: iso(write - 60_000),
      activity: { tool: { name: 'Edit', summary }, text: null, at: iso(write) },
    })
    const at = (summary: string) => deps(async () => ({ ...history('completed', write), jobs: [job(summary)] }))
    expect(await observeTrackedSessions(db, at('a.ts'))).toBe(true)
    expect(getExternalSession(db, id)!.jobs).toEqual([job('a.ts')])
    expect(await observeTrackedSessions(db, at('a.ts'))).toBe(false)
    expect(await observeTrackedSessions(db, at('b.ts'))).toBe(true)
    expect(getExternalSession(db, id)!.jobs).toEqual([job('b.ts')])
    // Once its desktop process is known gone, its jobs died with it.
    setClaudeRunning(db, [getExternalSession(db, id)!.nativeRef], false)
    expect(getExternalSession(db, id)!.jobs).toEqual([])
  })

  it('sends a job change to the run when filing happens during the read', async () => {
    const id = track()
    const write = Date.now()
    const job: BackgroundJob = { id: 'a', kind: 'agent', name: 'Review', startedAt: iso(write), activity: null }
    await observeTrackedSessions(db, deps(async () => ({ ...history('completed', write), jobs: [job] })))
    const run = createRun(db, {
      provider: 'claude', instruction: 'Review', folder, model: 'unknown', effort: null, permissionProfile: 'auto',
    })
    const changes = { runs: new Set<string>(), tracked: new Set<string>() }
    await refreshJobs(db, {
      refreshJobs: async () => {
        markFiled(db, id, run.id)
        return []
      },
      log: vi.fn(),
    }, changes)
    expect(changes).toEqual({ runs: new Set([run.id]), tracked: new Set() })
  })

  it("refreshJobs reads each running session's jobs again from their own records, never its record, and stores what moved", async () => {
    const tracked = track()
    const idle = track()
    const write = Date.now() - 30_000
    const job = (summary: string): BackgroundJob => ({ id: 'a1', kind: 'agent', name: 'Review', startedAt: null, activity: { tool: { name: 'Read', summary }, text: null, at: iso(write) } })
    await observeTrackedSessions(
      db,
      deps(async (_p, ref) => (ref === getExternalSession(db, tracked)!.nativeRef ? { ...history('completed', write), jobs: [job('a.ts')] } : history('completed', write))),
    )
    const filed = await fileWith({ turns: [turn()], lastActivityAt: iso(write), jobs: [job('f.ts')] })
    claude.history.set(filed.nativeRef!, { turns: [turn()], lastActivityAt: iso(write), jobs: [job('f.ts')] })
    applyRecord(db, filed.id, { precision: 'ms', ...claude.history.get(filed.nativeRef!)! })
    const readHistory = vi.fn()
    const refresh = vi.fn(async (_p: string, _ref: string, jobs: readonly BackgroundJob[]) => jobs.map((j) => ({ ...j, activity: { ...j.activity!, tool: { name: 'Read', summary: `${j.activity!.tool!.summary}.next` } } })))
    const changes = () => ({ runs: new Set<string>(), tracked: new Set<string>() })
    const result = changes()
    await refreshJobs(db, { refreshJobs: refresh, log: vi.fn() }, result)
    // Only sessions with jobs are read again; the session that ran none is not, nor any session's record.
    expect(refresh.mock.calls.map((c) => c[1]).sort()).toEqual([getExternalSession(db, tracked)!.nativeRef, filed.nativeRef].sort())
    expect(refresh.mock.calls.some((c) => c[1] === getExternalSession(db, idle)!.nativeRef)).toBe(false)
    expect(readHistory).not.toHaveBeenCalled()
    // A tracked session and a filed run changed.
    expect(result).toEqual({ tracked: new Set([tracked]), runs: new Set([filed.id]) })
    expect(getExternalSession(db, tracked)!.jobs[0]!.activity!.tool!.summary).toBe('a.ts.next')
    expect(JSON.parse(observedRecord(db, filed.id)!.jobsText!)[0].activity.tool.summary).toBe('f.ts.next')
    // Nothing moved: nothing reported.
    const still = async (_p: string, _r: string, jobs: readonly BackgroundJob[]) => [...jobs]
    const quiet = changes()
    await refreshJobs(db, { refreshJobs: still, log: vi.fn() }, quiet)
    expect(quiet).toEqual(changes())
    // A session whose record this scan read is not described again.
    const skipped = vi.fn(still)
    await refreshJobs(db, { refreshJobs: skipped, log: vi.fn(), read: new Set([tracked, filed.id]) }, changes())
    expect(skipped).not.toHaveBeenCalled()
    // A read that fails is logged and changes nothing.
    const log = vi.fn()
    await refreshJobs(db, { refreshJobs: async () => Promise.reject(new Error('gone')), log }, changes())
    expect(log).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('gone'))
    expect(getExternalSession(db, tracked)!.jobs[0]!.activity!.tool!.summary).toBe('a.ts.next')
  })

  it('refreshJobs leaves a list that no longer counts (its record and agents quiet for 6 h, or its process gone)', async () => {
    const stale = track()
    const gone = track()
    const old = Date.now() - BACKGROUND_STALE_AFTER_MS - 60_000
    const job: BackgroundJob = { id: 'a1', kind: 'agent', name: null, startedAt: null, activity: { tool: null, text: null, at: iso(old) } }
    await observeTrackedSessions(db, deps(async (_p, ref) => (ref === getExternalSession(db, stale)!.nativeRef ? { ...history('completed', old), jobs: [job] } : { ...history('completed', Date.now()), jobs: [job] })))
    setClaudeRunning(db, [getExternalSession(db, gone)!.nativeRef], false)
    const refresh = vi.fn(async (_p: string, _r: string, jobs: readonly BackgroundJob[]) => [...jobs])
    await refreshJobs(db, { refreshJobs: refresh, log: vi.fn() }, { runs: new Set<string>(), tracked: new Set<string>() })
    expect(refresh).not.toHaveBeenCalled()
  })

  it.each(['completed', 'failed', 'interrupted'] as const)('keeps a second Codex result unread in the same second (%s)', async status => {
    const id = track({ provider: 'codex' })
    const at = Math.floor(Date.now() / 1000) * 1000
    const finish = (turnId: string, end: ProviderHistoryTurn['status']) =>
      observeTrackedSessions(db, deps(async () => ({ ...history(end, at), turns: [turn({ turnId, status: end })] })))
    await finish('first', 'completed')
    expect(markOutsideResultSeen(db, id, at, 'first')).toBe(true)
    expect(await finish('second', status)).toBe(true)
    expect(markOutsideResultSeen(db, id, at, 'first')).toBe(false)
    expect(getExternalSession(db, id)!.seenAt).toBeNull()
    expect(markOutsideResultSeen(db, id, at, 'second')).toBe(true)
    expect(await finish('second', status)).toBe(false)
    expect(getExternalSession(db, id)!.seenAt).toBe(at)
  })

  it('a turn the record reads as interrupted but open in another process is tracked as running', async () => {
    const id = track({ provider: 'codex' })
    const write = Date.now() - 30_000
    await observeTrackedSessions(db, deps(async () => ({ ...history('interrupted', write), openElsewhere: true })))
    expect(getExternalSession(db, id)!.lastTurn).toBe('in_progress')
    await observeTrackedSessions(db, deps(async () => history('interrupted', write + 1_000)))
    expect(getExternalSession(db, id)!.lastTurn).toBe('interrupted')
  })

  it('a record whose listed activity has not moved is not read again', async () => {
    track()
    const d = deps(async () => history('completed', Date.now()), new Set(['claude']))
    await observeTrackedSessions(db, d)
    await observeTrackedSessions(db, d)
    expect(d.readHistory).toHaveBeenCalledTimes(1)
  })

  it('an older record landing late changes nothing', async () => {
    const id = track()
    const newer = Date.now() - 10_000
    await observeTrackedSessions(db, deps(async () => history('completed', newer)))
    expect(await observeTrackedSessions(db, deps(async () => history('in_progress', newer - 60_000)))).toBe(false)
    expect(getExternalSession(db, id)).toMatchObject({ lastTurn: 'completed', recordActivityAt: newer })
  })

  it('filed and dismissed sessions are not read as tracked; an unreadable record keeps what was known', async () => {
    const dismissed = track()
    markDismissed(db, dismissed)
    const live = track()
    const d = deps(async () => {
      throw new Error('Placeholder read failure')
    })
    expect(await observeTrackedSessions(db, d)).toBe(false)
    expect(d.readHistory).toHaveBeenCalledTimes(1)
    expect(d.log).toHaveBeenCalledWith(live, expect.stringContaining('Placeholder read failure'))
    expect(getExternalSession(db, live)).toMatchObject({ lastTurn: null, recordActivityAt: null })
  })

  it('a record that cannot be read waits for new activity before it is read again', async () => {
    track()
    const d = deps(async () => {
      throw new Error('History read timed out after 10000 ms')
    }, new Set(['claude']))
    await observeTrackedSessions(db, d)
    await observeTrackedSessions(db, d)
    expect(d.readHistory).toHaveBeenCalledTimes(1)
  })

})

describe('runningStep', () => {
  const edit = { tool: { name: 'Edit', summary: 'SessionCard.tsx' }, text: null }
  const begun = '2026-12-04T12:00:00.000Z'
  const running = turn({ status: 'in_progress', assistantFinal: null, endedAt: null, startedAt: begun })

  it("adds the running turn's start to its step, or stands alone before the turn shows a step", () => {
    expect(runningStep({ turns: [turn(), running], step: edit })).toEqual({ ...edit, startedAt: begun })
    expect(runningStep({ turns: [running] })).toEqual({ tool: null, text: null, startedAt: begun })
  })

  it('times a turn read as interrupted that another process still runs (openElsewhere)', () => {
    const elsewhere = turn({ status: 'interrupted', assistantFinal: null, endedAt: null, startedAt: begun })
    expect(runningStep({ turns: [elsewhere], openElsewhere: true, step: edit })).toEqual({ ...edit, startedAt: begun })
    expect(runningStep({ turns: [elsewhere], step: edit })).toEqual(edit)
  })

  it("leaves the step as read when the turn's start is unknown, or no turn runs", () => {
    expect(runningStep({ turns: [turn({ status: 'in_progress', assistantFinal: null, endedAt: null, startedAt: null })], step: edit })).toEqual(edit)
    expect(runningStep({ turns: [turn({ startedAt: begun })] })).toBeUndefined()
    expect(runningStep(null)).toBeUndefined()
  })
})
