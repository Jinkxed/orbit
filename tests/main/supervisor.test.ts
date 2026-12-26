// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatementSync } from 'node:sqlite'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { turnNotices } from '../../src/main/attention'
import type { ShowNotice } from '../../src/main/notices'
import { setBackgroundAccess } from '../../src/main/backgroundAccess'
import { checkGuardedRoot, FolderGrants, macOSBlocks } from '../../src/main/folderGrant'
import { dbPath, directoryIdentity } from '../../src/main/paths'
import { launchDirectory } from '../../src/main/tickets/policy'
import { FakeAdapter } from '../../src/main/providers/fake'
import type { NormalizedEvent } from '../../src/main/providers/types'
import { KEEPER_ANSWER_MS } from '../../src/main/keeper/trust'
import {
  CLAUDE_DISPOSE_MARGIN_MS,
  CODEX_DISPOSE_MARGIN_MS,
  CODEX_DISPOSE_MS,
  MessageNotDispatchedError,
  OLD_WATCHER_STOP_MS,
  QUIT_LET_GO_MS,
  RequestGoneError,
  SignInBeforeStartError,
  StoppedBeforeSendError,
  WriterHeldError,
} from '../../src/main/providers/types'
import { boardLayout, setPinned } from '../../src/main/store/board'
import { openDb } from '../../src/main/store/db'
import { runState } from '../../src/shared/runs'
import {
  appendEvent, createRun, getPending, getRun, keeperStateStore, listEventsForRun, markOutputSeen, openDeliveryMessage, runNotices, runTitle, setRunExtraFolders, setRunStatus, TOUCH_EVERY_MS,
} from '../../src/main/store/runs'
import { letRunsGo, NEVER_STARTED_COMMAND, QUITTING, RECORD_RETRIES, ROUTE_SWITCH_REFUSED, RunSupervisor, STOP_UNDER_WAY, type SupervisorOptions } from '../../src/main/supervisor'
import type { StoredAttachment } from '../../src/shared/attachments'
import { catalog, DEFAULT_MODEL, findModel, pickerRows, setDiscovered } from '../../src/shared/models'
import { msg, typed } from './helpers'
import { waitUntil } from '../processes'
import { insertOutbox } from '../../src/main/store/outbox'
import { deferred } from '../deferred'
import { markContinuedElsewhere, markFiled, setOwnRecord, trackOrbitSession, upsertExternalSession } from '../../src/main/store/external'
import type { SlashCommand } from '../../src/shared/commands'
import { RUN_FOLDERS_DAMAGED } from '../../src/shared/extraFolders'
import { workNoticeEnabled, type WorkNoticeKey } from '../../src/shared/workNotices'

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof fs>()
  return { ...actual, statSync: vi.fn(actual.statSync) }
})

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof fsp>()
  return { ...actual, stat: vi.fn(actual.stat), realpath: vi.fn(actual.realpath) }
})

let root: string
let db: DatabaseSync
let claude: FakeAdapter
let codex: FakeAdapter
/** How many times the supervisor told the board its sessions changed. */
let broadcasts: number
let sup: RunSupervisor

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-test-'))
  // The data root sits beside the projects, as in a real install: a folder inside it is Orbit's own.
  process.env['ORBIT_HOME'] = join(root, 'orbit-data')
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  codex = new FakeAdapter('codex')
  broadcasts = 0
  sup = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => void broadcasts++)
})

/** How many runs are stored. */
const runCount = () => (db.prepare('SELECT count(*) AS n FROM runs').get() as { n: number }).n
/** Every stored approval and question, oldest first, whatever its state. */
const allPending = () =>
  (db.prepare('SELECT id FROM pending_requests ORDER BY created_at, rowid').all() as { id: string }[]).map((r) => getPending(db, r.id)!)
/** Every stored event of every run, in run then sequence order. */
const allEvents = () =>
  (db.prepare('SELECT e.run_id, e.seq, e.payload FROM events e JOIN runs r ON r.id = e.run_id ORDER BY r.started_at, r.rowid, e.seq').all() as {
    run_id: string
    seq: number
    payload: string
  }[]).map((r) => ({ runId: r.run_id, seq: r.seq, event: JSON.parse(r.payload) as NormalizedEvent }))
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

