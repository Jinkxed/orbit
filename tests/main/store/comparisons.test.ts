// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { comparisonByRequest, getComparison, listComparisons, saveComparison } from '../../../src/main/store/comparisons'
import { openDb } from '../../../src/main/store/db'
import { createGoal } from '../../../src/main/store/goals'
import { recordVersions } from '../../../src/main/store/artifacts'
import { writeFileSync } from 'node:fs'
import { appendEvent, createStepAndRun, finalAnswer } from '../../../src/main/store/runs'

let root: string
let db: DatabaseSync
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-cmp-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const newRun = (goalId: string) =>
  createStepAndRun(db, { goalId, instruction: 'go', action: null, provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: root } as Parameters<typeof createStepAndRun>[1])

const row = (goalId: string, run: { stepId: string }, source: string, requestId: string) => ({
  stepId: run.stepId,
  goalId,
  kind: 'second_opinion' as const,
  sourceRunId: source,
  target: { kind: 'answer' as const, runId: source },
  targetSha256: null,
  snapshotPath: null,
  answerText: 'the answer',
  packet: '{}',
  removed: '{}',
  requestId,
})

describe('finalAnswer', () => {
  it('returns the latest final assistant message', () => {
    const g = createGoal(db, { title: 'G', icon: 'rocket', color: 'blue' })
    const run = newRun(g.id)
    appendEvent(db, run.id, { type: 'message', role: 'user', text: 'go', final: true })
    appendEvent(db, run.id, { type: 'message', role: 'assistant', text: 'draft', final: false })
    appendEvent(db, run.id, { type: 'message', role: 'assistant', text: 'first', final: true })
    const seq = appendEvent(db, run.id, { type: 'message', role: 'assistant', text: 'second', final: true })
    appendEvent(db, run.id, { type: 'message', role: 'assistant', text: 'partial', final: false })
    appendEvent(db, run.id, { type: 'turn.completed' })
    expect(finalAnswer(db, run.id)).toEqual({ text: 'second', seq })
  })

  it('is null without one', () => {
    const g = createGoal(db, { title: 'G', icon: 'rocket', color: 'blue' })
    const run = newRun(g.id)
    appendEvent(db, run.id, { type: 'message', role: 'user', text: 'go', final: true })
    appendEvent(db, run.id, { type: 'message', role: 'assistant', text: 'partial', final: false })
    expect(finalAnswer(db, run.id)).toBeNull()
  })
})

describe('comparisons', () => {
  it('saves a row and reads it back by request id with its run', () => {
    const g = createGoal(db, { title: 'G', icon: 'rocket', color: 'blue' })
    const src = newRun(g.id)
    const cmp = newRun(g.id)
    const saved = saveComparison(db, row(g.id, cmp, src.id, 'req-1'))
    expect(saved).toMatchObject({ goalId: g.id, stepId: cmp.stepId, runId: cmp.id, kind: 'second_opinion', sourceRunId: src.id, target: { kind: 'answer', runId: src.id }, answerText: 'the answer', targetSha256: null, snapshotPath: null })
    expect(comparisonByRequest(db, 'req-1')).toEqual(saved)
    expect(comparisonByRequest(db, 'nope')).toBeNull()
  })

  it('round-trips a file target', () => {
    const g = createGoal(db, { title: 'G', icon: 'rocket', color: 'blue' })
    const cmp = newRun(g.id)
    const saved = saveComparison(db, { ...row(g.id, cmp, '', 'req-f'), kind: 'review', sourceRunId: null, target: { kind: 'file', versionId: 'v1' }, targetSha256: 'abc', snapshotPath: '/s/abc/doc.md', answerText: null })
    expect(saved).toMatchObject({ kind: 'review', sourceRunId: null, target: { kind: 'file', versionId: 'v1' }, targetSha256: 'abc', snapshotPath: '/s/abc/doc.md', answerText: null })
  })

  it('rejects a duplicate request_id', () => {
    const g = createGoal(db, { title: 'G', icon: 'rocket', color: 'blue' })
    const src = newRun(g.id)
    const a = newRun(g.id)
    const b = newRun(g.id)
    saveComparison(db, row(g.id, a, src.id, 'dup'))
    expect(() => saveComparison(db, row(g.id, b, src.id, 'dup'))).toThrow()
  })

  it("listComparisons returns only the goal's rows, oldest first", () => {
    const g1 = createGoal(db, { title: 'G1', icon: 'rocket', color: 'blue' })
    const g2 = createGoal(db, { title: 'G2', icon: 'rocket', color: 'blue' })
    const s1 = newRun(g1.id)
    const s2 = newRun(g2.id)
    const a = newRun(g1.id)
    const b = newRun(g1.id)
    const c = newRun(g2.id)
    saveComparison(db, row(g1.id, a, s1.id, 'a'))
    saveComparison(db, row(g1.id, b, s1.id, 'b'))
    saveComparison(db, row(g2.id, c, s2.id, 'c'))
    expect(listComparisons(db, g1.id).map((x) => x.runId)).toEqual([a.id, b.id])
    expect(listComparisons(db, g2.id).map((x) => x.runId)).toEqual([c.id])
  })

  it('carries the reviewed file path and reads back by id', async () => {
    const g = createGoal(db, { title: 'G', icon: 'rocket', color: 'blue' })
    const writer = newRun(g.id)
    const file = join(root, 'pricing.md')
    writeFileSync(file, 'Basic 10')
    const [v] = await recordVersions(db, g.id, writer.id, [file], 'background')
    const cmp = newRun(g.id)
    const saved = saveComparison(db, { ...row(g.id, cmp, writer.id, 'req-p'), kind: 'review', target: { kind: 'file', versionId: v!.id }, targetSha256: v!.sha256, snapshotPath: '/s/x/pricing.md', answerText: null })
    expect(saved.targetPath).toBe(v!.path)
    expect(getComparison(db, saved.id)).toEqual(saved)
    expect(getComparison(db, 'nope')).toBeNull()
    const answer = saveComparison(db, row(g.id, newRun(g.id), writer.id, 'req-a'))
    expect(answer.targetPath).toBeNull()
  })
})
