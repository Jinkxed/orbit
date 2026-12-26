// @vitest-environment node
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sessionLink } from '../../../src/shared/orbitLinks'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { runRows } from '../../../src/main/outside/file'
import { dbPath } from '../../../src/main/paths'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { assertCommandsOnPath } from '../../../src/main/providers/common'
import { type SessionsDeps, startSession } from '../../../src/main/sessions'
import { listSideSessions, MAX_LIVE_SIDE_SESSIONS, REPLY_CHARS, liveUnder, orbitUpdateHandler, sessionCostText, sessionToolHandlers, topOf } from '../../../src/main/sessionTools/tools'
import { TurnWaits } from '../../../src/main/sessionTools/waits'
import { answerStartProposal, startProposals } from '../../../src/main/managedRequests'
import { NOTICE_BODY_CHARS, NOTICE_TITLE_CHARS, UPDATE_CHECK_TOOL, UPDATE_RESTART_TOOL, UPDATE_STATUS_TOOL } from '../../../src/main/sessionTools/mcp'
import type { NoticeOutcome, SessionNotice, ShowNotice } from '../../../src/main/notices'
import { scanSessionUsage } from '../../../src/main/cost/scan'
import { NO_TOKENS } from '../../../src/main/cost/types'
import { addRecordUsage, costOfSession } from '../../../src/main/store/costs'
import { type SessionRef, setScan } from '../../../src/main/store/scans'
import { git } from '../git/repo'
import { recordSources } from '../outside/fakeSources'
import { openDb } from '../../../src/main/store/db'
import { jobsText, markContinuedElsewhere, setOwnRecord, upsertExternalSession } from '../../../src/main/store/external'
import { appendEvent, getRun, openPending, setRunStatus } from '../../../src/main/store/runs'
import { StoppedBeforeSendError } from '../../../src/main/providers/types'
import { RunSupervisor } from '../../../src/main/supervisor'
import { availableDefault, DEFAULT_MODEL, supportsFast } from '../../../src/shared/models'
import { OPENROUTER_SHOWN_KEY } from '../../../src/shared/openrouter'
import { isObserved } from '../../../src/shared/outside'
import { runDisplayTitle, runState } from '../../../src/shared/runs'
import { OUTSIDE_STALE_AFTER_MS } from '../../../src/shared/status'
import { PARENT_NOT_STARTED } from '../../../src/shared/thread'
import type { BackgroundJob, CliProvider, Provider, Run } from '../../../src/shared/types'
import { DOT_PARENT_REF } from '../../../src/shared/dot'
import { AGENT_DEFAULT_KEY } from '../../../src/shared/agents'
import { setSetting } from '../../../src/main/store/settings'

let root: string
let folder: string
let db: DatabaseSync
let adapters: Record<Provider, FakeAdapter>
let deps: SessionsDeps
let chrome: boolean | undefined
let start: (runId: string, args: Record<string, unknown>) => Promise<string>
/** session_cost's read of records, for the tests that never call it. */
const NO_USAGE_READ = async () => {}
/** These tests make no waits, so no message is ever on its way for one to hold for. */
const NOTHING_ON_ITS_WAY = () => false

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-tools-'))
  // Orbit's data root beside the projects the sessions work in, as in a real install: never around them.
  process.env['ORBIT_HOME'] = join(root, 'orbit-data')
  folder = join(root, 'work')
  mkdirSync(folder)
  db = openDb(dbPath())
  adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }
  chrome = undefined
  const sup = new RunSupervisor(db, adapters, () => {}, {}, { chrome: () => chrome })
  deps = { db, supervisor: sup, sources: [], home: root, now: () => Date.now(), log: () => {}, folderChecks: macOSBlocks(async () => {}) }
  start = sessionToolHandlers(deps, NO_USAGE_READ, new TurnWaits(db, NOTHING_ON_ITS_WAY)).start
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** A run Orbit started (as the board's composer does), its turn running. */
async function session(over: Record<string, unknown> = {}): Promise<Run> {
  return startSession(deps, {
    provider: 'claude', model: 'claude-opus-5-5', effort: 'high', fast: false, folder, permissionProfile: 'auto', text: 'Placeholder parent ask', ...over,
  })
}

const parentRefOf = (id: string) => (db.prepare('SELECT parent_ref FROM runs WHERE id = ?').get(id) as { parent_ref: string | null }).parent_ref
const newestRun = () => getRun(db, (db.prepare('SELECT id FROM runs ORDER BY rowid DESC LIMIT 1').get() as { id: string }).id)!
const runCount = () => (db.prepare('SELECT count(*) AS n FROM runs').get() as { n: number }).n
const setStatus = (id: string, status: Run['status']) => db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, id)
/** How many side sessions run on the card `run` is on. */
const live = (run: Run) => liveUnder(db, topOf(db, run))
const liveCount = (run: Run) => live(run).length

