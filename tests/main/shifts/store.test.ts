// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import {
  addDecision,
  addReport,
  addVerification,
  answerDecision,
  attemptByCapability,
  bindAttemptRun,
  createAttempt,
  createShift,
  endAttempt,
  finishShift,
  getItem,
  getShift,
  latestAttemptOfRun,
  listShifts,
  moveItem,
  type NewShift,
  type NewVerification,
  openAttemptOfRun,
  releaseWorkspace,
  setItemRun,
  setItemWorkspace,
  setReview,
  shiftLinks,
  workspaceReserved,
} from '../../../src/main/store/shifts'
import { shiftLinksOf } from '../../../src/shared/shifts'

// The shift store's guards: which attempt a capability authenticates, which attempt a worker's fence comes from, and
// the compare-and-set every phase change goes through.

const CAP = 'A'.repeat(43)
const OTHER_CAP = 'B'.repeat(43)

let home: string
let db: DatabaseSync
let itemId: string
let shiftId: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'orbit-shift-store-'))
  process.env['ORBIT_HOME'] = home
  db = openDb(dbPath())
  const made = createShift(db, {
    title: 'Exports',
    preset: 'night',
    timezone: 'UTC',
    startsAt: 1_000,
    stopStartingAt: 3_600_000,
    keepAwake: false,
    sourceRef: null,
    sourceRunId: null,
    brief: { outcome: 'Fix the export rows', context: '', reserved: [], check: '', pinned: [] },
    items: [{ outcome: 'Fix the export rows', sourceFolder: '/repo', model: 'gpt-6.1-terra', effort: null }],
  })
  shiftId = made.shiftId
  itemId = made.itemIds[0]!
})

afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(home, { recursive: true, force: true })
})

const attempt = (capability: string, createdAt: number) => createAttempt(db, { itemId, briefRevision: 1, capability, scratch: `/tmp/orbit-shift-${createdAt}` }, createdAt)

describe('attemptByCapability', () => {
  it('authenticates only an open attempt bound to the run it is sent for', () => {
    const id = attempt(CAP, 1_000)
    // Not bound to a run yet: the worker has not started, so nothing it sends can match.
    expect(attemptByCapability(db, 'run-1', CAP)).toBeNull()
    bindAttemptRun(db, id, 'run-1')
    expect(attemptByCapability(db, 'run-1', CAP)).toEqual({ id, itemId, runId: 'run-1', briefRevision: 1, capability: CAP, scratch: '/tmp/orbit-shift-1000', endedAt: null })
    expect(attemptByCapability(db, 'run-2', CAP)).toBeNull()
    expect(attemptByCapability(db, 'run-1', OTHER_CAP)).toBeNull()
    endAttempt(db, id, 5_000)
    expect(attemptByCapability(db, 'run-1', CAP)).toBeNull()
  })
})

describe('openAttemptOfRun and latestAttemptOfRun', () => {
  it('the open attempt is gone once ended, while the latest still returns it, with its end', () => {
    const id = attempt(CAP, 1_000)
    bindAttemptRun(db, id, 'run-1')
    expect(openAttemptOfRun(db, 'run-1')?.id).toBe(id)
    endAttempt(db, id, 5_000)
    expect(openAttemptOfRun(db, 'run-1')).toBeNull()
    expect(latestAttemptOfRun(db, 'run-1')).toEqual({ id, itemId, runId: 'run-1', briefRevision: 1, capability: CAP, scratch: '/tmp/orbit-shift-1000', endedAt: 5_000 })
    // Ending twice keeps the first end.
    endAttempt(db, id, 9_000)
    expect(latestAttemptOfRun(db, 'run-1')?.endedAt).toBe(5_000)
  })

  it('returns the newest of a run\'s attempts, ended or not, and nothing for a run with none', () => {
    const first = attempt(CAP, 1_000)
    bindAttemptRun(db, first, 'run-1')
    endAttempt(db, first, 2_000)
    const second = attempt(OTHER_CAP, 3_000)
    bindAttemptRun(db, second, 'run-1')
    expect(latestAttemptOfRun(db, 'run-1')?.id).toBe(second)
    expect(openAttemptOfRun(db, 'run-1')?.id).toBe(second)
    endAttempt(db, second, 4_000)
    expect(latestAttemptOfRun(db, 'run-1')).toMatchObject({ id: second, capability: OTHER_CAP, endedAt: 4_000 })
    expect(openAttemptOfRun(db, 'run-1')).toBeNull()
    expect(latestAttemptOfRun(db, 'run-2')).toBeNull()
  })
})

