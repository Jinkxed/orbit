// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CAPABILITY_NOTICE } from '../../src/shared/orbitContext'
import { parseCodexThread } from '../../src/main/outside/thread/codex'
import { HousekeeperJobs } from '../../src/main/housekeeper-jobs'
import type { Housekeeper, HousekeepingTask } from '../../src/main/housekeeping'
import { COMPRESSED_SUFFIX } from '../../src/main/outside/thread/tail'
import { acceptMessage, savedIds } from '../../src/main/attachments'
import { sweepAttachments } from '../../src/main/retention'
import { attachmentRefsAmong, getOrSetAttachmentRefsSince } from '../../src/main/store/attachmentRefs'
import { setBackgroundAccess } from '../../src/main/backgroundAccess'
import { macOSBlocks, type FolderChecks } from '../../src/main/folderGrant'
import { fileOutsideSession, runOpenWays, runRows, outsideRows } from '../../src/main/outside/file'
import { exclusionReason, orbitNativeRefs, SessionWatcher } from '../../src/main/outside/watcher'
import { setPinned } from '../../src/main/store/board'
import { sessionCardKey } from '../../src/shared/board'
import { addRecordUsage } from '../../src/main/store/costs'
import { setScan } from '../../src/main/store/scans'
import { NO_TOKENS } from '../../src/main/cost/types'
import { writeGitProgress } from '../../src/main/store/gitProgress'
import { setWorkFolder } from '../../src/main/store/workFolders'
import { recordTickets } from '../../src/main/store/tickets'
import { createTodo } from '../../src/main/store/todos'
import type { Found, LinearTicket } from '../../src/shared/tickets'
import { dbPath, forYouHome, scratchRoot } from '../../src/main/paths'
import { FakeAdapter } from '../../src/main/providers/fake'
import { QueueUnavailableError } from '../../src/main/providers/codex/adapter'
import { StoppedBeforeSendError, WriterHeldError } from '../../src/main/providers/types'
import {
  CLAUDE_HANDOFF_BUSY,
  CLAUDE_HANDOFF_TERMINAL,
  checkResend,
  claudeHandoffRefusal,
  CODEX_COMMAND_HELD,
  CODEX_WRITER_HELD,
  commandHeldThere,
  LiveDeliveries,
  LIVENESS_UNKNOWN,
  liveNote,
  newScratchFolder,
  openThere,
  SENT_UNSEEN,
  SENT_WAITING,
  childDefaults,
  parseNewSession,
  parseSessionRef,
  QUEUED_AFTER_SEND_MS,
  recentFolders,
  RecordedReplyError,
  recordPathOf,
  HeldReplies,
  replyToSession,
  resolveCommandTarget,
  resolveSession,
  FOLDER_CHECK_WAIT_MS,
  sessionFolder,
  sessionSubagentPage,
  sessionSubagents,
  sessionThread,
  SessionWatches,
  setSessionExtraFolders,
  FOLDERS_IN_CODEX_APP,
  FOLDERS_IN_TERMINAL,
  FOLDERS_RECONNECTING,
  FOLDERS_SENDING,
  foldersHeldThere,
  startSession,
} from '../../src/main/sessions'
import { FOLDERS_NOT_LOCAL } from '../../src/shared/extraFolders'
import type { LiveSessions, SessionsDeps } from '../../src/main/sessions'
import { openDb } from '../../src/main/store/db'
import { externalSessionOfRun, getExternalSession, setAppStates, setTrackedRecord, setWaitingJudgment, upsertExternalSession, trackOrbitSession, markContinuedElsewhere, setOwnRecord } from '../../src/main/store/external'
import { answerPending, appendEvent, createRun, runInstruction, getRun, listEventsForRun, openPending, setRunExtraFolders, setRunStatus, setRunStopping } from '../../src/main/store/runs'
import { runState, STOPPING } from '../../src/shared/runs'
import { RunSupervisor } from '../../src/main/supervisor'
import { extraFolderGone } from '../../src/shared/extraFolders'
import { homeRelative, RECENT_MS } from '../../src/shared/outside'
import { OUTSIDE_STALE_AFTER_MS } from '../../src/shared/status'
import type { TaskStep } from '../../src/shared/taskList'
import { EMPTY_MESSAGE, FILES_TOO_LARGE, UNREADABLE_FILE, type UserMessage } from '../../src/shared/attachments'
import { isScratchName, SCRATCH, sessionKey, type SessionRef, type Thread, type ThreadItem, type WaitingMessage } from '../../src/shared/thread'
import type { BackgroundJob, ChangeEvent, CliProvider, Provider, Run, RunOutside, StartedIn } from '../../src/shared/types'
import { fakeSource } from './outside/fakeSources'
import { fakeJobs } from '../fakeJobs'
import { jobsText, stepText } from '../../src/main/store/external'
import { HELD_PROVIDER_HIDDEN, SEND_CUT_SHORT } from '../../src/main/outbox'
import { msg, typed } from './helpers'
import type { SlashCommand } from '../../src/shared/commands'

let root: string
let folder: string
/** Folders a user picks, outside Orbit's data root (`root`): recent folders leave out everything inside that. */
let projects: string
let db: DatabaseSync
let claude: FakeAdapter
let codex: FakeAdapter
let sup: RunSupervisor
let deps: SessionsDeps
/**
 * The live-session fakes: `runningNow` answers the fresh reading (null unknown, false none, true held), and `deliver`
 * is what a reply into the holder that reading found does: rejecting is refused before posting; resolving posts it,
 * and its value says whether the record shows it (default true), or gives that answer later (`{ seen }`).
 */
let live: {
  runningNow: ReturnType<typeof vi.fn<(nativeRef: string, desktopSessionId: string | null) => Promise<boolean | null>>>
  deliver: ReturnType<typeof vi.fn<(nativeRef: string, message: UserMessage) => Promise<boolean | { seen: Promise<boolean> } | void>>>
}
/** LiveSessions over the fakes. */
const liveOver = (l: typeof live): LiveSessions => ({
  holderNow: async (ref, desktopId) => {
    const running = await l.runningNow(ref, desktopId)
    if (running !== true) return running
    return {
      deliver: async (message) => {
        const shown = await l.deliver(ref, message)
        return typeof shown === 'object' ? shown : { seen: Promise.resolve(shown ?? true) }
      },
    }
  },
})
const NOW = Date.parse('2026-11-30T12:00:00.000Z')
/** Folder checks that answer at once with `blocks`, none ever under way. */
const answering = (blocks: (root: string) => Promise<boolean>): FolderChecks => ({ blocks, opened: () => false, pending: () => false, whenSettled: () => {} })
const THREAD: Thread = { items: [{ kind: 'user', id: 'u1', text: 'Placeholder ask', at: null }] }
/** Where the fake sources keep a session's record: one thread item per line, then its task list (`{ tasks }`) if any. */
const recordOf = (ref: string): string => join(root, 'records', `${ref}.jsonl`)
const setThread = (ref: string, thread: Thread = THREAD, tasks?: TaskStep[]): void =>
  writeFileSync(recordOf(ref), [...thread.items, ...(tasks ? [{ tasks }] : [])].map((i) => JSON.stringify(i)).join('\n') + '\n')
/** A session's record compressed as Codex keeps a finished rollout: the plain one gone, its lines in `.jsonl.zst`. */
const compressThread = (ref: string): void => {
  writeFileSync(recordOf(ref) + COMPRESSED_SUFFIX, zstdCompressSync(readFileSync(recordOf(ref))))
  rmSync(recordOf(ref))
}
const STEPS: TaskStep[] = [
  { text: 'Read the record', status: 'completed' },
  { text: 'Show the list', status: 'in_progress' },
]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-sessions-'))
  process.env['ORBIT_HOME'] = root
  folder = join(root, 'work')
  mkdirSync(folder)
  projects = mkdtempSync(join(tmpdir(), 'orbit-projects-'))
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  codex = new FakeAdapter('codex')
  sup = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
  mkdirSync(join(root, 'records'))
  const source = (provider: CliProvider) =>
    fakeSource(provider, {
      // A record compressed once its session finished (compressThread) is found once the plain one is gone, as Codex's.
      recordPath: async (ref) => [recordOf(ref), recordOf(ref) + COMPRESSED_SUFFIX].find((p) => existsSync(p)) ?? null,
      parseThread: (lines) => {
        const parsed = lines.map((l) => JSON.parse(l.text) as ThreadItem | { tasks: TaskStep[] } | { waiting: WaitingMessage[] } | { outputs: string[] })
        const steps = parsed.find((p): p is { tasks: TaskStep[] } => 'tasks' in p)?.tasks
        const waiting = parsed.find((p): p is { waiting: WaitingMessage[] } => 'waiting' in p)?.waiting
        const toolOutputs = parsed.find((p): p is { outputs: string[] } => 'outputs' in p)?.outputs
        return {
          items: parsed.filter((p): p is ThreadItem => !('tasks' in p) && !('waiting' in p) && !('outputs' in p)),
          taskCalls: steps ? [{ id: null, update: { kind: 'replace' as const, steps } }] : [],
          ...(waiting ? { waiting } : {}),
          ...(toolOutputs ? { toolOutputs } : {}),
        }
      },
    })
  // No live process holds any Claude session unless a test says so.
  live = { runningNow: vi.fn(async () => false), deliver: vi.fn(async () => {}) }
  deps = { db, supervisor: sup, sources: [source('claude'), source('codex')], home: root, now: () => NOW, log: () => {}, live: liveOver(live), folderChecks: answering(async () => false) }
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
  rmSync(projects, { recursive: true, force: true })
})

const valid = () => ({ provider: 'claude', model: 'claude-opus-5-5', effort: 'high', fast: false, folder, permissionProfile: 'full', text: 'Placeholder task' })

/** An outside session as the watcher records it, with its record last read `quietMs` ago. */
function outsideSession(
  provider: Provider,
  nativeRef: string,
  opts: { startedIn?: StartedIn; lastTurn?: string | null; quietMs?: number; jobs?: BackgroundJob[] } = {},
) {
  const { id } = upsertExternalSession(db, {
    provider, nativeRef, folder, title: 'Outside title', firstMessage: 'Placeholder first', lastActivityAt: NOW - 3_600_000,
    startedIn: opts.startedIn ?? (provider === 'claude' ? 'claude' : 'codex_app'),
  })
  const lastTurn = opts.lastTurn === undefined ? 'completed' : opts.lastTurn
  if (lastTurn !== null)
    setTrackedRecord(db, id, { lastTurn, recordActivityAt: NOW - (opts.quietMs ?? 3_600_000), awaitingUser: false, jobsText: jobsText(opts.jobs), sig: 's' })
  return id
}

/** Gives an outside Claude session its desktop id, as the app state names it; `running` as the last probe read it. */
const DESKTOP_ID = 'local_placeholder'
function asDesktop(nativeRef: string, opts: { running?: boolean | null; awaitingPerson?: boolean } = {}): void {
  setAppStates(db, 'claude', new Map([[nativeRef, { desktopSessionId: DESKTOP_ID, lastFocusedAt: null, awaitingPerson: opts.awaitingPerson ?? false, parentRef: null, hostRunning: opts.running ?? false }]]))
}

/** A Linear ticket as a session's record showed it. */
const linearTicket = (id: string): LinearTicket => ({
  id,
  title: `Ticket ${id}`,
  description: null,
  url: `https://linear.app/example-workspace/issue/${id}/ticket`,
  status: 'Todo',
  statusType: 'unstarted',
  updatedAt: null,
})
/** Tickets as one result line at NOW showed them. */
const found = (...tickets: LinearTicket[]): Found[] => tickets.map((ticket) => ({ ticket, at: NOW, createdAt: null }))

/** A record Orbit can resume: one finished turn. */
const finished = (ref: string): void => void
  claude.history.set(ref, { turns: [{ userText: 'x', status: 'completed', assistantFinal: 'y', startedAt: null, endedAt: '2026-11-30T10:00:00.000Z' }], lastActivityAt: '2026-11-30T10:00:00.000Z' })

describe('parseSessionRef and parseNewSession', () => {
  it('accepts a well-formed ref and refuses anything else', () => {
    expect(parseSessionRef({ type: 'run', id: 'r1' })).toEqual({ type: 'run', id: 'r1' })
    for (const bad of [null, 'run:r1', { type: 'folder', id: 'x' }, { type: 'run', id: '' }, { type: 'outside', id: 4 }]) {
      expect(() => parseSessionRef(bad)).toThrow('Invalid session')
    }
  })

  it('validates provider, model, effort, folder, profile and text', () => {
    expect(parseNewSession(valid())).toMatchObject({ provider: 'claude', model: 'claude-opus-5-5', folder, permissionProfile: 'full' })
    expect(() => parseNewSession({ ...valid(), provider: 'gemma' })).toThrow('Invalid provider')
    expect(parseNewSession({ ...valid(), provider: 'gemini', model: 'gemini-4-hydrogen' })).toMatchObject({ provider: 'gemini', model: 'gemini-4-hydrogen' })
    expect(() => parseNewSession({ ...valid(), provider: 'gemini' })).toThrow('Unknown gemini model claude-opus-5-5')
    expect(() => parseNewSession({ ...valid(), model: 'nope' })).toThrow('Unknown claude model nope')
    expect(() => parseNewSession({ ...valid(), model: 'gpt-6.2-sol' })).toThrow('Unknown claude model gpt-6.2-sol')
    expect(() => parseNewSession({ ...valid(), effort: 3 })).toThrow('Invalid effort')
    expect(parseNewSession({ ...valid(), fast: true })).toMatchObject({ fast: true })
    expect(() => parseNewSession({ ...valid(), fast: 'yes' })).toThrow('Invalid fast mode')
    expect(() => parseNewSession({ ...valid(), fast: undefined })).toThrow('Invalid fast mode')
    expect(() => parseNewSession({ ...valid(), folder: 7 })).toThrow('absolute path')
    expect(() => parseNewSession({ ...valid(), permissionProfile: 'yolo' })).toThrow('Invalid permission profile')
    // The message itself is checked when it is accepted, after the settings.
    expect(parseNewSession({ ...valid(), text: 7, images: 'x' })).toMatchObject({ text: 7, images: 'x' })
  })

  it("takes OpenRouter's models as Codex models, with no effort of their own", () => {
    for (const model of ['openrouter/auto-code', 'openrouter/auto']) {
      expect(parseNewSession({ ...valid(), provider: 'codex', model, effort: null })).toMatchObject({ provider: 'codex', model })
    }
    expect(() => parseNewSession({ ...valid(), provider: 'claude', model: 'openrouter/auto' })).toThrow('Unknown claude model openrouter/auto')
    expect(() => parseNewSession({ ...valid(), provider: 'codex', model: 'openrouter/auto', effort: 'high' })).toThrow()
  })
})

describe('startSession', () => {
  it('starts a run in the folder with the chosen model and profile', async () => {
    const run = await startSession(deps, valid())
    expect(run).toMatchObject({ folder, model: 'claude-opus-5-5', permissionProfile: 'full', status: 'running' })
    expect(claude.callsOf('start')[0]!.cfg).toMatchObject({ folder, permissionProfile: 'full', effort: 'high' })
    expect(claude.callsOf('start')[0]!.cfg.forkFrom).toBeUndefined()
  })

  it('keeps connector handoff requirements outside ordinary session input', async () => {
    const text = 'Open the fixture project'
    await startSession(deps, { ...valid(), text, requiredCapabilities: ['connector.linear.read'] })
    expect(claude.callsOf('start')[0]!.firstMessage).toBe(text)
  })

  it('writes nothing for invalid input', async () => {
    await expect(startSession(deps, { ...valid(), model: 'nope' })).rejects.toThrow('Unknown')
    expect(db.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 0 })
    expect(claude.calls).toEqual([])
  })

  it('refuses a relative, missing or non-folder path before writing anything', async () => {
    await expect(startSession(deps, { ...valid(), folder: 'relative/dir' })).rejects.toThrow('absolute path')
    await expect(startSession(deps, { ...valid(), folder: join(root, 'missing') })).rejects.toThrow(`Folder not found: ${join(root, 'missing')}`)
    await expect(startSession(deps, { ...valid(), folder: dbPath() })).rejects.toThrow(`Folder not found: ${dbPath()}`)
    expect(db.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 0 })
    expect(claude.calls).toEqual([])
  })
})

it('frames the first answer as an interview and keeps the session title free of the template', async () => {
  const text = 'Help triage escalations from the support channel'
  const run = await startSession(deps, { ...valid(), text, agentInterview: true })
  expect(runInstruction(db, run.id)).toBe(text)
  const first = claude.callsOf('start')[0]!.firstMessage
  expect(first).toContain(text)
  expect(first).toContain('one question at a time')
  expect(first).toContain('ask before saving')
  expect(first).toContain('save once with draft_agent without asking again')
  expect(first).toContain('projectFolder for the intended project')
  expect(first).toContain('draft_agent')
  expect(first).toContain('Use draft_agent for new scheduled reviewers')
  expect(first).toContain('If orbit_capabilities is listed')
  expect(first).toContain('{"id":"managed-history"}')
  expect(first).toContain('{"id":"managed-schedule"}')
  expect(first).toContain('existing agent by its saved ID')
  expect(first).toContain('Saving the draft grants no approval to run it. Leave the external job and its schedule alone.')
  expect(first).toContain('request_managed_agent_action is listed')
  expect(first).toContain('in the composer for explicit approval')
  expect(first).toContain('Propose configuration with enable: false')
  expect(first).toContain('Never enable the schedule or run the job during the interview.')
})

it('hides current and earlier interview instructions when a failed start has only its local log', async () => {
  claude.startError = new Error('Synthetic launch failure')
  const text = 'Draft a morning brief from release notes'
  const current = await startSession(deps, { ...valid(), text, agentInterview: true })
  const earlier = await sup.startRun('claude', msg(text), {
    folder,
    firstMessage: text + '\n\n<orbit_context>\nOrbit agent interview. Earlier instructions.\n</orbit_context>',
  })
  for (const run of [current, earlier]) {
    const view = await sessionThread(deps, { type: 'run', id: run.id })
    expect(view.thread?.items.filter(item => item.kind === 'user')).toEqual([
      expect.objectContaining({ text }),
    ])
  }
})

it('shows only the user’s draft request when interview delivery is uncertain', async () => {
  claude.startError = new StoppedBeforeSendError()
  const text = 'Draft a morning brief from release notes'
  const run = await startSession(deps, { ...valid(), text, agentInterview: true })
  const view = await sessionThread(deps, { type: 'run', id: run.id })
  expect(view.delivery).toMatchObject({ text, canResend: true })
  expect(listEventsForRun(db, run.id).at(-1)).toMatchObject({
    type: 'delivery.uncertain',
    text: expect.stringContaining('If orbit_capabilities is listed'),
  })
})