describe('RunSupervisor', () => {
  it('announces opted-in live completions once and uses the blocked setting for turn failures', async () => {
    const show = vi.fn<ShowNotice>(async () => 'shown')
    const settings = new Map<WorkNoticeKey, string>()
    const endEvent = vi.fn((run: { id: string }, seq: number) => listEventsForRun(db, run.id, { afterSeq: seq - 1, uptoSeq: seq })[0])
    const busy = vi.fn(() => false)
    const viewing = vi.fn(() => false)
    const onTurnEnded = turnNotices({
      show, enabled: (key) => workNoticeEnabled(key, settings.get(key) ?? null), endEvent, busy, viewing,
      focused: () => true, log: vi.fn(),
    })
    claude = new FakeAdapter('claude')
    sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, { onTurnEnded })
    const run = await sup.startRun('claude', msg('Check the build'), { folder: root })
    const finish = () => {
      claude.emit(run.id, { type: 'message', role: 'assistant', text: 'The build passed.', final: true })
      claude.emit(run.id, { type: 'turn.completed' })
    }
    finish()
    expect(show).not.toHaveBeenCalled()
    expect(endEvent).not.toHaveBeenCalled()
    expect(busy).not.toHaveBeenCalled()
    expect(viewing).not.toHaveBeenCalled()

    settings.set('notices.finished', 'on')
    await sup.continueRun(run.id, msg('Check again'))
    finish()
    claude.emit(run.id, { type: 'turn.completed' })
    expect(show).toHaveBeenCalledExactlyOnceWith({ title: 'Agent turn finished', body: '', session: 'Check the build', link: `orbit://session/claude/fake-${run.id}` })
    expect(endEvent).toHaveBeenCalledTimes(1)

    await sup.continueRun(run.id, msg('Stop this turn'))
    claude.emit(run.id, { type: 'turn.completed', interrupted: true })
    await sup.continueRun(run.id, msg('Report an error'))
    claude.emit(run.id, { type: 'run.failed', message: 'A private provider error' })
    expect(show.mock.calls.map(([notice]) => notice.title)).toEqual(['Agent turn finished', 'Session failed'])
    expect(show.mock.calls[1]?.[0].body).toBe('Open the session for details.')

    await sup.continueRun(run.id, msg('Recovered after detaching'))
    claude.emit(run.id, { type: 'run.failed', message: 'An already reported error', replayed: true })
    settings.set('notices.blocked', 'off')
    await sup.continueRun(run.id, msg('Try again'))
    claude.emit(run.id, { type: 'run.failed', message: 'Another error' })
    expect(show).toHaveBeenCalledTimes(2)
    expect(endEvent).toHaveBeenCalledTimes(4)
  })

  it('startRun persists native_ref before first event', async () => {
    let seen: string | null | undefined
    claude.beforeStartResolves = (cfg) => {
      seen = getRun(db, cfg.runId)?.nativeRef
    }
    const run = await sup.startRun('claude', msg('Check the workbook for broken formulas and summarize'), { folder: root })
    expect(seen).toBe(`fake-${run.id}`)
    expect(getRun(db, run.id)?.nativeRef).toBe(`fake-${run.id}`)
    expect(run.title).toBe('Check the workbook for broken formulas…')
    expect(claude.callsOf('start')[0]?.cfg).toMatchObject({ model: DEFAULT_MODEL.claude.model, effort: 'high' })
  })

  it('rejects a project replacement during provider preparation before creating the session', async () => {
    const folder = join(root, 'app')
    mkdirSync(folder)
    const start = claude.start.bind(claude)
    claude.start = (...args) => {
      renameSync(folder, folder + '-old')
      mkdirSync(folder)
      return start(...args)
    }
    const run = await sup.startRun('claude', msg('first'), { folder })
    expect(run.error).toContain('folder changed')
    expect(claude.sessionsCreated).toBe(0)
    expect(launchDirectory(db, run.id)).toBeUndefined()
  })

  it('reads only the target folder for cold, warm and simultaneous sends, and refuses a deleted project', async () => {
    const folder = join(root, 'project')
    mkdirSync(folder)
    const counts = () => [vi.mocked(fsp.stat), vi.mocked(fsp.realpath), vi.mocked(fs.statSync)]
      .map((read) => read.mock.calls.filter(([path]) => path === folder).length)
    const run = await sup.startRun('claude', msg('Cold'), { folder })
    expect(counts()).toEqual([1, 1, 2])
    expect(claude.sessionsCreated).toBe(1)
    claude.emit(run.id, { type: 'turn.completed' })
    await sup.continueRun(run.id, msg('Warm'))
    expect(counts()).toEqual([2, 2, 2])
    await Promise.all([sup.continueRun(run.id, msg('Concurrent A')), sup.continueRun(run.id, msg('Concurrent B'))])
    expect(counts()).toEqual([4, 4, 2])
    expect(claude.sessionsCreated).toBe(1)
    claude.emit(run.id, { type: 'turn.completed' })
    rmSync(folder, { recursive: true })
    await sup.continueRun(run.id, msg('Gone'))
    expect(getRun(db, run.id)?.error).toContain('Folder not found')
    expect(claude.callsOf('send')).toHaveLength(3)
    expect(claude.sessionsCreated).toBe(1)
  })

  it('refuses a project symlink retargeted after preliminary reads and before native creation', async () => {
    const first = join(root, 'first')
    const second = join(root, 'second')
    const folder = join(root, 'project')
    mkdirSync(first)
    mkdirSync(second)
    symlinkSync(first, folder)
    const start = claude.start.bind(claude)
    claude.start = (...args) => {
      unlinkSync(folder)
      symlinkSync(second, folder)
      return start(...args)
    }
    const run = await sup.startRun('claude', msg('First'), { folder })
    expect(run.error).toContain('project folder changed')
    expect(claude.sessionsCreated).toBe(0)
    expect(launchDirectory(db, run.id)).toBeUndefined()
  })

  it.each(['Stop', 'quit'] as const)('lets %s refuse a warm reply while its project read is pending', async (action) => {
    const run = await sup.startRun('claude', msg('Start'), { folder: root })
    claude.emit(run.id, { type: 'turn.completed' })
    const entered = deferred()
    const release = deferred()
    const stat = vi.mocked(fsp.stat)
    const read = stat.getMockImplementation()!
    stat.mockImplementationOnce(async (...args) => {
      entered.resolve()
      await release.promise
      return read(...args)
    })
    try {
      const refused = expect(sup.continueRun(run.id, msg('Pending reply')))
        .rejects.toThrow(action === 'Stop' ? STOP_UNDER_WAY : QUITTING)
      await entered.promise
      if (action === 'Stop') await sup.interrupt(run.id)
      else sup.closeForQuit()
      await refused
      expect(claude.callsOf('resume')).toEqual([])
      expect(claude.callsOf('send')).toEqual([])
    } finally {
      release.resolve()
    }
  })

  it.each(['send', 'terminal', 'voice'])('drops standing authorization when %s restarts elsewhere and the original folder returns', async (via) => {
    const folder = join(root, 'project')
    mkdirSync(folder)
    const adapter = via === 'voice' ? codex : claude
    const run = await sup.startRun(adapter.provider, msg('first'), { folder })
    adapter.emit(run.id, { type: 'turn.completed' })
    renameSync(folder, folder + '-old')
    mkdirSync(folder)
    const resume = adapter.resume.bind(adapter)
    adapter.resume = (cfg, signal, beforeResume?: () => void) => {
      beforeResume?.()
      return resume(cfg, signal)
    }
    if (via === 'terminal') await sup.openTerminal(run.id)
    else if (via === 'voice') await sup.holdForVoice(run.id, run.nativeRef!)
    else await sup.continueRun(run.id, msg('new process'))
    renameSync(folder, folder + '-other')
    renameSync(folder + '-old', folder)
    expect(launchDirectory(db, run.id)).toBeNull()
  })

  it('records the project on launch and never backfills an older live session from the path on resume', async () => {
    const run = await sup.startRun('claude', msg('first'), { folder: root })
    expect(launchDirectory(db, run.id)).toBe(directoryIdentity(root))
    claude.emit(run.id, { type: 'turn.completed' })
    db.prepare('DELETE FROM tracker_run_folders WHERE run_id = ?').run(run.id)
    await sup.continueRun(run.id, msg('another turn'))
    expect(launchDirectory(db, run.id)).toBeUndefined()
  })

  it('drivesSession: a running turn, or an idle run whose live process Orbit still holds (a background agent asking)', async () => {
    const run = await sup.startRun('claude', msg('Run the pipeline in the background'), { folder: root })
    const ref = getRun(db, run.id)!.nativeRef!
    expect(sup.drivesSession('claude', ref)).toBe(true)
    claude.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)!.status).toBe('idle')
    // An adapter that cannot tell counts only a running turn.
    expect(sup.drivesSession('claude', ref)).toBe(false)
    const live = new Set([run.id])
    Object.assign(claude, { holdsLive: (id: string) => live.has(id) })
    expect(sup.drivesSession('claude', ref)).toBe(true)
    expect(sup.drivesSession('codex', ref)).toBe(false)
    expect(sup.drivesSession('claude', 'someone-elses-session')).toBe(false)
    live.clear()
    expect(sup.drivesSession('claude', ref)).toBe(false)
    // Stopped with its child still alive (Stop interrupts the turn, a background agent goes on): its requests open no
    // pending on an ended run, so the session is not Orbit's to answer and the hook shows them.
    live.add(run.id)
    await sup.interrupt(run.id)
    expect(getRun(db, run.id)!.status).toBe('interrupted')
    expect(sup.drivesSession('claude', ref)).toBe(false)
  })

  it('a fast run is stored fast and starts and resumes fast; a model without fast mode refuses it before any row', async () => {
    const run = await sup.startRun('claude', msg('Quick one'), { folder: root, model: 'claude-opus-5-5', fast: true })
    expect(run.fast).toBe(true)
    expect(claude.callsOf('start')[0]?.cfg).toMatchObject({ model: 'claude-opus-5-5', fast: true })
    claude.emit(run.id, { type: 'run.failed', message: 'boom' })
    await sup.continueRun(run.id, msg('again'))
    expect(claude.callsOf('resume')[0]?.cfg).toMatchObject({ fast: true })

    const standard = await sup.startRun('codex', msg('Slow is fine'), { folder: root })
    expect(standard.fast).toBe(false)
    expect(codex.callsOf('start')[0]?.cfg).toMatchObject({ fast: false })

    const before = runCount()
    await expect(sup.startRun('claude', msg('Fast haiku'), { folder: root, model: 'claude-haiku-5-5', fast: true })).rejects.toThrow(
      'Fast mode is not available on claude-haiku-5-5',
    )
    expect(runCount()).toBe(before)
  })

  it('a fast run the CLI runs at standard speed is recorded standard, and resumes without asking for fast mode', async () => {
    const run = await sup.startRun('claude', msg('Quick one'), { folder: root, model: 'claude-opus-5-5', fast: true })
    // A temporary fallback (a cooldown, credits run out) is recorded and said, and the run stays fast.
    claude.emit(run.id, { type: 'speed.standard', message: 'standard speed for now', temporary: true })
    expect(getRun(db, run.id)?.fast).toBe(true)
    claude.emit(run.id, { type: 'speed.standard', message: 'standard speed' })
    expect(getRun(db, run.id)?.fast).toBe(false)
    expect(listEventsForRun(db, run.id).map((e) => e.type)).toContain('speed.standard')
    claude.emit(run.id, { type: 'run.failed', message: 'boom' })
    await sup.continueRun(run.id, msg('again'))
    expect(claude.callsOf('resume')[0]?.cfg).toMatchObject({ fast: false })
  })

  it('a notice, a speed change or an effort change tells the run\'s thread view (onThreadChanged)', async () => {
    const changed: string[] = []
    const s = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, { onThreadChanged: (run) => void changed.push(run.id) })
    const run = await s.startRun('claude', msg('Go'), { folder: root, model: 'claude-opus-5-5' })
    claude.emit(run.id, { type: 'speed.standard', message: 'standard for now', temporary: true })
    s.setFast(run.id, true)
    s.setFast(run.id, true) // no change: nothing to tell
    expect(changed).toEqual([run.id, run.id])
    await s.setEffort(run.id, 'max')
    await s.setEffort(run.id, 'max') // no change: nothing to tell
    expect(changed).toEqual([run.id, run.id, run.id])
    claude.emit(run.id, { type: 'notice', message: 'skills wait' })
    expect(changed).toEqual([run.id, run.id, run.id, run.id])
  })

  it('setFast stores the speed, tells the adapter, and later resumes name it either way; refused where it cannot apply', async () => {
    const calls: [string, boolean][] = []
    claude.setFast = (runId, fast) => void calls.push([runId, fast])
    const run = await sup.startRun('claude', msg('Quick one'), { folder: root, model: 'claude-opus-5-5' })
    sup.setFast(run.id, true)
    expect(getRun(db, run.id)?.fast).toBe(true)
    sup.setFast(run.id, true) // no change: nothing to tell
    sup.setFast(run.id, false)
    expect(calls).toEqual([[run.id, true], [run.id, false]])
    claude.emit(run.id, { type: 'run.failed', message: 'boom' })
    await sup.continueRun(run.id, msg('again'))
    // An Orbit run names its speed on resume even when standard, so a speed turned off sticks.
    expect(claude.callsOf('resume')[0]?.cfg).toMatchObject({ fast: false })

    const haiku = await sup.startRun('claude', msg('Small'), { folder: root, model: 'claude-haiku-5-5' })
    expect(() => sup.setFast(haiku.id, true)).toThrow('Fast mode is not available on claude-haiku-5-5')
    const outside = createRun(db, {
      instruction: 'Outside', provider: 'claude', model: 'claude-opus-5-5', effort: null,
      permissionProfile: 'auto', folder: '/tmp', origin: 'external',
    })
    expect(() => sup.setFast(outside.id, true)).toThrow('Fast mode is not available')
    expect(getRun(db, outside.id)?.fast).toBe(false)
  })

  it('a fast run on a model the catalog no longer lists with fast mode can still turn it off, never on', async () => {
    const calls: boolean[] = []
    codex.setFast = (_runId, fast) => void calls.push(fast)
    const run = await sup.startRun('codex', msg('Go'), { folder: root, model: 'gpt-6.2-sol', fast: true })
    setDiscovered({ codex: [{ id: 'gpt-6.2-sol', provider: 'codex', label: 'GPT-6.2 Sol', current: true }] })
    sup.setFast(run.id, false)
    expect(getRun(db, run.id)?.fast).toBe(false)
    expect(() => sup.setFast(run.id, true)).toThrow('Fast mode is not available on gpt-6.2-sol')
    expect(getRun(db, run.id)?.fast).toBe(false)
    expect(calls).toEqual([false])
  })

  it('a speed changed while the session is being started reaches it once the start returns', async () => {
    const calls: [string, boolean][] = []
    claude.setFast = (runId, fast) => void calls.push([runId, fast])
    // Chad picks Fast while the adapter is still starting the session (an adapter with no session yet drops it).
    claude.beforeStartResolves = (cfg) => sup.setFast(cfg.runId, true)
    const run = await sup.startRun('claude', msg('Go'), { folder: root, model: 'claude-opus-5-5' })
    expect(getRun(db, run.id)?.fast).toBe(true)
    // Once from setFast (dropped by a real adapter with no session), once more after the start made the session.
    expect(calls).toEqual([[run.id, true], [run.id, true]])
  })

  it('setEffort tells the adapter, stores the effort, and later resumes name it; refused where it cannot apply', async () => {
    const calls: [string, string | null][] = []
    claude.setEffort = (runId, effort) => void calls.push([runId, effort])
    const run = await sup.startRun('claude', msg('Think'), { folder: root, model: 'claude-opus-5-5' })
    expect(run.effort).toBe('high')
    broadcasts = 0
    await sup.setEffort(run.id, 'max')
    expect(getRun(db, run.id)?.effort).toBe('max')
    expect(broadcasts).toBe(1)
    await sup.setEffort(run.id, 'max') // no change: nothing to tell
    await sup.setEffort(run.id, 'low')
    expect(calls).toEqual([[run.id, 'max'], [run.id, 'low']])
    claude.emit(run.id, { type: 'run.failed', message: 'boom' })
    await sup.continueRun(run.id, msg('again'))
    expect(claude.callsOf('resume')[0]?.cfg).toMatchObject({ effort: 'low' })

    // Codex takes ultra; Claude does not.
    await expect(sup.setEffort(run.id, 'ultra')).rejects.toThrow('Unknown effort ultra for claude-opus-5-5')
    expect(getRun(db, run.id)?.effort).toBe('low')
    const outside = createRun(db, {
      instruction: 'Outside', provider: 'claude', model: 'claude-opus-5-5', effort: null,
      permissionProfile: 'auto', folder: '/tmp', origin: 'external',
    })
    await expect(sup.setEffort(outside.id, 'high')).rejects.toThrow('Effort is not available on claude-opus-5-5')
    const unlisted = createRun(db, {
      instruction: 'Old model', provider: 'claude', model: 'claude-opus-4-1', effort: 'high',
      permissionProfile: 'auto', folder: '/tmp',
    })
    await expect(sup.setEffort(unlisted.id, 'low')).rejects.toThrow('Effort is not available on claude-opus-4-1')
    expect(getRun(db, outside.id)?.effort).toBeNull()
    expect(getRun(db, unlisted.id)?.effort).toBe('high')
    expect(calls).toHaveLength(2)
  })

  it('an effort the CLI refuses mid-session is not kept: the run goes back to its effort before', async () => {
    const seen: (string | null | undefined)[] = []
    codex.setEffort = async () => {
      // Stored before the adapter hears it, so a session starting meanwhile reads it.
      seen.push(getRun(db, run.id)?.effort)
      throw new Error('refused')
    }
    const run = await sup.startRun('codex', msg('Think'), { folder: root, model: 'gpt-6.2-sol', effort: 'medium' })
    await expect(sup.setEffort(run.id, 'xhigh')).rejects.toThrow('refused')
    expect(seen).toEqual(['xhigh'])
    expect(getRun(db, run.id)?.effort).toBe('medium')
  })

  it('effort changes run one at a time: each refusal goes back to the effort in force when it began, and the views hear it', async () => {
    const changed: string[] = []
    let views = 0
    const s = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => void views++, {
      onThreadChanged: (run) => void changed.push(run.id),
    })
    const refusals: ((err: Error) => void)[] = []
    codex.setEffort = () => new Promise<void>((_, reject) => void refusals.push(reject))
    const run = await s.startRun('codex', msg('Think'), { folder: root, model: 'gpt-6.2-sol', effort: 'high' })
    changed.length = 0
    views = 0
    // Two picks, both refused: the second starts only once the first is settled.
    const low = s.setEffort(run.id, 'low')
    const xhigh = s.setEffort(run.id, 'xhigh')
    await vi.waitFor(() => expect(refusals).toHaveLength(1))
    expect(getRun(db, run.id)?.effort).toBe('low')
    refusals[0]!(new Error('refused low'))
    await expect(low).rejects.toThrow('refused low')
    await vi.waitFor(() => expect(refusals).toHaveLength(2))
    expect(getRun(db, run.id)?.effort).toBe('xhigh')
    refusals[1]!(new Error('refused xhigh'))
    await expect(xhigh).rejects.toThrow('refused xhigh')
    // Back to what the CLI runs, never to low, which it refused.
    expect(getRun(db, run.id)?.effort).toBe('high')
    // Stored, then put back, for each: the thread view and the board hear all four.
    expect(changed).toEqual([run.id, run.id, run.id, run.id])
    expect(views).toBe(4)

    codex.setEffort = async () => {}
    await s.setEffort(run.id, 'medium')
    expect(getRun(db, run.id)?.effort).toBe('medium')
  })

  it('a send waits for the effort picks made before it, and is not failed by one refused', async () => {
    const pending: (() => void)[] = []
    const told: (string | null)[] = []
    codex.setEffort = (_runId, effort) =>
      new Promise<void>((resolve, reject) => {
        told.push(effort)
        pending.push(effort === 'low' ? () => reject(new Error('refused')) : resolve)
      })
    const run = await sup.startRun('codex', msg('Think'), { folder: root, model: 'gpt-6.2-sol', effort: 'high' })
    const low = sup.setEffort(run.id, 'low').catch(() => {})
    const max = sup.setEffort(run.id, 'max')
    const sent = sup.continueRun(run.id, msg('Next'))
    await new Promise((r) => setTimeout(r, 10))
    expect(codex.callsOf('send')).toEqual([])
    pending.shift()!()
    await vi.waitFor(() => expect(told).toEqual(['low', 'max']))
    expect(codex.callsOf('send')).toEqual([])
    pending.shift()!()
    await Promise.all([low, max, sent])
    expect(codex.callsOf('send')).toHaveLength(1)
    expect(getRun(db, run.id)?.effort).toBe('max')
  })

  it("setModel stores the new model with the effort and speed it takes, tells the adapter in that order, and later resumes name it", async () => {
    const told: string[] = []
    claude.setModel = (_runId, model) => void told.push(`model ${model}`)
    claude.setFast = (_runId, fast) => void told.push(`fast ${fast}`)
    claude.setEffort = (_runId, effort) => void told.push(`effort ${effort}`)
    const run = await sup.startRun('claude', msg('Go'), { folder: root, model: 'claude-opus-5-5', effort: 'max', fast: true })
    broadcasts = 0
    // Sonnet takes max but has no fast mode: the effort carries, Fast drops.
    await sup.setModel(run.id, 'claude-sonnet-5-5')
    expect(getRun(db, run.id)).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'max', fast: false })
    expect(told).toEqual(['model claude-sonnet-5-5', 'fast false'])
    expect(broadcasts).toBe(1)
    await sup.setModel(run.id, 'claude-sonnet-5-5') // no change: nothing to tell
    expect(told).toHaveLength(2)
    claude.emit(run.id, { type: 'run.failed', message: 'boom' })
    await sup.continueRun(run.id, msg('again'))
    expect(claude.callsOf('resume')[0]?.cfg).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'max', fast: false })
  })

  it('a model switch resets an effort the new model does not take to its default, and a default-effort run gets the default', async () => {
    const told: (string | null)[] = []
    claude.setModel = (_runId, model) => void told.push(model)
    claude.setEffort = (_runId, effort) => void told.push(effort)
    // Stored outside the checks (an effort Claude does not take, as a run from before a catalog change could hold).
    const odd = createRun(db, {
      instruction: 'Odd', provider: 'claude', model: 'claude-opus-5-5', effort: 'ultra',
      permissionProfile: 'auto', folder: '/tmp',
    })
    await sup.setModel(odd.id, 'claude-haiku-5-5')
    expect(getRun(db, odd.id)).toMatchObject({ model: 'claude-haiku-5-5', effort: 'high' })
    const plain = createRun(db, {
      instruction: 'Plain', provider: 'claude', model: 'claude-opus-5-5', effort: null,
      permissionProfile: 'auto', folder: '/tmp',
    })
    await sup.setModel(plain.id, 'claude-fable-5-2')
    expect(getRun(db, plain.id)).toMatchObject({ model: 'claude-fable-5-2', effort: 'high' })
    // The model first, then the effort it brought.
    expect(told).toEqual(['claude-haiku-5-5', 'high', 'claude-fable-5-2', 'high'])
  })

  it("setModel refuses another provider's model, a model outside the catalog, and an outside session's run", async () => {
    const run = await sup.startRun('codex', msg('Go'), { folder: root, model: 'gpt-6.2-sol' })
    await expect(sup.setModel(run.id, 'claude-opus-5-5')).rejects.toThrow('claude-opus-5-5 is not a codex model')
    await expect(sup.setModel(run.id, 'gpt-9')).rejects.toThrow('gpt-9 is not a codex model')
    const outside = createRun(db, {
      instruction: 'Outside', provider: 'codex', model: 'gpt-6.2-sol', effort: null,
      permissionProfile: 'auto', folder: '/tmp', origin: 'external',
    })
    await expect(sup.setModel(outside.id, 'gpt-6.2-astra')).rejects.toThrow('Switching model is not available on gpt-6.2-sol')
    expect(getRun(db, run.id)?.model).toBe('gpt-6.2-sol')
    expect(getRun(db, outside.id)?.model).toBe('gpt-6.2-sol')
  })

  it("setModel keeps a session on its route: OpenRouter's models switch among themselves, never with Codex's own", async () => {
    const own = await sup.startRun('codex', msg('Go'), { folder: root, model: 'gpt-6.2-sol' })
    await expect(sup.setModel(own.id, 'openrouter/auto')).rejects.toThrow(ROUTE_SWITCH_REFUSED)
    const routed = await sup.startRun('codex', msg('Go'), { folder: root, model: 'openrouter/auto-code', effort: null })
    await expect(sup.setModel(routed.id, 'gpt-6.2-sol')).rejects.toThrow(ROUTE_SWITCH_REFUSED)
    await sup.setModel(routed.id, 'openrouter/auto')
    expect(getRun(db, own.id)?.model).toBe('gpt-6.2-sol')
    expect(getRun(db, routed.id)?.model).toBe('openrouter/auto')
  })

  it("startRun refuses a model its adapter cannot start now before writing anything", async () => {
    codex.checkModel = async (model) => {
      if (model.startsWith('openrouter/')) throw new Error('Add an OpenRouter key in Settings > Providers to use OpenRouter Auto and Auto Code')
    }
    await expect(sup.startRun('codex', msg('Go'), { folder: root, model: 'openrouter/auto-code', effort: null })).rejects.toThrow('Add an OpenRouter key')
    expect(runCount()).toBe(0)
    expect(codex.calls.filter((c) => c.method === 'start')).toEqual([])
    await sup.startRun('codex', msg('Go'), { folder: root, model: 'gpt-6.2-sol' })
    expect(runCount()).toBe(1)
  })

  it('setModel takes an older model of the provider, which pickers show only when checked in Settings', async () => {
    setDiscovered({
      codex: [
        { id: 'gpt-6.2-sol', provider: 'codex', label: 'GPT-6.2 Sol', fast: true, current: true },
        { id: 'gpt-6-sol', provider: 'codex', label: 'GPT-6 Sol', fast: true, current: false },
      ],
    })
    const run = await sup.startRun('codex', msg('Go'), { folder: root, model: 'gpt-6.2-sol' })
    await sup.setModel(run.id, 'gpt-6-sol')
    expect(getRun(db, run.id)?.model).toBe('gpt-6-sol')
  })

  it('a run on a model that takes no effort still switches model and speed; only its effort is refused', async () => {
    setDiscovered({
      claude: [
        { id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', fast: true, current: true },
        { id: 'claude-haiku-4-5-20251001', provider: 'claude', label: 'Haiku 4.5', efforts: [], fast: true, current: true },
      ],
    })
    const run = await sup.startRun('claude', msg('Go'), { folder: root, model: 'claude-opus-5-5' })
    await sup.setModel(run.id, 'claude-haiku-4-5-20251001')
    expect(getRun(db, run.id)).toMatchObject({ model: 'claude-haiku-4-5-20251001', effort: null })
    sup.setFast(run.id, true)
    expect(getRun(db, run.id)?.fast).toBe(true)
    await expect(sup.setEffort(run.id, 'high')).rejects.toThrow('Effort is not available on claude-haiku-4-5-20251001')
    await sup.setModel(run.id, 'claude-opus-5-5')
    expect(getRun(db, run.id)).toMatchObject({ model: 'claude-opus-5-5', effort: 'high', fast: true })
  })

  it("a switch to a model whose default effort is none tells the adapter none, so the session leaves the old effort", async () => {
    setDiscovered({
      claude: [
        { id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', fast: true, current: true },
        { id: 'claude-haiku-4-5-20251001', provider: 'claude', label: 'Haiku 4.5', efforts: [], current: true },
      ],
      codex: [
        { id: 'gpt-6.2-sol', provider: 'codex', label: 'GPT-6.2 Sol', fast: true, current: true },
        { id: 'gpt-6-luna', provider: 'codex', label: 'GPT-6 Luna', efforts: ['low', 'medium', 'xhigh', 'max'], current: true },
      ],
    })
    const told: [string, string | null][] = []
    claude.setEffort = (_runId, effort) => void told.push(['claude', effort])
    codex.setEffort = (_runId, effort) => void told.push(['codex', effort])
    const opus = await sup.startRun('claude', msg('Go'), { folder: root, model: 'claude-opus-5-5', effort: 'high' })
    await sup.setModel(opus.id, 'claude-haiku-4-5-20251001')
    expect(getRun(db, opus.id)?.effort).toBeNull()
    // A saved Luna lists efforts but no default of its own, nor Codex's (high): switched from Sol at ultra, which Luna
    // does not take, it is stored and told a level it takes (replacementEffort), never none.
    const sol = await sup.startRun('codex', msg('Go'), { folder: root, model: 'gpt-6.2-sol', effort: 'ultra' })
    await sup.setModel(sol.id, 'gpt-6-luna')
    expect(getRun(db, sol.id)?.effort).toBe('medium')
    expect(told).toEqual([['claude', null], ['codex', 'medium']])
    // A run already at none hears nothing more.
    await sup.setModel(opus.id, 'claude-opus-5-5')
    await sup.setModel(opus.id, 'claude-haiku-4-5-20251001')
    expect(told).toEqual([['claude', null], ['codex', 'medium'], ['claude', 'high'], ['claude', null]])
  })

  it('a switch during the start to a model whose default effort is none reaches the session once the start returns', async () => {
    setDiscovered({
      claude: [
        { id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', fast: true, current: true },
        { id: 'claude-haiku-4-5-20251001', provider: 'claude', label: 'Haiku 4.5', efforts: [], current: true },
      ],
    })
    const told: (string | null)[] = []
    claude.setEffort = (_runId, effort) => void told.push(effort)
    claude.beforeStartResolves = (cfg) => void sup.setModel(cfg.runId, 'claude-haiku-4-5-20251001')
    const run = await sup.startRun('claude', msg('Go'), { folder: root, model: 'claude-opus-5-5', effort: 'high' })
    expect(claude.callsOf('start')[0]?.cfg).toMatchObject({ effort: 'high' })
    expect(getRun(db, run.id)?.effort).toBeNull()
    // Once from setModel (dropped by a real adapter with no session), once more after the start made the session.
    expect(told).toEqual([null, null])
  })

  it('a model the CLI refuses is not kept: the run goes back to its model, effort and speed, and a send still goes', async () => {
    const seen: (string | undefined)[] = []
    claude.setModel = async () => {
      // Stored before the adapter hears it, so a session starting meanwhile reads it.
      seen.push(getRun(db, run.id)?.model)
      throw new Error('refused')
    }
    const fastCalls: boolean[] = []
    claude.setFast = (_runId, fast) => void fastCalls.push(fast)
    const run = await sup.startRun('claude', msg('Go'), { folder: root, model: 'claude-opus-5-5', effort: 'xhigh', fast: true })
    await expect(sup.setModel(run.id, 'claude-haiku-5-5')).rejects.toThrow('refused')
    expect(seen).toEqual(['claude-haiku-5-5'])
    expect(getRun(db, run.id)).toMatchObject({ model: 'claude-opus-5-5', effort: 'xhigh', fast: true })
    // Never told to drop Fast for a model it did not switch to.
    expect(fastCalls).toEqual([])
    await sup.continueRun(run.id, msg('Next'))
    expect(claude.callsOf('send')).toHaveLength(1)
  })

  it('a refused model switch keeps a Fast toggle made while it was out', async () => {
    let refuse!: (err: Error) => void
    codex.setModel = () => new Promise<void>((_, reject) => (refuse = reject))
    const run = await sup.startRun('codex', msg('Go'), { folder: root, model: 'gpt-6.2-sol', effort: 'medium' })
    const switched = sup.setModel(run.id, 'gpt-6.2-astra')
    await vi.waitFor(() => expect(refuse).toBeDefined())
    sup.setFast(run.id, true)
    refuse(new Error('refused'))
    await expect(switched).rejects.toThrow('refused')
    expect(getRun(db, run.id)).toMatchObject({ model: 'gpt-6.2-sol', effort: 'medium', fast: true })
  })

  it("a switch whose effort the new model does not take names that model's own default, stored and told", async () => {
    const codexWith = (astraEfforts: string[]) =>
      setDiscovered({
        codex: [
          { id: 'gpt-6.2-sol', provider: 'codex', label: 'GPT-6.2 Sol', fast: true, current: true, defaultEffort: 'high' },
          { id: 'gpt-6.2-astra', provider: 'codex', label: 'GPT-6.2 Astra', efforts: astraEfforts, current: true, defaultEffort: 'low' },
          { id: 'gpt-6-luna', provider: 'codex', label: 'GPT-6 Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], current: true, defaultEffort: 'medium' },
        ],
      })
    codexWith(['low', 'medium', 'high'])
    const told: string[] = []
    codex.setModel = (_runId, model) => void told.push(`model ${model}`)
    codex.setEffort = (_runId, effort) => void told.push(`effort ${effort}`)
    const run = await sup.startRun('codex', msg('Go'), { folder: root, model: 'gpt-6.2-sol', effort: 'ultra' })
    await sup.setModel(run.id, 'gpt-6-luna')
    expect(getRun(db, run.id)).toMatchObject({ model: 'gpt-6-luna', effort: 'medium' })
    // Astra takes medium: it carries, and the adapter hears only the model.
    await sup.setModel(run.id, 'gpt-6.2-astra')
    expect(getRun(db, run.id)).toMatchObject({ model: 'gpt-6.2-astra', effort: 'medium' })
    expect(told).toEqual(['model gpt-6-luna', 'effort medium', 'model gpt-6.2-astra'])
    // Back to Luna, then to an Astra that does not take medium: Astra's own default.
    await sup.setModel(run.id, 'gpt-6-luna')
    codexWith(['low', 'high'])
    await sup.setModel(run.id, 'gpt-6.2-astra')
    expect(getRun(db, run.id)).toMatchObject({ model: 'gpt-6.2-astra', effort: 'low' })
    expect(told.slice(3)).toEqual(['model gpt-6-luna', 'model gpt-6.2-astra', 'effort low'])
    claude.emit(run.id, { type: 'run.failed', message: 'boom' })
    codex.emit(run.id, { type: 'run.failed', message: 'boom' })
    await sup.continueRun(run.id, msg('again'))
    expect(codex.callsOf('resume')[0]?.cfg).toMatchObject({ model: 'gpt-6.2-astra', effort: 'low' })
  })

  it('an effort refused after a model switch takes the run back to its model and effort, in store and session alike', async () => {
    setDiscovered({
      codex: [
        { id: 'gpt-6.2-sol', provider: 'codex', label: 'GPT-6.2 Sol', fast: true, current: true },
        { id: 'gpt-6-luna', provider: 'codex', label: 'GPT-6 Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], current: true, defaultEffort: 'medium' },
      ],
    })
    const told: string[] = []
    codex.setModel = (_runId, model) => void told.push(`model ${model}`)
    codex.setFast = (_runId, fast) => void told.push(`fast ${fast}`)
    codex.setEffort = async (_runId, effort) => {
      told.push(`effort ${effort}`)
      throw new Error('effort refused')
    }
    const run = await sup.startRun('codex', msg('Go'), { folder: root, model: 'gpt-6.2-sol', effort: 'ultra', fast: true })
    await expect(sup.setModel(run.id, 'gpt-6-luna')).rejects.toThrow('effort refused')
    expect(getRun(db, run.id)).toMatchObject({ model: 'gpt-6.2-sol', effort: 'ultra', fast: true })
    // The session went to Luna without Fast, then hears Sol and Fast again; its effort never left ultra.
    expect(told).toEqual(['model gpt-6-luna', 'fast false', 'effort medium', 'model gpt-6.2-sol', 'fast true'])
  })

  it('a Fast toggle made while a refused switch goes back to its model is the speed the session is left at', async () => {
    setDiscovered({
      codex: [
        { id: 'gpt-6.2-sol', provider: 'codex', label: 'GPT-6.2 Sol', fast: true, current: true },
        { id: 'gpt-6-luna', provider: 'codex', label: 'GPT-6 Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], current: true, defaultEffort: 'medium' },
      ],
    })
    const fastTold: boolean[] = []
    let back!: () => void
    codex.setModel = (_runId, model) => (model === 'gpt-6.2-sol' ? new Promise<void>((resolve) => (back = resolve)) : undefined)
    codex.setFast = (_runId, fast) => void fastTold.push(fast)
    codex.setEffort = async () => {
      throw new Error('effort refused')
    }
    const run = await sup.startRun('codex', msg('Go'), { folder: root, model: 'gpt-6.2-sol', effort: 'ultra', fast: true })
    const switched = sup.setModel(run.id, 'gpt-6-luna')
    // The rollback is under way: the store is back on Sol, Fast, and the session is hearing Sol again.
    await vi.waitFor(() => expect(back).toBeDefined())
    expect(getRun(db, run.id)).toMatchObject({ model: 'gpt-6.2-sol', fast: true })
    sup.setFast(run.id, false)
    back()
    await expect(switched).rejects.toThrow('effort refused')
    expect(getRun(db, run.id)).toMatchObject({ model: 'gpt-6.2-sol', effort: 'ultra', fast: false })
    // Luna dropped Fast, the toggle turned it off; the rollback leaves the session off, as stored, never back on.
    expect(fastTold.at(-1)).toBe(false)
  })

  it('model and effort picks apply one at a time in the order picked, and a send waits for both', async () => {
    const told: string[] = []
    const pending: (() => void)[] = []
    const hold = (what: string) => new Promise<void>((resolve) => void (told.push(what), pending.push(resolve)))
    codex.setModel = (_runId, model) => hold(`model ${model}`)
    codex.setEffort = (_runId, effort) => hold(`effort ${effort}`)
    const run = await sup.startRun('codex', msg('Go'), { folder: root, model: 'gpt-6.2-sol', effort: 'high' })
    const model = sup.setModel(run.id, 'gpt-6.2-astra')
    const effort = sup.setEffort(run.id, 'low')
    const sent = sup.continueRun(run.id, msg('Next'))
    await vi.waitFor(() => expect(told).toEqual(['model gpt-6.2-astra']))
    await new Promise((r) => setTimeout(r, 10))
    expect(told).toEqual(['model gpt-6.2-astra'])
    pending.shift()!()
    await vi.waitFor(() => expect(told).toEqual(['model gpt-6.2-astra', 'effort low']))
    expect(codex.callsOf('send')).toEqual([])
    pending.shift()!()
    await Promise.all([model, effort, sent])
    expect(codex.callsOf('send')).toHaveLength(1)
    expect(getRun(db, run.id)).toMatchObject({ model: 'gpt-6.2-astra', effort: 'low' })
  })

  it('a model switched while the session is being started reaches it once the start returns; one it refuses there goes back', async () => {
    const calls: [string, string][] = []
    claude.setModel = (runId, model) => void calls.push([runId, model])
    claude.beforeStartResolves = (cfg) => void sup.setModel(cfg.runId, 'claude-sonnet-5-5')
    const run = await sup.startRun('claude', msg('Go'), { folder: root, model: 'claude-opus-5-5' })
    expect(claude.callsOf('start')[0]?.cfg).toMatchObject({ model: 'claude-opus-5-5' })
    expect(getRun(db, run.id)?.model).toBe('claude-sonnet-5-5')
    // Once from setModel (dropped by a real adapter with no session), once more after the start made the session.
    expect(calls).toEqual([[run.id, 'claude-sonnet-5-5'], [run.id, 'claude-sonnet-5-5']])

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let started = false
    claude.setModel = async () => {
      if (started) throw new Error('refused')
    }
    claude.beforeStartResolves = (cfg) => {
      void sup.setModel(cfg.runId, 'claude-haiku-5-5')
      started = true
    }
    const fastCalls: boolean[] = []
    claude.setFast = (_runId, fast) => void fastCalls.push(fast)
    const refused = await sup.startRun('claude', msg('Go'), { folder: root, model: 'claude-opus-5-5', fast: true })
    // Back to what the session launched on, Fast included (Haiku has none), and the session hears nothing more.
    expect(getRun(db, refused.id)).toMatchObject({ model: 'claude-opus-5-5', effort: 'high', fast: true })
    expect(fastCalls).toEqual([false])
    expect(getRun(db, refused.id)?.status).not.toBe('failed')
    expect(warn.mock.calls.some(([m]) => String(m).includes('stays on model claude-opus-5-5: refused'))).toBe(true)
  })

  it("a new run starts at its provider's default effort (Codex's named too), and refuses one its model does not take before any row", async () => {
    expect((await sup.startRun('codex', msg('Sol'), { folder: root, model: 'gpt-6.2-sol' })).effort).toBe('high')
    expect((await sup.startRun('claude', msg('Opus'), { folder: root, model: 'claude-opus-5-5' })).effort).toBe('high')
    expect(codex.callsOf('start').map((c) => c.cfg.effort)).toEqual(['high'])
    expect((await sup.startRun('codex', msg('Chosen'), { folder: root, model: 'gpt-6.2-sol', effort: 'ultra' })).effort).toBe('ultra')
    expect((await sup.startRun('claude', msg('Own default'), { folder: root, model: 'claude-opus-5-5', effort: null })).effort).toBeNull()
    const before = runCount()
    await expect(sup.startRun('claude', msg('Too much'), { folder: root, model: 'claude-opus-5-5', effort: 'ultra' })).rejects.toThrow(
      'Unknown effort ultra for claude-opus-5-5',
    )
    expect(runCount()).toBe(before)
  })

  it('an effort changed while the session is being started reaches it once the start returns', async () => {
    const calls: [string, string | null][] = []
    claude.setEffort = (runId, effort) => void calls.push([runId, effort])
    claude.beforeStartResolves = (cfg) => void sup.setEffort(cfg.runId, 'xhigh')
    const run = await sup.startRun('claude', msg('Go'), { folder: root, model: 'claude-opus-5-5' })
    expect(claude.callsOf('start')[0]?.cfg).toMatchObject({ effort: 'high' })
    expect(getRun(db, run.id)?.effort).toBe('xhigh')
    // Once from setEffort (dropped by a real adapter with no session), once more after the start made the session.
    expect(calls).toEqual([[run.id, 'xhigh'], [run.id, 'xhigh']])
  })

  it('a switch during the start whose effort the session then refuses goes back to the launched model and effort together', async () => {
    setDiscovered({
      claude: [
        { id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', fast: true, current: true },
        { id: 'claude-sonnet-5-5', provider: 'claude', label: 'Sonnet 5.5', efforts: ['low', 'medium'], current: true, defaultEffort: 'medium' },
      ],
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const told: string[] = []
    claude.setModel = (_runId, model) => void told.push(`model ${model}`)
    // The switch's own tell finds no session (a real adapter drops it); the one after the start is refused.
    let efforts = 0
    claude.setEffort = async (_runId, effort) => {
      told.push(`effort ${effort}`)
      if (++efforts > 1) throw new Error('refused')
    }
    claude.beforeStartResolves = (cfg) => void sup.setModel(cfg.runId, 'claude-sonnet-5-5')
    const run = await sup.startRun('claude', msg('Go'), { folder: root, model: 'claude-opus-5-5', effort: 'high' })
    // Sonnet does not take high: the run is never left on Sonnet at high, so it goes back to Opus at high.
    expect(getRun(db, run.id)).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' })
    expect(told).toEqual([
      'model claude-sonnet-5-5', 'effort medium', // the switch, with no session yet
      'model claude-sonnet-5-5', 'effort medium', // after the start: the effort refused
      'model claude-opus-5-5', // and the session goes back with the store
    ])
    expect(getRun(db, run.id)?.status).not.toBe('failed')
    expect(warn.mock.calls.some(([m]) => String(m).includes('stays at effort high: refused'))).toBe(true)
  })

  it('an effort a started session refuses on the post-start sync goes back to the one the session runs at', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let started = false
    claude.setEffort = async () => {
      if (started) throw new Error('refused')
    }
    claude.beforeStartResolves = (cfg) => {
      void sup.setEffort(cfg.runId, 'xhigh')
      started = true
    }
    const run = await sup.startRun('claude', msg('Go'), { folder: root, model: 'claude-opus-5-5' })
    expect(getRun(db, run.id)?.effort).toBe('high')
    expect(getRun(db, run.id)?.status).not.toBe('failed')
    expect(warn.mock.calls.some(([m]) => String(m).includes('stays at effort high: refused'))).toBe(true)
  })

  it('a new run is heard from when it is created, so it can go stale before any event', () => {
    const run = createRun(db, {
      instruction: 'Bare', provider: 'claude', model: 'claude-opus-5-5', effort: null,
      permissionProfile: 'auto', folder: '/tmp',
    })
    expect(run.lastEventAt).not.toBeNull()
    expect(run.lastEventAt).toBe(run.startedAt)
  })

  it('turn.completed with final message marks run idle with output', async () => {
    const run = await sup.startRun('claude', msg('Draft it'), { folder: root })
    claude.emit(run.id, { type: 'message', role: 'assistant', text: 'Here it is', final: true })
    claude.emit(run.id, { type: 'turn.completed' })
    const after = getRun(db, run.id)!
    expect(after.status).toBe('idle')
    expect(after.hasOutput).toBe(true)
    expect(after.outputSeenAt).toBeNull()
  })

  it('hooks hear a started run and each completed turn after the writes, and a throwing hook never breaks the run', async () => {
    const heard: string[] = []
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    // Own adapters: the beforeEach supervisor would otherwise also handle (and complete) the same events.
    const own = new FakeAdapter('claude')
    const hooked = new RunSupervisor(db, { claude: own, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, {
      onRunStarted: (r) => {
        heard.push(`started:${r.status}`)
        throw new Error('boom')
      },
      onTurnCompleted: (r) => {
        heard.push(`completed:${r.status}`)
        throw new Error('boom')
      },
    })
    const run = await hooked.startRun('claude', msg('Draft it'), { folder: root })
    own.emit(run.id, { type: 'turn.completed' })
    // A repeated turn.completed, and a late one on an ended run, are only recorded: no hook.
    own.emit(run.id, { type: 'turn.completed' })
    await hooked.interrupt(run.id)
    own.emit(run.id, { type: 'turn.completed' })
    expect(heard).toEqual(['started:starting', 'completed:idle'])
    expect(getRun(db, run.id)!.status).toBe('interrupted')
    expect(err).toHaveBeenCalledWith(expect.stringContaining(`onTurnCompleted hook failed for run ${run.id}: boom`))
    err.mockRestore()
  })

  it("tells onCardMoved when a run's native ref takes its pinned card to a new key, and only then", async () => {
    const moved: string[] = []
    const own = new FakeAdapter('claude')
    const hooked = new RunSupervisor(db, { claude: own, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, {
      onCardMoved: (r) => moved.push(r.id),
    })
    // The card is pinned under run:<id> before the ref arrives (an adapter that says no run.started).
    own.emitRunStarted = false
    own.beforeStartResolves = (cfg) => setPinned(db, `run:${cfg.runId}`, true)
    const run = await hooked.startRun('claude', { text: 'Draft it', images: [] }, { folder: root })
    expect(boardLayout(db).pinned).toEqual([`claude:fake-${run.id}`])
    expect(moved).toEqual([run.id])

    // A run.started naming a new ref moves the card again, after the event's writes.
    own.emit(run.id, { type: 'run.started', nativeRef: 'fresh-ref' })
    expect(boardLayout(db).pinned).toEqual(['claude:fresh-ref'])
    expect(moved).toEqual([run.id, run.id])

    // The same ref again, and a run with nothing on the board, move nothing.
    own.emit(run.id, { type: 'run.started', nativeRef: 'fresh-ref' })
    own.emitRunStarted = true
    own.beforeStartResolves = undefined
    await hooked.startRun('claude', { text: 'Another', images: [] }, { folder: root })
    expect(moved).toEqual([run.id, run.id])
  })

  it('hooks get the last event sequence of the turn that ended; a run.failed on an idle run ends no turn', async () => {
    const heard: string[] = []
    const own = new FakeAdapter('claude')
    const hooked = new RunSupervisor(db, { claude: own, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, {
      onTurnEnded: (r, seq) => heard.push(`ended:${r.status}:${seq}`),
      onTurnCompleted: (r, seq) => heard.push(`completed:${r.status}:${seq}`),
    })
    const run = await hooked.startRun('claude', msg('Draft it'), { folder: root })
    own.emit(run.id, { type: 'message', role: 'assistant', text: 'Here', final: true })
    own.emit(run.id, { type: 'turn.completed' })
    own.emit(run.id, { type: 'run.failed', message: 'child exited' })
    await hooked.continueRun(run.id, msg('Again'))
    await hooked.interrupt(run.id)
    // Events: 1 user, 2 run.started, 3 assistant, 4 turn.completed, 5 run.failed (on an idle run), 6 user.
    expect(heard).toEqual(['ended:idle:4', 'completed:idle:4', 'ended:interrupted:6'])
  })

  it('turn.completed without a final message leaves hasOutput false', async () => {
    const run = await sup.startRun('claude', msg('Draft it'), { folder: root })
    claude.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)?.hasOutput).toBe(false)
  })

  it('answer twice sends one adapter.answer call', async () => {
    const run = await sup.startRun('codex', msg('Do it'), { folder: root })
    codex.emit(run.id, { type: 'request.opened', providerRequestId: 'req-1', kind: 'approval', prompt: { cmd: 'ls' } })
    const pending = allPending()
    expect(pending).toHaveLength(1)
    const answer = { kind: 'approval', decision: 'accept' } as const
    await Promise.all([sup.answer(pending[0]!.id, answer), sup.answer(pending[0]!.id, answer)])
    await sup.answer(pending[0]!.id, answer)
    expect(codex.callsOf('answer')).toHaveLength(1)
    expect(codex.callsOf('answer')[0]).toMatchObject({ runId: run.id, providerRequestId: 'req-1' })
  })

  it('continueRun on a running run calls send, not start', async () => {
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    claude.emit(run.id, { type: 'tool.started', name: 'Bash', summary: 'ls' })
    expect(getRun(db, run.id)?.status).toBe('running')
    await sup.continueRun(run.id, msg('also do this'))
    expect(claude.callsOf('start')).toHaveLength(1)
    expect(claude.callsOf('send')).toEqual([{ method: 'send', runId: run.id, text: 'also do this' }])
    // resume is always called first and is a no-op on the live session: no second session.
    expect(claude.sessionsCreated).toBe(1)
  })

  it('continueRun tags a message sent into a running turn as a steer, and one that starts a turn not', async () => {
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    const userMessages = () => listEventsForRun(db, run.id).filter((e) => e.type === 'message' && e.role === 'user')
    expect(getRun(db, run.id)?.status).toBe('running')
    await sup.continueRun(run.id, msg('also do this'))
    expect(userMessages().at(-1)).toEqual({ type: 'message', role: 'user', text: 'also do this', final: true, steer: true })
    claude.emit(run.id, { type: 'message', role: 'assistant', text: 'Done.', final: true })
    claude.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)?.status).toBe('idle')
    await sup.continueRun(run.id, msg('next thing'))
    expect(userMessages().at(-1)).toEqual({ type: 'message', role: 'user', text: 'next thing', final: true })
    // The first message, which started the run, is no steer either.
    expect(userMessages()[0]).not.toHaveProperty('steer')
  })

  it('continueRun on a failed run resumes then sends', async () => {
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    claude.emit(run.id, { type: 'run.failed', message: 'boom' })
    await sup.continueRun(run.id, msg('try again'))
    expect(claude.callsOf('resume')[0]?.cfg.nativeRef).toBe(`fake-${run.id}`)
    expect(claude.callsOf('send')).toHaveLength(1)
    expect(getRun(db, run.id)?.status).toBe('running')
  })

  it('continueRun on a failed run whose session the provider never created starts it fresh with the unsent messages first', async () => {
    const created = new Set<string>()
    claude.hasRecord = async (ref) => created.has(ref)
    const a: StoredAttachment = { path: '/orbit/attachments/a.png', mediaType: 'image/png' }
    const run = await sup.startRun('claude', { text: 'Simplify the cards', images: [a] }, { folder: root })
    // As on 2026-12-04: run.started, then the keeper never answered, so Claude never had the message.
    claude.emit(run.id, { type: 'run.failed', message: 'the keeper of run did not answer within 15000 ms' })
    await sup.continueRun(run.id, msg('continue'))
    expect(claude.callsOf('resume')).toEqual([])
    expect(claude.callsOf('send')).toEqual([])
    expect(claude.callsOf('start').map((c) => [c.firstMessage, c.images])).toEqual([
      ['Simplify the cards', [a]],
      ['Simplify the cards\n\ncontinue', [a]],
    ])
    const users = listEventsForRun(db, run.id).filter((e) => e.type === 'message' && e.role === 'user')
    expect(users.at(-1)).toMatchObject({ text: 'Simplify the cards\n\ncontinue', images: [a] })
    expect(getRun(db, run.id)).toMatchObject({ status: 'running', error: null })

    // The fresh start fails the same way: the next message carries what that start carried, never the earlier ones twice.
    claude.emit(run.id, { type: 'run.failed', message: 'the keeper did not answer' })
    await sup.continueRun(run.id, msg('please'))
    expect(claude.callsOf('start').at(-1)?.firstMessage).toBe('Simplify the cards\n\ncontinue\n\nplease')
    expect(claude.callsOf('start').at(-1)?.images).toEqual([a])

    // Once the session exists, a later failure resumes it as usual.
    created.add(getRun(db, run.id)!.nativeRef!)
    claude.emit(run.id, { type: 'run.failed', message: 'boom' })
    await sup.continueRun(run.id, msg('again'))
    expect(claude.callsOf('start')).toHaveLength(3)
    expect(claude.callsOf('resume')).toHaveLength(1)
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['again'])
  })

  it('a failed run that once completed a turn resumes even with its record gone (cleaned up), and a check that fails is logged', async () => {
    claude.hasRecord = async () => false
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    claude.emit(run.id, { type: 'turn.completed' })
    claude.emit(run.id, { type: 'run.failed', message: 'boom' })
    await sup.continueRun(run.id, msg('again'))
    expect(claude.callsOf('start')).toHaveLength(1)
    expect(claude.callsOf('resume')).toHaveLength(1)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      claude.hasRecord = () => Promise.reject(new Error('EACCES'))
      const other = await sup.startRun('claude', msg('Other'), { folder: root })
      claude.emit(other.id, { type: 'run.failed', message: 'boom' })
      await sup.continueRun(other.id, msg('again'))
      expect(claude.callsOf('resume')).toHaveLength(2)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`could not tell whether run ${other.id}'s session exists; resuming it: EACCES`))
    } finally {
      warn.mockRestore()
    }
  })

  it('checks for a completion using one index lookup and no payload reads on a long failed run', async () => {
    const run = await sup.startRun('claude', msg('Start'), { folder: root })
    claude.emit(run.id, { type: 'turn.completed' })
    keeperStateStore(db).commit(run.id, () => {
      for (let i = 0; i < 20_000; i++) appendEvent(db, run.id, {
        type: 'message', role: 'assistant', text: 'x'.repeat(256), final: true,
      })
      return { gen: 'g', n: 1 }
    })
    claude.emit(run.id, { type: 'run.failed', message: 'Later failure' })
    claude.hasRecord = vi.fn(async () => { throw new Error('Do not check the provider') })
    const gets = vi.spyOn(StatementSync.prototype, 'get')
    const rows = vi.spyOn(StatementSync.prototype, 'all')
    try {
      await sup.continueRun(run.id, msg('Follow up'))
      expect(claude.hasRecord).not.toHaveBeenCalled()
      expect(claude.callsOf('send')).toHaveLength(1)
      const eventGets = gets.mock.contexts.map((context) => (context as StatementSync).sourceSQL).filter((sql) => sql.includes('FROM events'))
      expect(eventGets.filter((sql) => sql.includes("type = 'turn.completed'"))).toEqual([
        "SELECT 1 FROM events WHERE run_id = ? AND type = 'turn.completed' LIMIT 1",
      ])
      expect(rows.mock.contexts.map((context) => (context as StatementSync).sourceSQL).filter((sql) => sql.includes('FROM events'))).toEqual([])
      expect(db.prepare(`EXPLAIN QUERY PLAN ${eventGets.find((sql) => sql.includes("type = 'turn.completed'"))}`).get(run.id)?.detail)
        .toContain('COVERING INDEX idx_events_run_type')
    } finally {
      gets.mockRestore()
      rows.mockRestore()
    }
  })

  it('loads only eligible user payloads back to the last start boundary on a missing record', async () => {
    const run = await sup.startRun('claude', msg('Older prompt'), { folder: root })
    const a = { path: '/fixture/a.png', mediaType: 'image/png' } as const
    const b = { path: '/fixture/b.png', mediaType: 'image/png' } as const
    const user = (text: string, extra: Partial<Extract<NormalizedEvent, { type: 'message' }>> = {}) =>
      appendEvent(db, run.id, { type: 'message', role: 'user', text, final: true, ...extra })
    user('Combined prompt', { images: [a], forkedFrom: 'source' })
    user('Automatic correction', { automaticCorrection: true })
    claude.emit(run.id, { type: 'run.started', nativeRef: 'missing-record' })
    user('Follow-up', { images: [b] })
    user('Needs a renewed grant', { requiresFreshInputs: true })
    appendEvent(db, run.id, { type: 'message', role: 'assistant', text: 'Ignored', final: true })
    appendEvent(db, run.id, { type: 'thought', text: 'Ignored too' })
    claude.emit(run.id, { type: 'run.failed', message: 'Could not start' })
    claude.hasRecord = vi.fn(async () => false)
    const reads = vi.spyOn(StatementSync.prototype, 'all')
    try {
      await sup.continueRun(run.id, msg('Retry'))
      expect(claude.hasRecord).toHaveBeenCalledExactlyOnceWith('missing-record')
      expect(claude.callsOf('start').at(-1)).toMatchObject({
        firstMessage: 'Combined prompt\n\nFollow-up\n\nRetry', images: [a, b], cfg: { forkFrom: 'source' },
      })
      const eventRows = reads.mock.results.flatMap((result, i) => (reads.mock.contexts[i] as StatementSync).sourceSQL.includes('SELECT payload FROM events') &&
        result.type === 'return' ? result.value as { payload: string }[] : [])
      expect(eventRows.map(({ payload }) => JSON.parse(payload).text)).toEqual(['Combined prompt', 'Follow-up'])
    } finally {
      reads.mockRestore()
    }
  })

  it('a Stop begun while the session check runs keeps the message from a fresh start', async () => {
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    claude.emit(run.id, { type: 'run.failed', message: 'the keeper did not answer' })
    let stopping: Promise<unknown> | null = null
    claude.hasRecord = async () => {
      stopping = sup.interrupt(run.id)
      return false
    }
    await expect(sup.continueRun(run.id, msg('continue'))).rejects.toThrow()
    await stopping
    expect(claude.callsOf('start')).toHaveLength(1)
  })

  it.each(['quit', 'Stop'] as const)('counts a direct send during its record check and refuses it after a %s', async (action) => {
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    claude.emit(run.id, { type: 'run.failed', message: 'Could not start' })
    const entered = deferred()
    const recordExists = deferred<boolean>()
    claude.hasRecord = () => {
      entered.resolve()
      return recordExists.promise
    }

    const result = expect(sup.continueRun(run.id, msg('Try again'))).rejects.toThrow(action === 'quit' ? QUITTING : STOP_UNDER_WAY)
    await entered.promise
    expect(sup.heldCount()).toBe(0)
    expect(sup.hasPendingOperations).toBe(true)
    if (action === 'quit') sup.closeForQuit()
    else await sup.interrupt(run.id)
    // Finding the record makes neverStarted return null, and the send still has to stop here.
    recordExists.resolve(true)
    await result
    expect(sup.hasPendingOperations).toBe(false)
    expect(claude.callsOf('send')).toEqual([])
    expect(claude.callsOf('resume')).toEqual([])
    expect(listEventsForRun(db, run.id).filter((e) => e.type === 'message' && e.role === 'user')).toHaveLength(1)
  })

  it('undoes an outside takeover when a quit supersedes delivery after the run is taken back', async () => {
    const nativeRef = 'outside-session'
    const ended = new Date(1_000).toISOString()
    const { id } = upsertExternalSession(db, { provider: 'claude', nativeRef, folder: root, title: null, firstMessage: 'Review', lastActivityAt: 1_000 })
    const run = createRun(db, {
      instruction: 'Review', provider: 'claude', model: 'unknown', effort: null, permissionProfile: 'auto', folder: root,
      origin: 'external', nativeRef, status: 'completed',
    })
    markFiled(db, id, run.id)
    claude.history.set(nativeRef, {
      lastActivityAt: ended,
      turns: [{ status: 'completed', userText: 'Review', assistantFinal: 'Done', startedAt: null, endedAt: ended }],
    })

    await expect(sup.continueRun(run.id, msg('Continue'), () => {
      if (getRun(db, run.id)?.outside?.driven) sup.closeForQuit()
    })).rejects.toThrow(QUITTING)
    expect(getRun(db, run.id)).toMatchObject({ model: 'unknown', outside: { driven: false } })
    expect(claude.callsOf('resume')).toEqual([])
    expect(claude.callsOf('send')).toEqual([])
    expect(sup.hasPendingOperations).toBe(false)
  })

  it('a command to a never-started run is refused before anything is recorded, so the request that never arrived is not lost', async () => {
    claude.hasRecord = async () => false
    const run = await sup.startRun('claude', msg('Refactor X'), { folder: root })
    claude.emit(run.id, { type: 'run.failed', message: 'the keeper did not answer' })
    const before = listEventsForRun(db, run.id).length
    await expect(sup.continueRun(run.id, { text: '/compact', images: [], command: { name: 'compact', args: '' } })).rejects.toThrow(NEVER_STARTED_COMMAND)
    expect(listEventsForRun(db, run.id)).toHaveLength(before)
    expect(claude.callsOf('start')).toHaveLength(1)
    expect(getRun(db, run.id)?.status).toBe('failed')
  })

  it('an active, completed or interrupted run resumes without the session check', async () => {
    claude.hasRecord = async () => true
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    claude.emit(run.id, { type: 'run.failed', message: 'boom' })
    await sup.continueRun(run.id, msg('try again'))
    expect(claude.callsOf('resume')).toHaveLength(1)
    expect(claude.callsOf('start')).toHaveLength(1)

    claude.hasRecord = async () => false
    // Running now: a message steers the live turn, whatever the record says.
    await sup.continueRun(run.id, msg('and this'))
    expect(claude.callsOf('start')).toHaveLength(1)
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['try again', 'and this'])

    // Only a failed run is checked: a completed or interrupted one had its session (or an uncertain delivery says so),
    // so a send to it pays nothing for the check.
    const asked: string[] = []
    claude.hasRecord = async (ref) => (asked.push(ref), false)
    for (const status of ['completed', 'interrupted']) {
      claude.emit(run.id, { type: 'turn.completed' })
      db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, run.id)
      await sup.continueRun(run.id, msg(`after ${status}`))
    }
    expect(asked).toEqual([])
    expect(claude.callsOf('start')).toHaveLength(1)
  })

  it('run.failed stores message and broadcasts', async () => {
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    broadcasts = 0
    claude.emit(run.id, { type: 'run.failed', message: 'claude is not logged in' })
    const after = getRun(db, run.id)!
    expect(after.status).toBe('failed')
    expect(after.error).toBe('claude is not logged in')
    expect(after.endedAt).not.toBeNull()
    expect(broadcasts).toBeGreaterThan(0)
  })

  it('a native fork only into its own provider; refused before anything is written', async () => {
    await expect(sup.startRun('codex', msg('Do it'), { folder: root, forkFrom: { provider: 'claude', nativeRef: 'n1' } })).rejects.toThrow(
      'A session forks only into its own provider',
    )
    expect(runCount()).toBe(0)
    expect(codex.calls).toEqual([])
    await sup.startRun('codex', msg('Do it'), { folder: root, forkFrom: { provider: 'codex', nativeRef: 'n1' } })
    expect(codex.callsOf('start')[0]!.cfg.forkFrom).toBe('n1')
  })

  it('a start failure lands on the run instead of throwing', async () => {
    claude.startError = new Error('claude not found at /x')
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    expect(run.status).toBe('failed')
    expect(run.error).toBe('claude not found at /x')
  })

  it('interrupt calls the adapter and marks the run interrupted', async () => {
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    await sup.interrupt(run.id)
    expect(claude.callsOf('interrupt')).toHaveLength(1)
    expect(getRun(db, run.id)?.status).toBe('interrupted')
  })

  it('a Stop that falls short (a loop it could not confirm cancelled) is the interrupted run\'s error', async () => {
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    claude.interruptOutcome = 'Stopped, but cancelling its loop failed.'
    await sup.interrupt(run.id)
    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted', error: 'Stopped, but cancelling its loop failed.' })
  })

  it('a Stop that leaves something running (a goal it could not pause) keeps Stop offered on the run until a Stop confirms it (R4)', async () => {
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    claude.interruptOutcome = { shortfall: 'Stop could not pause this thread\'s goal.', unfinished: true }
    await sup.interrupt(run.id)
    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted', stopUnfinished: true })
    // A retry that cannot tell (an adapter that knows nothing of it, as after a restart) leaves it unfinished.
    claude.interruptOutcome = undefined
    await sup.interrupt(run.id)
    expect(getRun(db, run.id)).toMatchObject({ error: 'Stop could not pause this thread\'s goal.', stopUnfinished: true })
    // Retried on the interrupted run: confirmed this time.
    claude.interruptOutcome = { unfinished: false }
    await sup.interrupt(run.id)
    expect(claude.callsOf('interrupt')).toHaveLength(3)
    expect(getRun(db, run.id)!.stopUnfinished).toBeUndefined()
  })

  it("a retried Stop replaces its earlier shortfall on another refusal and clears it on confirmation, never an unrelated error (F5)", async () => {
    const run = await sup.startRun('codex', msg('Do it'), { folder: root })
    const refused = (why: string) => ({ shortfall: `Stop could not pause this thread's goal (${why}).`, unfinished: true })
    codex.interruptOutcome = refused('refused once')
    await sup.interrupt(run.id)
    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted', error: 'Stop could not pause this thread\'s goal (refused once).', stopUnfinished: true })
    codex.interruptOutcome = refused('refused twice')
    await sup.interrupt(run.id)
    expect(getRun(db, run.id)).toMatchObject({ error: 'Stop could not pause this thread\'s goal (refused twice).', stopUnfinished: true })
    codex.interruptOutcome = { unfinished: false }
    await sup.interrupt(run.id)
    expect(getRun(db, run.id)!.error).toBeNull()
    expect(getRun(db, run.id)!.stopUnfinished).toBeUndefined()
    // Another error since the refusal is not the Stop's to touch, refused again or confirmed.
    codex.interruptOutcome = refused('refused again')
    await sup.interrupt(run.id)
    db.prepare('UPDATE runs SET error = ? WHERE id = ?').run('codex app-server exited', run.id)
    codex.interruptOutcome = refused('still refused')
    await sup.interrupt(run.id)
    expect(getRun(db, run.id)).toMatchObject({ error: 'codex app-server exited', stopUnfinished: true })
    codex.interruptOutcome = { unfinished: false }
    await sup.interrupt(run.id)
    expect(getRun(db, run.id)!.error).toBe('codex app-server exited')
    expect(getRun(db, run.id)!.stopUnfinished).toBeUndefined()
  })

  it.each(['failed', 'completed'] as const)('Stop on a %s run whose last Stop was unfinished retries it with the run\'s config, keeping its status (F6)', async (status) => {
    const run = await sup.startRun('codex', msg('Do it'), { folder: root })
    codex.interruptOutcome = { shortfall: 'Stop could not pause this thread\'s goal (refused).', unfinished: true }
    await sup.interrupt(run.id)
    db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, run.id)
    codex.interruptOutcome = { unfinished: false }
    await sup.interrupt(run.id)
    const calls = codex.callsOf('interrupt')
    expect(calls).toHaveLength(2)
    expect(calls[1]!.loopCfg).toMatchObject({ runId: run.id, nativeRef: `fake-${run.id}` })
    expect(getRun(db, run.id)).toMatchObject({ status, error: null })
    expect(getRun(db, run.id)!.stopUnfinished).toBeUndefined()
    // Settled, an ended run's Stop is ignored again.
    await sup.interrupt(run.id)
    expect(codex.callsOf('interrupt')).toHaveLength(2)
  })

  it('what a Stop could not stop, ended by other means (the goal cleared, paused or completed), stops offering Stop (F6)', async () => {
    const run = await sup.startRun('codex', msg('Do it'), { folder: root })
    codex.interruptOutcome = { shortfall: 'Stop could not pause this thread\'s goal (refused).', unfinished: true }
    await sup.interrupt(run.id)
    expect(getRun(db, run.id)!.stopUnfinished).toBe(true)
    codex.emit(run.id, { type: 'stop.settled' })
    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted', error: null })
    expect(getRun(db, run.id)!.stopUnfinished).toBeUndefined()
    // Never stored as an event.
    expect(listEventsForRun(db, run.id).some((e) => (e.type as string) === 'stop.settled')).toBe(false)
  })

  it('a run reads Stopping while its Stop is under way; the mark goes when it ends, and at launch', async () => {
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    const seen: { stopping: boolean; state: string }[] = []
    claude.onInterrupt = () =>
      void seen.push({ stopping: getRun(db, run.id)?.stopping === true, state: runState(getRun(db, run.id)!, Date.now()).text })
    await sup.interrupt(run.id)
    expect(seen).toEqual([{ stopping: true, state: 'Stopping' }])
    expect(getRun(db, run.id)).not.toHaveProperty('stopping')
    // A Stop under way when Orbit closed is over at the next launch.
    db.prepare('UPDATE runs SET stopping_at = 1 WHERE id = ?').run(run.id)
    expect(getRun(db, run.id)?.stopping).toBe(true)
    new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    expect(getRun(db, run.id)).not.toHaveProperty('stopping')
  })

  it('one Stop at a time: a second waits for the first, and no message goes to the run meanwhile', async () => {
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    let release!: () => void
    const stop = vi.spyOn(claude, 'interrupt').mockImplementation(() => new Promise<void>((r) => (release = r)))
    const first = sup.interrupt(run.id)
    const second = sup.interrupt(run.id)
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1))
    await expect(sup.continueRun(run.id, msg('More'))).rejects.toThrow(STOP_UNDER_WAY)
    release()
    await Promise.all([first, second])
    expect(stop).toHaveBeenCalledTimes(1)
    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted' })
    // Once it settled, a message goes again.
    await sup.continueRun(run.id, msg('More'))
    expect(claude.callsOf('send')).toHaveLength(1)
  })

  it('a Stop begun while a message was on its way (the session resuming) keeps that message from the session', async () => {
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    let resumed!: () => void
    vi.spyOn(claude, 'resume').mockImplementation(() => new Promise<void>((r) => (resumed = r)))
    let stopped!: () => void
    vi.spyOn(claude, 'interrupt').mockImplementation(() => new Promise<void>((r) => (stopped = r)))
    const sending = sup.continueRun(run.id, msg('More'))
    await vi.waitFor(() => expect(resumed).toBeTypeOf('function'))
    const stop = sup.interrupt(run.id)
    resumed()
    await expect(sending).rejects.toThrow(STOP_UNDER_WAY)
    expect(claude.callsOf('send')).toHaveLength(0)
    // The log says it was not sent: the message, then its uncertain delivery, so Send again can send it.
    const events = listEventsForRun(db, run.id)
    expect(events.slice(-2)).toMatchObject([
      { type: 'message', role: 'user', text: 'More' },
      { type: 'delivery.uncertain', text: 'More' },
    ])
    stopped()
    await stop
    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted' })
  })

  it('binds a fresh Send again to its own directory after a stop during creation', async () => {
    const folder = join(root, 'retry')
    mkdirSync(folder)
    const start = codex.start.bind(codex)
    let late!: () => void
    codex.start = async (_cfg, first) => {
      late = first.beforeCreate!
      first.beforeCreate?.()
      throw new StoppedBeforeSendError()
    }
    const run = await sup.startRun('codex', msg('first'), { folder })
    expect(launchDirectory(db, run.id)).toBe(directoryIdentity(folder))
    renameSync(folder, folder + '-old')
    mkdirSync(folder)
    codex.start = start
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    const replacement = directoryIdentity(folder)
    expect(launchDirectory(db, run.id)).toBe(replacement)
    renameSync(folder, folder + '-other')
    renameSync(folder + '-old', folder)
    expect(late).toThrow(StoppedBeforeSendError)
    expect(launchDirectory(db, run.id)).toBe(replacement)
  })

  it('retains the first Copilot message for an explicit retry after CLI sign-in', async () => {
    const copilot = new FakeAdapter('copilot')
    const supervisor = new RunSupervisor(db, {
      claude, codex, copilot, gemini: new FakeAdapter('gemini'), dot: new FakeAdapter('dot'),
    }, () => {})
    copilot.startError = new SignInBeforeStartError('Run copilot login')
    const run = await supervisor.startRun('copilot', msg('First prompt'), { folder: root })
    expect(getRun(db, run.id)).toMatchObject({ status: 'failed', nativeRef: null })
    expect(copilot.callsOf('start')).toHaveLength(1)
    copilot.startError = undefined
    expect(await supervisor.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(copilot.callsOf('start').map(c => c.firstMessage)).toEqual(['First prompt', 'First prompt'])
  })

  it("a Stop that keeps a run's first message from its session leaves it to Send again, as a fresh start (R5)", async () => {
    codex.startError = new StoppedBeforeSendError()
    const run = await sup.startRun('codex', msg('Do it'), { folder: root })
    // Not a failure: the log shows the message, then its uncertain delivery, which starts the run again.
    expect(getRun(db, run.id)!.status).not.toBe('failed')
    expect(listEventsForRun(db, run.id).slice(-2)).toMatchObject([
      { type: 'message', role: 'user', text: 'Do it' },
      { type: 'delivery.uncertain', text: 'Do it', resend: 'fresh' },
    ])
    // Send again starts it fresh; stopped the same way, it says so again.
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(getRun(db, run.id)!.status).not.toBe('failed')
    expect(listEventsForRun(db, run.id).at(-1)).toMatchObject({ type: 'delivery.uncertain', text: 'Do it', resend: 'fresh' })
    codex.startError = undefined
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(codex.callsOf('start').map((c) => c.firstMessage)).toEqual(['Do it', 'Do it', 'Do it'])
    expect(getRun(db, run.id)!.status).toBe('running')
  })

  it("Send again after a Stop kept a fork's first message from its thread forks from the same session again (F7)", async () => {
    const source = '019a0000-0000-7000-8000-0000000000f7'
    codex.startError = new StoppedBeforeSendError()
    const run = await sup.startRun('codex', msg('Carry on from here'), { folder: root, forkFrom: { provider: 'codex', nativeRef: source } })
    expect(listEventsForRun(db, run.id).at(-1)).toMatchObject({ type: 'delivery.uncertain', resend: 'fresh' })
    // Stopped again on the way: still a fork of the same session.
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    codex.startError = undefined
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(codex.callsOf('start').map((c) => c.cfg.forkFrom)).toEqual([source, source, source])
    expect(listEventsForRun(db, run.id).filter((e) => e.type === 'message' && e.role === 'user').map((e) => (e as { forkedFrom?: string }).forkedFrom)).toEqual([source, source, source])
    expect(getRun(db, run.id)!.status).toBe('running')
  })

  it('a Stop whose adapter call throws clears Stopping and tells the thread', async () => {
    const changed: string[] = []
    const s = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, { onThreadChanged: (r) => void changed.push(r.id) })
    const run = await s.startRun('claude', msg('Do it'), { folder: root })
    vi.spyOn(claude, 'interrupt').mockRejectedValue(new Error('Placeholder failure'))
    changed.length = 0
    await expect(s.interrupt(run.id)).rejects.toThrow('Placeholder failure')
    expect(getRun(db, run.id)).not.toHaveProperty('stopping')
    // Once when Stopping began, once when it ended in the error.
    expect(changed).toEqual([run.id, run.id])
  })
})