describe('moveItem', () => {
  it('moves only from one of the given phases, and the loser learns it lost', () => {
    expect(moveItem(db, itemId, ['queued'], 'running', 'Starting', 2_000)).toBe(true)
    expect(getItem(db, itemId)!.phase).toBe('running')
    // A second start racing the first: it finds the item no longer queued and changes nothing.
    expect(moveItem(db, itemId, ['queued'], 'running', 'Starting again', 3_000)).toBe(false)
    expect(moveItem(db, itemId, ['checking', 'needs_decision'], 'stopped', 'Stopped', 3_000)).toBe(false)
    expect(getShift(db, shiftId)!.items[0]).toMatchObject({ phase: 'running', phaseDetail: 'Starting' })
    expect(moveItem(db, itemId, ['running', 'checking'], 'checking', null, 4_000)).toBe(true)
    expect(getShift(db, shiftId)!.items[0]).toMatchObject({ phase: 'checking', phaseDetail: null })
    expect(moveItem(db, 'no-such-item', ['checking'], 'ready')).toBe(false)
  })
})

const brief = { outcome: 'Fix it', context: '', reserved: [], check: 'sh check.sh', pinned: [] }
/** A shift of `outcomes`, one item each, made at `createdAt`. */
const shiftOf = (createdAt: number, outcomes: string[], over: Partial<NewShift> = {}) =>
  createShift(
    db,
    {
      title: outcomes.join(', '),
      preset: 'away',
      timezone: 'UTC',
      startsAt: createdAt,
      stopStartingAt: createdAt + 3_600_000,
      keepAwake: false,
      sourceRef: null,
      sourceRunId: null,
      brief,
      items: outcomes.map((outcome) => ({ outcome, sourceFolder: '/repo', model: 'gpt-6.1-terra', effort: null })),
      ...over,
    },
    createdAt,
  )
const check = (item: string, endedAt: number, v: Partial<NewVerification> = {}) =>
  addVerification(db, {
    itemId: item,
    attemptId: null,
    command: 'sh check.sh',
    cwd: '/w',
    baseCommit: 'b'.repeat(40),
    inputTree: 't'.repeat(40),
    result: 'failed',
    exitCode: 1,
    logPath: null,
    snapshotCommit: null,
    detail: null,
    startedAt: endedAt - 10,
    endedAt,
    ...v,
  })

