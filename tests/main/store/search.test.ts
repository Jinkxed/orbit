// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { addOwn, confirm, dismiss, addCandidate } from '../../../src/main/store/decisions'
import { createGoal, markDone, setTabOpen, updateGoal } from '../../../src/main/store/goals'
import { createStepAndRun } from '../../../src/main/store/runs'
import { upsertExternalSession } from '../../../src/main/store/external'
import { ensureSearchIndex, rebuildSearchIndex, search } from '../../../src/main/store/search'
import { outsideSession } from '../outside/builders'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-search-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const goal = (title: string) => createGoal(db, { title, icon: 'rocket', color: 'blue' }).id
const run = (goalId: string) =>
  createStepAndRun(db, { goalId, instruction: 'x', action: null, provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: root }).id
const file = (goalId: string, path: string) =>
  db.prepare('INSERT INTO artifacts (id, goal_id, path) VALUES (?, ?, ?)').run(`a-${path}`, goalId, path)

describe('search', () => {
  it('finds a goal by title', () => {
    const id = goal('Vendor MSA redline')
    goal('Hiring plan')
    expect(search(db, 'msa red')).toEqual([{ goalId: id, kind: 'goal', refId: id, text: 'Vendor MSA redline' }])
  })

  it('finds a closed-tab goal by a file name', () => {
    const id = goal('Quarterly plan')
    file(id, '/work/plans/okr-draft-v3.md')
    setTabOpen(db, id, false)
    const hits = search(db, 'okr-draft')
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ goalId: id, kind: 'file', text: '/work/plans/okr-draft-v3.md' })
  })

  it('finds a done goal by a decision', () => {
    const id = goal('Launch')
    addOwn(db, id, 'Ship on Friday behind a flag')
    markDone(db, id)
    const hits = search(db, 'behind a flag')
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ goalId: id, kind: 'decision' })
  })

  it('finds a run by its title and its generated title', () => {
    const id = goal('Launch')
    const r = run(id)
    db.prepare('UPDATE runs SET title = ?, generated_title = ? WHERE id = ?').run('Draft the announcement', 'Announcement copy v2', r)
    // One hit per run even when both titles match.
    expect(search(db, 'announcement')).toHaveLength(1)
    expect(search(db, 'copy v2')[0]).toMatchObject({ kind: 'run', text: 'Announcement copy v2' })
    expect(search(db, 'draft the')[0]).toMatchObject({ kind: 'run', text: 'Draft the announcement' })
  })

  it('dismissed decisions are not found', () => {
    const id = goal('Launch')
    const d = addCandidate(db, { goalId: id, runId: run(id), text: 'Use the legacy importer', evidence: [] })!
    expect(search(db, 'legacy importer')).toHaveLength(1)
    dismiss(db, d.id)
    expect(search(db, 'legacy importer')).toEqual([])
  })

  it('edited decision text is found by its new text only', () => {
    const id = goal('Launch')
    const d = addOwn(db, id, 'Cap liability at 12 months')
    confirm(db, d.id, 'Cap liability at 18 months')
    expect(search(db, '12 months')).toEqual([])
    expect(search(db, '18 months')).toHaveLength(1)
  })

  it('a renamed goal is found by its new title only', () => {
    const id = goal('Old name')
    updateGoal(db, id, { title: 'Brand new name' })
    expect(search(db, 'old name')).toEqual([])
    expect(search(db, 'brand new')).toHaveLength(1)
  })

  it('two-character query falls back to LIKE', () => {
    const id = goal('Go live')
    goal('Hiring plan')
    expect(search(db, 'go').map((h) => h.goalId)).toEqual([id])
    expect(search(db, 'go li').map((h) => h.goalId)).toEqual([id])
    expect(search(db, '%')).toEqual([])
  })

  it('query with FTS syntax characters does not throw', () => {
    goal('Plan "alpha" (beta) AND gamma*')
    for (const q of ['"', 'a"b"c', '(', 'foo AND', 'NOT bar', 'x*', '^abc', 'a:b', 'col:val OR', "it's", '-', '\\']) {
      expect(() => search(db, q)).not.toThrow()
    }
    expect(search(db, '"alpha"')).toHaveLength(1)
    expect(search(db, 'AND gamma*')).toHaveLength(1)
    expect(search(db, '   ')).toEqual([])
  })

  it('caps hits at 10 per goal and at the limit', () => {
    const a = goal('Alpha release')
    for (let i = 0; i < 15; i++) addOwn(db, a, `release note number ${i}`)
    const b = goal('Beta release')
    expect(search(db, 'release').filter((h) => h.goalId === a)).toHaveLength(10)
    expect(search(db, 'release').some((h) => h.goalId === b)).toBe(true)
    expect(search(db, 'release', 3)).toHaveLength(3)
  })

  it('rebuild indexes existing rows', () => {
    const id = goal('Vendor MSA')
    addOwn(db, id, 'Net 45 payment terms')
    file(id, '/x/redline.docx')
    const r = run(id)
    db.prepare('UPDATE runs SET title = ? WHERE id = ?').run('First pass', r)
    db.exec('DELETE FROM search_index')
    expect(search(db, 'vendor')).toEqual([])
    ensureSearchIndex(db)
    for (const q of ['vendor msa', 'payment terms', 'redline.docx', 'first pass']) expect(search(db, q)).toHaveLength(1)
    rebuildSearchIndex(db)
    expect(search(db, 'payment terms')).toHaveLength(1)
  })

  it('a renamed artifact path is found by its new path only', () => {
    const id = goal('Docs')
    file(id, '/w/old-name.md')
    db.prepare('UPDATE artifacts SET path = ? WHERE goal_id = ?').run('/w/fresh-name.md', id)
    expect(search(db, 'old-name')).toEqual([])
    expect(search(db, 'fresh-name')).toHaveLength(1)
  })

  it('deleting a goal, decision, artifact or run removes its rows', () => {
    const id = goal('Zebra project')
    const d = addOwn(db, id, 'Zebra decision')
    file(id, '/w/zebra.md')
    const r = run(id)
    db.prepare('UPDATE runs SET title = ? WHERE id = ?').run('Zebra run', r)
    expect(search(db, 'zebra').map((h) => h.kind).sort()).toEqual(['decision', 'file', 'goal', 'run'])
    db.prepare('DELETE FROM decisions WHERE id = ?').run(d.id)
    expect(search(db, 'zebra').map((h) => h.kind).sort()).toEqual(['file', 'goal', 'run'])
    db.prepare('DELETE FROM artifacts WHERE goal_id = ?').run(id)
    expect(search(db, 'zebra').map((h) => h.kind).sort()).toEqual(['goal', 'run'])
    db.exec('PRAGMA foreign_keys = OFF')
    db.prepare('DELETE FROM runs WHERE id = ?').run(r)
    expect(search(db, 'zebra').map((h) => h.kind)).toEqual(['goal'])
    db.prepare('DELETE FROM goals WHERE id = ?').run(id)
    expect(search(db, 'zebra')).toEqual([])
    expect(db.prepare('SELECT count(*) AS n FROM search_index').get()).toEqual({ n: 0 })
  })

  it('LIKE wildcards in the query are literal', () => {
    const id = goal('Save 50%_x off')
    goal('Plain title')
    expect(search(db, '%_').map((h) => h.goalId)).toEqual([id])
    expect(search(db, '_').map((h) => h.goalId)).toEqual([id])
  })

  it("the goal's own title hit survives the per-goal cap", () => {
    const id = goal('Release')
    for (let i = 0; i < 15; i++) addOwn(db, id, `release release release ${i} release release`)
    const hits = search(db, 'release').filter((h) => h.goalId === id)
    expect(hits).toHaveLength(10)
    expect(hits.some((h) => h.kind === 'goal')).toBe(true)
  })

  it('a trigger finds the rows it replaces through an index, not a scan of the whole index', () => {
    const plan = (sql: string) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join('\n')
    expect(plan("DELETE FROM search_index WHERE kind = 'goal' AND ref_id = 'g1'")).toMatch(/USING (COVERING )?INDEX/)
  })

  it('an index from before the keyed table is replaced and refilled, and reapplying the schema keeps it', () => {
    const id = goal('Vendor MSA')
    addOwn(db, id, 'Net 45 payment terms')
    // The earlier shape: one FTS table holding every column, and its triggers.
    db.exec('DROP TABLE search_index')
    db.exec("CREATE VIRTUAL TABLE search_index USING fts5(goal_id UNINDEXED, kind UNINDEXED, ref_id UNINDEXED, text, tokenize = 'trigram')")
    db.exec("INSERT INTO search_index (goal_id, kind, ref_id, text) VALUES ('x', 'goal', 'x', 'stale row')")
    db.close()
    db = openDb(dbPath())
    ensureSearchIndex(db)
    expect(search(db, 'stale row')).toEqual([])
    expect(search(db, 'vendor msa')).toHaveLength(1)
    expect(search(db, 'payment terms')).toHaveLength(1)
    // Reapplied on the next launch: the rows stay, and the triggers still keep them current.
    db.close()
    db = openDb(dbPath())
    ensureSearchIndex(db)
    expect(search(db, 'payment terms')).toHaveLength(1)
    updateGoal(db, id, { title: 'Vendor NDA' })
    expect(search(db, 'vendor msa')).toEqual([])
    expect(search(db, 'vendor nda')).toHaveLength(1)
  })

  it('goal hits rank the same whatever sessions exist: session text is no part of the goal index', () => {
    const deploy = goal('Deploy')
    const launch = goal('Launch plan')
    addOwn(db, launch, `Before we deploy anything the checklist has to pass: ${'review the runbook and the rollback steps, '.repeat(6)}then deploy`)
    addOwn(db, deploy, 'Deploy on Fridays only behind a flag')
    file(launch, '/work/launch/deploy-notes.md')
    const r = run(launch)
    db.prepare('UPDATE runs SET title = ? WHERE id = ?').run('Draft the deploy announcement for the team', r)
    const ranks = () =>
      db.prepare(`SELECT s.kind, s.ref_id, f.rank FROM search_fts f JOIN search_index s ON s.id = f.rowid WHERE search_fts MATCH '"deploy"' ORDER BY f.rank, s.id`).all()
    const before = { hits: search(db, 'deploy'), short: search(db, 'de'), ranks: ranks() }
    expect(before.hits).toHaveLength(5)
    expect(before.hits[0]).toEqual({ goalId: deploy, kind: 'goal', refId: deploy, text: 'Deploy' })

    // As many sessions as a board tracks, each with a long first message about the same word.
    for (let i = 0; i < 60; i++) {
      upsertExternalSession(db, outsideSession({ title: `Deploy session ${i}`, firstMessage: `deploy ${'the deploy pipeline failed again while we deploy. '.repeat(40)}` }))
    }
    expect(search(db, 'deploy')).toEqual(before.hits)
    expect(search(db, 'de')).toEqual(before.short)
    // Not only the order: each hit's rank is the number it was.
    expect(ranks()).toEqual(before.ranks)
    expect(db.prepare("SELECT count(*) AS n FROM search_index WHERE kind NOT IN ('goal', 'decision', 'file', 'run')").get()).toEqual({ n: 0 })
  })
})
