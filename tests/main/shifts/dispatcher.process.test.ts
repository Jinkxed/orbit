// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setBackgroundAccess } from '../../../src/main/backgroundAccess'
import { dbPath, orbitHome } from '../../../src/main/paths'
import { FakeAdapter } from '../../../src/main/providers/fake'
import type { RunConfig } from '../../../src/main/providers/types'
import { deniedPaths, type DispatcherDeps, SCRATCH_ELSEWHERE, ShiftDispatcher, TEMP_UNUSABLE } from '../../../src/main/shifts/dispatcher'
import { canReview, canTakeOver, itemLabel, shiftDraftProblem, type ShiftDraft } from '../../../src/shared/shifts'
import { ASK_TOOL, shiftReporter } from '../../../src/main/shifts/tools'
import type { Verified, VerifyInput } from '../../../src/main/shifts/verify'
import { workspacesDir } from '../../../src/main/shifts/workspace'
import { openDb } from '../../../src/main/store/db'
import { getRun, listChildRuns, listEventsForRun } from '../../../src/main/store/runs'
import { cancelShift, createAttempt, getItem, getShift, moveItem, workspaceReserved } from '../../../src/main/store/shifts'
import { RunSupervisor, SHIFT_CODEX_ONLY, SHIFT_NOT_FENCED } from '../../../src/main/supervisor'
import type { ShiftItemPhase } from '../../../src/shared/shifts'
import { shortOrbitHome, waitUntil } from '../../processes'

// The dispatcher on a real supervisor and real git, with stand-ins for the provider (FakeAdapter), the check and the
// leftover sweep: what each turn end, report, answer, stop and takeover does to the item, and what the worker is given.

let home: string
let prior: string | undefined
let repo: string
let db: DatabaseSync
let codex: FakeAdapter
let claude: FakeAdapter
let supervisor: RunSupervisor
let dispatcher: ShiftDispatcher
let verdicts: Verified[]
let verifyCalls: VerifyInput[]
let swept: { root: string; scratch: string | null }[]
let holds: number
/** How many times the dispatcher told the windows a shift changed. */
let changes: number
let clock: number
let fenced: boolean
/** When set, a worker's start waits on it before its run is written: the gap a stop, a takeover or a reconcile can land in. */
let startGate: Promise<void> | null
/** How many worker starts the dispatcher asked for. */
let startsAsked: number
/** When set, the leftover sweep waits on it: the gap before a check starts that a stop or a reconcile can land in. */
let sweepGate: Promise<void> | null
/** When set, the dispatcher's start of a worker is refused with it, before the supervisor sees it. */
let startRefusal: Error | null
/** When set, the dispatcher's own messages (answers, repairs) are refused with it, before the supervisor sees them. */
let sendRefusal: Error | null
/** How many of its own messages the dispatcher handed the supervisor. */
let sendsAsked: number
/** The holds taken when each check ran. */
let holdsAtCheck: number[]
/** Whether each check's scratch folder was there when it ran. */
let scratchAtCheck: boolean[]
/** When set, the check throws it (the result could not be read). */
let verifyError: Error | null
/** The paths the dispatcher said the engineer's own action reached, in order. */
let reached: string[]

/** git in `cwd`, with an identity so commits work on any machine. */
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim()
/** How many shifts are saved: a refused confirm saves none. */
const shiftCount = () => (db.prepare('SELECT count(*) AS n FROM shifts').get() as { n: number }).n
const verdict = (v: Partial<Verified>): Verified => ({ result: 'passed', exitCode: 0, inputTree: 'tree', snapshotCommit: 'c'.repeat(40), logPath: null, detail: null, ...v })