describe('listShifts and getShift', () => {
  it("read every item's decisions, newest check, checkpoints and latest summary, each item its own and in position order", () => {
    const a = shiftOf(1_000, ['First', 'Second'])
    const b = shiftOf(2_000, ['Third'])
    const [a1, a2] = a.itemIds as [string, string]
    const b1 = b.itemIds[0]!
    const attemptA1 = createAttempt(db, { itemId: a1, briefRevision: 1, capability: CAP, scratch: '/tmp/orbit-shift-a1' })
    const attemptB1 = createAttempt(db, { itemId: b1, briefRevision: 1, capability: OTHER_CAP, scratch: '/tmp/orbit-shift-b1' })
    const asked = (question: string, at: number) =>
      addDecision(db, { itemId: a1, attemptId: attemptA1, briefRevision: 1, question, recommended: 'R', consequence: 'C', dedupe: question }, at).id
    const answered = asked('Earlier?', 10)
    answerDecision(db, answered, 'Yes', 15)
    asked('Later?', 20)
    check(a1, 100)
    check(a1, 200, { result: 'passed', exitCode: 0 })
    // The same end time: the one recorded last is the newest.
    const newest = check(a1, 200, { result: 'passed', exitCode: 0, snapshotCommit: 's'.repeat(40) })
    const report = (item: string, attempt: string, kind: 'checkpoint' | 'submit', body: object, at: number) =>
      addReport(db, { attemptId: attempt, itemId: item, kind, body, dedupe: JSON.stringify([item, body]) }, at)
    report(a1, attemptA1, 'checkpoint', { note: 'Found it' }, 5)
    report(a1, attemptA1, 'submit', { summary: 'First go' }, 6)
    report(a1, attemptA1, 'checkpoint', { note: 'Fixed it' }, 7)
    report(a1, attemptA1, 'submit', { summary: 'Second go' }, 8)
    report(b1, attemptB1, 'checkpoint', { note: 'Third item note' }, 9)

    const list = listShifts(db)
    expect(list.map((s) => s.id)).toEqual([shiftId, b.shiftId, a.shiftId])
    const [, shownB, shownA] = list as [unknown, (typeof list)[number], (typeof list)[number]]
    expect(shownA.items.map((i) => i.id)).toEqual([a1, a2])
    expect(shownA.items[0]).toMatchObject({
      decisions: [
        { id: answered, itemId: a1, question: 'Earlier?', answer: 'Yes', answeredAt: new Date(15).toISOString(), createdAt: new Date(10).toISOString() },
        { itemId: a1, question: 'Later?', answer: null, answeredAt: null, createdAt: new Date(20).toISOString() },
      ],
      verification: { id: newest, result: 'passed', snapshotCommit: 's'.repeat(40), ranAt: new Date(200).toISOString() },
      checkpoints: [
        { note: 'Found it', at: new Date(5).toISOString() },
        { note: 'Fixed it', at: new Date(7).toISOString() },
      ],
      summary: 'Second go',
    })
    expect(shownA.items[1]).toMatchObject({ id: a2, outcome: 'Second', decisions: [], verification: null, checkpoints: [], summary: null })
    expect(shownB.items).toHaveLength(1)
    expect(shownB.items[0]).toMatchObject({ id: b1, decisions: [], verification: null, checkpoints: [{ note: 'Third item note' }], summary: null })
    // One shift read alone is the same view as in the list.
    expect(getShift(db, a.shiftId)).toEqual(shownA)
    expect(getShift(db, b.shiftId)).toEqual(shownB)
    expect(getShift(db, 'no-such-shift')).toBeNull()
  })

  it('reads a page of shifts with no items, and a limit', () => {
    shiftOf(1_000, [])
    expect(listShifts(db, 1).map((s) => s.id)).toEqual([shiftId])
    expect(listShifts(db).at(-1)!.items).toEqual([])
  })

  it('lists every shift past the limit with an item waiting on the engineer, newest first, and none with nothing waiting', () => {
    const asking = (createdAt: number, phase: 'needs_decision' | 'stopped') => {
      const made = shiftOf(createdAt, [`Asking, ${phase}`])
      const item = made.itemIds[0]!
      addDecision(db, { itemId: item, attemptId: null, briefRevision: 1, question: `Q${createdAt}?`, recommended: '', consequence: '', dedupe: `q${createdAt}` }, createdAt)
      expect(moveItem(db, item, ['queued'], phase)).toBe(true)
      return made.shiftId
    }
    const handedBack = (createdAt: number, review: 'accepted' | 'rework' | null) => {
      const made = shiftOf(createdAt, ['Ready, waiting', 'Handed back'])
      expect(moveItem(db, made.itemIds[1]!, ['queued'], 'check_failed')).toBe(true)
      if (review) setReview(db, made.itemIds[1]!, review)
      return made.shiftId
    }
    const decision = asking(6_000, 'needs_decision')
    asking(5_000, 'stopped')
    const failed = handedBack(4_000, null)
    handedBack(3_000, 'accepted')
    handedBack(2_000, 'rework')
    shiftOf(1_000, ['Queued'])
    // The newest (beforeEach's) is the page; of the older ones, only those with a decision or a result to review follow.
    expect(listShifts(db, 1).map((s) => s.id)).toEqual([shiftId, decision, failed])
    // Within the page, nothing is listed twice.
    expect(listShifts(db, 2).map((s) => s.id)).toEqual([shiftId, decision, failed])
    expect(listShifts(db).map((s) => s.id)).toHaveLength(7)
  })
})