describe('RunSupervisor fix round 1', () => {
  const open = (adapter: FakeAdapter, runId: string) =>
    adapter.emit(runId, { type: 'request.opened', providerRequestId: 'r1', kind: 'approval', prompt: {} })
  /** The run's open requests: what puts it in Needs you. */
  const openRequests = () => allPending().filter((p) => p.state === 'open').length

  it('run.failed expires open requests so the run reads failed, not needs you', async () => {
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    open(claude, run.id)
    expect(openRequests()).toBe(1)
    claude.emit(run.id, { type: 'run.failed', message: 'died' })
    expect(allPending()[0]?.state).toBe('expired')
    expect(openRequests()).toBe(0)
    expect(runState(getRun(db, run.id)!, Date.now()).text).toBe('Failed')
  })

  it('interrupt expires open requests', async () => {
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    open(claude, run.id)
    await sup.interrupt(run.id)
    expect(allPending()[0]?.state).toBe('expired')
    expect(openRequests()).toBe(0)
  })

  it('a start failure expires requests and marks the run failed', async () => {
    claude.startError = new Error('nope')
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    expect(run.status).toBe('failed')
    expect(allPending()).toHaveLength(0)
  })

  it('turn.started sets an idle run back to running', async () => {
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    claude.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)?.status).toBe('idle')
    claude.emit(run.id, { type: 'turn.started' })
    expect(getRun(db, run.id)?.status).toBe('running')
  })

  it('an assistant message on an idle run sets running', async () => {
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    claude.emit(run.id, { type: 'turn.completed' })
    claude.emit(run.id, { type: 'message', role: 'assistant', text: 'hi', final: false })
    expect(getRun(db, run.id)?.status).toBe('running')
  })

  it('Claude queued-message sequence ends running until its own turn.completed', async () => {
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    await sup.continueRun(run.id, msg('and this'))
    claude.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)?.status).toBe('idle')
    claude.emit(run.id, { type: 'turn.started' })
    claude.emit(run.id, { type: 'message', role: 'assistant', text: 'ok', final: false })
    expect(getRun(db, run.id)?.status).toBe('running')
    claude.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)?.status).toBe('idle')
  })

  it('continueRun after interrupt does not create a second live session', async () => {
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    await sup.interrupt(run.id)
    await sup.continueRun(run.id, msg('carry on'))
    expect(claude.callsOf('resume')).toHaveLength(1)
    expect(claude.sessionsCreated).toBe(1)
    expect(claude.live.size).toBe(1)
    expect(getRun(db, run.id)?.status).toBe('running')
  })

  it('late turn.completed and message do not override failed', async () => {
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    claude.emit(run.id, { type: 'run.failed', message: 'died' })
    claude.emit(run.id, { type: 'message', role: 'assistant', text: 'x', final: true })
    claude.emit(run.id, { type: 'turn.completed' })
    const after = getRun(db, run.id)!
    expect(after.status).toBe('failed')
    expect(after.hasOutput).toBe(false)
    expect(after.error).toBe('died')
  })

  it('a trailing turn.completed after interrupt keeps interrupted', async () => {
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    await sup.interrupt(run.id)
    claude.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)?.status).toBe('interrupted')
  })

  it('interrupt clears a stale final message so the next turn has no output', async () => {
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    claude.emit(run.id, { type: 'message', role: 'assistant', text: 'partial', final: true })
    await sup.interrupt(run.id)
    await sup.continueRun(run.id, msg('again'))
    claude.emit(run.id, { type: 'turn.completed' })
    const after = getRun(db, run.id)!
    expect(after.status).toBe('idle')
    expect(after.hasOutput).toBe(false)
  })

  it('continueRun marks the run failed when send rejects', async () => {
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    claude.sendError = new Error('stdin closed')
    await sup.continueRun(run.id, msg('hello'))
    const after = getRun(db, run.id)!
    expect(after.status).toBe('failed')
    expect(after.error).toBe('stdin closed')
  })

  it('start resolving sets running even without run.started', async () => {
    claude.emitRunStarted = false
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    expect(run.status).toBe('running')
    expect(run.nativeRef).toBe(`fake-${run.id}`)
  })

  it('run.failed after interrupt keeps interrupted', async () => {
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    await sup.interrupt(run.id)
    claude.emit(run.id, { type: 'run.failed', message: 'aborted' })
    const after = getRun(db, run.id)!
    expect(after.status).toBe('interrupted')
    expect(after.error).toBeNull()
  })

  it('interrupt on a failed run keeps failed', async () => {
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    claude.emit(run.id, { type: 'run.failed', message: 'died' })
    await sup.interrupt(run.id)
    expect(getRun(db, run.id)?.status).toBe('failed')
    expect(getRun(db, run.id)?.error).toBe('died')
  })

  it('a user message the agent reports reopens an ended run, as a continue does; the turn.started before it is only recorded', async () => {
    const run = await sup.startRun('codex', msg('Draft'), { folder: root })
    codex.emit(run.id, { type: 'run.failed', message: 'died' })
    codex.emit(run.id, { type: 'turn.started' })
    expect(getRun(db, run.id)?.status).toBe('failed')
    codex.emit(run.id, { type: 'message', role: 'user', text: 'List the files', final: true })
    expect(getRun(db, run.id)).toMatchObject({ status: 'running', error: null })
    codex.emit(run.id, { type: 'message', role: 'assistant', text: 'Three files.', final: true })
    codex.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: true })
    expect(listEventsForRun(db, run.id).filter((e) => e.type === 'message').map((e) => e.type === 'message' && e.role)).toEqual([
      'user', 'user', 'assistant',
    ])
  })

  it('a stray turn on an interrupted run, with no user message, leaves it interrupted', async () => {
    const run = await sup.startRun('codex', msg('Draft'), { folder: root })
    await sup.interrupt(run.id)
    codex.emit(run.id, { type: 'turn.started' })
    codex.emit(run.id, { type: 'message', role: 'assistant', text: 'late', final: true })
    codex.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)?.status).toBe('interrupted')
  })
})

