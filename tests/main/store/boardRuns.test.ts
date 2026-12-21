// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fileOutsideSession, runRows, outsideRows } from '../../../src/main/outside/file'
import { searchSessions } from '../../../src/main/outside/sessionSearch'
import { dbPath } from '../../../src/main/paths'
import { codexBinPath } from '../../../src/main/providers/codex/binary'
import { openDb } from '../../../src/main/store/db'
import { getExternalSession, upsertExternalSession } from '../../../src/main/store/external'
import { approvalEvents, shownInThread } from '../../../src/main/approvals/wiring'
import {
  closePendingByProviderId, getRun, markOutputSeen, openPending, reopenPending, runInstruction,
  drivenActiveCount, drivenNow, setGeneratedTitle, setNativeRef, setRunDone, setRunStatus, setWaitsOnYou,
} from '../../../src/main/store/runs'
import { isObserved } from '../../../src/shared/outside'
import type { Provider } from '../../../src/shared/types'
import { HOME, boardRun } from '../outside/builders'
import { REAL_SOURCES } from '../outside/fakeSources'

const SOURCES = Object.values(REAL_SOURCES)

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-board-runs-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const newRun = (over: Parameters<typeof boardRun>[1] = {}) => boardRun(db, over)

const rows = () => runRows(db, HOME, SOURCES)
const row = (id: string) => rows().find((r) => r.id === id)!

describe('runs in the store', () => {
  it('a run is written with the instruction it was started with', () => {
    const run = newRun({ instruction: 'Placeholder first message' })
    expect(getRun(db, run.id)).toMatchObject({ id: run.id, title: 'Placeholder first message' })
    expect(runInstruction(db, run.id)).toBe('Placeholder first message')
  })

  it('setRunDone marks and clears done; an unknown run is refused', () => {
    const run = newRun()
    expect(setRunDone(db, run.id, true, 5_000)).toBe(true)
    expect(row(run.id).markedDoneAt).toBe(new Date(5_000).toISOString())
    expect(setRunDone(db, run.id, false)).toBe(true)
    expect(row(run.id).markedDoneAt).toBeNull()
    expect(setRunDone(db, 'no-such-run', true)).toBe(false)
  })
})