beforeEach(() => {
  prior = process.env['ORBIT_HOME']
  home = shortOrbitHome()
  process.env['ORBIT_HOME'] = home
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-shift-repo-')))
  git(repo, 'init', '--quiet', '-b', 'main')
  writeFileSync(join(repo, 'value.txt'), 'old\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '--quiet', '-m', 'base')
  db = openDb(dbPath())
  codex = new FakeAdapter('codex')
  claude = new FakeAdapter('claude')
  verdicts = []
  verifyCalls = []
  swept = []
  holds = 0
  changes = 0
  clock = Date.now()
  fenced = true
  startGate = null
  startsAsked = 0
  sweepGate = null
  startRefusal = null
  sendRefusal = null
  sendsAsked = 0
  holdsAtCheck = []
  scratchAtCheck = []
  verifyError = null
  reached = []
  const deps: DispatcherDeps = {
    db,
    runs: {
      // Each refusal is one-shot: the next start or send goes through.
      startRun: async (p, m, o) => {
        startsAsked++
        await startGate
        const refusal = startRefusal
        startRefusal = null
        if (refusal) throw refusal
        return supervisor.startRun(p, m, o)
      },
      continueRun: async (r, m, o) => {
        const refusal = sendRefusal
        sendRefusal = null
        if (refusal) throw refusal
        sendsAsked++
        return supervisor.continueRun(r, m, o)
      },
      interrupt: (r) => supervisor.interrupt(r),
    },
    changed: () => changes++,
    codexBin: () => '/fake/codex',
    denied: () => ['/denied'],
    verify: async (input) => {
      verifyCalls.push(input)
      holdsAtCheck.push(holds)
      scratchAtCheck.push(existsSync(input.fence.scratch))
      if (verifyError) throw verifyError
      return verdicts.shift() ?? verdict({})
    },
    endLeftovers: async (root, scratch) => {
      swept.push({ root, scratch })
      await sweepGate
      return { ended: [], left: [] }
    },
    holdAwake: () => {
      holds++
      return () => holds--
    },
    now: () => clock,
    log: () => {},
    folderReached: (path) => reached.push(path),
  }
  dispatcher = new ShiftDispatcher(deps)
  supervisor = new RunSupervisor(
    db,
    { claude, codex, gemini: new FakeAdapter('gemini'), dot: new FakeAdapter('dot') },
    () => {},
    { onTurnEnded: (run) => dispatcher.turnEnded(run) },
    // Chrome on for every run, so a shift worker's config going without it says the worker is kept from it.
    { contained: (run) => (fenced ? dispatcher.contained(run) : null), beforeContinue: dispatcher.beforeContinue, chrome: () => true },
  )
})

afterEach(() => {
  // Here, not in the test: a test that times out has not reached its own cleanup when the next one sets up.
  vi.unstubAllEnvs()
  setBackgroundAccess(() => true)
  dispatcher.close()
  // Each attempt's scratch folder is in the temp folder, outside the test's data root: removed with it.
  const scratches = db.prepare('SELECT scratch FROM shift_attempts').all() as { scratch: string }[]
  for (const { scratch } of scratches) rmSync(scratch, { recursive: true, force: true })
  db.close()
  if (prior === undefined) delete process.env['ORBIT_HOME']
  else process.env['ORBIT_HOME'] = prior
  rmSync(home, { recursive: true, force: true })
  rmSync(repo, { recursive: true, force: true })
})

const draft = (over: Partial<ShiftDraft> = {}): ShiftDraft => ({
  title: 'Exports',
  preset: 'away',
  timezone: 'UTC',
  startsAt: clock,
  stopStartingAt: clock + 3_600_000,
  keepAwake: true,
  sourceRunId: null,
  folder: repo,
  model: 'gpt-6.1-terra',
  effort: 'low',
  brief: { outcome: 'Fix the missing export rows', context: 'Keep archived customers out.', reserved: ['Include archived customers?'], check: 'sh check.sh', pinned: ['tests'] },
  ...over,
})
const itemOf = (shiftId: string) => getShift(db, shiftId, clock)!.items[0]!
const phase = (shiftId: string): ShiftItemPhase => itemOf(shiftId).phase
const startCfg = (): RunConfig => codex.callsOf('start').at(-1)!.cfg
const finish = (runId: string) => {
  codex.emit(runId, { type: 'message', role: 'assistant', text: 'Done.', final: true })
  codex.emit(runId, { type: 'turn.completed' })
}
const capabilityOf = (runId: string) => (db.prepare('SELECT capability FROM shift_attempts WHERE run_id = ? ORDER BY created_at DESC LIMIT 1').get(runId) as { capability: string }).capability
const latestScratch = (runId: string) => (db.prepare('SELECT scratch FROM shift_attempts WHERE run_id = ? ORDER BY created_at DESC LIMIT 1').get(runId) as { scratch: string }).scratch
const attemptEnded = (runId: string) => (db.prepare('SELECT ended_at FROM shift_attempts WHERE run_id = ? ORDER BY created_at DESC LIMIT 1').get(runId) as { ended_at: number | null }).ended_at !== null
/** How many of an item's attempts are still open, bound to a run or not. */
const openAttemptsOf = (itemId: string) => (db.prepare('SELECT count(*) AS n FROM shift_attempts WHERE item_id = ? AND ended_at IS NULL').get(itemId) as { n: number }).n

/** A confirmed shift whose worker started: its id and the worker's run id. */
async function started(over: Partial<ShiftDraft> = {}): Promise<{ shiftId: string; runId: string }> {
  const shift = await dispatcher.confirm(draft(over))
  await waitUntil(() => expect(itemOf(shift.id).runId).not.toBeNull())
  await waitUntil(() => expect(codex.callsOf('start')).toHaveLength(1))
  return { shiftId: shift.id, runId: itemOf(shift.id).runId! }
}

/**
 * A confirmed shift whose worker's start is held after its workspace and attempt are made, before its run is written
 * (startGate): its id, its item's, and `open`, which lets the start go on.
 */
async function startHeld(): Promise<{ shiftId: string; itemId: string; open: () => void }> {
  let open!: () => void
  startGate = new Promise((resolve) => (open = resolve))
  const shift = await dispatcher.confirm(draft())
  await waitUntil(() => expect(startsAsked).toBe(1))
  expect(itemOf(shift.id)).toMatchObject({ phase: 'running', runId: null })
  expect((db.prepare('SELECT count(*) AS n FROM shift_attempts WHERE ended_at IS NULL').get() as { n: number }).n).toBe(1)
  return { shiftId: shift.id, itemId: itemOf(shift.id).id, open }
}

/** Asks a reserved decision as the worker of `runId` does. */
const ask = (runId: string) => shiftReporter(db, () => {})(runId, capabilityOf(runId), ASK_TOOL, { question: 'Q?', recommended: 'A', consequence: 'C' })!

describe('ShiftDispatcher', () => {
  it('starts a fenced Codex worker in a workspace of its own, linked under the thread it came from', async () => {
    const source = await supervisor.startRun('claude', { text: 'Plan the export fix', images: [] }, { folder: repo })
    const { shiftId, runId } = await started({ sourceRunId: source.id })
    const run = getRun(db, runId)!
    expect(run).toMatchObject({ provider: 'codex', execution: 'shift', model: 'gpt-6.1-terra' })
    expect(listChildRuns(db, `claude:${source.nativeRef}`).map((r) => r.id)).toEqual([runId])
    const item = itemOf(shiftId)
    expect(item.phase).toBe('running')
    expect(item.workspace).toBe(join(workspacesDir(), item.id))
    expect(item.branch).toBe(`orbit/shift-${item.id.slice(0, 8)}`)
    expect(item.baseCommit).toBe(git(repo, 'rev-parse', 'HEAD'))
    expect(git(repo, 'worktree', 'list')).toContain(item.workspace!)
    // The worker gets the fence and nothing that reaches past it.
    const cfg = startCfg()
    expect(cfg.folder).toBe(item.workspace)
    expect(cfg.extraFolders).toEqual([])
    expect(cfg.sessionTools).toBeUndefined()
    // Chrome is on for the thread it came from, and not for the worker.
    expect(claude.callsOf('start')[0]!.cfg.chrome).toBe(true)
    expect(cfg.chrome).toBeUndefined()
    expect(cfg.contained!.denied).toEqual(['/denied'])
    // In the temp folder, which the worker reads and never writes: no link or folder of its own can take its place.
    expect(dirname(cfg.contained!.scratch)).toBe(realpathSync(tmpdir()))
    expect(basename(cfg.contained!.scratch)).toMatch(/^orbit-shift-[0-9a-f]{12}$/)
    expect(existsSync(cfg.contained!.scratch)).toBe(true)
    expect(cfg.contained!.report.args).toContain(runId)
    expect(cfg.contained!.report.env['ORBIT_SHIFT_CAP']).toBe(capabilityOf(runId))
    expect(capabilityOf(runId)).toMatch(/^[A-Za-z0-9_-]{43}$/)
    // The confirmed brief is its first message; the source thread's own composer and settings are untouched.
    const first = codex.callsOf('start')[0]!.firstMessage
    expect(first).toContain('Fix the missing export rows')
    expect(first).toContain('Include archived customers?')
    expect(first).toContain('sh check.sh')
    expect(first).toContain(item.workspace!)
    expect(readFileSync(join(repo, 'value.txt'), 'utf8')).toBe('old\n')
    expect(holds).toBe(1)
    rmSync(cfg.contained!.scratch, { recursive: true, force: true })
  })

  it('a passing check on a changed result is ready for review; the attempt ends and the Mac may sleep', async () => {
    const { shiftId, runId } = await started()
    verdicts.push(verdict({}))
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('ready'))
    expect(verifyCalls).toHaveLength(1)
    expect(verifyCalls[0]).toMatchObject({ check: 'sh check.sh', pinned: ['tests'], folder: itemOf(shiftId).workspace, branch: itemOf(shiftId).branch })
    // Leftovers are swept before the check runs.
    expect(swept.map((s) => s.root)).toEqual([join(workspacesDir(), itemOf(shiftId).id)])
    expect(itemOf(shiftId).verification).toMatchObject({ result: 'passed', snapshotCommit: 'c'.repeat(40), command: 'sh check.sh' })
    expect(attemptEnded(runId)).toBe(true)
    expect(holds).toBe(0)
    expect(getShift(db, shiftId, clock)!.state).toBe('past')
  })

  it('a passing check on an unchanged result is partial, never ready; the check says why, not the item', async () => {
    const { shiftId, runId } = await started()
    verdicts.push(verdict({ snapshotCommit: null, detail: 'The result changes nothing' }))
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('partial'))
    expect(itemOf(shiftId)).toMatchObject({ phaseDetail: null, verification: { result: 'passed', snapshotCommit: null, detail: 'The result changes nothing' } })
  })

  it('a failed check gets one repair with its output; failing again hands back the evidence', async () => {
    const { shiftId, runId } = await started()
    const log = join(home, 'check.log')
    writeFileSync(log, 'cmp: value.txt differs\n')
    verdicts.push(verdict({ result: 'failed', exitCode: 1, snapshotCommit: null, logPath: log }), verdict({ result: 'failed', exitCode: 1, snapshotCommit: null }))
    finish(runId)
    await waitUntil(() => expect(codex.callsOf('send')).toHaveLength(1))
    expect(codex.callsOf('send')[0]!.text).toContain('The check failed: sh check.sh')
    expect(codex.callsOf('send')[0]!.text).toContain('cmp: value.txt differs')
    expect(itemOf(shiftId)).toMatchObject({ phase: 'running', repairs: 1 })
    // The repair is a resume: the fence comes with it, the attempt's own.
    expect(codex.callsOf('resume').at(-1)!.cfg.contained).toEqual(startCfg().contained)
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('check_failed'))
    expect(verifyCalls).toHaveLength(2)
    expect(codex.callsOf('send')).toHaveLength(1)
    expect(attemptEnded(runId)).toBe(true)
    // The second check's row holds the evidence; the item adds nothing of its own.
    expect(itemOf(shiftId)).toMatchObject({ phaseDetail: null, verification: { result: 'failed', exitCode: 1 } })
  })

  it('an unavailable check leaves reviewable work partial, its check saying why', async () => {
    const { shiftId, runId } = await started()
    verdicts.push(verdict({ result: 'unavailable', exitCode: null, snapshotCommit: null, detail: 'No check was confirmed' }))
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('partial'))
    expect(itemOf(shiftId)).toMatchObject({ phaseDetail: null, verification: { result: 'unavailable', detail: 'No check was confirmed' } })
  })

  it('a reserved decision holds the item until answered, then resumes the worker with the answer, once', async () => {
    const { shiftId, runId } = await started()
    const report = shiftReporter(db, () => {})
    await report(runId, capabilityOf(runId), ASK_TOOL, { question: 'Include archived customers?', recommended: 'No', consequence: 'Exports stay as they are' })
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('needs_decision'))
    expect(verifyCalls).toHaveLength(0)
    expect(holds).toBe(0)
    const decision = itemOf(shiftId).decisions[0]!
    await dispatcher.answer(decision.id, 'No, keep them out')
    // The dispatcher's own message resumes the worker; it takes nothing over.
    expect(phase(shiftId)).toBe('running')
    expect(codex.callsOf('send').at(-1)!.text).toContain('No, keep them out')
    await expect(dispatcher.answer(decision.id, 'Yes')).rejects.toThrow('already has an answer')
    expect(codex.callsOf('send')).toHaveLength(1)
  })

  it('a shift holding a decision stays open in its window, so the answer resumes its worker inside it: kept awake, cut off at the window', async () => {
    const { shiftId, runId } = await started()
    await ask(runId)
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('needs_decision'))
    // Its only item is settled, but an answer would resume it: the shift is not finished.
    expect(getShift(db, shiftId, clock)!.state).toBe('active')
    await dispatcher.answer(itemOf(shiftId).decisions[0]!.id, 'A')
    expect(phase(shiftId)).toBe('running')
    expect(getShift(db, shiftId, clock)!.state).toBe('active')
    expect(holds).toBe(1)
    // The cutoff still reaches the resumed worker: its turn ends, the item is interrupted with nothing checked, its
    // attempt ends, the Mac may sleep and the shift is finished.
    clock += 2 * 3_600_000
    await dispatcher.tick()
    await waitUntil(() => expect(codex.callsOf('interrupt').map((c) => c.runId)).toEqual([runId]))
    await waitUntil(() => expect(phase(shiftId)).toBe('interrupted'))
    expect(verifyCalls).toHaveLength(0)
    expect(attemptEnded(runId)).toBe(true)
    await waitUntil(() => expect(getShift(db, shiftId, clock)!.state).toBe('past'))
    expect(holds).toBe(0)
  })

  it('a decision unanswered past the window still waits on the engineer; its answer then hands the item back for review or take over, resuming nothing', async () => {
    const { shiftId, runId } = await started()
    await ask(runId)
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('needs_decision'))
    clock += 2 * 3_600_000
    // The closed window finishes the shift; the decision still shows and still takes its answer.
    await dispatcher.tick()
    expect(getShift(db, shiftId, clock)!.state).toBe('past')
    expect(phase(shiftId)).toBe('needs_decision')
    await dispatcher.answer(itemOf(shiftId).decisions[0]!.id, 'A')
    expect(itemOf(shiftId)).toMatchObject({ phase: 'partial', phaseDetail: 'Answered after the shift stopped starting work: take over to continue' })
    expect(itemOf(shiftId).decisions[0]!.answer).toBe('A')
    expect(codex.callsOf('send')).toHaveLength(0)
    expect(attemptEnded(runId)).toBe(true)
    // Handed back: its review or takeover is offered, and its workspace is held for it until then.
    expect(canReview(itemOf(shiftId))).toBe(true)
    expect(canTakeOver(itemOf(shiftId))).toBe(true)
    expect(await workspaceReserved(db, itemOf(shiftId).workspace!)).toBe(true)
  })

  it('an answer while the worker is still finishing the turn it asked in is refused, unrecorded; once that turn ends the answer resumes it', async () => {
    const { shiftId, runId } = await started()
    await ask(runId)
    const decision = itemOf(shiftId).decisions[0]!
    await expect(dispatcher.answer(decision.id, 'A')).rejects.toThrow('The worker is still finishing its turn: answer once it is waiting on you')
    expect(itemOf(shiftId).decisions[0]!.answer).toBeNull()
    // Its turn ending holds it on the decision, unchecked, rather than checking a result that skipped the question.
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('needs_decision'))
    expect(verifyCalls).toHaveLength(0)
    await dispatcher.answer(decision.id, 'A')
    expect(phase(shiftId)).toBe('running')
    expect(codex.callsOf('send').at(-1)!.text).toContain('The engineer answered your question "Q?": A')
  })

  it('Stop shift stops a worker held on a decision: its attempt ends, its workspace is released, and its decision takes no answer', async () => {
    const { shiftId, runId } = await started()
    await ask(runId)
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('needs_decision'))
    expect(await workspaceReserved(db, itemOf(shiftId).workspace!)).toBe(true)
    await dispatcher.stop(shiftId)
    expect(itemOf(shiftId)).toMatchObject({ phase: 'stopped', phaseDetail: 'Stopped by the engineer' })
    expect(attemptEnded(runId)).toBe(true)
    expect(await workspaceReserved(db, itemOf(shiftId).workspace!)).toBe(false)
    expect(getShift(db, shiftId, clock)!.state).toBe('past')
    await expect(dispatcher.answer(itemOf(shiftId).decisions[0]!.id, 'A')).rejects.toThrow('The shift was stopped, so Orbit does not resume its worker')
    expect(itemOf(shiftId).decisions[0]!.answer).toBeNull()
    expect(codex.callsOf('send')).toHaveLength(0)
  })

  it('tells the windows only when a shift moved: a tick with nothing due says nothing', async () => {
    const shift = await dispatcher.confirm(draft({ startsAt: clock + 60_000, stopStartingAt: clock + 120_000 }))
    // The new shift, once.
    expect(changes).toBe(1)
    await dispatcher.tick()
    await dispatcher.tick()
    expect(changes).toBe(1)
    // The window closing before the start interrupts the item and finishes the shift: one change.
    clock += 180_000
    await dispatcher.tick()
    expect(phase(shift.id)).toBe('interrupted')
    expect(getShift(db, shift.id, clock)!.state).toBe('past')
    expect(changes).toBe(2)
  })

  it('review takes only a handed-back result not yet reviewed; rework keeps its workspace held, accepting releases it', async () => {
    const { shiftId, runId } = await started()
    const item = () => itemOf(shiftId)
    // Still working: nothing is handed back yet.
    expect(() => dispatcher.review(item().id, 'accepted')).toThrow('Only a handed-back item awaiting review is reviewed')
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('ready'))
    expect(await workspaceReserved(db, item().workspace!)).toBe(true)
    dispatcher.review(item().id, 'rework')
    expect(item().review).toBe('rework')
    expect(await workspaceReserved(db, item().workspace!)).toBe(true)
    // Reviewed already: not reviewed again.
    expect(() => dispatcher.review(item().id, 'accepted')).toThrow('Only a handed-back item awaiting review is reviewed')
    db.prepare('UPDATE shift_items SET review = NULL').run()
    dispatcher.review(item().id, 'accepted')
    expect(item().review).toBe('accepted')
    expect(await workspaceReserved(db, item().workspace!)).toBe(false)
  })

  it('Stop shift stops the worker and its leftovers, ends its attempt, releases its workspace and finishes the shift', async () => {
    const { shiftId, runId } = await started()
    expect(await workspaceReserved(db, itemOf(shiftId).workspace!)).toBe(true)
    await dispatcher.stop(shiftId)
    expect(phase(shiftId)).toBe('stopped')
    expect(codex.callsOf('interrupt').map((c) => c.runId)).toEqual([runId])
    expect(swept).toHaveLength(1)
    expect(attemptEnded(runId)).toBe(true)
    expect(await workspaceReserved(db, itemOf(shiftId).workspace!)).toBe(false)
    expect(getShift(db, shiftId, clock)!.state).toBe('past')
    await expect(shiftReporter(db, () => {})(runId, capabilityOf(runId), 'checkpoint', { note: 'late' })!).rejects.toThrow('ended')
    // Its turn ending afterwards changes nothing: once the end is recorded, and the dispatcher told of it as the
    // supervisor's hook tells it (whatever the run's status now), its work for the item is done with nothing checked.
    finish(runId)
    await waitUntil(() => expect(listEventsForRun(db, runId).at(-1)?.type).toBe('turn.completed'))
    dispatcher.turnEnded(getRun(db, runId)!)
    await dispatcher.drain(itemOf(shiftId).id)
    expect(phase(shiftId)).toBe('stopped')
    expect(verifyCalls).toHaveLength(0)
    expect(swept).toHaveLength(1)
  })

  it('a stop that lands while its worker starts stops the worker once it exists: its attempt ends, its turn is stopped and swept', async () => {
    const { shiftId, itemId, open } = await startHeld()
    await dispatcher.stop(shiftId)
    expect(phase(shiftId)).toBe('stopped')
    open()
    await dispatcher.drain(itemId)
    const runId = itemOf(shiftId).runId!
    expect(codex.callsOf('start')).toHaveLength(1)
    expect(codex.callsOf('interrupt').map((c) => c.runId)).toEqual([runId])
    expect(attemptEnded(runId)).toBe(true)
    expect(swept.map((s) => s.root)).toEqual([join(workspacesDir(), itemId)])
    expect(phase(shiftId)).toBe('stopped')
    expect(await workspaceReserved(db, itemOf(shiftId).workspace!)).toBe(false)
    await expect(shiftReporter(db, () => {})(runId, capabilityOf(runId), 'checkpoint', { note: 'unattended' })!).rejects.toThrow('ended')
  })

  it('a takeover that lands while its worker starts stops its first turn once it exists, for the engineer to drive', async () => {
    const { shiftId, itemId, open } = await startHeld()
    expect(await dispatcher.takeOver(itemId)).toBe(true)
    open()
    await dispatcher.drain(itemId)
    const runId = itemOf(shiftId).runId!
    expect(codex.callsOf('interrupt').map((c) => c.runId)).toEqual([runId])
    expect(attemptEnded(runId)).toBe(true)
    expect(phase(shiftId)).toBe('taken_over')
  })

  it('reconciling while a worker starts (a wake from sleep) leaves the start alone: it is not a worker that never started', async () => {
    const { shiftId, itemId, open } = await startHeld()
    const reconciled = dispatcher.reconcile()
    open()
    await reconciled
    await dispatcher.drain(itemId)
    expect(phase(shiftId)).toBe('running')
    expect(codex.callsOf('interrupt')).toHaveLength(0)
    expect(attemptEnded(itemOf(shiftId).runId!)).toBe(false)
  })

  it('a result sent back for rework keeps its workspace held until it is taken over to do the rework', async () => {
    const { shiftId, runId } = await started()
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('ready'))
    dispatcher.review(itemOf(shiftId).id, 'rework')
    expect(canTakeOver(itemOf(shiftId))).toBe(true)
    expect(await workspaceReserved(db, itemOf(shiftId).workspace!)).toBe(true)
    expect(await dispatcher.takeOver(itemOf(shiftId).id)).toBe(true)
    expect(phase(shiftId)).toBe('taken_over')
    expect(await workspaceReserved(db, itemOf(shiftId).workspace!)).toBe(false)
  })

  it('a shift that has not started is stopped without starting anything', async () => {
    const shift = await dispatcher.confirm(draft({ startsAt: clock + 60_000, stopStartingAt: clock + 120_000 }))
    expect(phase(shift.id)).toBe('queued')
    await dispatcher.stop(shift.id)
    expect(phase(shift.id)).toBe('stopped')
    expect(codex.callsOf('start')).toHaveLength(0)
  })

  it('a manual message takes the worker over: dispatch and reports end, its fence stays, its workspace is released', async () => {
    const { shiftId, runId } = await started()
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('ready'))
    expect(await workspaceReserved(db, itemOf(shiftId).workspace!)).toBe(true)
    const cap = capabilityOf(runId)
    await supervisor.continueRun(runId, { text: 'Show me the diff', images: [] })
    expect(phase(shiftId)).toBe('taken_over')
    expect(await workspaceReserved(db, itemOf(shiftId).workspace!)).toBe(false)
    expect(codex.callsOf('send').at(-1)!.text).toBe('Show me the diff')
    // Its fence stays: the resume carries the worker's own.
    expect(codex.callsOf('resume').at(-1)!.cfg.contained).toEqual(startCfg().contained)
    await expect(shiftReporter(db, () => {})(runId, cap, 'checkpoint', { note: 'still here' })!).rejects.toThrow('ended')
    finish(runId)
    // Its turn ends with nothing for Orbit to check: the engineer drives it now.
    await waitUntil(() => expect(getRun(db, runId)!.status).toBe('idle'))
    expect(verifyCalls).toHaveLength(1)
    expect(phase(shiftId)).toBe('taken_over')
  })

  it('a manual message mid-turn stops the worker turn before it goes in', async () => {
    const { shiftId, runId } = await started()
    await supervisor.continueRun(runId, { text: 'Hold on, use the v2 API', images: [] })
    expect(phase(shiftId)).toBe('taken_over')
    expect(attemptEnded(runId)).toBe(true)
    expect(codex.callsOf('interrupt').map((c) => c.runId)).toEqual([runId])
    expect(swept).toEqual([{ root: join(workspacesDir(), itemOf(shiftId).id), scratch: startCfg().contained!.scratch }])
    expect(codex.callsOf('send').at(-1)!.text).toBe('Hold on, use the v2 API')
  })

  it('a turn cut off (a lost process) sweeps what the worker left running, then interrupts the item', async () => {
    const { shiftId, runId } = await started()
    codex.emit(runId, { type: 'run.failed', message: 'codex app-server exited' })
    await waitUntil(() => expect(phase(shiftId)).toBe('interrupted'))
    expect(swept).toEqual([{ root: join(workspacesDir(), itemOf(shiftId).id), scratch: startCfg().contained!.scratch }])
    expect(verifyCalls).toHaveLength(0)
    expect(attemptEnded(runId)).toBe(true)
  })

  it('a window that closes before the start interrupts the queued item', async () => {
    const shift = await dispatcher.confirm(draft({ startsAt: clock + 60_000, stopStartingAt: clock + 120_000 }))
    clock += 180_000
    await dispatcher.tick()
    expect(phase(shift.id)).toBe('interrupted')
    expect(itemOf(shift.id).phaseDetail).toBe('The window closed before it started')
    expect(codex.callsOf('start')).toHaveLength(0)
  })

  it('a start that comes due starts then', async () => {
    const shift = await dispatcher.confirm(draft({ startsAt: clock + 60_000, stopStartingAt: clock + 3_600_000 }))
    await dispatcher.tick()
    expect(codex.callsOf('start')).toHaveLength(0)
    clock += 61_000
    await dispatcher.tick()
    await waitUntil(() => expect(phase(shift.id)).toBe('running'))
  })

  it('reconciling after a restart checks again a result whose check was cut off, holding the Mac awake for it', async () => {
    const { shiftId, runId } = await started()
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('ready'))
    expect(holds).toBe(0)
    moveItem(db, itemOf(shiftId).id, ['ready'], 'checking')
    db.prepare('UPDATE shifts SET finished_at = NULL').run()
    db.prepare('UPDATE shift_attempts SET ended_at = NULL').run()
    // The relaunch found the temp folder cleared: the worker's scratch folder is gone, and the check runs anyway.
    rmSync(startCfg().contained!.scratch, { recursive: true, force: true })
    await dispatcher.reconcile()
    await waitUntil(() => expect(phase(shiftId)).toBe('ready'))
    expect(verifyCalls).toHaveLength(2)
    // A keep-awake shift's check after a launch is held awake as one in the shift is, then let go.
    expect(holdsAtCheck).toEqual([1, 1])
    expect(scratchAtCheck).toEqual([true, true])
    expect(holds).toBe(0)
  })

  it('each check gets a fresh scratch folder of its own, removed after; the worker keeps its own', async () => {
    const { shiftId, runId } = await started()
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('ready'))
    const scratch = verifyCalls[0]!.fence.scratch
    expect(dirname(scratch)).toBe(realpathSync(tmpdir()))
    expect(basename(scratch)).toMatch(/^orbit-shift-check-/)
    expect(scratch).not.toBe(startCfg().contained!.scratch)
    expect(scratchAtCheck).toEqual([true])
    expect(existsSync(scratch)).toBe(false)
    expect(existsSync(startCfg().contained!.scratch)).toBe(true)
    expect(verifyCalls[0]!.fence.denied).toEqual(['/denied'])
  })

  it('refuses a folder that is not in a Git repository, saving nothing', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'orbit-shift-plain-'))
    try {
      await expect(dispatcher.confirm(draft({ folder: plain }))).rejects.toThrow('Needs setup: The folder must be in a Git repository with at least one commit')
      // The bare reason: the sheet puts "Needs setup" before it.
      expect(await dispatcher.readiness(plain)).toEqual({ reason: 'The folder must be in a Git repository with at least one commit', uncommitted: [] })
      expect(shiftCount()).toBe(0)
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
  })

  it('reports uncommitted changes the workspace will not carry', async () => {
    writeFileSync(join(repo, 'value.txt'), 'edited\n')
    mkdirSync(join(repo, 'new'))
    writeFileSync(join(repo, 'new', 'file.txt'), 'x\n')
    expect(await dispatcher.readiness(repo)).toEqual({ reason: null, uncommitted: ['value.txt', 'new/file.txt'] })
  })

  it('refuses a draft the sheet refuses, in the same words, and a folder that is not absolute, saving nothing', async () => {
    // Each rule is the shared shiftDraftProblem's (tests/shared/shifts.test.ts); here only that confirm applies them.
    const escaping = draft({ brief: { ...draft().brief, pinned: ['src/../../x'] } })
    expect(shiftDraftProblem(escaping, clock)).toBe('A pinned path must be inside the project: src/../../x')
    await expect(dispatcher.confirm(escaping)).rejects.toThrow(shiftDraftProblem(escaping, clock)!)
    await expect(dispatcher.confirm(draft({ folder: 'relative/repo' }))).rejects.toThrow('The folder must be an absolute path: relative/repo')
    expect(shiftCount()).toBe(0)
  })

  it('refuses a folder the last commit does not have (untracked or ignored), saving nothing; a committed subfolder is ready', async () => {
    const notInHead = 'The folder is not in the last commit, so the workspace would not have it: commit it first'
    mkdirSync(join(repo, 'scratchpad'))
    writeFileSync(join(repo, 'scratchpad', 'notes.txt'), 'x\n')
    expect(await dispatcher.readiness(join(repo, 'scratchpad'))).toEqual({ reason: notInHead, uncommitted: ['scratchpad/notes.txt'] })
    await expect(dispatcher.confirm(draft({ folder: join(repo, 'scratchpad') }))).rejects.toThrow(`Needs setup: ${notInHead}`)
    writeFileSync(join(repo, '.gitignore'), 'build/\n')
    mkdirSync(join(repo, 'build'))
    writeFileSync(join(repo, 'build', 'out.js'), 'x\n')
    expect((await dispatcher.readiness(join(repo, 'build'))).reason).toBe(notInHead)
    expect(shiftCount()).toBe(0)
    mkdirSync(join(repo, 'pkg'))
    writeFileSync(join(repo, 'pkg', 'index.js'), 'x\n')
    git(repo, 'add', 'pkg')
    git(repo, 'commit', '--quiet', '-m', 'pkg')
    expect((await dispatcher.readiness(join(repo, 'pkg'))).reason).toBeNull()
  })

  it('refuses a project in /tmp, where the worker can write, by its repository or its git folder, saving nothing', async () => {
    const inTmp = 'The project is in /tmp, where a shift worker can write: move it out of /tmp first'
    const tmpRepo = realpathSync(mkdtempSync('/tmp/orbit-shift-tmprepo-'))
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-shift-linked-')))
    try {
      git(tmpRepo, 'init', '--quiet', '-b', 'main')
      writeFileSync(join(tmpRepo, 'a.txt'), 'a\n')
      git(tmpRepo, 'add', '.')
      git(tmpRepo, 'commit', '--quiet', '-m', 'base')
      // macOS resolves /tmp to /private/tmp: either spelling is refused.
      expect(tmpRepo.startsWith('/private/tmp/')).toBe(true)
      expect((await dispatcher.readiness(tmpRepo)).reason).toBe(inTmp)
      expect((await dispatcher.readiness(tmpRepo.replace(/^\/private/, ''))).reason).toBe(inTmp)
      await expect(dispatcher.confirm(draft({ folder: tmpRepo }))).rejects.toThrow(`Needs setup: ${inTmp}`)
      // A linked worktree outside /tmp of a repository in it: the shared git folder the worker could write is in /tmp.
      const linked = join(outside, 'work')
      git(tmpRepo, 'worktree', 'add', '--quiet', '--detach', linked)
      expect((await dispatcher.readiness(linked)).reason).toBe(inTmp)
      await expect(dispatcher.confirm(draft({ folder: linked }))).rejects.toThrow(`Needs setup: ${inTmp}`)
      expect(shiftCount()).toBe(0)
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it("keeps the agent CLIs' homes, Orbit's data root and the key stores from a worker, wherever its environment moves them", () => {
    const denied = deniedPaths('/Users/someone', { CODEX_HOME: '/elsewhere/codex', CLAUDE_CONFIG_DIR: '/elsewhere/claude' })
    for (const path of [
      orbitHome(),
      '/elsewhere/codex',
      '/Users/someone/.codex',
      '/elsewhere/claude',
      '/Users/someone/.claude',
      '/Users/someone/.gemini',
      '/Users/someone/.ssh',
      '/Users/someone/Library/Keychains',
    ]) {
      expect(denied).toContain(path)
    }
  })

  it('workspaces start from the commit confirmed with the brief, not the folder head at the start', async () => {
    const confirmed = git(repo, 'rev-parse', 'HEAD')
    const shift = await dispatcher.confirm(draft({ startsAt: clock + 60_000 }))
    expect(itemOf(shift.id).baseCommit).toBe(confirmed)
    // The engineer moves on before it starts.
    writeFileSync(join(repo, 'value.txt'), 'newer\n')
    git(repo, 'commit', '--quiet', '-am', 'later')
    expect(git(repo, 'rev-parse', 'HEAD')).not.toBe(confirmed)
    clock += 61_000
    await dispatcher.tick()
    await waitUntil(() => expect(itemOf(shift.id).runId).not.toBeNull())
    const item = itemOf(shift.id)
    expect(item.baseCommit).toBe(confirmed)
    expect(git(item.workspace!, 'rev-parse', 'HEAD')).toBe(confirmed)
    expect(readFileSync(join(item.workspace!, 'value.txt'), 'utf8')).toBe('old\n')
  })

  it('a due start waits, saying why, while Orbit may not open its folder on its own, and starts once it may', async () => {
    setBackgroundAccess((path) => !path.startsWith(repo))
    const shift = await dispatcher.confirm(draft())
    await dispatcher.tick()
    expect(itemOf(shift.id)).toMatchObject({ phase: 'queued', phaseDetail: 'Waiting for macOS to let Orbit into its folder: open a session there once while you are here' })
    expect(startsAsked).toBe(0)
    // Held, it holds no worker slot and keeps the Mac awake for nothing.
    expect(holds).toBe(0)
    const told = changes
    await dispatcher.tick()
    expect(changes).toBe(told)
    setBackgroundAccess(() => true)
    await dispatcher.tick()
    await waitUntil(() => expect(itemOf(shift.id).runId).not.toBeNull())
    expect(phase(shift.id)).toBe('running')
  })

  it("a confirm records the folders it read, and a start waits on its repository's git folder too, wherever that is", async () => {
    // A linked worktree Orbit may open, of a repository in a guarded folder it may not yet: making the workspace reads that
    // repository's git folder, so the start waits on it as on the folder itself.
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-shift-linked-')))
    try {
      const linked = join(outside, 'work')
      git(repo, 'worktree', 'add', '--quiet', '--detach', linked)
      // The folder itself is outside the guarded one; only its repository's git folder is in it.
      setBackgroundAccess((path) => !path.startsWith(repo))
      const shift = await dispatcher.confirm(draft({ folder: linked }))
      // The confirm is the engineer's own action: what it read is checked for a grant there and then.
      expect(reached).toEqual([linked, join(repo, '.git')])
      await dispatcher.tick()
      expect(itemOf(shift.id)).toMatchObject({ phase: 'queued', phaseDetail: 'Waiting for macOS to let Orbit into its folder: open a session there once while you are here' })
      expect(startsAsked).toBe(0)
      setBackgroundAccess(() => true)
      await dispatcher.tick()
      await waitUntil(() => expect(itemOf(shift.id).runId).not.toBeNull())
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('a start waits on the object store its repository borrows (a shared clone), read as the folder stands at the start', async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-shift-shared-')))
    try {
      const clone = join(outside, 'clone')
      git(outside, 'clone', '--quiet', '--shared', repo, clone)
      // The clone and its git folder are outside the guarded folder; only the objects it borrows are in it.
      setBackgroundAccess((path) => !path.startsWith(repo))
      const shift = await dispatcher.confirm(draft({ folder: clone }))
      expect(reached).toEqual([clone, join(clone, '.git')])
      await dispatcher.tick()
      expect(itemOf(shift.id)).toMatchObject({ phase: 'queued', phaseDetail: 'Waiting for macOS to let Orbit into its folder: open a session there once while you are here' })
      expect(startsAsked).toBe(0)
      setBackgroundAccess(() => true)
      await dispatcher.tick()
      await waitUntil(() => expect(itemOf(shift.id).runId).not.toBeNull())
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('refuses a project whose committed files pass through a filter its config names, saving nothing; an unused filter is no reason', async () => {
    git(repo, 'config', 'filter.strip.clean', 'cat')
    expect((await dispatcher.readiness(repo)).reason).toBeNull()
    // Attributes only in the folder are not the commit's: the workspace is made from the commit.
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=strip\n')
    expect((await dispatcher.readiness(repo)).reason).toBeNull()
    git(repo, 'add', '.gitattributes')
    git(repo, 'commit', '--quiet', '-m', 'filter the text')
    const filtered = "Git passes some of the project's files through a filter (Git LFS, say), which a shift cannot check yet: value.txt"
    expect(await dispatcher.readiness(repo)).toEqual({ reason: filtered, uncommitted: [] })
    await expect(dispatcher.confirm(draft())).rejects.toThrow(`Needs setup: ${filtered}`)
    expect(shiftCount()).toBe(0)
  })

  it('a start still waiting for access when its window closes is interrupted, saying why it never started', async () => {
    setBackgroundAccess((path) => !path.startsWith(repo))
    const shift = await dispatcher.confirm(draft())
    await dispatcher.tick()
    clock += 2 * 3_600_000
    await dispatcher.tick()
    expect(itemOf(shift.id)).toMatchObject({ phase: 'interrupted', phaseDetail: 'Waiting for macOS to let Orbit into its folder: open a session there once while you are here' })
    expect(getShift(db, shift.id, clock)!.state).toBe('past')
    expect(startsAsked).toBe(0)
  })

  it('a worker whose start goes on past the cutoff is stopped once it exists: interrupted, its attempt ended, the Mac let sleep, the shift finished', async () => {
    const { shiftId, itemId, open } = await startHeld()
    clock += 2 * 3_600_000
    open()
    await dispatcher.drain(itemId)
    const runId = itemOf(shiftId).runId!
    await waitUntil(() => expect(codex.callsOf('interrupt').map((c) => c.runId)).toEqual([runId]))
    await waitUntil(() => expect(phase(shiftId)).toBe('interrupted'))
    expect(verifyCalls).toHaveLength(0)
    expect(attemptEnded(runId)).toBe(true)
    await waitUntil(() => expect(getShift(db, shiftId, clock)!.state).toBe('past'))
    expect(holds).toBe(0)
  })

  it('a scheduled shift starts when its time comes and its worker is stopped at the cutoff, on its own timer', async () => {
    const shift = await dispatcher.confirm(draft({ startsAt: clock + 100, stopStartingAt: clock + 300 }))
    expect(phase(shift.id)).toBe('queued')
    // The clock reaches the start; the timer armed at confirm fires on its own (no tick here).
    clock += 100
    await waitUntil(() => expect(itemOf(shift.id).runId).not.toBeNull())
    const runId = itemOf(shift.id).runId!
    await waitUntil(() => expect(codex.callsOf('start')).toHaveLength(1))
    clock += 200
    await waitUntil(() => expect(codex.callsOf('interrupt').map((c) => c.runId)).toEqual([runId]))
    await waitUntil(() => expect(phase(shift.id)).toBe('interrupted'))
  })

  it('a shift that does not keep the Mac awake holds nothing while its worker runs', async () => {
    const { shiftId } = await started({ keepAwake: false })
    expect(phase(shiftId)).toBe('running')
    expect(holds).toBe(0)
  })

  it('quitting lets go of the hold a working keep-awake shift took', async () => {
    const { shiftId } = await started()
    expect(holds).toBe(1)
    dispatcher.close()
    expect(holds).toBe(0)
    expect(phase(shiftId)).toBe('running')
  })

  it('with one worker slot a second shift waits, then starts once the first settles', async () => {
    const first = await started()
    const second = await dispatcher.confirm(draft({ title: 'Second' }))
    await dispatcher.tick()
    expect(phase(second.id)).toBe('queued')
    expect(startsAsked).toBe(1)
    finish(first.runId)
    await waitUntil(() => expect(phase(first.shiftId)).toBe('ready'))
    await waitUntil(() => expect(itemOf(second.id).runId).not.toBeNull())
    expect(phase(second.id)).toBe('running')
    expect(codex.callsOf('start')).toHaveLength(2)
  })

  it('a failed check after the cutoff hands back its evidence, with no repair', async () => {
    const { shiftId, runId } = await started()
    verdicts.push(verdict({ result: 'failed', exitCode: 1, snapshotCommit: null }))
    clock += 2 * 3_600_000
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('check_failed'))
    expect(itemOf(shiftId).repairs).toBe(0)
    expect(sendsAsked).toBe(0)
    expect(attemptEnded(runId)).toBe(true)
  })

  it('a check that cannot read the result hands it back partial and ends its attempt', async () => {
    const { shiftId, runId } = await started()
    verifyError = new Error('git read-tree failed')
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('partial'))
    expect(itemOf(shiftId).phaseDetail).toBe('The result could not be checked: git read-tree failed')
    expect(attemptEnded(runId)).toBe(true)
  })

  it('a stop while the check waits on its sweep runs no check', async () => {
    const { shiftId, runId } = await started()
    let open!: () => void
    sweepGate = new Promise((resolve) => (open = resolve))
    finish(runId)
    await waitUntil(() => expect(swept).toHaveLength(1))
    expect(phase(shiftId)).toBe('checking')
    const stopping = dispatcher.stop(shiftId)
    open()
    await stopping
    await dispatcher.drain(itemOf(shiftId).id)
    expect(phase(shiftId)).toBe('stopped')
    expect(verifyCalls).toHaveLength(0)
  })

  it('a quit while the check waits on its sweep runs no check; the next launch checks it', async () => {
    const { shiftId, runId } = await started()
    let open!: () => void
    sweepGate = new Promise((resolve) => (open = resolve))
    finish(runId)
    await waitUntil(() => expect(swept).toHaveLength(1))
    dispatcher.close()
    open()
    await dispatcher.drain(itemOf(shiftId).id)
    expect(verifyCalls).toHaveLength(0)
    // Left checking, for the next launch to check again.
    expect(phase(shiftId)).toBe('checking')
  })

  it('a reconcile while the check waits on its sweep leaves that check alone: one check, not two', async () => {
    const { shiftId, runId } = await started()
    let open!: () => void
    sweepGate = new Promise((resolve) => (open = resolve))
    finish(runId)
    await waitUntil(() => expect(swept).toHaveLength(1))
    const reconciled = dispatcher.reconcile()
    open()
    await reconciled
    await waitUntil(() => expect(phase(shiftId)).toBe('ready'))
    await dispatcher.drain(itemOf(shiftId).id)
    expect(verifyCalls).toHaveLength(1)
    expect(phase(shiftId)).toBe('ready')
  })

  it('a stop that lands while a repair is on its way to an idle worker keeps the repair from it', async () => {
    const { shiftId, runId } = await started()
    // An effort change under way holds the repair inside the supervisor, sent but not landed, its run still idle.
    let release!: () => void
    codex.setEffort = () => new Promise<void>((resolve) => (release = resolve))
    void supervisor.setEffort(runId, 'high').catch(() => {})
    verdicts.push(verdict({ result: 'failed', exitCode: 1, snapshotCommit: null }))
    finish(runId)
    await waitUntil(() => expect(sendsAsked).toBe(1))
    expect(getRun(db, runId)!.status).toBe('idle')
    await dispatcher.stop(shiftId)
    release()
    await dispatcher.drain(itemOf(shiftId).id)
    expect(phase(shiftId)).toBe('stopped')
    expect(codex.callsOf('send')).toHaveLength(0)
    expect(codex.callsOf('interrupt').map((c) => c.runId)).toEqual([runId])
  })

  it('a stop that lands while a repair reads its check log sends no repair', async () => {
    const { shiftId, runId } = await started()
    // A log that reads only once written: the repair waits there until the stop is done.
    const log = join(home, 'check.fifo')
    execFileSync('mkfifo', [log])
    verdicts.push(verdict({ result: 'failed', exitCode: 1, snapshotCommit: null, logPath: log }))
    finish(runId)
    await waitUntil(() => expect(itemOf(shiftId)).toMatchObject({ phase: 'running', repairs: 1 }))
    await dispatcher.stop(shiftId)
    await writeFile(log, 'cmp: value.txt differs\n')
    await dispatcher.drain(itemOf(shiftId).id)
    expect(phase(shiftId)).toBe('stopped')
    expect(sendsAsked).toBe(0)
    expect(codex.callsOf('send')).toHaveLength(0)
  })

  it('a reconcile that read a worker idle while its repair was on its way leaves the resumed turn running', async () => {
    const { shiftId, runId } = await started()
    let release!: () => void
    codex.setEffort = () => new Promise<void>((resolve) => (release = resolve))
    void supervisor.setEffort(runId, 'high').catch(() => {})
    verdicts.push(verdict({ result: 'failed', exitCode: 1, snapshotCommit: null }))
    finish(runId)
    await waitUntil(() => expect(sendsAsked).toBe(1))
    expect(getRun(db, runId)!.status).toBe('idle')
    // It reads the item running on an idle run, and queues a look behind the repair, which then lands.
    const reconciled = dispatcher.reconcile()
    release()
    await reconciled
    await waitUntil(() => expect(codex.callsOf('send')).toHaveLength(1))
    expect(getRun(db, runId)!.status).toBe('running')
    expect(itemOf(shiftId)).toMatchObject({ phase: 'running', repairs: 1 })
    expect(codex.callsOf('interrupt')).toHaveLength(0)
    expect(attemptEnded(runId)).toBe(false)
  })

  it('a worker held on two decisions resumes with both answers, and a later hold carries only its own', async () => {
    const { shiftId, runId } = await started()
    const report = shiftReporter(db, () => {})
    await report(runId, capabilityOf(runId), ASK_TOOL, { question: 'Include archived customers?', recommended: 'No', consequence: 'C' })
    await report(runId, capabilityOf(runId), ASK_TOOL, { question: 'Keep the old column?', recommended: 'Yes', consequence: 'C' })
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('needs_decision'))
    const [first, second] = itemOf(shiftId).decisions
    await dispatcher.answer(first!.id, 'No')
    expect(phase(shiftId)).toBe('needs_decision')
    expect(sendsAsked).toBe(0)
    await dispatcher.answer(second!.id, 'Yes, for now')
    expect(phase(shiftId)).toBe('running')
    expect(codex.callsOf('send').at(-1)!.text).toBe(
      'The engineer answered your questions:\n- "Include archived customers?": No\n- "Keep the old column?": Yes, for now\n\nContinue the shift.',
    )
    clock += 1000
    await report(runId, capabilityOf(runId), ASK_TOOL, { question: 'Rename the export?', recommended: 'No', consequence: 'C' })
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('needs_decision'))
    clock += 1000
    await dispatcher.answer(itemOf(shiftId).decisions[2]!.id, 'Keep the name')
    expect(codex.callsOf('send').at(-1)!.text).toBe('The engineer answered your question "Rename the export?": Keep the name\n\nContinue the shift.')
  })

  it('an answer with no worker slot free waits, answered, and resumes before queued work once a slot frees', async () => {
    const held = await started({ title: 'Held' })
    await ask(held.runId)
    finish(held.runId)
    await waitUntil(() => expect(phase(held.shiftId)).toBe('needs_decision'))
    // Another shift's worker takes the slot the decision freed, and a third waits behind it.
    const busy = await dispatcher.confirm(draft({ title: 'Busy' }))
    await waitUntil(() => expect(itemOf(busy.id).runId).not.toBeNull())
    const queued = await dispatcher.confirm(draft({ title: 'Queued' }))
    await dispatcher.tick()
    expect(phase(queued.id)).toBe('queued')
    await dispatcher.answer(itemOf(held.shiftId).decisions[0]!.id, 'A')
    expect(itemOf(held.shiftId).phase).toBe('needs_decision')
    expect(itemLabel(itemOf(held.shiftId))).toBe('Answered')
    expect(sendsAsked).toBe(0)
    // Its shift stays open in its window, so the resume still comes.
    expect(getShift(db, held.shiftId, clock)!.state).toBe('active')
    finish(itemOf(busy.id).runId!)
    await waitUntil(() => expect(phase(busy.id)).toBe('ready'))
    await waitUntil(() => expect(phase(held.shiftId)).toBe('running'))
    expect(codex.callsOf('send').at(-1)!.text).toBe('The engineer answered your question "Q?": A\n\nContinue the shift.')
    expect(phase(queued.id)).toBe('queued')
    expect(startsAsked).toBe(2)
  })

  it('an answered worker still waiting for a slot when the window closes is handed back partial', async () => {
    const held = await started({ title: 'Held' })
    await ask(held.runId)
    finish(held.runId)
    await waitUntil(() => expect(phase(held.shiftId)).toBe('needs_decision'))
    const busy = await dispatcher.confirm(draft({ title: 'Busy' }))
    await waitUntil(() => expect(itemOf(busy.id).runId).not.toBeNull())
    await dispatcher.answer(itemOf(held.shiftId).decisions[0]!.id, 'A')
    clock += 2 * 3_600_000
    await dispatcher.tick()
    expect(itemOf(held.shiftId)).toMatchObject({
      phase: 'partial',
      phaseDetail: 'Answered, but no worker was free before the shift stopped starting work: take over to continue',
    })
    expect(attemptEnded(held.runId)).toBe(true)
    expect(sendsAsked).toBe(0)
    expect(getShift(db, held.shiftId, clock)!.state).toBe('past')
  })

  it('a resume Orbit is refused hands the item back interrupted and ends its attempt', async () => {
    const { shiftId, runId } = await started()
    await ask(runId)
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('needs_decision'))
    sendRefusal = new Error('Another app holds the session')
    await dispatcher.answer(itemOf(shiftId).decisions[0]!.id, 'A')
    expect(itemOf(shiftId)).toMatchObject({ phase: 'interrupted', phaseDetail: 'Could not resume: Another app holds the session' })
    expect(attemptEnded(runId)).toBe(true)
    await waitUntil(() => expect(getShift(db, shiftId, clock)!.state).toBe('past'))
    expect(holds).toBe(0)
  })

  it('a repair Orbit is refused hands back the evidence and ends its attempt', async () => {
    const { shiftId, runId } = await started()
    sendRefusal = new Error('Another app holds the session')
    verdicts.push(verdict({ result: 'failed', exitCode: 1, snapshotCommit: null }))
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('check_failed'))
    expect(itemOf(shiftId)).toMatchObject({ phaseDetail: 'The repair could not be sent: Another app holds the session', repairs: 1 })
    expect(attemptEnded(runId)).toBe(true)
  })

  it('a resume whose send fails interrupts the item and ends its attempt, with nothing checked', async () => {
    const { shiftId, runId } = await started()
    await ask(runId)
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('needs_decision'))
    codex.sendError = new Error('codex app-server exited')
    await dispatcher.answer(itemOf(shiftId).decisions[0]!.id, 'A')
    await waitUntil(() => expect(phase(shiftId)).toBe('interrupted'))
    expect(itemOf(shiftId).phaseDetail).toBe('codex app-server exited')
    expect(attemptEnded(runId)).toBe(true)
    expect(verifyCalls).toHaveLength(0)
    await waitUntil(() => expect(getShift(db, shiftId, clock)!.state).toBe('past'))
  })

  it('a repair whose send fails interrupts the item, ends its attempt, and the next item starts', async () => {
    const { shiftId, runId } = await started()
    const next = await dispatcher.confirm(draft({ title: 'Next' }))
    codex.sendError = new Error('codex app-server exited')
    verdicts.push(verdict({ result: 'failed', exitCode: 1, snapshotCommit: null }))
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('interrupted'))
    expect(itemOf(shiftId)).toMatchObject({ phaseDetail: 'codex app-server exited', repairs: 1 })
    expect(attemptEnded(runId)).toBe(true)
    await waitUntil(() => expect(itemOf(next.id).runId).not.toBeNull())
  })

  describe('a worker that cannot start is interrupted saying why, its attempt ended, and the next item starts', () => {
    /** Two shifts due a moment apart, so the first is the one that starts first; `spoil` breaks the first before it starts. */
    async function firstFails(spoil: (itemId: string) => void, why: string): Promise<void> {
      const first = await dispatcher.confirm(draft({ title: 'First', startsAt: clock + 60_000 }))
      const second = await dispatcher.confirm(draft({ title: 'Second', startsAt: clock + 60_001 }))
      const firstItem = itemOf(first.id).id
      spoil(firstItem)
      clock += 61_000
      await dispatcher.tick()
      await waitUntil(() => expect(itemOf(second.id).runId).not.toBeNull())
      expect(itemOf(first.id)).toMatchObject({ phase: 'interrupted', runId: null })
      expect(itemOf(first.id).phaseDetail).toContain(`Could not start its worker: ${why}`)
      expect(openAttemptsOf(firstItem)).toBe(0)
      expect(phase(second.id)).toBe('running')
    }

    it('its scratch folder would be in /tmp, where a worker can write (the temp folder set there), so nothing is made', async () => {
      vi.stubEnv('TMPDIR', '/tmp')
      const shift = await dispatcher.confirm(draft({ startsAt: clock + 60_000 }))
      clock += 61_000
      await dispatcher.tick()
      await waitUntil(() => expect(phase(shift.id)).toBe('interrupted'))
      expect(itemOf(shift.id).phaseDetail).toBe(`Could not start its worker: ${TEMP_UNUSABLE}`)
      expect(itemOf(shift.id).workspace).toBeNull()
      expect((db.prepare('SELECT count(*) AS n FROM shift_attempts').get() as { n: number }).n).toBe(0)
      expect(codex.callsOf('start')).toHaveLength(0)
    })

    it('its start refused', async () => {
      await firstFails(() => (startRefusal = new Error('codex is not installed')), 'codex is not installed')
      // It got as far as its attempt, which ended.
      expect((db.prepare('SELECT count(*) AS n FROM shift_attempts WHERE ended_at IS NOT NULL').get() as { n: number }).n).toBe(1)
    })

    it('its workspace not made', async () => {
      // Its branch name already taken: git refuses the worktree.
      await firstFails((itemId) => git(repo, 'branch', `orbit/shift-${itemId.slice(0, 8)}`), 'git worktree failed')
    })

    it('its confirmed commit gone from the repository', async () => {
      await firstFails(
        (itemId) => db.prepare('UPDATE shift_items SET base_commit = ? WHERE id = ?').run('f'.repeat(40), itemId),
        'The repository no longer has the folder at the commit confirmed with the shift',
      )
    })

    it('its project moved into /tmp since the confirm, where the worker could write it', async () => {
      const tmpRepo = realpathSync(mkdtempSync('/tmp/orbit-shift-moved-'))
      try {
        git(tmpRepo, 'init', '--quiet', '-b', 'main')
        writeFileSync(join(tmpRepo, 'a.txt'), 'a\n')
        git(tmpRepo, 'add', '.')
        git(tmpRepo, 'commit', '--quiet', '-m', 'base')
        const base = git(tmpRepo, 'rev-parse', 'HEAD')
        await firstFails(
          (itemId) => db.prepare('UPDATE shift_items SET source_folder = ?, base_commit = ? WHERE id = ?').run(tmpRepo, base, itemId),
          'The project is in /tmp, where a shift worker can write: move it out of /tmp first',
        )
      } finally {
        rmSync(tmpRepo, { recursive: true, force: true })
      }
    })

    it('its folder not in the commit confirmed with the brief, though in the head now', async () => {
      // Committed after the confirm: the head has it, the confirmed commit the workspace is made from does not.
      mkdirSync(join(repo, 'later'))
      await firstFails((itemId) => {
        writeFileSync(join(repo, 'later', 'x.txt'), 'x\n')
        git(repo, 'add', 'later')
        git(repo, 'commit', '--quiet', '-m', 'later')
        db.prepare('UPDATE shift_items SET source_folder = ? WHERE id = ?').run(join(repo, 'later'), itemId)
      }, 'The repository no longer has the folder at the commit confirmed with the shift')
    })

    it('its folder no longer in a repository', async () => {
      const gone = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-shift-gone-')))
      try {
        git(gone, 'init', '--quiet', '-b', 'main')
        writeFileSync(join(gone, 'a.txt'), 'a\n')
        git(gone, 'add', '.')
        git(gone, 'commit', '--quiet', '-m', 'base')
        await firstFails((itemId) => {
          db.prepare('UPDATE shift_items SET source_folder = ? WHERE id = ?').run(gone, itemId)
          rmSync(join(gone, '.git'), { recursive: true, force: true })
        }, 'The folder is no longer in a Git repository with a commit')
      } finally {
        rmSync(gone, { recursive: true, force: true })
      }
    })
  })

  it('reconciling a worker that never started (a quit before its run was written) interrupts it, ends its attempt, and starts the next', async () => {
    const quit = await dispatcher.confirm(draft({ title: 'Quit', startsAt: clock + 60_000 }))
    const next = await dispatcher.confirm(draft({ title: 'Next', startsAt: clock + 60_001 }))
    const itemId = itemOf(quit.id).id
    // What a start writes before its run, and nothing after.
    moveItem(db, itemId, ['queued'], 'running', 'Starting')
    createAttempt(db, { itemId, briefRevision: 1, capability: 'c'.repeat(43), scratch: join(home, 'never-scratch') })
    clock += 61_000
    await dispatcher.reconcile()
    expect(itemOf(quit.id)).toMatchObject({ phase: 'interrupted', phaseDetail: 'Its worker never started' })
    expect(openAttemptsOf(itemId)).toBe(0)
    await waitUntil(() => expect(itemOf(next.id).runId).not.toBeNull())
  })

  it('reconciling a stop a quit cut off during its interrupt stops the worker again and finishes the shift', async () => {
    const { shiftId, runId } = await started()
    // What a stop writes before it awaits the worker's interrupt, and nothing after.
    cancelShift(db, shiftId, clock)
    moveItem(db, itemOf(shiftId).id, ['running'], 'stopped', 'Stopped by the engineer')
    expect(getRun(db, runId)!.status).toBe('running')
    await dispatcher.reconcile()
    expect(codex.callsOf('interrupt').map((c) => c.runId)).toEqual([runId])
    expect(attemptEnded(runId)).toBe(true)
    expect(swept).toHaveLength(1)
    expect(await workspaceReserved(db, itemOf(shiftId).workspace!)).toBe(false)
    expect(getShift(db, shiftId, clock)!.state).toBe('past')
    expect(phase(shiftId)).toBe('stopped')
  })

  it('reconciling a stop a quit cut off before it reached the item stops that item and finishes the shift', async () => {
    const { shiftId, runId } = await started()
    cancelShift(db, shiftId, clock)
    await dispatcher.reconcile()
    expect(itemOf(shiftId)).toMatchObject({ phase: 'stopped', phaseDetail: 'Stopped by the engineer' })
    expect(codex.callsOf('interrupt').map((c) => c.runId)).toEqual([runId])
    expect(attemptEnded(runId)).toBe(true)
    expect(await workspaceReserved(db, itemOf(shiftId).workspace!)).toBe(false)
    expect(getShift(db, shiftId, clock)!.finishedAt).not.toBeNull()
  })

  it("a reconcile leaves alone a stopped worker's turn the engineer started in it after the stop finished", async () => {
    const { shiftId, runId } = await started()
    await dispatcher.stop(shiftId)
    expect(getShift(db, shiftId, clock)!.finishedAt).not.toBeNull()
    // The engineer replies in the stopped worker's session: their turn now, not the shift's.
    await supervisor.continueRun(runId, { text: 'Carry on from here', images: [] })
    await waitUntil(() => expect(getRun(db, runId)!.status).toBe('running'))
    const interrupts = codex.callsOf('interrupt').length
    const sweeps = swept.length
    await dispatcher.reconcile()
    expect(codex.callsOf('interrupt')).toHaveLength(interrupts)
    expect(swept).toHaveLength(sweeps)
    expect(getRun(db, runId)!.status).toBe('running')
  })

  it('a reconcile while a stop is still under way leaves the stop to finish: its worker is released once', async () => {
    const { shiftId, runId } = await started()
    let open!: () => void
    sweepGate = new Promise((resolve) => (open = resolve))
    const stopping = dispatcher.stop(shiftId)
    await waitUntil(() => expect(swept).toHaveLength(1))
    await dispatcher.reconcile()
    open()
    await stopping
    expect(codex.callsOf('interrupt').map((c) => c.runId)).toEqual([runId])
    expect(swept).toHaveLength(1)
    expect(getShift(db, shiftId, clock)!.finishedAt).not.toBeNull()
  })
})