describe('extra folders', () => {
  // Extra folders sit beside the data root, as in a real install: one inside it is Orbit's own.
  beforeEach(() => {
    process.env['ORBIT_HOME'] = join(root, 'orbit-data')
  })
  /** A real folder beside the session's own, as the validator resolves it. */
  const extraDir = (name: string): string => {
    const dir = join(root, name)
    mkdirSync(dir)
    return realpathSync(dir)
  }

  it('starts a run with its extra folders: stored, in the adapter config, and shown from ~ on its row and thread', async () => {
    const a = extraDir('docs')
    const run = await startSession(deps, { ...valid(), extraFolders: [a] })
    expect(getRun(db, run.id)!.extraFolders).toEqual([a])
    expect(claude.callsOf('start')[0]!.cfg.extraFolders).toEqual([a])
    // Shown from ~ like the main folder (here the home folder is the test root, so a folder under it reads ~/...).
    const shown = [homeRelative(a, deps.home)]
    expect((await sessionThread(deps, { type: 'run', id: run.id })).extraFolders).toEqual(shown)
    expect(runRows(db, deps.home, []).find((r) => r.id === run.id)!.extraFolders).toEqual(shown)
  })

  it('names none in the config of a session started without any: Orbit decided them', async () => {
    await startSession(deps, valid())
    await startSession(deps, { ...valid(), extraFolders: [] })
    expect(claude.callsOf('start').map((c) => c.cfg.extraFolders)).toEqual([[], []])
  })

  it('refuses a malformed or invalid list before anything is written', async () => {
    await expect(startSession(deps, { ...valid(), extraFolders: 'docs' })).rejects.toThrow('Extra folders must be a list of folder paths')
    await expect(startSession(deps, { ...valid(), extraFolders: [join(root, 'missing')] })).rejects.toThrow('is gone: remove it to send')
    await expect(startSession(deps, { ...valid(), extraFolders: [folder] })).rejects.toThrow('overlaps the main folder')
    expect(db.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 0 })
    expect(claude.calls).toEqual([])
  })

  it("a child the renderer starts takes the extra folders it passes; childDefaults offers the top session's", async () => {
    const a = extraDir('docs')
    const top = await startSession(deps, { ...valid(), extraFolders: [a] })
    const defaults = await childDefaults(deps, { type: 'run', id: top.id })
    expect(defaults.extraFolders).toEqual([a])
    const child = await startSession(deps, { ...valid(), extraFolders: defaults.extraFolders, parent: { ref: { type: 'run', id: top.id }, fork: false } })
    expect(getRun(db, child.id)!.extraFolders).toEqual([a])
    const bare = await startSession(deps, { ...valid(), parent: { ref: { type: 'run', id: top.id }, fork: false } })
    expect(getRun(db, bare.id)!.extraFolders).toEqual([])
  })

  it('a reply resumes with the current list after setSessionExtraFolders, and the adapter is told', async () => {
    const a = extraDir('docs')
    const b = extraDir('notes')
    const run = await startSession(deps, { ...valid(), extraFolders: [a] })
    claude.emit(run.id, { type: 'turn.completed' })
    const told = vi.fn()
    claude.foldersChanged = told
    expect(await setSessionExtraFolders(deps, { type: 'run', id: run.id }, [b])).toEqual([b])
    expect(told).toHaveBeenCalledWith(run.id, [b])
    expect(getRun(db, run.id)!.extraFolders).toEqual([b])
    await replyToSession(deps, { type: 'run', id: run.id }, msg('More'))
    expect(claude.callsOf('resume').at(-1)!.cfg.extraFolders).toEqual([b])
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['More'])
  })

  it('refuses a send whose extra folder is gone: the exact copy, nothing recorded, the adapter not asked to send', async () => {
    const a = extraDir('docs')
    const run = await startSession(deps, { ...valid(), extraFolders: [a] })
    claude.emit(run.id, { type: 'turn.completed' })
    const events = () => (db.prepare('SELECT count(*) AS n FROM events WHERE run_id = ?').get(run.id) as { n: number }).n
    const before = events()
    rmSync(a, { recursive: true })
    await expect(replyToSession(deps, { type: 'run', id: run.id }, msg('More'))).rejects.toThrow(extraFolderGone(a))
    expect(events()).toBe(before)
    expect(claude.callsOf('send')).toEqual([])
    expect(getRun(db, run.id)!.status).toBe('idle')
  })

  it('refuses a send whose saved extra folder no longer passes the checks, with the validator message', async () => {
    const a = extraDir('docs')
    const run = await startSession(deps, { ...valid(), extraFolders: [a] })
    claude.emit(run.id, { type: 'turn.completed' })
    // Saved by an older Orbit (or edited): it now overlaps the main folder.
    db.prepare('UPDATE runs SET extra_folders = ? WHERE id = ?').run(JSON.stringify([join(folder)]), run.id)
    await expect(replyToSession(deps, { type: 'run', id: run.id }, msg('More'))).rejects.toThrow('overlaps the main folder')
    expect(claude.callsOf('send')).toEqual([])
  })

  it('setSessionExtraFolders refuses a bad list (saving nothing), an unknown session and an outside session that is not a run', async () => {
    const a = extraDir('docs')
    const run = await startSession(deps, { ...valid(), extraFolders: [a] })
    await expect(setSessionExtraFolders(deps, { type: 'run', id: run.id }, [join(root, 'missing')])).rejects.toThrow('is gone')
    await expect(setSessionExtraFolders(deps, { type: 'run', id: run.id }, 'x')).rejects.toThrow('Extra folders must be a list of folder paths')
    expect(getRun(db, run.id)!.extraFolders).toEqual([a])
    await expect(setSessionExtraFolders(deps, { type: 'run', id: 'nope' }, [])).rejects.toThrow('Unknown run nope')
    const id = outsideSession('claude', '00000000-0000-4000-8000-0000000000e1')
    await expect(setSessionExtraFolders(deps, { type: 'outside', id }, [a])).rejects.toThrow('only be set on a session Orbit runs')
    expect(await setSessionExtraFolders(deps, { type: 'run', id: run.id }, [])).toEqual([])
    expect(getRun(db, run.id)!.extraFolders).toEqual([])
  })

  /** The run's list and the adapter's calls are as they were: a refused change saved nothing and told no one. */
  const unchanged = (runId: string, extras: string[], told: ReturnType<typeof vi.fn>) => {
    expect(getRun(db, runId)!.extraFolders).toEqual(extras)
    expect(told).not.toHaveBeenCalled()
  }

  it("refuses a change while Orbit's terminal holds the session, saving nothing", async () => {
    const a = extraDir('docs')
    const b = extraDir('notes')
    const run = await startSession(deps, { ...valid(), extraFolders: [a] })
    claude.emit(run.id, { type: 'turn.completed' })
    const told = vi.fn()
    claude.foldersChanged = told
    const inTerminal = { ...deps, supervisor: Object.assign(Object.create(sup) as RunSupervisor, { terminalHolds: (id: string) => id === run.id }) }
    await expect(setSessionExtraFolders(inTerminal, { type: 'run', id: run.id }, [a, b])).rejects.toThrow(
      new Error("This session is open in Orbit's terminal: close the terminal to change its folders"),
    )
    expect(FOLDERS_IN_TERMINAL).toBe("This session is open in Orbit's terminal: close the terminal to change its folders")
    unchanged(run.id, [a], told)
    // Closed: the change goes through.
    expect(await setSessionExtraFolders(deps, { type: 'run', id: run.id }, [a, b])).toEqual([a, b])
  })

  it('refuses a change while a live Claude process outside Orbit holds the session the run was filed from', async () => {
    const a = extraDir('docs')
    const ref = '00000000-0000-4000-8000-0000000000f1'
    finished(ref)
    const id = outsideSession('claude', ref)
    asDesktop(ref, { running: false })
    const run = await replyToSession(deps, { type: 'outside', id }, msg('Follow up'))
    claude.emit(run.id, { type: 'turn.completed' })
    const told = vi.fn()
    claude.foldersChanged = told
    // The Claude app takes the session back: its next message goes into that process.
    asDesktop(ref, { running: true })
    await expect(setSessionExtraFolders(deps, { type: 'run', id: run.id }, [a])).rejects.toThrow(new Error('This session is open in Claude: quit it there to change its folders'))
    expect(foldersHeldThere('terminal')).toBe('This session is open in a terminal: quit it there to change its folders')
    unchanged(run.id, [], told)
    asDesktop(ref, { running: false })
    expect(await setSessionExtraFolders(deps, { type: 'run', id: run.id }, [a])).toEqual([a])
  })

  it('refuses a change while replies wait for the outside session the run was filed from', async () => {
    const a = extraDir('docs')
    const ref = '00000000-0000-4000-8000-0000000000f3'
    finished(ref)
    const id = outsideSession('claude', ref)
    asDesktop(ref, { running: false })
    const run = await replyToSession(deps, { type: 'outside', id }, msg('Follow up'))
    claude.emit(run.id, { type: 'turn.completed' })
    const told = vi.fn()
    claude.foldersChanged = told
    // Replies queued for that session go to it before Orbit's next message, so a folder change would not reach them.
    const held = { ...deps, held: { waiting: (sessionId: string) => sessionId === id } as never }
    await expect(setSessionExtraFolders(held, { type: 'run', id: run.id }, [a])).rejects.toThrow(
      new Error('Replies to this session are still waiting to reach it: change its folders once they are sent'),
    )
    unchanged(run.id, [], told)
    expect(await setSessionExtraFolders(deps, { type: 'run', id: run.id }, [a])).toEqual([a])
  })

  it('refuses a change while the Codex app holds the thread', async () => {
    const a = extraDir('docs')
    const ref = '019a0000-0000-7000-8000-0000000000f2'
    codex.history.set(ref, { turns: [{ userText: 'x', status: 'completed', assistantFinal: 'y', startedAt: null, endedAt: '2026-11-30T10:00:00.000Z' }], lastActivityAt: '2026-11-30T10:00:00.000Z' })
    codex.sendError = new WriterHeldError(`thread ${ref} already has an active writer`)
    const id = outsideSession('codex', ref)
    await replyToSession({ ...deps, codexQueue: vi.fn(async () => {}) }, { type: 'outside', id }, msg('Hello'))
    const runId = (db.prepare('SELECT run_id FROM external_sessions WHERE id = ?').get(id) as { run_id: string }).run_id
    expect(sup.appHolds(ref)).toBe(true)
    const told = vi.fn()
    codex.foldersChanged = told
    await expect(setSessionExtraFolders(deps, { type: 'run', id: runId }, [a])).rejects.toThrow(new Error('The Codex app has this thread open: close it there to change its folders'))
    expect(FOLDERS_IN_CODEX_APP).toBe('The Codex app has this thread open: close it there to change its folders')
    unchanged(runId, [], told)
  })

  it('takes out one of two gone folders, keeping the other unread, and checks a folder added beside them in full', async () => {
    const a = extraDir('docs')
    const b = extraDir('notes')
    const run = await startSession(deps, { ...valid(), extraFolders: [a, b] })
    claude.emit(run.id, { type: 'turn.completed' })
    rmSync(a, { recursive: true })
    rmSync(b, { recursive: true })
    expect(await setSessionExtraFolders(deps, { type: 'run', id: run.id }, [b])).toEqual([b])
    expect(getRun(db, run.id)!.extraFolders).toEqual([b])
    // An addition is checked as ever: a missing one is refused, a real one saved beside the kept gone one.
    await expect(setSessionExtraFolders(deps, { type: 'run', id: run.id }, [b, join(root, 'missing')])).rejects.toThrow('is gone')
    const c = extraDir('more')
    expect(await setSessionExtraFolders(deps, { type: 'run', id: run.id }, [b, c])).toEqual([b, c])
    // The kept gone one still refuses a send.
    await expect(replyToSession(deps, { type: 'run', id: run.id }, msg('More'))).rejects.toThrow(extraFolderGone(b))
  })

  describe('while a message is on its way', () => {
    /** Asks for a change from inside a delivery, waiting until it settles there, so the delivery goes on only after it. */
    const changeDuring = (runId: string, folders: string[]) => {
      const change: { result: Promise<unknown> | null } = { result: null }
      const ask = async () => {
        change.result = setSessionExtraFolders(deps, { type: 'run', id: runId }, folders)
        await change.result.catch(() => {})
      }
      return { change, ask }
    }

    it('refuses a change asked while a reply resumes the session: the reply goes with the list it started with', async () => {
      const a = extraDir('docs')
      const b = extraDir('notes')
      const run = await startSession(deps, { ...valid(), extraFolders: [a] })
      claude.emit(run.id, { type: 'turn.completed' })
      const told = vi.fn()
      claude.foldersChanged = told
      const { change, ask } = changeDuring(run.id, [b])
      claude.beforeResume = async () => {
        claude.beforeResume = undefined
        await ask()
      }
      await replyToSession(deps, { type: 'run', id: run.id }, msg('More'))
      await expect(change.result).rejects.toThrow(new Error(FOLDERS_SENDING))
      expect(FOLDERS_SENDING).toBe('This session is sending a message: change its folders once it is sent')
      unchanged(run.id, [a], told)
      expect(claude.callsOf('resume').map((c) => c.cfg.extraFolders)).toEqual([[a]])
      expect(claude.callsOf('send').map((c) => c.text)).toEqual(['More'])
      // Once the session has the message, the change goes through.
      expect(await setSessionExtraFolders(deps, { type: 'run', id: run.id }, [b])).toEqual([b])
      expect(told).toHaveBeenCalledWith(run.id, [b])
    })

    it('refuses a change whose check a send overtakes, saving nothing', async () => {
      const a = extraDir('docs')
      const b = extraDir('notes')
      const run = await startSession(deps, { ...valid(), extraFolders: [a] })
      claude.emit(run.id, { type: 'turn.completed' })
      const told = vi.fn()
      claude.foldersChanged = told
      // Asked first; the send begins while its folders are read, and holds its resume until the change settles.
      const change = setSessionExtraFolders(deps, { type: 'run', id: run.id }, [b])
      claude.beforeResume = async () => {
        claude.beforeResume = undefined
        await change.catch(() => {})
      }
      const sending = sup.continueRun(run.id, msg('More'))
      await expect(change).rejects.toThrow(new Error(FOLDERS_SENDING))
      await sending
      unchanged(run.id, [a], told)
      expect(claude.callsOf('resume').map((c) => c.cfg.extraFolders)).toEqual([[a]])
    })

    it('refuses a change asked while the session starts', async () => {
      const a = extraDir('docs')
      const b = extraDir('notes')
      let asked: ReturnType<typeof changeDuring> | null = null
      claude.beforeStartResolves = async (cfg) => {
        claude.beforeStartResolves = undefined
        asked = changeDuring(cfg.runId, [b])
        await asked.ask()
      }
      const run = await startSession(deps, { ...valid(), extraFolders: [a] })
      await expect(asked!.change.result).rejects.toThrow(new Error(FOLDERS_SENDING))
      expect(getRun(db, run.id)!.extraFolders).toEqual([a])
      expect(claude.callsOf('start').map((c) => c.cfg.extraFolders)).toEqual([[a]])
    })

    it('refuses a change asked while Send again resumes the session, and while live voice holds it', async () => {
      const a = extraDir('docs')
      const b = extraDir('notes')
      const run = await startSession(deps, { ...valid(), extraFolders: [a] })
      claude.emit(run.id, { type: 'turn.completed' })
      appendEvent(db, run.id, { type: 'delivery.uncertain', text: 'Go' })
      let { change, ask } = changeDuring(run.id, [b])
      claude.beforeResume = async () => {
        claude.beforeResume = undefined
        await ask()
      }
      expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
      await expect(change.result).rejects.toThrow(new Error(FOLDERS_SENDING))
      claude.emit(run.id, { type: 'turn.completed' })
      // Voice: a model picked while the session resumed reaches it after, still inside the hold.
      ;({ change, ask } = changeDuring(run.id, [b]))
      claude.beforeResume = () => {
        claude.beforeResume = undefined
        db.prepare('UPDATE runs SET model = ? WHERE id = ?').run('claude-sonnet-5', run.id)
      }
      claude.setModel = ask
      await sup.holdForVoice(run.id, `fake-${run.id}`)
      await expect(change.result).rejects.toThrow(new Error(FOLDERS_SENDING))
      expect(getRun(db, run.id)!.extraFolders).toEqual([a])
    })

    it('refuses a change while Orbit reconnects to the session after a restart', async () => {
      const a = extraDir('docs')
      const run = await startSession(deps, { ...valid() })
      claude.emit(run.id, { type: 'turn.completed' })
      const reconnecting = { ...deps, supervisor: Object.assign(Object.create(sup) as RunSupervisor, { folderChangeBusy: () => 'reconnecting' as const }) }
      await expect(setSessionExtraFolders(reconnecting, { type: 'run', id: run.id }, [a])).rejects.toThrow(new Error(FOLDERS_RECONNECTING))
      expect(FOLDERS_RECONNECTING).toBe('Orbit is reconnecting to this session: change its folders once it has reconnected')
      expect(getRun(db, run.id)!.extraFolders).toEqual([])
    })
  })

  it('a removal saves every folder it keeps but hands the live session only those that pass the check now', async () => {
    const a = extraDir('docs')
    const b = extraDir('notes')
    const c = extraDir('more')
    const d = extraDir('last')
    const run = await startSession(deps, { ...valid(), extraFolders: [a, b, c, d] })
    claude.emit(run.id, { type: 'turn.completed' })
    const told = vi.fn()
    claude.foldersChanged = told
    // a is gone, and b is now a link into the main folder, which a session may not take as an extra.
    rmSync(a, { recursive: true })
    rmSync(b, { recursive: true })
    mkdirSync(join(folder, 'inside'))
    symlinkSync(join(folder, 'inside'), b)
    expect(await setSessionExtraFolders(deps, { type: 'run', id: run.id }, [a, b, c])).toEqual([a, b, c])
    expect(getRun(db, run.id)!.extraFolders).toEqual([a, b, c])
    expect(told.mock.calls).toEqual([[run.id, [c]]])
    // The next send still checks the whole saved list.
    await expect(replyToSession(deps, { type: 'run', id: run.id }, msg('More'))).rejects.toThrow(extraFolderGone(a))
  })

  it("refuses a change when Orbit's terminal takes the session while the folders are checked, saving nothing", async () => {
    const a = extraDir('docs')
    const run = await startSession(deps, { ...valid() })
    claude.emit(run.id, { type: 'turn.completed' })
    const told = vi.fn()
    claude.foldersChanged = told
    let holds = false
    const taken = { ...deps, supervisor: Object.assign(Object.create(sup) as RunSupervisor, { terminalHolds: (id: string) => holds && id === run.id }) }
    const change = setSessionExtraFolders(taken, { type: 'run', id: run.id }, [a])
    // The check reads the disk; the terminal takes the session before it ends.
    holds = true
    await expect(change).rejects.toThrow(new Error(FOLDERS_IN_TERMINAL))
    unchanged(run.id, [], told)
  })

  it('refuses the dot, which runs no folders on this Mac, and a run in the tool-less Tasks session folder', async () => {
    const a = extraDir('docs')
    const dot = createRun(db, { instruction: 'Ask', provider: 'dot', model: 'dot', effort: null, permissionProfile: 'auto', folder: '' })
    await expect(setSessionExtraFolders(deps, { type: 'run', id: dot.id }, [a])).rejects.toThrow(new Error(FOLDERS_NOT_LOCAL))
    expect(FOLDERS_NOT_LOCAL).toBe('This agent runs no folders on this Mac')
    mkdirSync(forYouHome(), { recursive: true })
    const tasks = createRun(db, { instruction: 'Tell', provider: 'claude', model: 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder: forYouHome() })
    await expect(setSessionExtraFolders(deps, { type: 'run', id: tasks.id }, [a])).rejects.toThrow(new Error('The Tasks session works without folders'))
    expect(getRun(db, dot.id)!.extraFolders).toEqual([])
    expect(getRun(db, tasks.id)!.extraFolders).toEqual([])
  })
})