describe('runRows', () => {
  it('reads only the requested runs, in the same order and with the same fields as the full board', () => {
    const a = newRun()
    newRun()
    const b = newRun()
    setNativeRef(db, a.id, 'parent')
    setNativeRef(db, b.id, 'child')
    db.prepare('UPDATE runs SET parent_ref = ? WHERE id = ?').run('claude:parent', b.id)
    expect(row(b.id).parentId).toBe(a.id)
    expect(runRows(db, HOME, SOURCES, { runIds: [b.id] })).toEqual([row(b.id)])
    const runIds = [a.id, 'unknown', b.id, a.id]
    expect(runRows(db, HOME, SOURCES, { runIds })).toEqual(rows().filter((r) => runIds.includes(r.id)))
    expect(runRows(db, HOME, SOURCES, { runIds: [] })).toEqual([])
  })

  it('uses the same preview for the title and message, counting emoji after flattening command wrappers', () => {
    const prompt = (n: number) => `<command-name>go</command-name>   ${'🔎'.repeat(n)}`
    const exact = newRun({ instruction: prompt(496) })
    const over = newRun({ instruction: prompt(497) })
    const full = '/go ' + '🔎'.repeat(496)
    const cut = '/go ' + '🔎'.repeat(495) + '…'
    expect(row(exact.id)).toMatchObject({ title: full, firstMessage: full })
    expect(row(over.id)).toMatchObject({ title: cut, firstMessage: cut })
    expect(runInstruction(db, over.id)).toBe(prompt(497))
  })

  it('keeps approval insertion order for tied timestamps as requests close and reopen', () => {
    const { id } = newRun()
    const ask = (providerRequestId: string) => openPending(db, id, { providerRequestId, kind: 'approval', prompt: {} })
    const first = ask('z')
    const second = ask('a')
    db.prepare('UPDATE pending_requests SET created_at = 10 WHERE run_id = ?').run(id)
    expect(row(id).approval?.id).toBe(first.id)
    closePendingByProviderId(db, id, 'z')
    expect(row(id).approval?.id).toBe(second.id)
    reopenPending(db, first.id)
    expect(row(id).approval?.id).toBe(first.id)
  })

  it('maps a working run with an open approval: needs you, in progress, kind run, folder home-relative', () => {
    const run = newRun({ instruction: 'Placeholder working ask\nwith a second line' })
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
      extraFolders: [],
      lastActivityAt: expect.any(String),
      lastTurn: 'in_progress',
      recordActivityAt: null,
      // Orbit's supervisor runs it: its process runs.
      processRunning: true,
      opensIn: null,
      resumeCommand: null,
      needsYou: true,
      waitingReason: 'approval',
      approval: { source: 'pending', id: expect.any(String) },
      seenAt: expect.any(String),
      markedDoneAt: null,
      parentId: null,
      cardKey: `run:${run.id}`,
      // Running with no native ref yet: nothing read so far, so its card waits on its cost (rowCost).
      cost: { usd: 0, unpriced: [], partial: true },
    })
  })

  it('names why it waits: an open approval, then an open question, then a question asked in text; none once answered', () => {
    const run = newRun()
    setRunStatus(db, run.id, 'idle')
    expect(row(run.id)).toMatchObject({ needsYou: false })
    expect(row(run.id).waitingReason).toBeUndefined()
    setWaitsOnYou(db, run.id, true)
    expect(row(run.id)).toMatchObject({ needsYou: true, waitingReason: 'text' })
    openPending(db, run.id, { providerRequestId: 'q', kind: 'question', prompt: {} })
    expect(row(run.id)).toMatchObject({ needsYou: true, waitingReason: 'question' })
    const first = openPending(db, run.id, { providerRequestId: 'a', kind: 'approval', prompt: {} })
    const second = openPending(db, run.id, { providerRequestId: 'b', kind: 'approval', prompt: {} })
    expect(row(run.id)).toMatchObject({ needsYou: true, waitingReason: 'approval', approval: { source: 'pending', id: first.id } })
    closePendingByProviderId(db, run.id, 'a')
    expect(row(run.id).approval).toEqual({ source: 'pending', id: second.id })
    closePendingByProviderId(db, run.id, 'b')
    closePendingByProviderId(db, run.id, 'q')
    setWaitsOnYou(db, run.id, false)
    expect(row(run.id)).toMatchObject({ needsYou: false })
    expect(row(run.id).waitingReason).toBeUndefined()
    expect(row(run.id).approval).toBeUndefined()
  })

  it('keeps a confirmation requiring an answer in ChatGPT visible without offering quick approval', () => {
    const run = newRun({ provider: 'dot' })
    openPending(db, run.id, { providerRequestId: 'confirm', kind: 'approval', prompt: { dot: { title: 'Pick an option' } } })
    expect(row(run.id).waitingReason).toBe('approval')
    expect(row(run.id).approval).toBeUndefined()
  })

  it("an Orbit-started run's search text is its own instruction, not the title its tracked session row holds", () => {
    const run = newRun({ provider: 'claude', instruction: 'Please refactor the billing module so the zebracorn invoices reconcile' })
    // Setting the ref tracks the session, whose row holds only the run's short title as its first message.
    setNativeRef(db, run.id, 'orbit-run-ref')
    setGeneratedTitle(db, run.id, 'Billing refactor')
    expect(row(run.id).firstMessage).toBe('Please refactor the billing module so the zebracorn invoices reconcile')
    expect(searchSessions(db, HOME, 'zebracorn invoices').map((h) => h.id)).toEqual([run.id])
    // Its index row: the title, the instruction, no outside session's message, the folder (whole: no home is set here).
    expect(db.prepare("SELECT text FROM session_search_index WHERE kind = 'run' AND ref_id = ?").all(run.id)).toEqual([
      { text: `Billing refactor\nPlease refactor the billing module so the zebracorn invoices reconcile\n\n${HOME}/projects/app` },
    ])
  })

  it("keys a run's card by run id until its native ref is set, then by provider and ref, as an outside session is", () => {
    const run = newRun({ provider: 'codex' })
    expect(row(run.id).cardKey).toBe(`run:${run.id}`)
    setNativeRef(db, run.id, '019a0000-0000-7000-8000-00000000c0de')
    expect(row(run.id).cardKey).toBe('codex:019a0000-0000-7000-8000-00000000c0de')
  })

  it('an answered or expired request no longer needs Chad', () => {
    const run = newRun()
    setRunStatus(db, run.id, 'running')
    openPending(db, run.id, { providerRequestId: 'q', kind: 'approval', prompt: {} })
    setRunStatus(db, run.id, 'failed', { error: 'boom' })
    expect(row(run.id)).toMatchObject({ needsYou: false, lastTurn: 'failed' })
  })

  it('a finished Codex run opens in the Codex app and resumes by its thread id; a generated title wins', () => {
    const run = newRun({ provider: 'codex' })
    setNativeRef(db, run.id, 'placeholder-thread-1')
    setRunStatus(db, run.id, 'idle', { hasOutput: true })
    setGeneratedTitle(db, run.id, 'Placeholder generated title')
    expect(row(run.id)).toMatchObject({
      title: 'Placeholder generated title',
      firstMessage: 'Placeholder ask',
      lastTurn: 'completed',
      opensIn: 'codex',
      resumeCommand: `${codexBinPath()} resume placeholder-thread-1`,
      seenAt: null,
    })
  })

  it('a Claude run Orbit started opens in the Claude app (which imports it) and resumes in a terminal', () => {
    const run = newRun()
    setNativeRef(db, run.id, '00000003-0000-4000-8000-000000000001')
    expect(row(run.id)).toMatchObject({ opensIn: 'claude', resumeCommand: 'claude --resume 00000003-0000-4000-8000-000000000001' })
  })

  it('unseen output reads as unseen until it is marked seen; a run with no output has nothing to see', () => {
    const run = newRun()
    expect(row(run.id).seenAt).toBe(row(run.id).lastActivityAt)
    setRunStatus(db, run.id, 'idle', { hasOutput: true })
    expect(row(run.id).seenAt).toBeNull()
    markOutputSeen(db, run.id)
    expect(row(run.id).seenAt).toBe(row(run.id).lastActivityAt)
  })

  it('maps every status to a last turn', () => {
    const expected = { starting: 'in_progress', running: 'in_progress', idle: 'completed', completed: 'completed', interrupted: 'interrupted', failed: 'failed' } as const
    for (const [status, lastTurn] of Object.entries(expected)) {
      const run = newRun()
      db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, run.id)
      expect(row(run.id).lastTurn).toBe(lastTurn)
    }
  })

  it('lists every run, newest activity first', () => {
    const older = newRun()
    const newer = newRun()
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(1_000, older.id)
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(2_000, newer.id)
    expect(rows().map((r) => r.id)).toEqual([newer.id, older.id])
    expect(rows()[0]!.lastActivityAt).toBe(new Date(2_000).toISOString())
  })
})

