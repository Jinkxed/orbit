// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HousekeeperJobs, MAX_CONCURRENT_CALLS, housekeeperFromSettings } from '../../src/main/housekeeper-jobs'
import type { Housekeeper, HousekeepingBackend, HousekeepingResult, HousekeepingTask } from '../../src/main/housekeeping'
import { ConnectorsUnavailableError } from '../../src/main/housekeeping/types'
import { dbPath } from '../../src/main/paths'
import { FakeAdapter } from '../../src/main/providers/fake'
import { openDb } from '../../src/main/store/db'
import { RUN_TITLE_LENGTH, appendEvent, getRun, lastEventSeq, listLooseRuns, setWaitsOnYou } from '../../src/main/store/runs'
import { getSetting, setSetting } from '../../src/main/store/settings'
import { analyzedOnly, RunSupervisor } from '../../src/main/supervisor'
import { AGENT_PREFERRED_KEY, type DetectedAgents, everyAgent } from '../../src/shared/agents'
import { COMPARISON_ACTIONS } from '../../src/shared/types'
import { msg } from './helpers'

type Reply = unknown | Error | 'hang'

/** Over 40 characters (RUN_TITLE_LENGTH), so a run started with it gets a title job (a shorter instruction is its own title). */
const LONG = 'Redline the vendor MSA liability section against our standard playbook'
const LONG_TITLE = 'Redline the vendor MSA liability section…'

/** A housekeeper that answers each task from `replies`, records every call, and can hang or fail. */
class FakeHousekeeper implements Housekeeper {
  readonly calls: { task: HousekeepingTask; input: string }[] = []
  onCall?: (task: HousekeepingTask) => void
  constructor(public replies: Partial<Record<HousekeepingTask, Reply>>) {}
  run<T>(task: HousekeepingTask, input: string): Promise<HousekeepingResult<T>> {
    this.calls.push({ task, input })
    this.onCall?.(task)
    const reply = this.replies[task]
    if (reply === 'hang') return new Promise(() => {})
    if (reply instanceof Promise) return reply.then((value) => ({ value: value as T, model: 'fake', backend: 'claude' as const, ms: 1 }))
    if (reply instanceof Error) return Promise.reject(reply)
    if (reply === undefined) return Promise.reject(new Error(`no fake reply for ${task}`))
    return Promise.resolve({ value: reply as T, model: 'fake', backend: 'claude', ms: 1 })
  }
}

let root: string
let db: DatabaseSync
let claude: FakeAdapter
/** Who broadcast, in order: the jobs (a job wrote to a run) or the supervisor. */
let broadcasts: ('jobs' | 'supervisor')[]
let log: ReturnType<typeof vi.fn>

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-jobs-')))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  broadcasts = []
  log = vi.fn()
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

function setup(hk: Housekeeper | null, deps: ConstructorParameters<typeof HousekeeperJobs>[3] = {}) {
  const jobs = new HousekeeperJobs(db, () => hk, () => broadcasts.push('jobs'), { log, ...deps })
  const sup = new RunSupervisor(
    db,
    { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), dot: new FakeAdapter('dot') },
    () => broadcasts.push('supervisor'),
    jobs,
  )
  return { jobs, sup }
}

const jobBroadcasts = () => broadcasts.filter((b) => b === 'jobs').length

/** One finished turn: the agent answers and the turn completes. */
function finishTurn(runId: string, text = 'We agreed to cap liability at 12 months of fees.') {
  claude.emit(runId, { type: 'message', role: 'assistant', text, final: true })
  claude.emit(runId, { type: 'turn.completed' })
}

/**
 * A goals row, inserted directly: goals were removed (TOOL-328), but a run kept from one still moves on with the other
 * runs of that goal (RUN_WAITS_ON_YOU_SQL), so the moved-on rule needs one.
 */
function insertGoalRow(): string {
  const id = randomUUID()
  const now = Date.now()
  db.prepare('INSERT INTO goals (id, title, slug, home_folder, done_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    id,
    'Vendor MSA',
    id,
    root,
    null,
    now,
    now,
  )
  return id
}

/**
 * Puts a run and its step in a goal as the TOOL-328 launch migration left them: a main-line run by former_goal_id, a
 * second opinion or review (kept in its goal) by goal_id.
 */
