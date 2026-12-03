// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { createGoal, getGoalMeta, listGoals, markDone, reopen, reorderTabs, setTabOpen, updateGoal } from '../../../src/main/store/goals'
import {
  appendEvent, closePendingByProviderId, createStepAndRun, listForGoal, listPendingForGoal, markOutputSeen, openPending, setGeneratedTitle, setRunStatus,
  setWaitsOnYou,
} from '../../../src/main/store/runs'
import { deriveGoalStatus } from '../../../src/shared/status'
import { getSetting, setSetting } from '../../../src/main/store/settings'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-test-'))
  process.env['ORBIT_HOME'] = root
})
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const input = (title: string) => ({ title, icon: 'rocket', color: 'blue' })

describe('goals repository', () => {
  it('getGoalMeta reads the title and home folder; an unknown goal is null', () => {
    const db = openDb(dbPath())
    const g = createGoal(db, input('Pricing'))
    expect(getGoalMeta(db, g.id)).toEqual({ title: 'Pricing', homeFolder: g.homeFolder })
    expect(getGoalMeta(db, 'nope')).toBeNull()
    db.close()
  })

  it('createGoal makes the home folder under projects/', () => {
    const db = openDb(dbPath())
    const g = createGoal(db, input('RFP / Q4'))
    expect(g.slug).toBe('rfp-q4')
    expect(g.homeFolder).toBe(join(root, 'projects', 'rfp-q4'))
    expect(existsSync(g.homeFolder)).toBe(true)
    expect(g.status).toBe('ready')
    expect(g.tabOpen).toBe(true)
    db.close()
  })

  it('same titles get unique slugs and folders', () => {
    const db = openDb(dbPath())
    const a = createGoal(db, input('RFP / Q4'))
    const b = createGoal(db, input('RFP / Q4'))
    expect(b.slug).toBe('rfp-q4-2')
    expect(b.homeFolder).not.toBe(a.homeFolder)
    expect(existsSync(b.homeFolder)).toBe(true)
    db.close()
  })

  it('createGoal skips a slug whose folder already exists on disk', () => {
    const db = openDb(dbPath())
    const existing = join(root, 'projects', 'rfp-q4')
    mkdirSync(existing, { recursive: true })
    writeFileSync(join(existing, 'keep.txt'), 'x')
    const g = createGoal(db, input('RFP Q4'))
    expect(g.slug).toBe('rfp-q4-2')
    expect(g.homeFolder).toBe(join(root, 'projects', 'rfp-q4-2'))
    expect(readdirSync(existing)).toEqual(['keep.txt'])
    db.close()
  })

  it('failed insert leaves no folder', () => {
    const db = openDb(dbPath())
    db.exec("CREATE TRIGGER fail_ins BEFORE INSERT ON goals BEGIN SELECT RAISE(ABORT, 'boom'); END")
    expect(() => createGoal(db, input('Nope'))).toThrow(/boom/)
    expect(existsSync(join(root, 'projects', 'nope'))).toBe(false)
    expect(listGoals(db)).toHaveLength(0)
    db.close()
  })

  it('traversal titles stay inside projects/', () => {
    const db = openDb(dbPath())
    const g = createGoal(db, input('../..'))
    expect(g.slug).toBe('goal')
    expect(g.homeFolder.startsWith(join(root, 'projects') + '/')).toBe(true)
    db.close()
  })

  it('reorderTabs persists order across reopen of db', () => {
    let db = openDb(dbPath())
    const a = createGoal(db, input('A'))
    const b = createGoal(db, input('B'))
    const c = createGoal(db, input('C'))
    expect(listGoals(db).map((g) => g.id)).toEqual([a.id, b.id, c.id])
    reorderTabs(db, [c.id, a.id, b.id])
    db.close()
    db = openDb(dbPath())
    expect(listGoals(db).map((g) => g.id)).toEqual([c.id, a.id, b.id])
    db.close()
  })

  it('closing a tab keeps the goal in listGoals', () => {
    const db = openDb(dbPath())
    const g = createGoal(db, input('A'))
    setTabOpen(db, g.id, false)
    const list = listGoals(db)
    expect(list).toHaveLength(1)
    expect(list[0]!.tabOpen).toBe(false)
    setTabOpen(db, g.id, true)
    expect(listGoals(db)[0]!.tabOpen).toBe(true)
    db.close()
  })

  it('markDone then reopen clears doneAt', () => {
    const db = openDb(dbPath())
    const g = createGoal(db, input('A'))
    markDone(db, g.id)
    const done = listGoals(db)[0]!
    expect(done.doneAt).not.toBeNull()
    expect(done.status).toBe('done')
    reopen(db, g.id)
    const again = listGoals(db)[0]!
    expect(again.doneAt).toBeNull()
    expect(again.status).toBe('ready')
    db.close()
  })

  it('updateGoal changes title, icon, color but not slug or folder', () => {
    const db = openDb(dbPath())
    const g = createGoal(db, input('A'))
    updateGoal(db, g.id, { title: 'Renamed', color: 'red' })
    const u = listGoals(db)[0]!
    expect(u).toMatchObject({ title: 'Renamed', color: 'red', icon: 'rocket', slug: 'a', homeFolder: g.homeFolder })
    db.close()
  })

  it('settings round trip and overwrite', () => {
    const db = openDb(dbPath())
    expect(getSetting(db, 'k')).toBeNull()
    setSetting(db, 'k', 'v1')
    setSetting(db, 'k', 'v2')
    expect(getSetting(db, 'k')).toBe('v2')
    db.close()
  })

  it('a goal\'s last activity is its newest run event, else its creation', () => {
    const db = openDb(dbPath())
    const g = createGoal(db, input('Active'))
    const created = Date.parse(listGoals(db).find((x) => x.id === g.id)!.lastActivityAt)
    const run = createStepAndRun(db, {
      goalId: g.id, instruction: 'Do the thing', action: null, provider: 'claude',
      model: 'claude-opus-5-5', effort: 'high', permissionProfile: 'auto', folder: g.homeFolder,
    })
    db.prepare('UPDATE runs SET started_at = ?, last_event_at = NULL WHERE id = ?').run(created + 5_000, run.id)
    expect(listGoals(db).find((x) => x.id === g.id)!.lastActivityAt).toBe(new Date(created + 5_000).toISOString())
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(created + 60_000, run.id)
    expect(listGoals(db).find((x) => x.id === g.id)!.lastActivityAt).toBe(new Date(created + 60_000).toISOString())
    db.close()
  })

  it("a goal's providers are those its runs used, once each; none without runs", () => {
    const db = openDb(dbPath())
    const g = createGoal(db, input('Mixed'))
    const bare = createGoal(db, input('Bare'))
    const start = (provider: 'claude' | 'codex') =>
      createStepAndRun(db, {
        goalId: g.id, instruction: 'Do the thing', action: null, provider,
        model: provider === 'codex' ? 'gpt-6.2-sol' : 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder: g.homeFolder,
      })
    start('claude')
    expect(listGoals(db).find((x) => x.id === g.id)!.providers).toEqual(['claude'])
    start('codex')
    start('codex')
    expect([...listGoals(db).find((x) => x.id === g.id)!.providers].sort()).toEqual(['claude', 'codex'])
    expect(listGoals(db).find((x) => x.id === bare.id)!.providers).toEqual([])
    db.close()
  })

  it('a goal with an open pending request lists as needs_you', () => {
    const db = openDb(dbPath())
    const g = createGoal(db, input('Needs me'))
    const run = createStepAndRun(db, {
      goalId: g.id, instruction: 'Do the thing', action: null, provider: 'claude',
      model: 'claude-opus-5-5', effort: 'high', permissionProfile: 'auto', folder: g.homeFolder,
    })
    openPending(db, run.id, { providerRequestId: 'r1', kind: 'approval', prompt: {} })
    const listed = listGoals(db).find((x) => x.id === g.id)!
    expect(listed.status).toBe('needs_you')
    expect(listed.summary).toBe('Do the thing needs you')
    expect(listed.waitingReason).toBe('approval')
  })

  it("a goal's reason is the most explicit of its waiting runs': approval, then question, then text; none once it waits on nothing", () => {
    const db = openDb(dbPath())
    const g = createGoal(db, input('Reasons'))
    const mk = (text: string) =>
      createStepAndRun(db, {
        goalId: g.id, instruction: text, action: null, provider: 'claude',
        model: 'claude-opus-5-5', effort: 'high', permissionProfile: 'auto', folder: g.homeFolder,
      }).id
    const reason = () => listGoals(db).find((x) => x.id === g.id)!.waitingReason
    const texted = mk('Texted run')
    setRunStatus(db, texted, 'idle')
    expect(reason()).toBeUndefined()
    setWaitsOnYou(db, texted, Date.now())
    expect(reason()).toBe('text')
    const asking = mk('Asking run')
    openPending(db, asking, { providerRequestId: 'q', kind: 'question', prompt: {} })
    expect(reason()).toBe('question')
    const approving = mk('Approving run')
    openPending(db, approving, { providerRequestId: 'a', kind: 'approval', prompt: {} })
    expect(reason()).toBe('approval')
    closePendingByProviderId(db, approving, 'a')
    expect(reason()).toBe('question')
    closePendingByProviderId(db, asking, 'q')
    setWaitsOnYou(db, texted, null)
    expect(listGoals(db).find((x) => x.id === g.id)!.status).not.toBe('needs_you')
    expect(reason()).toBeUndefined()
  })

  it('the status summary uses the plain run title, never a generated one', () => {
    const db = openDb(dbPath())
    const g = createGoal(db, input('Titled'))
    const run = createStepAndRun(db, {
      goalId: g.id, instruction: 'Do the thing', action: null, provider: 'claude',
      model: 'claude-opus-5-5', effort: 'high', permissionProfile: 'auto', folder: g.homeFolder,
    })
    setGeneratedTitle(db, run.id, 'Model written heading')
    const listed = listGoals(db).find((x) => x.id === g.id)!
    expect(listed.summary).toBe('Do the thing running')
    expect(listed.summary).not.toContain('Model written heading')
  })

  it('lists three goals with runs and pending, each with its own status', () => {
    const db = openDb(dbPath())
    const mk = (g: { id: string; homeFolder: string }, text: string) =>
      createStepAndRun(db, {
        goalId: g.id, instruction: text, action: null, provider: 'codex',
        model: 'gpt-6.2-sol', effort: null, permissionProfile: 'auto', folder: g.homeFolder,
      })
    const a = createGoal(db, input('A'))
    const b = createGoal(db, input('B'))
    const c = createGoal(db, input('C'))
    mk(a, 'Alpha run')
    const rb = mk(b, 'Beta run')
    openPending(db, rb.id, { providerRequestId: 'x', kind: 'question', prompt: {} })
    const byId = new Map(listGoals(db).map((g) => [g.id, g]))
    expect(byId.get(a.id)).toMatchObject({ status: 'working', summary: 'Alpha run running' })
    expect(byId.get(b.id)).toMatchObject({ status: 'needs_you', summary: 'Beta run needs you' })
    expect(byId.get(c.id)).toMatchObject({ status: 'ready', summary: '' })
  })

  it('the slim status query gives the same status and summary as deriving from every run and request', () => {
    const db = openDb(dbPath())
    const g = createGoal(db, input('Mixed'))
    const mk = (text: string) =>
      createStepAndRun(db, {
        goalId: g.id, instruction: text, action: null, provider: 'claude',
        model: 'claude-opus-5-5', effort: 'high', permissionProfile: 'auto', folder: g.homeFolder,
      }).id
    const full = () =>
      deriveGoalStatus(
        {
          doneAt: null,
          runs: listForGoal(db, g.id),
          pending: listPendingForGoal(db, g.id).map((p) => ({ runId: p.runId, kind: p.kind, state: p.state })),
        },
        new Date(),
      )
    const check = () => {
      const listed = listGoals(db).find((x) => x.id === g.id)!
      expect({ status: listed.status, summary: listed.summary, background: listed.background, waitingReason: listed.waitingReason }).toEqual(full())
    }

    // Old runs that add nothing: completed and seen, interrupted, idle without output, an answered request.
    const done = mk('Old finished run')
    setRunStatus(db, done, 'idle', { hasOutput: true })
    markOutputSeen(db, done)
    setRunStatus(db, done, 'completed')
    const stopped = mk('Old stopped run')
    setRunStatus(db, stopped, 'interrupted')
    const quiet = mk('Old quiet run')
    openPending(db, quiet, { providerRequestId: 'old', kind: 'approval', prompt: {} })
    closePendingByProviderId(db, quiet, 'old')
    setRunStatus(db, quiet, 'idle')
    check()
    expect(listGoals(db).find((x) => x.id === g.id)).toMatchObject({ status: 'ready', summary: '' })

    // Runs that matter, added one at a time: unseen output, failed, idle with an open request, running.
    const output = mk('Unseen output run')
    setRunStatus(db, output, 'idle', { hasOutput: true })
    check()
    const failed = mk('Failed run')
    setRunStatus(db, failed, 'failed', { error: 'boom' })
    check()
    const asking = mk('Asking run')
    setRunStatus(db, asking, 'idle')
    openPending(db, asking, { providerRequestId: 'q', kind: 'question', prompt: {} })
    check()
    const running = mk('Running run')
    setRunStatus(db, running, 'running')
    appendEvent(db, running, { type: 'turn.started' })
    check()
    expect(listGoals(db).find((x) => x.id === g.id)).toMatchObject({
      status: 'needs_you',
      summary: 'Running run running · Asking run needs you · Failed run failed · Unseen output run ready',
    })
  })
})