describe('sessionThread', () => {
  it('loads the housekeeping reply for an Orbit turn and drops it on delivery of another prompt', async () => {
    const text = 'The rollback path remains untested.'
    const reply = 'What rollback cases should we verify?'
    const runCall = vi.fn(async (_task: HousekeepingTask, _input: string) => ({ value: { waiting: false, reply } as never, model: 'fixture', backend: 'codex' as const, ms: 1 }))
    const hk: Housekeeper = { run: runCall }
    // The model source returns the same configured backend across reads.
    const jobs = new HousekeeperJobs(db, () => hk, () => {})
    const adapter = new FakeAdapter('claude')
    const supervisor = new RunSupervisor(db, { claude: adapter, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, jobs)
    const run = await supervisor.startRun('claude', msg('Review the release plan'), { folder })
    const ref = { type: 'run', id: run.id } as const
    adapter.emit(run.id, { type: 'message', role: 'assistant', text, final: true })
    adapter.emit(run.id, { type: 'turn.completed' })
    await jobs.idle()
    setThread(run.nativeRef!, { items: [{ kind: 'assistant', id: 'answer', text, at: getRun(db, run.id)!.lastEventAt }] })
    const view = { ...deps, supervisor, contextualReplies: jobs.replies }
    expect((await sessionThread(view, ref)).contextualReply).toEqual({ id: 'answer', text: reply })
    expect(runCall).toHaveBeenCalledOnce()
    expect(getRun(db, run.id)?.waitsOnYou).toBe(false)
    expect((await sessionThread({ ...view, contextualReplies: new HousekeeperJobs(db, () => hk, () => {}).replies }, ref)).contextualReply).toBeUndefined()
    await supervisor.continueRun(run.id, msg('Check interrupted rollbacks'))
    expect((await sessionThread(view, ref)).contextualReply).toBeUndefined()
  })

  it('matches a Codex draft to the clean answer through token counts until a new turn with identical text', async () => {
    const ref = '019a0000-0000-7000-8000-0000000000bc'
    const target = { type: 'outside' as const, id: outsideSession('codex', ref, { quietMs: 0 }) }
    const hk: Housekeeper = { run: vi.fn() }
    const { replies } = new HousekeeperJobs(db, () => hk, () => {})
    const sources = deps.sources.map((s) => s.provider === 'codex' ? { ...s, parseThread: parseCodexThread } : s)
    const read = () => sessionThread({ ...deps, sources, contextualReplies: replies }, target)
    const text = 'Two migrations remain.'
    const recorded = `${text}<oai-mem-citation><citation_entries></citation_entries><rollout_ids></rollout_ids></oai-mem-citation>`
    const event = (type: string, turn_id: string) => ({ type: 'event_msg', payload: { type, turn_id } })
    const turn = (id: string) => [
      event('task_started', id),
      { type: 'response_item', timestamp: new Date(NOW).toISOString(),
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: recorded }] } },
      event('task_complete', id),
    ]
    const lines = [...turn('first'), event('token_count', 'first')]
    const write = () => writeFileSync(recordOf(ref), lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
    replies.scope()
    replies.keep(target, { recordRevision: 'before-token-count', turnId: 'first' }, recorded, 'Which migrations?')
    write()
    const first = await read()
    expect(first.thread?.items).toEqual([expect.objectContaining({ kind: 'assistant', text })])
    expect(first.contextualReply).toMatchObject({ text: 'Which migrations?' })
    lines.push(...turn('second'))
    write()
    expect((await read()).contextualReply).toBeUndefined()
  })

  it('refreshes a non-waiting outside thread and binds the reply to the same file revision', async () => {
    const nativeRef = '00000000-0000-4000-8000-000000000099'
    const { id } = upsertExternalSession(db, {
      provider: 'claude', nativeRef, folder: null, title: null, firstMessage: 'Review the migration', lastActivityAt: NOW, startedIn: 'claude',
    })
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW, awaitingUser: false, jobsText: null, stepText: null, sig: 's' })
    const ref = { type: 'outside', id } as const
    const at = new Date(NOW).toISOString()
    const answer = { kind: 'assistant', id: 'a', text: 'There are two open migration questions.', at } as const
    setThread(nativeRef, { items: [answer] })
    const reply = 'Can you explain the two migration questions?'
    const runCall = vi.fn(async (_task: HousekeepingTask, _input: string) => ({ value: { waiting: false, reply } as never, model: 'fixture', backend: 'gemini' as const, ms: 1 }))
    const hk: Housekeeper = { run: runCall }
    const jobs = new HousekeeperJobs(db, () => hk, () => {})
    const sources = deps.sources.map((source) => ({
      ...source,
      readHistory: async () => ({
        lastActivityAt: at,
        precision: 'ms' as const,
        turns: [{
          status: 'completed' as const, userText: 'Review the migration', steeredText: 'Focus on the rollback',
          assistantFinal: answer.text, startedAt: at, endedAt: at,
        }],
      }),
    }))
    const view = { ...deps, contextualReplies: jobs.replies }
    const changed = vi.fn(async () => (await sessionThread(view, ref)).contextualReply)
    const watcher = new SessionWatcher(db, {
      sources, now: () => NOW, housekeeper: () => hk, replies: jobs.replies, onChange: () => void changed(),
    })
    await watcher.scan()
    await watcher.waitingSettled()
    expect(runCall).toHaveBeenCalledExactlyOnceWith('waiting', expect.stringContaining('<user_request>\nFocus on the rollback\n</user_request>'), expect.any(Function))
    expect(runCall.mock.calls[0]![1]).not.toContain('Review the migration')
    expect(getExternalSession(db, id)?.waitsOnYou).toBe(false)
    expect(await changed.mock.results.at(-1)?.value).toEqual({ id: 'a', text: reply })
    const filed = await fileOutsideSession(db, id, { readHistory: sources[0]!.readHistory })
    const filedRef = { type: 'run', id: filed.id } as const
    expect((await sessionThread(view, filedRef)).contextualReply).toEqual({ id: 'a', text: reply })
    // A provider can write another turn in the same activity tick, with the same answer text.
    setThread(nativeRef, { items: [answer, { kind: 'user', id: 'u', text: 'Try again', at }, { ...answer, id: 'b' }] })
    expect((await sessionThread(view, filedRef)).contextualReply).toBeUndefined()
    watcher.dispose()
  })

  it('carries the tool approvals its session waits on where it runs, and then reads Waiting for you', async () => {
    const ref = '00000000-0000-4000-8000-0000000000f1'
    const id = outsideSession('claude', ref)
    const approval = {
      id: 'ap1', provider: 'claude' as const, sessionId: ref, tool: 'Bash', details: ['npm test'], reason: null, cwd: null, always: null, cut: null, expandable: false,
      at: '2026-12-01T12:00:00.000Z', expiresAt: '2026-12-01T12:30:00.000Z',
    }
    const forSession = vi.fn((provider: Provider, sessionId: string) => (provider === 'claude' && sessionId === ref ? [approval] : []))
    const t = await sessionThread({ ...deps, approvals: { forSession } }, { type: 'outside', id })
    expect(t.sessionLink).toBe(`orbit://session/claude/${ref}`)
    expect(t.approvals).toEqual([approval])
    expect(t.status).toEqual({ text: 'Waiting for you', tone: 'tertiary' })
    expect((await sessionThread(deps, { type: 'outside', id })).approvals).toEqual([])
  })

  it('names the worktree its session started in, from ~, as an outside session and once filed as a run', async () => {
    const { id } = upsertExternalSession(db, {
      provider: 'claude', nativeRef: '00000000-0000-4000-8000-0000000000f9', folder: `${root}/app/.claude/worktrees/fix-login/src`,
      title: 'Tree title', firstMessage: 'Placeholder first', lastActivityAt: NOW - 3_600_000, startedIn: 'claude',
    })
    const tree = { name: 'fix-login', path: '~/app/.claude/worktrees/fix-login' }
    expect((await sessionThread(deps, { type: 'outside', id })).worktree).toEqual(tree)
    const run = await fileOutsideSession(db, id, { readHistory: async () => null })
    expect((await sessionThread(deps, { type: 'run', id: run.id })).worktree).toEqual(tree)
    expect(await sessionThread(deps, { type: 'outside', id: outsideSession('claude', '00000000-0000-4000-8000-0000000000fa') })).not.toHaveProperty('worktree')
  })

  it('gives a session that moved into a worktree that folder for its paths, as an outside session and once filed as a run', async () => {
    const nativeRef = '00000000-0000-4000-8000-0000000000fb'
    const { id } = upsertExternalSession(db, {
      provider: 'claude', nativeRef, folder: `${root}/app`,
      title: 'Moved title', firstMessage: 'Placeholder first', lastActivityAt: NOW - 3_600_000, startedIn: 'claude',
    })
    const stayed = await sessionThread(deps, { type: 'outside', id })
    expect(stayed.folder).toBe('~/app')
    expect(stayed).not.toHaveProperty('workFolder')
    const wt = `${root}/app/.claude/worktrees/fix-login`
    mkdirSync(wt, { recursive: true })
    setWorkFolder(db, nativeRef, `${root}/app`, wt)
    const moved = await sessionThread(deps, { type: 'outside', id })
    // Still named and resumed by where it started; its paths are in the worktree.
    expect(moved).toMatchObject({ folder: '~/app', workFolder: '~/app/.claude/worktrees/fix-login' })
    const run = await fileOutsideSession(db, id, { readHistory: async () => null })
    expect(await sessionThread(deps, { type: 'run', id: run.id })).toMatchObject({ folder: '~/app', workFolder: '~/app/.claude/worktrees/fix-login' })
    // Shipped while the session still stood in it: the worktree is gone, so its paths are back where it started, where
    // what it merged now is.
    rmSync(wt, { recursive: true })
    const shipped = await sessionThread(deps, { type: 'run', id: run.id })
    expect(shipped.folder).toBe('~/app')
    expect(shipped).not.toHaveProperty('workFolder')
  })

  it("a run's speed notices show in its thread, after what came before them", async () => {
    const ref = '00000000-0000-4000-8000-0000000000f4'
    setThread(ref)
    const run = await fileOutsideSession(db, outsideSession('claude', ref), { readHistory: async () => null })
    appendEvent(db, run.id, { type: 'speed.standard', message: 'Claude Code keeps its current speed for now.', temporary: true })
    appendEvent(db, run.id, { type: 'notice', message: 'Skills from other providers load once this turn ends.' })
    const { thread } = await sessionThread(deps, { type: 'run', id: run.id })
    expect(thread!.items.map((i) => [i.kind, 'text' in i ? i.text : null])).toEqual([
      ['user', 'Placeholder ask'],
      ['notice', 'Claude Code keeps its current speed for now.'],
      ['notice', 'Skills from other providers load once this turn ends.'],
    ])
  })

  it('a filed session shows as its run, with the approvals of its native ref', async () => {
    const ref = '00000000-0000-4000-8000-0000000000f2'
    const id = outsideSession('codex', ref)
    const run = await fileOutsideSession(db, id, { readHistory: async () => null })
    const forSession = vi.fn(() => [])
    const t = await sessionThread({ ...deps, approvals: { forSession } }, { type: 'run', id: run.id })
    expect(t.approvals).toEqual([])
    expect(forSession).toHaveBeenCalledWith('codex', ref)
  })

  it('a filed session reads Waiting for you while the permission hook holds an approval of it, as its board card does', async () => {
    const ref = '00000000-0000-4000-8000-0000000000f3'
    const id = outsideSession('claude', ref)
    const run = await fileOutsideSession(db, id, { readHistory: async () => null })
    const approval = {
      id: 'ap2', provider: 'claude' as const, sessionId: ref, tool: 'Bash', details: ['git push'], reason: null, cwd: null, always: null, cut: null, expandable: false,
      at: '2026-12-01T12:00:00.000Z', expiresAt: '2026-12-01T12:30:00.000Z',
    }
    const forSession = (provider: Provider, sessionId: string) => (provider === 'claude' && sessionId === ref ? [approval] : [])
    const held = await sessionThread({ ...deps, approvals: { forSession } }, { type: 'run', id: run.id })
    expect(held.approvals).toEqual([approval])
    expect(held.status).toEqual({ text: 'Waiting for you', tone: 'tertiary' })
    // Without it, the run's own status line.
    const free = await sessionThread(deps, { type: 'run', id: run.id })
    expect(free.status).toEqual(runState(getRun(db, run.id)!, NOW))
    expect(free.status.text).not.toBe('Waiting for you')
  })

  it('carries the Linear tickets its session created, as an outside session and once filed as a run', async () => {
    const ref = '00000000-0000-4000-8000-0000000000fb'
    const id = outsideSession('claude', ref)
    expect(await sessionThread(deps, { type: 'outside', id })).not.toHaveProperty('tickets')
    recordTickets(db, 'claude', ref, { created: found(linearTicket('SAMPLE-5001'), linearTicket('SAMPLE-5002')), seen: [] }, NOW)
    // Another session's tickets are not this one's.
    recordTickets(db, 'claude', '00000000-0000-4000-8000-0000000000fc', { created: found(linearTicket('SAMPLE-5009')), seen: [] }, NOW)
    expect((await sessionThread(deps, { type: 'outside', id })).tickets).toEqual([linearTicket('SAMPLE-5001'), linearTicket('SAMPLE-5002')])
    const run = await fileOutsideSession(db, id, { readHistory: async () => null })
    expect((await sessionThread(deps, { type: 'run', id: run.id })).tickets?.map((t) => t.id)).toEqual(['SAMPLE-5001', 'SAMPLE-5002'])
  })

  it("leaves its checks to its board row: the thread carries none, as an outside session or once filed as a run", async () => {
    const ref = '00000000-0000-4000-8000-0000000000fd'
    const id = outsideSession('claude', ref)
    createTodo(db, { text: 'Try the export', by: 'for_you', origin: 'session', kind: 'check', source: { provider: 'claude', nativeRef: ref } })
    expect(outsideRows(db, root, deps.sources).find((r) => r.id === id)!.checks?.map((c) => c.text)).toEqual(['Try the export'])
    expect(await sessionThread(deps, { type: 'outside', id })).not.toHaveProperty('checks')
    const run = await fileOutsideSession(db, id, { readHistory: async () => null })
    expect(await sessionThread(deps, { type: 'run', id: run.id })).not.toHaveProperty('checks')
  })

  it('carries what its own work cost, as its board row does, as an outside session and once filed as a run', async () => {
    const ref = '00000000-0000-4000-8000-0000000000e1'
    const id = outsideSession('claude', ref)
    // Not read yet: nothing so far, as its card waits on it.
    expect((await sessionThread(deps, { type: 'outside', id })).cost).toEqual({ usd: 0, unpriced: [], partial: true })
    const used = (nativeRef: string, path: string, model: string) => {
      setScan(db, 'usage_scans', 'claude', nativeRef, path, 10, NOW)
      addRecordUsage(db, 'claude', nativeRef, path, [{ model, variant: '', tokens: { ...NO_TOKENS, input: 1_000_000, output: 10_000 } }])
    }
    used(ref, '/records/own.jsonl', 'claude-sonnet-4-5')
    used(ref, '/records/own/subagents/agent-a1.jsonl', 'made-up-model-9')
    // Another session's usage is not this one's.
    used('00000000-0000-4000-8000-0000000000e2', '/records/other.jsonl', 'claude-sonnet-4-5')
    const own = (await sessionThread(deps, { type: 'outside', id })).cost
    expect(own).toMatchObject({ unpriced: ['made-up-model-9'], partial: false })
    expect(own!.usd).toBeGreaterThan(0)
    expect(outsideRows(db, root, deps.sources).find((r) => r.id === id)?.cost).toEqual(own)
    const run = await fileOutsideSession(db, id, { readHistory: async () => null })
    expect((await sessionThread(deps, { type: 'run', id: run.id })).cost).toEqual(own)
  })

  it("carries its folder's stored git progress, as an outside session and once filed as a run", async () => {
    const id = outsideSession('claude', '00000000-0000-4000-8000-0000000000fd')
    expect(await sessionThread(deps, { type: 'outside', id })).not.toHaveProperty('git')
    writeGitProgress(
      db,
      folder,
      { branch: null, headSha: 'abcdef0123456789abcdef0123456789abcdef01', state: 'clean', changed: 0, ahead: 0, base: 'main', commonDir: `${folder}/.git`, toplevel: folder },
    )
    const progress = { branch: null, head: 'abcdef0', state: 'clean', changed: 0, ahead: 0, base: 'main', gone: false }
    expect((await sessionThread(deps, { type: 'outside', id })).git).toEqual(progress)
    const run = await fileOutsideSession(db, id, { readHistory: async () => null })
    expect((await sessionThread(deps, { type: 'run', id: run.id })).git).toEqual(progress)
  })

  it('names the folders macOS kept a run Orbit drives from, and none for a session Orbit only observes', async () => {
    const blockedRecord = (ref: string) =>
      writeFileSync(recordOf(ref), [...THREAD.items, { outputs: ['ls: ~/Documents: Operation not permitted'] }].map((i) => JSON.stringify(i)).join('\n') + '\n')
    deps.folderChecks = answering(async () => true)
    const run = await startSession(deps, valid())
    blockedRecord(run.nativeRef!)
    expect((await sessionThread(deps, { type: 'run', id: run.id })).blockedFolders).toEqual(['~/Documents'])
    // Its own app ran it: that app was blocked, not Orbit.
    const ref = '00000000-0000-4000-8000-0000000000b7'
    blockedRecord(ref)
    const id = outsideSession('claude', ref)
    expect(await sessionThread(deps, { type: 'outside', id })).not.toHaveProperty('blockedFolders')
    const filed = await fileOutsideSession(db, id, { readHistory: async () => null })
    expect(getRun(db, filed.id)!.outside).toMatchObject({ driven: false })
    expect(await sessionThread(deps, { type: 'run', id: filed.id })).not.toHaveProperty('blockedFolders')
  })

  it('names a refused folder only when macOS keeps Orbit itself out of it: a sandbox refusing a write is not macOS', async () => {
    // Codex in workspace-write refusing a write under ~/Documents, as its tool output records it, for a run whose folder
    // is outside every guarded folder (one in Application Support).
    const denied = { outputs: [JSON.stringify({ exit_code: 1, output: 'touch: ~/Documents/github/x/.git/hooks/pre-commit: Operation not permitted\n' })] }
    const dir = join(root, 'Library', 'Application Support', 'Orbit', 'work')
    mkdirSync(dir, { recursive: true })
    const run = await startSession(deps, { ...valid(), folder: dir })
    writeFileSync(recordOf(run.nativeRef!), [...THREAD.items, denied].map((i) => JSON.stringify(i)).join('\n') + '\n')
    const asked: string[] = []
    const thread = (readable: boolean) => {
      deps.folderChecks = answering(async (folder) => {
        asked.push(folder)
        return !readable
      })
      return sessionThread(deps, { type: 'run', id: run.id })
    }
    // Orbit lists ~/Documents itself: it holds the grant, so the refusal was the sandbox's.
    expect(await thread(true)).not.toHaveProperty('blockedFolders')
    // macOS keeps Orbit out: that one Chad can allow.
    expect((await thread(false)).blockedFolders).toEqual(['~/Documents'])
    // The check is of the guarded root, under the sessions' home.
    expect(asked).toEqual([join(root, 'Documents'), join(root, 'Documents')])
  })

  it("records the grant of a root the thread's folder check opened, and none for one refused or not there", async () => {
    const dir = join(root, 'work')
    mkdirSync(dir, { recursive: true })
    const run = await startSession(deps, { ...valid(), folder: dir })
    const outputs = ['ls: ~/Documents/a: Operation not permitted', 'ls: ~/Desktop/b: Operation not permitted', 'ls: ~/Downloads/c: Operation not permitted']
    writeFileSync(recordOf(run.nativeRef!), [...THREAD.items, { outputs }].map((i) => JSON.stringify(i)).join('\n') + '\n')
    const errno = (code: string) => Object.assign(new Error(code), { code })
    const answers: Record<string, () => Promise<unknown>> = {
      [join(root, 'Documents')]: async () => {},
      [join(root, 'Desktop')]: () => Promise.reject(errno('EPERM')),
      [join(root, 'Downloads')]: () => Promise.reject(errno('ENOENT')),
    }
    deps.folderChecks = macOSBlocks((path) => answers[path]!())
    const granted: string[] = []
    deps.grantFolder = (path) => granted.push(path)
    expect((await sessionThread(deps, { type: 'run', id: run.id })).blockedFolders).toEqual(['~/Desktop'])
    expect(granted).toEqual([join(root, 'Documents')])
  })

  it('a thread in a guarded folder Orbit holds no grant for reads nothing there, starts its check, and records the grant it gets', async () => {
    // A linked worktree under ~/Documents: its .git file is what a disk read would find.
    const dir = join(root, 'Documents', 'proj')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.git'), `gitdir: ${join(root, 'repo', '.git', 'worktrees', 'proj')}\n`)
    const run = await startSession(deps, { ...valid(), folder: dir })
    let granted = false
    setBackgroundAccess((path) => granted || !path.startsWith(join(root, 'Documents')))
    const asked: string[] = []
    deps.folderChecks = macOSBlocks(async (path) => void asked.push(path))
    const grants: string[] = []
    deps.grantFolder = (path) => {
      grants.push(path)
      granted = true
    }
    // Restored at launch, or reloaded: read from its path alone, and no check starts (its prompt would come unasked).
    const restored = await sessionThread(deps, { type: 'run', id: run.id })
    expect(restored.worktree).toBeUndefined()
    expect(restored.worktreeUnchecked).toBe(true)
    expect(asked).toEqual([])
    // Chad opens it: still read from its path alone (the .git file under ~/Documents was not read), and its check starts.
    const before = await sessionThread(deps, { type: 'run', id: run.id }, { opened: true })
    expect(before.worktree).toBeUndefined()
    expect(asked).toEqual([join(root, 'Documents')])
    await vi.waitFor(() => expect(grants).toEqual([join(root, 'Documents')]))
    // Once the grant is in, the view reads the folder and finds the worktree.
    expect((await sessionThread(deps, { type: 'run', id: run.id })).worktree).toEqual({ name: 'proj', path: '~/Documents/proj' })
  })

  it('answers without the notice while a folder check waits on a macOS prompt, then asks the view to read it again', async () => {
    const run = await startSession(deps, valid())
    writeFileSync(recordOf(run.nativeRef!), [...THREAD.items, { outputs: ['ls: ~/Documents: Operation not permitted'] }].map((i) => JSON.stringify(i)).join('\n') + '\n')
    // The open waits until Chad answers the prompt, which he then denies.
    let deny: () => void = () => {}
    deps.folderChecks = macOSBlocks(() => new Promise((_, reject) => (deny = () => reject(Object.assign(new Error('EPERM'), { code: 'EPERM' })))))
    const changed: string[] = []
    deps.threadChanged = (key) => changed.push(key)
    const started = Date.now()
    const thread = await sessionThread(deps, { type: 'run', id: run.id })
    expect(Date.now() - started).toBeLessThan(FOLDER_CHECK_WAIT_MS + 1000)
    expect(thread).not.toHaveProperty('blockedFolders')
    expect(thread.thread?.items.length).toBeGreaterThan(0)
    expect(changed).toEqual([])
    deny()
    await vi.waitFor(() => expect(changed).toEqual([`run:${run.id}`]))
    // The view reads it again: the check's answer is in, so the notice shows at once.
    expect((await sessionThread(deps, { type: 'run', id: run.id })).blockedFolders).toEqual(['~/Documents'])
  })

  it('a folder check that answers late without a block changes nothing', async () => {
    const run = await startSession(deps, valid())
    writeFileSync(recordOf(run.nativeRef!), [...THREAD.items, { outputs: ['ls: ~/Documents: Operation not permitted'] }].map((i) => JSON.stringify(i)).join('\n') + '\n')
    let allow: () => void = () => {}
    deps.folderChecks = macOSBlocks(() => new Promise((resolve) => (allow = () => resolve(undefined))))
    const changed: string[] = []
    deps.threadChanged = (key) => changed.push(key)
    expect(await sessionThread(deps, { type: 'run', id: run.id })).not.toHaveProperty('blockedFolders')
    allow()
    await new Promise((r) => setTimeout(r, 10))
    expect(changed).toEqual([])
    expect(await sessionThread(deps, { type: 'run', id: run.id })).not.toHaveProperty('blockedFolders')
  })

  it('a load while a check is known to outlast the wait answers at once, and the view is told once however many loads', async () => {
    const run = await startSession(deps, valid())
    writeFileSync(recordOf(run.nativeRef!), [...THREAD.items, { outputs: ['ls: ~/Documents: Operation not permitted'] }].map((i) => JSON.stringify(i)).join('\n') + '\n')
    let deny: () => void = () => {}
    const probes: string[] = []
    deps.folderChecks = macOSBlocks((path) => {
      probes.push(path)
      return new Promise((_, reject) => (deny = () => reject(Object.assign(new Error('EPERM'), { code: 'EPERM' }))))
    })
    const changed: string[] = []
    deps.threadChanged = (key) => changed.push(key)
    // The first load waits out FOLDER_CHECK_WAIT_MS; the next ones know the check is still under way.
    await sessionThread(deps, { type: 'run', id: run.id })
    for (let i = 0; i < 3; i++) {
      const started = Date.now()
      expect(await sessionThread(deps, { type: 'run', id: run.id })).not.toHaveProperty('blockedFolders')
      expect(Date.now() - started).toBeLessThan(FOLDER_CHECK_WAIT_MS / 2)
    }
    expect(probes).toHaveLength(1)
    deny()
    await vi.waitFor(() => expect(changed).toEqual([`run:${run.id}`]))
    await new Promise((r) => setTimeout(r, 10))
    expect(changed).toEqual([`run:${run.id}`])
    expect((await sessionThread(deps, { type: 'run', id: run.id })).blockedFolders).toEqual(['~/Documents'])
  })

  it('a load naming a new slow folder beside one still under way waits on the new one and tells the view once it is blocked', async () => {
    const run = await startSession(deps, valid())
    const refused = (...folders: string[]) =>
      writeFileSync(recordOf(run.nativeRef!), [...THREAD.items, { outputs: folders.map((f) => `ls: ${f}: Operation not permitted`) }].map((i) => JSON.stringify(i)).join('\n') + '\n')
    const answer = new Map<string, (blocked: boolean) => void>()
    deps.folderChecks = macOSBlocks(
      (path) => new Promise((resolve, reject) => answer.set(path, (blocked) => (blocked ? reject(Object.assign(new Error('EPERM'), { code: 'EPERM' })) : resolve(undefined)))),
    )
    const changed: string[] = []
    deps.threadChanged = (key) => changed.push(key)
    const load = () => sessionThread(deps, { type: 'run', id: run.id })
    refused('~/Documents')
    expect(await load()).not.toHaveProperty('blockedFolders')
    // Documents' check is still under way (a macOS prompt); Desktop is new, so this load waits on it, which is slow too.
    refused('~/Documents', '~/Desktop')
    const started = Date.now()
    expect(await load()).not.toHaveProperty('blockedFolders')
    expect(Date.now() - started).toBeGreaterThanOrEqual(FOLDER_CHECK_WAIT_MS - 50)
    expect(await load()).not.toHaveProperty('blockedFolders')
    answer.get(join(root, 'Documents'))!(false)
    await new Promise((r) => setTimeout(r, 10))
    expect(changed).toEqual([])
    answer.get(join(root, 'Desktop'))!(true)
    await vi.waitFor(() => expect(changed).toEqual([`run:${run.id}`]))
    // Told once, however many loads asked about Desktop while it was under way.
    await new Promise((r) => setTimeout(r, 10))
    expect(changed).toEqual([`run:${run.id}`])
    expect((await load()).blockedFolders).toEqual(['~/Desktop'])
  })

  it('a folder check that fails is logged with why and shows no notice, whether it fails in time or late', async () => {
    const run = await startSession(deps, valid())
    writeFileSync(recordOf(run.nativeRef!), [...THREAD.items, { outputs: ['ls: ~/Documents: Operation not permitted'] }].map((i) => JSON.stringify(i)).join('\n') + '\n')
    const logs: string[] = []
    deps.log = (m) => logs.push(m)
    const changed: string[] = []
    deps.threadChanged = (key) => changed.push(key)
    deps.folderChecks = answering(() => Promise.reject(new Error('probe crashed')))
    expect(await sessionThread(deps, { type: 'run', id: run.id })).not.toHaveProperty('blockedFolders')
    expect(logs).toEqual(['[orbit] could not check whether macOS keeps Orbit out of ~/Documents: probe crashed'])
    let fail: () => void = () => {}
    // Still under way when the load answers.
    deps.folderChecks = { ...answering(() => new Promise((_, reject) => (fail = () => reject(new Error('probe crashed late'))))), pending: () => true }
    expect(await sessionThread(deps, { type: 'run', id: run.id })).not.toHaveProperty('blockedFolders')
    fail()
    await vi.waitFor(() => expect(logs).toHaveLength(2))
    expect(logs[1]).toBe('[orbit] could not check whether macOS keeps Orbit out of ~/Documents: probe crashed late')
    expect(changed).toEqual([])
  })

  it('reads refused folders from a record against the sessions’ home, not the machine’s', async () => {
    // Written as an absolute path under the injected home, not from ~.
    const denied = { outputs: [`ls: ${join(root, 'Desktop', 'notes')}: Operation not permitted`] }
    deps.folderChecks = answering(async () => true)
    const run = await startSession(deps, valid())
    writeFileSync(recordOf(run.nativeRef!), [...THREAD.items, denied].map((i) => JSON.stringify(i)).join('\n') + '\n')
    expect((await sessionThread(deps, { type: 'run', id: run.id })).blockedFolders).toEqual(['~/Desktop'])
  })

  it('a run Orbit started carries its tickets on its thread and its board row; one with none carries no field', async () => {
    const run = await startSession(deps, valid())
    const plain = await startSession(deps, valid())
    recordTickets(db, 'claude', run.nativeRef!, { created: found(linearTicket('SAMPLE-5003')), seen: [] }, NOW)
    expect((await sessionThread(deps, { type: 'run', id: run.id })).tickets?.map((t) => t.id)).toEqual(['SAMPLE-5003'])
    expect(await sessionThread(deps, { type: 'run', id: plain.id })).not.toHaveProperty('tickets')
    const rows = runRows(db, root, deps.sources)
    expect(rows.find((r) => r.id === run.id)?.tickets).toEqual([linearTicket('SAMPLE-5003')])
    expect(rows.find((r) => r.id === plain.id)).not.toHaveProperty('tickets')
  })

  it('reads an outside Claude desktop session: its record, status, and a reply that continues it', async () => {
    const ref = '00000000-0000-4000-8000-0000000000a1'
    setThread(ref)
    const id = outsideSession('claude', ref)
    const t = await sessionThread(deps, { type: 'outside', id })
    expect(t).toMatchObject({
      ref: { type: 'outside', id }, provider: 'claude', title: 'Outside title', folder: '~/work', working: false,
      thread: THREAD, run: null, pending: [], status: { text: 'Finished in Claude', tone: 'tertiary' },
    })
    expect(t.reply).toEqual({ mode: 'continue', message: null })
  })

  it('a Claude session a live process holds notes that the reply goes into it, whatever its turn is doing', async () => {
    const ref = '00000000-0000-4000-8000-0000000000a8'
    const id = outsideSession('claude', ref, { lastTurn: 'in_progress', quietMs: 1_000 })
    asDesktop(ref, { running: true })
    expect((await sessionThread(deps, { type: 'outside', id })).reply).toEqual({ mode: 'continue', message: liveNote('claude') })
    // Not known to run: its record rules, and sending reads liveness first.
    asDesktop(ref, { running: null })
    expect((await sessionThread(deps, { type: 'outside', id })).reply.mode).toBe('hold')
  })

  it('a Codex or terminal outside session continues, unless its record says it may be in use', async () => {
    const codexId = outsideSession('codex', '019a0000-0000-7000-8000-0000000000a2')
    expect((await sessionThread(deps, { type: 'outside', id: codexId })).reply).toEqual({ mode: 'continue', message: null })
    const working = outsideSession('claude', '00000000-0000-4000-8000-0000000000a3', { startedIn: 'terminal', lastTurn: 'in_progress', quietMs: 60_000 })
    const w = await sessionThread(deps, { type: 'outside', id: working })
    expect(w.reply).toEqual({ mode: 'hold', message: 'Still working in a terminal: your reply sends when it is quiet' })
    expect(w.status.text).toBe('Working')
    // Silent an hour with no process signal: it stopped where it ran, never Working, yet Orbit still keeps out.
    const silent = outsideSession('claude', '00000000-0000-4000-8000-0000000000a9', { startedIn: 'terminal', lastTurn: 'in_progress' })
    const s = await sessionThread(deps, { type: 'outside', id: silent })
    expect(s.reply).toEqual({ mode: 'hold', message: 'Its last turn never finished in a terminal: your reply sends when it is quiet' })
    expect(s.status.text).toBe('Stopped in a terminal')
    const recent = outsideSession('claude', '00000000-0000-4000-8000-0000000000a4', { startedIn: 'terminal', quietMs: 30_000 })
    expect((await sessionThread(deps, { type: 'outside', id: recent })).reply).toEqual({ mode: 'hold', message: 'Active in the last 2 minutes: your reply sends when it is quiet' })
    const unread = outsideSession('codex', '019a0000-0000-7000-8000-0000000000a5', { lastTurn: null })
    const u = await sessionThread(deps, { type: 'outside', id: unread })
    expect(u.reply).toEqual({ mode: 'blocked', message: "Orbit cannot read this session's record" })
    expect(u.thread).toBeNull()
  })

  it('says Waiting for you when the session waits on Chad, and opens a desktop session in its app', async () => {
    const ref = '00000000-0000-4000-8000-0000000000a6'
    const id = outsideSession('claude', ref)
    setAppStates(db, 'claude', new Map([[ref, { desktopSessionId: 'local_placeholder', lastFocusedAt: null, awaitingPerson: true, parentRef: null }]]))
    const t = await sessionThread(deps, { type: 'outside', id })
    expect(t.status.text).toBe('Waiting for you')
    expect(t.opensIn).toBe('claude')
  })

  it('says Waiting for you when its finished turn was judged to ask Chad something, until its record moves on', async () => {
    const id = outsideSession('claude', '00000000-0000-4000-8000-0000000000a9', { startedIn: 'terminal' })
    setThread('00000000-0000-4000-8000-0000000000a9')
    const before = (await sessionThread(deps, { type: 'outside', id })).status.text
    expect(before).not.toBe('Waiting for you')
    setWaitingJudgment(db, id, NOW - 3_600_000, true)
    const waiting = await sessionThread(deps, { type: 'outside', id })
    expect(waiting.status.text).toBe('Waiting for you')
    expect(waiting.unseenOutside).toBeUndefined()
    const aged = await sessionThread({ ...deps, now: () => NOW + RECENT_MS }, { type: 'outside', id })
    expect(aged.unseenOutside?.at).toBe(NOW - 3_600_000)
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 60_000, awaitingUser: false, jobsText: null, sig: 's2' })
    expect((await sessionThread(deps, { type: 'outside', id })).status.text).toBe(before)
  })

  it('reads a run: status by runState, Waiting for you while its pending is open, its record, continue', async () => {
    const run = await startSession(deps, valid())
    setThread(run.nativeRef!)
    expect((await sessionThread(deps, { type: 'run', id: run.id })).status).toEqual({ text: 'Working', tone: 'tertiary' })
    openPending(db, run.id, { providerRequestId: 'p1', kind: 'approval', prompt: { tool: 'Bash' } })
    const t = await sessionThread(deps, { type: 'run', id: run.id })
    expect(t).toMatchObject({ ref: { type: 'run', id: run.id }, title: 'Placeholder task', working: true, thread: THREAD, status: { text: 'Waiting for you' } })
    expect(t.run?.id).toBe(run.id)
    expect(t.statusKind).toBe('needs_you')
    expect(t.pending.map((p) => p.providerRequestId)).toEqual(['p1'])
    expect(t.reply).toEqual({ mode: 'continue', message: null })
    expect(t.sessionLink).toBe(`orbit://session/claude/${run.nativeRef}`)
    expect(t.resumeCommand).toBe(`claude --resume ${run.nativeRef}`)
    // While Chad's Stop is under way, nothing may go in: the reply mode says so.
    setRunStopping(db, run.id, true)
    expect((await sessionThread(deps, { type: 'run', id: run.id })).reply).toEqual({ mode: 'blocked', message: STOPPING })
    setRunStopping(db, run.id, false)
    expect((await sessionThread(deps, { type: 'run', id: run.id })).reply).toEqual({ mode: 'continue', message: null })
  })

  it('keeps ordinary idle output out of the Needs you highlight', async () => {
    const run = await startSession(deps, valid())
    db.prepare("UPDATE runs SET status = 'idle', has_output = 1 WHERE id = ?").run(run.id)
    const view = await sessionThread(deps, { type: 'run', id: run.id })
    expect(view.status.text).toBe('Waiting for you')
    expect(view.statusKind).toBeNull()
  })

  it("carries a run's live step while its turn runs, the one its board row shows, thought included; none once it ended", async () => {
    const run = await startSession(deps, valid())
    setThread(run.nativeRef!)
    appendEvent(db, run.id, { type: 'turn.started' })
    appendEvent(db, run.id, { type: 'thought', text: 'Checking the layout constraints' })
    appendEvent(db, run.id, { type: 'tool.started', name: 'Edit', summary: 'SessionCard.tsx' })
    const t = await sessionThread(deps, { type: 'run', id: run.id })
    expect(t.step).toMatchObject({ tool: { name: 'Edit', summary: 'SessionCard.tsx' }, text: null, thought: 'Checking the layout constraints', startedAt: expect.any(String) })
    expect(t.step).toEqual(runRows(db, root, deps.sources).find((r) => r.id === run.id)?.step)
    // The thought is only the live step's: the thread is its record's, with no line for it.
    expect(t.thread).toEqual(THREAD)
    appendEvent(db, run.id, { type: 'turn.completed' })
    setRunStatus(db, run.id, 'idle')
    expect(await sessionThread(deps, { type: 'run', id: run.id })).not.toHaveProperty('step')
  })

  it("carries a run's step only while its header says Working: not while an approval or a question waits on Chad, nor while it stops", async () => {
    const run = await startSession(deps, valid())
    setThread(run.nativeRef!)
    appendEvent(db, run.id, { type: 'turn.started' })
    appendEvent(db, run.id, { type: 'thought', text: 'Checking the layout constraints' })
    appendEvent(db, run.id, { type: 'tool.started', name: 'Bash', summary: 'git push' })
    const approval = {
      id: 'ap3', provider: 'claude' as const, sessionId: run.nativeRef!, tool: 'Bash', details: ['git push'], reason: null, cwd: null, always: null, cut: null, expandable: false,
      at: '2026-12-01T12:00:00.000Z', expiresAt: '2026-12-01T12:30:00.000Z',
    }
    const forSession = (provider: Provider, sessionId: string) => (provider === 'claude' && sessionId === run.nativeRef ? [approval] : [])
    const held = await sessionThread({ ...deps, approvals: { forSession } }, { type: 'run', id: run.id })
    expect(held.status).toEqual({ text: 'Waiting for you', tone: 'tertiary' })
    expect(held.working).toBe(true)
    expect(held).not.toHaveProperty('step')
    // Answered, the same turn shows its step again.
    const free = await sessionThread(deps, { type: 'run', id: run.id })
    expect(free.status).toEqual({ text: 'Working', tone: 'tertiary' })
    expect(free.step).toMatchObject({ tool: { name: 'Bash', summary: 'git push' }, thought: 'Checking the layout constraints' })
    // A question the agent asked waits on Chad too: the header says so, as its board row does, with no live step.
    const asked = openPending(db, run.id, { providerRequestId: 'q1', kind: 'question', prompt: { question: 'Which branch?' } })
    const asking = await sessionThread(deps, { type: 'run', id: run.id })
    expect(asking.status).toEqual({ text: 'Waiting for you', tone: 'tertiary' })
    expect(runRows(db, root, deps.sources).find((r) => r.id === run.id)).toMatchObject({ needsYou: true, waitingReason: 'question' })
    expect(asking.pending.map((p) => p.providerRequestId)).toEqual(['q1'])
    expect(asking).not.toHaveProperty('step')
    // Answered, it says Working again, with its step.
    answerPending(db, asked.id)
    const answered = await sessionThread(deps, { type: 'run', id: run.id })
    expect(answered.status).toEqual({ text: 'Working', tone: 'tertiary' })
    expect(answered.step).toMatchObject({ tool: { name: 'Bash', summary: 'git push' } })
    setRunStopping(db, run.id, true)
    const stopping = await sessionThread(deps, { type: 'run', id: run.id })
    expect(stopping.status.text).toBe(STOPPING)
    expect(stopping).not.toHaveProperty('step')
  })

  it("carries an outside session's step only while its live turn says Working: not once stale, nor while it awaits Chad", async () => {
    const step = { tool: { name: 'Bash', summary: 'pnpm test' }, text: null, startedAt: new Date(NOW - 60_000).toISOString(), thought: 'Running the tests' }
    const inProgress = (id: string, quietMs: number, awaitingUser = false) =>
      setTrackedRecord(db, id, { lastTurn: 'in_progress', recordActivityAt: NOW - quietMs, awaitingUser, jobsText: null, stepText: stepText(step), sig: `s${quietMs}${awaitingUser}` })
    const live = outsideSession('claude', '00000000-0000-4000-8000-0000000000b2', { lastTurn: 'in_progress' })
    inProgress(live, 1_000)
    const l = await sessionThread(deps, { type: 'outside', id: live })
    expect(l.status).toEqual({ text: 'Working', tone: 'tertiary' })
    expect(l.step).toEqual(step)
    // Quiet past the limit with no process signal: its turn stopped where it ran, so its last step is no live one.
    const stale = outsideSession('claude', '00000000-0000-4000-8000-0000000000b3', { lastTurn: 'in_progress' })
    inProgress(stale, OUTSIDE_STALE_AFTER_MS + 1_000)
    const s = await sessionThread(deps, { type: 'outside', id: stale })
    expect(s.status.text).toBe('Stopped in Claude')
    expect(s).not.toHaveProperty('step')
    // Its record says it asks Chad: Waiting for you, with no step, however recent its record.
    const asking = outsideSession('claude', '00000000-0000-4000-8000-0000000000b4', { lastTurn: 'in_progress' })
    inProgress(asking, 1_000, true)
    const a = await sessionThread(deps, { type: 'outside', id: asking })
    expect(a.status).toEqual({ text: 'Waiting for you', tone: 'tertiary' })
    expect(a).not.toHaveProperty('step')
  })

  it("carries an outside session's step from its record while its last turn runs, and none once it ended", async () => {
    const id = outsideSession('claude', '00000000-0000-4000-8000-0000000000b1', { lastTurn: 'in_progress', quietMs: 1_000 })
    const step = { tool: { name: 'Bash', summary: 'pnpm test' }, text: null, startedAt: new Date(NOW - 60_000).toISOString(), thought: 'Running the tests' }
    setTrackedRecord(db, id, { lastTurn: 'in_progress', recordActivityAt: NOW - 1_000, awaitingUser: false, jobsText: null, stepText: stepText(step), sig: 's2' })
    expect(await sessionThread(deps, { type: 'outside', id })).toMatchObject({ step, answerComplete: false })
    expect(outsideRows(db, root, deps.sources).find((r) => r.id === id)?.step).toEqual(step)
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW, awaitingUser: false, jobsText: null, stepText: null, sig: 's3' })
    const ref = '00000000-0000-4000-8000-0000000000b1'
    const answer = (at: number): Thread => ({
      items: [{ kind: 'assistant', id: 'a', text: 'I can review the launch plan.', at: new Date(at).toISOString() }],
    })
    setThread(ref, answer(NOW))
    const ended = await sessionThread(deps, { type: 'outside', id })
    expect(ended).not.toHaveProperty('step')
    expect(ended.answerComplete).toBe(true)
    expect(ended.unseenOutside?.at).toBe(NOW)
    setThread(ref, { items: [...THREAD.items, ...answer(NOW + 1_000).items] })
    expect((await sessionThread(deps, { type: 'outside', id })).answerComplete).toBe(false)
  })

  describe('a queued message', () => {
    /** A message the CLI queued `afterMs` after now (its record line's time), with this text. */
    const waitingAt = (text: string, afterMs = 1_000): WaitingMessage => ({ id: 'q1', text, at: new Date(Date.now() + afterMs).toISOString() })
    /** A record whose queue still holds `waiting`; the fake parser reads a `{ waiting }` line as the queue. */
    const setQueued = (ref: string, waiting: WaitingMessage) =>
      writeFileSync(recordOf(ref), [...THREAD.items, { waiting: [waiting] }].map((i) => JSON.stringify(i)).join('\n') + '\n')

    it('matches a queued Claude reply carrying an update without displaying the provider suffix', async () => {
      const run = await startSession(deps, valid())
      await sup.continueRun(run.id, msg('Review the file'))
      const waiting = waitingAt('Review the file')
      setQueued(run.nativeRef!, { ...waiting, text: waiting.text + '\n\n' + CAPABILITY_NOTICE })
      expect((await sessionThread(deps, { type: 'run', id: run.id })).queued).toEqual([waiting])
    })

    it("shows on a run Orbit sent it into while Orbit's turn runs, and not once nothing can take it", async () => {
      const run = await startSession(deps, valid())
      await sup.continueRun(run.id, msg('Also check logout'))
      const waiting = waitingAt('Also check logout')
      setQueued(run.nativeRef!, waiting)
      const t = await sessionThread(deps, { type: 'run', id: run.id })
      expect(t.queued).toEqual([waiting])
      expect(t.thread).toEqual(THREAD)
      db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(run.id)
      expect((await sessionThread(deps, { type: 'run', id: run.id })).queued).toEqual([])
    })

    it("shows the PDFs a message sent into Orbit's run carried, and none for text that only quotes a PDF line", async () => {
      const run = await startSession(deps, valid())
      const pdfPath = '/orbit/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.pdf'
      await sup.continueRun(run.id, { text: 'Read this', images: [{ path: pdfPath, mediaType: 'application/pdf', name: 'Q3 report.pdf' }] })
      // The run took the PDF as a document: the CLI queues the words alone.
      setQueued(run.nativeRef!, waitingAt('Read this'))
      expect((await sessionThread(deps, { type: 'run', id: run.id })).queued).toEqual([{ ...waitingAt('Read this'), at: expect.any(String), files: ['Q3 report.pdf'] }])
      // Text that ends with a PDF line, sent with no PDF: it stays as typed, no file.
      const quoting = `See this:\n\nAttached PDF "x.pdf": ${pdfPath}`
      await sup.continueRun(run.id, msg(quoting))
      const waiting = waitingAt(quoting)
      setQueued(run.nativeRef!, waiting)
      expect((await sessionThread(deps, { type: 'run', id: run.id })).queued).toEqual([waiting])
      // Sent with a PDF into the run, a quoted PDF line in its text is still its text: only an inbox post's lines come off.
      const alsoQuoting = `And this:\n\nAttached PDF "old.pdf": ${pdfPath}`
      await sup.continueRun(run.id, { text: alsoQuoting, images: [{ path: pdfPath, mediaType: 'application/pdf', name: 'new.pdf' }] })
      const withPdf = waitingAt(alsoQuoting, 2_000)
      setQueued(run.nativeRef!, withPdf)
      expect((await sessionThread(deps, { type: 'run', id: run.id })).queued).toEqual([{ ...withPdf, files: ['new.pdf'] }])
    })

    it("shows a message to Orbit's run that carried a file by path without the block after its words, the file by name", async () => {
      const run = await startSession(deps, valid())
      const csvPath = '/orbit/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.csv'
      await sup.continueRun(run.id, { text: 'Sum the totals', images: [{ path: csvPath, mediaType: 'text/csv', name: 'q3.csv' }] })
      // The CLI queues the words with the line Orbit put after them.
      const waiting = waitingAt(`Sum the totals\n\nAttached file "q3.csv": ${csvPath}`)
      setQueued(run.nativeRef!, waiting)
      expect((await sessionThread(deps, { type: 'run', id: run.id })).queued).toEqual([{ ...waiting, text: 'Sum the totals', files: ['q3.csv'] }])
    })

    it('matches each queued message to its own send, so two with the same words keep their own PDFs', async () => {
      const run = await startSession(deps, valid())
      const pdf = (name: string) => ({ path: `/orbit/attachments/${name}`, mediaType: 'application/pdf' as const, name })
      await sup.continueRun(run.id, { text: 'Review this', images: [pdf('a.pdf')] })
      await sup.continueRun(run.id, { text: 'Review this', images: [pdf('b.pdf')] })
      const first = { ...waitingAt('Review this'), id: 'q1' }
      const second = { ...waitingAt('Review this', 1_500), id: 'q2' }
      writeFileSync(recordOf(run.nativeRef!), [...THREAD.items, { waiting: [first, second] }].map((i) => JSON.stringify(i)).join('\n') + '\n')
      // In queue order: the first queued is the first sent.
      expect((await sessionThread(deps, { type: 'run', id: run.id })).queued.map((q) => q.files)).toEqual([['a.pdf'], ['b.pdf']])
    })

    it('never shows a waiting message Orbit did not send into that session, even with the same text sent elsewhere', async () => {
      const other = await startSession(deps, valid())
      await sup.continueRun(other.id, msg('Also check logout'))
      const run = await startSession(deps, valid())
      setQueued(run.nativeRef!, waitingAt('Also check logout'))
      const t = await sessionThread(deps, { type: 'run', id: run.id })
      expect(t.queued).toEqual([])
      expect(t.thread).toEqual(THREAD)
    })

    it("never shows one queued long after Orbit sent its text: an older message's twin is not this one", async () => {
      const run = await startSession(deps, valid())
      await sup.continueRun(run.id, msg('yes'))
      setQueued(run.nativeRef!, waitingAt('yes', QUEUED_AFTER_SEND_MS + 60_000))
      expect((await sessionThread(deps, { type: 'run', id: run.id })).queued).toEqual([])
    })

    it('shows on an outside Claude session Orbit posted it into while a live process holds it, and not once none does', async () => {
      const ref = '00000000-0000-4000-8000-0000000000b1'
      // The inbox gets a reply with images as its text and their paths, so that is what the CLI queues.
      const posted = { text: 'Also check logout', images: [{ path: '/orbit/attachments/a.png', mediaType: 'image/png' as const }] }
      const waiting = waitingAt('Also check logout\n\nAttached image: /orbit/attachments/a.png')
      setQueued(ref, waiting)
      const id = outsideSession('claude', ref, { lastTurn: 'in_progress', quietMs: 1_000 })
      asDesktop(ref, { running: true })
      const deliveries = new LiveDeliveries(() => {})
      const withDeliveries = { ...deps, deliveries }
      expect((await sessionThread(withDeliveries, { type: 'outside', id })).queued).toEqual([])
      live.deliver.mockResolvedValueOnce({ seen: new Promise(() => {}) })
      live.runningNow.mockResolvedValue(true)
      await replyToSession(withDeliveries, { type: 'outside', id }, posted)
      expect((await sessionThread(withDeliveries, { type: 'outside', id })).queued).toEqual([waiting])
      asDesktop(ref, { running: false })
      expect((await sessionThread(withDeliveries, { type: 'outside', id })).queued).toEqual([])
    })

    it('shows a queued reply carrying PDFs without their lines, its PDFs by name, matched on the text as posted', async () => {
      const ref = '00000000-0000-4000-8000-0000000000b2'
      const pdfPath = '/orbit/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.pdf'
      const posted = { text: 'Read this', images: [{ path: pdfPath, mediaType: 'application/pdf' as const, name: 'Q3 report.pdf' }] }
      const waiting = waitingAt(`Read this\n\nAttached file "Q3 report.pdf": ${pdfPath}`)
      setQueued(ref, waiting)
      const id = outsideSession('claude', ref, { lastTurn: 'in_progress', quietMs: 1_000 })
      asDesktop(ref, { running: true })
      const withDeliveries = { ...deps, deliveries: new LiveDeliveries(() => {}) }
      live.deliver.mockResolvedValueOnce({ seen: new Promise(() => {}) })
      live.runningNow.mockResolvedValue(true)
      await replyToSession(withDeliveries, { type: 'outside', id }, posted)
      expect((await sessionThread(withDeliveries, { type: 'outside', id })).queued).toEqual([{ ...waiting, text: 'Read this', files: ['Q3 report.pdf'] }])
    })

    it("hides one still waiting once the live process's turn has ended: the CLI took or dropped it", async () => {
      const ref = '00000000-0000-4000-8000-0000000000b2'
      const waiting = waitingAt('Also check logout')
      setQueued(ref, waiting)
      const id = outsideSession('claude', ref, { lastTurn: 'completed', quietMs: 1_000 })
      asDesktop(ref, { running: true })
      const deliveries = new LiveDeliveries(() => {})
      deliveries.track(sessionKey({ type: 'outside', id }), new Promise(() => {}), msg('Also check logout'))
      const t = await sessionThread({ ...deps, deliveries }, { type: 'outside', id })
      expect(t.queued).toEqual([])
      expect(t.thread).toEqual(THREAD)
    })
  })

  it('fills a delayed first reply only for its own turn and yields to the native record without duplicating it', async () => {
    const run = await startSession(deps, valid())
    const ref = { type: 'run', id: run.id } as const
    const native = getRun(db, run.id)!.nativeRef!
    const reply = { type: 'message', role: 'assistant', text: 'Ready', final: true } as const
    claude.emit(run.id, { ...reply, historical: true })
    expect((await sessionThread(deps, ref)).thread?.items).toEqual([])
    const question = { kind: 'user', id: 'u', text: valid().text, at: new Date().toISOString() } as const
    claude.emit(run.id, reply)
    const view = await sessionThread(deps, ref)
    expect(view.thread?.items).toMatchObject([{ kind: 'user', text: valid().text }, { kind: 'assistant', text: 'Ready' }])
    claude.emit(run.id, { type: 'turn.completed' })
    for (const earlier of [{ ...question, text: 'Different' }, { ...question, at: new Date(0).toISOString() }]) {
      setThread(native, { items: [earlier] })
      expect((await sessionThread(deps, ref)).thread?.items).toEqual([earlier])
    }
    setThread(native, { items: [question] })
    const partial = await sessionThread(deps, ref)
    expect(partial.thread?.items).toMatchObject([question, { kind: 'assistant', text: 'Ready' }])
    expect(partial.answerComplete).toBe(false)
    const tools = { kind: 'tools', id: 'tools', calls: [{ name: 'Read', summary: 'sample' }] } satisfies ThreadItem
    setThread(native, { items: [question, tools] })
    expect((await sessionThread(deps, ref)).thread?.items).toMatchObject([question, tools, { kind: 'assistant', text: 'Ready' }])
    const answer = { kind: 'assistant', id: 'provider-answer', text: 'Ready', at: question.at } as const
    setThread(native, { items: [question, tools, answer] })
    const final = await sessionThread(deps, ref)
    expect(final.thread?.items).toEqual([question, tools, answer])
    expect(final.answerComplete).toBe(true)
    await sup.continueRun(run.id, msg('Another question'))
    setThread(native, { items: [question] })
    expect((await sessionThread(deps, ref)).thread?.items).toEqual([question])
  })

  it('an active run with no record yet has an empty thread; a failed one with none shows what was sent and why it failed', async () => {
    const run = await startSession(deps, valid())
    expect((await sessionThread(deps, { type: 'run', id: run.id })).thread).toEqual({ items: [] })
    appendEvent(db, run.id, { type: 'run.failed', message: 'the keeper of run did not answer within 15000 ms' })
    appendEvent(db, run.id, { type: 'message', role: 'user', text: 'continue', final: true })
    appendEvent(db, run.id, { type: 'run.failed', message: 'No conversation found' })
    // A second apart, as they happen: the failures read where they happened among what was sent.
    db.prepare('UPDATE events SET at = 1000000 + seq * 1000 WHERE run_id = ?').run(run.id)
    db.prepare("UPDATE runs SET status = 'failed', error = 'No conversation found' WHERE id = ?").run(run.id)
    const t = await sessionThread(deps, { type: 'run', id: run.id })
    expect(t.thread?.items.map((i) => [i.kind, 'text' in i ? i.text : null])).toEqual([
      ['user', valid().text],
      ['notice', 'the keeper of run did not answer within 15000 ms'],
      ['user', 'continue'],
    ])
    // The last failure is the run's error, which the view shows at the thread's end; it is not repeated as a notice.
    expect(t.run?.error).toBe('No conversation found')
    expect(t.status).toEqual({ text: 'Failed', tone: 'system-destructive' })
  })

  it('a failed run whose record exists but cannot be read, or that had output, stays unreadable rather than showing only its log', async () => {
    const run = await startSession(deps, valid())
    appendEvent(db, run.id, { type: 'run.failed', message: 'boom' })
    db.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").run(run.id)
    writeFileSync(recordOf(getRun(db, run.id)!.nativeRef!), 'not json\n')
    expect((await sessionThread(deps, { type: 'run', id: run.id })).thread).toBeNull()

    const answered = await startSession(deps, valid())
    db.prepare("UPDATE runs SET status = 'failed', has_output = 1 WHERE id = ?").run(answered.id)
    expect((await sessionThread(deps, { type: 'run', id: answered.id })).thread).toBeNull()
  })

  it('an observed filed outside run is blocked for the continueBlock reasons; a filed outside ref shows its run', async () => {
    const ref = '019a0000-0000-7000-8000-0000000000a7'
    const id = outsideSession('codex', ref)
    codex.history.set(ref, { turns: [{ userText: 'x', status: 'in_progress', assistantFinal: null, startedAt: null, endedAt: null }], lastActivityAt: new Date(NOW).toISOString() })
    const run = await fileOutsideSession(db, id, { readHistory: (p, r) => sup.readHistory(p, r) })
    const t = await sessionThread(deps, { type: 'outside', id })
    expect(t.ref).toEqual({ type: 'run', id: run.id })
    expect(t.reply).toEqual({ mode: 'blocked', message: 'Still working in the Codex app' })
  })

  it('carries the task list its record left, with whether its turn is still open; none when it made none', async () => {
    const ref = '00000000-0000-4000-8000-0000000000b1'
    setThread(ref, THREAD, STEPS)
    const done = outsideSession('claude', ref)
    expect((await sessionThread(deps, { type: 'outside', id: done })).tasks).toEqual({ steps: STEPS, turnOpen: false, jobs: [] })
    const workingRef = '00000000-0000-4000-8000-0000000000b2'
    setThread(workingRef, THREAD, STEPS)
    const working = outsideSession('claude', workingRef, { lastTurn: 'in_progress' })
    expect((await sessionThread(deps, { type: 'outside', id: working })).tasks?.turnOpen).toBe(true)
    const plainRef = '00000000-0000-4000-8000-0000000000b3'
    setThread(plainRef)
    expect((await sessionThread(deps, { type: 'outside', id: outsideSession('claude', plainRef) })).tasks).toBeNull()
  })

  it('carries the background jobs its record showed beside the turn, as facts (the view decides what shows)', async () => {
    const ref = '00000000-0000-4000-8000-0000000000b4'
    setThread(ref, THREAD, STEPS)
    const jobs: BackgroundJob[] = [
      { id: 'b1', kind: 'shell', name: 'Run the suite', startedAt: '2026-11-30T10:00:00.000Z', activity: null },
      { id: 'a1', kind: 'agent', name: 'Review', startedAt: null, activity: { tool: { name: 'Read', summary: 'a.ts' }, text: null, at: '2026-11-30T10:01:00.000Z' } },
    ]
    const id = outsideSession('claude', ref, { startedIn: 'terminal', jobs })
    expect((await sessionThread(deps, { type: 'outside', id })).tasks).toEqual({ steps: STEPS, turnOpen: false, jobs })
    // A session that made no task list but runs jobs carries them alone.
    const plain = '00000000-0000-4000-8000-0000000000b5'
    setThread(plain, THREAD)
    const bare = outsideSession('claude', plain, { startedIn: 'terminal', jobs: [jobs[0]!] })
    expect((await sessionThread(deps, { type: 'outside', id: bare })).tasks).toEqual({ steps: [], turnOpen: false, jobs: [jobs[0]] })
  })

  it('a run carries its task list, open while the run is active', async () => {
    const run = await startSession(deps, valid())
    setThread(run.nativeRef!, THREAD, STEPS)
    expect((await sessionThread(deps, { type: 'run', id: run.id })).tasks).toEqual({ steps: STEPS, turnOpen: true, jobs: [] })
    db.prepare("UPDATE runs SET status = 'completed' WHERE id = ?").run(run.id)
    expect((await sessionThread(deps, { type: 'run', id: run.id })).tasks?.turnOpen).toBe(false)
  })

  it('rejects an unknown session', async () => {
    await expect(sessionThread(deps, { type: 'run', id: 'nope' })).rejects.toThrow('Unknown run nope')
    await expect(sessionThread(deps, { type: 'outside', id: 'nope' })).rejects.toThrow('Unknown outside session nope')
  })
})