function keptInGoal(runId: string, goalId: string, column: 'goal_id' | 'former_goal_id' = 'former_goal_id'): void {
  db.prepare(`UPDATE runs SET ${column} = ? WHERE id = ?`).run(goalId, runId)
  db.prepare(`UPDATE steps SET ${column} = ? WHERE id = (SELECT step_id FROM runs WHERE id = ?)`).run(goalId, runId)
}

/** Makes a step a second opinion or review, as one started before goals were removed (nothing starts one now). */
function asComparison(stepId: string, action: string): void {
  db.prepare('UPDATE steps SET action = ? WHERE id = ?').run(action, stepId)
}

const happy = {
  title: { title: 'Redline the vendor MSA' },
  waiting: { waiting: false },
}

describe('HousekeeperJobs', () => {
  it("a run's start queues its title and its completed turn queues the waiting judgment, and nothing else", async () => {
    const hk = new FakeHousekeeper(happy)
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg(LONG), { folder: root })
    finishTurn(run.id)
    await jobs.idle()
    expect(hk.calls.map((c) => c.task)).toEqual(['title', 'waiting'])
    expect(hk.calls[0]!.input).toBe(LONG)
    expect(hk.calls[1]!.input).toContain('<agent_message>\nWe agreed to cap liability at 12 months of fees.\n</agent_message>')
    expect(getRun(db, run.id)).toMatchObject({ goalId: null, title: LONG_TITLE, generatedTitle: 'Redline the vendor MSA', waitsOnYou: false })
  })

  it("spends no model call on the dot's run: no title, no waiting judgment", async () => {
    const hk = new FakeHousekeeper(happy)
    const { jobs } = setup(hk)
    const dot = new FakeAdapter('dot')
    // As the app wires them: the jobs hear only of runs whose turns Orbit analyzes.
    const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), dot }, () => {}, analyzedOnly(jobs))
    const run = await sup.startRun('dot', msg(LONG), { model: 'dot' })
    dot.emit(run.id, { type: 'message', role: 'assistant', text: 'Booked.', final: true })
    dot.emit(run.id, { type: 'turn.completed' })
    await jobs.idle()
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', generatedTitle: null, waitsOnYou: false })
    expect(hk.calls).toEqual([])
  })

  it('broadcasts each time a job writes to a run, and only then', async () => {
    const hk = new FakeHousekeeper({ ...happy, waiting: { waiting: true } })
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg(LONG), { folder: root })
    await jobs.idle()
    // The generated title.
    expect(jobBroadcasts()).toBe(1)
    finishTurn(run.id, 'Cap at 12 or 24 months?')
    await jobs.idle()
    // The waiting judgment (the turn's end found no earlier flag to clear).
    expect(jobBroadcasts()).toBe(2)
    hk.replies.waiting = { waiting: false }
    await sup.continueRun(run.id, msg('12 months'))
    finishTurn(run.id, 'Done: capped at 12 months.')
    await jobs.idle()
    // The turn's end cleared the flag; judged not waiting, nothing more was written.
    expect(jobBroadcasts()).toBe(3)
    expect(getRun(db, run.id)!.waitsOnYou).toBe(false)
  })

  it('with housekeeping off a run keeps its plain title, and nothing is written or logged', async () => {
    const { jobs, sup } = setup(null)
    const run = await sup.startRun('claude', msg('Redline the vendor MSA liability section, then summarize'), { folder: root })
    finishTurn(run.id)
    await jobs.idle()
    expect(getRun(db, run.id)).toMatchObject({ title: 'Redline the vendor MSA liability…', generatedTitle: null, waitsOnYou: false })
    expect(jobBroadcasts()).toBe(0)
    expect(log).not.toHaveBeenCalled()
  })

  it('a hung housekeeping call does not delay supervisor events or status', async () => {
    const hk = new FakeHousekeeper({ title: 'hang', waiting: 'hang' })
    const { sup } = setup(hk)
    const run = await sup.startRun('claude', msg(LONG), { folder: root })
    expect(hk.calls.map((c) => c.task)).toEqual(['title'])
    const before = broadcasts.length
    finishTurn(run.id)
    // Synchronously after the events: stored, status moved, broadcast.
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: true, title: LONG_TITLE })
    expect(broadcasts.slice(before)).toContain('supervisor')
    // A second turn still flows while the first jobs hang.
    await sup.continueRun(run.id, msg('Again'))
    claude.emit(run.id, { type: 'message', role: 'assistant', text: 'Done again', final: true })
    claude.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)!.status).toBe('idle')
  })

  it('a failing job is logged with its task and run, leaves the plain form, and the next job still runs', async () => {
    const hk = new FakeHousekeeper({ ...happy, title: new Error('timed out after 60s'), waiting: { waiting: true } })
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg(LONG), { folder: root })
    finishTurn(run.id)
    await jobs.idle()
    expect(getRun(db, run.id)).toMatchObject({ generatedTitle: null, title: LONG_TITLE })
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(`[orbit] housekeeping title failed for run ${run.id}: timed out after 60s`)
    expect(hk.calls.map((c) => c.task)).toEqual(['title', 'waiting'])
    expect(getRun(db, run.id)!.waitsOnYou).toBe(true)
  })

  it('the waiting job reads the turn that completed, not a later one', async () => {
    const hk = new FakeHousekeeper(happy)
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg('Redline it'), { folder: root })
    finishTurn(run.id, 'First answer')
    claude.emit(run.id, { type: 'message', role: 'assistant', text: 'Second turn text', final: true })
    await jobs.idle()
    const input = hk.calls.find((c) => c.task === 'waiting')!.input
    expect(input).toContain('First answer')
    expect(input).not.toContain('Second turn text')
  })

  it('a turn that fails through run.failed asks for no waiting judgment', async () => {
    const hk = new FakeHousekeeper(happy)
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg(LONG), { folder: root })
    claude.emit(run.id, { type: 'run.failed', message: 'crashed' })
    await jobs.idle()
    expect(getRun(db, run.id)!.status).toBe('failed')
    expect(hk.calls.map((c) => c.task)).toEqual(['title'])
  })

  it('a repeated turn.completed spends no second model call', async () => {
    const hk = new FakeHousekeeper(happy)
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg(LONG), { folder: root })
    finishTurn(run.id)
    claude.emit(run.id, { type: 'turn.completed' })
    await jobs.idle()
    expect(hk.calls.map((c) => c.task)).toEqual(['title', 'waiting'])
  })

  it('a blank generated title is not stored, so the plain title shows', async () => {
    const hk = new FakeHousekeeper({ ...happy, title: { title: '   ' } })
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg(LONG), { folder: root })
    finishTurn(run.id)
    await jobs.idle()
    expect(hk.calls.map((c) => c.task)).toContain('title')
    expect(getRun(db, run.id)).toMatchObject({ generatedTitle: null, title: LONG_TITLE })
    expect(jobBroadcasts()).toBe(0)
  })

  it('an instruction that fits the plain run title is its own title; a longer one loses its tail there and gets a title job', async () => {
    const hk = new FakeHousekeeper(happy)
    const { jobs, sup } = setup(hk)
    const fits = 'x'.repeat(RUN_TITLE_LENGTH)
    // 51 characters: under the 60-character title cap, but the plain title cuts it at 40.
    const fiftyOne = `${'word '.repeat(10)}x`
    expect(fiftyOne).toHaveLength(51)
    const short = await sup.startRun('claude', msg(fits), { folder: root })
    const longer = await sup.startRun('claude', msg(fiftyOne), { folder: root })
    await jobs.idle()
    expect(hk.calls.filter((c) => c.task === 'title').map((c) => c.input)).toEqual([fiftyOne])
    expect(getRun(db, short.id)!.generatedTitle).toBeNull()
    expect(getRun(db, longer.id)!.generatedTitle).toBe('Redline the vendor MSA')
  })

  it("a newer turn of the same run drops the older turn's waiting judgment", async () => {
    let releaseTitle!: (v: unknown) => void
    const hk = new FakeHousekeeper({ ...happy, title: new Promise((r) => (releaseTitle = r)) })
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg(LONG), { folder: root })
    claude.emit(run.id, { type: 'message', role: 'assistant', text: 'First answer', final: true })
    claude.emit(run.id, { type: 'turn.completed' })
    await sup.continueRun(run.id, msg('Again'))
    claude.emit(run.id, { type: 'message', role: 'assistant', text: 'Second answer', final: true })
    claude.emit(run.id, { type: 'turn.completed' })
    releaseTitle({ title: 'Redline' })
    await jobs.idle()
    const later = hk.calls.filter((c) => c.task !== 'title')
    expect(later.map((c) => c.task)).toEqual(['waiting'])
    expect(later[0]!.input).toContain('Second answer')
    expect(later[0]!.input).not.toContain('First answer')
  })
})

