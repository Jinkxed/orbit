// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { OutsideSession } from '../../../src/main/outside/sources/types'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import {
  canJudgeWaiting, getExternalSession, listExternalSessions, markDismissed, markDriven, markFiled, setAppStates, setMarkedDone, setObservedRecord, setTrackedRecord,
  listedSignature, setTrackedSignature, trackedSessions, setWaitingJudgment, upsertExternalSession, waitingDue,
} from '../../../src/main/store/external'
import { createRun, getRun } from '../../../src/main/store/runs'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-ext-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const session = (over: Partial<OutsideSession> = {}): OutsideSession => ({
  provider: 'claude',
  nativeRef: '00000003-0000-4000-8000-000000000001',
  folder: '/Users/placeholder/fixture/project',
  title: null,
  firstMessage: 'Placeholder first ask',
  lastActivityAt: 1_000,
  ...over,
})

describe('external sessions store', () => {
  it('prioritizes changed records, then latest activity, with stable ties as signatures move', () => {
    const add = (nativeRef: string, lastActivityAt: number) => upsertExternalSession(db, session({ nativeRef, lastActivityAt })).id
    const newest = add('fresh', 3000)
    const a = add('a', 2000)
    const b = add('b', 2000)
    const first = () => trackedSessions(db, 2).map((s) => s.id)
    setTrackedSignature(db, newest, listedSignature(3000))
    setTrackedSignature(db, a, listedSignature(1000))
    expect(first()).toEqual([a, b].sort())
    setTrackedSignature(db, b, listedSignature(2000))
    expect(first()).toEqual([a, newest])
    markDismissed(db, a)
    expect(first()).toEqual([newest, b])
  })

  it('stores a listed session once as new, and a later listing refreshes it', () => {
    const first = upsertExternalSession(db, session())
    expect(first.created).toBe(true)

    const again = upsertExternalSession(db, session({ title: 'Placeholder title', lastActivityAt: 2_000 }))
    expect(again).toEqual({ id: first.id, created: false })

    expect(listExternalSessions(db)).toEqual([
      expect.objectContaining({
        id: first.id,
        provider: 'claude',
        nativeRef: '00000003-0000-4000-8000-000000000001',
        folder: '/Users/placeholder/fixture/project',
        title: 'Placeholder title',
        firstMessage: 'Placeholder first ask',
        lastActivityAt: 2_000,
        state: 'new',
        runId: null,
      }),
    ])
  })

  it('a later listing without a title keeps the known one', () => {
    const { id } = upsertExternalSession(db, session({ title: 'Placeholder known title' }))
    upsertExternalSession(db, session({ title: null, lastActivityAt: 2_000 }))
    expect(listExternalSessions(db).find((s) => s.id === id)?.title).toBe('Placeholder known title')
  })

  it('the same native ref under another provider is another session', () => {
    upsertExternalSession(db, session())
    expect(upsertExternalSession(db, session({ provider: 'codex' })).created).toBe(true)
    expect(listExternalSessions(db)).toHaveLength(2)
  })

  it('an older listing never moves last activity back', () => {
    const { id } = upsertExternalSession(db, session({ lastActivityAt: 5_000 }))
    upsertExternalSession(db, session({ lastActivityAt: 3_000 }))
    expect(getExternalSession(db, id)?.lastActivityAt).toBe(5_000)
  })

  it('a rescan never revives a dismissed session', () => {
    const { id } = upsertExternalSession(db, session())
    db.prepare("UPDATE external_sessions SET state = 'dismissed' WHERE id = ?").run(id)

    upsertExternalSession(db, session({ lastActivityAt: 9_000 }))

    expect(getExternalSession(db, id)?.state).toBe('dismissed')
    expect(listExternalSessions(db)).toEqual([])
    expect(listExternalSessions(db, 'dismissed').map((s) => s.id)).toEqual([id])
  })

  it('lists newest activity first', () => {
    const older = upsertExternalSession(db, session({ nativeRef: 'a', lastActivityAt: 1_000 })).id
    const newer = upsertExternalSession(db, session({ nativeRef: 'b', lastActivityAt: 2_000 })).id
    expect(listExternalSessions(db).map((s) => s.id)).toEqual([newer, older])
  })

  it('keeps a parent ref from a listing or the app state, and never forgets a known one', () => {
    const { id } = upsertExternalSession(db, session({ parentRef: 'parent-a' }))
    expect(getExternalSession(db, id)?.parentRef).toBe('parent-a')
    upsertExternalSession(db, session({ parentRef: null, lastActivityAt: 2_000 }))
    expect(getExternalSession(db, id)?.parentRef).toBe('parent-a')

    const other = upsertExternalSession(db, session({ nativeRef: 'listed-before' })).id
    const app = { desktopSessionId: null, lastFocusedAt: null, awaitingPerson: false, parentRef: null }
    expect(setAppStates(db, 'claude', new Map([['listed-before', { ...app, parentRef: 'parent-b' }]]))).toBe(true)
    expect(getExternalSession(db, other)?.parentRef).toBe('parent-b')
    expect(setAppStates(db, 'claude', new Map([['listed-before', { ...app, parentRef: null }]]))).toBe(false)
    expect(getExternalSession(db, other)?.parentRef).toBe('parent-b')
  })

  it('rejects a state outside the allowed values', () => {
    const { id } = upsertExternalSession(db, session())
    expect(() => db.prepare("UPDATE external_sessions SET state = 'archived' WHERE id = ?").run(id)).toThrow(/CHECK/)
  })
})