describe('replyToSession', () => {
  it('continues a run', async () => {
    const run = await startSession(deps, valid())
    expect(await replyToSession(deps, { type: 'run', id: run.id }, msg('More'))).toEqual({ type: 'run', id: run.id })
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['More'])
  })

  it('continues a Claude desktop session in place when no live process holds it', async () => {
    const ref = '00000000-0000-4000-8000-0000000000b1'
    finished(ref)
    const id = outsideSession('claude', ref)
    asDesktop(ref, { running: true })
    const next = await replyToSession(deps, { type: 'outside', id }, msg('Follow up'))
    // Read fresh at send: the stored "running" was stale, and the fresh answer is stored.
    expect(live.runningNow).toHaveBeenCalledWith(ref, DESKTOP_ID)
    expect(live.deliver).not.toHaveBeenCalled()
    expect(getExternalSession(db, id)).toMatchObject({ processRunning: false, state: 'filed', runId: next.id })
    expect(getRun(db, next.id)).toMatchObject({ provider: 'claude', origin: 'external', nativeRef: ref })
    // The same session record: resumed, never forked, nothing new started.
    expect(claude.callsOf('resume')[0]!.cfg).toMatchObject({ nativeRef: ref })
    expect(claude.callsOf('resume')[0]!.cfg.forkFrom).toBeUndefined()
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['Follow up'])
    expect(claude.callsOf('start')).toEqual([])
  })

  it('delivers into a live Claude session instead of resuming beside it, desktop or terminal', async () => {
    for (const [n, where] of [['b2', 'claude'], ['c2', 'terminal']] as const) {
      const ref = `00000000-0000-4000-8000-0000000000${n}`
      finished(ref)
      // Mid-turn and just active: the live process queues the message itself, so nothing holds it.
      const id = outsideSession('claude', ref, { startedIn: where, lastTurn: 'in_progress', quietMs: 1_000 })
      live.runningNow.mockResolvedValueOnce(true)
      expect(await replyToSession(deps, { type: 'outside', id }, msg(`Hello ${where}`))).toEqual({ type: 'outside', id })
      expect(live.deliver).toHaveBeenLastCalledWith(ref, msg(`Hello ${where}`))
      expect(getExternalSession(db, id)).toMatchObject({ state: 'new', processRunning: true })
    }
    expect(claude.calls).toEqual([])
    expect(db.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 0 })
  })

  it("a filed run's reply into a live process it did not launch is not checked against its saved extra folders; resumed in Orbit, it is", async () => {
    const ref = '00000000-0000-4000-8000-0000000000b7'
    setThread(ref)
    const run = await fileOutsideSession(db, outsideSession('claude', ref), { readHistory: async () => null })
    db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(run.id)
    // A folder saved for it since removed from the disk: Orbit's folders do not apply to a process it did not launch.
    setRunExtraFolders(db, run.id, [join(root, 'gone')])
    asDesktop(ref, { running: true })
    live.runningNow.mockResolvedValue(true)
    expect(await replyToSession(deps, { type: 'run', id: run.id }, msg('Hello'))).toEqual({ type: 'run', id: run.id })
    expect(live.deliver).toHaveBeenLastCalledWith(ref, msg('Hello'))
    expect(claude.calls).toEqual([])
    // With no live process the reply resumes in Orbit, where the gone folder refuses it.
    asDesktop(ref, { running: false })
    live.runningNow.mockResolvedValue(false)
    await expect(replyToSession(deps, { type: 'run', id: run.id }, msg('Again'))).rejects.toThrow(`Extra folder ${join(root, 'gone')} is gone: remove it to send`)
    expect(claude.calls).toEqual([])
  })

  it('a delivery refused before posting is refused with where to reply, writing nothing', async () => {
    const ref = '00000000-0000-4000-8000-0000000000b4'
    const id = outsideSession('claude', ref)
    asDesktop(ref)
    live.runningNow.mockResolvedValue(true)
    live.deliver.mockRejectedValue(new Error('the inbox did not take it: ECONNREFUSED'))
    await expect(replyToSession(deps, { type: 'outside', id }, msg('Hello'))).rejects.toThrow(openThere('claude'))
    const term = outsideSession('claude', '00000000-0000-4000-8000-0000000000c4', { startedIn: 'terminal' })
    await expect(replyToSession(deps, { type: 'outside', id: term }, msg('Hello'))).rejects.toThrow('Reply in its terminal: this session is open there')
    expect(claude.calls).toEqual([])
  })

  it('a posted reply is sent: the view notes it is waiting, then warns without a resend if it never shows', async () => {
    const ref = '00000000-0000-4000-8000-0000000000b5'
    const id = outsideSession('claude', ref)
    asDesktop(ref, { running: true })
    const events: ChangeEvent[] = []
    let show: (shown: boolean) => void = () => {}
    const withDeliveries = { ...deps, deliveries: new LiveDeliveries((e) => events.push(e)) }
    live.runningNow.mockResolvedValue(true)
    live.deliver.mockResolvedValue({ seen: new Promise<boolean>((r) => (show = r)) })
    // Sent once posted: the reply resolves (the composer clears) before the record shows it.
    expect(await replyToSession(withDeliveries, { type: 'outside', id }, msg('Hello'))).toEqual({ type: 'outside', id })
    expect((await sessionThread(withDeliveries, { type: 'outside', id })).reply).toEqual({
      mode: 'continue', message: SENT_WAITING, unconfirmedLiveReply: true,
    })
    show(false)
    await vi.waitFor(() => expect(events).toContainEqual({ kind: 'thread', key: `outside:${id}` }))
    expect((await sessionThread(withDeliveries, { type: 'outside', id })).reply).toEqual({
      mode: 'continue', message: SENT_UNSEEN, unconfirmedLiveReply: true,
    })
    // A delayed transcript can advance even though the confirmation wait already ended.
    const posted = withDeliveries.deliveries.sentTo(`outside:${id}`).at(-1)!.at
    const answer = (at: number) => setThread(ref, { items: [
      { kind: 'assistant', id: String(at), text: 'I can review the checklist.', at: new Date(at).toISOString() },
    ] })
    answer(posted - 1)
    expect((await sessionThread(withDeliveries, { type: 'outside', id })).reply).toMatchObject({ unconfirmedLiveReply: true })
    answer(posted + 1)
    expect((await sessionThread(withDeliveries, { type: 'outside', id })).reply).toEqual({ mode: 'continue', message: SENT_UNSEEN })
    // A later reply that shows clears the warning.
    live.deliver.mockResolvedValue(true)
    await replyToSession(withDeliveries, { type: 'outside', id }, msg('Again'))
    await vi.waitFor(() => expect(events.filter((e) => e.kind === 'thread')).toHaveLength(2))
    expect((await sessionThread(withDeliveries, { type: 'outside', id })).reply).toEqual({ mode: 'continue', message: liveNote('claude') })
  })

  it('refuses a Claude session when Orbit cannot tell whether a live process holds it', async () => {
    const ref = '00000000-0000-4000-8000-0000000000b3'
    finished(ref)
    const id = outsideSession('claude', ref)
    asDesktop(ref)
    live.runningNow.mockResolvedValue(null)
    await expect(replyToSession(deps, { type: 'outside', id }, msg('Hello'))).rejects.toThrow(LIVENESS_UNKNOWN)
    const { live: _, ...blind } = deps
    await expect(replyToSession(blind, { type: 'outside', id }, msg('Hello'))).rejects.toThrow(LIVENESS_UNKNOWN)
    expect(claude.calls).toEqual([])
    expect(live.deliver).not.toHaveBeenCalled()
  })

  it('a filed Claude session shown as its run takes a reply into its live process, unless Orbit runs a turn in it', async () => {
    const ref = '00000000-0000-4000-8000-0000000000bf'
    finished(ref)
    const id = outsideSession('claude', ref)
    asDesktop(ref)
    const { id: runId } = await replyToSession(deps, { type: 'outside', id }, msg('First'))
    claude.emit(runId, { type: 'turn.completed' })
    await vi.waitFor(() => expect(getRun(db, runId)?.status).toBe('idle'))
    // Only Orbit's own idle process holds it (the registry never counts Orbit's children): the reply goes to it.
    expect(await replyToSession(deps, { type: 'run', id: runId }, msg('Between'))).toEqual({ type: 'run', id: runId })
    expect(live.deliver).not.toHaveBeenCalled()
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['First', 'Between'])
    claude.emit(runId, { type: 'turn.completed' })
    await vi.waitFor(() => expect(getRun(db, runId)?.status).toBe('idle'))
    // Chad opened it in Claude again while Orbit's idle process still holds it: the reply goes to Claude's process,
    // never to Orbit's beside it.
    expect(claude.live.has(runId)).toBe(true)
    live.runningNow.mockResolvedValue(true)
    expect(await replyToSession(deps, { type: 'run', id: runId }, msg('Second'))).toEqual({ type: 'run', id: runId })
    expect(live.deliver).toHaveBeenLastCalledWith(ref, msg('Second'))
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['First', 'Between'])
    expect((await sessionThread(deps, { type: 'run', id: runId })).reply).toEqual({ mode: 'continue', message: liveNote('claude') })
    // While Orbit runs a turn in it, the supervisor owns the process: no liveness read, no delivery.
    db.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(runId)
    live.runningNow.mockClear()
    expect((await sessionThread(deps, { type: 'run', id: runId })).reply.message).not.toBe(liveNote('claude'))
    db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(runId)
    // Closed there: the run continues in place.
    live.runningNow.mockResolvedValue(false)
    await replyToSession(deps, { type: 'run', id: runId }, msg('Third'))
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['First', 'Between', 'Third'])
  })

  it('a run Orbit started, continued in Claude and held live there, takes a reply into that process', async () => {
    const run = await sup.startRun('claude', msg('Placeholder ask'), { folder })
    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(getRun(db, run.id)?.status).toBe('idle'))
    const ref = getRun(db, run.id)!.nativeRef!
    // Its session got its row when it got its native ref.
    expect(trackOrbitSession(db, run.id)).toBe(false)
    // Not known whether anything holds it: Orbit's own session is Orbit's to write.
    live.runningNow.mockResolvedValue(null)
    claude.live.delete(run.id)
    await replyToSession(deps, { type: 'run', id: run.id }, msg('Still mine'))
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['Still mine'])
    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(getRun(db, run.id)?.status).toBe('idle'))
    // Continued in Claude, which holds it live now.
    claude.live.delete(run.id)
    expect(markContinuedElsewhere(db, run.id, NOW, 'claude')).toBe(true)
    live.runningNow.mockResolvedValue(true)
    expect(await replyToSession(deps, { type: 'run', id: run.id }, msg('Over there'))).toEqual({ type: 'run', id: run.id })
    expect(live.deliver).toHaveBeenLastCalledWith(ref, msg('Over there'))
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['Still mine'])
  })

  it('a reply Orbit continues leaves the holder unknown, so the jobs its next turn starts show in background', async () => {
    const run = await sup.startRun('claude', msg('Placeholder ask'), { folder })
    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(getRun(db, run.id)?.status).toBe('idle'))
    await replyToSession(deps, { type: 'run', id: run.id }, msg('Start two agents'))
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['Start two agents'])
    expect(db.prepare('SELECT desktop_running FROM external_sessions WHERE run_id = ?').get(run.id)).toEqual({ desktop_running: null })
    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(getRun(db, run.id)?.status).toBe('idle'))
    // The record shows the two agents its turn started, still running.
    setOwnRecord(db, run.id, { lastTurn: 'completed', recordActivityAt: Date.now(), jobsText: jobsText(fakeJobs(2)) })
    expect(getRun(db, run.id)!.outside!.jobs).toHaveLength(2)
    expect(runState(getRun(db, run.id)!, Date.now()).text).toBe('Working in background')
    // A registry reading of "gone" says nothing of Orbit's own process: the jobs still show.
    db.prepare('UPDATE external_sessions SET desktop_running = 0 WHERE run_id = ?').run(run.id)
    expect(getRun(db, run.id)!.outside!.jobs).toHaveLength(2)
  })

  it("a driven run's in-progress turn reads open in the thread view only while its record is fresh", async () => {
    const run = await sup.startRun('claude', msg('Placeholder ask'), { folder })
    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(getRun(db, run.id)?.status).toBe('idle'))
    setThread(getRun(db, run.id)!.nativeRef!, THREAD, STEPS)
    // Left open by a crash two hours ago.
    setOwnRecord(db, run.id, { lastTurn: 'in_progress', recordActivityAt: NOW - 2 * 3_600_000, jobsText: null })
    expect((await sessionThread(deps, { type: 'run', id: run.id })).tasks).toMatchObject({ turnOpen: false })
    setOwnRecord(db, run.id, { lastTurn: 'in_progress', recordActivityAt: NOW - 1_000, jobsText: null })
    expect((await sessionThread(deps, { type: 'run', id: run.id })).tasks).toMatchObject({ turnOpen: true })
  })

  it('a session continued elsewhere keeps where a filed outside session started; a run Orbit started takes the latest place', async () => {
    const ref = '00000000-0000-4000-8000-0000000000c7'
    finished(ref)
    const id = outsideSession('claude', ref, { startedIn: 'terminal' })
    const { id: filedRun } = await replyToSession(deps, { type: 'outside', id }, msg('Continue here'))
    expect(markContinuedElsewhere(db, filedRun, NOW, 'claude')).toBe(true)
    expect(getRun(db, filedRun)!.outside).toMatchObject({ startedIn: 'terminal', driven: false })
    const own = await sup.startRun('claude', msg('Placeholder ask'), { folder })
    claude.emit(own.id, { type: 'turn.completed' })
    expect(markContinuedElsewhere(db, own.id, NOW, 'terminal')).toBe(true)
    expect(getRun(db, own.id)!.outside).toMatchObject({ startedIn: 'terminal', driven: false })
  })

  it('continues a Codex thread in place: files it and takes it over', async () => {
    const ref = '019a0000-0000-7000-8000-0000000000b3'
    codex.history.set(ref, { turns: [{ userText: 'x', status: 'completed', assistantFinal: 'y', startedAt: null, endedAt: '2026-11-30T10:00:00.000Z' }], lastActivityAt: '2026-11-30T10:00:00.000Z' })
    const id = outsideSession('codex', ref)
    const next = await replyToSession(deps, { type: 'outside', id }, msg('Continue'))
    const run = getRun(db, next.id)!
    expect(run).toMatchObject({ origin: 'external', nativeRef: ref })
    expect(codex.callsOf('resume')[0]!.cfg.nativeRef).toBe(ref)
    expect(codex.callsOf('send').map((c) => c.text)).toEqual(['Continue'])
    expect(claude.callsOf('start')).toEqual([])
  })

  it('a terminal Claude session continues in place too', async () => {
    const ref = '00000000-0000-4000-8000-0000000000b4'
    claude.history.set(ref, { turns: [{ userText: 'x', status: 'completed', assistantFinal: 'y', startedAt: null, endedAt: '2026-11-30T10:00:00.000Z' }], lastActivityAt: '2026-11-30T10:00:00.000Z' })
    const id = outsideSession('claude', ref, { startedIn: 'terminal' })
    await replyToSession(deps, { type: 'outside', id }, msg('Continue'))
    expect(claude.callsOf('resume')[0]!.cfg).toMatchObject({ nativeRef: ref })
    expect(claude.callsOf('resume')[0]!.cfg.forkFrom).toBeUndefined()
    expect(claude.callsOf('start')).toEqual([])
  })

  it('maps the Codex writer lock to opening the Codex app', async () => {
    const ref = '019a0000-0000-7000-8000-0000000000b5'
    codex.history.set(ref, { turns: [{ userText: 'x', status: 'completed', assistantFinal: 'y', startedAt: null, endedAt: '2026-11-30T10:00:00.000Z' }], lastActivityAt: '2026-11-30T10:00:00.000Z' })
    codex.sendError = new WriterHeldError(`thread ${ref} already has an active writer`)
    codex.beforeResume = ({ runId }) => sup.setFast(runId, true)
    const id = outsideSession('codex', ref)
    await expect(replyToSession(deps, { type: 'outside', id }, msg('Continue'))).rejects.toThrow(CODEX_WRITER_HELD)
    // Nothing reached the thread: the run is not failed, and the session is observed again (not driven).
    const runId = (db.prepare('SELECT run_id, driven_at FROM external_sessions WHERE id = ?').get(id) as { run_id: string; driven_at: number | null })
    expect(runId.driven_at).toBeNull()
    expect(getRun(db, runId.run_id)).toMatchObject({ status: 'idle', error: null, fast: false, fastKnown: false })
  })

  it('queues a reply on a Codex thread the Codex app holds, for the app to run, never resuming beside it', async () => {
    const ref = '019a0000-0000-7000-8000-0000000000c5'
    codex.history.set(ref, { turns: [{ userText: 'x', status: 'completed', assistantFinal: 'y', startedAt: null, endedAt: '2026-11-30T10:00:00.000Z' }], lastActivityAt: '2026-11-30T10:00:00.000Z' })
    codex.sendError = new WriterHeldError(`thread ${ref} already has an active writer`)
    const id = outsideSession('codex', ref)
    const codexQueue = vi.fn(async () => {})
    const next = await replyToSession({ ...deps, codexQueue }, { type: 'outside', id }, msg('Continue'))
    expect(codexQueue).toHaveBeenCalledWith(ref, msg('Continue'))
    // Filed and still observed: the app owns the thread, and its turn shows through the record.
    const row = db.prepare('SELECT run_id, driven_at FROM external_sessions WHERE id = ?').get(id) as { run_id: string; driven_at: number | null }
    expect(next).toEqual({ type: 'run', id: row.run_id })
    expect(row.driven_at).toBeNull()
    expect(getRun(db, row.run_id)).toMatchObject({ status: 'idle', error: null })
  })

  it('falls back to opening the Codex app when the queue is missing or refuses', async () => {
    const ref = '019a0000-0000-7000-8000-0000000000c6'
    codex.history.set(ref, { turns: [{ userText: 'x', status: 'completed', assistantFinal: 'y', startedAt: null, endedAt: '2026-11-30T10:00:00.000Z' }], lastActivityAt: '2026-11-30T10:00:00.000Z' })
    codex.sendError = new WriterHeldError(`thread ${ref} already has an active writer`)
    const id = outsideSession('codex', ref)
    const missing = vi.fn(async () => { throw new QueueUnavailableError('Method not found') })
    await expect(replyToSession({ ...deps, codexQueue: missing }, { type: 'outside', id }, msg('Continue'))).rejects.toThrow(CODEX_WRITER_HELD)
    const refused = vi.fn(async () => { throw new Error('ephemeral thread does not support queued submissions') })
    await expect(replyToSession({ ...deps, codexQueue: refused }, { type: 'outside', id }, msg('Again'))).rejects.toThrow(CODEX_WRITER_HELD)
  })

  /** Deps with a held-replies owner that records what it broadcasts. */
  const holding = (base: SessionsDeps = deps) => {
    const events: ChangeEvent[] = []
    const held = new HeldReplies((e) => events.push(e), { checkMs: 60_000 })
    const withHeld = { ...base, held }
    held.bind(withHeld)
    return { deps: withHeld, held, events }
  }

  it('uses the same rollout for Codex completion and distinguishes idle from active shared terminals', async () => {
    const ref = '019a0000-0000-7000-8000-0000000000bc'
    const id = outsideSession('codex', ref, { startedIn: 'terminal', quietMs: 0 })
    const target = { type: 'outside' as const, id }
    const state = vi.fn().mockResolvedValue('idle')
    const sources = deps.sources.map((s) => s.provider === 'codex' ? { ...s, parseThread: parseCodexThread } : s)
    const shared = { ...deps, sources, codexTerminal: { send: vi.fn(), state, socket: vi.fn() } }
    const event = (type: string) => ({ type: 'event_msg', payload: { type } })
    const answer = { type: 'response_item', timestamp: new Date(NOW + 620).toISOString(),
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'I can review the release notes.' }] } }
    const lines = [event('task_started'), answer, event('task_complete')]
    const write = () => writeFileSync(recordOf(ref), lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
    write()
    expect(await sessionThread(shared, target)).toMatchObject({ codexTerminal: 'external', answerComplete: true })
    state.mockResolvedValueOnce('active')
    expect((await sessionThread(shared, target)).answerComplete).toBe(false)
    lines.push(event('task_started'), answer)
    write()
    expect((await sessionThread(shared, target)).answerComplete).toBe(false)
    lines.push(event('turn_aborted'))
    write()
    expect((await sessionThread(shared, target)).answerComplete).toBe(false)
  })

  it('replies natively to a live Codex CLI during the quiet period, and never takes over on disconnect', async () => {
    const ref = '019a0000-0000-7000-8000-0000000000bc'
    const id = outsideSession('codex', ref, { startedIn: 'terminal', quietMs: 0, lastTurn: 'in_progress' })
    const target = { type: 'outside' as const, id }
    const send = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false)
    const state = vi.fn().mockResolvedValueOnce('active').mockResolvedValueOnce('waiting').mockResolvedValue(null)
    const shared = { ...deps, codexTerminal: { send, state, socket: vi.fn() } }
    expect(await sessionThread(shared, target)).toMatchObject({ codexTerminal: 'external', reply: { mode: 'continue' } })
    expect(await replyToSession(shared, target, msg('Try tea'), true)).toEqual(target)
    expect(send).toHaveBeenCalledWith(ref, msg('Try tea'))
    expect(await sessionThread(shared, target)).toMatchObject({ codexTerminal: 'waiting', reply: { mode: 'blocked' } })
    await expect(replyToSession(shared, target, msg('Try again'), true)).rejects.toThrow(/session changed/)
    expect((await sessionThread(shared, target)).reply.mode).toBe('hold')
    expect(getExternalSession(db, id)?.runId).toBeNull()
    expect(codex.calls).toEqual([])
  })

  it('distinguishes a relayed reply from a shared prompt and refuses stale sends into the latter', async () => {
    const ref = '01234567-0000-4000-8000-0000000000b9'
    finished(ref)
    const id = outsideSession('claude', ref, { startedIn: 'terminal' })
    const target = { type: 'outside' as const, id }
    setAppStates(db, 'claude', new Map([[ref, { desktopSessionId: null, lastFocusedAt: null, awaitingPerson: false, parentRef: null, hostRunning: true }]]))
    expect(await sessionThread(deps, target)).toMatchObject({
      claudeTerminal: 'relay', resumeCommand: `claude --resume ${ref} --bg`, reply: { message: expect.stringContaining('another session') },
    })
    const deliver = vi.fn()
    const jobId = '01234567'
    const shared = { ...deps, live: { backgroundJob: () => jobId, holderNow: async () => ({ jobId, deliver }) } }
    expect(await sessionThread(shared, target)).toMatchObject({
      claudeTerminal: 'shared', resumeCommand: 'claude attach 01234567', reply: { mode: 'blocked' },
    })
    await expect(replyToSession(shared, target, msg('Yes'))).rejects.toThrow(/shared Claude terminal/)
    const h = holding(shared)
    h.held.hold(id, msg('Earlier'))
    await expect(replyToSession(h.deps, target, msg('Yes'))).rejects.toThrow(/shared Claude terminal/)
    await h.held.sendDue()
    const failed = h.held.list(id)[0]!
    expect(failed).toMatchObject({ text: 'Earlier', failedId: expect.any(Number) })
    h.held.dismiss(id, failed.failedId! + 1)
    expect(h.held.list(id)).toEqual([failed])
    h.held.dismiss(id, failed.failedId!)
    expect(h.held.list(id)).toEqual([])
    h.held.dispose()
    // Filing and observing an active turn must not close the attachment.
    const run = await fileOutsideSession(db, id, { readHistory: async () => null })
    db.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(run.id)
    const filed = { type: 'run' as const, id: run.id }
    expect(await sessionThread(shared, filed)).toMatchObject({ claudeTerminal: 'shared' })
    expect(await sessionThread(deps, filed)).toMatchObject({ claudeTerminal: 'relay', resumeCommand: `claude --resume ${ref} --bg` })
    await expect(checkResend(shared, run.id)).rejects.toThrow(/shared Claude terminal/)
    const active = holding(shared)
    active.held.hold(id, msg('Before filing'))
    await active.held.sendDue()
    expect(active.held.list(id)[0]).toMatchObject({ failedId: expect.any(Number) })
    expect(active.events).toContainEqual({ kind: 'thread', key: sessionKey(filed) })
    active.held.dispose()
    expect(deliver).not.toHaveBeenCalled()
    expect(claude.calls).toEqual([])
  })

  it('a Claude session working in background takes a reply into its live process; with none, its jobs died with it', async () => {
    const ref = '00000000-0000-4000-8000-0000000000b9'
    finished(ref)
    const id = outsideSession('claude', ref, { startedIn: 'terminal', jobs: fakeJobs(2) })
    setAppStates(db, 'claude', new Map([[ref, { desktopSessionId: null, lastFocusedAt: null, awaitingPerson: false, parentRef: null, hostRunning: true }]]))
    expect((await sessionThread(deps, { type: 'outside', id })).reply).toEqual({ mode: 'continue', message: liveNote('terminal') })
    live.runningNow.mockResolvedValueOnce(true)
    await replyToSession(deps, { type: 'outside', id }, msg('After the review'))
    expect(live.deliver).toHaveBeenCalledWith(ref, msg('After the review'))
    expect(claude.calls).toEqual([])
    // The process exited with jobs pending: they died with it, so nothing blocks continuing in place.
    setAppStates(db, 'claude', new Map([[ref, { desktopSessionId: null, lastFocusedAt: null, awaitingPerson: false, parentRef: null, hostRunning: false }]]))
    expect((await sessionThread(deps, { type: 'outside', id })).reply).toEqual({ mode: 'continue', message: null })
  })

  it('a held reply dropped without being sent leaves none of its saved files behind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-held-files-'))
    try {
      const file = (n: string) => {
        writeFileSync(join(dir, n), '%PDF-')
        return { path: join(dir, n), mediaType: 'application/pdf' as const, name: n }
      }
      const h = holding()
      // Replaced by a reply sent directly: the held one never goes, so its file goes.
      const a = file('a.pdf')
      h.held.hold('s-1', { text: 'Later', images: [a] })
      h.held.clear('s-1')
      // Its session gone before it could send: the same.
      const b = file('b.pdf')
      h.held.hold('gone', { text: 'Later', images: [b] })
      await h.held.sendDue()
      await vi.waitFor(() => expect([existsSync(a.path), existsSync(b.path)]).toEqual([false, false]))
      expect(h.held.get('s-1')).toBeNull()

      // A second reply joining a held one is refused when together they would pass a message's 10 MB, the first kept.
      const big = (n: string) => {
        writeFileSync(join(dir, n), Buffer.alloc(6 * 1024 * 1024))
        return { path: join(dir, n), mediaType: 'application/pdf' as const, name: n }
      }
      const first = big('c.pdf')
      h.held.hold('s-2', { text: 'First', images: [first] })
      expect(() => h.held.hold('s-2', { text: 'Second', images: [big('d.pdf')] })).toThrow(FILES_TOO_LARGE)
      expect(h.held.get('s-2')).toMatchObject({ text: 'First', images: [first] })
      expect(existsSync(first.path)).toBe(true)
      // Joined replies keep every reply's `/name` words, held across successive joins.
      h.held.hold('s-3', { text: 'please /simplify', images: [], mentions: ['simplify'] })
      h.held.hold('s-3', { text: 'and more', images: [] })
      h.held.hold('s-3', { text: 'then /review', images: [], mentions: ['review'] })
      expect(h.held.get('s-3')).toMatchObject({ text: 'please /simplify\n\nand more\n\nthen /review', mentions: ['simplify', 'review'] })
      h.held.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('holds a reply to a Codex thread working in background until its jobs end', async () => {
    const id = outsideSession('codex', '019a0000-0000-7000-8000-0000000000c9', { jobs: fakeJobs(2) })
    const h = holding()
    expect((await sessionThread(h.deps, { type: 'outside', id })).reply).toEqual({
      mode: 'hold',
      message: 'Working in background in the Codex app: your reply sends when it is quiet',
    })
    await replyToSession(h.deps, { type: 'outside', id }, msg('After the review'))
    await h.held.sendDue()
    expect(h.held.get(id)).toEqual({ text: 'After the review', images: [], shells: [], error: null })
    expect(codex.calls).toEqual([])
    h.held.dispose()
  })

  it('replies held when Orbit went are sent once it is back and the session is quiet; one that cannot go fails with why, never sent', async () => {
    const ref = '00000000-0000-4000-8000-0000000000c1'
    finished(ref)
    const id = outsideSession('claude', ref, { lastTurn: 'in_progress', quietMs: 60_000 })
    const before = holding()
    await replyToSession(before.deps, { type: 'outside', id }, msg('First'))
    await replyToSession(before.deps, { type: 'outside', id }, { text: '/compact', images: [], command: { name: 'compact', args: '' } })
    before.held.dispose()
    // Orbit is back: a new owner on the same data starts with them, in order, and sends nothing while the session works.
    const h = holding()
    expect(h.held.list(id).map((r) => r.text)).toEqual(['First', '/compact'])
    await h.held.sendDue()
    expect(claude.calls).toEqual([])
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's9' })
    await h.held.sendDue()
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['First'])
    expect(h.held.list(id).map((r) => r.text)).toEqual(['/compact'])
    h.held.dispose()

    // A file it carries is gone: failed with why, kept for Send again, and what waits behind it waits.
    const other = outsideSession('codex', '019a0000-0000-7000-8000-0000000000c2', { jobs: fakeJobs(2) })
    const h2 = holding()
    await replyToSession(h2.deps, { type: 'outside', id: other }, { text: 'see this', images: [{ path: join(root, 'gone.pdf'), mediaType: 'application/pdf', name: 'gone.pdf' }] })
    h2.held.dispose()
    const h3 = holding({ ...deps, providerShown: () => true })
    setTrackedRecord(db, other, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's10' })
    db.prepare('UPDATE external_sessions SET background_job_list = NULL WHERE id = ?').run(other)
    await h3.held.sendDue()
    expect(h3.held.list(other)).toEqual([{ text: 'see this', images: [expect.objectContaining({ name: 'gone.pdf' })], shells: [], error: 'A file it carries is gone: gone.pdf' }])
    expect(codex.callsOf('send')).toEqual([])
    h3.held.dispose()

    // Its provider hidden by then: failed so, never sent.
    const third = outsideSession('codex', '019a0000-0000-7000-8000-0000000000c3', { jobs: fakeJobs(2) })
    const h4 = holding()
    await replyToSession(h4.deps, { type: 'outside', id: third }, msg('Later'))
    h4.held.dispose()
    db.prepare('UPDATE external_sessions SET background_job_list = NULL WHERE id = ?').run(third)
    setTrackedRecord(db, third, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's11' })
    const h5 = holding({ ...deps, providerShown: (p) => p !== 'codex' })
    await h5.held.sendDue()
    expect(h5.held.get(third)).toMatchObject({ text: 'Later', error: HELD_PROVIDER_HIDDEN })
    expect(codex.callsOf('send')).toEqual([])
    h5.held.dispose()
  })

  it('replies held when Orbit went wait for provider detection: none goes or fails before it finished', async () => {
    const ref = '00000000-0000-4000-8000-0000000000c7'
    finished(ref)
    const id = outsideSession('claude', ref, { lastTurn: 'in_progress', quietMs: 60_000 })
    const before = holding()
    await replyToSession(before.deps, { type: 'outside', id }, msg('First'))
    before.held.dispose()
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's12' })
    // Orbit is back; until detection finishes, Claude reads as shown, though detection will find it missing.
    let detected = false
    let finish!: () => void
    const known = new Promise<void>((resolve) => (finish = resolve))
    const held = new HeldReplies(() => {}, { checkMs: 60_000, providersKnown: known })
    const withHeld = { ...deps, held, providerShown: (p: string) => !detected || p !== 'claude' }
    held.bind(withHeld, Promise.resolve())
    await new Promise((r) => setTimeout(r, 10))
    await held.sendDue()
    expect(claude.calls).toEqual([])
    expect(held.get(id)).toMatchObject({ text: 'First', error: null })
    detected = true
    finish()
    await vi.waitFor(() => expect(held.get(id)).toMatchObject({ text: 'First', error: HELD_PROVIDER_HIDDEN }))
    expect(claude.calls).toEqual([])
    held.dispose()
  })

  it('a reply whose send was under way when Orbit went is not sent again by itself; files a run recorded stay; a gone session drops its own', async () => {
    const outboxRow = (key: string, message: object, extra: { error?: string; sending?: number } = {}) =>
      db.prepare("INSERT INTO outbox (kind, key, message, error, sending, created_at) VALUES ('outside', ?, ?, ?, ?, 0)").run(key, JSON.stringify(message), extra.error ?? null, extra.sending ?? 0)
    // Cut short mid-send: it may have reached the session, so it waits for Send again, and nothing behind it goes.
    const id = outsideSession('codex', '019a0000-0000-7000-8000-0000000000c4')
    outboxRow(id, { text: 'maybe sent', images: [], shells: [] }, { sending: 1 })
    outboxRow(id, { text: 'behind it', images: [], shells: [] })
    // Refused after a run recorded it: its file is the run log's, kept whatever becomes of the reply.
    const kept = join(root, 'kept.png')
    writeFileSync(kept, 'png')
    const recordedId = outsideSession('codex', '019a0000-0000-7000-8000-0000000000c5', { jobs: fakeJobs(2) })
    outboxRow(recordedId, { text: 'recorded', images: [{ path: kept, mediaType: 'image/png' }], shells: [], recorded: true }, { error: 'Spawn failed' })
    // A session that is gone: its reply and the file only it held go.
    const orphan = join(root, 'orphan.png')
    writeFileSync(orphan, 'png')
    outboxRow('no-such-session', { text: 'lost', images: [{ path: orphan, mediaType: 'image/png' }], shells: [] })
    // One cut short for a session that is gone goes too, though it waits for Send again.
    outboxRow('gone-too', { text: 'cut short', images: [], shells: [] }, { sending: 1 })

    const h = holding()
    expect(h.held.list(id).map((r) => [r.text, r.error])).toEqual([['maybe sent', SEND_CUT_SHORT], ['behind it', null]])
    await h.held.sendDue()
    expect(codex.calls).toEqual([])
    // Replacing the failed one keeps the file the run's log shows.
    await replyToSession(h.deps, { type: 'outside', id: recordedId }, msg('Instead'))
    expect(h.held.list(recordedId).map((r) => r.text)).toEqual(['Instead'])
    await vi.waitFor(() => expect(existsSync(orphan)).toBe(false))
    expect(existsSync(kept)).toBe(true)
    expect(db.prepare("SELECT count(*) AS n FROM outbox WHERE key IN ('no-such-session', 'gone-too')").get()).toEqual({ n: 0 })
    h.held.dispose()
  })

  it("a command its provider cannot run as given is refused at once, never held for a busy session or filing one (R6)", async () => {
    codex.checkMessage = (m) => {
      if (m.command?.name === 'goal' && !m.command.args) throw new Error('/goal needs an objective')
    }
    const goal = { text: '/goal', images: [], command: { name: 'goal', args: '' } }
    // Busy in the Codex app: held otherwise.
    const busy = outsideSession('codex', '019a0000-0000-7000-8000-0000000000d1', { jobs: fakeJobs(2) })
    const h = holding()
    await expect(replyToSession(h.deps, { type: 'outside', id: busy }, goal)).rejects.toThrow('/goal needs an objective')
    expect(h.held.get(busy)).toBeNull()
    // Quiet: filed and continued otherwise.
    const quiet = outsideSession('codex', '019a0000-0000-7000-8000-0000000000d2')
    await expect(replyToSession(h.deps, { type: 'outside', id: quiet }, goal)).rejects.toThrow('/goal needs an objective')
    expect(db.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 0 })
    expect(codex.calls).toEqual([])
    // A runnable one goes as ever.
    await replyToSession(h.deps, { type: 'outside', id: busy }, { text: '/goal ship it', images: [], command: { name: 'goal', args: 'ship it' } })
    expect(h.held.get(busy)).toMatchObject({ text: '/goal ship it' })
    h.held.dispose()
  })

  it('holds a reply to a Claude desktop session mid-turn, and continues it in place once it is quiet', async () => {
    const ref = '00000000-0000-4000-8000-0000000000b7'
    finished(ref)
    const id = outsideSession('claude', ref, { lastTurn: 'in_progress', quietMs: 60_000 })
    const h = holding()
    expect((await sessionThread(h.deps, { type: 'outside', id })).reply).toEqual({
      mode: 'hold',
      message: 'Still working in Claude: your reply sends when it is quiet',
    })
    // Two messages while it works join into one reply; nothing is started yet.
    expect(await replyToSession(h.deps, { type: 'outside', id }, msg('First'))).toEqual({ type: 'outside', id })
    // The second carries a shell command Chad ran meanwhile: held apart from the words, it goes ahead of them.
    const ls = { id: 's1', command: 'ls', stdout: 'a.ts\n', stderr: '', exitCode: 0, signal: null, error: null, stopped: false, running: false }
    await replyToSession(h.deps, { type: 'outside', id }, { ...msg('Second'), shells: [ls] })
    expect((await sessionThread(h.deps, { type: 'outside', id })).held).toEqual([{ text: 'First\n\nSecond', images: [], shells: [ls], error: null }])
    await h.held.sendDue()
    expect(claude.callsOf('start')).toEqual([])
    // Without a place to hold it, a reply is refused. Sending read that no process holds the session: its turn never
    // finishes, so it no longer blocks as working, and only the quiet window (written a minute ago) holds it back.
    await expect(replyToSession(deps, { type: 'outside', id }, msg('Now'))).rejects.toThrow('Active in the last 2 minutes')

    // The turn ended, but the record was written a moment ago: still the quiet window.
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 1000, awaitingUser: false, jobsText: null, sig: 's2' })
    await h.held.sendDue()
    expect(claude.calls).toEqual([])
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's3' })
    await h.held.sendDue()
    expect(claude.callsOf('resume')[0]!.cfg).toMatchObject({ nativeRef: ref })
    expect(claude.callsOf('send').map((c) => c.text)).toEqual([
      '<bash-input>ls</bash-input><bash-stdout>a.ts</bash-stdout><bash-stderr></bash-stderr>\n\nFirst\n\nSecond',
    ])
    expect(claude.callsOf('start')).toEqual([])
    expect((await sessionThread(h.deps, { type: 'outside', id })).held).toEqual([])
    // The thread view is told where the reply went, and the exact text that went.
    expect(h.events).toContainEqual({
      kind: 'thread', key: `outside:${id}`, movedTo: { type: 'run', id: expect.any(String) }, sent: 'First\n\nSecond',
    })
    h.held.dispose()
  })

  it('checks held replies on a timer, so one goes out with no change event', async () => {
    vi.useFakeTimers()
    try {
      const ref = '00000000-0000-4000-8000-0000000000bb'
      finished(ref)
      const id = outsideSession('claude', ref, { lastTurn: 'in_progress', quietMs: 60_000 })
      const h = holding()
      const timerCheck = vi.spyOn(h.held, 'sendDue')
      await replyToSession(h.deps, { type: 'outside', id }, msg('When it ends'))
      // The turn ends and goes quiet, and nothing calls sendDue: the timer does.
      setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's4' })
      expect(claude.calls).toEqual([])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(timerCheck).toHaveBeenCalledTimes(1)
      // The held row disappears from the visible queue as soon as the send enters preparation.
      await timerCheck.mock.results[0]!.value
      expect(h.held.get(id)).toBeNull()
      expect(claude.callsOf('resume')[0]!.cfg).toMatchObject({ nativeRef: ref })
      expect(claude.callsOf('send').map((call) => call.text)).toEqual(['When it ends'])
      h.held.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a desktop turn in progress holds a reply even past the stale mark: never continued mid-turn', async () => {
    const id = outsideSession('claude', '00000000-0000-4000-8000-0000000000b8', { lastTurn: 'in_progress', quietMs: OUTSIDE_STALE_AFTER_MS + 1000 })
    expect((await sessionThread(deps, { type: 'outside', id })).reply.mode).toBe('hold')
  })

  it('a desktop session waiting on Chad holds the reply until he answers in the app', async () => {
    const ref = '00000000-0000-4000-8000-0000000000b9'
    const id = outsideSession('claude', ref, { lastTurn: 'in_progress', quietMs: 60_000 })
    asDesktop(ref, { awaitingPerson: true })
    expect((await sessionThread(deps, { type: 'outside', id })).reply).toEqual({
      mode: 'hold',
      message: 'Waiting for you in Claude: your reply sends once you answer there',
    })
  })

  it('a finished desktop session still flagged as waiting continues on a reply; one paused mid-turn holds it', async () => {
    const ref = '00000000-0000-4000-8000-0000000000bc'
    const id = outsideSession('claude', ref)
    asDesktop(ref, { awaitingPerson: true })
    expect((await sessionThread(deps, { type: 'outside', id })).reply.mode).toBe('continue')
  })

  it('a held reply that fails to send keeps its text and says why', async () => {
    const id = outsideSession('claude', '00000000-0000-4000-8000-0000000000ba', { lastTurn: 'in_progress', quietMs: 60_000 })
    const threadChanged = vi.fn()
    const h = holding({ ...deps, threadChanged, supervisor: { ...sup, continueRun: vi.fn(async () => { throw new Error('Spawn failed') }), startRun: sup.startRun.bind(sup), readHistory: sup.readHistory.bind(sup) } })
    await replyToSession(h.deps, { type: 'outside', id }, msg('Hello'))
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's3' })
    await h.held.sendDue()
    // Filed before the continue failed, the session shows as its run; the held reply keeps its text and why.
    expect(threadChanged).toHaveBeenCalledWith('outside:' + id, { movedTo: { type: 'run', id: expect.any(String) }, replyError: 'Spawn failed' })
    expect(h.held.get(id)).toEqual({ text: 'Hello', images: [], shells: [], error: 'Spawn failed' })
    h.held.dispose()
  })

  it("a direct reply to a quiet session waits behind the held one, whose commands stay with it when it is refused", async () => {
    const id = outsideSession('claude', '00000000-0000-4000-8000-0000000000bd', { lastTurn: 'in_progress', quietMs: 60_000 })
    const restore = vi.fn()
    const refuse = vi.fn(async () => {
      throw new Error('Spawn failed')
    })
    const h = holding({ ...deps, shells: { list: () => [], restore }, supervisor: { ...sup, continueRun: refuse, startRun: sup.startRun.bind(sup), readHistory: sup.readHistory.bind(sup) } })
    const ls = { id: 's1', command: 'ls', stdout: 'a.ts', stderr: '', exitCode: 0, signal: null, error: null, stopped: false, running: false }
    await replyToSession(h.deps, { type: 'outside', id }, { ...msg('Hello'), shells: [ls] })
    // The turn ended: Chad replies directly. The held reply goes first; his waits behind it (text after text joins it),
    // never replacing it.
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's5' })
    expect(await replyToSession(h.deps, { type: 'outside', id }, msg('Instead'))).toEqual({ type: 'outside', id })
    await vi.waitFor(() => expect(h.held.list(id)[0]?.error).toBe('Spawn failed'))
    expect(refuse).toHaveBeenCalledTimes(1)
    expect(refuse).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ text: '<bash-input>ls</bash-input><bash-stdout>a.ts</bash-stdout><bash-stderr></bash-stderr>\n\nHello\n\nInstead' }))
    expect(h.held.list(id)).toEqual([{ text: 'Hello\n\nInstead', images: [], shells: [ls], error: 'Spawn failed' }])
    // They stay with it alone: given back to the session's too, they would go out twice.
    expect(restore.mock.calls.flatMap(([, runs]) => runs)).toEqual([])
    h.held.dispose()
  })

  it('a held command and a direct reply to the session once quiet are both delivered, in the order typed', async () => {
    const ref = '00000000-0000-4000-8000-0000000000c9'
    finished(ref)
    const id = outsideSession('claude', ref, { lastTurn: 'in_progress', quietMs: 60_000 })
    const compact: SlashCommand = { name: 'compact', description: 'Compact the conversation', source: 'builtin' }
    const h = holding(deps)
    await replyToSession(h.deps, { type: 'outside', id }, typed('/compact', [compact]))
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's8' })
    await replyToSession(h.deps, { type: 'outside', id }, msg('Then this'))
    const sends = () => claude.callsOf('send').map((c) => [c.text, c.command?.name ?? null])
    await vi.waitFor(() => expect(sends()).toEqual([['/compact', 'compact']]))
    await h.held.sendDue()
    expect(sends()).toEqual([['/compact', 'compact'], ['Then this', null]])
    expect(h.held.list(id)).toEqual([])
    h.held.dispose()
  })

  it("a failed held reply's shell commands go with the next reply, whichever card it is sent from", async () => {
    const id = outsideSession('claude', '00000000-0000-4000-8000-0000000000bc', { lastTurn: 'in_progress', quietMs: 60_000 })
    const failing = vi.fn(async () => {
      throw new Error('Spawn failed')
    })
    const h = holding({ ...deps, supervisor: { ...sup, continueRun: failing, startRun: sup.startRun.bind(sup), readHistory: sup.readHistory.bind(sup) } })
    const ls = { id: 's1', command: 'ls', stdout: 'a.ts', stderr: '', exitCode: 0, signal: null, error: null, stopped: false, running: false }
    await replyToSession(h.deps, { type: 'outside', id }, { ...msg('Hello'), shells: [ls] })
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's4' })
    await h.held.sendDue()
    expect(h.held.get(id)).toMatchObject({ shells: [ls], error: 'Spawn failed' })
    // Chad tries again; the session is filed as a run now, so the reply goes there, with the command ahead of it.
    const sent: string[] = []
    h.deps.supervisor = { ...h.deps.supervisor, continueRun: vi.fn(async (_run: string, m: { text: string }) => void sent.push(m.text)) }
    await replyToSession(h.deps, { type: 'outside', id }, msg('Again'))
    expect(sent).toEqual(['<bash-input>ls</bash-input><bash-stdout>a.ts</bash-stdout><bash-stderr></bash-stderr>\n\nAgain'])
    expect(h.held.get(id)?.shells).toEqual([])
    h.held.dispose()
  })

  it('a command reply keeps held shell output for the next message', async () => {
    const id = outsideSession('claude', '00000000-0000-4000-8000-0000000000be', { lastTurn: 'in_progress', quietMs: 60_000 })
    const failing = vi.fn(async () => {
      throw new Error('Spawn failed')
    })
    const restore = vi.fn()
    const h = holding({ ...deps, shells: { list: () => [], restore }, supervisor: { ...sup, continueRun: failing, startRun: sup.startRun.bind(sup), readHistory: sup.readHistory.bind(sup) } })
    const ls = { id: 's1', command: 'ls', stdout: 'a.ts', stderr: '', exitCode: 0, signal: null, error: null, stopped: false, running: false }
    await replyToSession(h.deps, { type: 'outside', id }, { ...msg('Hello'), shells: [ls] })
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's6' })
    await h.held.sendDue()
    expect(h.held.get(id)).toMatchObject({ shells: [ls], error: 'Spawn failed' })

    const sent: UserMessage[] = []
    const compact: SlashCommand = { name: 'compact', description: 'Compact the conversation', source: 'builtin' }
    h.deps.supervisor = { ...h.deps.supervisor, continueRun: vi.fn(async (_run: string, m: UserMessage) => void sent.push(m)) }
    // A command goes alone, exactly as typed: the held output and the output carried with it both wait.
    const pwd = { ...ls, id: 's2', command: 'pwd', stdout: '/work' }
    await replyToSession(h.deps, { type: 'outside', id }, { ...typed('/compact', [compact]), shells: [pwd] })
    expect(sent).toEqual([{ text: '/compact', images: [], command: { name: 'compact', args: '' } }])
    expect(h.held.get(id)?.shells).toEqual([ls])
    expect(restore).toHaveBeenCalledWith(`outside:${id}`, [pwd])

    // The next message that is not a command carries them.
    await replyToSession(h.deps, { type: 'outside', id }, msg('Again'))
    expect(sent[1]).toEqual({ text: '<bash-input>ls</bash-input><bash-stdout>a.ts</bash-stdout><bash-stderr></bash-stderr>\n\nAgain', images: [] })
    expect(h.held.get(id)?.shells).toEqual([])
    h.held.dispose()
  })

  it('a command held for a busy session leaves its shell output to the next message, not to the held reply', async () => {
    const id = outsideSession('codex', '019a0000-0000-7000-8000-0000000000ca', { jobs: fakeJobs(2) })
    const restore = vi.fn()
    const compact: SlashCommand = { name: 'compact', description: 'Compact the conversation', source: 'builtin' }
    const h = holding({ ...deps, shells: { list: () => [], restore } })
    const ls = { id: 's1', command: 'ls', stdout: 'a.ts', stderr: '', exitCode: 0, signal: null, error: null, stopped: false, running: false }
    await replyToSession(h.deps, { type: 'outside', id }, { ...typed('/compact', [compact]), shells: [ls] })
    expect(h.held.get(id)).toEqual({ text: '/compact', images: [], shells: [], error: null })
    expect(restore).toHaveBeenCalledWith(`outside:${id}`, [ls])
    expect(codex.calls).toEqual([])
    h.held.dispose()
  })

  it('a held command never joins held text, in either order, and each goes in turn', async () => {
    const ref = '00000000-0000-4000-8000-0000000000bf'
    finished(ref)
    const id = outsideSession('claude', ref, { lastTurn: 'in_progress', quietMs: 60_000 })
    const listed: SlashCommand[] = [
      { name: 'compact', description: 'Compact the conversation', source: 'builtin' },
      { name: 'review', description: 'Review changes', source: 'builtin' },
    ]
    const h = holding(deps)
    for (const text of ['/compact', 'First', 'Second', '/review']) await replyToSession(h.deps, { type: 'outside', id }, typed(text, listed))
    // The view shows all of it; each command stays its own message.
    expect(h.held.get(id)).toEqual({ text: '/compact\n\nFirst\n\nSecond\n\n/review', images: [], shells: [], error: null })
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's7' })
    const sends = () => claude.callsOf('send').map((c) => [c.text, c.command?.name ?? null])
    await h.held.sendDue()
    expect(sends()).toEqual([['/compact', 'compact']])
    await h.held.sendDue()
    expect(sends()).toEqual([['/compact', 'compact'], ['First\n\nSecond', null]])
    // The last waits in the supervisor for the command's turn to end, as its own turn.
    await h.held.sendDue()
    expect(h.held.get(id)).toBeNull()
    expect(sends()).toHaveLength(2)
    const runId = getRun(db, (db.prepare('SELECT run_id FROM external_sessions WHERE id = ?').get(id) as { run_id: string }).run_id)!.id
    claude.emit(runId, { type: 'turn.completed' })
    await vi.waitFor(() => expect(sends()).toEqual([['/compact', 'compact'], ['First\n\nSecond', null], ['/review', 'review']]))
    h.held.dispose()
  })

  it('a slash command never goes into a Claude session a live process holds: refused before posting, the text kept', async () => {
    const ref = '00000000-0000-4000-8000-0000000000c8'
    const id = outsideSession('claude', ref)
    asDesktop(ref)
    live.runningNow.mockResolvedValue(true)
    const compact: SlashCommand = { name: 'compact', description: 'Compact the conversation', source: 'builtin' }
    const err = await replyToSession(deps, { type: 'outside', id }, typed('/compact', [compact])).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(RecordedReplyError)
    expect((err as Error).message).toBe(commandHeldThere('claude'))
    expect(live.deliver).not.toHaveBeenCalled()
    expect(claude.calls).toEqual([])
    // Text still goes in.
    await replyToSession(deps, { type: 'outside', id }, typed('Hello', [compact]))
    expect(live.deliver).toHaveBeenCalledWith(ref, { text: 'Hello', images: [] })
  })

  it('a slash command never goes into a Codex thread the Codex app holds, and the menu stops offering commands there until a send lands', async () => {
    const ref = '019a0000-0000-7000-8000-0000000000c7'
    codex.history.set(ref, { turns: [{ userText: 'x', status: 'completed', assistantFinal: 'y', startedAt: null, endedAt: '2026-11-30T10:00:00.000Z' }], lastActivityAt: '2026-11-30T10:00:00.000Z' })
    codex.sendError = new WriterHeldError(`thread ${ref} already has an active writer`)
    const id = outsideSession('codex', ref)
    const codexQueue = vi.fn(async () => {})
    const compact: SlashCommand = { name: 'compact', description: 'Compact the conversation', source: 'builtin' }
    const withQueue = { ...deps, codexQueue }
    const err = await replyToSession(withQueue, { type: 'outside', id }, typed('/compact', [compact])).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RecordedReplyError)
    expect((err as Error).message).toBe(CODEX_COMMAND_HELD)
    expect(codexQueue).not.toHaveBeenCalled()
    const runId = (db.prepare('SELECT run_id FROM external_sessions WHERE id = ?').get(id) as { run_id: string }).run_id
    // The run recorded it before the refusal: its log says it was not sent.
    expect(listEventsForRun(db, runId).slice(-2)).toEqual([
      expect.objectContaining({ type: 'message', role: 'user', text: '/compact' }),
      { type: 'delivery.uncertain', text: '/compact', messageSeq: expect.any(Number) },
    ])

    const heldThere = async () => [
      (await resolveCommandTarget(db, { session: { type: 'outside', id } }, (r) => sup.appHolds(r))).heldElsewhere,
      (await resolveCommandTarget(db, { runId }, (r) => sup.appHolds(r))).heldElsewhere,
    ]
    expect(await heldThere()).toEqual([true, true])
    // Once a send lands, Orbit holds it again: commands are offered again.
    codex.sendError = undefined
    await replyToSession(deps, { type: 'outside', id }, msg('Continue'))
    expect(await heldThere()).toEqual([false, false])
  })

  it("a run's thread shows what waits behind a slash command, each entry its own, in order", async () => {
    const run = await sup.startRun('claude', msg('Work on it'), { folder })
    const withWaiting = { ...deps, waitingFor: (runId: string) => sup.heldFor(runId) }
    await sup.continueRun(run.id, { ...msg('/compact'), command: { name: 'compact', args: '' } })
    await sup.continueRun(run.id, msg('then summarize'))
    expect((await sessionThread(withWaiting, { type: 'run', id: run.id })).held).toEqual([
      { text: '/compact', images: [], shells: [], error: null },
      { text: 'then summarize', images: [], shells: [], error: null },
    ])
    // The turn ends: the command goes, and once recorded it is the thread's, no longer shown as waiting.
    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(claude.callsOf('send').map((c) => c.text)).toEqual(['/compact']))
    await vi.waitFor(async () =>
      expect((await sessionThread(withWaiting, { type: 'run', id: run.id })).held).toEqual([{ text: 'then summarize', images: [], shells: [], error: null }]),
    )
  })

  it('what still waits for a session once it is filed shows on its run, and a reply typed on the run goes after it with its own shell output', async () => {
    const ref = '00000000-0000-4000-8000-0000000000ca'
    finished(ref)
    const id = outsideSession('claude', ref, { lastTurn: 'in_progress', quietMs: 60_000 })
    const compact: SlashCommand = { name: 'compact', description: 'Compact the conversation', source: 'builtin' }
    const h = holding(deps)
    const ls = { id: 's1', command: 'ls', stdout: 'a.ts', stderr: '', exitCode: 0, signal: null, error: null, stopped: false, running: false }
    await replyToSession(h.deps, { type: 'outside', id }, typed('/compact', [compact]))
    await replyToSession(h.deps, { type: 'outside', id }, { ...msg('Then this'), shells: [ls] })
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's11' })
    await h.held.sendDue()
    const sends = () => claude.callsOf('send').map((c) => c.text)
    expect(sends()).toEqual(['/compact'])
    // Filed by that send: its run shows what still waits.
    const runId = (db.prepare('SELECT run_id FROM external_sessions WHERE id = ?').get(id) as { run_id: string }).run_id
    expect((await sessionThread(h.deps, { type: 'run', id: runId })).held).toEqual([{ text: 'Then this', images: [], shells: [ls], error: null }])
    // A reply typed on the run waits behind it (text after text joins it, sent at once by the check it starts), never
    // overtaking it nor taking its shell output.
    expect(await replyToSession(h.deps, { type: 'run', id: runId }, msg('And this'))).toEqual({ type: 'run', id: runId })
    await vi.waitFor(() => expect(sends()).toHaveLength(2))
    expect((await sessionThread(h.deps, { type: 'run', id: runId })).held).toEqual([])
    expect(sends()).toEqual(['/compact', '<bash-input>ls</bash-input><bash-stdout>a.ts</bash-stdout><bash-stderr></bash-stderr>\n\nThen this\n\nAnd this'])
    h.held.dispose()
  })

  it('a reply while the last held one is being sent waits behind it', async () => {
    const id = outsideSession('claude', '00000000-0000-4000-8000-0000000000cb', { lastTurn: 'in_progress', quietMs: 60_000 })
    let release!: () => void
    const sent: string[] = []
    let h: ReturnType<typeof holding>
    const continueRun = vi.fn(async (_run: string, m: UserMessage) => {
      sent.push(m.text)
      if (sent.length === 1) {
        // Chad replies directly while the held reply is going out.
        await replyToSession(h.deps, { type: 'outside', id }, msg('Meanwhile'))
        await new Promise<void>((r) => (release = r))
      }
    })
    h = holding({ ...deps, supervisor: { ...sup, continueRun, startRun: sup.startRun.bind(sup), readHistory: sup.readHistory.bind(sup) } })
    await replyToSession(h.deps, { type: 'outside', id }, msg('First'))
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's12' })
    const due = h.held.sendDue()
    await vi.waitFor(() => expect(h.held.list(id)).toEqual([{ text: 'Meanwhile', images: [], shells: [], error: null }]))
    expect(sent).toEqual(['First'])
    release()
    await due
    await h.held.sendDue()
    expect(sent).toEqual(['First', 'Meanwhile'])
    h.held.dispose()
  })

  it('a direct reply behind held ones to a session whose record cannot be read is refused at once, not held', async () => {
    const id = outsideSession('codex', '019a0000-0000-7000-8000-0000000000cc', { jobs: fakeJobs(2) })
    const h = holding()
    await replyToSession(h.deps, { type: 'outside', id }, msg('Held'))
    setTrackedRecord(db, id, { lastTurn: null, recordActivityAt: null, awaitingUser: false, jobsText: null, sig: 's13' })
    await expect(replyToSession(h.deps, { type: 'outside', id }, msg('Now'))).rejects.toThrow("Orbit cannot read this session's record")
    expect(h.held.list(id)).toEqual([{ text: 'Held', images: [], shells: [], error: null }])
    h.held.dispose()
  })

  it('maps a thrown writer lock too, and passes other errors through', async () => {
    const run = await startSession(deps, { ...valid(), provider: 'codex', model: 'gpt-6.2-sol' })
    const throwing = { ...deps, supervisor: { ...sup, continueRun: vi.fn(async () => { throw new WriterHeldError('already has an active writer') }), startRun: sup.startRun.bind(sup), readHistory: sup.readHistory.bind(sup) } }
    await expect(replyToSession(throwing, { type: 'run', id: run.id }, msg('x'))).rejects.toThrow(CODEX_WRITER_HELD)
    throwing.supervisor.continueRun = vi.fn(async () => { throw new Error('Other failure') })
    await expect(replyToSession(throwing, { type: 'run', id: run.id }, msg('x'))).rejects.toThrow('Other failure')
  })

  describe('with images', () => {
    const png = { mediaType: 'image/png' as const, data: 'iVBORw0KGgo=' }
    const jpg = { mediaType: 'image/jpeg' as const, data: '/9j/4A==' }
    /** The image saveAttachments wrote for an attachment: under the attachments folder, the same bytes. */
    const saved = (mediaType: string, ext: string) => ({
      path: expect.stringMatching(new RegExp(`^${join(root, 'attachments')}/[0-9a-f-]{36}\\.${ext}$`)),
      mediaType,
    })
    const bytesOf = (path: string) => readFileSync(path).toString('base64')

    /** A reply as the thread view sends one: its message accepted (images saved), then sent. */
    const replyWith = async (d: SessionsDeps, ref: SessionRef, text: string, images: unknown[]) => replyToSession(d, ref, await acceptMessage(text, images))

    it('a new session starts with its images saved and recorded, and may have no text then; nothing at all is refused', async () => {
      await expect(startSession(deps, { ...valid(), text: ' ', images: [] })).rejects.toThrow(EMPTY_MESSAGE)
      await expect(startSession(deps, { ...valid(), images: [{ mediaType: 'tiff', data: 'AAAA' }] })).rejects.toThrow(UNREADABLE_FILE)
      expect(existsSync(join(root, 'attachments'))).toBe(false)
      const run = await startSession(deps, { ...valid(), text: '', images: [png, jpg] })
      const start = claude.callsOf('start')[0]!
      expect(start.firstMessage).toBe('')
      expect(start.images).toEqual([saved('image/png', 'png'), saved('image/jpeg', 'jpg')])
      expect(start.images!.map((i) => bytesOf(i.path))).toEqual([png.data, jpg.data])
      expect(listEventsForRun(db, run.id)[0]).toMatchObject({ type: 'message', role: 'user', text: '', images: start.images })
    })

    it('a session started with files and no text is called by its first PDF, else as an attached image, on the board and in its thread', async () => {
      const pdf = { mediaType: 'application/pdf', data: Buffer.from('%PDF-1.4').toString('base64'), name: 'Q3 report.pdf' }
      const withPdf = await startSession(deps, { ...valid(), text: '', images: [png, pdf] })
      expect((await sessionThread(deps, { type: 'run', id: withPdf.id })).title).toBe('Q3 report.pdf')
      const imageOnly = await startSession(deps, { ...valid(), text: '', images: [png] })
      expect((await sessionThread(deps, { type: 'run', id: imageOnly.id })).title).toBe('Attached image')
      const rows = runRows(db, root, [])
      expect([withPdf.id, imageOnly.id].map((id) => rows.find((r) => r.id === id)?.title)).toEqual(['Q3 report.pdf', 'Attached image'])
      // Text, when there is any, names it as before.
      const said = await startSession(deps, { ...valid(), text: 'Read this', images: [pdf] })
      expect((await sessionThread(deps, { type: 'run', id: said.id })).title).toBe('Read this')
    })

    it('a new session refused before its run is recorded leaves no saved image; one refused earlier saves none', async () => {
      await expect(startSession(deps, { ...valid(), folder: join(root, 'missing'), images: [png] })).rejects.toThrow('Folder not found')
      expect(readdirSync(join(root, 'attachments'))).toEqual([])
      await expect(startSession(deps, { ...valid(), parent: { ref: { type: 'run', id: 'nope' }, fork: false }, images: [png] })).rejects.toThrow('Unknown run nope')
      expect(readdirSync(join(root, 'attachments'))).toEqual([])
      expect(db.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 0 })
    })

    it('a reply to a run continues it with the images', async () => {
      const run = await startSession(deps, valid())
      await replyWith(deps, { type: 'run', id: run.id }, '', [png])
      const send = claude.callsOf('send')[0]!
      expect(send.text).toBe('')
      expect(send.images).toEqual([saved('image/png', 'png')])
      expect(bytesOf(send.images![0]!.path)).toBe(png.data)
    })

    it('into a live Claude session, the reply goes to its holder whole, with its saved images', async () => {
      const ref = '00000000-0000-4000-8000-0000000000e1'
      finished(ref)
      const id = outsideSession('claude', ref, { startedIn: 'terminal' })
      live.runningNow.mockResolvedValue(true)
      await replyWith(deps, { type: 'outside', id }, 'What broke here?', [png, jpg])
      const [, sent] = live.deliver.mock.calls[0]!
      expect(sent).toEqual({ text: 'What broke here?', images: [saved('image/png', 'png'), saved('image/jpeg', 'jpg')] })
      expect(sent.images.map((i) => bytesOf(i.path))).toEqual([png.data, jpg.data])
      expect(claude.calls).toEqual([])
    })

    it('files sent into a live Claude session are noted as named, so the retention sweep keeps them however old', async () => {
      const ref = '00000000-0000-4000-8000-0000000000e3'
      finished(ref)
      const id = outsideSession('claude', ref, { startedIn: 'terminal' })
      live.runningNow.mockResolvedValue(true)
      // The record of named files began before these were saved, so the sweep may take any that nothing names.
      getOrSetAttachmentRefsSince(db, Date.now() - 60_000)
      await replyWith(deps, { type: 'outside', id }, 'What broke here?', [png, jpg])
      const sent = live.deliver.mock.calls[0]![1].images
      // No event records the reply: only the live session's own transcript will name these files.
      expect(db.prepare("SELECT count(*) AS n FROM events WHERE type = 'message'").get()).toEqual({ n: 0 })
      const ids = savedIds(sent)
      expect(ids).toHaveLength(2)
      expect([...attachmentRefsAmong(db, ids)].sort()).toEqual([...ids].sort())
      // With every saved file older than the window, they stay.
      expect(await sweepAttachments(db, Date.now() + 60_000)).toEqual({ removed: 0, failed: 0 })
      expect(sent.map((i) => existsSync(i.path))).toEqual([true, true])
    })

    it('a filed Claude run a live process holds takes the images into it too', async () => {
      const ref = '00000000-0000-4000-8000-0000000000e2'
      finished(ref)
      const id = outsideSession('claude', ref)
      asDesktop(ref)
      const { id: runId } = await replyToSession(deps, { type: 'outside', id }, msg('First'))
      claude.emit(runId, { type: 'turn.completed' })
      await vi.waitFor(() => expect(getRun(db, runId)?.status).toBe('idle'))
      live.runningNow.mockResolvedValue(true)
      await replyWith(deps, { type: 'run', id: runId }, 'See', [jpg])
      expect(live.deliver.mock.calls.at(-1)![1]).toEqual({ text: 'See', images: [saved('image/jpeg', 'jpg')] })
    })

    it('a reply the Codex app holds is queued with its saved images', async () => {
      const ref = '019a0000-0000-7000-8000-0000000000e3'
      codex.history.set(ref, { turns: [{ userText: 'x', status: 'completed', assistantFinal: 'y', startedAt: null, endedAt: '2026-11-30T10:00:00.000Z' }], lastActivityAt: '2026-11-30T10:00:00.000Z' })
      codex.sendError = new WriterHeldError(`thread ${ref} already has an active writer`)
      const id = outsideSession('codex', ref)
      const codexQueue = vi.fn(async (_threadId: string, _message: UserMessage) => {})
      await replyWith({ ...deps, codexQueue }, { type: 'outside', id }, 'Continue', [png])
      expect(codexQueue).toHaveBeenCalledWith(ref, { text: 'Continue', images: [saved('image/png', 'png')] })
      // The resume was refused before the send: the send it tried carried the same saved images.
      expect(codex.callsOf('send')[0]!.images).toEqual(codexQueue.mock.calls[0]![1].images)
    })

    it('a Codex reply refused after its run recorded it says so (RecordedReplyError); one refused before does not', async () => {
      const ref = '019a0000-0000-7000-8000-0000000000e7'
      codex.history.set(ref, { turns: [{ userText: 'x', status: 'completed', assistantFinal: 'y', startedAt: null, endedAt: '2026-11-30T10:00:00.000Z' }], lastActivityAt: '2026-11-30T10:00:00.000Z' })
      codex.sendError = new WriterHeldError(`thread ${ref} already has an active writer`)
      const id = outsideSession('codex', ref)
      const refused = vi.fn(async () => {
        throw new Error('queue closed')
      })
      const err = await replyToSession({ ...deps, codexQueue: refused }, { type: 'outside', id }, msg('Continue')).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(RecordedReplyError)
      expect((err as Error).message).toBe(CODEX_WRITER_HELD)
      const run = await startSession(deps, valid())
      const failing = { ...deps, supervisor: { ...sup, continueRun: vi.fn(async () => { throw new Error('Not resumable') }), startRun: sup.startRun.bind(sup), readHistory: sup.readHistory.bind(sup) } }
      const before = await replyToSession(failing, { type: 'run', id: run.id }, msg('x')).catch((e: unknown) => e)
      expect(before).not.toBeInstanceOf(RecordedReplyError)
      expect((before as Error).message).toBe('Not resumable')
    })

    it('an outside session continued in place (the fallback route) sends the images with the reply', async () => {
      const ref = '019a0000-0000-7000-8000-0000000000e4'
      codex.history.set(ref, { turns: [{ userText: 'x', status: 'completed', assistantFinal: 'y', startedAt: null, endedAt: '2026-11-30T10:00:00.000Z' }], lastActivityAt: '2026-11-30T10:00:00.000Z' })
      const id = outsideSession('codex', ref)
      const next = await replyWith(deps, { type: 'outside', id }, 'Continue', [png])
      expect(codex.callsOf('send').map((c) => [c.text, c.images])).toEqual([['Continue', [saved('image/png', 'png')]]])
      expect(listEventsForRun(db, next.id).filter((e) => e.type === 'message').at(-1)).toMatchObject({ text: 'Continue', images: [saved('image/png', 'png')] })
    })

    it('held replies keep their images, joined in order, shown under the thread, and sent with the text once quiet', async () => {
      const ref = '00000000-0000-4000-8000-0000000000e5'
      finished(ref)
      const id = outsideSession('claude', ref, { lastTurn: 'in_progress', quietMs: 60_000 })
      const h = holding()
      await replyWith(h.deps, { type: 'outside', id }, 'First', [png])
      await replyWith(h.deps, { type: 'outside', id }, '', [jpg])
      const [held, ...more] = (await sessionThread(h.deps, { type: 'outside', id })).held
      expect(more).toEqual([])
      expect(held).toEqual({ text: 'First', error: null, shells: [], images: [saved('image/png', 'png'), saved('image/jpeg', 'jpg')] })
      expect(held!.images.map((i) => bytesOf(i.path))).toEqual([png.data, jpg.data])
      expect(claude.calls).toEqual([])
      setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's9' })
      await h.held.sendDue()
      expect(claude.callsOf('send').map((c) => [c.text, c.images])).toEqual([['First', held!.images]])
      expect(h.held.get(id)).toBeNull()
      h.held.dispose()
    })

    it('replies behind a failed one wait for it, keep their order, and a new reply never discards its files; Send again drains them (B2, B3)', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'orbit-held-failed-'))
      try {
        const file = (n: string, bytes = 5) => {
          writeFileSync(join(dir, n), Buffer.alloc(bytes))
          return { path: join(dir, n), mediaType: 'application/pdf' as const, name: n }
        }
        const id = outsideSession('claude', '00000000-0000-4000-8000-0000000000e8', { lastTurn: 'in_progress', quietMs: 60_000 })
        let h: ReturnType<typeof holding>
        let fail = true
        const sent: string[] = []
        const continueRun = vi.fn(async (_runId: string, m: UserMessage) => {
          if (fail && m.text === 'First') {
            // Chad sends another while the first is going out.
            h.held.hold(id, { text: 'Second', images: [file('b.pdf')] })
            throw new Error('Spawn failed')
          }
          sent.push(m.text)
        })
        h = holding({ ...deps, supervisor: { ...sup, continueRun, startRun: sup.startRun.bind(sup), readHistory: sup.readHistory.bind(sup) } })
        const a = file('a.pdf')
        h.held.hold(id, { text: 'First', images: [a] })
        setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's11' })
        await h.held.sendDue()
        expect(h.held.list(id).map((r) => [r.text, r.error])).toEqual([['First', 'Spawn failed'], ['Second', null]])
        // Waiting on the failed one: not counted as waiting to go (it cannot until the first goes), and not sent past it.
        await h.held.sendDue()
        expect(sent).toEqual([])
        // A reply too big to join the one waiting is refused before anything changes (B3); the failed one's files stay.
        expect(() => h.held.hold(id, { text: 'Huge', images: [file('h.pdf', 11 * 1024 * 1024)] })).toThrow(FILES_TOO_LARGE)
        await new Promise((r) => setTimeout(r, 50))
        expect(existsSync(a.path)).toBe(true)
        expect(h.held.list(id).map((r) => r.text)).toEqual(['First', 'Second'])
        // A new reply goes behind the rest: the failed one is not replaced while others wait behind it, so its file stays (B2).
        h.held.hold(id, { text: 'Third', images: [] })
        await new Promise((r) => setTimeout(r, 50))
        expect(existsSync(a.path)).toBe(true)
        expect(h.held.list(id).map((r) => [r.text, r.error])).toEqual([['First', 'Spawn failed'], ['Second\n\nThird', null]])
        // Send again on the failed one: it goes, then the rest, in order.
        fail = false
        h.held.retry(id)
        await vi.waitFor(() => expect(sent).toEqual(['First']))
        await vi.waitFor(async () => {
          await h.held.sendDue()
          expect(sent).toEqual(['First', 'Second\n\nThird'])
        })
        expect(h.held.get(id)).toBeNull()
        h.held.dispose()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('a held reply that fails to send keeps its images with its text, and one sent meanwhile waits behind it', async () => {
      const id = outsideSession('claude', '00000000-0000-4000-8000-0000000000e6', { lastTurn: 'in_progress', quietMs: 60_000 })
      let h: ReturnType<typeof holding>
      const continueRun = vi.fn(async () => {
        // Chad sends another while the held one is going out.
        h.held.hold(id, { text: 'Meanwhile', images: [{ path: '/m.png', mediaType: 'image/png' }] })
        throw new Error('Spawn failed')
      })
      h = holding({ ...deps, supervisor: { ...sup, continueRun, startRun: sup.startRun.bind(sup), readHistory: sup.readHistory.bind(sup) } })
      await replyWith(h.deps, { type: 'outside', id }, 'Hello', [png])
      setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW - 600_000, awaitingUser: false, jobsText: null, sig: 's10' })
      await h.held.sendDue()
      expect(continueRun).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ text: 'Hello', images: [saved('image/png', 'png')] }))
      expect(h.held.list(id)).toEqual([
        { text: 'Hello', shells: [], error: 'Spawn failed', images: [saved('image/png', 'png')] },
        { text: 'Meanwhile', shells: [], error: null, images: [{ path: '/m.png', mediaType: 'image/png' }] },
      ])
      h.held.dispose()
    })
  })

  it('refuses a blocked outside session before filing or sending anything', async () => {
    const id = outsideSession('codex', '019a0000-0000-7000-8000-0000000000b6', { lastTurn: 'in_progress' })
    await expect(replyToSession(deps, { type: 'outside', id }, msg('Now'))).rejects.toThrow('Its last turn never finished in the Codex app')
    expect(db.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 0 })
    expect(codex.calls).toEqual([])
  })
})