describe('HousekeeperJobs: a turn that ends waiting on Chad in text', () => {
  const QUESTION = 'One part needs your call: cap liability at 12 or 24 months? And should the MSA carve out IP claims?'
  const asking = { ...happy, waiting: { waiting: true } }
  /** Idle with output Chad has not looked at, and asking nothing: what Recent shows as new output. */
  const toReview = (runId: string) => {
    const r = getRun(db, runId)!
    return !r.waitsOnYou && r.hasOutput && r.outputSeenAt === null
  }
  const looseOf = (runId: string) => listLooseRuns(db).find((l) => l.run.id === runId)!
  const flag = (runId: string) => getRun(db, runId)!.waitsOnYou
  /** Resolves once the housekeeper is asked the waiting task: that judgment is then in flight. */
  const askedWaiting = (hk: FakeHousekeeper) =>
    new Promise<void>((resolve) => {
      const before = hk.onCall
      hk.onCall = (task) => {
        before?.(task)
        if (task === 'waiting') resolve()
      }
    })

  it('a run judged waiting needs you, and the judgment is broadcast', async () => {
    const hk = new FakeHousekeeper({ ...asking })
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg('Redline it'), { folder: root })
    finishTurn(run.id, QUESTION)
    expect(toReview(run.id)).toBe(true)
    broadcasts.length = 0
    await jobs.idle()
    expect(hk.calls.find((c) => c.task === 'waiting')!.input).toContain(QUESTION)
    expect(flag(run.id)).toBe(true)
    expect(broadcasts).toEqual(['jobs'])
  })

  it('a run judged waiting reads so in its listing; judged not waiting it stays in Recent', async () => {
    const hk = new FakeHousekeeper({ ...asking })
    const { jobs, sup } = setup(hk)
    const waits = await sup.startRun('claude', msg('Redline it'), { folder: root })
    finishTurn(waits.id, QUESTION)
    await jobs.idle()
    expect(looseOf(waits.id).waitingReason).toBe('text')
    hk.replies.waiting = { waiting: false }
    const done = await sup.startRun('claude', msg('Redline it'), { folder: root })
    finishTurn(done.id)
    await jobs.idle()
    expect(flag(done.id)).toBe(false)
    expect(looseOf(done.id).waitingReason).toBeUndefined()
  })

  it('a run judged not waiting stays ready to review', async () => {
    const { jobs, sup } = setup(new FakeHousekeeper(happy))
    const run = await sup.startRun('claude', msg('Redline it'), { folder: root })
    finishTurn(run.id)
    await jobs.idle()
    expect(flag(run.id)).toBe(false)
    expect(toReview(run.id)).toBe(true)
  })

  it('reads Working while the next turn runs, and the next turn ending clears it, failed or interrupted', async () => {
    const hk = new FakeHousekeeper({ ...asking })
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg('Redline it'), { folder: root })
    finishTurn(run.id, QUESTION)
    await jobs.idle()
    expect(flag(run.id)).toBe(true)

    await sup.continueRun(run.id, msg('12 months, and carve out IP'))
    expect(flag(run.id)).toBe(true)
    expect(getRun(db, run.id)!.status).toBe('running')
    claude.emit(run.id, { type: 'run.failed', message: 'crashed' })
    // Synchronously at the turn's end, before any job runs.
    expect(flag(run.id)).toBe(false)
    await jobs.idle()
    expect(hk.calls.filter((c) => c.task === 'waiting')).toHaveLength(1)

    const other = await sup.startRun('claude', msg('Another'), { folder: root })
    finishTurn(other.id, QUESTION)
    await jobs.idle()
    expect(flag(other.id)).toBe(true)
    await sup.continueRun(other.id, msg('Go on'))
    await sup.interrupt(other.id)
    expect(flag(other.id)).toBe(false)
  })

  it('a run running again reads Working, and its turn ending clears the flag even with housekeeping off', async () => {
    const { jobs, sup } = setup(null)
    const run = await sup.startRun('claude', msg('Redline it'), { folder: root })
    finishTurn(run.id, QUESTION)
    await jobs.idle()
    expect(flag(run.id)).toBe(false)
    setWaitsOnYou(db, run.id, Date.now())
    expect(looseOf(run.id).waitingReason).toBe('text')
    await sup.continueRun(run.id, msg('12 months'))
    expect(looseOf(run.id)).toMatchObject({ run: { status: 'running', waitsOnYou: true } })
    expect(looseOf(run.id).waitingReason).toBeUndefined()
    finishTurn(run.id, QUESTION)
    expect(flag(run.id)).toBe(false)
    await jobs.idle()
    expect(looseOf(run.id).waitingReason).toBeUndefined()
    expect(log).not.toHaveBeenCalled()
  })

  it('with housekeeping off a question in text stays in Recent, and nothing is called or logged', async () => {
    const { jobs, sup } = setup(null)
    const run = await sup.startRun('claude', msg('Redline it'), { folder: root })
    finishTurn(run.id, QUESTION)
    await jobs.idle()
    expect(flag(run.id)).toBe(false)
    expect(toReview(run.id)).toBe(true)
    expect(log).not.toHaveBeenCalled()
  })

  it('a judgment that returns after a later turn was interrupted writes nothing', async () => {
    let release!: (v: unknown) => void
    const hk = new FakeHousekeeper({ ...happy, waiting: new Promise((r) => (release = r)) })
    const asked = askedWaiting(hk)
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg('Redline it'), { folder: root })
    finishTurn(run.id, QUESTION)
    await asked
    expect(hk.calls.map((c) => c.task)).toEqual(['waiting'])
    // The person answers and that turn is interrupted (no completion) while the first judgment is still out.
    await sup.continueRun(run.id, msg('12 months'))
    await sup.interrupt(run.id)
    release({ waiting: true })
    await jobs.idle()
    expect(flag(run.id)).toBe(false)
  })

  it('a judgment that returns after a later turn completed writes nothing; the later judgment stands', async () => {
    let release!: (v: unknown) => void
    const hk = new FakeHousekeeper({ ...happy, waiting: new Promise((r) => (release = r)) })
    hk.onCall = (task) => {
      if (task === 'waiting') hk.replies.waiting = { waiting: false }
    }
    const asked = askedWaiting(hk)
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg('Redline it'), { folder: root })
    finishTurn(run.id, QUESTION)
    await asked
    await sup.continueRun(run.id, msg('12 months'))
    finishTurn(run.id, 'Done: capped at 12 months.')
    release({ waiting: true })
    await jobs.idle()
    expect(hk.calls.filter((c) => c.task === 'waiting')).toHaveLength(2)
    expect(flag(run.id)).toBe(false)
  })

  it('a turn Claude starts itself that writes no answer is not judged on the turn before it, and clears its question', async () => {
    const hk = new FakeHousekeeper({ ...asking })
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg('Redline it'), { folder: root })
    finishTurn(run.id, QUESTION)
    await jobs.idle()
    expect(flag(run.id)).toBe(true)
    // A background task reports back: Claude runs a turn of its own, with no message from Chad and no answer.
    claude.emit(run.id, { type: 'turn.started' })
    claude.emit(run.id, { type: 'tool.started', name: 'Read', summary: 'redline.md' })
    claude.emit(run.id, { type: 'turn.completed' })
    await jobs.idle()
    expect(hk.calls.filter((c) => c.task === 'waiting')).toHaveLength(1)
    expect(flag(run.id)).toBe(false)
  })

  it('after a relaunch too: the first turn to end is bounded by the stored turn endings, not judged on the one before', async () => {
    const hk = new FakeHousekeeper({ ...asking })
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg('Redline it'), { folder: root })
    finishTurn(run.id, QUESTION)
    await jobs.idle()
    // Orbit relaunches (nothing in memory), then Claude runs a turn of its own that writes no answer.
    const relaunched = new HousekeeperJobs(db, () => hk, () => {}, { log })
    for (const e of [{ type: 'turn.started' }, { type: 'tool.started', name: 'Read', summary: 'redline.md' }, { type: 'turn.completed' }] as const) {
      appendEvent(db, run.id, e)
    }
    const upto = lastEventSeq(db, run.id)
    relaunched.onTurnEnded(getRun(db, run.id)!, upto)
    relaunched.onTurnCompleted(getRun(db, run.id)!, upto)
    await relaunched.idle()
    expect(hk.calls.filter((c) => c.task === 'waiting')).toHaveLength(1)
    expect(flag(run.id)).toBe(false)
  })

  it('a judgment that fails once is tried again, and the second answer stands', async () => {
    const hk = new FakeHousekeeper({ ...happy, waiting: new Error('timed out after 60s') })
    let tries = 0
    // The reply is read after onCall: the first try fails, the second answers.
    hk.onCall = (task) => {
      if (task === 'waiting' && ++tries === 2) hk.replies.waiting = { waiting: true }
    }
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg('Redline it'), { folder: root })
    finishTurn(run.id, QUESTION)
    await jobs.idle()
    expect(hk.calls.filter((c) => c.task === 'waiting')).toHaveLength(2)
    expect(flag(run.id)).toBe(true)
    expect(log).not.toHaveBeenCalled()
  })

  it('a judgment that fails twice is logged with its run and leaves the flag off', async () => {
    const hk = new FakeHousekeeper({ ...happy, waiting: new Error('malformed') })
    const { jobs, sup } = setup(hk)
    const run = await sup.startRun('claude', msg('Redline it'), { folder: root })
    finishTurn(run.id, QUESTION)
    await jobs.idle()
    expect(hk.calls.filter((c) => c.task === 'waiting')).toHaveLength(2)
    expect(log).toHaveBeenCalledWith(`[orbit] housekeeping waiting failed for run ${run.id}: malformed`)
    expect(flag(run.id)).toBe(false)
    expect(toReview(run.id)).toBe(true)
  })

  for (const action of COMPARISON_ACTIONS) {
    it(`a ${action} run's completed turn queues no job: Chad never replies to one, so its questions wait on no one`, async () => {
      const hk = new FakeHousekeeper({ ...asking })
      const { jobs, sup } = setup(hk)
      const run = await sup.startRun('claude', msg('Weigh in on the redline'), { folder: root })
      asComparison(run.stepId, action)
      expect(getRun(db, run.id)!.stepAction).toBe(action)
      finishTurn(run.id, QUESTION)
      await jobs.idle()
      expect(hk.calls).toEqual([])
      expect(flag(run.id)).toBe(false)
      expect(jobBroadcasts()).toBe(0)
    })
  }

  it('a new step in the goal a run was kept from moves on from what it asked; a second opinion on it does not', async () => {
    const hk = new FakeHousekeeper({ ...asking })
    const { jobs, sup } = setup(hk)
    const goalId = insertGoalRow()
    const asked = await sup.startRun('claude', msg('Redline it'), { folder: root })
    keptInGoal(asked.id, goalId)
    finishTurn(asked.id, QUESTION)
    await jobs.idle()
    expect(flag(asked.id)).toBe(true)
    // A second opinion (kept in the goal itself) weighs in on the asking run: it is still waiting on Chad.
    const opinion = await sup.startRun('claude', msg('Second opinion'), { folder: root })
    asComparison(opinion.stepId, 'second_opinion')
    keptInGoal(opinion.id, goalId, 'goal_id')
    expect(flag(asked.id)).toBe(true)
    // A run outside that goal moves nothing on.
    const next = await sup.startRun('claude', msg('Use 12 months and redline again'), { folder: root })
    expect(flag(asked.id)).toBe(true)
    // In the goal, it is Chad answering with a new step: the earlier question no longer waits on him.
    keptInGoal(next.id, goalId)
    expect(flag(asked.id)).toBe(false)
    expect(flag(next.id)).toBe(false)
  })

  it("a judgment in flight when a new step starts in the run's goal does not count: Chad moved on from that run's question", async () => {
    let release!: (v: unknown) => void
    const hk = new FakeHousekeeper({ ...happy, waiting: new Promise((r) => (release = r)) })
    const asked = askedWaiting(hk)
    const { jobs, sup } = setup(hk)
    const goalId = insertGoalRow()
    const run = await sup.startRun('claude', msg('Redline it'), { folder: root })
    keptInGoal(run.id, goalId)
    finishTurn(run.id, QUESTION)
    await asked
    const next = await sup.startRun('claude', msg('Something else'), { folder: root })
    keptInGoal(next.id, goalId)
    release({ waiting: true })
    await jobs.idle()
    // The judgment was stored, dated at the turn's end (before the new step), so the new step moved on from it.
    const stored = db.prepare('SELECT waits_on_you_at AS at FROM runs WHERE id = ?').get(run.id) as { at: number | null }
    expect(stored.at).not.toBeNull()
    expect(stored.at!).toBeLessThanOrEqual(Date.parse(getRun(db, next.id)!.startedAt))
    expect(flag(run.id)).toBe(false)
  })
})