describe('start_side_session', () => {
  it('starts a side session under the calling run, on its settings and permissions, with only the prompt, and links it', async () => {
    const parent = await session({ permissionProfile: 'full', fast: true })
    const text = await start(parent.id, { prompt: 'Fix the flaky login test' })
    const child = newestRun()
    expect(child.id).not.toBe(parent.id)
    expect(parentRefOf(child.id)).toBe(`claude:${parent.nativeRef}`)
    expect(child).toMatchObject({ provider: 'claude', model: 'claude-opus-5-5', effort: 'high', fast: true, folder, permissionProfile: 'full' })
    expect(adapters.claude.callsOf('start').at(-1)).toMatchObject({ firstMessage: 'Fix the flaky login test' })
    expect(adapters.claude.callsOf('start').at(-1)!.cfg).toMatchObject({ sessionTools: true })
    expect(adapters.claude.callsOf('start').at(-1)!.cfg.forkFrom).toBeUndefined()
    expect(text).toContain(sessionLink('claude', child.nativeRef!))
    expect(text).toMatch(/^Started side session ".+" on claude \(claude-opus-5-5\)/)
    // The board folds it under the caller's card.
    expect(runRows(db, root, []).find((r) => r.id === child.id)!.parentId).toBe(parent.id)
  })

  it('a side session an agent starts never gets extra folders, even when its parent has some', async () => {
    const extra = join(root, 'docs')
    mkdirSync(extra)
    const parent = await session({ extraFolders: [extra] })
    expect(getRun(db, parent.id)!.extraFolders).toEqual([realpathSync(extra)])
    await start(parent.id, { prompt: 'Fix the flaky login test' })
    expect(newestRun().extraFolders).toEqual([])
    // Orbit started it, so its config names the folders Orbit decided: none.
    expect(adapters.claude.callsOf('start').at(-1)!.cfg.extraFolders).toEqual([])
  })

  it('an auto parent never starts a full child: the profile is the parent\'s, whatever the agent passes', async () => {
    const parent = await session({ permissionProfile: 'auto' })
    await start(parent.id, { prompt: 'x', permissionProfile: 'full' })
    expect(newestRun().permissionProfile).toBe('auto')
  })

  it('another provider or model is picked from the parent\'s as the + button does', async () => {
    const parent = await session({ fast: true, effort: 'low' })
    await start(parent.id, { prompt: 'Review this with Codex', provider: 'codex' })
    const codexModel = DEFAULT_MODEL.codex.model
    // The parent's effort carries to another provider's model that takes it, as it does within one.
    expect(newestRun()).toMatchObject({ provider: 'codex', model: codexModel, effort: 'low', fast: supportsFast(codexModel) })
    expect(parentRefOf(newestRun().id)).toBe(`claude:${parent.nativeRef}`)
    // Within its provider the effort carries over to a model that takes it; fast only to one that offers it.
    await start(parent.id, { prompt: 'x', model: 'claude-sonnet-5-5' })
    expect(newestRun()).toMatchObject({ provider: 'claude', model: 'claude-sonnet-5-5', effort: 'low', fast: supportsFast('claude-sonnet-5-5') })
  })

  it('refuses bad arguments with why, starting nothing', async () => {
    const parent = await session()
    const before = runCount()
    await expect(start(parent.id, {})).rejects.toThrow(/prompt is required/)
    await expect(start(parent.id, { prompt: '   ' })).rejects.toThrow(/prompt is required/)
    await expect(start(parent.id, { prompt: 'x', provider: 'copilot' })).rejects.toThrow('interactively')
    await expect(start(parent.id, { prompt: 'x', model: 'copilot-default' })).rejects.toThrow('interactively')
    await expect(start(parent.id, { prompt: 'x', provider: 'openai' })).rejects.toThrow(/provider must be one of/)
    await expect(start(parent.id, { prompt: 'x', provider: 'codex', model: 'claude-opus-5-5' })).rejects.toThrow('claude-opus-5-5 is not a codex model Orbit knows')
    await expect(start(parent.id, { prompt: 'x', folder: 'relative/path' })).rejects.toThrow(/absolute path/)
    await expect(start(parent.id, { prompt: 'x', folder: join(folder, 'missing') })).rejects.toThrow(/is not a folder that exists/)
    await expect(start('no-such-run', { prompt: 'x' })).rejects.toThrow(/no record of this session/)
    expect(runCount()).toBe(before)
  })

  it('a side session that fails to start is reported as failed, with its reason', async () => {
    const parent = await session()
    adapters.claude.startError = new Error('claude not found on PATH')
    await expect(start(parent.id, { prompt: 'x' })).rejects.toThrow(/did not start: .*claude not found on PATH/)
  })

  it('reports a repeated identical launch failure and clears it after a successful start', async () => {
    const parent = await session()
    const input = { prompt: 'Fixture task' }
    adapters.claude.startError = new Error('Fixture start failed')
    const attempt = (target = {}) => start(parent.id, { ...input, ...target }).then(() => '', (err: Error) => err.message)
    expect(await attempt()).toBe('The side session did not start: Fixture start failed')
    expect(await attempt({ provider: parent.provider, model: parent.model, folder })).toMatch(/Fixture start failed\n\nThe same launch failed again.*list_side_sessions/)
    expect(adapters.claude.callsOf('start')).toHaveLength(3)
    adapters.claude.startError = undefined
    await expect(start(parent.id, { ...input, provider: parent.provider })).resolves.toMatch(/^Started side session/)
    adapters.claude.startError = new Error('Fixture start failed')
    expect(await attempt()).toBe('The side session did not start: Fixture start failed')
  })

  it('checks a linked worktree and declared executables before creating a run', async () => {
    const parent = await session()
    const worktree = join(folder, 'checkout')
    const gitCommon = join(root, 'fixture.git')
    const gitDir = join(gitCommon, 'worktrees', 'checkout')
    const bin = join(root, 'bin')
    mkdirSync(bin)
    mkdirSync(worktree)
    writeFileSync(join(worktree, '.git'), `gitdir: ${gitDir}\n`)
    adapters.codex.checkLaunch = async (commands) => assertCommandsOnPath(commands, { PATH: bin })
    const input = { prompt: 'Fixture task', folder: worktree, provider: 'codex', requiredCommands: ['fixture-tool'] }
    await expect(start(parent.id, input)).rejects.toThrow(/Git metadata is missing or invalid/)
    mkdirSync(gitDir, { recursive: true })
    mkdirSync(join(gitCommon, 'objects'))
    writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/fixture\n')
    await expect(start(parent.id, input)).rejects.toThrow(/Git metadata is missing or invalid/)
    writeFileSync(join(gitDir, 'commondir'), '../../missing\n')
    await expect(start(parent.id, input)).rejects.toThrow(/Git metadata is missing or invalid/)
    mkdirSync(join(root, 'alternate.git', 'objects'), { recursive: true })
    rmSync(join(gitCommon, 'objects'), { recursive: true })
    writeFileSync(join(gitDir, 'commondir'), '../../../alternate.git\n')
    await expect(start(parent.id, input)).rejects.toThrow(/missing from the provider's PATH: fixture-tool/)
    expect(runCount()).toBe(1)
    expect(adapters.codex.callsOf('start')).toHaveLength(0)
    writeFileSync(join(bin, 'fixture-tool'), '', { mode: 0o755 })
    await expect(start(parent.id, input)).resolves.toMatch(/^Started side session/)
    expect(adapters.codex.callsOf('start')[0].cfg.permissionProfile).toBe(parent.permissionProfile)
  })

  it('checks a known Chrome restriction and allows browser capability when its availability is unknown', async () => {
    const parent = await session()
    chrome = false
    await expect(start(parent.id, { prompt: 'Fixture task', provider: 'codex', requiredCapabilities: ['chrome'] }))
      .rejects.toThrow(/Chrome, which is turned off for codex/)
    expect(runCount()).toBe(1)
    expect(adapters.codex.callsOf('start')).toHaveLength(0)
    await expect(start(parent.id, { prompt: 'Fixture task', provider: 'codex', requiredCapabilities: ['browser'] }))
      .resolves.toMatch(/could not verify access.*\(browser\)/)
    expect(adapters.codex.callsOf('start')).toHaveLength(1)
    expect(adapters.codex.callsOf('start')[0].cfg.chrome).toBe(false)
    chrome = true
    await expect(start(parent.id, { prompt: 'Fixture task', provider: 'codex', requiredCapabilities: ['chrome'] }))
      .resolves.toMatch(/could not verify access.*\(chrome\)/)
  })

  it('checks connector requirements against inherited refusals before launch and at delivery', async () => {
    const { recordTrackerRefusal, saveTrackerPolicy, REFUSAL } = await import('../../../src/main/tickets/policy')
    const parent = await session()
    const sup = new RunSupervisor(db, adapters, () => {})
    const launch = sessionToolHandlers({ ...deps, supervisor: sup }, NO_USAGE_READ, new TurnWaits(db, NOTHING_ON_ITS_WAY)).start
    const retired = ['create_linear_ticket', 'complete_linear_ticket', 'mcp__orbit__create_linear_ticket']
    for (const name of retired) {
      await expect(launch(parent.id, { prompt: 'Fixture task', requiredCapabilities: [name] })).rejects.toThrow('retired')
    }
    expect(runCount()).toBe(1)
    const args = { prompt: 'Fixture task', requiredCapabilities: ['connector.linear.create_issue'] }
    await expect(launch(parent.id, args)).resolves.toContain('could not verify access')
    const duringLaunch = vi.fn(async () => { recordTrackerRefusal(db, 'claude', parent.nativeRef!) })
    adapters.claude.checkModel = duringLaunch
    await expect(launch(parent.id, args)).rejects.toThrow(new Error(REFUSAL))
    // The next attempt is rejected before launch checks.
    await expect(launch(parent.id, args)).rejects.toThrow(new Error(REFUSAL))
    saveTrackerPolicy(db, { folder }, { destination: { kind: 'Other', name: 'Demo Board' }, rules: {} })
    for (const name of [...retired, 'connector.linear.create_issue', 'connector.work-linear.read', 'connector.asana.create_task', 'connector.demo-board.add_record']) {
      await expect(launch(parent.id, { ...args, requiredCapabilities: [name] })).rejects.toThrow(new Error(REFUSAL))
    }
    const nested = newestRun()
    const subfolder = join(folder, 'nested')
    mkdirSync(subfolder)
    db.prepare('UPDATE runs SET folder = ? WHERE id = ?').run(subfolder, nested.id)
    await expect(launch(nested.id, { ...args, requiredCapabilities: ['connector.demo-board.add_record'] })).rejects.toThrow(new Error(REFUSAL))
    expect(duringLaunch).toHaveBeenCalledTimes(1)
    expect(runCount()).toBe(2)
  })

  it('checks explicit bindings once before launch, without probing external access or changing provider', async () => {
    const parent = await session()
    const exposedTools = vi.fn(() => ['notify'])
    const sup = new RunSupervisor(db, adapters, () => {}, {}, { exposedTools })
    const launch = sessionToolHandlers({ ...deps, supervisor: sup }, NO_USAGE_READ, new TurnWaits(db, NOTHING_ON_ITS_WAY)).start
    const args = { provider: 'codex', prompt: 'Fixture task', requiredCommands: ['example'] }
    const check = vi.fn(async () => {})
    adapters.codex.checkLaunch = check
    await expect(launch(parent.id, { ...args, requiredCapabilities: ['set_reminder'] })).rejects.toThrow(/set_reminder.*not available/)
    expect(check).not.toHaveBeenCalled()
    expect(runCount()).toBe(1)
    await expect(launch(parent.id, { ...args, requiredCapabilities: ['notify', 'notify', 'browser', 'external'] }))
      .resolves.toMatch(/Commands found: example.*Orbit tools listed: notify.*could not verify access.*\(browser, external\)/)
    expect(exposedTools).toHaveBeenCalledTimes(2)
    expect(check.mock.calls).toEqual([[['example']]])
    expect(adapters.codex.callsOf('start')).toHaveLength(1)
    expect(adapters.gemini.callsOf('start')).toHaveLength(0)
    await expect(launch(parent.id, { ...args, workspace: 'scratch', inputs: ['missing-file'], requiredCapabilities: ['set_reminder'] }))
      .rejects.toThrow(/set_reminder.*not available/)
    expect(check).toHaveBeenCalledTimes(1)
    await expect(sup.checkSideLaunch('gemini', [], ['chrome'])).rejects.toThrow(/does not support/)
  })

  it('hands each side session only its explicit connector requirements on the chosen provider', async () => {
    const parent = await session({ text: 'Parent-only context about connector.example.write' })
    const check = vi.spyOn(deps.supervisor as RunSupervisor, 'checkSideLaunch')
    const snapshot = vi.fn()
    Object.assign(adapters.claude, { connectorSnapshot: snapshot })
    Object.assign(adapters.codex, { connectorSnapshot: snapshot })

    const prompt = 'Review the fixture issues'
    await expect(start(parent.id, { prompt, provider: 'codex', requiredCapabilities: ['connector.linear.read', 'notify', 'connector.linear.read'] }))
      .resolves.toMatch(/^Started side session/)
    expect(check).toHaveBeenLastCalledWith('codex', [], ['connector.linear.read', 'notify'])
    const child = newestRun()
    expect(runDisplayTitle(child)).toBe(prompt)
    const first = adapters.codex.callsOf('start')[0]!
    expect(first.cfg).toMatchObject({ permissionProfile: parent.permissionProfile, folder: realpathSync(folder) })
    expect(first.firstMessage).toContain(`${prompt}\n\nRequired connector operations for this task: connector.linear.read.`)
    expect(first.firstMessage).toContain('An unverified Orbit hint alone is inconclusive.')
    expect(first.firstMessage).toContain('verify the required operation, account and scope with your own provider before use')
    expect(first.firstMessage).toContain('grants no access or approval')
    expect(first.firstMessage).not.toMatch(/notify|example\.write/)

    await start(child.id, {
      prompt: 'Read the fixture notes', workspace: 'scratch', requiredCapabilities: ['connector.fixture-notes.read'],
    })
    expect(check).toHaveBeenLastCalledWith('codex', [], ['connector.fixture-notes.read'])
    const nested = adapters.codex.callsOf('start')[1]!.firstMessage
    expect(nested).toContain('Orbit Scratch workspace.')
    expect(nested).toContain('Required connector operations for this task: connector.fixture-notes.read.')
    expect(nested).not.toContain('connector.linear.read')

    const ordinary = 'Mention connector.linear.read without requiring it'
    await start(child.id, { prompt: ordinary })
    expect(adapters.codex.callsOf('start')[2]!.firstMessage).toBe(ordinary)
    expect(snapshot).not.toHaveBeenCalled()
  })

  it('rejects malformed connector requirements before preflight or side-session creation', async () => {
    const parent = await session()
    const check = vi.spyOn(deps.supervisor as RunSupervisor, 'checkSideCapabilities')
    for (const requirement of [
      'connector', 'Connector.linear.read', 'connector.linear', 'connector.Linear.read', 'connector.linear.Read',
      'connector..read', 'connector.linear.read.extra', 'connector.linear.*', 'connector.linear/read',
      'connector.linear.read --all', 'connector.linear.read\n', 'connector.linear.read+write',
      `connector.${'a'.repeat(50)}.read`,
    ]) {
      await expect(start(parent.id, { prompt: 'Fixture task', workspace: 'scratch', requiredCapabilities: [requirement] }), requirement)
        .rejects.toThrow(/requiredCapabilities/)
    }
    await expect(start(parent.id, { prompt: 'Fixture task', requiredCapabilities: Array(17).fill('connector.linear.read') }))
      .rejects.toThrow(/requiredCapabilities/)
    expect(check).not.toHaveBeenCalled()
    expect(runCount()).toBe(1)
  })

  it('a side session a Stop kept from getting its task is reported as such: nothing reached it', async () => {
    const parent = await session()
    adapters.claude.startError = new StoppedBeforeSendError()
    await expect(start(parent.id, { prompt: 'x' })).rejects.toThrow('The side session was stopped before its task was sent, so nothing reached it')
  })

  it('a side session that got its task and was stopped at once is reported as started, with the Stop', async () => {
    const parent = await session()
    for (const left of [{ status: 'starting' }, { status: 'running', stopping: true }, { status: 'interrupted' }] as const) {
      // The supervisor as it answers once its task was sent, while (or after) Chad's Stop settles the new run.
      const settling = Object.create(deps.supervisor) as RunSupervisor
      settling.startRun = async (...a: Parameters<RunSupervisor['startRun']>) => ({ ...(await deps.supervisor.startRun(...a)), ...left })
      const startWhileStopping = sessionToolHandlers({ ...deps, supervisor: settling }, NO_USAGE_READ, new TurnWaits(db, NOTHING_ON_ITS_WAY)).start
      await expect(startWhileStopping(parent.id, { prompt: 'x' }), JSON.stringify(left)).resolves.toMatch(
        /^Started side session .* A Stop was made on it as it started; check list_side_sessions for where it stands\.$/,
      )
    }
    // An ordinary start says nothing of a Stop.
    await expect(start(parent.id, { prompt: 'x' })).resolves.not.toMatch(/A Stop was made/)
  })

  it('a run is told its side session shows under it in Orbit', async () => {
    const parent = await session()
    await expect(start(parent.id, { prompt: 'x' })).resolves.toMatch(/ runs on its own and shows under this session in Orbit\./)
  })
})

describe('the folder a side session works in', () => {
  /** A folder outside the parent's, and a symlink to it at `link` inside the parent's. */
  const outsideWithLink = (): string => {
    const outside = join(root, 'elsewhere')
    mkdirSync(outside)
    symlinkSync(outside, join(folder, 'link'))
    return outside
  }

  it('an auto parent may name its own folder or one inside it, and the side session works in it as checked (its real path)', async () => {
    const parent = await session()
    const inside = join(folder, 'packages', 'api')
    mkdirSync(inside, { recursive: true })
    symlinkSync(inside, join(folder, 'api-link'))
    await start(parent.id, { prompt: 'x', folder: inside })
    expect(newestRun().folder).toBe(realpathSync(inside))
    await start(parent.id, { prompt: 'x', folder: join(folder, 'api-link') })
    expect(newestRun().folder).toBe(realpathSync(inside))
    await start(parent.id, { prompt: 'x', folder })
    expect(newestRun().folder).toBe(realpathSync(folder))
  })

  it('a Claude auto parent may name a folder outside its own (auto is a per-action check, not a folder fence), never a protected one', async () => {
    const parent = await session()
    const outside = outsideWithLink()
    await start(parent.id, { prompt: 'x', folder: outside })
    expect(newestRun().folder).toBe(realpathSync(outside))
    expect(newestRun().provider).toBe('claude')
    await start(parent.id, { prompt: 'x', folder: join(folder, 'link') })
    expect(newestRun().folder).toBe(realpathSync(outside))
    const before = runCount()
    for (const protectedDir of [join(outside, '.git'), join(outside, '.claude'), join(outside, 'Library')]) {
      mkdirSync(protectedDir, { recursive: true })
      const message = await start(parent.id, { prompt: 'x', folder: protectedDir }).then(() => 'started', (err: Error) => err.message)
      expect(message, protectedDir).toMatch(/is, or leads into, a protected location/)
      expect(message, protectedDir).toContain('click + (New child session)')
    }
    expect(runCount()).toBe(before)
  })

  it('an agent may not hand a side session the home folder or above it, nor a Codex side session its Claude parent\'s home folder', async () => {
    const parent = await session()
    const atHome = await session({ folder: root })
    const before = runCount()
    // deps.home is the test's root; the parent's folder sits inside it.
    // (A Codex side session there is refused sooner, as outside its parent's folder.)
    for (const broad of [root, dirname(root), sep]) {
      const message = await start(parent.id, { prompt: 'x', folder: broad }).then(() => 'started', (err: Error) => err.message)
      expect(message, broad).toMatch(/is the home folder or above it/)
      expect(message, broad).toContain('click + (New child session)')
    }
    // A Claude parent at home: a Codex side session there would write anywhere in it unchecked, named or by default.
    for (const folder of [root, undefined]) {
      const message = await start(atHome.id, { prompt: 'x', provider: 'codex', ...(folder ? { folder } : {}) }).then(() => 'started', (err: Error) => err.message)
      expect(message, String(folder)).toMatch(/is the home folder or above it, and Codex's sandbox writes anywhere/)
    }
    expect(runCount()).toBe(before)
    // A Claude side session there checks each action, as its parent does.
    await expect(start(atHome.id, { prompt: 'x', folder: root })).resolves.toMatch(/^Started side session/)
    await expect(start(atHome.id, { prompt: 'x' })).resolves.toMatch(/^Started side session/)
  })

  it('a Claude auto parent may name a sibling worktree (under another .claude), never a folder that is itself protected', async () => {
    const parent = await session()
    const sibling = join(root, 'repo', '.claude', 'worktrees', 'b')
    mkdirSync(sibling, { recursive: true })
    await expect(start(parent.id, { prompt: 'x', folder: sibling })).resolves.toMatch(/^Started side session/)
    expect(newestRun().folder).toBe(realpathSync(sibling))
    const codexWorktree = join(root, '.codex', 'worktrees', 'abc1', 'repo')
    mkdirSync(codexWorktree, { recursive: true })
    await expect(start(parent.id, { prompt: 'x', folder: codexWorktree })).resolves.toMatch(/^Started side session/)
    const before = runCount()
    // Deep inside a protected folder is protected too, as is a protected folder inside a worktree.
    for (const protectedDir of [
      join(root, 'repo', '.git'),
      join(root, '.ssh'),
      join(root, 'Library', 'LaunchAgents'),
      join(root, 'repo', '.claude'),
      join(root, '.claude', 'skills', 'x'),
      join(root, '.config', 'git', 'hooks'),
      join(root, '.claude', 'worktree-notes'),
      join(sibling, '.git', 'hooks'),
      join(root, 'repo', '.git', 'worktrees', 'b'),
      join(root, '.claude', 'worktrees'),
      join(root, '.ssh', 'worktrees', 'x'),
      join(root, '.ssh', '.claude', 'worktrees', 'x'),
    ]) {
      mkdirSync(protectedDir, { recursive: true })
      await expect(start(parent.id, { prompt: 'x', folder: protectedDir }), protectedDir).rejects.toThrow(/is, or leads into, a protected location/)
    }
    expect(runCount()).toBe(before)
  })

  /** Answers the one start proposal waiting in run `runId` as the user would, once a start call has made it. */
  const answerProposal = async (runId: string, accept: boolean) => {
    const [proposal] = await vi.waitFor(() => {
      const open = startProposals(db, runId)
      expect(open).toHaveLength(1)
      return open
    })
    answerStartProposal(db, runId, proposal!.id, accept)
    return proposal!
  }

  it.each(['codex', 'gemini'] as const)('a Claude auto parent proposes a %s side session outside its folder (it would write there unchecked) and starts it only once the user approves', async (provider) => {
    const parent = await session()
    const outside = outsideWithLink()
    const before = runCount()
    // Inside its folder, a Codex or Antigravity side session goes without asking.
    await expect(start(parent.id, { prompt: 'x', folder, provider })).resolves.toMatch(/^Started side session/)
    expect(startProposals(db, parent.id)).toEqual([])
    // Nothing the user typed named the folder outside it: the call waits on the user, and a decline refuses it.
    const refused = start(parent.id, { prompt: 'Check the outside notes.', folder: outside, provider })
    expect(await answerProposal(parent.id, false)).toMatchObject({ provider, folder: realpathSync(outside), task: 'Check the outside notes.' })
    const message = await refused.then(() => 'started', (err: Error) => err.message)
    expect(message).toMatch(/^The user declined starting a .* side session in /)
    expect(message).not.toContain('click +')
    expect(runCount()).toBe(before + 1)
    const approved = start(parent.id, { prompt: 'Check the outside notes.', folder: outside, provider })
    await answerProposal(parent.id, true)
    await expect(approved).resolves.toMatch(/^Started side session/)
    expect(newestRun()).toMatchObject({ provider, folder: realpathSync(outside) })
    // The home folder, above it, and protected locations are refused outright: never put to the user.
    const ssh = join(root, '.ssh')
    mkdirSync(ssh)
    await expect(start(parent.id, { prompt: 'x', folder: root, provider })).rejects.toThrow(/is the home folder or above it/)
    await expect(start(parent.id, { prompt: 'x', folder: ssh, provider })).rejects.toThrow(/protected location/)
    expect(startProposals(db, parent.id)).toEqual([])
  })

  it('an auto parent can delegate into a named worktree in its repo, but not protected folders around or inside it', async () => {
    const parent = await session({ provider: 'codex', model: DEFAULT_MODEL.codex.model })
    await git(folder, 'init', '-q', '-b', 'main')
    await git(folder, 'commit', '--allow-empty', '-qm', 'Initial')
    const trees = join(realpathSync(folder), '.claude', 'worktrees')
    const tree = join(trees, 'feature')
    await git(folder, 'worktree', 'add', '-q', '-b', 'topic', tree)
    const inside = join(tree, 'src')
    mkdirSync(inside, { recursive: true })
    for (const target of [tree, inside]) {
      await expect(start(parent.id, { prompt: 'x', folder: target })).resolves.toMatch(/^Started side session/)
      expect(newestRun().folder).toBe(realpathSync(target))
    }

    const hooks = join(folder, '.git', 'hooks')
    mkdirSync(hooks, { recursive: true })
    symlinkSync(hooks, join(tree, 'link'))
    const copy = join(trees, 'copy')
    mkdirSync(copy)
    copyFileSync(join(tree, '.git'), join(copy, '.git'))
    const before = runCount()
    for (const target of [
      trees, copy, join(trees, 'ordinary'), join(trees, '.git'), join(folder, '.claude', 'skills'),
      join(folder, '.git', '.claude', 'worktrees', 'x'),
      join(tree, '.claude'), join(tree, '.github'), hooks, join(tree, 'link'),
    ]) {
      mkdirSync(target, { recursive: true })
      await expect(start(parent.id, { prompt: 'x', folder: target }), target).rejects.toThrow(/protected location/)
    }
    // A valid object store elsewhere passes the general liveness check, but doesn't belong to this repo.
    const other = join(root, 'other.git')
    mkdirSync(join(other, 'objects'), { recursive: true })
    writeFileSync(join(folder, '.git', 'worktrees', 'feature', 'commondir'), other + '\n')
    await expect(start(parent.id, { prompt: 'x', folder: tree })).rejects.toThrow(/protected location/)
    expect(runCount()).toBe(before)
  })

  it('a Claude auto parent in a worktree (under .claude) may name its own folder or one inside it', async () => {
    const worktree = join(folder, '.claude', 'worktrees', 'x')
    mkdirSync(join(worktree, 'packages', 'api'), { recursive: true })
    const parent = await session({ folder: worktree })
    await expect(start(parent.id, { prompt: 'x', folder: join(worktree, 'packages', 'api') })).resolves.toMatch(/^Started side session/)
    expect(newestRun().folder).toBe(realpathSync(join(worktree, 'packages', 'api')))
  })

  it.each(['codex', 'gemini'] as const)('a %s auto parent asks the user before a folder outside its own, even through a symlink inside it, starting nothing they decline', async (provider) => {
    const parent = await session({ provider, model: DEFAULT_MODEL[provider].model })
    const outside = outsideWithLink()
    const before = runCount()
    for (const target of [outside, join(folder, 'link')]) {
      const refused = start(parent.id, { prompt: 'x', folder: target })
      // The proposal names the folder as Orbit would start it there: the symlink's real target.
      expect(await answerProposal(parent.id, false)).toMatchObject({ folder: realpathSync(outside) })
      await expect(refused).rejects.toThrow('The user declined')
    }
    // A sibling whose name starts with the parent folder's is outside it, not a prefix match.
    mkdirSync(`${folder}-sibling`)
    const sibling = start(parent.id, { prompt: 'x', folder: `${folder}-sibling` })
    expect(await answerProposal(parent.id, false)).toMatchObject({ folder: realpathSync(`${folder}-sibling`) })
    await expect(sibling).rejects.toThrow('The user declined')
    expect(runCount()).toBe(before)
  })

  it('an auto parent may not place a side session in a protected location inside its folder (edits there ask the user)', async () => {
    const parent = await session()
    const before = runCount()
    // .github, .config and Library start protected sequences (.github/workflows, .config/git, Library/LaunchAgents):
    // rooted there, the rest of the sequence would be all a path holds, and would not match.
    for (const protectedDir of [
      join(folder, '.git'),
      join(folder, '.git', 'hooks'),
      join(folder, '.github', 'workflows'),
      join(folder, '.github', 'copilot'),
      join(folder, '.copilot'),
      join(folder, '.claude'),
      join(folder, '.github'),
      join(folder, 'sub', '.config'),
      join(folder, 'Library'),
    ]) {
      mkdirSync(protectedDir, { recursive: true })
      await expect(start(parent.id, { prompt: 'x', folder: protectedDir }), protectedDir).rejects.toThrow(/is, or leads into, a protected location/)
    }
    expect(runCount()).toBe(before)
    // Ordinary folders beside them still go, one named like a protected file (.profile) or file prefix (.envoy) too:
    // file-name rules are for files.
    for (const ordinary of [join(folder, '.github', 'docs'), join(folder, '.envoy'), join(folder, '.profile')]) {
      mkdirSync(ordinary, { recursive: true })
      await expect(start(parent.id, { prompt: 'x', folder: ordinary }), ordinary).resolves.toMatch(/^Started side session/)
    }
  })

  it('says so when a fenced parent\'s own folder is gone, not that the named one is missing, whether or not it exists', async () => {
    const parent = await session({ provider: 'codex', model: DEFAULT_MODEL.codex.model })
    const other = join(root, 'other')
    mkdirSync(other)
    rmSync(folder, { recursive: true })
    await expect(start(parent.id, { prompt: 'x', folder: other })).rejects.toThrow(/This session's own folder .* is gone/)
    await expect(start(parent.id, { prompt: 'x', folder: join(root, 'missing') })).rejects.toThrow(/This session's own folder .* is gone/)
    await expect(start(parent.id, { prompt: 'x' })).rejects.toThrow(/This session's own folder .* is gone/)
  })

  it('a Claude parent whose folder is gone (a shipped worktree) may still start a Claude side session elsewhere', async () => {
    const parent = await session()
    const other = join(root, 'other')
    mkdirSync(other)
    rmSync(folder, { recursive: true })
    await expect(start(parent.id, { prompt: 'x', folder: other })).resolves.toMatch(/^Started side session/)
    await expect(start(parent.id, { prompt: 'x', folder: other, provider: 'codex' })).rejects.toThrow(/This session's own folder .* is gone/)
    await expect(start(parent.id, { prompt: 'x' })).rejects.toThrow(/This session's own folder .* is gone/)
  })

  it('a full parent may name any folder', async () => {
    const parent = await session({ permissionProfile: 'full' })
    const outside = join(root, 'elsewhere')
    mkdirSync(outside)
    await start(parent.id, { prompt: 'x', folder: outside })
    expect(newestRun()).toMatchObject({ folder: outside, permissionProfile: 'full' })
  })
})

describe('the provider a side session runs on', () => {
  const MODEL: Record<CliProvider, string> = { claude: 'claude-opus-5-5', codex: DEFAULT_MODEL.codex.model, gemini: DEFAULT_MODEL.gemini.model, copilot: DEFAULT_MODEL.copilot.model }
  const parentOn = (provider: CliProvider, permissionProfile = 'auto') => session({ provider, model: MODEL[provider], effort: null, permissionProfile })

  it('any provider\'s auto session starts a side session on any provider, on its own auto profile', async () => {
    for (const from of ['claude', 'codex', 'gemini'] as const) {
      const parent = await parentOn(from)
      for (const to of ['claude', 'codex', 'gemini'] as const) {
        await expect(start(parent.id, { prompt: 'x', provider: to }), `${from} -> ${to}`).resolves.toMatch(/^Started side session/)
        expect(newestRun()).toMatchObject({ provider: to, permissionProfile: 'auto' })
      }
    }
  })

  it('a model named without a provider runs on that model\'s provider', async () => {
    const parent = await parentOn('codex')
    await start(parent.id, { prompt: 'x', model: 'claude-opus-5-5' })
    expect(newestRun()).toMatchObject({ provider: 'claude', model: 'claude-opus-5-5' })
  })

  it('runs get the session tools only while the supervisor is told they are served, asked again for each run', async () => {
    let served = false
    const sup = new RunSupervisor(db, adapters, () => {}, {}, { sessionTools: () => served })
    const startOne = () => startSession({ ...deps, supervisor: sup }, { provider: 'claude', model: 'claude-opus-5-5', effort: null, fast: false, folder, permissionProfile: 'auto', text: 'x' })
    await startOne()
    expect(adapters.claude.callsOf('start').at(-1)!.cfg).not.toHaveProperty('sessionTools')
    served = true
    await startOne()
    expect(adapters.claude.callsOf('start').at(-1)!.cfg).toMatchObject({ sessionTools: true })
  })

  it("runs get their provider's Chrome as each starts, and none when the provider's setting decides none", async () => {
    const chrome: Partial<Record<string, boolean>> = { claude: true, codex: false }
    const asked: string[] = []
    const sup = new RunSupervisor(db, adapters, () => {}, {}, { chrome: (p) => (asked.push(p), chrome[p]) })
    const startOn = (provider: 'claude' | 'codex', model: string) =>
      startSession({ ...deps, supervisor: sup }, { provider, model, effort: null, fast: false, folder, permissionProfile: 'auto', text: 'x' })
    await startOn('claude', 'claude-opus-5-5')
    await startOn('codex', DEFAULT_MODEL.codex.model)
    expect(adapters.claude.callsOf('start').at(-1)!.cfg).toMatchObject({ chrome: true })
    expect(adapters.codex.callsOf('start').at(-1)!.cfg).toMatchObject({ chrome: false })
    expect(asked).toEqual(['claude', 'codex'])
    delete chrome['claude']
    await startOn('claude', 'claude-opus-5-5')
    expect(adapters.claude.callsOf('start').at(-1)!.cfg).not.toHaveProperty('chrome')
  })

  it('a parent on a model Orbit no longer lists starts its side session on its provider\'s default model', async () => {
    const parent = await session()
    db.prepare('UPDATE runs SET model = ? WHERE id = ?').run('claude-retired-1', parent.id)
    await start(parent.id, { prompt: 'x' })
    expect(newestRun()).toMatchObject({ provider: 'claude', model: DEFAULT_MODEL.claude.model })
  })

  it("a side session on another provider starts on the Settings default when it is that provider's, at the parent's effort", async () => {
    const parent = await session({ effort: 'low' })
    setSetting(db, AGENT_DEFAULT_KEY, JSON.stringify({ model: 'gpt-6.2-astra', effort: 'ultra', fast: false }))
    await start(parent.id, { prompt: 'x', provider: 'codex' })
    expect(newestRun()).toMatchObject({ provider: 'codex', model: 'gpt-6.2-astra', effort: 'low' })
    // A default on another provider leaves this one on its own default model.
    await start(parent.id, { prompt: 'x', provider: 'gemini' })
    expect(newestRun()).toMatchObject({ provider: 'gemini', model: DEFAULT_MODEL.gemini.model })
    // A parent on a model Orbit no longer lists falls to its provider's starting model, the default when it is its own.
    setSetting(db, AGENT_DEFAULT_KEY, JSON.stringify({ model: 'claude-sonnet-5-5', effort: null, fast: false }))
    db.prepare('UPDATE runs SET model = ? WHERE id = ?').run('claude-retired-1', parent.id)
    await start(parent.id, { prompt: 'x' })
    expect(newestRun()).toMatchObject({ provider: 'claude', model: 'claude-sonnet-5-5' })
  })

  it('a Settings default on OpenRouter is not taken while OpenRouter is hidden: the side session starts on Codex\'s own default', async () => {
    const parent = await session()
    setSetting(db, AGENT_DEFAULT_KEY, JSON.stringify({ model: 'openrouter/auto', effort: null, fast: false }))
    await start(parent.id, { prompt: 'x', provider: 'codex' })
    expect(newestRun()).toMatchObject({ provider: 'codex', model: 'openrouter/auto' })
    setSetting(db, OPENROUTER_SHOWN_KEY, 'off')
    await start(parent.id, { prompt: 'x', provider: 'codex' })
    expect(newestRun()).toMatchObject({ provider: 'codex', model: availableDefault('codex') })
  })

  it('a full parent may start a side session on any provider', async () => {
    const parent = await parentOn('gemini', 'full')
    await start(parent.id, { prompt: 'x', provider: 'claude' })
    expect(newestRun()).toMatchObject({ provider: 'claude', permissionProfile: 'full' })
  })
})

describe('the live side session cap', () => {
  it(`refuses the ${MAX_LIVE_SIDE_SESSIONS + 1}th running side session on a card, counting every depth, and allows one once another finishes`, async () => {
    const top = await session()
    const children: Run[] = []
    for (let i = 0; i < 4; i++) {
      await start(top.id, { prompt: `child ${i}` })
      children.push(newestRun())
    }
    // Grandchildren started by a child count toward the same card.
    for (let i = 0; i < MAX_LIVE_SIDE_SESSIONS - 4; i++) await start(children[0]!.id, { prompt: `grandchild ${i}` })
    const grandchild = newestRun()
    expect(liveCount(top)).toBe(MAX_LIVE_SIDE_SESSIONS)
    expect(topOf(db, grandchild)).toBe(`claude:${top.nativeRef}`)
    expect(liveCount(grandchild)).toBe(MAX_LIVE_SIDE_SESSIONS)
    await expect(start(grandchild.id, { prompt: 'one too many' })).rejects.toThrow(`already has ${MAX_LIVE_SIDE_SESSIONS} side sessions running`)
    await expect(start(top.id, { prompt: 'one too many' })).rejects.toThrow(/the most Orbit runs at once/)
    setStatus(children[1]!.id, 'idle')
    expect(liveCount(top)).toBe(MAX_LIVE_SIDE_SESSIONS - 1)
    await expect(start(top.id, { prompt: 'now there is room' })).resolves.toMatch(/^Started side session/)
  })

  it('calls made in parallel cannot pass it together: exactly the cap starts, the rest are refused', async () => {
    const top = await session()
    const results = await Promise.allSettled(Array.from({ length: MAX_LIVE_SIDE_SESSIONS + 4 }, (_, i) => start(top.id, { prompt: `parallel ${i}` })))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(MAX_LIVE_SIDE_SESSIONS)
    expect(results.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason))).toEqual(
      Array(4).fill(expect.stringMatching(/the most Orbit runs at once/)),
    )
    expect(liveCount(top)).toBe(MAX_LIVE_SIDE_SESSIONS)
  })

  it('a side session whose turn ended but whose loop still runs counts as running', async () => {
    const top = await session()
    await start(top.id, { prompt: 'loop every minute' })
    const child = newestRun()
    setStatus(child.id, 'idle')
    expect(liveCount(top)).toBe(0)
    const loop: BackgroundJob = { id: 'job-1', kind: 'loop', name: 'tick', startedAt: null, activity: null }
    setOwnRecord(db, child.id, { lastTurn: 'completed', recordActivityAt: Date.now(), jobsText: jobsText([loop]) })
    expect(liveCount(top)).toBe(1)
    // And the list says it is still at work, not finished.
    expect(listSideSessions(db, top.id)).not.toMatch(/Finished its turn/)
  })

  it('a side session Orbit drives holds its place however long it is quiet (a long tool call): Working on the board', async () => {
    const top = await session()
    await start(top.id, { prompt: 'x' })
    const child = newestRun()
    expect(liveCount(top)).toBe(1)
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(new Date(Date.now() - 24 * 3_600_000).toISOString(), child.id)
    expect(runState(getRun(db, child.id)!, Date.now()).text).toBe('Working')
    expect(liveCount(top)).toBe(1)
  })

  it('a refusal names every side session holding a place, with its link, so a stuck one can be found and stopped', async () => {
    const top = await session()
    for (let i = 0; i < MAX_LIVE_SIDE_SESSIONS; i++) await start(top.id, { prompt: `child ${i}` })
    const children = live(top)
    expect(children).toHaveLength(MAX_LIVE_SIDE_SESSIONS)
    // All of them quiet for a day, as wedged CLIs would be: they still hold the card's places.
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id IN (' + children.map(() => '?').join(',') + ')').run(new Date(Date.now() - 24 * 3_600_000).toISOString(), ...children.map((c) => c.id))
    // A title with quotes and a line break stays one quoted line of the list.
    db.prepare('UPDATE runs SET generated_title = ? WHERE id = ?').run('Fix "x"\n- "other" on codex', children[0]!.id)

    const refusal = start(top.id, { prompt: 'one too many' })

    await expect(refusal).rejects.toThrow(/if one looks stuck, or waits for the user, ask the user to stop or answer it in Orbit:\n/)
    const lines = String(await refusal.catch((e: unknown) => e)).split('\n').slice(1)
    expect(lines).toHaveLength(MAX_LIVE_SIDE_SESSIONS)
    for (const c of children.map((c) => getRun(db, c.id)!)) {
      expect(lines).toContain(`- ${JSON.stringify(runDisplayTitle(c))} on claude, working: ${sessionLink('claude', c.nativeRef!)}`)
    }
    expect(lines[0]).toContain('"Fix \\"x\\"\\n- \\"other\\" on codex"')
  })

  describe('one continued elsewhere (Orbit only observes it) counts only while the board shows it Working (turnWorking)', () => {
    /** A side session continued in Terminal, its turn running there: its process as the registry reads it, its record's last write and last event `quietMs` ago. */
    async function observedChild(processRunning: boolean | null, quietMs: number): Promise<{ top: Run; child: Run }> {
      const top = await session()
      await start(top.id, { prompt: 'x' })
      const child = newestRun()
      expect(markContinuedElsewhere(db, child.id, Date.now(), 'terminal')).toBe(true)
      const at = Date.now() - quietMs
      db.prepare('UPDATE external_sessions SET desktop_running = ?, record_activity_at = ? WHERE run_id = ?').run(processRunning === null ? null : Number(processRunning), at, child.id)
      db.prepare('UPDATE runs SET status = ?, last_event_at = ? WHERE id = ?').run('running', new Date(at).toISOString(), child.id)
      expect(isObserved(getRun(db, child.id)!)).toBe(true)
      return { top, child: getRun(db, child.id)! }
    }
    it.each([
      ['its process gone: stopped on the board, so its place frees at once, not 5 quiet minutes later', false, 0, 'Stopped in a terminal', 0],
      ['its process running and heard from lately: Working, so it holds its place', true, 60_000, 'Working', 1],
      ['no process signal (as for Codex), its record written lately: Working, held', null, 60_000, 'Working', 1],
      ['no process signal, its record older than OUTSIDE_STALE_AFTER_MS: stopped, freed', null, OUTSIDE_STALE_AFTER_MS + 60_000, 'Stopped in a terminal', 0],
      ['its process running, quiet for hours: Working, so it still holds its place', true, 2 * 3_600_000, 'Working', 1],
    ] as const)('%s', async (_, processRunning, quietMs, board, held) => {
      const { top, child } = await observedChild(processRunning, quietMs)
      expect(runState(child, Date.now()).text).toBe(board)
      expect(liveCount(top)).toBe(held)
    })
  })

  it('a start refused after the count (here, a full parent naming a missing folder) lets the card\'s next start through', async () => {
    const parent = await session({ permissionProfile: 'full' })
    await expect(start(parent.id, { prompt: 'x', folder: join(root, 'missing') })).rejects.toThrow()
    await expect(start(parent.id, { prompt: 'x' })).resolves.toMatch(/^Started side session/)
  })

  it('another card\'s side sessions do not count, and the top session itself is not a side session', async () => {
    const a = await session()
    const b = await session()
    for (let i = 0; i < 3; i++) await start(a.id, { prompt: `a ${i}` })
    expect(liveCount(a)).toBe(3)
    expect(liveCount(b)).toBe(0)
  })

  it('a card whose top is an outside session counts every run under it, through the outside session\'s own parent', async () => {
    // An outside Claude session started as a side session of another outside one (parent_ref holds a bare native ref).
    const topRef = '00000000-0000-4000-8000-0000000000a1'
    const midRef = '00000000-0000-4000-8000-0000000000a2'
    const { id: topId } = upsertExternalSession(db, { provider: 'claude', nativeRef: topRef, folder, title: 'Top', firstMessage: 'x', lastActivityAt: Date.now(), startedIn: 'claude' })
    const { id: midId } = upsertExternalSession(db, { provider: 'claude', nativeRef: midRef, folder, title: 'Mid', firstMessage: 'x', lastActivityAt: Date.now(), startedIn: 'claude', parentRef: topRef })
    const underTop = await session({ parent: { ref: { type: 'outside', id: topId }, fork: false } })
    const underMid = await session({ parent: { ref: { type: 'outside', id: midId }, fork: false } })
    expect(topOf(db, underMid)).toBe(`claude:${topRef}`)
    expect(liveCount(underMid)).toBe(2)
    expect(topOf(db, underTop)).toBe(`claude:${topRef}`)
  })

  it("a ChatGPT dot's local task is its own top: the dot marker is no session to count under", () => {
    const ref = '00000000-0000-4000-8000-0000000000d1'
    upsertExternalSession(db, { provider: 'codex', nativeRef: ref, folder, title: 'Made by the dot', firstMessage: 'x', lastActivityAt: Date.now(), parentRef: DOT_PARENT_REF })
    expect(topOf(db, { provider: 'codex', nativeRef: ref })).toBe(`codex:${ref}`)
  })
})

describe('list_side_sessions', () => {
  it('says when there are none', async () => {
    const parent = await session()
    expect(listSideSessions(db, parent.id)).toBe('This session has no side sessions.')
  })

  it('refuses for a session still starting (no provider session yet), as start does', async () => {
    const parent = await session()
    db.prepare('UPDATE runs SET native_ref = NULL WHERE id = ?').run(parent.id)
    expect(() => listSideSessions(db, parent.id)).toThrow(PARENT_NOT_STARTED)
    await expect(start(parent.id, { prompt: 'x' })).rejects.toThrow(PARENT_NOT_STARTED)
  })

  it('lists only its own side sessions, oldest first, each with its standing, link and latest reply', async () => {
    const parent = await session()
    await start(parent.id, { prompt: 'First task' })
    const first = newestRun()
    await start(parent.id, { prompt: 'Second task', provider: 'codex' })
    const second = newestRun()
    await start(parent.id, { prompt: 'Third task' })
    const third = newestRun()
    await start(parent.id, { prompt: 'Fourth task' })
    await start(first.id, { prompt: 'A grandchild is not listed here' })
    // Its turn ended with a reply, as the supervisor records one (idle, with output).
    setRunStatus(db, first.id, 'idle', { hasOutput: true })
    appendEvent(db, first.id, { type: 'message', role: 'assistant', text: 'Fixed it in login.test.ts.', final: true })
    setStatus(second.id, 'failed')
    db.prepare('UPDATE runs SET error = ? WHERE id = ?').run('codex not found', second.id)
    openPending(db, third.id, { providerRequestId: 'p1', kind: 'approval', prompt: { tool: 'Bash' } })

    const out = listSideSessions(db, parent.id)
    const blocks = out.split('\n\n')
    expect(blocks).toHaveLength(4)
    expect(blocks[0]).toMatch(/^1\. .+ \(claude, claude-opus-5-5\): Finished its turn$/m)
    expect(blocks[0]).toContain(`Link: ${sessionLink('claude', first.nativeRef!)}`)
    expect(blocks[0]).toContain('   > Fixed it in login.test.ts.')
    expect(blocks[1]).toMatch(/^2\. .+ \(codex, .+\): Failed: codex not found$/m)
    expect(blocks[2]).toMatch(/^3\. .+: Waiting on the user to approve a tool call$/m)
    expect(blocks[3]).toMatch(/^4\. .+: Working$/m)
    expect(out).not.toContain('grandchild')
  })

  it('cuts a long reply and says where the rest is', async () => {
    const parent = await session()
    await start(parent.id, { prompt: 'x' })
    const child = newestRun()
    appendEvent(db, child.id, { type: 'message', role: 'assistant', text: 'y'.repeat(REPLY_CHARS + 50), final: true })
    const out = listSideSessions(db, parent.id)
    expect(out).toContain(`${'y'.repeat(REPLY_CHARS)}… (cut; open the link for the rest)`)
    expect(out).not.toContain('y'.repeat(REPLY_CHARS + 1))
  })

  it('cuts by characters, never through an emoji, and shows each side session\'s newest reply', async () => {
    const parent = await session()
    await start(parent.id, { prompt: 'x' })
    const child = newestRun()
    appendEvent(db, child.id, { type: 'message', role: 'assistant', text: 'An older reply', final: true })
    appendEvent(db, child.id, { type: 'message', role: 'assistant', text: '🚀'.repeat(REPLY_CHARS + 5), final: true })
    const out = listSideSessions(db, parent.id)
    expect(out).toContain(`${'🚀'.repeat(REPLY_CHARS)}… (cut;`)
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    expect(out).not.toContain('An older reply')
  })
})

describe('notify', () => {
  /** The notify handler, whose notifications are recorded in `shown` and answered `outcome`, or shown by `show`. */
  const notifier = (outcome: NoticeOutcome = 'shown', show?: ShowNotice) => {
    const shown: SessionNotice[] = []
    const notify = sessionToolHandlers(deps, NO_USAGE_READ, new TurnWaits(db, NOTHING_ON_ITS_WAY), show ?? (async (n) => (shown.push(n), outcome))).notify
    return { shown, notify }
  }

  it('shows a notification from the calling session, with its title and a link that opens it', async () => {
    const run = await session()
    const { shown, notify } = notifier()
    const text = await notify(run.id, { title: '  Build finished ', body: 'All 412 tests pass.' })
    expect(shown).toEqual([
      { title: 'Build finished', body: 'All 412 tests pass.', session: runDisplayTitle(getRun(db, run.id)!), link: sessionLink('claude', run.nativeRef!) },
    ])
    expect(text).toMatch(/^Notified the user\./)
  })

  it('takes a title alone', async () => {
    const run = await session()
    const { shown, notify } = notifier()
    await notify(run.id, { title: 'Done' })
    // A model often sends null for an optional field it leaves empty.
    await notify(run.id, { title: 'Done', body: null })
    expect(shown).toMatchObject([{ title: 'Done', body: '' }, { title: 'Done', body: '' }])
  })

  it('refuses a missing, blank or too long title or body with why, showing nothing', async () => {
    const run = await session()
    const { shown, notify } = notifier()
    await expect(notify(run.id, {})).rejects.toThrow('title is required')
    await expect(notify(run.id, { title: '   ' })).rejects.toThrow('title is required')
    await expect(notify(run.id, { title: 7 })).rejects.toThrow('title must be text')
    await expect(notify(run.id, { title: 'ok', body: 7 })).rejects.toThrow('body must be text')
    await expect(notify(run.id, { title: 'x'.repeat(NOTICE_TITLE_CHARS + 1) })).rejects.toThrow(`longer than ${NOTICE_TITLE_CHARS}`)
    await expect(notify(run.id, { title: 'ok', body: 'x'.repeat(NOTICE_BODY_CHARS + 1) })).rejects.toThrow(`longer than ${NOTICE_BODY_CHARS}`)
    expect(shown).toEqual([])
    // Counted as the user sees them: an emoji, even one joined from several, is one character.
    await notify(run.id, { title: '\u{1F680}'.repeat(NOTICE_TITLE_CHARS) })
    await notify(run.id, { title: '\u{1F469}\u200D\u{1F469}\u200D\u{1F467}'.repeat(NOTICE_TITLE_CHARS) })
    expect(shown).toHaveLength(2)
  })

  it('refuses for a run Orbit has no record of, or one still starting', async () => {
    const run = await session()
    db.prepare('UPDATE runs SET native_ref = NULL WHERE id = ?').run(run.id)
    const { shown, notify } = notifier()
    await expect(notify(run.id, { title: 'x' })).rejects.toThrow('still starting')
    await expect(notify('no-such-run', { title: 'x' })).rejects.toThrow('no record of this session')
    expect(shown).toEqual([])
  })

  it('says why when this launch shows no notifications', async () => {
    const run = await session()
    await expect(sessionToolHandlers(deps, NO_USAGE_READ, new TurnWaits(db, NOTHING_ON_ITS_WAY)).notify(run.id, { title: 'x' })).rejects.toThrow('cannot show notifications')
  })

  it('says when macOS has not shown it yet, never that the user was notified', async () => {
    const run = await session()
    const text = await notifier('waiting').notify(run.id, { title: 'x' })
    expect(text).toMatch(/macOS has not shown it yet/)
    expect(text).not.toMatch(/Notified the user/)
  })

  it('passes on why macOS refused the notification, never saying the user was notified', async () => {
    const run = await session()
    const refuse = () => Promise.reject(new Error('macOS did not show the notification'))
    await expect(notifier('shown', refuse).notify(run.id, { title: 'x' })).rejects.toThrow('macOS did not show the notification')
  })
})

describe('Orbit update tools', () => {
  it('reports the actual running and download versions and checks only the configured updater', async () => {
    const run = await session()
    const state = { ready: '1.2.4', downloading: null as string | null, failed: null }
    const checkNow = vi.fn(async () => {
      state.downloading = '1.2.5'
      return state
    })
    const update = orbitUpdateHandler(db, {
      runningVersion: '1.2.3',
      load: async () => ({ state: () => state, stagedVersion: '1.2.4', restartRequestedVersion: null, checkNow, requestRestart: async () => false }),
    })
    expect(JSON.parse(await update(run.id, UPDATE_STATUS_TOOL, {}))).toEqual({
      runningVersion: '1.2.3', supported: true, stagedVersion: '1.2.4', downloadingVersion: null, downloadError: null, restartRequestedVersion: null,
    })
    expect(checkNow).not.toHaveBeenCalled()
    await expect(update(run.id, UPDATE_CHECK_TOOL, { url: 'https://example.invalid/update.zip' })).rejects.toThrow('takes no arguments')
    expect(checkNow).not.toHaveBeenCalled()
    expect(JSON.parse(await update(run.id, UPDATE_CHECK_TOOL, {}))).toMatchObject({ downloadingVersion: '1.2.5' })
    expect(checkNow).toHaveBeenCalledOnce()
    checkNow.mockRejectedValueOnce(new Error('offline'))
    await expect(update(run.id, UPDATE_CHECK_TOOL, {})).rejects.toThrow('offline')
  })

  it('reports the running version on a build without updates and refuses mutations', async () => {
    const run = await session()
    const update = orbitUpdateHandler(db, { runningVersion: '1.2.3-dev', load: async () => undefined })
    expect(JSON.parse(await update(run.id, UPDATE_STATUS_TOOL, {}))).toMatchObject({ runningVersion: '1.2.3-dev', supported: false, stagedVersion: null })
    await expect(update(run.id, UPDATE_CHECK_TOOL, {})).rejects.toThrow('unavailable')
    await expect(update(run.id, UPDATE_RESTART_TOOL, { version: '1.2.4' })).rejects.toThrow('unavailable')
  })

  it('forwards only an exact restart request from an active top-level session', async () => {
    const parent = await session()
    await start(parent.id, { prompt: 'Check progress' })
    const child = newestRun()
    const requestRestart = vi.fn(async () => true)
    const update = orbitUpdateHandler(db, {
      runningVersion: '1.2.3',
      load: async () => ({ state: () => ({ ready: '1.2.4', downloading: null, failed: null }), stagedVersion: '1.2.4',
        restartRequestedVersion: null, checkNow: async () => { throw new Error('unexpected check') }, requestRestart }),
    })
    const args = { version: '1.2.4' }
    await expect(update(child.id, UPDATE_RESTART_TOOL, args)).rejects.toThrow('top-level session')
    await expect(update(parent.id, UPDATE_RESTART_TOOL, { ...args, force: true })).rejects.toThrow('Pass only the exact staged version')
    await expect(update('missing', UPDATE_RESTART_TOOL, args)).rejects.toThrow('Unknown session')
    expect(requestRestart).not.toHaveBeenCalled()
    const signal = new AbortController().signal
    await expect(update(parent.id, UPDATE_RESTART_TOOL, args, signal)).resolves.toContain('check the running version')
    expect(requestRestart).toHaveBeenCalledWith('1.2.4', signal)
    setStatus(parent.id, 'completed')
    await expect(update(parent.id, UPDATE_RESTART_TOOL, args)).rejects.toThrow('active session turn')
  })
})

describe('session_cost', () => {
  /** What a usage scan would leave for a session's record: `input` and `output` tokens of `model`, read through unless `partial`. */
  const used = (run: Pick<Run, 'provider' | 'nativeRef'>, model: string, input: number, output: number, partial = false) => {
    const path = join(root, `${run.nativeRef}.jsonl`)
    setScan(db, 'usage_scans', run.provider, run.nativeRef!, path, 1, partial ? 0 : Date.now())
    addRecordUsage(db, run.provider, run.nativeRef!, path, [{ model, variant: '', tokens: { ...NO_TOKENS, input, output } }])
  }
  /** A read that reads nothing, keeping the sessions it was asked for. */
  const asked: SessionRef[][] = []
  const noRead = async (sessions: readonly SessionRef[]) => void asked.push([...sessions])
  beforeEach(() => void (asked.length = 0))

  it('reports native Copilot units and leaves missing usage unpriced', async () => {
    const run = await session({ provider: 'copilot', model: 'copilot-default', effort: null })
    expect(await sessionCostText(db, run.id, noRead)).toContain('Copilot has not reported usage')
    setScan(db, 'usage_scans', 'copilot', run.nativeRef!, join(root, 'events.jsonl'), 1, Date.now(),
      { copilot: { usage: { inputTokens: 50, credits: 2 } } })
    const reading = await sessionCostText(db, run.id, noRead)
    expect(reading).toContain('50 input')
    expect(reading).toContain('2 credits')
    expect(reading).not.toContain('$')
  })

  it('says this session\'s cost as its composer does on hover, alone when it has no side sessions', async () => {
    const parent = await session()
    // claude-opus-5-5: $4 per million input tokens, $20 per million output.
    used(parent, 'claude-opus-5-5', 1_000_000, 100_000)
    expect(await sessionCostText(db, parent.id, noRead)).toBe('$6.00 at API prices')
    expect(asked).toEqual([[{ provider: 'claude', nativeRef: parent.nativeRef }]])
  })

  it('adds the side sessions under it at any depth, Orbit\'s and outside ones, says how many, and reads each of them first', async () => {
    const parent = await session()
    await start(parent.id, { prompt: 'First side task' })
    const child = newestRun()
    await start(child.id, { prompt: 'Its own side task' })
    const grandchild = newestRun()
    const outsideRef = '00000000-0000-4000-8000-00000000c0de'
    upsertExternalSession(db, { provider: 'claude', nativeRef: outsideRef, folder, title: 'Outside', firstMessage: 'x', lastActivityAt: Date.now(), startedIn: 'claude', parentRef: parent.nativeRef })
    // A side session of another card counts for that card, not this one.
    const other = await session()
    await start(other.id, { prompt: 'Not under this one' })
    const stranger = newestRun()
    used(parent, 'claude-opus-5-5', 1_000_000, 0)
    used(child, 'claude-opus-5-5', 500_000, 0)
    used(grandchild, 'claude-opus-5-5', 250_000, 0)
    used({ provider: 'claude', nativeRef: outsideRef }, 'claude-opus-5-5', 250_000, 0)
    used(stranger, 'claude-opus-5-5', 9_000_000, 0)
    expect(await sessionCostText(db, parent.id, noRead)).toBe('$8.00 at API prices, side sessions included\nThis session and its 3 side sessions.')
    expect(asked[0]!.map((s) => s.nativeRef).sort()).toEqual([parent.nativeRef, child.nativeRef, grandchild.nativeRef, outsideRef].sort())
    // Seen from the side session, its own family: itself and the one under it.
    expect(await sessionCostText(db, child.id, noRead)).toBe('$3.00 at API prices, side sessions included\nThis session and its 1 side session.')
  })

  it('prices only the sessions it reads, never every session Orbit has', async () => {
    const parent = await session()
    const other = await session()
    used(parent, 'claude-opus-5-5', 1_000_000, 0)
    used(other, 'claude-opus-5-5', 1_000_000, 0)
    expect(await sessionCostText(db, parent.id, noRead)).toBe('$4.00 at API prices')
    // Nothing priced every session meanwhile: a read of one session still prices that one alone.
    expect([...costOfSession(db, 'claude', parent.nativeRef!).keys()]).toEqual([`claude:${parent.nativeRef}`])
  })

  it('says a session on OpenRouter is billed by OpenRouter, never $0.00, beside what it priced', async () => {
    const routed = await session()
    used(routed, 'openrouter/auto-code', 1_000_000, 100_000)
    expect(await sessionCostText(db, routed.id, noRead)).toBe('Billed by OpenRouter')
    const mixed = await session()
    used(mixed, 'claude-opus-5-5', 1_000_000, 100_000)
    used(mixed, 'openrouter/auto', 1_000, 100)
    expect(await sessionCostText(db, mixed.id, noRead)).toBe('$6.00 at API prices\nBilled by OpenRouter')
  })

  it('names the models it could not price, on a line of their own', async () => {
    const parent = await session()
    await start(parent.id, { prompt: 'x' })
    used(parent, 'claude-opus-5-5', 1_000_000, 0)
    used(newestRun(), 'placeholder-unlisted-model', 1_000_000, 0)
    used(parent, 'another-unlisted-model', 5, 5)
    expect(await sessionCostText(db, parent.id, noRead)).toBe(
      '$4.00 at API prices, side sessions included\nNot counted, no price yet: another-unlisted-model, placeholder-unlisted-model\nThis session and its 1 side session.',
    )
  })

  it('says the cost is not known when nothing it used has a price, never $0.00', async () => {
    const parent = await session()
    used(parent, 'placeholder-unlisted-model', 1_000_000, 0)
    expect(await sessionCostText(db, parent.id, noRead)).toBe('Cost not known for placeholder-unlisted-model')
  })

  it('keeps an unknown cost read only in part from reading as final', async () => {
    const parent = await session()
    used(parent, 'placeholder-unlisted-model', 1_000_000, 0, true)
    expect(await sessionCostText(db, parent.id, noRead)).toBe(
      'Cost not known for placeholder-unlisted-model\nSome of its records are still being read, so this may change.',
    )
  })

  it('says $0.00 when nothing was spent, so far while nothing was read yet', async () => {
    const parent = await session()
    expect(await sessionCostText(db, parent.id, noRead)).toBe('$0.00 at API prices so far')
    setScan(db, 'usage_scans', 'claude', parent.nativeRef!, join(root, 'empty.jsonl'), 0, Date.now())
    expect(await sessionCostText(db, parent.id, noRead)).toBe('$0.00 at API prices')
  })

  it('says so far while a record is still being read, or a side session has not been read yet', async () => {
    const parent = await session()
    used(parent, 'claude-opus-5-5', 1_000_000, 0, true)
    expect(await sessionCostText(db, parent.id, noRead)).toBe('$4.00 at API prices so far')
    const done = await session()
    used(done, 'claude-opus-5-5', 1_000_000, 0)
    await start(done.id, { prompt: 'x' })
    expect(await sessionCostText(db, done.id, noRead)).toBe('$4.00 at API prices so far\nThis session and its 1 side session.')
  })

  it('counts a side session still starting (no provider session yet) as nothing so far, and one whose start failed not at all', async () => {
    const parent = await session()
    used(parent, 'claude-opus-5-5', 1_000_000, 0)
    await start(parent.id, { prompt: 'x' })
    const child = newestRun()
    db.prepare("UPDATE runs SET native_ref = NULL, status = 'starting' WHERE id = ?").run(child.id)
    expect(await sessionCostText(db, parent.id, noRead)).toBe('$4.00 at API prices so far\nThis session and its 1 side session.')
    // Nothing is read for it: it has no record yet.
    expect(asked[0]).toEqual([{ provider: 'claude', nativeRef: parent.nativeRef }])
    setStatus(child.id, 'failed')
    expect(await sessionCostText(db, parent.id, noRead)).toBe('$4.00 at API prices')
  })

  it('a read that falls short of the records leaves the figure as last read, so far, and says why', async () => {
    const parent = await session()
    const failing = async () => Promise.reject(new Error('the record folder is gone'))
    // Nothing read yet: $0.00 is no total.
    expect(await sessionCostText(db, parent.id, failing)).toBe('$0.00 at API prices so far\nSome of its records could not be read, so this is a figure so far.')
    used(parent, 'claude-opus-5-5', 1_000_000, 0)
    expect(await sessionCostText(db, parent.id, failing)).toBe('$4.00 at API prices so far\nSome of its records could not be read, so this is a figure so far.')
  })

  it('counts a usage line written just before the call: the read takes the session\'s records up to now', async () => {
    const parent = await session()
    const path = join(root, `${parent.nativeRef}.jsonl`)
    const sources = recordSources(new Map([[parent.nativeRef!, path]]))
    const readUsage = (sessions: readonly SessionRef[]) => scanSessionUsage(db, sources, { sessions }).then(() => {})
    writeFileSync(path, usageLine(1, 1_000_000))
    expect(await sessionCostText(db, parent.id, readUsage)).toBe('$4.00 at API prices')
    // The turn in progress: written after the last read, with nothing else moving the session.
    appendFileSync(path, usageLine(2, 500_000))
    expect(await sessionCostText(db, parent.id, readUsage)).toBe('$6.00 at API prices')
  })

  it('refuses in its own words for a run Orbit has no record of, or one still starting', async () => {
    await expect(sessionCostText(db, 'run-unknown', noRead)).rejects.toThrow(/^Orbit has no record of this session, so it cannot say what it cost$/)
    const parent = await session()
    db.prepare('UPDATE runs SET native_ref = NULL WHERE id = ?').run(parent.id)
    await expect(sessionCostText(db, parent.id, noRead)).rejects.toThrow(/^This session is still starting, so it has no cost to read yet$/)
    expect(asked).toEqual([])
  })

  it('is one of the handlers, answering for the calling run', async () => {
    const parent = await session()
    used(parent, 'claude-opus-5-5', 1_000_000, 0)
    expect(await sessionToolHandlers(deps, noRead, new TurnWaits(db, NOTHING_ON_ITS_WAY)).cost(parent.id)).toBe('$4.00 at API prices')
  })
})

/** One assistant message of a Claude record (made-up ids) that used `input` tokens of claude-opus-5-5. */
const usageLine = (n: number, input: number): string =>
  JSON.stringify({
    type: 'assistant',
    requestId: `req_placeholder_${n}`,
    timestamp: new Date(Date.now() - 60_000 + n).toISOString(),
    message: {
      id: `msg_placeholder_${n}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-5',
      content: [{ type: 'text', text: `Step ${n}` }],
      usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
    },
  }) + '\n'