describe('filing an outside session', () => {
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

  it('becomes a newRun observed run, leaves the outside list, and shows as a run card', async () => {
    const id = session()
    const run = await fileOutsideSession(db, id, { readHistory: async () => null })
    expect(run).toMatchObject({ origin: 'external', nativeRef: 'placeholder-thread-2', folder: `${HOME}/projects/outside` })
    expect(isObserved(run)).toBe(true)
    expect(getExternalSession(db, id)).toMatchObject({ state: 'filed', runId: run.id })
    expect(outsideRows(db, HOME, SOURCES)).toEqual([])
    expect(rows().map((r) => [r.id, r.kind, r.title, r.opensIn])).toEqual([[run.id, 'run', 'Placeholder outside title', 'codex']])
    // A second call finds it filed and returns the same run.
    expect((await fileOutsideSession(db, id, { readHistory: async () => null })).id).toBe(run.id)
  })

  it('outside rows say they are outside sessions', () => {
    session()
    expect(outsideRows(db, HOME, SOURCES).map((r) => r.kind)).toEqual(['outside'])
  })
})

describe('a tool approval open in Orbit', () => {
  const approvalFor = (provider: Provider, ref: string, cut: string | null = null) =>
    (p: Provider, r: string) => p === provider && r === ref ? { id: 'held', cut, expandable: cut !== null } : undefined

  it('puts an outside session in Needs you while it waits, by provider and native ref', () => {
    upsertExternalSession(db, { provider: 'claude', nativeRef: 'sess-wait', folder: null, title: 'T', firstMessage: 'x', lastActivityAt: Date.now() })
    expect(outsideRows(db, HOME, SOURCES)[0]!.needsYou).toBe(false)
    expect(outsideRows(db, HOME, SOURCES, { approvalFor: approvalFor('claude', 'sess-wait') })[0]).toMatchObject({
      needsYou: true, approval: { source: 'outside', id: 'held' },
    })
    expect(outsideRows(db, HOME, SOURCES, { approvalFor: approvalFor('codex', 'sess-wait') })[0]!.needsYou).toBe(false)
    const cut = outsideRows(db, HOME, SOURCES, { approvalFor: approvalFor('claude', 'sess-wait', 'Input truncated') })[0]!
    expect(cut.waitingReason).toBe('approval')
    expect(cut.approval).toBeUndefined()
  })

  it('puts a run (a filed outside session) in Needs you while it waits', () => {
    const run = newRun({ provider: 'codex' })
    setNativeRef(db, run.id, 'thread-wait')
    expect(runRows(db, HOME, SOURCES, { approvalFor: approvalFor('codex', 'thread-wait') }).find((r) => r.id === run.id)).toMatchObject({
      needsYou: true,
      waitingReason: 'approval',
      approval: { source: 'outside', id: 'held' },
    })
    expect(row(run.id).needsYou).toBe(false)
    // Over a question it asked in text, the held approval is the reason.
    setRunStatus(db, run.id, 'idle')
    setWaitsOnYou(db, run.id, true)
    expect(row(run.id).waitingReason).toBe('text')
    expect(runRows(db, HOME, SOURCES, { approvalFor: approvalFor('codex', 'thread-wait') }).find((r) => r.id === run.id)!.waitingReason).toBe('approval')
  })
})