describe('HousekeeperJobs.limited', () => {
  it('outside callers share the model-call slots with after-turn jobs', async () => {
    const jobs = new HousekeeperJobs(db, () => null, () => {}, { log: () => {} })
    const releases: (() => void)[] = []
    const held = Array.from({ length: MAX_CONCURRENT_CALLS }, () => jobs.limited(() => new Promise<void>((r) => releases.push(r))))
    let ran = false
    const waiting = jobs.limited(async () => (ran = true))
    await new Promise((r) => setImmediate(r))
    expect(ran).toBe(false)
    releases[0]!()
    await waiting
    expect(ran).toBe(true)
    releases.slice(1).forEach((r) => r())
    await Promise.all(held)
  })
})

describe('housekeeperFromSettings', () => {
  /** A create that records each backend it is asked for and returns a distinct stand-in. */
  function recorder() {
    const made: string[] = []
    const create = (b: HousekeepingBackend) => {
      made.push(b)
      return { run: () => Promise.reject(new Error('unused')) } as unknown as Housekeeper
    }
    return { made, create }
  }
  const ALL: DetectedAgents = everyAgent('installed')

  it('is Claude when unset (on by default), follows a later pick without restart, and caches per backend', () => {
    const { made, create } = recorder()
    const get = housekeeperFromSettings(db, () => null, create)
    const a = get()
    expect(a).not.toBeNull()
    expect(made).toEqual(['claude'])
    setSetting(db, 'housekeeping.backend', 'claude')
    expect(get()).toBe(a)
    setSetting(db, 'housekeeping.backend', 'codex')
    const b = get()
    expect(b).not.toBeNull()
    expect(b).not.toBe(a)
    setSetting(db, 'housekeeping.backend', 'off')
    expect(get()).toBeNull()
    expect(made).toEqual(['claude', 'codex'])
  })

  it('unset follows the preferred agent', () => {
    const { made, create } = recorder()
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    const get = housekeeperFromSettings(db, () => ALL, create)
    expect(get()).not.toBeNull()
    setSetting(db, AGENT_PREFERRED_KEY, 'gemini')
    expect(get()).not.toBeNull()
    expect(made).toEqual(['codex', 'gemini'])
  })

  it('unset with no preferred agent runs on the first installed one', () => {
    const { made, create } = recorder()
    housekeeperFromSettings(db, () => ({ claude: 'missing', codex: 'installed', gemini: 'installed' }), create)()
    expect(made).toEqual(['codex'])
  })

  it('unset and no detection yet keeps Claude', () => {
    const { made, create } = recorder()
    housekeeperFromSettings(db, () => null, create)()
    expect(made).toEqual(['claude'])
  })

  it('an explicit backend that is missing runs on the preferred agent, and comes back once it is installed again', () => {
    const { made, create } = recorder()
    let detected: DetectedAgents = { claude: 'installed', codex: 'missing', gemini: 'installed' }
    setSetting(db, AGENT_PREFERRED_KEY, 'claude')
    setSetting(db, 'housekeeping.backend', 'codex')
    const get = housekeeperFromSettings(db, () => detected, create)
    get()
    expect(made).toEqual(['claude'])
    expect(getSetting(db, 'housekeeping.backend')).toBe('codex')
    detected = { ...detected, codex: 'unknown' }
    get()
    expect(made).toEqual(['claude', 'codex'])
  })

  it("an explicit backend wins over the preferred agent while it is installed, and 'off' stays off", () => {
    const { made, create } = recorder()
    setSetting(db, AGENT_PREFERRED_KEY, 'gemini')
    setSetting(db, 'housekeeping.backend', 'claude')
    const get = housekeeperFromSettings(db, () => ALL, create)
    get()
    expect(made).toEqual(['claude'])
    setSetting(db, 'housekeeping.backend', 'off')
    expect(get()).toBeNull()
    expect(made).toEqual(['claude'])
  })

  it("'off' turns housekeeping off without a warning", () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const get = housekeeperFromSettings(db, () => null, () => {
      throw new Error('must not create')
    })
    setSetting(db, 'housekeeping.backend', 'off')
    expect(get()).toBeNull()
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('an unknown backend value is treated as off, with one warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const get = housekeeperFromSettings(db, () => null, () => {
      throw new Error('must not create')
    })
    setSetting(db, 'housekeeping.backend', 'nonsense')
    expect(get()).toBeNull()
    expect(get()).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"nonsense"'))
    warn.mockRestore()
  })

  it("a stored 'gemini' backend runs on Gemini", () => {
    const { made, create } = recorder()
    setSetting(db, 'housekeeping.backend', 'gemini')
    expect(housekeeperFromSettings(db, () => ALL, create)()).not.toBeNull()
    expect(made).toEqual(['gemini'])
  })

  it('dispose reaches every housekeeper it made, whoever used it, and waits for their cleanup', async () => {
    let cleaned!: () => void
    const disposed: string[] = []
    const create = (b: HousekeepingBackend) =>
      ({
        run: () => Promise.reject(new Error('unused')),
        dispose: () => {
          disposed.push(b)
          return b === 'gemini' ? new Promise<void>((r) => (cleaned = r)) : undefined
        },
      }) as unknown as Housekeeper
    const get = housekeeperFromSettings(db, () => ALL, create)
    get()
    setSetting(db, 'housekeeping.backend', 'gemini')
    get()
    let done = false
    const disposing = get.dispose().then(() => (done = true))
    expect(disposed.sort()).toEqual(['claude', 'gemini'])
    await new Promise((r) => setTimeout(r, 10))
    expect(done).toBe(false)
    cleaned()
    await disposing
  })

  it('the default housekeeper sends no ticket refresh to Claude while Claude is missing', async () => {
    const get = housekeeperFromSettings(db, () => ({ claude: 'missing', codex: 'installed', gemini: 'missing' }))
    const hk = get()!
    await expect(hk.run('tickets', 'INT-1')).rejects.toBeInstanceOf(ConnectorsUnavailableError)
    hk.dispose?.()
  })
})