describe('a refused resume', () => {
  it('puts an ended run back exactly: same end time, its open requests still open', async () => {
    const run = await sup.startRun('codex', msg('Fix the login bug'), { folder: root })
    db.prepare("UPDATE runs SET status = 'completed', error = 'earlier', ended_at = 1700000000000, native_ref = 'thread-1' WHERE id = ?").run(run.id)
    db.prepare("INSERT INTO pending_requests(id, run_id, provider_request_id, kind, prompt, state, created_at) VALUES('p-1', ?, 'r-1', 'approval', 'null', 'open', 1)").run(run.id)
    codex.sendError = new WriterHeldError('thread thread-1 already has an active writer')
    await expect(sup.continueRun(run.id, msg('One more thing'))).rejects.toBeInstanceOf(WriterHeldError)
    expect(db.prepare('SELECT status, error, ended_at FROM runs WHERE id = ?').get(run.id)).toEqual({ status: 'completed', error: 'earlier', ended_at: 1700000000000 })
    expect(db.prepare("SELECT state FROM pending_requests WHERE id = 'p-1'").get()).toEqual({ state: 'open' })
  })
})

describe('models', () => {
  it('catalog, defaults and picker order', () => {
    expect(catalog().map((m) => m.id)).toEqual([
      'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2',
      'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'openrouter/auto-code', 'openrouter/auto', 'gemini-4-hydrogen', 'copilot-default', 'dot',
    ])
    expect(DEFAULT_MODEL.codex.model).toBe('gpt-6.2-sol')
    expect(DEFAULT_MODEL.gemini).toEqual({ model: 'gemini-4-hydrogen', effort: 'high' })
    expect(findModel('gemini-4-hydrogen')).toEqual({ id: 'gemini-4-hydrogen', provider: 'gemini', label: 'Gemini 4 Hydrogen' })
    expect(pickerRows({}).top).toEqual(['claude-opus-5-5', 'gpt-6.2-sol', 'gpt-6.2-astra'])
  })
})

describe('Task 9 run surface', () => {
  it('each run stores its events in sequence, its instruction first as the user message', async () => {
    const a = await sup.startRun('claude', msg('A'), { folder: root })
    const b = await sup.startRun('codex', msg('B'), { folder: root })
    claude.emit(a.id, { type: 'message', role: 'assistant', text: 'from a', final: true })
    codex.emit(b.id, { type: 'tool.started', name: 'shell', summary: 'ls' })
    claude.emit(a.id, { type: 'turn.completed' })
    const events = allEvents()
    // The instruction is stored as the run's first user message, so the log shows what was asked.
    expect(events.map((e) => [e.runId, e.event.type])).toEqual([
      [a.id, 'message'],
      [a.id, 'run.started'],
      [a.id, 'message'],
      [a.id, 'turn.completed'],
      [b.id, 'message'],
      [b.id, 'run.started'],
      [b.id, 'tool.started'],
    ])
    expect(events[0]!.event).toEqual({ type: 'message', role: 'user', text: 'A', final: true })
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 1, 2, 3])
  })

  it('a heartbeat only touches the run: it never reads the run row, and an unknown run is harmless', async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] })
    try {
      const onHeartbeat = vi.fn()
      const changed = vi.fn()
      const own = new FakeAdapter('claude')
      const supervisor = new RunSupervisor(db, {
        claude: own, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot'),
      }, changed, {}, { onHeartbeat })
      const run = await supervisor.startRun('claude', msg('Go'), { folder: root })
      const runReads = vi.spyOn(StatementSync.prototype, 'get')
      const readsOfRuns = () =>
        runReads.mock.contexts.filter((s) => (s as StatementSync).sourceSQL === 'SELECT * FROM runs WHERE id = ?').length
      changed.mockClear()
      own.emit(run.id, { type: 'heartbeat' })
      expect(onHeartbeat).not.toHaveBeenCalled()
      vi.setSystemTime(1_000_000 + TOUCH_EVERY_MS)
      own.emit(run.id, { type: 'heartbeat' })
      expect(() => own.emit('no-such-run', { type: 'heartbeat' })).not.toThrow()
      expect(readsOfRuns()).toBe(0)
      runReads.mockRestore()
      expect(getRun(db, run.id)!.lastEventAt).toBe(new Date(1_000_000 + TOUCH_EVERY_MS).toISOString())
      expect(getRun(db, 'no-such-run')).toBeNull()
      expect(allEvents().some((e) => e.event.type === 'heartbeat')).toBe(false)
      expect(changed).not.toHaveBeenCalled()
      expect(onHeartbeat).toHaveBeenCalledExactlyOnceWith(run.id)
      own.emit(run.id, { type: 'thought', text: 'Next step' })
      expect(changed).toHaveBeenCalledExactlyOnceWith(run.id)
    } finally {
      vi.useRealTimers()
    }
  })

  it('an event whose later write fails rolls back whole, and the next event keeps the sequence contiguous', async () => {
    const run = await sup.startRun('claude', msg('Go'), { folder: root })
    const before = allEvents().map((e) => e.seq)
    // The request row insert fails after the event row was written in the same transaction.
    db.exec(`CREATE TRIGGER fail_pending BEFORE INSERT ON pending_requests WHEN NEW.provider_request_id = 'boom'
             BEGIN SELECT RAISE(ABORT, 'pending write failed'); END`)
    expect(() =>
      claude.emit(run.id, { type: 'request.opened', providerRequestId: 'boom', kind: 'approval', prompt: {} }),
    ).toThrow('pending write failed')
    expect(allEvents().map((e) => e.seq)).toEqual(before)
    claude.emit(run.id, { type: 'tool.started', name: 'Read', summary: 'a.md' })
    const seqs = allEvents().map((e) => e.seq)
    expect(seqs).toEqual([...before, before.length + 1])
  })
})

describe('Fix round 1: broadcasts and seen output', () => {
  it('a run event broadcasts once', async () => {
    const run = await sup.startRun('claude', msg('Go'), { folder: root })
    broadcasts = 0
    claude.emit(run.id, { type: 'tool.started', name: 'Read', summary: 'a.md' })
    expect(broadcasts).toBe(1)
  })

  it("markOutputSeen marks a run's output seen, once", async () => {
    const run = await sup.startRun('claude', msg('Draft it'), { folder: root })
    claude.emit(run.id, { type: 'message', role: 'assistant', text: 'Here it is', final: true })
    claude.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)).toMatchObject({ hasOutput: true, outputSeenAt: null })
    expect(markOutputSeen(db, run.id)).toBe(true)
    const seenAt = getRun(db, run.id)!.outputSeenAt
    expect(seenAt).not.toBeNull()
    expect(markOutputSeen(db, run.id)).toBe(false)
    expect(getRun(db, run.id)!.outputSeenAt).toBe(seenAt)
  })

  it('markOutputSeen is a no-op on a run without output', async () => {
    const run = await sup.startRun('claude', msg('Go'), { folder: root })
    expect(markOutputSeen(db, run.id)).toBe(false)
    expect(getRun(db, run.id)!.outputSeenAt).toBeNull()
  })

})

describe('Final review: restart reconciliation', () => {
  it('startup reconciliation marks starting and running runs interrupted and expires their requests', async () => {
    const running = await sup.startRun('claude', msg('Running'), { folder: root })
    claude.emit(running.id, { type: 'request.opened', providerRequestId: 'r1', kind: 'approval', prompt: {} })
    const idle = await sup.startRun('codex', msg('Idle'), { folder: root })
    codex.emit(idle.id, { type: 'turn.completed' })
    const starting = await sup.startRun('claude', msg('Starting'), { folder: root })
    db.prepare("UPDATE runs SET status = 'starting' WHERE id = ?").run(starting.id)

    // Simulated relaunch: a fresh supervisor and fresh adapters on the same database.
    const sup2 = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    await sup2.reconcileAfterRestart()

    for (const id of [running.id, starting.id]) {
      const r = getRun(db, id)!
      expect(r.status).toBe('interrupted')
      expect(r.error).toBe('Orbit was closed while this run was active')
    }
    expect(getRun(db, idle.id)!.status).toBe('idle')
    expect(allPending().map((p) => p.state)).toEqual(['expired'])
  })

  it('continuing an idle run after a restart resumes the session, then delivers the message', async () => {
    const run = await sup.startRun('claude', msg('Draft'), { folder: root })
    claude.emit(run.id, { type: 'message', role: 'assistant', text: 'done', final: true })
    claude.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)!.status).toBe('idle')

    const claude2 = new FakeAdapter('claude')
    const sup2 = new RunSupervisor(db, { claude: claude2, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    await sup2.reconcileAfterRestart()
    await sup2.continueRun(run.id, msg('one more thing'))

    expect(claude2.callsOf('resume').map((c) => c.cfg.nativeRef)).toEqual([`fake-${run.id}`])
    expect(claude2.callsOf('send')).toEqual([{ method: 'send', runId: run.id, text: 'one more thing' }])
    expect(claude2.calls.map((c) => c.method)).toEqual(['resume', 'send'])
    const after = getRun(db, run.id)!
    expect(after.status).toBe('running')
    expect(after.error).toBeNull()
  })

  it('FakeAdapter.send rejects without a live session, like the real adapters', async () => {
    const fake = new FakeAdapter('claude')
    await expect(fake.send('nope', msg('hi'))).rejects.toThrow(/nope/)
  })
})

describe('Final review: missing folder', () => {
  it('continueRun fails the run with Folder not found when the folder was removed', async () => {
    const folder = join(root, 'work')
    mkdirSync(folder)
    const run = await sup.startRun('claude', msg('Go'), { folder })
    claude.emit(run.id, { type: 'turn.completed' })
    rmSync(folder, { recursive: true })
    await sup.continueRun(run.id, msg('again'))
    const after = getRun(db, run.id)!
    expect(after.status).toBe('failed')
    expect(after.error).toBe(`Folder not found: ${folder}`)
    expect(claude.callsOf('send')).toHaveLength(0)
  })
})

describe('extra folders', () => {
  const extra = (name: string): string => {
    const dir = join(root, name)
    mkdirSync(dir)
    return realpathSync(dir)
  }

  it('startRun validates them against the main folder before writing anything, then stores them and passes them in the config', async () => {
    const folder = join(root, 'work')
    mkdirSync(folder)
    const a = extra('docs')
    await expect(sup.startRun('claude', msg('Go'), { folder, extraFolders: [folder] })).rejects.toThrow('overlaps the main folder')
    await expect(sup.startRun('claude', msg('Go'), { folder, extraFolders: [join(root, 'missing')] })).rejects.toThrow('is gone: remove it to send')
    expect(runCount()).toBe(0)
    expect(claude.calls).toEqual([])
    const run = await sup.startRun('claude', msg('Go'), { folder, extraFolders: [a] })
    expect(getRun(db, run.id)!.extraFolders).toEqual([a])
    expect(claude.callsOf('start')[0]!.cfg.extraFolders).toEqual([a])
  })

  it('a run Orbit starts without any names none in its config: Orbit decided them', async () => {
    await sup.startRun('claude', msg('Go'), { folder: root })
    expect(claude.callsOf('start')[0]!.cfg.extraFolders).toEqual([])
  })

  it('a run taken over from outside names its extra folders only once Orbit has decided them, even as none, so the provider takes removed ones away', async () => {
    const run = createRun(db, {
      instruction: 'Outside', provider: 'claude', model: 'claude-opus-5-5', effort: null,
      permissionProfile: 'auto', folder: root, origin: 'external', nativeRef: 'outside-session', status: 'completed',
    })
    await sup.continueRun(run.id, msg('again'))
    expect(claude.callsOf('resume').at(-1)!.cfg).not.toHaveProperty('extraFolders')
    claude.emit(run.id, { type: 'turn.completed' })
    setRunExtraFolders(db, run.id, [])
    await sup.continueRun(run.id, msg('once more'))
    expect(claude.callsOf('resume').at(-1)!.cfg.extraFolders).toEqual([])
  })

  it('extraFoldersChanged tells the run\'s adapter the saved list, and does nothing for an adapter without the hook', async () => {
    const run = await sup.startRun('claude', msg('Go'), { folder: root })
    expect(() => sup.extraFoldersChanged(run, [])).not.toThrow()
    const told = vi.fn()
    claude.foldersChanged = told
    const a = extra('docs')
    sup.extraFoldersChanged(run, [a])
    sup.extraFoldersChanged(run, [])
    expect(told.mock.calls).toEqual([[run.id, [a]], [run.id, []]])
  })

  it('extraFoldersChanged tells the board and the thread view, so the card and header show the saved list', async () => {
    const threads: string[] = []
    const told = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => void broadcasts++, {
      onThreadChanged: (r) => void threads.push(r.id),
    })
    const run = await told.startRun('claude', msg('Go'), { folder: root })
    broadcasts = 0
    threads.length = 0
    told.extraFoldersChanged(run, [extra('docs')])
    expect(broadcasts).toBe(1)
    expect(threads).toEqual([run.id])
  })

  it('continueRun refuses a gone extra folder with its own copy before recording or sending, and one that no longer passes with the validator message', async () => {
    const folder = join(root, 'work')
    mkdirSync(folder)
    const a = extra('docs')
    const run = await sup.startRun('claude', msg('Go'), { folder, extraFolders: [a] })
    claude.emit(run.id, { type: 'turn.completed' })
    const events = () => listEventsForRun(db, run.id).length
    const before = events()
    rmSync(a, { recursive: true })
    await expect(sup.continueRun(run.id, msg('again'))).rejects.toThrow(`Extra folder ${a} is gone: remove it to send`)
    expect(events()).toBe(before)
    expect(claude.callsOf('send')).toHaveLength(0)
    expect(claude.callsOf('resume')).toHaveLength(0)
    mkdirSync(a)
    db.prepare('UPDATE runs SET extra_folders = ? WHERE id = ?').run(JSON.stringify([folder]), run.id)
    await expect(sup.continueRun(run.id, msg('again'))).rejects.toThrow('overlaps the main folder')
    expect(claude.callsOf('send')).toHaveLength(0)
    db.prepare('UPDATE runs SET extra_folders = ? WHERE id = ?').run(JSON.stringify([a]), run.id)
    await sup.continueRun(run.id, msg('again'))
    expect(claude.callsOf('resume').at(-1)!.cfg.extraFolders).toEqual([a])
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['again'])
  })

  it('a run whose saved list does not read refuses a send or a terminal with why and what to do, until a new list is set', async () => {
    const folder = join(root, 'work')
    mkdirSync(folder)
    const a = extra('docs')
    const run = await sup.startRun('claude', msg('Go'), { folder, extraFolders: [a] })
    claude.emit(run.id, { type: 'turn.completed' })
    db.prepare('UPDATE runs SET extra_folders = ? WHERE id = ?').run('{nope', run.id)
    await expect(sup.continueRun(run.id, msg('again'))).rejects.toThrow(RUN_FOLDERS_DAMAGED)
    await expect(sup.openTerminal(run.id)).rejects.toThrow(RUN_FOLDERS_DAMAGED)
    expect(claude.callsOf('send')).toHaveLength(0)
    expect(claude.callsOf('resume')).toHaveLength(0)
    setRunExtraFolders(db, run.id, [a])
    await sup.continueRun(run.id, msg('again'))
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['again'])
  })
})