describe('the supervisor never writes a shift worker it cannot fence', () => {
  it('refuses a shift worker on another provider', async () => {
    await expect(supervisor.startRun('claude', { text: 'x', images: [] }, { folder: repo, execution: 'shift' })).rejects.toThrow(SHIFT_CODEX_ONLY)
    expect((db.prepare('SELECT count(*) AS n FROM runs').get() as { n: number }).n).toBe(0)
  })

  it('refuses one with no contained route, rolling the run back', async () => {
    fenced = false
    await expect(supervisor.startRun('codex', { text: 'x', images: [] }, { folder: repo, execution: 'shift' })).rejects.toThrow(SHIFT_NOT_FENCED)
    expect((db.prepare('SELECT count(*) AS n FROM runs').get() as { n: number }).n).toBe(0)
    expect(codex.callsOf('start')).toHaveLength(0)
  })

  it('refuses to resume a worker whose scratch folder is anywhere but the temp folder, saying why, granting nothing there', async () => {
    const { runId } = await started()
    finish(runId)
    await waitUntil(() => expect(getRun(db, runId)!.status).not.toBe('running'))
    // A scratch folder in /tmp, where a worker or a command it left running could have put a link to anywhere.
    const target = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-shift-target-')))
    const planted = `/tmp/orbit-shift-${randomBytes(6).toString('hex')}`
    symlinkSync(target, planted)
    // The attempt's row stops naming its own scratch folder here, so afterEach would not remove it.
    const own = startCfg().contained!.scratch
    try {
      db.prepare('UPDATE shift_attempts SET scratch = ? WHERE run_id = ?').run(planted, runId)
      await supervisor.continueRun(runId, { text: 'more', images: [] })
      expect(getRun(db, runId)).toMatchObject({ status: 'failed', error: SCRATCH_ELSEWHERE })
      expect(codex.callsOf('resume')).toHaveLength(0)
      expect(codex.callsOf('send')).toHaveLength(0)
      // Kept as it was: a thread Codex still has loaded would keep the old fence whatever a resume says.
      expect(latestScratch(runId)).toBe(planted)
      expect(lstatSync(planted).isSymbolicLink()).toBe(true)
      expect(readdirSync(target)).toEqual([])
    } finally {
      for (const path of [planted, target, own]) rmSync(path, { recursive: true, force: true })
    }
  })

  it('refuses to resume a worker while the temp folder is one a worker writes, or missing, saying why', async () => {
    const { runId } = await started()
    finish(runId)
    await waitUntil(() => expect(getRun(db, runId)!.status).not.toBe('running'))
    vi.stubEnv('TMPDIR', '/tmp')
    await supervisor.continueRun(runId, { text: 'more', images: [] })
    expect(getRun(db, runId)).toMatchObject({ status: 'failed', error: TEMP_UNUSABLE })
    vi.stubEnv('TMPDIR', join(home, 'no-such-temp-folder'))
    await supervisor.continueRun(runId, { text: 'again', images: [] })
    expect(getRun(db, runId)).toMatchObject({ status: 'failed', error: TEMP_UNUSABLE })
    expect(codex.callsOf('resume')).toHaveLength(0)
    expect(codex.callsOf('send')).toHaveLength(0)
  })

  it('a check whose scratch folder would be in /tmp does not run: the result is left unchecked, saying why', async () => {
    const { shiftId, runId } = await started()
    vi.stubEnv('TMPDIR', '/tmp')
    finish(runId)
    await waitUntil(() => expect(phase(shiftId)).toBe('partial'))
    expect(itemOf(shiftId).phaseDetail).toBe(`The result could not be checked: ${TEMP_UNUSABLE}`)
    expect(verifyCalls).toHaveLength(0)
  })

  it('refuses to resume a worker whose fence it cannot give', async () => {
    const { runId } = await started()
    finish(runId)
    await waitUntil(() => expect(getRun(db, runId)!.status).not.toBe('running'))
    fenced = false
    // A send's failure is the run's (as for any send): it fails, saying why, and nothing reached Codex.
    await supervisor.continueRun(runId, { text: 'more', images: [] })
    expect(getRun(db, runId)).toMatchObject({ status: 'failed', error: SHIFT_NOT_FENCED })
    expect(codex.callsOf('resume')).toHaveLength(0)
    expect(codex.callsOf('send')).toHaveLength(0)
  })
})