describe('recentFolders', () => {
  it('lists existing absolute folders newest first, each once, at most 12', () => {
    const dirs = Array.from({ length: 15 }, (_, i) => {
      const d = join(projects, `d${i}`)
      mkdirSync(d)
      return d
    })
    // Older to newer: d0 oldest. d3 appears twice (a run and an outside session), newest use wins.
    dirs.forEach((d, i) => upsertExternalSession(db, { provider: 'codex', nativeRef: `ref-${i}`, folder: d, title: null, firstMessage: 'x', lastActivityAt: 1000 + i }))
    const run = createRun(db, { instruction: 'x', provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: dirs[3]! })
    db.prepare('UPDATE runs SET started_at = 9000, last_event_at = 9000 WHERE id = ?').run(run.id)
    upsertExternalSession(db, { provider: 'codex', nativeRef: 'gone', folder: join(projects, 'deleted'), title: null, firstMessage: 'x', lastActivityAt: 5000 })
    upsertExternalSession(db, { provider: 'codex', nativeRef: 'rel', folder: 'relative', title: null, firstMessage: 'x', lastActivityAt: 6000 })
    const got = recentFolders(db, 'background')
    expect(got).toHaveLength(12)
    expect(got[0]).toBe(dirs[3])
    expect(new Set(got).size).toBe(12)
    expect(got.slice(1, 4)).toEqual([dirs[14], dirs[13], dirs[12]])
    expect(got).not.toContain(join(projects, 'deleted'))
  })

  it("leaves out every folder inside Orbit's data root (a shift item's worktree, the Tasks folder), however recent, and keeps the folder an item was added from", async () => {
    const { workspacesDir } = await import('../../src/main/shifts/workspace')
    const project = join(projects, 'project')
    const worktree = join(workspacesDir(), 'item-1', 'project')
    mkdirSync(project)
    mkdirSync(worktree, { recursive: true })
    mkdirSync(forYouHome(), { recursive: true })
    expect(worktree.startsWith(`${root}/`) && forYouHome().startsWith(`${root}/`)).toBe(true)
    upsertExternalSession(db, { provider: 'codex', nativeRef: 'source', folder: project, title: null, firstMessage: 'x', lastActivityAt: 1000 })
    upsertExternalSession(db, { provider: 'claude', nativeRef: 'tasks', folder: forYouHome(), title: null, firstMessage: 'x', lastActivityAt: 8000 })
    const run = createRun(db, { instruction: 'x', provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: worktree })
    db.prepare('UPDATE runs SET started_at = 9000, last_event_at = 9000 WHERE id = ?').run(run.id)
    expect(recentFolders(db, 'background')).toEqual([project])
  })

  it('lists a folder background work may not touch without checking it is there', async () => {
    const { setBackgroundAccess } = await import('../../src/main/backgroundAccess')
    const guarded = join(projects, 'guarded')
    const unchecked = join(guarded, 'not-there')
    upsertExternalSession(db, { provider: 'codex', nativeRef: 'g', folder: unchecked, title: null, firstMessage: 'x', lastActivityAt: 2000 })
    upsertExternalSession(db, { provider: 'codex', nativeRef: 'gone', folder: join(projects, 'deleted'), title: null, firstMessage: 'x', lastActivityAt: 1000 })
    const asked: string[] = []
    setBackgroundAccess((path) => {
      asked.push(path)
      return !path.startsWith(guarded)
    })
    // Were it checked, the missing folder would be dropped like the one outside it.
    expect(recentFolders(db, 'background')).toEqual([unchecked])
    expect(asked).toEqual([unchecked, join(projects, 'deleted')])
  })
})