describe('extra folders at terminal launch, queue time and for a folderless agent', () => {
  const setupRun = async () => {
    const folder = join(root, 'work')
    mkdirSync(folder)
    const a = join(root, 'docs')
    mkdirSync(a)
    const run = await sup.startRun('claude', msg('Go'), { folder, extraFolders: [a] })
    return { run, a: realpathSync(a) }
  }

  it('openTerminal refuses a gone extra folder with the exact copy, before the adapter resumes', async () => {
    const { run, a } = await setupRun()
    claude.emit(run.id, { type: 'turn.completed' })
    rmSync(a, { recursive: true })
    await expect(sup.openTerminal(run.id)).rejects.toThrow(`Extra folder ${a} is gone: remove it to send`)
    expect(claude.callsOf('resume')).toHaveLength(0)
  })

  it('a folder that became a file still refuses a send', async () => {
    const { run, a } = await setupRun()
    claude.emit(run.id, { type: 'turn.completed' })
    rmSync(a, { recursive: true })
    writeFileSync(a, 'x')
    await expect(sup.continueRun(run.id, msg('again'))).rejects.toThrow('is not a folder')
    expect(claude.callsOf('send')).toHaveLength(0)
  })

  it('a reply that would queue behind a running turn is refused at once when an extra folder is gone', async () => {
    const { run, a } = await setupRun()
    rmSync(a, { recursive: true })
    // The turn is still running, and a command waits for it to end: it would queue, so it is checked now.
    await expect(sup.continueRun(run.id, { ...msg('again'), command: { name: 'compact', source: 'claude' } } as never)).rejects.toThrow('is gone: remove it to send')
    expect(sup.heldFor(run.id)).toEqual([])
  })

  it('Send again with an extra folder gone is refused before the delivery is claimed, so it can go once the folder is back', async () => {
    const { run, a } = await setupRun()
    await sup.interrupt(run.id)
    appendEvent(db, run.id, { type: 'delivery.uncertain', text: 'Go' })
    claude.calls.length = 0
    rmSync(a, { recursive: true })
    await expect(sup.resolveDelivery(run.id, 'resend')).rejects.toThrow(`Extra folder ${a} is gone: remove it to send`)
    expect(listEventsForRun(db, run.id).at(-1)).toMatchObject({ type: 'delivery.uncertain' })
    expect(claude.calls).toEqual([])
    mkdirSync(a)
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['Go'])
  })

  it('a stale Send again is a no-op while an extra folder is gone, never the folder refusal', async () => {
    const { run, a } = await setupRun()
    await sup.interrupt(run.id)
    const seq = appendEvent(db, run.id, { type: 'delivery.uncertain', text: 'Go' })
    claude.calls.length = 0
    rmSync(a, { recursive: true })
    // Another delivery than the one Chad chose on, then none open at all.
    expect(await sup.resolveDelivery(run.id, 'resend', seq + 1)).toEqual({ ok: false })
    expect(await sup.resolveDelivery(run.id, 'dismiss')).toEqual({ ok: true })
    expect(await sup.resolveDelivery(run.id, 'resend', seq)).toEqual({ ok: false })
    expect(claude.calls).toEqual([])
  })

  it('a Stop begun and done while Send again checks the folders refuses it, leaving the delivery open', async () => {
    const { run } = await setupRun()
    await sup.interrupt(run.id)
    appendEvent(db, run.id, { type: 'delivery.uncertain', text: 'Go' })
    claude.calls.length = 0
    const checked = sup as unknown as { assertExtraFolders: (r: unknown) => Promise<void> }
    const check = checked.assertExtraFolders.bind(sup)
    checked.assertExtraFolders = async (r) => {
      checked.assertExtraFolders = check
      await sup.interrupt(run.id)
      return check(r)
    }
    await expect(sup.resolveDelivery(run.id, 'resend')).rejects.toThrow(STOP_UNDER_WAY)
    expect(listEventsForRun(db, run.id).at(-1)).toMatchObject({ type: 'delivery.uncertain' })
    expect(claude.callsOf('send')).toEqual([])
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['Go'])
  })

  it('Send again of a first message that starts the run fresh is refused, launching nothing, while an extra folder is gone', async () => {
    const folder = join(root, 'work')
    mkdirSync(folder)
    const a = join(root, 'docs')
    mkdirSync(a)
    codex.startError = new StoppedBeforeSendError()
    const run = await sup.startRun('codex', msg('Do it'), { folder, extraFolders: [a] })
    expect(listEventsForRun(db, run.id).at(-1)).toMatchObject({ type: 'delivery.uncertain', resend: 'fresh' })
    codex.startError = undefined
    rmSync(a, { recursive: true })
    await expect(sup.resolveDelivery(run.id, 'resend')).rejects.toThrow('is gone: remove it to send')
    expect(codex.callsOf('start')).toHaveLength(1)
    expect(listEventsForRun(db, run.id).at(-1)).toMatchObject({ type: 'delivery.uncertain', resend: 'fresh' })
  })

  it('live voice is refused, resuming nothing, while an extra folder is gone', async () => {
    const { run, a } = await setupRun()
    claude.emit(run.id, { type: 'turn.completed' })
    await claude.stop(run.id)
    claude.calls.length = 0
    rmSync(a, { recursive: true })
    await expect(sup.holdForVoice(run.id, `fake-${run.id}`)).rejects.toThrow(`Extra folder ${a} is gone: remove it to send`)
    expect(claude.callsOf('resume')).toHaveLength(0)
  })

  it('a message waiting behind a command is not sent once an extra folder went meanwhile: its thread says which', async () => {
    const { run, a } = await setupRun()
    // A command waits for the running turn; the reply waits behind it. Both pass the check now.
    await sup.continueRun(run.id, { ...msg(''), command: { name: 'compact', source: 'claude' } } as never)
    await sup.continueRun(run.id, msg('after compact'))
    expect(sup.heldFor(run.id).map((h) => h.text)).toEqual(['', 'after compact'])
    rmSync(a, { recursive: true })
    claude.emit(run.id, { type: 'turn.completed' })
    await waitUntil(() => {
      if (sup.heldFor(run.id).length > 0) throw new Error('still waiting')
    })
    expect(claude.callsOf('send')).toHaveLength(0)
    const gone = `Extra folder ${a} is gone: remove it to send`
    expect(runNotices(db, run.id).map((n) => n.text)).toEqual([gone])
    // Each shows as not sent, so Send again can send it once the folder is back.
    expect(listEventsForRun(db, run.id).filter((e) => e.type === 'delivery.uncertain').map((e) => (e as { text: string }).text)).toEqual(['', 'after compact'])
  })

  it('startRun refuses extra folders for an agent that runs no folders on this Mac', async () => {
    const a = join(root, 'docs')
    mkdirSync(a)
    await expect(sup.startRun('dot', msg('Go'), { extraFolders: [a] })).rejects.toThrow('This agent runs no folders on this Mac')
    expect(runCount()).toBe(0)
  })
})

describe('the folders runs get into (onFolderReached)', () => {
  const supervisorReaching = (reached: (folder: string) => void): RunSupervisor =>
    new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, { onFolderReached: (run) => reached(run.folder) })

  it('a run that starts or continues in its folder records it; one whose folder is gone records nothing', async () => {
    const reached: string[] = []
    const s = supervisorReaching((f) => reached.push(f))
    const folder = join(root, 'work')
    mkdirSync(folder)
    const run = await s.startRun('claude', msg('Go'), { folder })
    expect(reached).toEqual([folder])
    claude.emit(run.id, { type: 'turn.completed' })
    await s.continueRun(run.id, msg('again'))
    expect(reached).toEqual([folder, folder])
    rmSync(folder, { recursive: true })
    claude.emit(run.id, { type: 'turn.completed' })
    await s.continueRun(run.id, msg('once more'))
    await expect(s.startRun('claude', msg('Go'), { folder: join(root, 'missing') })).rejects.toThrow('Folder not found')
    expect(reached).toEqual([folder, folder])
  })

  /**
   * A run started in a guarded folder, wired as the launch wires it: the folder reached starts its root's check
   * (checkGuardedRoot), whose open `opens` (or EPERM). The grants it records, once that check settled.
   */
  async function startInGuarded(opens: boolean) {
    const home = join(root, `home-${opens}`)
    const folder = join(home, 'Documents/app')
    mkdirSync(folder, { recursive: true })
    const grants = new FolderGrants(db, home)
    setBackgroundAccess((p) => grants.mayTouch(p))
    const opened: string[] = []
    const checks = macOSBlocks(async (path) => {
      opened.push(path)
      if (!opens) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    })
    const s = supervisorReaching((f) => void checkGuardedRoot(checks, f, home, (r) => grants.grant(r)))
    expect(grants.mayTouch(join(home, 'Documents/other'))).toBe(false)
    await s.startRun('claude', msg('Go'), { folder })
    await vi.waitFor(() => expect(opened).toEqual([join(home, 'Documents')]))
    await checks.blocks(join(home, 'Documents'))
    return { grants, home }
  }

  it("grants the guarded folder Orbit's own session got into once its root's check opens it", async () => {
    const { grants, home } = await startInGuarded(true)
    expect(grants.mayTouch(join(home, 'Documents/other'))).toBe(true)
    expect(grants.mayTouch(join(home, 'Desktop/x'))).toBe(false)
  })

  it('records no grant when the folder could be stat-ed but its root will not open', async () => {
    const { grants, home } = await startInGuarded(false)
    expect(grants.mayTouch(join(home, 'Documents/other'))).toBe(false)
  })

  it('an onFolderReached that throws never fails the run', async () => {
    const folder = join(root, 'work')
    mkdirSync(folder)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const run = await supervisorReaching(() => {
      throw new Error('disk full')
    }).startRun('claude', msg('Go'), { folder })
    expect(getRun(db, run.id)?.status).toBe('running')
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('disk full'))
    errors.mockRestore()
  })
})

describe('a run in a folder', () => {
  it('startRun runs in the given folder with the given permissions and broadcasts', async () => {
    const folder = join(root, 'work')
    mkdirSync(folder)
    const run = await sup.startRun('codex', msg('Placeholder ask'), { folder, permissionProfile: 'full', model: 'gpt-5.5' })
    expect(run).toMatchObject({ folder, permissionProfile: 'full', status: 'running', nativeRef: `fake-${run.id}` })
    expect(codex.callsOf('start')[0]?.cfg).toMatchObject({ folder, permissionProfile: 'full', model: 'gpt-5.5' })
    expect(db.prepare('SELECT instruction FROM runs WHERE id = ?').get(run.id)).toEqual({ instruction: 'Placeholder ask' })
    expect(broadcasts).toBeGreaterThan(0)
  })

  it('its events, continues and interrupts broadcast', async () => {
    const folder = join(root, 'work')
    mkdirSync(folder)
    const run = await sup.startRun('claude', msg('Go'), { folder })
    broadcasts = 0
    claude.emit(run.id, { type: 'turn.completed' })
    await sup.continueRun(run.id, msg('again'))
    await sup.interrupt(run.id)
    expect(broadcasts).toBeGreaterThan(0)
    expect(listEventsForRun(db, run.id).filter((e) => e.type === 'message').map((e) => e.type === 'message' && e.text)).toEqual(['Go', 'again'])
  })

  it('a start needs a folder that exists, refused before anything is written', async () => {
    await expect(sup.startRun('claude', msg('Go'))).rejects.toThrow(/needs a folder/)
    await expect(sup.startRun('claude', msg('Go'), { folder: join(root, 'missing') })).rejects.toThrow(/Folder not found/)
    await expect(sup.startRun('claude', msg('Go'), { folder: 'relative/path' })).rejects.toThrow(/absolute/)
    expect(runCount()).toBe(0)
    expect(claude.callsOf('start')).toHaveLength(0)
    expect(broadcasts).toBe(0)
  })
})

describe('Final review: answer and interrupt races', () => {
  it('an answer to a request the provider already closed expires the row instead of reopening it', async () => {
    const run = await sup.startRun('claude', msg('Go'), { folder: root })
    claude.emit(run.id, { type: 'request.opened', providerRequestId: 'r1', kind: 'approval', prompt: {} })
    const pending = allPending()[0]!
    claude.answerError = new RequestGoneError('No open Claude request r1')
    const result = await sup.answer(pending.id, { kind: 'approval', decision: 'accept' })
    expect(result).toEqual({ ok: false, reason: 'expired' })
    expect(allPending()[0]!.state).toBe('expired')
  })

  it('any other answer failure reopens the row for a retry', async () => {
    const run = await sup.startRun('claude', msg('Go'), { folder: root })
    claude.emit(run.id, { type: 'request.opened', providerRequestId: 'r1', kind: 'approval', prompt: {} })
    const pending = allPending()[0]!
    claude.answerError = new Error('stdin closed')
    await expect(sup.answer(pending.id, { kind: 'approval', decision: 'accept' })).rejects.toThrow('stdin closed')
    expect(allPending()[0]!.state).toBe('open')
  })

  it('interrupt does not overwrite a run that failed while the adapter call was pending', async () => {
    const run = await sup.startRun('claude', msg('Go'), { folder: root })
    claude.onInterrupt = (runId) => claude.emit(runId, { type: 'run.failed', message: 'died mid interrupt' })
    await sup.interrupt(run.id)
    const after = getRun(db, run.id)!
    expect(after.status).toBe('failed')
    expect(after.error).toBe('died mid interrupt')
  })
})

describe('Final review: run titles', () => {
  it('cuts at a word boundary within 40 characters and adds an ellipsis', () => {
    expect(runTitle('Check the workbook for broken formulas and summarize')).toBe('Check the workbook for broken formulas…')
    expect(runTitle('Short instruction')).toBe('Short instruction')
    expect(runTitle('x'.repeat(50))).toBe(`${'x'.repeat(40)}…`)
  })

  it('never splits a surrogate pair', () => {
    const title = runTitle(`${'a'.repeat(39)}😀 more words here`)
    expect(title).toBe(`${'a'.repeat(39)}😀…`)
    expect(Array.from(title).length).toBe(41)
  })

  it('startRun stores the cut title', async () => {
    const run = await sup.startRun('claude', msg('Check the workbook for broken formulas and summarize'), { folder: root })
    expect(run.title).toBe('Check the workbook for broken formulas…')
  })
})

describe('resolveDelivery', () => {
  /** A run interrupted by a restart, with its last send marked delivery uncertain. */
  async function uncertainRun(text = 'Draft the memo') {
    const run = await sup.startRun('claude', msg(text), { folder: root })
    await sup.interrupt(run.id)
    appendEvent(db, run.id, { type: 'delivery.uncertain', text })
    claude.calls.length = 0
    return run
  }
  const types = (runId: string) => listEventsForRun(db, runId).map((e) => e.type)

  it('send again continues once and resolves', async () => {
    const run = await uncertainRun()
    broadcasts = 0
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['Draft the memo'])
    expect(types(run.id).slice(-2)).toEqual(['delivery.resolved', 'message'])
    expect(getRun(db, run.id)?.status).toBe('running')
    expect(broadcasts).toBeGreaterThan(0)
  })

  it('dismiss resolves without sending', async () => {
    const run = await uncertainRun()
    broadcasts = 0
    expect(await sup.resolveDelivery(run.id, 'dismiss')).toEqual({ ok: true })
    expect(claude.callsOf('send')).toHaveLength(0)
    expect(claude.callsOf('resume')).toHaveLength(0)
    expect(types(run.id).at(-1)).toBe('delivery.resolved')
    expect(getRun(db, run.id)?.status).toBe('interrupted')
    expect(broadcasts).toBe(1)
  })

  it('resolveDelivery twice sends once', async () => {
    const run = await uncertainRun()
    // Concurrent and sequential repeats: only the first claims the delivery.
    const results = await Promise.all([sup.resolveDelivery(run.id, 'resend'), sup.resolveDelivery(run.id, 'resend')])
    expect(await sup.resolveDelivery(run.id, 'dismiss')).toEqual({ ok: false })
    expect(results).toEqual([{ ok: true }, { ok: false }])
    expect(claude.callsOf('send')).toHaveLength(1)
    expect(types(run.id).filter((t) => t === 'delivery.resolved')).toHaveLength(1)
  })

  it('keeps a retry durable through preflight and transfers ownership with the new prompt', async () => {
    const gemini = new FakeAdapter('gemini')
    const own = new RunSupervisor(db, { claude, codex, gemini, copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const run = await own.startRun('gemini', msg('Start'), { folder: root })
    gemini.sendError = new MessageNotDispatchedError('Withheld')
    await expect(own.continueRun(run.id, msg('Saved'))).rejects.toThrow('Withheld')
    const open = openDeliveryMessage(db, run.id)!
    gemini.sendError = undefined
    const resume = own.continueRun.bind(own)
    const entered = deferred()
    const release = deferred()
    vi.spyOn(own, 'continueRun').mockImplementationOnce(async (...args) => {
      entered.resolve()
      await release.promise
      return resume(...args)
    })
    const retry = own.resolveDelivery(run.id, 'resend', open.seq)
    await entered.promise
    const reader = openDb(dbPath())
    try {
      expect(openDeliveryMessage(reader, run.id)).toEqual(open)
      expect(await own.resolveDelivery(run.id, 'resend', open.seq)).toEqual({ ok: false })
      expect(await own.resolveDelivery(run.id, 'dismiss', open.seq)).toEqual({ ok: false })
    } finally {
      reader.close()
      release.resolve()
    }
    expect(await retry).toEqual({ ok: true })
    expect(openDeliveryMessage(db, run.id)).toBeNull()
    expect(listEventsForRun(db, run.id).filter(e => e.type === 'delivery.resolved')).toHaveLength(1)
    expect(gemini.callsOf('send')).toHaveLength(2)
  })

  it('a later independent Gemini reply leaves the earlier saved prompt retryable once', async () => {
    const gemini = new FakeAdapter('gemini')
    const own = new RunSupervisor(db, { claude, codex, gemini, copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const run = await own.startRun('gemini', msg('Start'), { folder: root })
    gemini.sendError = new MessageNotDispatchedError('Withheld')
    await expect(own.continueRun(run.id, msg('Retry me'))).rejects.toThrow('Withheld')
    const saved = openDeliveryMessage(db, run.id)!
    gemini.sendError = undefined
    await own.continueRun(run.id, msg('Another prompt'))
    expect(openDeliveryMessage(db, run.id)).toEqual(saved)
    expect(await own.resolveDelivery(run.id, 'resend', saved.seq)).toEqual({ ok: true })
    expect(gemini.callsOf('send').map(call => call.text)).toEqual(['Retry me', 'Another prompt', 'Retry me'])
    expect(await own.resolveDelivery(run.id, 'resend', saved.seq)).toEqual({ ok: false })
    expect(openDeliveryMessage(db, run.id)).toBeNull()
  })

  it('keeps a single Gemini retry when the folder disappears after the first refusal', async () => {
    const gemini = new FakeAdapter('gemini')
    const own = new RunSupervisor(db, { claude, codex, gemini, copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const folder = join(root, 'retry')
    mkdirSync(folder)
    const run = await own.startRun('gemini', msg('Start'), { folder })
    gemini.emit(run.id, { type: 'turn.completed' })
    gemini.sendError = new MessageNotDispatchedError('Preparation ended')
    await expect(own.continueRun(run.id, msg('Again'))).rejects.toThrow('Preparation ended')
    const original = openDeliveryMessage(db, run.id)!
    gemini.sendError = undefined
    renameSync(folder, folder + '-moved')
    await expect(own.resolveDelivery(run.id, 'resend', original.seq)).rejects.toThrow('Folder not found')
    expect(gemini.callsOf('send')).toHaveLength(1)
    const retry = openDeliveryMessage(db, run.id)!
    expect(retry.seq).toBeGreaterThan(original.seq)
    expect(retry.message?.text).toBe('Again')
    renameSync(folder + '-moved', folder)
    expect(await own.resolveDelivery(run.id, 'resend', original.seq)).toEqual({ ok: false })
    expect(await own.resolveDelivery(run.id, 'resend', retry.seq)).toEqual({ ok: true })
    expect(gemini.callsOf('send')).toHaveLength(2)
    expect(openDeliveryMessage(db, run.id)).toBeNull()
  })

  it('reopens a Gemini delivery if Send again is refused before the retry is recorded', async () => {
    const gemini = new FakeAdapter('gemini')
    const own = new RunSupervisor(db, { claude, codex, gemini, copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const run = await own.startRun('gemini', msg('Start'), { folder: root })
    gemini.sendError = new MessageNotDispatchedError('Preparation ended')
    // An agent caller still hears a refusal and can recover the original saved prompt and file.
    const image = { path: '/fixture/image.png', mediaType: 'image/png' } as const
    await expect(own.continueRun(run.id, { text: 'Follow up', images: [image] })).rejects.toBeInstanceOf(MessageNotDispatchedError)
    const original = openDeliveryMessage(db, run.id)!
    expect(original.message).toMatchObject({ text: 'Follow up', images: [image] })
    gemini.checkMessage = () => { throw new Error('Retry refused before writing') }
    await expect(own.resolveDelivery(run.id, 'resend', original.seq)).rejects.toThrow('Retry refused before writing')
    expect(gemini.callsOf('send')).toHaveLength(1)
    const reopened = openDeliveryMessage(db, run.id)!
    expect(reopened.seq).toBeGreaterThan(original.seq)
    expect(reopened.event.messageSeq).toBe(original.event.messageSeq)
    expect(reopened.message?.images).toEqual([image])

    gemini.sendError = undefined
    gemini.checkMessage = undefined
    expect(await own.resolveDelivery(run.id, 'resend', original.seq)).toEqual({ ok: false })
    const results = await Promise.all([
      own.resolveDelivery(run.id, 'resend', reopened.seq),
      own.resolveDelivery(run.id, 'resend', reopened.seq),
    ])
    expect(results.filter((result) => result.ok)).toHaveLength(1)
    expect(gemini.callsOf('send')).toHaveLength(2)
    expect(gemini.callsOf('send').at(-1)).toMatchObject({ text: 'Follow up', images: [image] })
    expect(openDeliveryMessage(db, run.id)).toBeNull()
  })

  it('an adapter failure after the claim leaves the run failed with its error and the re-sent message stored', async () => {
    const run = await uncertainRun()
    claude.sendError = new Error('claude exited with code 1')
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(getRun(db, run.id)).toMatchObject({ status: 'failed', error: 'claude exited with code 1' })
    const events = listEventsForRun(db, run.id)
    expect(events.slice(-2)).toEqual([
      { type: 'delivery.resolved' },
      { type: 'message', role: 'user', text: 'Draft the memo', final: true },
    ])
    expect(claude.callsOf('send')).toHaveLength(1)
  })

  it('a message Chad sends after the uncertain one closes it: nothing is open to send again', async () => {
    const run = await uncertainRun()
    await sup.continueRun(run.id, msg('Actually, make it shorter'))
    claude.calls.length = 0
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: false })
    expect(claude.calls).toHaveLength(0)
    expect(types(run.id)).not.toContain('delivery.resolved')
  })

  it('a run with nothing uncertain is a no-op', async () => {
    const run = await sup.startRun('claude', msg('Draft it'), { folder: root })
    claude.calls.length = 0
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: false })
    expect(claude.calls).toHaveLength(0)
    expect(types(run.id)).not.toContain('delivery.resolved')
  })

  it('send again on a run with no session to resume rejects and leaves the delivery open', async () => {
    const run = await sup.startRun('claude', msg('Draft it'), { folder: root })
    await sup.interrupt(run.id)
    db.prepare('UPDATE runs SET native_ref = NULL WHERE id = ?').run(run.id)
    appendEvent(db, run.id, { type: 'delivery.uncertain', text: 'Draft it' })
    await expect(sup.resolveDelivery(run.id, 'resend')).rejects.toThrow('no native session to resume')
    expect(listEventsForRun(db, run.id).at(-1)?.type).toBe('delivery.uncertain')
    expect(await sup.resolveDelivery(run.id, 'dismiss')).toEqual({ ok: true })
  })
})

describe('images', () => {
  const a: StoredAttachment = { path: '/orbit/attachments/a.png', mediaType: 'image/png' }
  const b: StoredAttachment = { path: '/orbit/attachments/b.jpg', mediaType: 'image/jpeg' }
  const userMessages = (runId: string) => listEventsForRun(db, runId).filter((e) => e.type === 'message' && e.role === 'user')

  it('records the saved images on the first message and starts the adapter with them', async () => {
    const run = await sup.startRun('claude', { text: 'What is in these?', images: [a, b] }, { folder: root })
    expect(userMessages(run.id)).toEqual([{ type: 'message', role: 'user', text: 'What is in these?', final: true, images: [a, b] }])
    expect(claude.callsOf('start').map((c) => [c.firstMessage, c.images])).toEqual([['What is in these?', [a, b]]])
  })

  it('records the images on a continued message and sends them with it; none leaves the field out', async () => {
    const run = await sup.startRun('codex', msg('Start'), { folder: root })
    await sup.continueRun(run.id, { text: '', images: [b] })
    await sup.continueRun(run.id, msg('Text only'))
    // Both go into the running first turn, so both are steers.
    expect(userMessages(run.id).slice(1)).toEqual([
      { type: 'message', role: 'user', text: '', final: true, images: [b], steer: true },
      { type: 'message', role: 'user', text: 'Text only', final: true, steer: true },
    ])
    expect(codex.callsOf('send').map((c) => [c.text, c.images])).toEqual([['', [b]], ['Text only', undefined]])
  })

  it('Send again sends the uncertain message with the images it was sent with, resumed or fresh', async () => {
    const run = await sup.startRun('claude', msg('First'), { folder: root })
    await sup.continueRun(run.id, { text: 'Look', images: [a] })
    await sup.interrupt(run.id)
    appendEvent(db, run.id, { type: 'delivery.uncertain', text: 'Look' })
    claude.calls.length = 0
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(claude.callsOf('send').map((c) => [c.text, c.images])).toEqual([['Look', [a]]])
    expect(userMessages(run.id).at(-1)).toEqual({ type: 'message', role: 'user', text: 'Look', final: true, images: [a] })

    const fresh = await sup.startRun('claude', { text: 'Only these', images: [a, b] }, { folder: root })
    await sup.interrupt(fresh.id)
    appendEvent(db, fresh.id, { type: 'delivery.uncertain', text: 'Only these', resend: 'fresh' })
    claude.calls.length = 0
    expect(await sup.resolveDelivery(fresh.id, 'resend')).toEqual({ ok: true })
    expect(claude.callsOf('start').map((c) => [c.firstMessage, c.images])).toEqual([['Only these', [a, b]]])
    expect(userMessages(fresh.id).at(-1)).toEqual({ type: 'message', role: 'user', text: 'Only these', final: true, images: [a, b] })
  })
})

describe('a replayed turn end', () => {
  const outputSeenAt = (runId: string) => (db.prepare('SELECT output_seen_at AS at FROM runs WHERE id = ?').get(runId) as { at: number | null }).at

  it('with hadFinal has output, and clears output_seen_at, like a live final answer', async () => {
    const live = await sup.startRun('codex', msg('Live'), { folder: root })
    const replayed = await sup.startRun('codex', msg('Replayed'), { folder: root })
    const bare = await sup.startRun('codex', msg('No answer'), { folder: root })
    // Each had output from an earlier turn, which Chad has seen.
    for (const run of [live, replayed, bare]) db.prepare('UPDATE runs SET has_output = 1, output_seen_at = 1 WHERE id = ?').run(run.id)
    db.prepare('UPDATE runs SET has_output = 0 WHERE id = ?').run(bare.id)
    codex.emit(live.id, { type: 'message', role: 'assistant', text: 'Done.', final: true })
    codex.emit(live.id, { type: 'turn.completed' })
    // The final answer was stored by the last Orbit; only the turn's end arrives now.
    codex.emit(replayed.id, { type: 'turn.completed', hadFinal: true })
    codex.emit(bare.id, { type: 'turn.completed' })
    expect(getRun(db, live.id)).toMatchObject({ status: 'idle', hasOutput: true })
    expect(getRun(db, replayed.id)).toMatchObject({ status: 'idle', hasOutput: true })
    expect(outputSeenAt(replayed.id)).toBe(outputSeenAt(live.id))
    expect(outputSeenAt(replayed.id)).toBeNull()
    expect(getRun(db, bare.id)).toMatchObject({ status: 'idle', hasOutput: false })
    expect(outputSeenAt(bare.id)).toBe(1)
  })
})

describe('an older keeper generation output', () => {
  it('is stored as history only: the run keeps its status, no hook hears it, and the next turn gets no output from it', async () => {
    const ended: string[] = []
    const own = new FakeAdapter('claude')
    const watched = new RunSupervisor(db, { claude: own, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, { onTurnEnded: () => ended.push('ended') })
    const run = await watched.startRun('claude', msg('Draft'), { folder: root })
    own.emit(run.id, { type: 'turn.completed' })
    ended.length = 0
    own.emit(run.id, { type: 'message', role: 'assistant', text: 'Old answer.', final: true, historical: true })
    own.emit(run.id, { type: 'tool.started', name: 'Bash', summary: 'ls', historical: true })
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: false })
    expect(listEventsForRun(db, run.id).slice(-2)).toEqual([
      { type: 'message', role: 'assistant', text: 'Old answer.', final: true, historical: true },
      { type: 'tool.started', name: 'Bash', summary: 'ls', historical: true },
    ])
    expect(ended).toEqual([])
    own.emit(run.id, { type: 'turn.started' })
    own.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: false })
    expect(ended).toEqual(['ended'])
  })
})

