// @vitest-environment node
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type DatabaseSync, StatementSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setBackgroundAccess } from '../../../src/main/backgroundAccess'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { sessionToolHandlers } from '../../../src/main/sessionTools/tools'
import { TurnWaits } from '../../../src/main/sessionTools/waits'
import { DELEGATION_KEY, delegationRunKey, parseDelegation } from '../../../src/shared/delegation'
import { dbPath } from '../../../src/main/paths'
import { FakeAdapter } from '../../../src/main/providers/fake'
import type { CheckResult, runCheck } from '../../../src/main/shifts/check'
import { shiftMessage, ShiftRunner, waitingForAccess } from '../../../src/main/shifts/runner'
import { workspaceRoot, workspacesDir } from '../../../src/main/shifts/workspace'
import { jobsText, setOwnRecord } from '../../../src/main/store/external'
import { openDb } from '../../../src/main/store/db'
import { createRun as createSessionRun, getRun as getSession, listChildRuns, setRunStatus, setWaitsOnYou } from '../../../src/main/store/runs'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { addItem, createRun as createShiftRun, getRun, groupItems, runItem, shiftsState } from '../../../src/main/store/shifts'
import { RunSupervisor } from '../../../src/main/supervisor'
import { sessionLink } from '../../../src/shared/orbitLinks'
import type { WorkSchedule } from '../../../src/shared/schedule'
import { DEFAULT_SHIFT_SETTINGS, NIGHT_GROUP_ID, type NewShiftItem, type ShiftRunItem, type ShiftSettings } from '../../../src/shared/shifts'
import type { Run } from '../../../src/shared/types'
import { shortOrbitHome, waitUntil } from '../../processes'
import { finishedShiftItem } from './fixtures'

// The runner on a real supervisor, real git and a real store, with a stand-in provider (FakeAdapter) and a stand-in
// check (its real process is check.process.test.ts's): what a start, a turn end, a check, a wait on the user, a stop and
// a reconcile do to the items of a run.

let home: string
let prior: string | undefined
let repo: string
let db: DatabaseSync
let claude: FakeAdapter
let codex: FakeAdapter
let supervisor: RunSupervisor
let runner: ShiftRunner
let settings: ShiftSettings
let schedule: WorkSchedule
let clock: number | null
let holds: number
let changes: number
let logs: string[]
/** What each check is asked to run, in order. */
let checkCalls: { command: string; cwd: string; logPath: string }[]
/** What the next checks find, in order; passed once it runs out. */
let checkResults: CheckResult[]
/** What each check writes to its log. */
let checkLog: string
/** When set, each check runs until it is aborted, and counts the aborts. */
let checkHeld: boolean
/** When set, each check waits for it before it finds its result. */
let checkGate: Promise<void> | null
let checksAborted: number
/** What the runner sent to its items' sessions after their first message, in order. */
let continued: string[]
/** When set, the supervisor refuses what the runner sends after a first message (a terminal holds it, a Stop is under way). */
let continueError: Error | null
/** When set, runs each time the runner says something moved, right as it says so. */
let onChanged: (() => void) | null
/** What the runner's sweep waits on (the outside sessions' first read); none by default. */
let activityRead: Promise<unknown> | undefined
/** How many times the sweep listed the processes running: it lists them for each worktree right before removing it. */
let listings: number
/** Whether the default an item without a model falls back to runs at fast speed. */
let defaultFast: boolean
let claudeJobs: ((ref: string) => Promise<boolean>) | undefined

/** git in `cwd`, with an identity so commits work on any machine. */
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim()
const execFileAsync = promisify(execFile)

const fakeCheck: typeof runCheck = async (input) => {
  checkCalls.push({ command: input.command, cwd: input.cwd, logPath: input.logPath })
  if (checkHeld) {
    return new Promise((resolve) =>
      input.signal.addEventListener('abort', () => {
        checksAborted++
        resolve({ result: 'failed', exitCode: null, detail: 'Stopped' })
      }),
    )
  }
  if (checkGate) await checkGate
  await mkdir(dirname(input.logPath), { recursive: true })
  await writeFile(input.logPath, checkLog)
  return checkResults.shift() ?? { result: 'passed', exitCode: 0, detail: null }
}

/** A runner on the shared supervisor and store, as a launch builds it. */
const runners: ShiftRunner[] = []
const releases: (() => void)[] = []
const newRunner = () => {
  const created = new ShiftRunner({
    db,
    runs: {
      startRun: (p, m, o) => supervisor.startRun(p, m, o),
      continueRun: (r, m) => {
        continued.push(m.text)
        return continueError ? Promise.reject(continueError) : supervisor.continueRun(r, m)
      },
      interrupt: (r) => supervisor.interrupt(r),
    },
    settings: () => settings,
    schedule: () => schedule,
    startingChoice: (model, effort) => {
      if (model === 'retired-model') throw new Error('retired-model is no longer offered')
      if (model === 'copilot-default') return { provider: 'copilot', model, effort, fast: false }
      return { provider: 'claude', model: model ?? 'claude-opus-5-5', effort, fast: model === null && defaultFast }
    },
    changed: () => {
      changes++
      onChanged?.()
    },
    holdAwake: () => {
      holds++
      return () => holds--
    },
    runCheck: fakeCheck,
    get claudeJobs() { return claudeJobs },
    listProcesses: async () => {
      listings++
      return { table: new Map(), cwds: new Map(), ours: new Set() }
    },
    activityRead,
    now: () => clock ?? Date.now(),
    log: (m) => logs.push(m),
  })
  runners.push(created)
  return created
}

beforeEach(() => {
  claudeJobs = undefined
  prior = process.env['ORBIT_HOME']
  home = shortOrbitHome()
  process.env['ORBIT_HOME'] = home
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-shift-repo-')))
  git(repo, 'init', '--quiet', '-b', 'main')
  writeFileSync(join(repo, 'value.txt'), 'old\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '--quiet', '-m', 'base')
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  codex = new FakeAdapter('codex')
  settings = { ...DEFAULT_SHIFT_SETTINGS }
  schedule = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', timeZone: 'America/Chicago' }
  clock = null
  holds = 0
  changes = 0
  logs = []
  checkCalls = []
  checkResults = []
  checkLog = 'checking\n'
  checkHeld = false
  checkGate = null
  checksAborted = 0
  onChanged = null
  activityRead = undefined
  listings = 0
  continued = []
  continueError = null
  defaultFast = false
  runner = newRunner()
  // The hooks reach whichever runner is current, so a test can stand in a new one as a relaunch does.
  supervisor = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, (id) => runner.sessionsChanged(id), {
    onTurnEnded: (run) => runner.turnEnded(run),
  })
})

afterEach(async () => {
  // Here, not in the test: a test that times out has not reached its own cleanup when the next one sets up.
  setBackgroundAccess(() => true)
  // close() stops new work. An item may still be reading its worktree before it records
  // the outcome. Let each launch finish its queued writes while its own database is open.
  for (const launch of runners) launch.close()
  for (const release of releases.splice(0)) release()
  const ids = db.prepare('SELECT id FROM shift_items').all()
  await Promise.all(runners.splice(0).flatMap((launch) => ids.map(({ id }) => launch.drain(String(id)))))
  db.close()
  if (prior === undefined) delete process.env['ORBIT_HOME']
  else process.env['ORBIT_HOME'] = prior
  rmSync(home, { recursive: true, force: true })
  rmSync(repo, { recursive: true, force: true })
})

const add = (over: Partial<NewShiftItem> = {}) =>
  addItem(db, { task: 'Fix the export', folder: repo, model: null, effort: null, check: '', sourceRunId: null, groupId: NIGHT_GROUP_ID, ...over })