describe('Scratch', () => {
  it('names a scratch folder as Claude desktop does, and nothing else', () => {
    expect(isScratchName('scratch-2026-12-04-a1b2c3')).toBe(true)
    for (const name of ['scratch', 'scratch-2026-12-04', 'scratch-2026-12-04-A1B2C3', 'scratch-2026-12-4-a1b2c3', 'scratch-2026-12-04-a1b2c3d', 'my-scratch-2026-12-04-a1b2c3', 'work'])
      expect(isScratchName(name), name).toBe(false)
  })

  it('makes a new folder under the root, named for the local date of now, each call its own', () => {
    const under = join(root, 'not-yet', 'scratch')
    // Late on the 5th local time: the name takes the local date, whatever the UTC date is.
    const now = new Date(2026, 0, 5, 23, 59)
    const a = newScratchFolder(under, now)
    const b = newScratchFolder(under, now)
    expect(dirname(a)).toBe(under)
    expect(basename(a)).toMatch(/^scratch-2026-01-05-[0-9a-f]{6}$/)
    expect(isScratchName(basename(a))).toBe(true)
    expect(existsSync(a)).toBe(true)
    expect(existsSync(b)).toBe(true)
    expect(b).not.toBe(a)
    expect(readdirSync(under).sort()).toEqual([basename(a), basename(b)].sort())
  })

  it('makes its folder under scratchRoot() by default', () => {
    const made = newScratchFolder()
    expect(scratchRoot()).toBe(join(root, 'scratch'))
    expect(dirname(made)).toBe(scratchRoot())
    expect(existsSync(made)).toBe(true)
  })

  it('starts a Scratch session in a new folder of its own under scratchRoot()', async () => {
    const targets: string[] = []
    const run = await startSession(deps, { ...valid(), folder: SCRATCH }, async (target, message) => {
      if ('folder' in target) targets.push(target.folder)
      return message
    })
    expect(dirname(run.folder!)).toBe(scratchRoot())
    expect(isScratchName(basename(run.folder!))).toBe(true)
    expect(existsSync(run.folder!)).toBe(true)
    // The CLI starts there; the message's command is read as any Scratch folder's, before the folder is made.
    expect(claude.callsOf('start')[0]!.cfg).toMatchObject({ folder: run.folder })
    expect(targets).toEqual([SCRATCH])
    const second = await startSession(deps, { ...valid(), folder: SCRATCH })
    expect(second.folder).not.toBe(run.folder)
    expect(readdirSync(scratchRoot())).toHaveLength(2)
  })

  it('makes no scratch folder for a start its command check refuses', async () => {
    await expect(
      startSession(deps, { ...valid(), folder: SCRATCH }, async () => {
        throw new Error('/gone is no longer available here')
      }),
    ).rejects.toThrow('/gone is no longer available here')
    expect(existsSync(scratchRoot()) ? readdirSync(scratchRoot()) : []).toEqual([])
  })

  it('removes the scratch folder of a start refused before its run was written', async () => {
    const startRun = vi.spyOn(deps.supervisor, 'startRun').mockRejectedValueOnce(new Error('Claude is not installed'))
    await expect(startSession(deps, { ...valid(), folder: SCRATCH })).rejects.toThrow('Claude is not installed')
    expect(startRun).toHaveBeenCalledTimes(1)
    expect(readdirSync(scratchRoot())).toEqual([])
    startRun.mockRestore()
  })

  it('leaves scratch folders out of the recent folders, but not a folder merely called scratch', () => {
    const ours = newScratchFolder()
    // Claude desktop's, outside Orbit's data root: left out by its name alone.
    const desktops = join(projects, 'claude-desktop', 'scratch-2026-11-30-0f0f0f')
    mkdirSync(desktops, { recursive: true })
    const called = join(projects, 'notes', 'scratch')
    mkdirSync(called, { recursive: true })
    const work = join(projects, 'work')
    mkdirSync(work)
    upsertExternalSession(db, { provider: 'claude', nativeRef: 'ours', folder: ours, title: null, firstMessage: 'x', lastActivityAt: 4000 })
    upsertExternalSession(db, { provider: 'claude', nativeRef: 'desktop', folder: desktops, title: null, firstMessage: 'x', lastActivityAt: 3000 })
    upsertExternalSession(db, { provider: 'claude', nativeRef: 'called', folder: called, title: null, firstMessage: 'x', lastActivityAt: 2000 })
    upsertExternalSession(db, { provider: 'claude', nativeRef: 'work', folder: work, title: null, firstMessage: 'x', lastActivityAt: 1000 })
    expect(recentFolders(db, 'background')).toEqual([called, work])
  })

  it('leaves out the folder a Scratch run started in', async () => {
    const work = join(projects, 'work')
    mkdirSync(work)
    const run = await startSession(deps, { ...valid(), folder: SCRATCH })
    await startSession(deps, { ...valid(), folder: work })
    expect(run.folder).not.toBe(work)
    expect(recentFolders(db, 'background')).toEqual([work])
  })
})