describe("a subagent's files.written", () => {
  it('is stored for its paths only: a background agent writing after the turn ended leaves the run idle', async () => {
    const own = new FakeAdapter('claude')
    const s = new RunSupervisor(db, { claude: own, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const run = await s.startRun('claude', msg('Draft'), { folder: root })
    own.emit(run.id, { type: 'turn.completed' })
    const write: NormalizedEvent = { type: 'files.written', paths: ['/repo/notes.md'] }
    own.emit(run.id, write)
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle' })
    // The session's own call, by contrast, sets it running; both are stored.
    const call: NormalizedEvent = { type: 'tool.started', name: 'Bash', summary: 'ls' }
    own.emit(run.id, call)
    expect(getRun(db, run.id)).toMatchObject({ status: 'running' })
    expect(listEventsForRun(db, run.id).slice(-2)).toEqual([write, call])
  })
})

describe('a thought', () => {
  it('is stored for the live step only: it moves no status and is never the turn output', async () => {
    const own = new FakeAdapter('claude')
    const s = new RunSupervisor(db, { claude: own, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const run = await s.startRun('claude', msg('Draft'), { folder: root })
    own.emit(run.id, { type: 'turn.completed' })
    // A late thought after the turn ended leaves the run idle.
    const thought: NormalizedEvent = { type: 'thought', text: 'Checking the layout' }
    own.emit(run.id, thought)
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: false })
    expect(listEventsForRun(db, run.id).at(-1)).toEqual(thought)
    // A turn that only thought ends with no output: a thought is no answer.
    own.emit(run.id, { type: 'turn.started' })
    own.emit(run.id, thought)
    own.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: false })
  })
})

describe('events of a kept line, stored inside its commit', () => {
  it('reports the previous ref and the first committed live assistant chunk independently', async () => {
    const own = new FakeAdapter('claude')
    const changes: unknown[] = []
    const s = new RunSupervisor(db, { claude: own, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') },
      (id, relink, change) => {
        if (!change) return
        expect(db.isTransaction).toBe(false)
        changes.push({ id, relink, change, nativeRef: getRun(db, id)?.nativeRef, last: listEventsForRun(db, id).at(-1)?.type })
      })
    const run = await s.startRun('claude', msg('First turn'), { folder: root })
    const text = (value: string, options: { historical?: true; replayed?: true } = {}) =>
      own.emit(run.id, { type: 'message', role: 'assistant', text: value, final: false, ...options })
    const relink = (nativeRef: string) => own.emit(run.id, { type: 'run.started', nativeRef })
    expect(changes).toEqual([{ id: run.id, relink: true, change: { prior: null }, nativeRef: run.nativeRef, last: 'run.started' }])
    expect(() => keeperStateStore(db).commit(run.id, () => {
      relink('rolled-back')
      text('Rolled back')
      throw new Error('rollback')
    })).toThrow('rollback')
    expect(changes).toHaveLength(1)
    text('Old generation', { historical: true })
    text('Replayed', { replayed: true })
    text('  ')
    own.emit(run.id, { type: 'thought', text: 'Thinking' })
    own.emit(run.id, { type: 'tool.started', name: 'Tool', summary: 'Tool' })
    expect(changes).toHaveLength(1)
    const replacement = 'replacement'
    keeperStateStore(db).commit(run.id, () => {
      relink(replacement)
      text('First live chunk')
      text('Second chunk')
      expect(changes).toHaveLength(1)
      return { gen: 'g', n: 1 }
    })
    expect(changes.slice(1)).toMatchObject([
      { id: run.id, relink: true, change: { prior: run.nativeRef }, nativeRef: replacement },
      { id: run.id, relink: undefined, change: { firstOutput: true }, nativeRef: replacement, last: 'message' },
    ])
    for (let i = 0; i < 100; i++) text('More chunks')
    await s.continueRun(run.id, msg('Steer'))
    text('Still the same turn')
    expect(changes).toHaveLength(3)

    own.emit(run.id, { type: 'turn.completed' })
    await s.continueRun(run.id, msg('Second turn'))
    text('The first chunk again')
    expect(changes).toHaveLength(4)
    expect(changes.at(-1)).toMatchObject({ relink: undefined, change: { firstOutput: true } })
    own.emit(run.id, { type: 'turn.completed' })
    await s.continueRun(run.id, msg('Stop this turn'))
    await s.interrupt(run.id)
    text('Too late')
    expect(changes).toHaveLength(4)
  })

  it('reports the previous ref when the adapter returns its ref without emitting run.started', async () => {
    const own = new FakeAdapter('claude')
    own.emitRunStarted = false
    const change = vi.fn()
    const s = new RunSupervisor(db, { claude: own, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, change)
    const run = await s.startRun('claude', msg('Start'), { folder: root })
    expect(change.mock.calls.filter(([, relink]) => relink)).toEqual([[run.id, true, { prior: null }]])
  })

  /** A supervisor whose broadcasts and hooks are recorded, each noting whether a transaction was still open. */
  function watched() {
    const own = new FakeAdapter('claude')
    const told: string[] = []
    const note = (what: string) => told.push(`${what}${db.isTransaction ? ' (in transaction)' : ''}`)
    const s = new RunSupervisor(db, { claude: own, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => note('broadcast'), {
      onTurnEnded: () => note('ended'),
      onTurnCompleted: () => note('completed'),
    })
    return { own, told, s }
  }
  const finish = (own: FakeAdapter, runId: string) => {
    own.emit(runId, { type: 'message', role: 'assistant', text: 'Done.', final: true })
    own.emit(runId, { type: 'turn.completed' })
  }

  it('tell the broadcast and the hooks only once that commit is in', async () => {
    const { own, told, s } = watched()
    const run = await s.startRun('claude', msg('Draft'), { folder: root })
    told.length = 0
    keeperStateStore(db).commit(run.id, () => {
      finish(own, run.id)
      return { gen: 'g', n: 1 }
    })
    expect(told).toEqual(['broadcast', 'broadcast', 'ended', 'completed'])
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: true })
  })

  it('a broadcast that throws once that commit is in neither fails the commit nor skips the next event\'s broadcast', async () => {
    const own = new FakeAdapter('claude')
    const broadcasts: number[] = []
    let broken = false
    const s = new RunSupervisor(db, { claude: own, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {
      if (!broken) return
      broadcasts.push(broadcasts.length + 1)
      throw new Error('renderer gone')
    })
    const run = await s.startRun('claude', msg('Draft'), { folder: root })
    broken = true
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    // The adapter acks the line once this returns: a commit that is in must not throw.
    expect(keeperStateStore(db).commit(run.id, () => (finish(own, run.id), { gen: 'g', n: 1 }))).toBeUndefined()
    error.mockRestore()
    expect(broadcasts).toEqual([1, 2])
    expect(keeperStateStore(db).read(run.id)).toMatchObject({ handled: { g: 1 } })
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: true })
  })

  it('tell nothing when that commit rolls back, and leave the run as it was', async () => {
    const { own, told, s } = watched()
    const run = await s.startRun('claude', msg('Draft'), { folder: root })
    told.length = 0
    const before = listEventsForRun(db, run.id)
    expect(() =>
      keeperStateStore(db).commit(run.id, () => {
        finish(own, run.id)
        throw new Error('crashed')
      }),
    ).toThrow('crashed')
    expect(told).toEqual([])
    expect(getRun(db, run.id)).toMatchObject({ status: 'running' })
    expect(listEventsForRun(db, run.id)).toEqual(before)
  })
})

describe('a quit under way', () => {
  it('refuses new starts, sends, continues, resends and voice holds with a clear error, and still lets an answer through', async () => {
    const run = await sup.startRun('claude', msg('Fix it'), { folder: root })
    claude.emit(run.id, { type: 'request.opened', providerRequestId: 'r1', kind: 'approval', prompt: {} })
    sup.closeForQuit()
    await expect(sup.startRun('claude', msg('Another'), { folder: root })).rejects.toThrow(QUITTING)
    await expect(sup.continueRun(run.id, msg('More'))).rejects.toThrow(QUITTING)
    await expect(sup.resolveDelivery(run.id, 'resend')).rejects.toThrow(QUITTING)
    await expect(sup.holdForVoice(run.id, `fake-${run.id}`)).rejects.toThrow(QUITTING)
    expect(claude.callsOf('start')).toHaveLength(1)
    expect(claude.callsOf('send')).toHaveLength(0)
    expect(claude.callsOf('resume')).toHaveLength(0)
    // Nothing was recorded for the refused calls.
    expect(allEvents().filter((e) => e.event.type === 'message' && e.event.role === 'user')).toHaveLength(1)
    const [p] = allPending()
    expect(await sup.answer(p!.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: true })
  })
})