describe('shiftLinks', () => {
  it("is the shared projection (shiftLinksOf) of the shifts' own views, read in one query", () => {
    const older = shiftOf(1_000, ['Old work'], { sourceRunId: 'source-run' })
    const newer = shiftOf(2_000, ['Asks', 'Works', 'Waits'], { sourceRunId: 'source-run' })
    const [asks, works, waits] = newer.itemIds as [string, string, string]
    setItemRun(db, older.itemIds[0]!, 'old-worker')
    setItemRun(db, asks, 'asking-worker')
    setItemRun(db, works, 'working-worker')
    moveItem(db, asks, ['queued'], 'needs_decision')
    addDecision(db, { itemId: asks, attemptId: null, briefRevision: 1, question: 'Q?', recommended: 'A', consequence: 'C', dedupe: 'q' })
    moveItem(db, works, ['queued'], 'running')
    moveItem(db, waits, ['queued'], 'ready')
    setReview(db, waits, 'accepted')

    const links = shiftLinks(db)
    expect(links).toEqual(shiftLinksOf(listShifts(db)))
    // A worker's own item; the source thread links the newest shift, at its item that needs the engineer.
    expect(links.get('asking-worker')).toEqual({ shiftId: newer.shiftId, itemId: asks, role: 'worker', label: '1 decision', needsYou: true })
    expect(links.get('working-worker')).toEqual({ shiftId: newer.shiftId, itemId: works, role: 'worker', label: 'Working', needsYou: false })
    expect(links.get('old-worker')).toEqual({ shiftId: older.shiftId, itemId: older.itemIds[0], role: 'worker', label: 'Queued', needsYou: false })
    expect(links.get('source-run')).toEqual({ shiftId: newer.shiftId, itemId: asks, role: 'source', label: '1 decision', needsYou: false })
  })

  it('leaves out a shift finished more than 30 days ago', () => {
    const old = shiftOf(1_000, ['Long done'], { sourceRunId: 'source-run' })
    setItemRun(db, old.itemIds[0]!, 'old-worker')
    const now = 100 * 86_400_000
    finishShift(db, old.shiftId, now - 31 * 86_400_000)
    expect(shiftLinks(db, now).has('old-worker')).toBe(false)
    expect(shiftLinks(db, now).has('source-run')).toBe(false)
    db.prepare('UPDATE shifts SET finished_at = ? WHERE id = ?').run(now - 29 * 86_400_000, old.shiftId)
    expect(shiftLinks(db, now).get('old-worker')).toMatchObject({ shiftId: old.shiftId, role: 'worker' })
  })
})

describe('workspaceReserved', () => {
  it('holds the workspace and any folder holding it, by real path, until the item releases it', async () => {
    const root = join(home, 'shifts', 'work', itemId)
    mkdirSync(join(root, 'sub', 'deeper'), { recursive: true })
    const link = join(home, 'link-to-work')
    symlinkSync(root, link)
    // The item works in a subfolder of its worktree: the worktree root holds it.
    setItemWorkspace(db, itemId, { workspace: join(root, 'sub'), branch: 'orbit/shift-x', baseCommit: 'b'.repeat(40) })
    expect(await workspaceReserved(db, root)).toBe(true)
    expect(await workspaceReserved(db, join(root, 'sub'))).toBe(true)
    expect(await workspaceReserved(db, link)).toBe(true)
    // A folder inside the workspace, or a sibling sharing its name's start, does not hold it.
    expect(await workspaceReserved(db, join(root, 'sub', 'deeper'))).toBe(false)
    expect(await workspaceReserved(db, `${root}-other`)).toBe(false)
    releaseWorkspace(db, itemId)
    expect(getItem(db, itemId)!.workspaceReleased).toBe(true)
    expect(await workspaceReserved(db, root)).toBe(false)
  })

  it('holds nothing for an item with no workspace yet', async () => {
    expect(await workspaceReserved(db, home)).toBe(false)
  })
})

describe('getItem', () => {
  it("carries the engineer's review", () => {
    expect(getItem(db, itemId)!.review).toBeNull()
    setReview(db, itemId, 'rework')
    expect(getItem(db, itemId)!.review).toBe('rework')
  })
})