describe('drivenNow', () => {
  it('is true only while a run Orbit drives under that session is starting or running', async () => {
    const run = newRun({ provider: 'codex' })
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
    const run = await fileOutsideSession(db, id, { readHistory: async () => null })
    setRunStatus(db, run.id, 'running')
    expect(drivenNow(db, 'claude', 'sess-observed')).toBe(false)
  })
})

describe('drivenActiveCount', () => {
  const ALL = ['claude', 'codex', 'gemini'] as const

  it('counts only runs Orbit drives through a starting or running turn', async () => {
    expect(drivenActiveCount(db, ALL)).toBe(0)
    const a = newRun({ provider: 'codex' })
    const b = newRun({ provider: 'claude' })
    const c = newRun({ provider: 'claude' })
    setRunStatus(db, a.id, 'running')
    setRunStatus(db, c.id, 'idle')
    // b stays starting: it counts.
    expect(drivenActiveCount(db, ALL)).toBe(2)
    const id = upsertExternalSession(db, { provider: 'claude', nativeRef: 'sess-count', folder: null, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    const observed = await fileOutsideSession(db, id, { readHistory: async () => null })
    setRunStatus(db, observed.id, 'running')
    expect(drivenActiveCount(db, ALL)).toBe(2)
    setRunStatus(db, a.id, 'completed')
    setRunStatus(db, b.id, 'interrupted', { error: 'x' })
    expect(drivenActiveCount(db, ALL)).toBe(0)
  })

  it('counts only the providers asked for', () => {
    setRunStatus(db, newRun({ provider: 'gemini' }).id, 'running')
    setRunStatus(db, newRun({ provider: 'claude' }).id, 'running')
    newRun({ provider: 'codex' })
    expect(drivenActiveCount(db, ['gemini'])).toBe(1)
    expect(drivenActiveCount(db, ['claude', 'codex'])).toBe(2)
    expect(drivenActiveCount(db, [])).toBe(0)
  })
})

describe('approval wiring', () => {
  it('a session with an outside row gets its thread event and one outside board event', () => {
    const id = upsertExternalSession(db, { provider: 'claude', nativeRef: 'w-out', folder: null, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    expect(approvalEvents(db, 'claude', 'w-out')).toEqual({ events: [{ kind: 'thread', key: `outside:${id}` }, { kind: 'outside', listOnly: true, outsideIds: [id] }], unlisted: false })
  })

  it('a run gets its thread event and one sessions event', () => {
    const run = newRun({ provider: 'codex' })
    setNativeRef(db, run.id, 'w-run')
    expect(approvalEvents(db, 'codex', 'w-run')).toEqual({ events: [{ kind: 'thread', key: `run:${run.id}` }, { kind: 'sessions', runIds: [run.id] }], unlisted: false })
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