/** The items of the one run started, in order. */
const items = (): ShiftRunItem[] => {
  const state = shiftsState(db)
  return [...state.active, ...state.past][0]?.items ?? []
}
const itemOf = (id: string): ShiftRunItem => items().find((i) => i.id === id)!
/** An item as the runner reads it: where its session works, its run's cutoff and end. */
const rowOf = (id: string) => runItem(db, id)!
const started = () => claude.callsOf('start')
/** A committed run id precedes the directory check. Emit fixture events only once the provider starts. */
const waitForStart = (id: string) => waitUntil(() => {
  const runId = itemOf(id).runId
  expect(runId).not.toBeNull()
  expect(started().some(call => call.cfg.runId === runId)).toBe(true)
})
/** The item whose session `start` is. */
const itemStarted = (start: ReturnType<typeof started>[number]) => items().find((i) => i.runId === start.cfg.runId)!
/** A committed subfolder of the repository, for a folder macOS guards: its worktree has it too. */
const commitGuarded = (): string => {
  const guarded = join(repo, 'guarded')
  mkdirSync(guarded)
  writeFileSync(join(guarded, 'notes.txt'), 'notes\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '--quiet', '-m', 'guarded')
  return guarded
}
const finish = (runId: string, text = 'Done.') => {
  claude.emit(runId, { type: 'message', role: 'assistant', text, final: true })
  claude.emit(runId, { type: 'turn.completed' })
}
/** Holds each session's start at its model check until released; `entered` says one reached it. */
const holdStarts = (then?: () => void) => {
  const held = { entered: false, release: () => {} }
  const gate = new Promise<void>((resolve) => (held.release = resolve))
  releases.push(held.release)
  claude.checkModel = async () => {
    held.entered = true
    await gate
    then?.()
  }
  return held
}

describe('ShiftRunner', () => {
  it('starts each item as an ordinary session with Auto permissions in a worktree of its own, three at a time', async () => {
    const source = await supervisor.startRun('codex', { text: 'Plan the export fix', images: [] }, { folder: repo, model: 'gpt-6.2-sol' })
    const linked = add({ task: 'Fix the export', check: 'npm test', sourceRunId: source.id })
    const others = [add({ task: 'Second' }), add({ task: 'Third' }), add({ task: 'Fourth' })]
    const run = runner.start(NIGHT_GROUP_ID)
    expect(run.items.map((i) => i.id)).toEqual([linked.id, ...others.map((o) => o.id)])
    // A run is committed before its asynchronous directory check and adapter start finish.
    await waitUntil(() => {
      expect(items().filter((i) => i.runId !== null)).toHaveLength(3)
      expect(started()).toHaveLength(3)
    })
    // The source is related by its link, but is neither a shift lead nor a delegated worker.
    const get = vi.spyOn(StatementSync.prototype, 'get')
    const all = vi.spyOn(StatementSync.prototype, 'all')
    try {
      runner.sessionsChanged(source.id)
      runner.workerRecordsChanged(source.id)
      runner.turnEnded(source)
      expect(get).not.toHaveBeenCalled()
      expect(all).not.toHaveBeenCalled()
    } finally {
      get.mockRestore()
      all.mockRestore()
    }
    // The fourth waits for a slot.
    expect(rowOf(others[2]!.id)).toMatchObject({ phase: 'waiting', runId: null, workspace: null })
    const head = git(repo, 'rev-parse', 'HEAD')
    for (const start of started()) {
      const item = rowOf(itemStarted(start).id)
      expect(item.phase).toBe('working')
      expect(item.workspace).toBe(join(workspacesDir(), item.id))
      expect(item.branch).toBe(`orbit/shift-${item.id}`)
      expect(item.baseCommit).toBe(head)
      expect(start.cfg).toMatchObject({ folder: item.workspace, permissionProfile: 'auto', model: 'claude-opus-5-5' })
      expect(git(repo, 'worktree', 'list')).toContain(item.workspace!)
      expect(git(repo, 'branch', '--list', item.branch!)).toContain(item.branch!)
    }
    // The linked item is told where it works, its check and where it came from, and runs under that thread.
    const first = started().find((s) => itemStarted(s).id === linked.id)!
    const item = rowOf(linked.id)
    const link = sessionLink('codex', getSession(db, source.id)!.nativeRef!)
    expect(first.firstMessage).toBe(shiftMessage({ task: 'Fix the export', check: 'npm test' }, { workspace: item.workspace!, branch: item.branch, baseCommit: head }, link))
    expect(first.firstMessage).toContain(`made from ${head.slice(0, 10)}`)
    expect(first.firstMessage).toContain('this check must pass: npm test')
    expect(first.firstMessage).toContain(link)
    expect(getSession(db, item.runId!)!.permissionProfile).toBe('auto')
    expect(listChildRuns(db, `codex:${getSession(db, source.id)!.nativeRef}`).map((r) => r.id)).toEqual([item.runId])
    expect(getSession(db, item.runId!)).toMatchObject({ provider: 'claude', nativeRef: `fake-${item.runId}` })
    // The others say nothing of a check or a thread.
    const plain = started().find((s) => itemStarted(s).id === others[0]!.id)!
    expect(plain.firstMessage).not.toContain('check must pass')
    expect(plain.firstMessage).not.toContain('read_session')
    expect(plain.firstMessage.endsWith('Task:\nSecond')).toBe(true)
    // The user's checkout is untouched, and the Mac is held awake while they work.
    expect(git(repo, 'status', '--porcelain')).toBe('')
    expect(holds).toBe(1)
    // One done frees its slot for the fourth.
    finish(itemOf(others[0]!.id).runId!)
    await waitUntil(() => expect(itemOf(others[0]!.id).phase).toBe('done'))
    await waitUntil(() => expect(itemOf(others[2]!.id).phase).toBe('working'))
    await waitUntil(() => expect(started()).toHaveLength(4))
  })

  const executor = { provider: 'codex', model: 'gpt-6.2-sol', role: 'execute', prompt: 'Fix the export' }
  const tools = () => sessionToolHandlers(
    { db, supervisor, sources: [], home, folderChecks: macOSBlocks(async () => {}) },
    async () => {},
    new TurnWaits(db, () => false),
  )
  const delegate = () => setSetting(db, DELEGATION_KEY, JSON.stringify({ ...parseDelegation(null), strategy: 'balanced' }))

  it('lets a thread-linked shift lead use the original executor for a failed check and review the repair', async () => {
    // Tight limits from the delegation settings, so each one is reached here: 2 at once, 4 per request, 1 follow-up.
    setSetting(db, DELEGATION_KEY, JSON.stringify({
      ...parseDelegation(null), strategy: 'balanced', limits: { total: 4, concurrent: 2, followUps: 1 },
    }))
    const source = await supervisor.startRun('codex', { text: 'Plan', images: [] }, { folder: repo, model: 'gpt-6.2-sol' })
    setSetting(db, delegationRunKey(source.id), 'economy')
    const task = add({ sourceRunId: source.id, check: 'npm test' })
    setSetting(db, delegationRunKey(source.id), 'off')
    runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(started()).toHaveLength(1))
    const lead = rowOf(task.id).runId!
    expect(started()[0]!.firstMessage).toContain('economy automatic delegation')
    const calls = tools()
    await expect(calls.start(lead, { ...executor, role: 'review' })).rejects.toThrow('not enabled for review')
    await expect(calls.start(lead, { ...executor, workspace: 'scratch' })).rejects.toThrow('shift workspace')
    await expect(calls.start(lead, { ...executor, provider: 'claude', model: 'claude-opus-5-5', folder: repo })).rejects.toThrow('shift workspace')
    await calls.start(lead, executor)
    const worker = codex.callsOf('start').at(-1)!.cfg
    expect(worker.folder).toBe(realpathSync(rowOf(task.id).workspace!))
    const link = sessionLink('codex', getSession(db, worker.runId)!.nativeRef!)
    const review = { model: 'claude-opus-5-5', role: 'review', prompt: 'Check the work' }
    await calls.start(lead, review)
    const reviewer = started().at(-1)!
    expect(reviewer.firstMessage).toContain('independent reviewer')
    await expect(calls.start(lead, executor)).rejects.toThrow('2 workers are already running')
    finish(reviewer.cfg.runId)
    checkResults = [{ result: 'failed', exitCode: 1, detail: 'Missing row' }]
    finish(lead)
    await runner.reconcile()
    await runner.drain(task.id)
    expect(checkCalls).toHaveLength(0)
    codex.emit(worker.runId, { type: 'turn.completed' })
    await waitUntil(() => expect(claude.callsOf('send')).toHaveLength(1))
    const repair = claude.callsOf('send')[0]!.text
    expect(repair).toContain(link)
    expect(repair).not.toContain('economy automatic delegation')
    await expect(calls.start(lead, executor)).rejects.toThrow('original executor')
    const correction = { session: link, prompt: 'Fix the missing row' }
    setRunStatus(db, worker.runId, 'interrupted')
    await expect(calls.send(lead, correction)).rejects.toThrow('no longer idle')
    setRunStatus(db, worker.runId, 'idle', { allowTerminal: true })
    await calls.send(lead, correction)
    expect(codex.callsOf('send').at(-1)!.text).toContain('executor')
    codex.emit(worker.runId, { type: 'turn.completed' })
    await expect(calls.send(lead, correction)).rejects.toThrow('already took 1 follow-up')
    await calls.start(lead, review)
    finish(started().at(-1)!.cfg.runId)
    await calls.start(lead, review)
    finish(started().at(-1)!.cfg.runId)
    await expect(calls.start(lead, review)).rejects.toThrow('4 workers already started')
    finish(lead, 'Repaired')
    await waitUntil(() => expect(itemOf(task.id).phase).toBe('done'))
    expect(rowOf(task.id).repairs).toBe(1)
    expect(checkCalls).toHaveLength(2)
  })

  it('rechecks permissions for repairs and leaves a revoked executor out of the repair instructions', async () => {
    delegate()
    const task = add({ check: 'npm test' })
    runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(started()).toHaveLength(1))
    const lead = rowOf(task.id).runId!
    const calls = tools()
    await calls.start(lead, executor)
    const worker = codex.callsOf('start')[0]!.cfg.runId
    codex.emit(worker, { type: 'turn.completed' })
    const link = sessionLink('codex', getSession(db, worker)!.nativeRef!)
    setSetting(db, DELEGATION_KEY, JSON.stringify({ ...parseDelegation(null), crossProvider: false, strategy: 'balanced' }))
    checkResults = [{ result: 'failed', exitCode: 1, detail: 'Missing row' }]
    finish(lead)
    await waitUntil(() => expect(claude.callsOf('send')).toHaveLength(1))
    expect(claude.callsOf('send')[0]!.text).toContain('Fix the failure yourself')
    expect(claude.callsOf('send')[0]!.text).not.toContain(link)
    await expect(calls.send(lead, { session: link, prompt: 'Fix the row' })).rejects.toThrow('not enabled')
    expect(codex.callsOf('send')).toHaveLength(0)
    finish(lead)
    await waitUntil(() => expect(itemOf(task.id).phase).toBe('done'))
  })

  it.each(['background job', 'refused send'])('releases the check when a worker finishes a %s without a turn-end event', async (reason) => {
    delegate()
    const task = add({ check: 'npm test' })
    runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(started()).toHaveLength(1))
    const lead = rowOf(task.id).runId!
    await tools().start(lead, { ...executor, provider: 'claude', model: 'claude-sonnet-5-5' })
    const worker = started().at(-1)!.cfg.runId
    if (reason === 'background job') {
      setOwnRecord(db, worker, { lastTurn: 'completed', recordActivityAt: Date.now(),
        jobsText: jobsText([{ id: 'job', kind: 'loop', name: 'tick', startedAt: null, activity: null }]) })
      finish(worker)
    }
    finish(lead)
    await runner.drain(task.id)
    expect(checkCalls).toHaveLength(0)
    if (reason === 'background job') setOwnRecord(db, worker, { lastTurn: 'completed', recordActivityAt: Date.now(), jobsText: null })
    else setRunStatus(db, worker, 'idle')
    runner.workerRecordsChanged()
    runner.sessionsChanged()
    await waitUntil(() => expect(itemOf(task.id).phase).toBe('done'))
    expect(checkCalls).toHaveLength(1)
  })

  it('checks fresh Claude jobs for an answered item in Past', async () => {
    delegate()
    let busy = true
    claudeJobs = async () => busy
    const task = add({ check: 'npm test' })
    runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(started()).toHaveLength(1))
    const lead = rowOf(task.id).runId!
    await tools().start(lead, { ...executor, provider: 'claude', model: 'claude-sonnet-5-5' })
    const worker = started().at(-1)!.cfg.runId
    claude.emit(worker, { type: 'request.opened', providerRequestId: 'approval', kind: 'approval', prompt: { cmd: 'npm test' } })
    await waitUntil(() => expect(shiftsState(db).past).toHaveLength(1))
    claude.emit(worker, { type: 'request.closed', providerRequestId: 'approval' })
    finish(worker)
    finish(lead)
    await runner.drain(task.id)
    expect(checkCalls).toHaveLength(0)
    busy = false
    runner.workerRecordsChanged()
    await waitUntil(() => expect(itemOf(task.id).phase).toBe('done'))
    expect(checkCalls).toHaveLength(1)
  })

  it.each(['running', 'finished'])('rechecks a worker turn that started during the background read and is now %s', async (state) => {
    delegate()
    const task = add({ check: 'npm test' })
    runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(started()).toHaveLength(1))
    const lead = rowOf(task.id).runId!
    await tools().start(lead, { ...executor, provider: 'claude', model: 'claude-sonnet-5-5' })
    const worker = started().at(-1)!.cfg.runId
    finish(worker)
    await runner.drain(task.id)
    claudeJobs = async () => {
      claudeJobs = async () => true
      setRunStatus(db, worker, 'running')
      if (state === 'finished') finish(worker, 'Started background work')
      return false
    }
    finish(lead)
    await runner.drain(task.id)
    expect(checkCalls).toHaveLength(0)
    claudeJobs = undefined
    if (state === 'finished') runner.workerRecordsChanged()
    else finish(worker)
    await waitUntil(() => expect(itemOf(task.id).phase).toBe('done'))
    expect(checkCalls).toHaveLength(1)
  })

  it('reports when a Claude worker still has a background job after Stop', async () => {
    delegate()
    claudeJobs = async () => true
    const task = add()
    const shift = runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(started()).toHaveLength(1))
    await tools().start(rowOf(task.id).runId!, { ...executor, provider: 'claude', model: 'claude-sonnet-5-5' })
    finish(started().at(-1)!.cfg.runId)
    await runner.stop(shift.id)
    expect(itemOf(task.id).phaseDetail).toContain('background work')
  })

  it('honors an explicit Off and stops the other shift lead with its delegated worker', async () => {
    delegate()
    const direct = add({ delegation: 'off' })
    const task = add()
    const shift = runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(started()).toHaveLength(2))
    const lead = rowOf(task.id).runId!
    expect(started().find(s => s.cfg.runId === lead)!.firstMessage).toContain('balanced automatic delegation')
    expect(started().find(s => s.cfg.runId === rowOf(direct.id).runId)!.firstMessage).not.toContain('automatic delegation')
    await tools().start(lead, executor)
    const child = codex.callsOf('start')[0]!.cfg.runId
    codex.emit(child, { type: 'request.opened', providerRequestId: 'ask', kind: 'approval', prompt: { cmd: 'npm test' } })
    await waitUntil(() => expect(itemOf(task.id).phase).toBe('needs_you'))
    codex.emit(child, { type: 'request.closed', providerRequestId: 'ask' })
    await waitUntil(() => expect(itemOf(task.id).phase).toBe('working'))
    codex.emit(child, { type: 'request.opened', providerRequestId: 'again', kind: 'approval', prompt: { cmd: 'npm test' } })
    await waitUntil(() => expect(itemOf(task.id).phase).toBe('needs_you'))
    await runner.stop(shift.id)
    expect(getSession(db, child)!.status).toBe('interrupted')
    expect(itemOf(task.id).phase).toBe('stopped')
  })

  it('starts at fast speed when the default it falls back to is fast', async () => {
    defaultFast = true
    const a = add()
    runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(started()).toHaveLength(1))
    expect(started()[0]!.cfg).toMatchObject({ model: 'claude-opus-5-5', fast: true })
    expect(getSession(db, rowOf(a.id).runId!)!.fast).toBe(true)
  })

  it('finishes an item whose check passes as done, with its worktree changes and its summary', async () => {
    const a = add({ check: 'npm test', groupId: null })
    const group = groupItems(db, 'Exports', [a.id])
    const run = runner.start(group.id)
    // A custom group has no cutoff, and goes away once started.
    expect(rowOf(a.id).stopStartingAt).toBeNull()
    expect(shiftsState(db).groups.map((g) => g.id)).toEqual([NIGHT_GROUP_ID])
    await waitForStart(a.id)
    const item = rowOf(a.id)
    // The session changes one line and adds a two-line file, without committing.
    writeFileSync(join(item.workspace!, 'value.txt'), 'new\n')
    writeFileSync(join(item.workspace!, 'added.txt'), 'one\ntwo\n')
    finish(item.runId!, 'Fixed the export rows.\nArchived customers stay out.')
    await waitUntil(() => expect(itemOf(a.id).phase).toBe('done'))
    expect(checkCalls).toEqual([{ command: 'npm test', cwd: item.workspace, logPath: expect.stringContaining(join(home, 'shifts', 'evidence', a.id)) }])
    expect(itemOf(a.id)).toMatchObject({
      check: { command: 'npm test', result: 'passed', detail: null },
      changes: { files: 2, added: 3, removed: 1 },
      summary: 'Fixed the export rows.\nArchived customers stay out.',
    })
    expect(rowOf(a.id).repairs).toBe(0)
    // Its run finished with it, and nothing holds the Mac awake.
    await waitUntil(() => expect(rowOf(a.id).finished).toBe(true))
    expect(shiftsState(db).past.map((r) => r.id)).toEqual([run.id])
    expect(holds).toBe(0)
  })

  it('sends one repair turn with the failed check’s tail, and a second failure is final', async () => {
    const a = add({ check: 'npm test' })
    runner.start(NIGHT_GROUP_ID)
    await waitForStart(a.id)
    const runId = itemOf(a.id).runId!
    checkLog = `${'noise\n'.repeat(2000)}FAIL export.test.ts: expected 3 rows\n`
    checkResults = [
      { result: 'failed', exitCode: 1, detail: 'FAIL export.test.ts: expected 3 rows' },
      { result: 'failed', exitCode: 1, detail: 'FAIL export.test.ts: expected 3 rows, got 2' },
    ]
    finish(runId)
    await waitUntil(() => expect(claude.callsOf('send')).toHaveLength(1))
    const repair = claude.callsOf('send')[0]!.text
    expect(repair.startsWith('The check failed: npm test\nIts output ended with:\n')).toBe(true)
    expect(repair).toContain('FAIL export.test.ts: expected 3 rows')
    // Only the tail goes: the log's start does not.
    expect(repair.length).toBeLessThan(4_300)
    expect(itemOf(a.id)).toMatchObject({ phase: 'working', check: { result: 'failed', detail: 'FAIL export.test.ts: expected 3 rows' } })
    expect(rowOf(a.id).repairs).toBe(1)
    finish(runId, 'Tried again.')
    await waitUntil(() => expect(itemOf(a.id).phase).toBe('check_failed'))
    expect(itemOf(a.id)).toMatchObject({ phaseDetail: 'FAIL export.test.ts: expected 3 rows, got 2', check: { result: 'failed', detail: 'FAIL export.test.ts: expected 3 rows, got 2' }, summary: 'Tried again.' })
    expect(rowOf(a.id).repairs).toBe(1)
    expect(checkCalls).toHaveLength(2)
    expect(claude.callsOf('send')).toHaveLength(1)
  })

  it('marks an item whose session waits on the user as needing you, starts the next in its slot, and goes on once answered', async () => {
    const [a, b, c, d] = [add(), add(), add(), add()]
    runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(started()).toHaveLength(3))
    const runId = itemOf(a!.id).runId!
    claude.emit(runId, { type: 'request.opened', providerRequestId: 'req-1', kind: 'approval', prompt: { cmd: 'rm -rf build' } })
    await waitUntil(() => expect(itemOf(a!.id).phase).toBe('needs_you'))
    await waitUntil(() => expect(itemOf(d!.id).phase).toBe('working'))
    await waitUntil(() => expect(started()).toHaveLength(4))
    expect([b, c].map((i) => itemOf(i!.id).phase)).toEqual(['working', 'working'])
    // The user answers while the run still goes: the session works again, and its turn's end moves it on.
    claude.emit(runId, { type: 'request.closed', providerRequestId: 'req-1' })
    await waitUntil(() => expect(itemOf(a!.id).phase).toBe('working'))
    finish(runId)
    await waitUntil(() => expect(itemOf(a!.id)).toMatchObject({ phase: 'done', summary: 'Done.' }))
  })

  it('records what an item’s session did so far once it waits on the user, so its run can finish with it in the brief', async () => {
    const a = add()
    const run = runner.start(NIGHT_GROUP_ID)
    await waitForStart(a.id)
    const item = rowOf(a.id)
    writeFileSync(join(item.workspace!, 'value.txt'), 'new\n')
    claude.emit(item.runId!, { type: 'message', role: 'assistant', text: 'Fixed the rows. May I delete build?', final: true })
    claude.emit(item.runId!, { type: 'request.opened', providerRequestId: 'req-1', kind: 'approval', prompt: { cmd: 'rm -rf build' } })
    await waitUntil(() =>
      expect(itemOf(a.id)).toMatchObject({ phase: 'needs_you', changes: { files: 1, added: 1, removed: 1 }, summary: 'Fixed the rows. May I delete build?' }),
    )
    // Nothing else works, so the run finishes while the question waits.
    await waitUntil(() => expect(shiftsState(db).past.map((r) => r.id)).toEqual([run.id]))
    expect(holds).toBe(0)
    // Answered after its run finished: its next turn's end moves it on, and the brief says what came of it.
    claude.emit(item.runId!, { type: 'request.closed', providerRequestId: 'req-1' })
    finish(item.runId!, 'Deleted build.')
    await waitUntil(() => expect(itemOf(a.id)).toMatchObject({ phase: 'done', summary: 'Deleted build.' }))
  })

  it('opens a finished run again while an item answered after it is checked, so a Stop reaches that check', async () => {
    const a = add({ check: 'npm test' })
    const run = runner.start(NIGHT_GROUP_ID)
    await waitForStart(a.id)
    const runId = itemOf(a.id).runId!
    claude.emit(runId, { type: 'request.opened', providerRequestId: 'req-1', kind: 'approval', prompt: { cmd: 'rm -rf build' } })
    await waitUntil(() => expect(shiftsState(db).past.map((r) => r.id)).toEqual([run.id]))
    checkHeld = true
    claude.emit(runId, { type: 'request.closed', providerRequestId: 'req-1' })
    finish(runId)
    await waitUntil(() => expect(checkCalls).toHaveLength(1))
    expect(shiftsState(db).active.map((r) => r.id)).toEqual([run.id])
    expect(holds).toBe(1)
    await runner.stop(run.id)
    expect(checksAborted).toBe(1)
    expect(itemOf(a.id).phase).toBe('stopped')
    expect(shiftsState(db).past.map((r) => r.id)).toEqual([run.id])
    expect(holds).toBe(0)
  })

  it('goes on checking when the session is judged to end on a question, then shows it needing you once done', async () => {
    const a = add({ check: 'npm test' })
    runner.start(NIGHT_GROUP_ID)
    await waitForStart(a.id)
    const runId = itemOf(a.id).runId!
    let release = () => {}
    checkGate = new Promise<void>((resolve) => (release = resolve))
    releases.push(release)
    finish(runId, 'Fixed the rows. Should I archive old ones too?')
    await waitUntil(() => expect(checkCalls).toHaveLength(1))
    // The housekeeper's judgment lands while the check runs: no request is open, so the check goes on.
    expect(setWaitsOnYou(db, runId, true)).toBe(true)
    runner.sessionsChanged()
    expect(rowOf(a.id).phase).toBe('checking')
    release()
    await waitUntil(() => expect(rowOf(a.id).phase).toBe('done'))
    expect(checksAborted).toBe(0)
    expect(itemOf(a.id)).toMatchObject({ phase: 'needs_you', check: { result: 'passed' }, summary: 'Fixed the rows. Should I archive old ones too?' })
  })

  it('fails an item whose session’s turn failed or was stopped from its card, with why, and runs no check', async () => {
    const [a, b] = [add({ check: 'npm test' }), add({ check: 'npm test' })]
    runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(started()).toHaveLength(2))
    claude.emit(itemOf(a.id).runId!, { type: 'run.failed', message: 'Rate limited' })
    await waitUntil(() => expect(itemOf(a.id)).toMatchObject({ phase: 'failed', phaseDetail: expect.stringContaining('Rate limited') }))
    await supervisor.interrupt(itemOf(b.id).runId!)
    await waitUntil(() => expect(itemOf(b.id)).toMatchObject({ phase: 'failed', phaseDetail: 'Its turn was stopped before it finished' }))
    expect(checkCalls).toEqual([])
  })

  it('sends no repair turn when the check could not run, and says why', async () => {
    const a = add({ check: 'npm test' })
    runner.start(NIGHT_GROUP_ID)
    await waitForStart(a.id)
    checkResults = [{ result: 'unavailable', exitCode: null, detail: 'Its shell could not start' }]
    finish(itemOf(a.id).runId!)
    await waitUntil(() => expect(itemOf(a.id).phase).toBe('check_failed'))
    expect(itemOf(a.id)).toMatchObject({ phaseDetail: 'Its shell could not start', check: { result: 'unavailable', detail: 'Its shell could not start' } })
    expect(continued).toEqual([])
    expect(rowOf(a.id).repairs).toBe(0)
  })

  it('fails the check of an item whose repair turn Orbit refuses to send, counting no repair', async () => {
    const a = add({ check: 'npm test' })
    runner.start(NIGHT_GROUP_ID)
    await waitForStart(a.id)
    checkResults = [{ result: 'failed', exitCode: 1, detail: 'FAIL export.test.ts' }]
    continueError = new Error('Its terminal holds the session')
    finish(itemOf(a.id).runId!)
    await waitUntil(() => expect(itemOf(a.id).phase).toBe('check_failed'))
    expect(itemOf(a.id)).toMatchObject({ phaseDetail: 'The repair could not be sent: Its terminal holds the session', check: { result: 'failed' } })
    expect(continued).toHaveLength(1)
    expect(rowOf(a.id).repairs).toBe(0)
  })

  it('fails an item whose repair turn its provider refused, with the provider’s reason', async () => {
    const a = add({ check: 'npm test' })
    runner.start(NIGHT_GROUP_ID)
    await waitForStart(a.id)
    checkResults = [{ result: 'failed', exitCode: 1, detail: 'FAIL export.test.ts' }]
    claude.sendError = new Error('Claude is not signed in')
    finish(itemOf(a.id).runId!)
    await waitUntil(() => expect(itemOf(a.id)).toMatchObject({ phase: 'failed', phaseDetail: 'Claude is not signed in' }))
    expect(claude.callsOf('send')).toHaveLength(1)
    expect(checkCalls).toHaveLength(1)
  })

  it('refuses the session of an item stopped as it starts, removing its worktree', async () => {
    const a = add()
    const held = holdStarts()
    const run = runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(held.entered).toBe(true))
    const where = join(workspacesDir(), a.id)
    expect(git(repo, 'worktree', 'list')).toContain(where)
    const stopping = runner.stop(run.id)
    held.release()
    await stopping
    await runner.drain(a.id)
    expect(itemOf(a.id)).toMatchObject({ phase: 'stopped', runId: null })
    expect(started()).toHaveLength(0)
    expect(db.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 0 })
    expect(git(repo, 'worktree', 'list')).not.toContain(where)
    expect(git(repo, 'branch', '--list', `orbit/shift-${a.id}`)).toBe('')
  })

  it('sends no repair turn to an item stopped while its failed check’s output was read', async () => {
    const a = add({ check: 'npm test' })
    const run = runner.start(NIGHT_GROUP_ID)
    await waitForStart(a.id)
    checkResults = [{ result: 'failed', exitCode: 1, detail: 'FAIL export.test.ts' }]
    // The Stop lands as the repair begins (its check recorded failed, the item working again), while the runner reads the
    // check's log for the repair turn. The test waits for the whole Stop: it goes on to read the item's changes and write
    // them, which must not outlive the test's database.
    let stopping: Promise<void> | null = null
    onChanged = () => {
      if (rowOf(a.id).phase !== 'working' || itemOf(a.id).check?.result !== 'failed') return
      onChanged = null
      stopping = runner.stop(run.id)
    }
    finish(itemOf(a.id).runId!)
    await waitUntil(() => expect(stopping).not.toBeNull())
    await stopping
    expect(itemOf(a.id).phase).toBe('stopped')
    await runner.drain(a.id)
    // Nothing was sent, so no repair counts.
    expect(rowOf(a.id).repairs).toBe(0)
    expect(continued).toEqual([])
    expect(claude.callsOf('send')).toHaveLength(0)
    expect(itemOf(a.id).check).toMatchObject({ result: 'failed', detail: 'FAIL export.test.ts' })
  })

  it('shares its three slots between runs going at once, the older run’s items first', async () => {
    const night = [add({ task: 'Night 1' }), add({ task: 'Night 2' })]
    const mine = [add({ task: 'Mine 1', groupId: null }), add({ task: 'Mine 2', groupId: null })]
    const group = groupItems(db, 'Exports', mine.map((i) => i.id))
    // Both runs are there before either starts anything; the custom group's is the older.
    createShiftRun(db, group.id, null, Date.now() - 1_000)
    createShiftRun(db, NIGHT_GROUP_ID, null, Date.now())
    await runner.pump()
    await waitUntil(() => expect(started()).toHaveLength(3))
    expect([...mine, ...night].map((i) => rowOf(i.id).phase)).toEqual(['working', 'working', 'working', 'waiting'])
    // Their worktrees are made at once, so they reach the provider in any order.
    expect(started().map((s) => s.firstMessage.split('Task:\n')[1]).sort()).toEqual(['Mine 1', 'Mine 2', 'Night 1'])
    // One done frees the slot the other run's second item waited for.
    finish(rowOf(mine[0]!.id).runId!)
    await waitUntil(() => expect(rowOf(night[1]!.id).phase).toBe('working'))
    await waitUntil(() => expect(started()).toHaveLength(4))
  })

  it('runs an item whose folder is not in a repository in the folder itself', async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-shift-plain-')))
    try {
      const a = add({ folder: plain, check: 'true' })
      runner.start(NIGHT_GROUP_ID)
      await waitForStart(a.id)
      expect(rowOf(a.id)).toMatchObject({ workspace: plain, branch: null, baseCommit: null })
      expect(started()[0]!.cfg.folder).toBe(plain)
      expect(started()[0]!.firstMessage).not.toContain('git worktree')
      finish(itemOf(a.id).runId!)
      await waitUntil(() => expect(itemOf(a.id).phase).toBe('done'))
      expect(checkCalls[0]!.cwd).toBe(plain)
      // No worktree, so no changes are counted.
      expect(itemOf(a.id).changes).toBeNull()
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
  })

  it('rejects interactive-only shift choices before creating their workspace', async () => {
    const item = add({ model: 'copilot-default' })
    runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(itemOf(item.id)).toMatchObject({ phase: 'failed', phaseDetail: 'Choose a provider that supports Shifts.' }))
    expect(itemOf(item.id).runId).toBeNull()
    expect(git(repo, 'branch', '--list', `orbit/shift-${item.id}`)).toBe('')
    expect(started()).toEqual([])
  })

  it('refuses to start a shift with a Copilot session as its source', async () => {
    const source = createSessionRun(db, { instruction: 'Placeholder question', provider: 'copilot', model: 'copilot-default', effort: null, permissionProfile: 'auto', folder: repo })
    const item = add({ sourceRunId: source.id })
    runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(itemOf(item.id)).toMatchObject({ phase: 'failed', phaseDetail: expect.stringContaining('cannot use a Copilot session as context') }))
    expect(itemOf(item.id).runId).toBeNull()
    expect(started()).toEqual([])
  })

  it('fails an item whose folder is gone, whose model cannot start, or whose session is refused, and the next still starts', async () => {
    mkdirSync(join(repo, 'untracked'))
    const missing = add({ folder: join(repo, 'gone') })
    const retired = add({ model: 'retired-model' })
    const good = add()
    // Never committed: its worktree has no such folder, and what was made for it is removed.
    const untracked = add({ folder: join(repo, 'untracked') })
    runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(itemOf(missing.id)).toMatchObject({ phase: 'failed', phaseDetail: `Folder not found: ${join(repo, 'gone')}` }))
    await waitUntil(() => expect(itemOf(retired.id)).toMatchObject({ phase: 'failed', phaseDetail: 'retired-model is no longer offered' }))
    await waitUntil(() =>
      expect(itemOf(untracked.id)).toMatchObject({ phase: 'failed', phaseDetail: "The worktree has no untracked: it is not in the repository's last commit, so commit it first" }),
    )
    expect(git(repo, 'worktree', 'list')).not.toContain(untracked.id)
    expect(git(repo, 'branch', '--list', `orbit/shift-${untracked.id}`)).toBe('')
    await waitForStart(good.id)
    expect(itemOf(good.id).phase).toBe('working')
    expect(started()).toHaveLength(1)
    // A session its provider refuses fails with the provider's reason.
    claude.startError = new Error('Claude is not signed in')
    const refused = add({ task: 'Refused' })
    const run2 = runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(getRun(db, run2.id)!.items[0]).toMatchObject({ id: refused.id, phase: 'failed', phaseDetail: expect.stringContaining('Claude is not signed in') }))
  })

  it('stops a run: sessions are interrupted, a running check is aborted, and waiting items are stopped', async () => {
    const all = [add({ check: 'npm test' }), add(), add(), add(), add()]
    const run = runner.start(NIGHT_GROUP_ID)
    await waitUntil(() => expect(started()).toHaveLength(3))
    checkHeld = true
    finish(itemOf(all[0]!.id).runId!)
    await waitUntil(() => expect(itemOf(all[0]!.id).phase).toBe('checking'))
    await waitUntil(() => expect(checkCalls).toHaveLength(1))
    const working = [all[1]!, all[2]!].map((i) => itemOf(i.id).runId!)
    await runner.stop(run.id)
    expect(items().map((i) => i.phase)).toEqual(['stopped', 'stopped', 'stopped', 'stopped', 'stopped'])
    expect(checksAborted).toBe(1)
    expect(claude.callsOf('interrupt').map((c) => c.runId).sort()).toEqual([...working].sort())
    expect(getRun(db, run.id)).toMatchObject({ stopped: true })
    expect(shiftsState(db).past.map((r) => r.id)).toEqual([run.id])
    // The aborted check records nothing, and the stopped sessions' turn ends move nothing.
    expect(itemOf(all[0]!.id).check).toBeNull()
    await waitUntil(() => expect(working.map((id) => getSession(db, id)!.status)).toEqual(['interrupted', 'interrupted']))
    await runner.drain(all[1]!.id)
    expect(items().map((i) => i.phase)).toEqual(['stopped', 'stopped', 'stopped', 'stopped', 'stopped'])
    expect(started()).toHaveLength(3)
    expect(holds).toBe(0)
  })

  describe('Night shift on its schedule', () => {
    // Wednesday 2026-12-09 in Chicago (UTC-6): Night shift at 01:00 is 07:00 UTC; the workday starts at 09:00, 15:00 UTC.
    const at = (hour: number) => Date.UTC(2026, 11, 9, hour + 6)

    it('starts once for a slot Orbit was not running for, while its cutoff has not passed', async () => {
      const [a, b] = [add(), add()]
      clock = at(3)
      await runner.reconcile()
      const state = shiftsState(db)
      expect(state.active).toHaveLength(1)
      expect(state.active[0]).toMatchObject({ name: 'Night shift', startedAt: new Date(at(3)).toISOString() })
      expect(rowOf(a.id).stopStartingAt).toBe(at(9))
      expect(state.active[0]!.items.map((i) => i.id)).toEqual([a.id, b.id])
      // The slot it started for is used up.
      expect(getSetting(db, 'shifts.nightSlot')).toBe(String(at(1)))
      expect(state.groups[0]).toMatchObject({ id: NIGHT_GROUP_ID, items: [] })
      await waitUntil(() => expect(started()).toHaveLength(2))
      // A second catch-up that night starts nothing, even with something new in Night shift.
      const c = add()
      await runner.reconcile()
      expect(db.prepare('SELECT count(*) AS n FROM shift_runs').get()).toEqual({ n: 1 })
      expect(shiftsState(db).groups[0]!.items.map((i) => i.id)).toEqual([c.id])
      // Its next start is the next night's.
      expect(runner.nextNight()).toBe(at(25))
    })

    it('uses up a slot that came while Night shift was empty: work added after it waits for the next night', async () => {
      clock = at(1) + 60_000
      await runner.reconcile()
      expect(shiftsState(db).active).toEqual([])
      // Added that morning, then a wake, an unlock or a relaunch before the cutoff: nothing starts.
      const a = add()
      clock = at(3)
      await runner.reconcile()
      // A runner of the next launch sees the same.
      runner.close()
      runner = newRunner()
      await runner.reconcile()
      expect(db.prepare('SELECT count(*) AS n FROM shift_runs').get()).toEqual({ n: 0 })
      expect(shiftsState(db).groups[0]!.items.map((i) => i.id)).toEqual([a.id])
      expect(started()).toHaveLength(0)
      // The next night's slot starts it.
      clock = at(25) + 60_000
      await runner.reconcile()
      expect(shiftsState(db).active[0]!.items.map((i) => i.id)).toEqual([a.id])
    })

    it('starts on its timer when its time comes', async () => {
      const a = add()
      clock = at(1) - 300
      await runner.pump()
      expect(shiftsState(db).active).toEqual([])
      // The timer armed for 01:00 fires with the clock there.
      clock = at(1) + 1
      await waitUntil(() => expect(started()).toHaveLength(1))
      expect(shiftsState(db).active[0]).toMatchObject({ name: 'Night shift', startedAt: new Date(at(1) + 1).toISOString() })
      expect(rowOf(a.id).stopStartingAt).toBe(at(9))
    })

    it('stops starting items on its timer at the cutoff', async () => {
      const all = [add(), add(), add(), add()]
      clock = at(9) - 300
      runner.start(NIGHT_GROUP_ID)
      await runner.pump()
      await waitUntil(() => expect(started()).toHaveLength(3))
      expect(itemOf(all[3]!.id).phase).toBe('waiting')
      // Nothing else moves the runner: the timer armed for the cutoff does.
      clock = at(9)
      await waitUntil(() => expect(itemOf(all[3]!.id).phase).toBe('not_started'))
      expect(started()).toHaveLength(3)
    })

    it('stops starting items 12 hours on when Settings > Schedule has no work day', async () => {
      schedule = { ...schedule, days: [] }
      const a = add()
      clock = at(3)
      runner.start(NIGHT_GROUP_ID)
      expect(rowOf(a.id).stopStartingAt).toBe(at(15))
    })

    it('moved to a time already past today, starts nothing until that time comes again', async () => {
      const a = add()
      clock = at(14)
      await runner.reconcile()
      expect(shiftsState(db).active).toEqual([])
      // Moved to 10:00 at 14:00: today's 10:00 is not a slot Orbit missed.
      settings = { ...settings, nightTime: '10:00' }
      await runner.settingsChanged()
      await runner.reconcile()
      expect(shiftsState(db).active).toEqual([])
      expect(runner.nextNight()).toBe(at(34))
      clock = at(34) + 60_000
      await runner.reconcile()
      expect(shiftsState(db).active[0]!.items.map((i) => i.id)).toEqual([a.id])
    })

    it('starts nothing once the cutoff passed: the items stay in Night shift for the next night', async () => {
      const [a, b] = [add(), add()]
      clock = at(10)
      await runner.reconcile()
      const state = shiftsState(db)
      expect(state.active).toEqual([])
      expect(state.groups[0]!.items.map((i) => i.id)).toEqual([a.id, b.id])
      expect(started()).toHaveLength(0)
    })

    it('stops starting items at the cutoff: what still waits is not started, with why when it waited for its folder', async () => {
      const guarded = commitGuarded()
      const all = [add({ folder: guarded }), add(), add(), add(), add()]
      setBackgroundAccess((path) => !path.endsWith('guarded'))
      clock = at(3)
      await runner.reconcile()
      await waitUntil(() => expect(started()).toHaveLength(3))
      expect(itemOf(all[0]!.id)).toMatchObject({ phase: 'waiting', phaseDetail: waitingForAccess([]) })
      expect(itemOf(all[4]!.id)).toMatchObject({ phase: 'waiting', phaseDetail: null })
      clock = at(9)
      await runner.pump()
      expect(itemOf(all[0]!.id)).toMatchObject({ phase: 'not_started', phaseDetail: waitingForAccess([]) })
      expect(itemOf(all[4]!.id)).toMatchObject({ phase: 'not_started', phaseDetail: null })
      // Sessions already working carry on, and the run finishes once they settle.
      expect(items().slice(1, 4).map((i) => i.phase)).toEqual(['working', 'working', 'working'])
      expect(shiftsState(db).active).toHaveLength(1)
    })

    it('waits on a folder holding one macOS guards, which its session would read', async () => {
      const plain = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-shift-home-')))
      try {
        // Like home, which holds Documents: the folder itself may be read, the guarded one in it not yet.
        setBackgroundAccess(() => true, () => false, () => [join(plain, 'Documents')])
        const a = add({ folder: plain })
        runner.start(NIGHT_GROUP_ID)
        // A session in its folder would not open Documents, so Documents is named.
        const why = `Waiting for macOS to let Orbit into ${join(plain, 'Documents')}, in its folder: open a session in it once while you are here`
        await waitUntil(() => expect(itemOf(a.id)).toMatchObject({ phase: 'waiting', phaseDetail: why }))
        expect(started()).toHaveLength(0)
      } finally {
        rmSync(plain, { recursive: true, force: true })
      }
    })

    it('starts an item that waited for its folder once access arrives', async () => {
      const a = add({ folder: commitGuarded() })
      setBackgroundAccess((path) => !path.endsWith('guarded'))
      runner.start(NIGHT_GROUP_ID)
      await waitUntil(() => expect(itemOf(a.id)).toMatchObject({ phase: 'waiting', phaseDetail: waitingForAccess([]) }))
      expect(started()).toHaveLength(0)
      setBackgroundAccess(() => true)
      await runner.pump()
      await waitForStart(a.id)
      expect(itemOf(a.id)).toMatchObject({ phase: 'working', phaseDetail: null })
      expect(rowOf(a.id).workspace).toBe(join(workspacesDir(), a.id, 'guarded'))
      expect(started()[0]!.cfg.folder).toBe(rowOf(a.id).workspace)
    })
  })

  describe('after a restart', () => {
    /** Stands in a new runner over the same store, as the next launch builds one; the old one quit. */
    const relaunch = () => {
      runner.close()
      runner = newRunner()
    }

    it('finishes an item left working whose session’s turn ended while Orbit was away', async () => {
      const a = add({ check: 'npm test' })
      runner.start(NIGHT_GROUP_ID)
      await waitForStart(a.id)
      runner.close()
      // The turn ends with no runner to hear it.
      finish(itemOf(a.id).runId!)
      await waitUntil(() => expect(getSession(db, itemOf(a.id).runId!)!.status).toBe('idle'))
      expect(itemOf(a.id).phase).toBe('working')
      relaunch()
      await runner.reconcile()
      await waitUntil(() => expect(itemOf(a.id)).toMatchObject({ phase: 'done', check: { result: 'passed' } }))
      expect(checkCalls).toHaveLength(1)
    })

    it('runs a check a quit cut off again', async () => {
      const a = add({ check: 'npm test' })
      runner.start(NIGHT_GROUP_ID)
      await waitForStart(a.id)
      checkHeld = true
      finish(itemOf(a.id).runId!)
      await waitUntil(() => expect(checkCalls).toHaveLength(1))
      relaunch()
      expect(checksAborted).toBe(1)
      expect(itemOf(a.id)).toMatchObject({ phase: 'checking', check: null })
      checkHeld = false
      await runner.reconcile()
      await waitUntil(() => expect(itemOf(a.id)).toMatchObject({ phase: 'done', check: { result: 'passed' } }))
      expect(checkCalls).toHaveLength(2)
    })

    it('starts an item a quit cut off before its session took it again, in its worktree made afresh', async () => {
      const a = add()
      runner.start(NIGHT_GROUP_ID)
      await waitUntil(() => expect(started()).toHaveLength(1))
      const first = rowOf(a.id)
      writeFileSync(join(first.workspace!, 'value.txt'), 'half done\n')
      // As if the quit came between its worktree and its session: neither is on the row, and the worktree is on disk.
      db.prepare('UPDATE shift_items SET run_id = NULL, workspace = NULL, branch = NULL, base_commit = NULL WHERE id = ?').run(a.id)
      relaunch()
      await runner.reconcile()
      await waitUntil(() => expect(started()).toHaveLength(2))
      await runner.drain(a.id)
      expect(rowOf(a.id)).toMatchObject({ phase: 'working', workspace: first.workspace, branch: first.branch })
      expect(rowOf(a.id).runId).not.toBe(first.runId)
      expect(readFileSync(join(first.workspace!, 'value.txt'), 'utf8')).toBe('old\n')
    })

    it('puts an item whose start a quit cut off back to wait, removing its worktree', async () => {
      const a = add()
      // A quitting supervisor refuses the start, as it does every start once its quit begins.
      const held = holdStarts(() => {
        throw new Error('Orbit is quitting')
      })
      runner.start(NIGHT_GROUP_ID)
      await waitUntil(() => expect(held.entered).toBe(true))
      runner.close()
      held.release()
      await runner.drain(a.id)
      expect(rowOf(a.id)).toMatchObject({ phase: 'waiting', runId: null, workspace: null })
      expect(git(repo, 'worktree', 'list')).not.toContain(a.id)
      expect(git(repo, 'branch', '--list', `orbit/shift-${a.id}`)).toBe('')
    })

    it('removes what a crash left of a start no session took, though its item never starts again', async () => {
      const a = add()
      const run = runner.start(NIGHT_GROUP_ID)
      await waitUntil(() => expect(started()).toHaveLength(1))
      const first = rowOf(a.id)
      // As if Orbit died between its worktree and its session, and is opened again past the run's cutoff.
      db.prepare('UPDATE shift_items SET run_id = NULL, workspace = NULL, branch = NULL, base_commit = NULL WHERE id = ?').run(a.id)
      db.prepare('UPDATE shift_runs SET stop_starting_at = ? WHERE id = ?').run(Date.now() - 1000, run.id)
      relaunch()
      await runner.reconcile()
      await waitUntil(() => expect(itemOf(a.id).phase).toBe('not_started'))
      expect(git(repo, 'worktree', 'list')).not.toContain(a.id)
      expect(git(repo, 'branch', '--list', first.branch!)).toBe('')
      expect(started()).toHaveLength(1)
    })

    it('leaves an item whose session is still starting to that start', async () => {
      const a = add()
      // What its session does in its worktree once it has one.
      const held = holdStarts(() => writeFileSync(join(workspaceRoot(a.id), 'value.txt'), 'session work\n'))
      runner.start(NIGHT_GROUP_ID)
      await waitUntil(() => expect(held.entered).toBe(true))
      // A wake or an unlock catches up meanwhile.
      await runner.reconcile()
      held.release()
      await waitUntil(() => expect(started()).toHaveLength(1))
      await runner.drain(a.id)
      expect(started()).toHaveLength(1)
      expect(rowOf(a.id).phase).toBe('working')
      expect(rowOf(a.id).runId).toBe(itemStarted(started()[0]!).runId)
      expect(readFileSync(join(workspaceRoot(a.id), 'value.txt'), 'utf8')).toBe('session work\n')
    })

    it('fails an item left working whose session is gone', async () => {
      const a = add()
      runner.start(NIGHT_GROUP_ID)
      await waitUntil(() => expect(started()).toHaveLength(1))
      await runner.drain(a.id)
      db.prepare("UPDATE shift_items SET run_id = 'gone-run' WHERE id = ?").run(a.id)
      relaunch()
      await runner.reconcile()
      expect(itemOf(a.id)).toMatchObject({ phase: 'failed', phaseDetail: 'Its session is gone' })
    })
  })

  describe('keeping the Mac awake', () => {
    it('is held while an item works or is checked, and let go once none is', async () => {
      const a = add({ check: 'npm test' })
      const run = runner.start(NIGHT_GROUP_ID)
      await waitForStart(a.id)
      expect(holds).toBe(1)
      checkHeld = true
      finish(itemOf(a.id).runId!)
      await waitUntil(() => expect(checkCalls).toHaveLength(1))
      expect(holds).toBe(1)
      await runner.stop(run.id)
      expect(holds).toBe(0)
    })

    it('is never held with keep awake off', async () => {
      settings = { ...settings, keepAwake: false }
      const a = add()
      runner.start(NIGHT_GROUP_ID)
      await waitForStart(a.id)
      expect(holds).toBe(0)
      finish(itemOf(a.id).runId!)
      await waitUntil(() => expect(itemOf(a.id).phase).toBe('done'))
      expect(holds).toBe(0)
    })
  })

  describe('tidy', () => {
    /** An item of a run that finished eight days ago, in a worktree of its own with nothing in it: its worktree's root. */
    const oldItem = async (): Promise<string> =>
      (await finishedShiftItem(db, repo, { finishedAt: Date.now() - 8 * 86_400_000, task: 'Old work' })).ws!.root

    it('tidies items whose run finished long ago when a run finishes, and when it reconciles', async () => {
      const first = await oldItem()
      const a = add({ groupId: null })
      runner.start(groupItems(db, 'Exports', [a.id]).id)
      await waitForStart(a.id)
      expect(existsSync(first)).toBe(true)
      finish(itemOf(a.id).runId!)
      await waitUntil(() => expect(existsSync(first)).toBe(false))
      // That sweep ends before the next item is made, so the next sweep is a new one that reads it.
      await runner.tidy()
      // The run that just finished keeps its own worktree.
      expect(existsSync(workspaceRoot(a.id))).toBe(true)
      const second = await oldItem()
      const before = changes
      await runner.reconcile()
      // Both old items' branches go after their worktrees; the run that just finished keeps its branch.
      await waitUntil(() => expect(git(repo, 'branch', '--format=%(refname:short)').split('\n')).toEqual(['main', `orbit/shift-${a.id}`]))
      expect(existsSync(second)).toBe(false)
      // Its sessions' cards hear their worktree went.
      await runner.tidy()
      expect(changes).toBeGreaterThan(before)
      expect(logs).toEqual([])
    })

    it('sweeps only once the sessions run outside Orbit were read: one found used in a worktree keeps it', async () => {
      const root = await oldItem()
      let read = (): void => {}
      activityRead = new Promise<void>((resolve) => {
        read = resolve
      })
      runner.close()
      runner = newRunner()
      const sweep = runner.tidy()
      // One git start more, one after another, than an unheld sweep makes before it lists the processes in the worktree
      // (which branch is checked out there, then which files git is told not to check).
      for (let i = 0; i < 3; i++) await execFileAsync('git', ['--version'])
      expect(listings).toBe(0)
      // The first read finds a session the user went on with there yesterday, while Orbit was closed.
      createSessionRun(db, { instruction: 'x', provider: 'codex', model: 'gpt-6.2-sol', effort: null, permissionProfile: 'auto', folder: root })
      read()
      await sweep
      expect(existsSync(root)).toBe(true)
      expect(logs).toEqual([])
    })

    it('tidies nothing once closed', async () => {
      const root = await oldItem()
      runner.close()
      await runner.tidy()
      expect(existsSync(root)).toBe(true)
    })
  })

  it('leaves a session no shift owns alone', async () => {
    const other = await supervisor.startRun('claude', { text: 'Unrelated', images: [] }, { folder: repo })
    finish(other.id)
    await waitUntil(() => expect(getSession(db, other.id)!.status).toBe('idle'))
    runner.turnEnded(getSession(db, other.id) as Run)
    expect(changes).toBe(0)
    expect(logs).toEqual([])
  })
})