describe('SessionWatches', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function harness(paths: Map<string, string | null>) {
    const events: ChangeEvent[] = []
    const watches: { path: string; change: () => void; gone: () => void; closed: boolean }[] = []
    const w = new SessionWatches({
      resolve: async (ref) => paths.get(ref.id) ?? null,
      watchFile: (path, change, gone) => {
        const entry = { path, change, gone, closed: false }
        watches.push(entry)
        return { close: () => (entry.closed = true) }
      },
      broadcast: (e) => events.push(e),
      retryMs: 1000,
      retries: 3,
    })
    return { w, events, watches }
  }

  it('reads late accounting once on open, coalesces hidden writes and stops on close', async () => {
    let visible = true
    const refresh = vi.fn()
    let changed = () => {}
    const w = new SessionWatches({
      resolve: async () => ({ path: '/rec/r1', refresh }),
      inView: () => visible,
      watchFile: (_, change) => { changed = change; return { close: () => {} } },
      broadcast: () => {},
    })
    const ref = { type: 'run', id: 'r1' } as const
    await w.watch(ref)
    await w.watch(ref)
    expect(refresh).toHaveBeenCalledTimes(1)
    visible = false
    changed()
    await vi.runAllTimersAsync()
    changed()
    await vi.runAllTimersAsync()
    expect(refresh).toHaveBeenCalledTimes(1)
    visible = true
    w.resume()
    w.resume()
    expect(refresh).toHaveBeenCalledTimes(2)
    changed()
    changed()
    await vi.runAllTimersAsync()
    expect(refresh).toHaveBeenCalledTimes(3)
    w.unwatch(ref)
    changed()
    await vi.runAllTimersAsync()
    expect(refresh).toHaveBeenCalledTimes(3)
  })

  it('debounces writes into one thread broadcast per 150 ms', async () => {
    const { w, events, watches } = harness(new Map([['r1', '/rec/r1']]))
    await w.watch({ type: 'run', id: 'r1' })
    await w.watch({ type: 'run', id: 'r1' })
    expect(watches).toHaveLength(1)
    watches[0]!.change()
    watches[0]!.change()
    vi.advanceTimersByTime(149)
    expect(events).toEqual([])
    vi.advanceTimersByTime(1)
    expect(events).toEqual([{ kind: 'thread', key: 'run:r1' }])
    watches[0]!.change()
    vi.advanceTimersByTime(150)
    expect(events).toHaveLength(2)
  })

  it('unwatch closes the watch and drops a pending broadcast; closeAll closes every one', async () => {
    const { w, events, watches } = harness(new Map([['a', '/rec/a'], ['b', '/rec/b']]))
    await w.watch({ type: 'run', id: 'a' })
    await w.watch({ type: 'outside', id: 'b' })
    watches[0]!.change()
    w.unwatch({ type: 'run', id: 'a' })
    vi.advanceTimersByTime(500)
    expect(events).toEqual([])
    expect(watches[0]!.closed).toBe(true)
    expect(w.keys()).toEqual(['outside:b'])
    w.closeAll()
    expect(watches[1]!.closed).toBe(true)
    expect(w.keys()).toEqual([])
  })

  it('looks again for a record not found yet: a few short retries, then on refresh', async () => {
    const paths = new Map<string, string | null>([['r1', null]])
    const { w, watches } = harness(paths)
    await w.watch({ type: 'run', id: 'r1' })
    expect(watches).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(3000)
    expect(watches).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(5000)
    paths.set('r1', '/rec/r1')
    await vi.advanceTimersByTimeAsync(5000)
    expect(watches).toHaveLength(0)
    w.refresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(watches.map((x) => x.path)).toEqual(['/rec/r1'])
  })

  it('a watch that ends by itself broadcasts and is attached again', async () => {
    const { w, events, watches } = harness(new Map([['r1', '/rec/r1']]))
    await w.watch({ type: 'run', id: 'r1' })
    watches[0]!.gone()
    await vi.advanceTimersByTimeAsync(150)
    expect(watches).toHaveLength(2)
    expect(watches[0]!.closed).toBe(true)
    expect(events).toEqual([{ kind: 'thread', key: 'run:r1' }])
  })

  it('an unwatch while the path resolves attaches nothing', async () => {
    const { w, watches } = harness(new Map([['r1', '/rec/r1']]))
    const pending = w.watch({ type: 'run', id: 'r1' })
    w.unwatch({ type: 'run', id: 'r1' })
    await pending
    expect(watches).toHaveLength(0)
  })
})