describe('waits on you', () => {
  const record = (id: string, lastTurn: string, recordActivityAt: number) =>
    setTrackedRecord(db, id, { lastTurn, recordActivityAt, awaitingUser: false, jobsText: null, sig: null })

  it.each(['tracked', 'filed'])('excludes %s Copilot sessions before limiting the waiting queue', (state) => {
    const claude = upsertExternalSession(db, session()).id
    const copilot = upsertExternalSession(db, session({ provider: 'copilot' })).id
    record(claude, 'completed', 5_000)
    record(copilot, 'completed', 6_000)
    if (state === 'filed') {
      const run = createRun(db, { instruction: 'Example', provider: 'copilot', model: 'copilot-default', effort: null, permissionProfile: 'auto', folder: root })
      markFiled(db, copilot, run.id)
    }
    expect(waitingDue(db, 0, 1).map((s) => s.id)).toEqual([claude])
    expect(canJudgeWaiting(db, copilot)).toBe(false)
    expect(setWaitingJudgment(db, copilot, 6_000, true)).toBe(false)
  })

  it('excludes a desktop child even before its parent resolves, preserving open requests', () => {
    const id = upsertExternalSession(db, session()).id
    record(id, 'completed', 5_000)
    const state = { spawned: true, desktopSessionId: null, lastFocusedAt: null, awaitingPerson: true, parentRef: null }
    setAppStates(db, 'claude', new Map([[session().nativeRef, state]]))
    expect(waitingDue(db, 0, 1)).toEqual([])
    expect(getExternalSession(db, id)?.desktopAwaiting).toBe(true)
  })

  it('ignores existing and in-flight judgments once the provider reveals a parent', () => {
    const id = upsertExternalSession(db, session()).id
    record(id, 'completed', 5_000)
    expect(setWaitingJudgment(db, id, 5_000, true)).toBe(true)
    upsertExternalSession(db, session({ parentRef: 'parent' }))
    expect(getExternalSession(db, id)?.waitsOnYou).toBe(false)
    expect(setWaitingJudgment(db, id, 5_000, true)).toBe(false)
    record(id, 'completed', 6_000)
    expect(waitingDue(db, 0, 1)).toEqual([])
  })

  it('counts only while the record it was judged for is still the one shown', () => {
    const id = upsertExternalSession(db, session()).id
    record(id, 'completed', 5_000)
    expect(getExternalSession(db, id)!.waitsOnYou).toBe(false)

    expect(setWaitingJudgment(db, id, 5_000, true)).toBe(true)
    expect(getExternalSession(db, id)!.waitsOnYou).toBe(true)

    // A newer record stops the old judgment counting at once, before it is judged again.
    record(id, 'in_progress', 6_000)
    expect(getExternalSession(db, id)!.waitsOnYou).toBe(false)
    // A judgment for the older record landing late is dropped.
    expect(setWaitingJudgment(db, id, 5_000, true)).toBe(false)
    expect(getExternalSession(db, id)!.waitsOnYou).toBe(false)

    record(id, 'completed', 7_000)
    expect(setWaitingJudgment(db, id, 7_000, false)).toBe(true)
    expect(getExternalSession(db, id)!.waitsOnYou).toBe(false)
  })

  it('is due for a completed last turn not judged for its record, newest first, within the window and limit', () => {
    const ids = ['00000003-0000-4000-8000-000000000001', '00000003-0000-4000-8000-000000000002', '00000003-0000-4000-8000-000000000003'].map(
      (nativeRef) => upsertExternalSession(db, session({ nativeRef })).id,
    )
    const [older, newer, working] = ids as [string, string, string]
    record(older, 'completed', 5_000)
    record(newer, 'completed', 6_000)
    record(working, 'in_progress', 7_000)
    const stale = upsertExternalSession(db, session({ nativeRef: '00000003-0000-4000-8000-000000000004' })).id
    record(stale, 'completed', 1_000)
    const dismissed = upsertExternalSession(db, session({ nativeRef: '00000003-0000-4000-8000-000000000005' })).id
    record(dismissed, 'completed', 8_000)
    markDismissed(db, dismissed)
    const unread = upsertExternalSession(db, session({ nativeRef: '00000003-0000-4000-8000-000000000006' })).id

    expect(waitingDue(db, 2_000, 10).map((s) => s.id)).toEqual([newer, older])
    expect(waitingDue(db, 2_000, 1)).toEqual([
      { id: newer, provider: 'claude', nativeRef: '00000003-0000-4000-8000-000000000002', runId: null, recordActivityAt: 6_000 },
    ])
    expect(waitingDue(db, 0, 10).map((s) => s.id)).not.toContain(unread)

    // Judged for its record (either way): no longer due, until the record moves on.
    setWaitingJudgment(db, newer, 6_000, false)
    expect(waitingDue(db, 2_000, 10).map((s) => s.id)).toEqual([older])
    record(newer, 'completed', 9_000)
    expect(waitingDue(db, 2_000, 10).map((s) => s.id)).toEqual([newer, older])
  })

  it('skips a session marked done at or after its record, or already waiting on a question card', () => {
    const [done, doneBefore, asking] = ['00000003-0000-4000-8000-000000000011', '00000003-0000-4000-8000-000000000012', '00000003-0000-4000-8000-000000000013'].map(
      (nativeRef) => upsertExternalSession(db, session({ nativeRef })).id,
    ) as [string, string, string]
    record(done, 'completed', 5_000)
    setMarkedDone(db, done, true, 5_000)
    record(doneBefore, 'completed', 5_000)
    setMarkedDone(db, doneBefore, true, 4_999)
    setTrackedRecord(db, asking, { lastTurn: 'completed', recordActivityAt: 5_000, awaitingUser: true, jobsText: null, sig: null })
    expect(waitingDue(db, 0, 10).map((s) => s.id)).toEqual([doneBefore])

    // Work after the mark is due again.
    record(done, 'completed', 6_000)
    expect(waitingDue(db, 0, 10).map((s) => s.id)).toEqual([done, doneBefore])
  })

  it('judges a filed session Orbit only observes, never one it drives', () => {
    const id = upsertExternalSession(db, session()).id
    const run = createRun(db, {
      instruction: 'x', provider: 'claude', model: 'unknown', effort: null, permissionProfile: 'auto', folder: '/Users/placeholder',
    })
    markFiled(db, id, run.id)
    setObservedRecord(db, run.id, { lastTurn: 'completed', recordActivityAt: 5_000, importedThrough: null, jobsText: null })
    expect(waitingDue(db, 0, 10)).toEqual([{ id, provider: 'claude', nativeRef: session().nativeRef, runId: run.id, recordActivityAt: 5_000 }])
    expect(setWaitingJudgment(db, id, 5_000, true)).toBe(true)
    expect(getExternalSession(db, id)!.waitsOnYou).toBe(true)

    // Orbit continues it: its own turns are judged as they end, so the session row is neither due nor judged.
    markDriven(db, run.id, 6_000)
    db.prepare('UPDATE external_sessions SET record_activity_at = 7_000 WHERE id = ?').run(id)
    expect(waitingDue(db, 0, 10)).toEqual([])
    expect(setWaitingJudgment(db, id, 7_000, true)).toBe(false)
  })

  /** An outside session filed under a (completed) run, observed with `lastTurn` at `at`. */
  function filedObserved(lastTurn: string, at: number) {
    const id = upsertExternalSession(db, session()).id
    const runId = createRun(db, {
      instruction: 'y', provider: 'claude', model: 'unknown', effort: null, permissionProfile: 'auto', folder: '/Users/placeholder', origin: 'external',
    }).id
    db.prepare("UPDATE runs SET status = 'completed' WHERE id = ?").run(runId)
    markFiled(db, id, runId)
    setObservedRecord(db, runId, { lastTurn, recordActivityAt: at, importedThrough: null, jobsText: null })
    return { id, runId }
  }

  it('counts only while the last turn is still completed: a turn starting within the same second stops it', () => {
    const { id, runId } = filedObserved('completed', 5_000)
    expect(setWaitingJudgment(db, id, 5_000, true)).toBe(true)
    expect(getExternalSession(db, id)!.waitsOnYou).toBe(true)
    expect(getRun(db, runId)!.waitsOnYou).toBe(true)

    // Whole-second record times: the new turn leaves record_activity_at as it was.
    setObservedRecord(db, runId, { lastTurn: 'in_progress', recordActivityAt: 5_000, importedThrough: null, jobsText: null })
    expect(getExternalSession(db, id)!.waitsOnYou).toBe(false)
    expect(getRun(db, runId)!.waitsOnYou).toBe(false)
    // Nor is a turn in progress ever judged.
    db.prepare('UPDATE external_sessions SET waiting_judged_at = NULL WHERE id = ?').run(id)
    expect(setWaitingJudgment(db, id, 5_000, true)).toBe(false)
  })
})

describe('external sessions migration', () => {
  it('adds the columns added since to a table made before them', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { migrate } = await import('../../../src/main/store/db')
    const old = new DatabaseSync(':memory:')
    old.exec(`CREATE TABLE external_sessions (id TEXT PRIMARY KEY, provider TEXT NOT NULL, native_ref TEXT NOT NULL, folder TEXT,
      title TEXT, first_message TEXT NOT NULL, last_activity_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'new', run_id TEXT, created_at INTEGER NOT NULL, UNIQUE (provider, native_ref))`)
    migrate(old)
    const cols = (old.prepare('PRAGMA table_info(external_sessions)').all() as { name: string }[]).map((c) => c.name)
    expect(cols).toEqual(expect.arrayContaining(['started_in', 'last_turn', 'parent_ref']))
    old.close()
  })
})