describe('letRunsGo', () => {
  /** An adapter whose dispose records its turn; `fail` rejects it, `hang` never settles. */
  const adapter = (provider: 'claude' | 'codex', order: string[], how: 'ok' | 'fail' | 'hang' = 'ok') => ({
    provider,
    dispose: vi.fn(() => {
      order.push(provider)
      if (how === 'fail') return Promise.reject(new Error(`${provider} keeper gone`))
      return how === 'hang' ? new Promise<void>(() => {}) : Promise.resolve()
    }),
  })

  it('lets every adapter go at once: the second starts while the first is still letting go', async () => {
    let releaseClaude!: () => void
    const events: string[] = []
    const claude = {
      provider: 'claude' as const,
      dispose: vi.fn(() => {
        events.push('claude started')
        return new Promise<void>((r) => (releaseClaude = r)).then(() => void events.push('claude done'))
      }),
    }
    const codex = { provider: 'codex' as const, dispose: vi.fn(async () => void events.push('codex started')) }
    const done = letRunsGo([claude, codex])
    // Sequential would wait for claude before starting codex.
    await vi.waitFor(() => expect(codex.dispose).toHaveBeenCalledTimes(1))
    expect(events).toEqual(['claude started', 'codex started'])
    releaseClaude()
    await done
    expect(events).toEqual(['claude started', 'codex started', 'claude done'])
    expect(claude.dispose).toHaveBeenCalledTimes(1)
  })

  it('one failing does not keep the other from letting go', async () => {
    const order: string[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const claude = adapter('claude', order, 'fail')
    const codex = adapter('codex', order)
    await letRunsGo([claude, codex])
    expect(order).toEqual(['claude', 'codex'])
    expect(codex.dispose).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('[orbit] letting claude runs go at quit failed: claude keeper gone')
    warn.mockRestore()
  })

  it('Codex lets go only once `first` settles (the stop of the watcher a quit left); Claude at once; each by its own deadline', async () => {
    let stopped!: () => void
    const first = new Promise<void>((r) => (stopped = r))
    const claude = adapter('claude', [])
    const codex = adapter('codex', [])
    const start = Date.now()
    const done = letRunsGo([claude, codex], { claude: 5000, codex: 8000 }, first)
    await new Promise((r) => setTimeout(r, 50))
    // Claude's keepers are not the watcher's business: their wait for hello starts at once.
    expect(claude.dispose).toHaveBeenCalledTimes(1)
    expect(codex.dispose).not.toHaveBeenCalled()
    stopped()
    await done
    expect(codex.dispose).toHaveBeenCalledTimes(1)
    for (const [a, ms] of [[claude, 5000], [codex, 8000]] as const) {
      const deadline = (a.dispose.mock.calls[0] as unknown as [number])[0]
      expect(deadline).toBeGreaterThanOrEqual(start + ms)
      expect(deadline).toBeLessThan(start + ms + 100)
    }
  })

  it("by default gives Claude a new keeper's answer time and Codex that after its own steps, and waits for the longer", async () => {
    const claude = adapter('claude', [])
    const codex = adapter('codex', [])
    const start = Date.now()
    await letRunsGo([claude, codex])
    const deadline = (a: typeof claude) => (a.dispose.mock.calls[0] as unknown as [number])[0] - start
    expect(deadline(claude)).toBeGreaterThanOrEqual(KEEPER_ANSWER_MS + CLAUDE_DISPOSE_MARGIN_MS)
    expect(deadline(claude)).toBeLessThan(KEEPER_ANSWER_MS + CLAUDE_DISPOSE_MARGIN_MS + 100)
    // The old watcher's stop, Codex's steps before it starts the watcher, then a whole answer time and its margin.
    const codexMs = OLD_WATCHER_STOP_MS + (CODEX_DISPOSE_MS - CODEX_DISPOSE_MARGIN_MS) + KEEPER_ANSWER_MS + CODEX_DISPOSE_MARGIN_MS
    expect(deadline(codex)).toBeGreaterThanOrEqual(codexMs)
    expect(deadline(codex)).toBeLessThan(codexMs + 100)
    expect(QUIT_LET_GO_MS).toBe(Math.max(KEEPER_ANSWER_MS + CLAUDE_DISPOSE_MARGIN_MS, codexMs))
  })

  it('waits for a `first` that never settles at most OLD_WATCHER_STOP_MS, and still ends within the longer deadline', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      let done = false
      const codex = adapter('codex', [])
      void letRunsGo([adapter('claude', [], 'hang'), codex], { claude: 5000, codex: 4000 }, new Promise(() => {})).then(() => (done = true))
      await vi.advanceTimersByTimeAsync(OLD_WATCHER_STOP_MS - 1)
      expect(codex.dispose).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(codex.dispose).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(5000 - OLD_WATCHER_STOP_MS - 1)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(done).toBe(true)
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('gives up waiting after its bound, so a quit is never held', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      let done = false
      const codex = adapter('codex', [])
      void letRunsGo([adapter('claude', [], 'hang'), codex], { claude: 5000, codex: 3000 }).then(() => (done = true))
      await vi.advanceTimersByTimeAsync(0)
      expect(codex.dispose).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(4999)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(done).toBe(true)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('letting runs go took over 5000 ms'))
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('slash commands', () => {
  const LISTED: SlashCommand[] = [
    { name: 'compact', description: 'Compact the conversation', source: 'builtin' },
    { name: 'review', description: 'Review changes', source: 'builtin' },
  ]
  let cmd: RunSupervisor
  /** Chad's typed text as the IPC handlers mark it against the menu's list. */
  const t = (text: string) => typed(text, LISTED)
  const sends = () => claude.callsOf('send').map((c) => c.text)
  const userTexts = (runId: string) =>
    listEventsForRun(db, runId).flatMap((e) => (e.type === 'message' && e.role === 'user' ? [e.text] : []))

  beforeEach(() => {
    // Adapters of its own: the file's supervisor would otherwise hear the turn events first.
    claude = new FakeAdapter('claude')
    codex = new FakeAdapter('codex')
    cmd = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => void broadcasts++)
  })

  it('startRun sends a typed command as one, and records it on the first message', async () => {
    const run = await cmd.startRun('codex', t('/compact'), { folder: root })
    expect(codex.callsOf('start')[0]).toMatchObject({ firstMessage: '/compact', command: { name: 'compact', args: '' } })
    expect(listEventsForRun(db, run.id)[0]).toMatchObject({ type: 'message', role: 'user', text: '/compact', command: { name: 'compact', args: '' } })
    // A path, or a word no list has, goes as text.
    await cmd.startRun('codex', t('/Users/example/notes.md has the list'), { folder: root })
    await cmd.startRun('codex', t('/nope'), { folder: root })
    expect(codex.callsOf('start').slice(1).map((c) => 'command' in c)).toEqual([false, false])
  })

  it('Send again replays a command exactly as typed: the stored message carries it, with no list to look it up in', async () => {
    const run = await cmd.startRun('claude', msg('Work on it'), { folder: root })
    claude.emit(run.id, { type: 'turn.completed' })
    await cmd.continueRun(run.id, t('/review the auth change'))
    expect(listEventsForRun(db, run.id).filter((e) => e.type === 'message' && e.role === 'user').at(-1)).toMatchObject({
      text: '/review the auth change',
      command: { name: 'review', args: 'the auth change' },
    })
    // Its delivery came out uncertain (a restart): Send again sends it as the command it was, not as text.
    await cmd.interrupt(run.id)
    appendEvent(db, run.id, { type: 'delivery.uncertain', text: '/review the auth change' })
    claude.calls.length = 0
    expect(await cmd.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(claude.callsOf('send')).toEqual([expect.objectContaining({ text: '/review the auth change', command: { name: 'review', args: 'the auth change' } })])

    // A first message sent again as a fresh start keeps its command too.
    const fresh = await cmd.startRun('codex', t('/compact'), { folder: root })
    await cmd.interrupt(fresh.id)
    appendEvent(db, fresh.id, { type: 'delivery.uncertain', text: '/compact', resend: 'fresh' })
    codex.calls.length = 0
    expect(await cmd.resolveDelivery(fresh.id, 'resend')).toEqual({ ok: true })
    expect(codex.callsOf('start')).toEqual([expect.objectContaining({ firstMessage: '/compact', command: { name: 'compact', args: '' } })])
  })

  it('a first message prepared by Orbit carries no command', async () => {
    await cmd.startRun('codex', msg('/compact'), { folder: root, firstMessage: '/compact' })
    const first = codex.callsOf('start')[0]!
    expect(first.firstMessage).toBe('/compact')
    expect('command' in first).toBe(false)
  })

  it('continueRun holds a command sent mid-turn until the turn ends, and what is sent after it waits behind it', async () => {
    const run = await cmd.startRun('claude', msg('Work on it'), { folder: root })
    expect(getRun(db, run.id)!.status).toBe('running')
    // With nothing waiting, text mid-turn steers at once.
    await cmd.continueRun(run.id, t('also check the tests'))
    expect(sends()).toEqual(['also check the tests'])
    await cmd.continueRun(run.id, t('/compact'))
    expect(sends()).toEqual(['also check the tests'])
    // Once a command waits, text sent after it waits behind it, in the order typed.
    await cmd.continueRun(run.id, t('then summarize'))
    expect(sends()).toEqual(['also check the tests'])

    claude.emit(run.id, { type: 'turn.completed' })
    // One sent while the first is on its way (the run idle for a moment) waits behind the rest.
    await cmd.continueRun(run.id, t('/review'))
    await vi.waitFor(() => expect(sends()).toEqual(['also check the tests', '/compact']))
    expect(claude.callsOf('send')[1]).toMatchObject({ command: { name: 'compact', args: '' } })
    // Recorded when it went, as its own message after the turn it waited on.
    expect(userTexts(run.id)).toEqual(['Work on it', 'also check the tests', '/compact'])
    expect(getRun(db, run.id)!.status).toBe('running')
    await new Promise((r) => setTimeout(r, 10))
    expect(sends()).toEqual(['also check the tests', '/compact'])

    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(sends()).toEqual(['also check the tests', '/compact', 'then summarize']))
    expect('command' in claude.callsOf('send')[2]!).toBe(false)
    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(sends()).toEqual(['also check the tests', '/compact', 'then summarize', '/review']))
  })

  it('a command sent to an idle run is on its way until the session has it: what follows waits behind it', async () => {
    const run = await cmd.startRun('claude', msg('Work on it'), { folder: root })
    claude.emit(run.id, { type: 'turn.completed' })
    // The second arrives before the run reads running.
    const first = cmd.continueRun(run.id, t('/compact'))
    const second = cmd.continueRun(run.id, t('/review'))
    const third = cmd.continueRun(run.id, t('and then this'))
    await Promise.all([first, second, third])
    expect(sends()).toEqual(['/compact'])
    expect(cmd.heldCount()).toBe(2)
    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(sends()).toEqual(['/compact', '/review']))
    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(sends()).toEqual(['/compact', '/review', 'and then this']))
    expect('command' in claude.callsOf('send')[2]!).toBe(false)
  })

  it('a Stop drops what waits only once its interrupt resolves; a Stop that fails lets it go on', async () => {
    const run = await cmd.startRun('claude', msg('Work on it'), { folder: root })
    await cmd.continueRun(run.id, t('/compact'))
    let duringInterrupt: string[] = []
    claude.onInterrupt = () => {
      duringInterrupt = listEventsForRun(db, run.id).map((e) => e.type)
      throw new Error('the CLI did not answer')
    }
    await expect(cmd.interrupt(run.id)).rejects.toThrow('the CLI did not answer')
    expect(duringInterrupt).not.toContain('delivery.uncertain')
    expect(listEventsForRun(db, run.id).map((e) => e.type)).not.toContain('delivery.uncertain')
    expect(cmd.heldCount()).toBe(1)
    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(sends()).toEqual(['/compact']))

    await cmd.continueRun(run.id, t('/review'))
    claude.onInterrupt = () => {
      // The turn ends (failing) while the Stop is under way: still nothing dropped until the interrupt resolves.
      claude.emit(run.id, { type: 'run.failed', message: 'stopped mid-tool' })
      duringInterrupt = listEventsForRun(db, run.id).map((e) => e.type)
    }
    await cmd.interrupt(run.id)
    expect(duringInterrupt).not.toContain('delivery.uncertain')
    expect(listEventsForRun(db, run.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: '/review', messageSeq: expect.any(Number) })
  })

  it('a turn that completes while a Stop is under way releases nothing: what waited is dropped once the Stop resolves', async () => {
    const run = await cmd.startRun('claude', msg('Work on it'), { folder: root })
    await cmd.continueRun(run.id, t('/compact'))
    claude.onInterrupt = () => claude.emit(run.id, { type: 'turn.completed' })
    await cmd.interrupt(run.id)
    await new Promise((r) => setTimeout(r, 10))
    expect(claude.callsOf('send')).toEqual([])
    expect(listEventsForRun(db, run.id).slice(-2)).toEqual([
      { type: 'message', role: 'user', text: '/compact', final: true, command: { name: 'compact', args: '' } },
      { type: 'delivery.uncertain', text: '/compact', messageSeq: expect.any(Number) },
    ])
    expect(cmd.heldCount()).toBe(0)
  })

  it('a command the Codex app refuses is marked not sent before what waited behind it', async () => {
    const run = await cmd.startRun('codex', msg('Work on it'), { folder: root })
    codex.emit(run.id, { type: 'turn.completed' })
    codex.sendError = new WriterHeldError('thread already has an active writer')
    // The second arrives while the first is on its way: it waits behind it, and drops with it.
    const first = cmd.continueRun(run.id, t('/compact'))
    const second = cmd.continueRun(run.id, t('and then this'))
    await expect(first).rejects.toBeInstanceOf(WriterHeldError)
    await second
    const tail = listEventsForRun(db, run.id).filter((e) => (e.type === 'message' && e.role === 'user') || e.type === 'delivery.uncertain')
    expect(tail.slice(-4)).toEqual([
      expect.objectContaining({ type: 'message', role: 'user', text: '/compact' }),
      { type: 'delivery.uncertain', text: '/compact', messageSeq: expect.any(Number) },
      { type: 'message', role: 'user', text: 'and then this', final: true },
      { type: 'delivery.uncertain', text: 'and then this', messageSeq: expect.any(Number) },
    ])
    expect(cmd.appHolds(getRun(db, run.id)!.nativeRef!)).toBe(true)
  })

  it('a command its provider cannot run as given is refused before anything is recorded, the run as it was (B1, C9)', async () => {
    codex.checkMessage = (m) => {
      if (m.command?.name === 'review' && m.images.length) throw new Error('/review takes no attached files')
    }
    const goalCheck = (m: { command?: { name: string; args: string } }) => {
      if (m.command?.name === 'goal' && !m.command.args) throw new Error('Type an objective after /goal')
    }
    const check = codex.checkMessage
    codex.checkMessage = (m) => {
      check(m)
      goalCheck(m)
    }
    // The adapter itself would throw on send, as the real one does, after the run recorded it.
    const run = await cmd.startRun('codex', msg('Work on it'), { folder: root })
    codex.emit(run.id, { type: 'turn.completed' })
    const before = listEventsForRun(db, run.id).length
    codex.sendError = new Error('Type an objective after /goal')
    const goal = typed('/goal', [{ name: 'goal', description: '', source: 'builtin' }])
    await expect(cmd.continueRun(run.id, goal)).rejects.toThrow('Type an objective after /goal')
    expect(getRun(db, run.id)!.status).toBe('idle')
    expect(listEventsForRun(db, run.id)).toHaveLength(before)
    const review = { ...t('/review'), images: [{ path: join(root, 'a.png'), mediaType: 'image/png' as const }] }
    await expect(cmd.continueRun(run.id, review)).rejects.toThrow('/review takes no attached files')
    expect(listEventsForRun(db, run.id)).toHaveLength(before)
    // On start too: nothing is created.
    const runs = listEventsForRun(db, run.id).length
    await expect(cmd.startRun('codex', goal, { folder: root })).rejects.toThrow('Type an objective after /goal')
    expect(codex.callsOf('start')).toHaveLength(1)
    expect(listEventsForRun(db, run.id)).toHaveLength(runs)
  })

  it('a Stop that starts and finishes while a command waits on the resume keeps the command from being sent (A1)', async () => {
    const run = await cmd.startRun('claude', msg('Work on it'), { folder: root })
    claude.emit(run.id, { type: 'turn.completed' })
    await claude.stop(run.id)
    let resumed!: () => void
    claude.beforeResume = () => new Promise<void>((r) => (resumed = r))
    const sent = cmd.continueRun(run.id, t('/compact'))
    await vi.waitFor(() => expect(claude.callsOf('resume')).toHaveLength(1))
    const behind = cmd.continueRun(run.id, t('and then this'))
    await behind
    await cmd.interrupt(run.id)
    resumed()
    await expect(sent).rejects.toThrow(STOP_UNDER_WAY)
    expect(claude.callsOf('send')).toEqual([])
    const tail = listEventsForRun(db, run.id).filter((e) => (e.type === 'message' && e.role === 'user') || e.type === 'delivery.uncertain')
    expect(tail.slice(-4)).toEqual([
      expect.objectContaining({ type: 'message', role: 'user', text: '/compact' }),
      { type: 'delivery.uncertain', text: '/compact', messageSeq: expect.any(Number) },
      { type: 'message', role: 'user', text: 'and then this', final: true },
      { type: 'delivery.uncertain', text: 'and then this', messageSeq: expect.any(Number) },
    ])
    expect(cmd.heldCount()).toBe(0)
  })

  it("a command as a new run's first message is on its way while the run starts: a reply then waits behind it (A2)", async () => {
    let started!: () => void
    codex.beforeStartResolves = () => new Promise<void>((r) => (started = r))
    const starting = cmd.startRun('codex', t('/review'), { folder: root })
    await vi.waitFor(() => expect(codex.callsOf('start')).toHaveLength(1))
    const runId = codex.callsOf('start')[0]!.cfg.runId
    await cmd.continueRun(runId, t('and look at the tests'))
    expect(codex.callsOf('send')).toEqual([])
    expect(cmd.heldFor(runId).map((h) => h.text)).toEqual(['and look at the tests'])
    started()
    await starting
    expect(codex.callsOf('send')).toEqual([])
    codex.emit(runId, { type: 'turn.completed' })
    await vi.waitFor(() => expect(codex.callsOf('send').map((c) => c.text)).toEqual(['and look at the tests']))
  })

  /** A loop the run's session record shows scheduled (what observeOwnRuns stores between Orbit's turns). */
  const recordLoop = (runId: string) => {
    trackOrbitSession(db, runId)
    const loop = { id: '2ba80af3', kind: 'loop', name: 'say LOOP-TICK', startedAt: null, activity: null, until: new Date(Date.now() + 3_600_000).toISOString() }
    setOwnRecord(db, runId, { lastTurn: 'completed', recordActivityAt: Date.now(), jobsText: JSON.stringify([loop]) })
  }

  it('holds a connector restart through a loop cancellation between turns', async () => {
    const run = await cmd.startRun('claude', msg('/loop 1m say LOOP-TICK'), { folder: root })
    claude.emit(run.id, { type: 'run.failed', message: 'boom' })
    recordLoop(run.id)
    const entered = deferred()
    const finish = deferred()
    vi.spyOn(claude, 'interrupt').mockImplementationOnce(() => {
      entered.resolve()
      return finish.promise
    })
    const stopping = cmd.interrupt(run.id)
    await entered.promise
    expect(cmd.hasPendingOperations).toBe(true)
    finish.resolve()
    await stopping
    expect(cmd.hasPendingOperations).toBe(false)
  })

  it('Stop on a failed run whose record shows a loop reaches the adapter to cancel it (B4)', async () => {
    const run = await cmd.startRun('claude', msg('/loop 1m say LOOP-TICK'), { folder: root })
    claude.emit(run.id, { type: 'run.failed', message: 'boom' })
    recordLoop(run.id)
    await cmd.interrupt(run.id)
    expect(claude.callsOf('interrupt')).toHaveLength(1)
    expect(getRun(db, run.id)!.status).toBe('interrupted')
    // Its loop not cancelled: said, never a silent success.
    recordLoop(run.id)
    claude.interruptOutcome = 'The loop may still be scheduled: Claude did not cancel it.'
    await cmd.interrupt(run.id)
    expect(getRun(db, run.id)!.error).toBe('The loop may still be scheduled: Claude did not cancel it.')
    // A failed run with no loop is left as it is.
    const plain = await cmd.startRun('claude', msg('Work'), { folder: root })
    claude.emit(plain.id, { type: 'run.failed', message: 'boom' })
    const before = claude.callsOf('interrupt').length
    await cmd.interrupt(plain.id)
    expect(claude.callsOf('interrupt')).toHaveLength(before)
    expect(getRun(db, plain.id)!.status).toBe('failed')
  })

  it('Stop on a looping run hands the adapter its config, live process or not, and resumes nothing itself (B4, R1)', async () => {
    const run = await cmd.startRun('claude', msg('/loop 1m say LOOP-TICK'), { folder: root })
    claude.emit(run.id, { type: 'turn.completed' })
    await claude.stop(run.id)
    recordLoop(run.id)
    await cmd.interrupt(run.id)
    expect(claude.callsOf('resume')).toEqual([])
    const [stop] = claude.callsOf('interrupt')
    expect(stop!.loopCfg).toMatchObject({ runId: run.id, folder: root, nativeRef: getRun(db, run.id)!.nativeRef })
    expect(getRun(db, run.id)!.error).toBeNull()
    // A Stop with no loop on record gives none.
    const plain = await cmd.startRun('claude', msg('Work'), { folder: root })
    await cmd.interrupt(plain.id)
    expect(claude.callsOf('interrupt').at(-1)).toEqual({ method: 'interrupt', runId: plain.id })
  })

  it("the Codex app's hold expires after a minute, and a send it refuses again holds it again (A5)", async () => {
    const run = await cmd.startRun('codex', msg('Work on it'), { folder: root })
    codex.emit(run.id, { type: 'turn.completed' })
    const ref = getRun(db, run.id)!.nativeRef!
    const now = vi.spyOn(Date, 'now')
    const t0 = Date.now()
    now.mockReturnValue(t0)
    codex.sendError = new WriterHeldError('thread already has an active writer')
    await expect(cmd.continueRun(run.id, msg('One'))).rejects.toBeInstanceOf(WriterHeldError)
    expect(cmd.appHolds(ref)).toBe(true)
    now.mockReturnValue(t0 + 59_000)
    expect(cmd.appHolds(ref)).toBe(true)
    now.mockReturnValue(t0 + 61_000)
    expect(cmd.appHolds(ref)).toBe(false)
    await expect(cmd.continueRun(run.id, msg('Two'))).rejects.toBeInstanceOf(WriterHeldError)
    expect(cmd.appHolds(ref)).toBe(true)
    now.mockRestore()
  })

  it('the quit guard hears what waits: counted while it waits, told when it is dropped, forgotten for a run continued elsewhere', async () => {
    const heldChanged = vi.fn()
    const counted = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, {}, { heldChanged })
    const run = await counted.startRun('claude', msg('Work on it'), { folder: root })
    await counted.continueRun(run.id, t('/compact'))
    await counted.continueRun(run.id, t('and then this'))
    expect(counted.heldCount()).toBe(2)
    await counted.interrupt(run.id)
    expect(counted.heldCount()).toBe(0)
    expect(heldChanged).toHaveBeenCalled()

    const other = await counted.startRun('claude', msg('Work on more'), { folder: root })
    await counted.continueRun(other.id, t('/compact'))
    expect(counted.heldCount()).toBe(1)
    heldChanged.mockClear()
    // Continued in another app: it can no longer go through Orbit, so it no longer counts. Counting is only a count
    // (K8): it writes nothing and tells no one, so the quit guard asking for it is never called back from inside.
    expect(markContinuedElsewhere(db, other.id, Date.now(), 'terminal')).toBe(true)
    const events = listEventsForRun(db, other.id).length
    expect(counted.heldCount()).toBe(0)
    expect(heldChanged).not.toHaveBeenCalled()
    expect(listEventsForRun(db, other.id)).toHaveLength(events)
    // The event that made it so drops it as not sent, and tells the quit guard.
    counted.continuedElsewhere(other.id)
    expect(heldChanged).toHaveBeenCalled()
    expect(listEventsForRun(db, other.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: '/compact', messageSeq: expect.any(Number) })
    expect(counted.heldFor(other.id)).toEqual([])
  })

  it('counting what waits never re-enters the quit guard, which asks for the count again when told (K8)', async () => {
    let counting = 0
    let nested = 0
    const counted: RunSupervisor = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, {}, {
      // As the quit guard does (turnEnded): told, it asks for the count.
      heldChanged: () => {
        if (counting > 0) nested++
        counted.heldCount()
      },
    })
    const run = await counted.startRun('claude', msg('Work on it'), { folder: root })
    await counted.continueRun(run.id, t('/compact'))
    expect(markContinuedElsewhere(db, run.id, Date.now(), 'terminal')).toBe(true)
    counting++
    expect(counted.heldCount()).toBe(0)
    counting--
    expect(nested).toBe(0)
  })

  it("a new run's first-message command counts once, as its turn, not again as waiting (R14)", async () => {
    let started!: () => void
    claude.beforeStartResolves = () => new Promise<void>((r) => (started = r))
    const starting = cmd.startRun('claude', t('/compact'), { folder: root })
    await vi.waitFor(() => expect(started).toBeTypeOf('function'))
    // Recorded on the run, which the quit guard counts as a turn: nothing is waiting.
    expect(cmd.heldCount()).toBe(0)
    const runId = claude.callsOf('start')[0]!.cfg.runId
    await cmd.continueRun(runId, msg('and then this'))
    expect(cmd.heldCount()).toBe(1)
    started()
    await starting
  })

  it("a first command still on its way to a provider whose turns outlive Orbit counts as held: the quit guard warns (F8)", async () => {
    // Codex takes its runs back at launch, so the quit guard counts none of its turns: what is not yet with the
    // app-server (here, a first /compact waiting for the roots lock) is lost by a quit unless counted here.
    codex.reattach = async () => 'none'
    let landed!: () => void
    codex.beforeStartResolves = () => new Promise<void>((r) => (landed = r))
    const starting = cmd.startRun('codex', t('/compact'), { folder: root })
    await vi.waitFor(() => expect(landed).toBeTypeOf('function'))
    expect(cmd.heldCount()).toBe(1)
    landed()
    await starting
    expect(cmd.heldCount()).toBe(0)
    // A provider whose runs end with Orbit counts it once, as its turn (R14).
    claude.beforeStartResolves = () => new Promise<void>((r) => (landed = r))
    const claudeStart = cmd.startRun('claude', t('/compact'), { folder: root })
    await vi.waitFor(() => expect(claude.callsOf('start')).toHaveLength(1))
    expect(cmd.heldCount()).toBe(0)
    landed()
    await claudeStart
  })

  it('held commands go one per turn, in order', async () => {
    const run = await cmd.startRun('claude', msg('Work on it'), { folder: root })
    await cmd.continueRun(run.id, t('/compact'))
    await cmd.continueRun(run.id, t('/review the auth change'))
    claude.emit(run.id, { type: 'turn.completed' })
    // Sent while the first is on its way (the run idle for a moment): it waits behind the rest, never beside them.
    await cmd.continueRun(run.id, t('/compact'))
    await vi.waitFor(() => expect(sends()).toEqual(['/compact']))
    await new Promise((r) => setTimeout(r, 10))
    expect(sends()).toEqual(['/compact'])

    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(sends()).toEqual(['/compact', '/review the auth change']))
    expect(claude.callsOf('send')[1]!).toMatchObject({ command: { name: 'review', args: 'the auth change' } })
    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(sends()).toEqual(['/compact', '/review the auth change', '/compact']))
    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(getRun(db, run.id)!.status).toBe('idle'))

    // Nothing waits now: a command on the idle run goes at once.
    await cmd.continueRun(run.id, t('/review'))
    expect(sends()).toEqual(['/compact', '/review the auth change', '/compact', '/review'])
  })

  it('a held command left by Stop becomes an uncertain delivery', async () => {
    const run = await cmd.startRun('claude', msg('Work on it'), { folder: root })
    await cmd.continueRun(run.id, t('/compact'))
    await cmd.interrupt(run.id)
    const events = listEventsForRun(db, run.id)
    expect(events.slice(-2)).toEqual([
      { type: 'message', role: 'user', text: '/compact', final: true, command: { name: 'compact', args: '' } },
      { type: 'delivery.uncertain', text: '/compact', messageSeq: expect.any(Number) },
    ])
    // A later turn end sends nothing.
    claude.emit(run.id, { type: 'turn.completed' })
    await new Promise((r) => setTimeout(r, 10))
    expect(claude.callsOf('send')).toEqual([])

    // Send again sends it, as the command it is.
    expect(await cmd.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(claude.callsOf('send')).toEqual([expect.objectContaining({ text: '/compact', command: { name: 'compact', args: '' } })])
  })

  it('Stop while a held command is on its way sends neither it nor those behind it', async () => {
    const run = await cmd.startRun('claude', msg('Work on it'), { folder: root })
    await cmd.continueRun(run.id, t('/compact'))
    await cmd.continueRun(run.id, t('/review'))
    claude.emit(run.id, { type: 'turn.completed' })
    // The first is on its way (the run idle for a moment) when Stop comes.
    await cmd.interrupt(run.id)
    await vi.waitFor(() => expect(listEventsForRun(db, run.id).filter((e) => e.type === 'delivery.uncertain')).toHaveLength(2))
    expect(claude.callsOf('send')).toEqual([])
    expect(listEventsForRun(db, run.id).slice(-4)).toEqual([
      { type: 'message', role: 'user', text: '/compact', final: true, command: { name: 'compact', args: '' } },
      { type: 'delivery.uncertain', text: '/compact', messageSeq: expect.any(Number) },
      { type: 'message', role: 'user', text: '/review', final: true, command: { name: 'review', args: '' } },
      { type: 'delivery.uncertain', text: '/review', messageSeq: expect.any(Number) },
    ])
    expect(getRun(db, run.id)!.status).toBe('interrupted')
  })

  it('a released command a Stop catches after it was recorded reads as not sent once, and what waited behind it drops after it', async () => {
    const run = await cmd.startRun('claude', msg('Work on it'), { folder: root })
    await cmd.continueRun(run.id, t('/compact'))
    await cmd.continueRun(run.id, t('/review'))
    let resumed!: () => void
    vi.spyOn(claude, 'resume').mockImplementation(() => new Promise<void>((r) => (resumed = r)))
    let stopped!: () => void
    vi.spyOn(claude, 'interrupt').mockImplementation(() => new Promise<void>((r) => (stopped = r)))
    claude.emit(run.id, { type: 'turn.completed' })
    // /compact is released and recorded, its session resuming, when Stop comes.
    await vi.waitFor(() => expect(resumed).toBeTypeOf('function'))
    const stop = cmd.interrupt(run.id)
    resumed()
    const notSent = () => listEventsForRun(db, run.id).filter((e) => (e.type === 'message' && e.role === 'user') || e.type === 'delivery.uncertain').slice(1)
    await vi.waitFor(() => expect(notSent()).toHaveLength(2))
    // The Stop is still under way: what waits behind it stays until it resolves, and nothing new goes in.
    expect(cmd.heldCount()).toBe(1)
    await expect(cmd.continueRun(run.id, t('and this'))).rejects.toThrow(STOP_UNDER_WAY)
    stopped()
    await stop
    expect(claude.callsOf('send')).toEqual([])
    expect(notSent()).toEqual([
      expect.objectContaining({ type: 'message', role: 'user', text: '/compact' }),
      { type: 'delivery.uncertain', text: '/compact', messageSeq: expect.any(Number) },
      expect.objectContaining({ type: 'message', role: 'user', text: '/review' }),
      { type: 'delivery.uncertain', text: '/review', messageSeq: expect.any(Number) },
    ])
    expect(cmd.heldCount()).toBe(0)
    expect(getRun(db, run.id)!.status).toBe('interrupted')
  })

  it('held commands are dropped as uncertain deliveries when the run fails', async () => {
    const run = await cmd.startRun('claude', msg('Work on it'), { folder: root })
    await cmd.continueRun(run.id, t('/compact'))
    await cmd.continueRun(run.id, t('/review'))
    claude.emit(run.id, { type: 'run.failed', message: 'CLI crashed' })
    await vi.waitFor(() => expect(listEventsForRun(db, run.id).filter((e) => e.type === 'delivery.uncertain')).toHaveLength(2))
    expect(listEventsForRun(db, run.id).filter((e) => e.type === 'delivery.uncertain')).toEqual([
      { type: 'delivery.uncertain', text: '/compact', messageSeq: expect.any(Number) },
      { type: 'delivery.uncertain', text: '/review', messageSeq: expect.any(Number) },
    ])
    expect(claude.callsOf('send')).toEqual([])
  })
  it('a Stop that fails leaves what waits behind a command that went: it goes after that turn as ever', async () => {
    const run = await cmd.startRun('claude', msg('Work on it'), { folder: root })
    claude.emit(run.id, { type: 'turn.completed' })
    let delivered!: () => void
    const send = vi.spyOn(claude, 'send').mockImplementationOnce(() => new Promise<void>((r) => (delivered = r)))
    // The command is with the session (its send not answered yet) when Stop comes, and fails.
    const sending = cmd.continueRun(run.id, t('/compact'))
    await vi.waitFor(() => expect(delivered).toBeTypeOf('function'))
    await cmd.continueRun(run.id, t('and then this'))
    claude.onInterrupt = () => {
      throw new Error('the CLI did not answer')
    }
    await expect(cmd.interrupt(run.id)).rejects.toThrow('the CLI did not answer')
    delivered()
    await sending
    expect(cmd.heldCount()).toBe(1)
    expect(listEventsForRun(db, run.id).map((e) => e.type)).not.toContain('delivery.uncertain')
    send.mockRestore()
    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(claude.callsOf('send').map((c) => c.text).at(-1)).toBe('and then this'))
  })
})

