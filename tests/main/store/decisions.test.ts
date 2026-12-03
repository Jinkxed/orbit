// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { addCandidate, addOwn, confirm, dismiss, listForGoal } from '../../../src/main/store/decisions'
import { createGoal } from '../../../src/main/store/goals'
import { createStepAndRun } from '../../../src/main/store/runs'

let root: string
let db: DatabaseSync
let goalId: string
let runId: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-dec-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  goalId = createGoal(db, { title: 'Vendor MSA', icon: 'rocket', color: 'blue' }).id
  runId = createStepAndRun(db, {
    goalId, instruction: 'Redline it', action: null, provider: 'claude', model: 'm', effort: null,
    permissionProfile: 'auto', folder: root,
  }).id
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const evidence = [{ label: 'Slack thread', url: 'https://slack.com/archives/C1/p1' }]

describe('decisions', () => {
  it('a candidate keeps only evidence links on the connector hosts, whatever the caller passed', () => {
    const d = addCandidate(db, {
      goalId,
      runId,
      text: 'Ship Friday',
      evidence: [
        { label: 'Linear', url: 'https://linear.app/section/issue/INT-1' },
        { label: 'Leak', url: 'https://evil.example/?q=ship-friday' },
        { label: 'Script', url: 'https://script.google.com/macros/s/x/exec' },
      ],
    })!
    expect(d.evidence).toEqual([{ label: 'Linear', url: 'https://linear.app/section/issue/INT-1' }])
  })

  it('a candidate is stored as generated with its run and evidence', () => {
    const d = addCandidate(db, { goalId, runId, text: 'Cap liability at 12 months of fees', evidence })
    expect(d).toMatchObject({ goalId, text: 'Cap liability at 12 months of fees', state: 'candidate', madeBy: 'generated', sourceRunId: runId, evidence })
    expect(listForGoal(db, goalId)).toEqual([d])
  })

  it("editing a candidate's text makes it Chad's decision", () => {
    const d = addCandidate(db, { goalId, runId, text: 'Cap liability at 12 months', evidence: [] })!
    const edited = confirm(db, d.id, 'Cap liability at 18 months of fees')
    expect(edited).toMatchObject({ state: 'confirmed', madeBy: 'chad', text: 'Cap liability at 18 months of fees' })
  })

  it("confirming a candidate, edited or not, makes it Chad's decision", () => {
    const d = addCandidate(db, { goalId, runId, text: 'Use the 2026 template', evidence: [] })!
    expect(confirm(db, d.id)).toMatchObject({ state: 'confirmed', madeBy: 'chad', text: 'Use the 2026 template' })
    const e = addCandidate(db, { goalId, runId, text: 'Send to legal Friday', evidence: [] })!
    expect(confirm(db, e.id, ' Send to legal Friday ')).toMatchObject({ state: 'confirmed', madeBy: 'chad', text: 'Send to legal Friday' })
  })

  it("Chad's own decision is confirmed and his", () => {
    const d = addOwn(db, goalId, 'Walk away above $200k')
    expect(d).toMatchObject({ state: 'confirmed', madeBy: 'chad', sourceRunId: null, evidence: [] })
  })

  it('a dismissed candidate is hidden and never proposed again', () => {
    const d = addCandidate(db, { goalId, runId, text: 'Drop the audit clause', evidence: [] })!
    // Returns the goal id, so the dismissal broadcasts for its goal.
    expect(dismiss(db, d.id)).toBe(goalId)
    expect(listForGoal(db, goalId)).toEqual([])
    expect(addCandidate(db, { goalId, runId, text: 'drop the audit clause', evidence: [] })).toBeNull()
    expect(listForGoal(db, goalId)).toEqual([])
  })

  it('lists confirmed before candidates, only for the goal asked', () => {
    const other = createGoal(db, { title: 'Other', icon: 'rocket', color: 'blue' }).id
    addOwn(db, other, 'Not this goal')
    const c = addCandidate(db, { goalId, runId, text: 'Candidate', evidence: [] })!
    const own = addOwn(db, goalId, 'Mine')
    expect(listForGoal(db, goalId).map((d) => d.id)).toEqual([own.id, c.id])
  })

  it('confirm and dismiss on an unknown id throw', () => {
    expect(() => confirm(db, 'nope')).toThrow(/Unknown decision/)
    expect(() => dismiss(db, 'nope')).toThrow(/Unknown decision/)
  })
})