describe('recordPathOf', () => {
  it('refreshes only the idle Copilot session that owns the watched journal', async () => {
    const run = createRun(db, { instruction: 'Test', provider: 'copilot', model: 'm', effort: null, permissionProfile: 'auto', folder: root })
    const nativeRef = 'aaaaaaaa-0000-4000-8000-000000000201'
    db.prepare('UPDATE runs SET native_ref = ? WHERE id = ?').run(nativeRef, run.id)
    deps.sources = [fakeSource('copilot', { recordPath: async ref => recordOf(ref) })]
    const read = vi.fn()
    const record = await recordPathOf(deps, { type: 'run', id: run.id }, read)
    if (!record || typeof record === 'string') throw new Error('Expected a Copilot usage refresh')
    record.refresh()
    expect(read).not.toHaveBeenCalled()
    setRunStatus(db, run.id, 'idle')
    record.refresh()
    expect(read).toHaveBeenCalledExactlyOnceWith(nativeRef)
    db.prepare('UPDATE runs SET native_ref = NULL WHERE id = ?').run(run.id)
    record.refresh()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it("resolves a run's record by its native ref and an outside session's by its own", async () => {
    const run = await startSession(deps, valid())
    expect(await recordPathOf(deps, { type: 'run', id: run.id })).toBeNull()
    setThread(run.nativeRef!)
    expect(await recordPathOf(deps, { type: 'run', id: run.id })).toBe(recordOf(run.nativeRef!))
    const ref = '019a0000-0000-7000-8000-0000000000c1'
    setThread(ref)
    const id = outsideSession('codex', ref)
    expect(await recordPathOf(deps, { type: 'outside', id })).toBe(recordOf(ref))
  })

  it("resolves a filed outside session by its run, and rejects an unknown session", async () => {
    const ref = '019a0000-0000-7000-8000-0000000000c2'
    setThread(ref)
    const id = outsideSession('codex', ref)
    await fileOutsideSession(db, id, { readHistory: async () => null, log: () => {} })
    expect(await recordPathOf(deps, { type: 'outside', id })).toBe(recordOf(ref))
    await expect(recordPathOf(deps, { type: 'run', id: 'nope' })).rejects.toThrow('Unknown run nope')
    await expect(recordPathOf(deps, { type: 'outside', id: 'nope' })).rejects.toThrow('Unknown outside session nope')
  })

  it('gives a compressed record like any other, so it is watched rather than looked for again as missing, and its thread reads', async () => {
    const ref = '019a0000-0000-7000-8000-0000000000c3'
    setThread(ref)
    compressThread(ref)
    const id = outsideSession('codex', ref)
    expect(await recordPathOf(deps, { type: 'outside', id })).toBe(recordOf(ref) + COMPRESSED_SUFFIX)
    expect((await sessionThread(deps, { type: 'outside', id })).thread).toEqual(THREAD)
  })
})

describe('claudeHandoffRefusal', () => {
  const NOW = Date.parse('2026-12-07T16:00:00Z')
  const ago = (ms: number) => new Date(NOW - ms).toISOString()
  const outside = (over: Partial<RunOutside> = {}): RunOutside => ({
    startedIn: 'terminal',
    driven: false,
    lastTurn: 'completed',
    recordActivityAt: ago(60 * 60_000),
    sessionStartedAt: null,
    processRunning: null,
    jobs: [],
    ...over,
  })
  const run = (over: Partial<Pick<Run, 'provider' | 'status' | 'outside'>> = {}): Pick<Run, 'provider' | 'status' | 'outside'> => ({
    provider: 'claude',
    status: 'idle',
    outside: null,
    ...over,
  })
  // The run's session row, as the reply routes read it: the Claude app's own id when it has the session, and whether a
  // live process outside Orbit holds it.
  const filed = (desktopSessionId: string | null, processRunning: boolean | null) => ({ provider: 'claude' as const, desktopSessionId, processRunning })
  const refusal = (r: ReturnType<typeof run>, f: ReturnType<typeof filed> | null) => claudeHandoffRefusal(r, f, NOW)

  it('lets an idle Claude run go to the Claude app', () => {
    expect(refusal(run(), null)).toBeNull()
    expect(refusal(run({ status: 'completed' }), filed(null, false))).toBeNull()
  })

  it('refuses while Orbit runs a turn in it: one app writes a session at a time', () => {
    expect(refusal(run({ status: 'running' }), null)).toBe(CLAUDE_HANDOFF_BUSY)
    expect(refusal(run({ status: 'running', outside: outside({ driven: true }) }), filed('local_x', true))).toBe(CLAUDE_HANDOFF_BUSY)
  })

  it('opens a session the Claude app already has, whatever runs it there', () => {
    expect(refusal(run({ status: 'running', outside: outside({ startedIn: 'claude', lastTurn: 'in_progress' }) }), filed('local_x', true))).toBeNull()
  })

  it('refuses a session another process holds live that the Claude app does not have: a terminal, even for a run Orbit started', () => {
    expect(refusal(run(), filed(null, true))).toBe(CLAUDE_HANDOFF_TERMINAL)
    expect(refusal(run({ outside: outside({ driven: true }) }), filed(null, true))).toBe(CLAUDE_HANDOFF_TERMINAL)
    expect(refusal(run({ status: 'running', outside: outside({ lastTurn: 'in_progress', processRunning: true }) }), filed(null, true))).toBe(CLAUDE_HANDOFF_TERMINAL)
  })

  it('refuses an observed session its record shows just written, though the registry saw no holder', () => {
    expect(refusal(run({ outside: outside({ recordActivityAt: ago(10_000) }) }), filed(null, null))).toBe(CLAUDE_HANDOFF_TERMINAL)
    expect(refusal(run({ outside: outside({ lastTurn: 'in_progress' }) }), filed(null, null))).toBe(CLAUDE_HANDOFF_TERMINAL)
    expect(refusal(run({ outside: outside() }), filed(null, false))).toBeNull()
  })

  it('says nothing for another provider: its app link is its own', () => {
    expect(refusal(run({ provider: 'codex', status: 'running' }), null)).toBeNull()
  })
})

// The worktree badge and git chip follow the folder a session works in now (session_work_folders); its shell commands
// (`!cmd`, the session's shell terminal) must run there too, or a session that moved from the main checkout into a
// worktree runs them against the main checkout.
describe('the folder a session runs shell commands in', () => {
  const sessions = () => {
    const wt = join(root, 'wt')
    mkdirSync(wt)
    const ref = '00000000-0000-4000-8000-0000000000e1'
    const runRef = '00000000-0000-4000-8000-0000000000e2'
    const outside = upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 })
    const run = createRun(db, {
      instruction: 'Placeholder ask', provider: 'claude', model: 'placeholder-model', effort: null,
      permissionProfile: 'auto', folder, nativeRef: runRef,
    })
    const refs: SessionRef[] = [{ type: 'outside', id: outside.id }, { type: 'run', id: run.id }]
    const move = () => {
      setWorkFolder(db, ref, folder, wt)
      setWorkFolder(db, runRef, folder, wt)
    }
    return { wt, refs, move }
  }
  const foldersOf = (refs: SessionRef[]) => refs.map((r) => sessionFolder(deps, r))

  it('is where the session started while it has not moved', () => {
    const { refs } = sessions()
    expect(foldersOf(refs)).toEqual([folder, folder])
  })

  it('is the worktree a session moved into, for an outside session and an Orbit run alike', () => {
    const { wt, refs, move } = sessions()
    move()
    expect(foldersOf(refs)).toEqual([wt, wt])
  })

  it("is the worktree of a session replied to from Orbit, read from its outside card and its run's alike", async () => {
    const { wt, refs, move } = sessions()
    const run = await fileOutsideSession(db, refs[0]!.id, { readHistory: async () => null })
    move()
    expect(resolveSession(db, refs[0]!)).toHaveProperty('run.id', run.id)
    expect(foldersOf([refs[0]!, { type: 'run', id: run.id }])).toEqual([wt, wt])
  })

  it('is where the session started once the worktree it moved into is removed (where a reply resumes it)', () => {
    const { wt, refs, move } = sessions()
    move()
    rmSync(wt, { recursive: true })
    expect(foldersOf(refs)).toEqual([folder, folder])
  })

  it('is refused when neither the worktree nor the started folder is there', () => {
    const { wt, refs, move } = sessions()
    move()
    rmSync(wt, { recursive: true })
    rmSync(folder, { recursive: true })
    for (const ref of refs) expect(() => sessionFolder(deps, ref)).toThrow(`Folder not found: ${folder}`)
  })
})

describe('session subagents', () => {
  it('routes list and page reads by the stored provider and native ref', async () => {
    const agent = { id: 'a1', name: 'Survey', status: 'working' as const, startedAt: null, lastActiveAt: null, step: null, workflowRunId: null, depth: 1 }
    const page = { messages: [], earlier: null }
    const subagents = vi.fn(async () => [agent])
    const subagentPage = vi.fn(async () => page)
    deps.sources = [fakeSource('claude', { subagents, subagentPage })]
    const ref = { type: 'outside', id: outsideSession('claude', 'claude-ref') } as const
    expect(await sessionSubagents(deps, ref)).toEqual([agent])
    expect(subagents).toHaveBeenCalledWith('claude-ref', NOW)
    expect(await sessionSubagentPage(deps, ref, 'a1', 'cursor')).toBe(page)
    expect(subagentPage).toHaveBeenCalledWith('claude-ref', 'a1', 'cursor')
  })

  it('distinguishes an unavailable list from an empty one and rejects unknown sessions', async () => {
    const subagents = vi.fn(async () => { throw new Error('disk unavailable') })
    deps.sources = [fakeSource('claude', { subagents }), fakeSource('codex')]
    deps.log = vi.fn()
    const ref = { type: 'outside', id: outsideSession('claude', 'claude-ref') } as const
    expect(await sessionSubagents(deps, ref)).toBeNull()
    expect(await sessionSubagents(deps, ref)).toBeNull()
    expect(deps.log).toHaveBeenCalledTimes(1)
    expect(await sessionSubagents(deps, { type: 'outside', id: outsideSession('codex', 'codex-ref') })).toEqual([])
    await expect(sessionSubagents(deps, { type: 'outside', id: 'unknown' })).rejects.toThrow('Unknown outside session')
  })
})