describe('held messages across a restart', () => {
  const LISTED: SlashCommand[] = [
    { name: 'compact', description: 'Compact the conversation', source: 'builtin' },
    { name: 'review', description: 'Review changes', source: 'builtin' },
  ]
  const t = (text: string) => typed(text, LISTED)
  let first: RunSupervisor

  beforeEach(() => {
    claude = new FakeAdapter('claude')
    codex = new FakeAdapter('codex')
    first = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
  })

  /** Orbit gone mid-turn and back: new adapters and a new supervisor on the same data, its launch check run. */
  const relaunch = async ({ setup, ...options }: SupervisorOptions & { setup?: (a: { claude: FakeAdapter; codex: FakeAdapter }) => void } = {}) => {
    const next = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex') }
    setup?.(next)
    const sup2 = new RunSupervisor(db, { ...next, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, {}, options)
    await sup2.reconcileAfterRestart()
    return { sup2, ...next }
  }
  /** The run's turn finished while Orbit was closed: its record says so, and the launch check recovers it to idle. */
  const finishedInRecord = (adapter: FakeAdapter, runId: string) =>
    adapter.history.set(`fake-${runId}`, {
      turns: [{ userText: 'Work on it', status: 'completed', assistantFinal: 'Done.', startedAt: new Date(Date.now() - 1000).toISOString(), endedAt: new Date().toISOString() }],
      lastActivityAt: new Date().toISOString(),
    })
  const userAndUncertain = (runId: string) =>
    listEventsForRun(db, runId).flatMap((e) => (e.type === 'message' && e.role === 'user' ? [`user ${e.text}`] : e.type === 'delivery.uncertain' ? [`not sent ${e.text}`] : []))
  const outboxRows = () => (db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n

  it('restores an independent queued message beside a confirmed unsent Gemini reply', async () => {
    const run = await first.startRun('gemini', msg('Initial'), { folder: root })
    setRunStatus(db, run.id, 'idle')
    const messageSeq = appendEvent(db, run.id, { type: 'message', role: 'user', text: 'Retry', final: true })
    appendEvent(db, run.id, { type: 'delivery.uncertain', messageSeq, text: 'Retry', savedForRetry: true })
    insertOutbox(db, 'run', run.id, msg('Independent'))
    const gemini = new FakeAdapter('gemini')
    const next = new RunSupervisor(db, { claude, codex, gemini, copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    await next.reconcileAfterRestart()
    await vi.waitFor(() => expect(gemini.callsOf('send').map(call => call.text)).toEqual(['Independent']))
    expect(openDeliveryMessage(db, run.id)?.event.messageSeq).toBe(messageSeq)
    expect(outboxRows()).toBe(0)
  })

  it('what waited behind a command when Orbit went goes once it is back, in order and by the same rules', async () => {
    const run = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/compact'))
    await first.continueRun(run.id, t('then summarize'))
    expect(outboxRows()).toBe(2)
    const { sup2, claude: claude2 } = await relaunch({ setup: (a) => finishedInRecord(a.claude, run.id) })
    // The run is idle again: the command goes first, as a command, and the text waits behind it.
    await vi.waitFor(() => expect(claude2.callsOf('send').map((c) => c.text)).toEqual(['/compact']))
    expect(claude2.callsOf('send')[0]).toMatchObject({ command: { name: 'compact', args: '' } })
    expect(sup2.heldFor(run.id).map((h) => h.text)).toEqual(['then summarize'])
    // Recorded as it went, so a second restart would not send it again.
    expect(outboxRows()).toBe(1)
    await new Promise((r) => setTimeout(r, 10))
    expect(claude2.callsOf('send')).toHaveLength(1)
    claude2.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(claude2.callsOf('send').map((c) => c.text)).toEqual(['/compact', 'then summarize']))
    expect(outboxRows()).toBe(0)
    expect(userAndUncertain(run.id).slice(-2)).toEqual(['user /compact', 'user then summarize'])
  })

  it('a session taken back is given only the extra folders that pass the check now, and its folders cannot change until it is back', async () => {
    const folder = join(root, 'work')
    mkdirSync(folder)
    const made = (name: string) => {
      mkdirSync(join(root, name))
      return realpathSync(join(root, name))
    }
    const a = made('docs')
    const b = made('notes')
    const run = await first.startRun('claude', msg('Work on it'), { folder, extraFolders: [a, b] })
    /** Orbit back: what its reattach was given, and whether a folder change was refused meanwhile. */
    const back = async () => {
      const next = new FakeAdapter('claude')
      const sup2 = new RunSupervisor(db, { claude: next, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
      const seen: { folders?: string[]; busy?: string | null } = {}
      next.reattach = async (cfg) => {
        seen.folders = cfg.extraFolders
        seen.busy = sup2.folderChangeBusy(cfg.runId)
        next.live.add(cfg.runId)
        return 'attached'
      }
      await sup2.reconcileAfterRestart()
      return { ...seen, after: sup2.folderChangeBusy(run.id) }
    }
    // All still pass: exactly the saved list, so a kept child launched with it is not stale.
    expect(await back()).toEqual({ folders: [a, b], busy: 'reconnecting', after: null })
    rmSync(b, { recursive: true })
    expect(await back()).toEqual({ folders: [a], busy: 'reconnecting', after: null })
    expect(getRun(db, run.id)!.extraFolders).toEqual([a, b])
  })

  it('a run whose turn still runs once Orbit is back (taken back from its process) sends what waited only when that turn completes', async () => {
    const run = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/review'))
    const { claude: claude2 } = await relaunch({
      setup: (a) => {
        a.claude.reattach = async (cfg) => {
          a.claude.live.add(cfg.runId)
          return 'attached'
        }
      },
    })
    expect(getRun(db, run.id)!.status).toBe('running')
    await new Promise((r) => setTimeout(r, 10))
    expect(claude2.callsOf('send')).toEqual([])
    claude2.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(claude2.callsOf('send').map((c) => c.text)).toEqual(['/review']))
  })

  it('an entry that cannot go once Orbit is back is recorded not sent, for Send again: a file it carries is gone, its provider hidden, its run gone', async () => {
    const run = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/compact'))
    await first.continueRun(run.id, { text: 'look at this', images: [{ path: join(root, 'gone.png'), mediaType: 'image/png' }] })
    await first.continueRun(run.id, t('and this'))
    const { claude: claude2 } = await relaunch({ setup: (a) => finishedInRecord(a.claude, run.id) })
    // The one whose file is gone is recorded not sent as it reaches the front, in order; the others go as ever.
    await vi.waitFor(() => expect(claude2.callsOf('send').map((c) => c.text)).toEqual(['/compact']))
    expect(userAndUncertain(run.id)).not.toContain('not sent look at this')
    claude2.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(claude2.callsOf('send').map((c) => c.text)).toEqual(['/compact', 'and this']))
    expect(userAndUncertain(run.id).slice(-4)).toEqual(['user /compact', 'user look at this', 'not sent look at this', 'user and this'])

    // A provider hidden (or missing) by then takes nothing: every entry is recorded not sent, in order.
    const other = await first.startRun('codex', msg('Work on it'), { folder: root })
    await first.continueRun(other.id, t('/review'))
    await first.continueRun(other.id, t('then this'))
    const { codex: codex3 } = await relaunch({ providerShown: (p) => p !== 'codex', setup: (a) => finishedInRecord(a.codex, other.id) })
    // The launch check's own turn end releases nothing ahead of that decision, even once every send settled.
    await new Promise((r) => setTimeout(r, 20))
    expect(codex3.callsOf('send')).toEqual([])
    expect(userAndUncertain(other.id).slice(-4)).toEqual(['user /review', 'not sent /review', 'user then this', 'not sent then this'])
    // Send again sends the last.
    expect(await new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}).resolveDelivery(other.id, 'resend')).toEqual({ ok: true })
    expect(codex.callsOf('send').at(-1)).toMatchObject({ text: 'then this' })

    // A run that is gone: what waited for it is forgotten.
    db.prepare("INSERT INTO outbox (kind, key, message, created_at) VALUES ('run', 'no-such-run', ?, 0)").run(JSON.stringify(msg('lost')))
    const gone = await relaunch()
    await new Promise((r) => setTimeout(r, 10))
    expect(outboxRows()).toBe(0)
    expect([...gone.claude.calls, ...gone.codex.calls].filter((c) => c.method === 'send' || c.method === 'start')).toEqual([])
  })

  it('what waited for a turn that ended any other way than completing (cut short with Orbit, or failed) is recorded not sent', async () => {
    const cut = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(cut.id, t('/compact'))
    const failed = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(failed.id, t('/review'))
    // Orbit went after the failure committed but before what waited was dropped.
    db.prepare("UPDATE runs SET status = 'failed', error = 'boom' WHERE id = ?").run(failed.id)
    const { claude: claude2 } = await relaunch({
      setup: (a) =>
        // The record shows the cut turn still in progress: the launch check interrupts it as closed while active.
        a.claude.history.set(`fake-${cut.id}`, {
          turns: [{ userText: 'Work on it', status: 'in_progress', assistantFinal: null, startedAt: new Date(Date.now() - 1000).toISOString(), endedAt: null }],
          lastActivityAt: new Date().toISOString(),
        }),
    })
    await new Promise((r) => setTimeout(r, 10))
    // Its record cannot tell a turn the quit cut short from one that failed: read as a turn that ended so live.
    expect(claude2.callsOf('send')).toEqual([])
    expect(getRun(db, cut.id)!.status).toBe('interrupted')
    expect(userAndUncertain(cut.id).slice(-2)).toEqual(['user /compact', 'not sent /compact'])
    expect(userAndUncertain(failed.id).slice(-2)).toEqual(['user /review', 'not sent /review'])
    expect(outboxRows()).toBe(0)
  })

  it('a quit keeps what waits: a turn that completes while Orbit quits sends nothing and drops nothing', async () => {
    const run = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/compact'))
    await first.continueRun(run.id, t('and then this'))
    first.closeForQuit()
    claude.emit(run.id, { type: 'turn.completed' })
    await new Promise((r) => setTimeout(r, 10))
    expect(claude.callsOf('send')).toEqual([])
    expect(userAndUncertain(run.id)).toEqual(['user Work on it'])
    expect(outboxRows()).toBe(2)
  })

  it('a send refused once Orbit is back is recorded not sent, with what waited behind it, for Send again', async () => {
    const run = await first.startRun('codex', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/compact'))
    await first.continueRun(run.id, t('and then this'))
    const { codex: codex2 } = await relaunch({
      setup: (a) => {
        finishedInRecord(a.codex, run.id)
        a.codex.sendError = new WriterHeldError('thread already has an active writer')
      },
    })
    await vi.waitFor(() => expect(userAndUncertain(run.id).slice(-4)).toEqual(['user /compact', 'not sent /compact', 'user and then this', 'not sent and then this']))
    expect(codex2.callsOf('send').map((c) => c.text)).toEqual(['/compact'])
    expect(outboxRows()).toBe(0)
  })
})

describe('held messages wait for what a launch must know first', () => {
  const LISTED: SlashCommand[] = [
    { name: 'compact', description: 'Compact the conversation', source: 'builtin' },
    { name: 'review', description: 'Review changes', source: 'builtin' },
  ]
  const t = (text: string) => typed(text, LISTED)
  let first: RunSupervisor
  const adapters: { claude: FakeAdapter; codex: FakeAdapter }[] = []
  const supervisors: RunSupervisor[] = []

  beforeEach(() => {
    claude = new FakeAdapter('claude')
    codex = new FakeAdapter('codex')
    first = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    adapters.length = 0
    supervisors.length = 0
  })
  afterEach(() => {
    for (const s of supervisors) s.closeForQuit()
  })

  const relaunch = async ({ setup, ...options }: SupervisorOptions & { setup?: (a: { claude: FakeAdapter; codex: FakeAdapter }) => void } = {}) => {
    const next = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex') }
    setup?.(next)
    adapters.push(next)
    const sup2 = new RunSupervisor(db, { ...next, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, {}, options)
    supervisors.push(sup2)
    await sup2.reconcileAfterRestart()
    return { sup2, ...next }
  }
  const finishedInRecord = (adapter: FakeAdapter, runId: string, answer = 'Done.') =>
    adapter.history.set(`fake-${runId}`, {
      turns: [{ userText: 'Work on it', status: 'completed', assistantFinal: answer, startedAt: new Date(Date.now() - 1000).toISOString(), endedAt: new Date().toISOString() }],
      lastActivityAt: new Date().toISOString(),
    })
  const userAndUncertain = (runId: string) =>
    listEventsForRun(db, runId).flatMap((e) => (e.type === 'message' && e.role === 'user' ? [`user ${e.text}`] : e.type === 'delivery.uncertain' ? [`not sent ${e.text}`] : []))
  const answers = (runId: string) => listEventsForRun(db, runId).flatMap((e) => (e.type === 'message' && e.role === 'assistant' ? [e.text] : []))
  const outboxRows = () => (db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n
  const sentEverywhere = () => adapters.flatMap((a) => [...a.claude.callsOf('send'), ...a.codex.callsOf('send')].map((c) => c.text))
  /** The launch's read of a record and its first read again (at once) both failed. */
  const bothReadsFailed = async (adapter: FakeAdapter) => {
    await vi.waitFor(() => expect(adapter.callsOf('readHistory')).toHaveLength(2))
    await new Promise((r) => setTimeout(r, 5))
  }
  /** A launch's provider detection, finished by hand. */
  const detection = () => {
    let finish!: () => void
    const known = new Promise<void>((resolve) => (finish = resolve))
    return { known, finish }
  }

  it('a provider found missing once detection finishes takes nothing: what waited is recorded not sent, and the run does not fail', async () => {
    const run = await first.startRun('codex', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/review'))
    await first.continueRun(run.id, t('then this'))
    const d = detection()
    // Before detection, a provider not hidden reads as shown; once it finishes, Codex is not installed.
    let detected = false
    const { sup2, codex: codex2 } = await relaunch({ providerShown: (p) => !detected || p !== 'codex', providersKnown: d.known, setup: (a) => finishedInRecord(a.codex, run.id) })
    await new Promise((r) => setTimeout(r, 20))
    // Nothing goes, and nothing drops, before detection says whether Codex is there; the thread shows them waiting.
    expect(codex2.callsOf('send')).toEqual([])
    expect(sup2.heldFor(run.id).map((h) => h.text)).toEqual(['/review', 'then this'])
    expect(outboxRows()).toBe(2)
    detected = true
    d.finish()
    await vi.waitFor(() => expect(userAndUncertain(run.id).slice(-4)).toEqual(['user /review', 'not sent /review', 'user then this', 'not sent then this']))
    expect(codex2.callsOf('send')).toEqual([])
    expect(codex2.callsOf('start')).toEqual([])
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', error: null })
    expect(outboxRows()).toBe(0)
  })

  it('a provider detection finds installed gets what waited, only once detection finished', async () => {
    const run = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/compact'))
    const d = detection()
    const { claude: claude2 } = await relaunch({ providerShown: () => true, providersKnown: d.known, setup: (a) => finishedInRecord(a.claude, run.id) })
    await new Promise((r) => setTimeout(r, 20))
    expect(claude2.callsOf('send')).toEqual([])
    d.finish()
    await vi.waitFor(() => expect(claude2.callsOf('send').map((c) => c.text)).toEqual(['/compact']))
  })

  it('a record that cannot be read at launch keeps what waited queued and shown waiting; a later read this launch applies the restart rule', async () => {
    const run = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/compact'))
    await first.continueRun(run.id, t('then summarize'))
    const { sup2, claude: claude2 } = await relaunch({ recordRetryMs: 20, setup: (a) => (a.claude.historyError = new Error('History read timed out after 10000 ms')) })
    await new Promise((r) => setTimeout(r, 30))
    // Not recorded not sent: the record may still hold the answer to the turn they waited on.
    expect(userAndUncertain(run.id)).toEqual(['user Work on it'])
    expect(sup2.heldFor(run.id).map((h) => h.text)).toEqual(['/compact', 'then summarize'])
    expect(outboxRows()).toBe(2)
    expect(claude2.callsOf('send')).toEqual([])
    // The record reads now: the turn finished while Orbit was closed, so its answer is recovered and the command goes.
    finishedInRecord(claude2, run.id, 'The answer.')
    claude2.historyError = undefined
    await vi.waitFor(() => expect(claude2.callsOf('send').map((c) => c.text)).toEqual(['/compact']))
    expect(answers(run.id)).toEqual(['The answer.'])
    expect(sup2.heldFor(run.id).map((h) => h.text)).toEqual(['then summarize'])
  })

  it('a record still unreadable when Orbit quits waits for the next launch, which recovers the answer and sends each message once', async () => {
    const run = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/compact'))
    const { sup2 } = await relaunch({ recordRetryMs: 60_000, setup: (a) => (a.claude.historyError = new Error('History read timed out after 10000 ms')) })
    expect(sup2.heldFor(run.id).map((h) => h.text)).toEqual(['/compact'])
    sup2.closeForQuit()
    const { claude: claude3 } = await relaunch({ setup: (a) => finishedInRecord(a.claude, run.id, 'The answer.') })
    await vi.waitFor(() => expect(claude3.callsOf('send').map((c) => c.text)).toEqual(['/compact']))
    expect(answers(run.id)).toEqual(['The answer.'])
    expect(outboxRows()).toBe(0)
    // A third launch sends nothing again.
    await relaunch({ setup: (a) => finishedInRecord(a.claude, run.id, 'The answer.') })
    await new Promise((r) => setTimeout(r, 20))
    expect(sentEverywhere()).toEqual(['/compact'])
    expect(userAndUncertain(run.id)).toEqual(['user Work on it', 'user /compact'])
  })

  it('a run another Orbit held at launch, settled later from a record that cannot be read, keeps what waited queued too', async () => {
    const run = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/compact'))
    const held = { now: true }
    const { sup2, claude: claude2 } = await relaunch({
      awayRecheckMs: 60_000,
      recordRetryMs: 20,
      setup: (a) => {
        a.claude.reattach = async () => 'none'
        Object.assign(a.claude, { unreachable: async () => (held.now ? 'Another Orbit holds it' : null) })
        a.claude.historyError = new Error('History read timed out after 10000 ms')
      },
    })
    expect(getRun(db, run.id)!.status).toBe('running')
    // Let go by the other Orbit: its record cannot be read, so it is interrupted and what waited stays queued.
    held.now = false
    await sup2.recheckAway()
    expect(getRun(db, run.id)!.status).toBe('interrupted')
    expect(userAndUncertain(run.id)).toEqual(['user Work on it'])
    expect(sup2.heldFor(run.id).map((h) => h.text)).toEqual(['/compact'])
    finishedInRecord(claude2, run.id, 'The answer.')
    claude2.historyError = undefined
    await vi.waitFor(() => expect(claude2.callsOf('send').map((c) => c.text)).toEqual(['/compact']))
    expect(answers(run.id)).toEqual(['The answer.'])
  })

  it('a quit begun while a send waits on an unread record refuses the send', async () => {
    const run = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/compact'))
    let release!: () => void
    const { sup2, claude: claude2 } = await relaunch({ recordRetryMs: 60_000, setup: (a) => (a.claude.historyError = new Error('History read timed out after 10000 ms')) })
    await bothReadsFailed(claude2)
    // The send's own read is slow; Orbit starts quitting meanwhile.
    claude2.historyError = undefined
    const readHistory = claude2.readHistory.bind(claude2)
    claude2.readHistory = async (ref) => {
      await new Promise<void>((r) => (release = r))
      return readHistory(ref)
    }
    const sending = sup2.continueRun(run.id, msg('Carry on'))
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    sup2.closeForQuit()
    release()
    await expect(sending).rejects.toThrow(QUITTING)
    expect(claude2.callsOf('send')).toEqual([])
    expect(userAndUncertain(run.id)).toEqual(['user Work on it'])
  })

  it('a Stop begun while a send waits on an unread record refuses the send', async () => {
    const run = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/compact'))
    let release!: () => void
    const { sup2, claude: claude2 } = await relaunch({ recordRetryMs: 60_000, setup: (a) => (a.claude.historyError = new Error('History read timed out after 10000 ms')) })
    await bothReadsFailed(claude2)
    claude2.historyError = undefined
    const readHistory = claude2.readHistory.bind(claude2)
    claude2.readHistory = async (ref) => {
      await new Promise<void>((r) => (release = r))
      return readHistory(ref)
    }
    let stopped!: () => void
    claude2.interrupt = () => new Promise<void>((r) => (stopped = r))
    const sending = sup2.continueRun(run.id, msg('Carry on'))
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    const stop = sup2.interrupt(run.id)
    release()
    await expect(sending).rejects.toThrow(STOP_UNDER_WAY)
    expect(claude2.callsOf('send')).toEqual([])
    stopped?.()
    await stop.catch(() => {})
  })

  it('a message Chad sends once the record reads goes behind what waited, which goes first', async () => {
    const run = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/compact'))
    const { sup2, claude: claude2 } = await relaunch({ recordRetryMs: 60_000, setup: (a) => (a.claude.historyError = new Error('History read timed out after 10000 ms')) })
    await bothReadsFailed(claude2)
    finishedInRecord(claude2, run.id, 'The answer.')
    claude2.historyError = undefined
    await sup2.continueRun(run.id, msg('Carry on'))
    expect(answers(run.id)).toEqual(['The answer.'])
    await vi.waitFor(() => expect(claude2.callsOf('send').map((c) => c.text)).toEqual(['/compact']))
    expect(sup2.heldFor(run.id).map((h) => h.text)).toEqual(['Carry on'])
    claude2.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(claude2.callsOf('send').map((c) => c.text)).toEqual(['/compact', 'Carry on']))
  })

  it('a record that never reads is read again a bounded number of times, and what waits on it holds no quit', async () => {
    const run = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/compact'))
    const { sup2, claude: claude2 } = await relaunch({ recordRetryMs: 5, setup: (a) => (a.claude.historyError = new Error('History read timed out after 10000 ms')) })
    expect(sup2.heldCount()).toBe(0)
    await vi.waitFor(() => expect(claude2.callsOf('readHistory')).toHaveLength(1 + RECORD_RETRIES))
    await new Promise((r) => setTimeout(r, 40))
    expect(claude2.callsOf('readHistory')).toHaveLength(1 + RECORD_RETRIES)
    expect(sup2.heldFor(run.id).map((h) => h.text)).toEqual(['/compact'])
  })

  it('a message Chad sends while the record is still unreadable reads it again first, then applies the restart rule', async () => {
    const run = await first.startRun('claude', msg('Work on it'), { folder: root })
    await first.continueRun(run.id, t('/compact'))
    const { claude: claude2, sup2 } = await relaunch({ recordRetryMs: 60_000, setup: (a) => (a.claude.historyError = new Error('History read timed out after 10000 ms')) })
    await bothReadsFailed(claude2)
    expect(sup2.heldFor(run.id).map((h) => h.text)).toEqual(['/compact'])
    // Still unreadable: his own message ends the wait, so what waited is recorded not sent, and his message goes.
    await sup2.continueRun(run.id, msg('Carry on'))
    expect(claude2.callsOf('readHistory').length).toBeGreaterThanOrEqual(2)
    expect(userAndUncertain(run.id)).toEqual(['user Work on it', 'user /compact', 'not sent /compact', 'user Carry on'])
    expect(sentEverywhere().at(-1)).toBe('Carry on')
    expect(outboxRows()).toBe(0)
  })
})

describe('the send signal', () => {
  it('a Stop aborts the signal of the send on its way, and the voice hold is refused while a Stop is under way', async () => {
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    expect(claude.signals.get(run.id)?.aborted).toBe(false)
    let resumed!: () => void
    claude.beforeResume = () => new Promise<void>((r) => (resumed = r))
    claude.emit(run.id, { type: 'turn.completed' })
    await claude.stop(run.id)
    const sending = sup.continueRun(run.id, msg('More'))
    await vi.waitFor(() => expect(resumed).toBeTypeOf('function'))
    const signal = claude.signals.get(run.id)!
    expect(signal.aborted).toBe(false)
    let stopped!: () => void
    claude.beforeInterruptResolves = () => new Promise<void>((r) => (stopped = r))
    const stop = sup.interrupt(run.id)
    // Aborted as the Stop begins, before the adapter is told anything.
    expect(signal.aborted).toBe(true)
    expect(claude.callsOf('interrupt')).toEqual([])
    await expect(sup.holdForVoice(run.id, `fake-${run.id}`)).rejects.toThrow(STOP_UNDER_WAY)
    resumed()
    await expect(sending).rejects.toBeInstanceOf(StoppedBeforeSendError)
    expect(listEventsForRun(db, run.id).slice(-2)).toMatchObject([
      { type: 'message', role: 'user', text: 'More' },
      { type: 'delivery.uncertain', text: 'More' },
    ])
    await vi.waitFor(() => expect(stopped).toBeTypeOf('function'))
    stopped()
    await stop
    // Once it settled, the voice hold resumes the session again.
    claude.beforeResume = undefined
    await sup.holdForVoice(run.id, `fake-${run.id}`)
    expect(claude.signals.get(run.id)?.aborted).toBe(false)
  })

  it('a Stop begun while the voice hold brings a model picked meanwhile to the session refuses the hold', async () => {
    const run = await sup.startRun('claude', msg('Do it'), { folder: root })
    claude.emit(run.id, { type: 'turn.completed' })
    claude.beforeResume = () => {
      claude.beforeResume = undefined
      db.prepare('UPDATE runs SET model = ? WHERE id = ?').run('claude-sonnet-5', run.id)
    }
    let stopping: Promise<void> | null = null
    claude.setModel = () => {
      stopping = sup.interrupt(run.id)
    }
    await expect(sup.holdForVoice(run.id, `fake-${run.id}`)).rejects.toBeInstanceOf(StoppedBeforeSendError)
    await stopping
    expect(sup.folderChangeBusy(run.id)).toBeNull()
  })
})