describe('HousekeeperJobs: quit and concurrency', () => {
  it('dispose starts no later job, and leaves the housekeepers to their source', async () => {
    const hk = new FakeHousekeeper(happy)
    const dispose = vi.fn()
    Object.assign(hk, { dispose })
    const { jobs, sup } = setup(hk)
    await sup.startRun('claude', msg(LONG), { folder: root })
    await jobs.idle()
    expect(jobs.housekeeper()).toBe(hk)
    jobs.dispose()
    expect(dispose).not.toHaveBeenCalled()
    // Other callers (Group similar, the screen) read housekeeping as off from here on.
    expect(jobs.housekeeper()).toBeNull()
    const before = hk.calls.length
    const run = await sup.startRun('claude', msg(`${LONG}, again`), { folder: root })
    finishTurn(run.id)
    await jobs.idle()
    expect(hk.calls.length).toBe(before)
  })

  it('runs at most MAX_CONCURRENT_CALLS housekeeping calls at once across runs', async () => {
    let live = 0
    let peak = 0
    const releases: (() => void)[] = []
    const hk: Housekeeper = {
      run: <T,>() =>
        new Promise<HousekeepingResult<T>>((resolve) => {
          live++
          peak = Math.max(peak, live)
          releases.push(() => {
            live--
            resolve({ value: { title: 'T' } as T, model: 'fake', backend: 'claude', ms: 1 })
          })
        }),
    }
    const { jobs, sup } = setup(hk)
    for (const t of ['A', 'B', 'C', 'D']) await sup.startRun('claude', msg(`${LONG} for ${t}`), { folder: root })
    await new Promise((r) => setImmediate(r))
    expect(MAX_CONCURRENT_CALLS).toBe(2)
    expect(live).toBe(2)
    let released = 0
    while (releases.length) {
      releases.shift()!()
      released++
      await new Promise((r) => setImmediate(r))
    }
    await jobs.idle()
    // Every run's title job ran, never more than two at once.
    expect(released).toBe(4)
    expect(peak).toBe(2)
  })
})
