// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { draftBuilder } from '../../src/main/plugins/drafts'
import * as pluginTrust from '../../src/main/plugins/repositoryTrust'
import { connector } from './plugins/sampleConnector'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadUpdate } from '../../src/shared/threadUpdates'
import { GROUP_LABEL_MAX } from '../../src/shared/board'
import { collectionPinKey, SITE_GROUP_MAX, SITE_KEY_MAX } from '../../src/shared/siteGroups'
import type { SiteCollection } from '../../src/shared/siteCollections'
import type { SiteCollectionsReader } from '../../src/main/sites/mcp/reader'
import type { CliProvider, ForYouOp, RenameReach, SearchResults } from '../../src/shared/types'
import { EMPTY_MESSAGE, UNREADABLE_FILE } from '../../src/shared/attachments'
import type { ApprovalHookPaths } from '../../src/main/hooks/approvalHook'
import { AGENT_PREFERRED_KEY, type AgentActionResult, everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
import { deferred } from '../deferred'
import { strangerEvents } from './orbitEvent'
import { AT_READY } from '../launchEvents'
import { waitUntil } from '../processes'
import type { Updater } from '../../src/main/updater'

const { rendererFixture } = await import('./trustedRendererFixture')
let renderer: ReturnType<typeof rendererFixture>
let recordChange: ((event: unknown) => void) | undefined

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Handler) => handlers.set(channel, fn) },
  BrowserWindow: { getAllWindows: vi.fn(() => []), fromWebContents: vi.fn(() => null) },
  shell: { openExternal: vi.fn(), showItemInFolder: vi.fn() },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  nativeTheme: { themeSource: 'system' },
}))

const { broadcast, firstThreadOutput, forgetThreadUpdates, onBroadcast, registerIpc: registerWindowIpc, registerModelsIpc, registerNotificationsIpc, registerUpdateIpc, registerUsageIpc, visibilityOnSetting } = await import('../../src/main/ipc')
const { standingHub } = await import('../../src/main/standing')
const { sitesHub } = await import('../../src/main/sites')
const { createSessionDeps } = await import('../../src/main/sessionRuntime')
const { createManagedRuntime } = await import('../../src/main/agents/runtime')
const { sessionCompletion } = await import('../../src/main/sessionCompletion')
const { bindSessionTools } = await import('../../src/main/sessionTools/bind')
const { createUpdateAccess } = await import('../../src/main/updateAccess')
type WindowOptions = import('../../src/main/ipc').IpcOptions
type SessionOptions = Parameters<typeof createSessionDeps>[2]
type ToolOptions = import('../../src/main/sessionTools/bind').SessionToolOptions
type IpcOptions = Omit<WindowOptions, 'sessions' | 'managed' | 'completion' | 'terminals'> &
  Pick<SessionOptions, 'sources' | 'grantFolder' | 'folderChecks' | 'held' | 'providerShown' | 'routerAvailable'> & {
    sessionTools?: Pick<ToolOptions, 'server' | 'preferences' | 'waits' | 'reminders' | 'updates' | 'linear' | 'updater'>
    terminals?: NonNullable<WindowOptions['terminals']> & NonNullable<Parameters<typeof sessionCompletion>[2]>
  }
const { attachmentsDir, dbPath, orbitHome } = await import('../../src/main/paths')
const { markRecorded } = await import('../../src/main/attachments')
const { openDb } = await import('../../src/main/store/db')
const { RunSupervisor, STOP_UNDER_WAY } = await import('../../src/main/supervisor')
const { FakeAdapter } = await import('../../src/main/providers/fake')
const { WriterHeldError } = await import('../../src/main/providers/types')
const { getRun, listEventsForRun } = await import('../../src/main/store/runs')
const { ShellRuns } = await import('../../src/main/shell')
const { UPDATE_STATUS_TOOL } = await import('../../src/main/sessionTools/mcp')
const { stoppableByKey } = await import('../../src/main/serial')
const { commandCall } = await import('../../src/shared/commands')
const { DEFAULT_MODEL } = await import('../../src/shared/models')

let root: string
let db: DatabaseSync

/** Detection for tests that do not ask for it: every lookup failed, nothing stored. */
const AGENTS: IpcOptions['agents'] = { detect: async () => ({ detected: everyAgent('unknown'), preferred: null, onboarded: true }) }
/** HousekeeperJobs as IPC uses it, with housekeeping off. */
type IpcJobs = Parameters<typeof registerWindowIpc>[2]
const NO_JOBS: IpcJobs = { housekeeper: () => null, limited: (fn) => fn() }
const disposers: (() => void)[] = []

function sessionServices(db: DatabaseSync, supervisor: InstanceType<typeof RunSupervisor>, jobs: IpcJobs, options: IpcOptions) {
  const { sessionTools, ready = Promise.resolve(), quitting = () => false } = options
  const sessions = createSessionDeps(db, supervisor, {
    ready, broadcast, contextualReplies: jobs.replies, sources: options.sources, dot: options.dot,
    approvals: options.approvals ?? undefined, shells: options.shells, held: options.held,
    providerShown: options.providerShown, routerAvailable: options.routerAvailable,
    grantFolder: options.grantFolder, folderChecks: options.folderChecks,
  })
  const managed = createManagedRuntime(sessions, {
    orbitHome, jobs, quitting, broadcast, providersDetected: () => !!options.agents.current?.(),
    requestsChanged: (runId) => sessionTools?.waits.changed(runId), onResume: () => () => {},
  })
  disposers.push(managed.dispose)
  if (sessionTools) bindSessionTools(sessions, {
    ...sessionTools, ready, supervisor, commands: options.commands, sites: options.sites,
    saveAgent: managed.saveAgent, conversation: managed.conversation,
    readUsage: async () => {},
    confirmProjectApproval: async () => { throw new Error('Open Orbit to review project tracker permissions.') },
  })
  return { sessions, managed, completion: sessionCompletion(db, broadcast, options.terminals) }
}

function registerIpc(db: DatabaseSync, supervisor: InstanceType<typeof RunSupervisor>, jobs: IpcJobs, options: IpcOptions) {
  registerWindowIpc(db, supervisor, jobs, { ...options, ...sessionServices(db, supervisor, jobs, options) })
}

beforeEach(() => {
  handlers.clear()
  recordChange = undefined
  renderer = rendererFixture()
  renderer.event.senderFrame.send = (_channel, event) => {
    recordChange?.(event)
  }
  root = mkdtempSync(join(tmpdir(), 'orbit-ipc-'))
  process.env['ORBIT_HOME'] = root
  // A done cleanup reads a Claude session's transcript for where it works now: never the user's own.
  process.env['CLAUDE_PROJECTS_DIR'] = join(root, 'claude-projects')
  db = openDb(dbPath())
})
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  renderer.destroy()
  db.close()
  delete process.env['ORBIT_HOME']
  delete process.env['CLAUDE_PROJECTS_DIR']
  rmSync(root, { recursive: true, force: true })
})

it('sends early output only to an open thread without waking the board or jobs', () => {
  recordChange = vi.fn()
  const listener = vi.fn()
  const off = onBroadcast(listener)
  try {
    firstThreadOutput('other', key => key === 'run:open')
    expect(recordChange).not.toHaveBeenCalled()
    firstThreadOutput('open', key => key === 'run:open')
    expect(recordChange).toHaveBeenCalledExactlyOnceWith({ kind: 'thread', key: 'run:open', firstOutput: true })
    expect(listener).not.toHaveBeenCalled()
  } finally {
    off()
  }
})

describe('registerIpc before the launch check finishes', () => {
  /**
   * The channels that answer while `ready` is pending: the early ones (a setting, the theme files and the board's
   * lists), and agent detection, which waits for the terminal's environment alone.
   */
  const BEFORE_READY = [
    'orbit:agents:detect',
    'orbit:board:layout',
    'orbit:outside:list',
    'orbit:sessions:list',
    'orbit:settings:get',
    'orbit:sites:layout',
    'orbit:tasks:groups',
    'orbit:themes:list',
    'orbit:todos:list',
  ]
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const supervisor = (claude = new FakeAdapter('claude')) =>
    new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
  /** A call as the renderer makes it: a handler that throws at once rejects, like one that fails later. */
  const call = (channel: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(channel)!(renderer.event, ...args))
  /** What a call has come to so far: 'pending' until it settles. */
  const watched = (p: Promise<unknown>) => {
    const seen: { state: 'pending' | 'answered' | 'failed'; value?: unknown } = { state: 'pending' }
    p.then(
      (value) => Object.assign(seen, { state: 'answered', value }),
      (value: unknown) => Object.assign(seen, { state: 'failed', value }),
    )
    return seen
  }

  it('briefs the existing dot with the exact reviewed manual commitment once', async () => {
    const { createTodo, closeTodo, deleteTodo } = await import('../../src/main/store/todos')
    const { createRun } = await import('../../src/main/store/runs')
    const manual = { by: 'chad', origin: 'manual' } as const
    const task = createTodo(db, { ...manual, text: 'Order lunch' })
    createTodo(db, { ...manual, text: 'Agent work', kind: 'agent' })
    createTodo(db, { by: 'for_you', origin: 'session', text: 'Generated', source: { provider: 'codex', nativeRef: 'source' } })
    closeTodo(db, createTodo(db, { ...manual, text: 'Finished' }).id, 'chad', 'closed')
    deleteTodo(db, createTodo(db, { ...manual, text: 'Deleted' }).id)
    const run = createRun(db, { instruction: 'Hello', provider: 'dot', nativeRef: 'room', model: 'dot', effort: null, permissionProfile: 'auto', folder: '' })
    const sup = supervisor()
    const destination = { roomId: 'room', account: { accountId: 'acct' } }
    vi.spyOn(sup, 'dotDestination').mockReturnValue(destination)
    const send = vi.spyOn(sup, 'continueRun').mockResolvedValue()
    const status = () => ({ state: 'ready', roomId: 'room', name: 'Pip' } as const)
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, dot: { status, refresh: async () => status() } })
    const key = `orbit://task/${task.id}`
    expect(await call('orbit:dot:briefChoices')).toEqual([expect.objectContaining({ title: 'Order lunch', key })])
    const { text, token } = await call('orbit:dot:briefPreview', [key], 'room') as { text: string; token: string }
    expect(text).toContain('Order lunch')
    expect(send).not.toHaveBeenCalled()
    expect(await call('orbit:dot:briefSend', token)).toEqual({ runId: run.id, unconfirmed: false })
    await expect(call('orbit:dot:briefSend', token)).rejects.toThrow(/expired/)
    expect(send).toHaveBeenCalledExactlyOnceWith(run.id, expect.objectContaining({ text, dotDestination: destination }))
    const { NotSentError } = await import('../../src/main/supervisor')
    send.mockRejectedValueOnce(new NotSentError('Lost response'))
    const retry = await call('orbit:dot:briefPreview', [key], 'room') as { token: string }
    expect(await call('orbit:dot:briefSend', retry.token)).toEqual({ runId: run.id, unconfirmed: true })
  })

  it('reports the first dot post as unconfirmed when no room was bound', async () => {
    const { createTodo } = await import('../../src/main/store/todos')
    const { createRun } = await import('../../src/main/store/runs')
    const task = createTodo(db, { by: 'chad', origin: 'manual', text: 'Reserve the hall' })
    const sup = supervisor()
    vi.spyOn(sup, 'dotDestination').mockReturnValue({ roomId: 'room', account: { accountId: 'acct' } })
    const failed = createRun(db, { instruction: 'Brief me', provider: 'dot', model: 'dot', effort: null, permissionProfile: 'auto', folder: '' })
    vi.spyOn(sup, 'startRun').mockResolvedValue({ ...failed, status: 'failed' })
    const status = () => ({ state: 'ready', roomId: 'room', name: 'Pip' } as const)
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, dot: { status, refresh: async () => status() } })
    const { token } = await call('orbit:dot:briefPreview', [`orbit://task/${task.id}`], 'room') as { token: string }
    expect(await call('orbit:dot:briefSend', token)).toEqual({ runId: failed.id, unconfirmed: true })
  })

  it('returns only the current MCP line for the requested run, without arguments or provider IDs', async () => {
    const { McpProgress } = await import('../../src/main/providers/mcpProgress')
    const mcpProgress = new McpProgress(vi.fn())
    registerIpc(db, supervisor(), NO_JOBS, { agents: AGENTS, mcpProgress })
    const read = (id: unknown) => call('orbit:sessions:mcpProgress', id)
    mcpProgress.start('run', 'item', 'demo.scan', 'turn')
    mcpProgress.update('run', 'item', 'Scanning', 'turn')
    expect(await read('run')).toEqual({ name: 'demo.scan', summary: 'Scanning' })
    expect(await read('other')).toBeNull()
    expect(await read({})).toBeNull()
    mcpProgress.clear('run')
    expect(await read('run')).toBeNull()
  })

  it('checks the exact native session without opening it or treating a private task worker as a session', async () => {
    const openSession = vi.fn()
    registerIpc(db, supervisor(), NO_JOBS, { agents: AGENTS, openSession })
    const check = (href: unknown) => call('orbit:isDismissedSessionLink', href)
    db.prepare("INSERT INTO for_you_session(provider, model, native_ref, started_at) VALUES ('codex', 'demo', 'worker', 1)").run()
    expect(await check('orbit://session/codex/worker')).toBe(false)
    expect(await check(null)).toBe(false)
    const { upsertExternalSession, markDismissed } = await import('../../src/main/store/external')
    const { id } = upsertExternalSession(db, { provider: 'codex', nativeRef: 'visible', folder: root, title: 'Example', firstMessage: 'Hello', lastActivityAt: 1 })
    // Never latch an active row that the watcher could remove before the next board refresh.
    expect(await check('orbit://session/codex/visible')).toBe(false)
    markDismissed(db, id)
    expect(await check('orbit://session/claude/visible')).toBe(false)
    expect(await check('orbit://session/codex/visible')).toBe(true)
    expect(openSession).not.toHaveBeenCalled()
  })

  it('binds set_reminder through the live session tool server and validates notification text', async () => {
    const { answerMcp } = await import('../../src/main/sessionTools/mcp')
    const { TurnWaits } = await import('../../src/main/sessionTools/waits')
    const { Reminders } = await import('../../src/main/reminders')
    const reminders = new Reminders(db, vi.fn())
    const waits = new TurnWaits(db, () => false)
    const sup = supervisor(new FakeAdapter('claude'))
    let bound!: import('../../src/main/sessionTools/mcp').SessionToolHandlers
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, sessionTools: { reminders, waits, server: { bind: tools => { bound = tools } } } })
    try {
      const folder = join(root, 'work')
      mkdirSync(folder)
      const run = await call('orbit:sessions:start', {
        provider: 'claude', model: 'claude-opus-5-5', effort: null, fast: false, permissionProfile: 'auto', text: 'Demo', folder,
      }) as { id: string }
      const set = (message: string) => answerMcp(run.id, { jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'set_reminder', arguments: { action: 'set', date: '2099-01-01', message } } }, bound, 'dev')
      expect(await set('x'.repeat(501))).toMatchObject({ result: { isError: true } })
      expect(await set('Review sample')).toMatchObject({ result: { content: [{ text: expect.stringContaining('scheduled') }] } })
    } finally {
      reminders.stop()
      waits.close()
    }
  })

  it('reviews a composer turn through the session server and exposes the saved preferences to Settings and ticket guidance', async () => {
    const { answerMcp } = await import('../../src/main/sessionTools/mcp')
    const { TurnWaits } = await import('../../src/main/sessionTools/waits')
    const waits = new TurnWaits(db, () => false)
    const adapter = new FakeAdapter('claude')
    const sup = supervisor(adapter)
    const confirm = vi.fn(async () => true)
    const changed = vi.fn()
    let bound!: import('../../src/main/sessionTools/mcp').SessionToolHandlers
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, sessionTools: {
      waits, preferences: { confirm, changed }, server: { bind: tools => { bound = tools } },
    } })
    try {
      const run = await call('orbit:sessions:start', {
        provider: 'claude', model: 'claude-opus-5-5', effort: null, fast: false, permissionProfile: 'auto',
        text: 'Close tickets after verifying my work. Notify me when done.', folder: root,
      }) as { id: string }
      adapter.emit(run.id, { type: 'turn.started' })
      const proposal = await answerMcp(run.id, { id: 1, method: 'tools/call',
        params: { name: 'request_orbit_preferences', arguments: { completion: 'verified', finished: 'on' } } }, bound, 'dev')
      expect(proposal).toMatchObject({ result: { content: [{ text: expect.stringContaining('Saved on this Mac') }] } })
      expect(confirm).toHaveBeenCalledOnce()
      expect(changed).toHaveBeenCalledExactlyOnceWith(['tickets.completion', 'notices.finished'])
      expect(await call('orbit:settings:get', 'notices.finished')).toBe('on')
      expect(bound.trackerPolicy!(run.id)).toContain('Leave partial work open')
    } finally {
      waits.close()
    }
  })

  it('routes tracker work through provider discovery without a built-in writer', async () => {
    const { answerMcp } = await import('../../src/main/sessionTools/mcp')
    const { TurnWaits } = await import('../../src/main/sessionTools/waits')
    const { saveTrackerPolicy } = await import('../../src/main/tickets/policy')
    const waits = new TurnWaits(db, () => false)
    const snapshot = vi.fn(async () => [{ name: 'Demo Service', enabled: true, tools: ['read_record'] }])
    const sup = supervisor(Object.assign(new FakeAdapter('claude'), { connectorSnapshot: snapshot }))
    let bound!: import('../../src/main/sessionTools/mcp').SessionToolHandlers
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, sessionTools: { waits, server: { bind: tools => { bound = tools } } } })
    try {
      const folder = join(root, 'demo')
      mkdirSync(folder)
      saveTrackerPolicy(db, { folder }, { destination: { kind: 'Linear', name: 'Fixture' }, rules: { create: 'allow' } })
      const run = await call('orbit:sessions:start', {
        provider: 'claude', model: 'claude-opus-5-5', effort: null, fast: false, permissionProfile: 'auto', text: 'Demo', folder,
      }) as { id: string }
      const list = await answerMcp(run.id, { id: 1, method: 'tools/list' }, bound, 'dev')
      expect(JSON.stringify(list)).not.toMatch(/create_linear_ticket|complete_linear_ticket/)
      expect(bound.trackerPolicy!(run.id)).toContain('provider connector')
      const search = (args: Record<string, unknown>) => answerMcp(run.id, { id: 2, method: 'tools/call',
        params: { name: 'orbit_capabilities', arguments: args } }, bound, 'dev')
      const native = await search({ id: 'create_linear_ticket' })
      expect(JSON.stringify(native)).toContain('Unknown or removed feature')
      await search({ topic: 'reminders' })
      expect(snapshot).not.toHaveBeenCalled()
      const response = await search({ service: 'demo-service', operation: 'read_record' })
      expect(response).toMatchObject({ result: { content: [{ text: expect.stringContaining('"operation":"listed"') }] } })
      expect(snapshot).toHaveBeenCalledExactlyOnceWith(run.id, undefined)
    } finally {
      waits.close()
    }
  })

  it('serves discovery and proposes a managed draft action with no window IPC registration', async () => {
    renderer.destroy()
    const { answerMcp } = await import('../../src/main/sessionTools/mcp')
    const { TurnWaits } = await import('../../src/main/sessionTools/waits')
    const sup = supervisor()
    const folder = join(root, 'work')
    mkdirSync(folder)
    const run = await sup.startRun('claude', { text: 'Summarize the export.', images: [] }, { folder: realpathSync(folder) })
    const ready = deferred()
    const waits = new TurnWaits(db, () => false)
    let bound!: import('../../src/main/sessionTools/mcp').SessionToolHandlers
    const bind = vi.fn((tools: typeof bound) => { bound = tools })
    const { managed } = sessionServices(db, sup, NO_JOBS, {
      agents: AGENTS, ready: ready.promise, sessionTools: { waits, server: { bind } },
    })
    const changed = vi.fn()
    const off = onBroadcast(changed)
    try {
      const lookup = answerMcp(run.id, { id: 1, method: 'tools/call',
        params: { name: 'orbit_capabilities', arguments: { topic: 'managed agents' } } }, bound, 'dev')
      const draft = bound.draft!(run.id, { name: 'Release check', instructions: 'Summarize release notes.' }, 'plan')
      expect(changed).not.toHaveBeenCalled()
      expect(managed.portable.list().drafts).toEqual([])
      ready.resolve()
      expect(JSON.stringify(await lookup)).toContain('request_managed_agent_action')
      await expect(draft).resolves.toContain('Saved local draft')
      const [saved] = managed.portable.list().drafts
      const proposal = bound.managed!(run.id, 'request', {
        id: saved.id, revision: saved.revision, bindingVersion: null, action: 'archive',
      })
      await vi.waitFor(() => expect(changed).toHaveBeenCalledWith({ kind: 'managed-request', runId: run.id }))
      const request = managed.conversation.conversation(run.id, true).request
      expect(request).toMatchObject({ action: 'archive' })
      expect(managed.portable.list().drafts).toHaveLength(1)
      await managed.conversation.answer(run.id, request!.id, true)
      await expect(proposal).resolves.toContain('accepted and applied')
      expect(managed.portable.list().drafts).toEqual([])
      expect(bind).toHaveBeenCalledOnce()
      expect(handlers.size).toBe(0)
    } finally {
      off()
      waits.close()
    }
  })

  it('completes a session and tells its row without window IPC', async () => {
    renderer.destroy()
    const { runDoneMark } = await import('../../src/main/store/runs')
    const sup = supervisor()
    const run = await sup.startRun('claude', { text: 'Summarize the export.', images: [] }, { folder: root })
    const notify = vi.fn()
    const closeIdle = vi.fn(async () => {})
    const completion = sessionCompletion(db, notify, { closeIdle })
    const before = runDoneMark(db, run)!
    expect(before.doneAt).toBeNull()
    completion.save([{ type: 'run', id: run.id }], true)
    expect(runDoneMark(db, run)).toEqual({ doneAt: expect.any(String), doneRevision: before.doneRevision + 1 })
    expect(notify).toHaveBeenCalledExactlyOnceWith({ kind: 'sessions', runIds: [run.id] })
    expect(closeIdle).toHaveBeenCalledExactlyOnceWith(new Set(['run:' + run.id]))
    expect(handlers.size).toBe(0)
  })

  it('starts one managed scheduler and owns its resume listener through disposal', () => {
    const sessions = createSessionDeps(db, supervisor(), { ready: Promise.resolve(), broadcast })
    const wakes = new Set<() => void>()
    const onResume = vi.fn((wake: () => void) => {
      wakes.add(wake)
      return () => { wakes.delete(wake) }
    })
    const emit = vi.fn()
    const runtime = createManagedRuntime(sessions, {
      orbitHome, jobs: NO_JOBS, broadcast: emit, quitting: () => false, providersDetected: () => false,
      requestsChanged: () => {}, onResume,
    })
    disposers.push(runtime.dispose)
    const tick = vi.spyOn(runtime.runs, 'tick')
    runtime.start()
    runtime.start()
    expect(tick).toHaveBeenCalledOnce()
    expect(onResume).toHaveBeenCalledOnce()
    expect(emit).toHaveBeenCalledExactlyOnceWith({ kind: 'managed' })
    for (const wake of wakes) wake()
    expect(tick).toHaveBeenCalledTimes(2)
    runtime.dispose()
    runtime.start()
    expect(wakes.size).toBe(0)
    expect(tick).toHaveBeenCalledTimes(2)
    expect(onResume).toHaveBeenCalledOnce()
  })

  it('waits for launch before reading Orbit update status from the bound connector', async () => {
    const { createRun } = await import('../../src/main/store/runs')
    const { TurnWaits } = await import('../../src/main/sessionTools/waits')
    const run = createRun(db, { instruction: 'Read the running version', provider: 'codex', model: 'gpt-6.2-sol', effort: null, permissionProfile: 'auto', folder: '' })
    const ready = deferred()
    const load = vi.fn(async () => undefined)
    let bound!: import('../../src/main/sessionTools/mcp').SessionToolHandlers
    registerIpc(db, supervisor(), NO_JOBS, {
      agents: AGENTS, ready: ready.promise,
      sessionTools: {
        server: { bind: (tools) => { bound = tools } }, waits: new TurnWaits(db, () => false),
        updates: { runningVersion: '1.2.3', load },
      },
    })
    const status = bound.update!(run.id, UPDATE_STATUS_TOOL, {})
    expect(load).not.toHaveBeenCalled()
    ready.resolve()
    expect(JSON.parse(await status)).toMatchObject({ runningVersion: '1.2.3', supported: false })
    expect(load).toHaveBeenCalledOnce()
  })

  describe('session tools answer only a run whose agent runs under Orbit now', () => {
    const OPTIONS = { provider: 'claude', model: 'claude-opus-5-5', effort: null, fast: false, permissionProfile: 'auto', text: 'Tidy the changelog.' }
    /** One list_side_sessions call from `runId`, through the MCP layer the relay reaches. */
    const listFrom = async (bound: import('../../src/main/sessionTools/mcp').SessionToolHandlers, runId: string) => {
      const { answerMcp, LIST_TOOL } = await import('../../src/main/sessionTools/mcp')
      return answerMcp(runId, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: LIST_TOOL, arguments: {} } }, bound, '9.9.9')
    }
    const refused = async () => {
      const { NOT_LIVE } = await import('../../src/main/sessionTools/mcp')
      return { jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: NOT_LIVE }], isError: true } }
    }
    const answered = { jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: 'This session has no side sessions.' }] } }
    /** Orbit's IPC on `sup` with its session tools bound: a list call from a run through them, and a close for their waits. */
    const bindTools = async (sup: ReturnType<typeof supervisor>, ready?: Promise<void>) => {
      const { TurnWaits } = await import('../../src/main/sessionTools/waits')
      const waits = new TurnWaits(db, () => false)
      let bound!: import('../../src/main/sessionTools/mcp').SessionToolHandlers
      registerIpc(db, sup, NO_JOBS, { agents: AGENTS, ...(ready && { ready }), sessionTools: { waits, server: { bind: (tools) => { bound = tools } } } })
      return { bound, list: (runId: string) => listFrom(bound, runId), close: () => waits.close() }
    }

    it('preserves the parent handoff guard through the desktop binding for a run without a composer request', async () => {
      const { answerMcp, PARENT_TOOL } = await import('../../src/main/sessionTools/mcp')
      const claude = new FakeAdapter('claude')
      const sup = supervisor(claude)
      const tools = await bindTools(sup)
      try {
        const folder = join(root, 'work')
        mkdirSync(folder)
        const run = await sup.startRun('claude', { text: 'Inspect a sample.', images: [] }, { folder })
        const result = await answerMcp(run.id, {
          jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: PARENT_TOOL, arguments: { prompt: 'Take over' } },
        }, tools.bound, '9.9.9')
        expect(result).toMatchObject({ result: { isError: true, content: [{ text: expect.stringContaining('direct request') }] } })
        expect(claude.callsOf('start')).toHaveLength(1)
      } finally {
        tools.close()
      }
    })

    it('refuses a finished run, and an unknown one, while a live run, idle or held by its terminal, is answered', async () => {
      const claude = new FakeAdapter('claude')
      const sup = supervisor(claude)
      const tools = await bindTools(sup)
      try {
        const folder = join(root, 'work')
        mkdirSync(folder)
        const run = await call('orbit:sessions:start', { ...OPTIONS, folder }) as { id: string }
        await expect(tools.list(run.id)).resolves.toEqual(answered)
        // Its turn over, its process idles on: a call made as the turn ended is still its own.
        claude.emit(run.id, { type: 'turn.completed' })
        await expect(tools.list(run.id)).resolves.toEqual(answered)
        // Orbit's terminal takes the session: the adapter's process steps aside, the TUI is the run's agent.
        await sup.openTerminal(run.id)
        expect(claude.live.has(run.id)).toBe(false)
        await expect(tools.list(run.id)).resolves.toEqual(answered)
        await sup.releaseTerminal(run.id)
        // Its process gone, the run's id alone calls nothing.
        await claude.stop(run.id)
        await expect(tools.list(run.id)).resolves.toEqual(await refused())
        await expect(tools.list('no-such-run')).resolves.toEqual(await refused())
      } finally {
        tools.close()
      }
    })

    it('answers a run the launch takes back once it has, and only then', async () => {
      const folder = join(root, 'work')
      mkdirSync(folder)
      // A run whose turn was running when the last Orbit quit: its process went on under its keeper.
      const run = await supervisor().startRun('claude', { text: 'Tidy the changelog.', images: [] }, { folder })
      const claude = new FakeAdapter('claude')
      claude.reattach = async (cfg) => {
        claude.live.add(cfg.runId)
        return 'attached'
      }
      const sup = supervisor(claude)
      const ready = deferred()
      const tools = await bindTools(sup, ready.promise)
      try {
        const early = watched(tools.list(run.id))
        await wait(20)
        expect(early.state).toBe('pending')
        await sup.reconcileAfterRestart()
        ready.resolve()
        await expect(tools.list(run.id)).resolves.toEqual(answered)
        await waitUntil(() => early.state !== 'pending')
        expect(early).toEqual({ state: 'answered', value: answered })
      } finally {
        tools.close()
      }
    })
  })

  it('lets a Mac composer reply naming a model and project approve a cross-provider child there, with housekeeping off', async () => {
    const { TurnWaits } = await import('../../src/main/sessionTools/waits')
    process.env['ORBIT_HOME'] = join(root, 'orbit-data')
    const claude = new FakeAdapter('claude')
    const codex = new FakeAdapter('codex')
    const sup = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const waits = new TurnWaits(db, () => false)
    let bound!: import('../../src/main/sessionTools/mcp').SessionToolHandlers
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, sessionTools: { waits, server: { bind: (tools) => { bound = tools } } } })
    try {
      const parentFolder = join(root, 'work')
      const project = join(root, 'field-notes')
      mkdirSync(parentFolder)
      mkdirSync(project)
      const options = { provider: 'claude', model: 'claude-opus-5-5', effort: null, fast: false, permissionProfile: 'auto', text: 'Summarize the export.' }
      await call('orbit:sessions:start', { ...options, folder: project })
      const parent = await call('orbit:sessions:start', { ...options, folder: parentFolder }) as { id: string }
      claude.emit(parent.id, { type: 'turn.completed' })
      const text = 'Have astra review the export tests in Field Notes.'
      await call('orbit:sessions:reply', { type: 'run', id: parent.id }, text)
      claude.emit(parent.id, { type: 'turn.started' })
      await expect(bound.start(parent.id, {
        provider: 'codex', model: 'astra', folder: 'Field Notes', prompt: 'Review the export tests.',
      })).resolves.toContain(realpathSync(project))
      expect(codex.callsOf('start')[0]?.cfg).toMatchObject({ folder: realpathSync(project), permissionProfile: 'auto' })
    } finally {
      waits.close()
    }
  })

  it('lifts a live managed review to its family and wakes a waiting parent without exposing quick approval', async () => {
    const { createRun } = await import('../../src/main/store/runs')
    const { TurnWaits } = await import('../../src/main/sessionTools/waits')
    const { sessionFamilies, sideSessionsUnder } = await import('../../src/shared/outside')
    const folder = join(root, 'work')
    mkdirSync(folder)
    const options = { instruction: 'Check releases', model: 'fixture-model', effort: null, permissionProfile: 'auto', folder, status: 'running' } as const
    const parent = createRun(db, { ...options, provider: 'codex', nativeRef: 'parent' })
    const child = createRun(db, { ...options, provider: 'claude', nativeRef: 'child', parentRef: 'codex:parent' })
    const waits = new TurnWaits(db, () => false)
    let bound!: import('../../src/main/sessionTools/mcp').SessionToolHandlers
    registerIpc(db, supervisor(), NO_JOBS, {
      agents: AGENTS, sessionTools: { waits, server: { bind: (tools) => { bound = tools } } },
    })
    await bound.draft!(child.id, { name: 'Release check', instructions: 'Summarize changes to the release notes.' }, 'plan')
    const [draft] = JSON.parse(await bound.managed!(child.id, 'list', {}))
    const rows = async () => await call('orbit:sessions:list') as import('../../src/shared/types').OutsideRow[]
    const changed = vi.fn()
    const off = onBroadcast(changed)
    try {
      const waiting = waits.wait(parent.id, child.id, 0, 30_000)
      const request = bound.managed!(child.id, 'request', { id: draft.id, revision: draft.revision, bindingVersion: null, action: 'archive' })
      await expect(waiting).resolves.toMatchObject({ kind: 'needs-user', reason: 'managed' })
      expect(changed).toHaveBeenCalledWith({ kind: 'sessions', runIds: [child.id] })
      await expect(bound.list(parent.id)).resolves.toContain('review a request in the composer')
      await expect(call('orbit:sessions:thread', { type: 'run', id: child.id })).resolves.toMatchObject({
        status: { text: 'Waiting for you' }, pending: [], approvals: [],
      })
      const [family] = sessionFamilies(await rows(), Date.now())
      expect(family.row.id).toBe(parent.id)
      expect(family.placement).toMatchObject({ column: 'needs_you', reason: 'approval' })
      const [side] = sideSessionsUnder(family, parent.id)
      expect(side).toMatchObject({ id: child.id, managedReview: true, needsYou: true })
      expect(side.approval).toBeUndefined()
      const view = await call('orbit:managed:conversation', child.id, true) as import('../../src/shared/managedRuns').ManagedConversation
      expect(view.drafts).toEqual([])
      await expect(call('orbit:managed:answer', parent.id, view.request!.id, true)).rejects.toThrow(/expired/)
      changed.mockClear()
      await call('orbit:managed:answer', child.id, view.request!.id, false)
      await expect(request).resolves.toContain('dismissed')
      expect(changed).toHaveBeenCalledWith({ kind: 'sessions', runIds: [child.id] })
      expect(sessionFamilies(await rows(), Date.now())[0].placement.column).toBe('working')
      await expect(bound.list(parent.id)).resolves.not.toContain('review a request in the composer')
    } finally {
      off()
      waits.close()
    }
  })

  /** Orbit's IPC over the session tools, a Claude session the user began from the composer, and its MCP handlers. */
  async function composerSession(text: string) {
    const { TurnWaits } = await import('../../src/main/sessionTools/waits')
    process.env['ORBIT_HOME'] = join(root, 'orbit-data')
    const claude = new FakeAdapter('claude')
    const codex = new FakeAdapter('codex')
    const sup = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const waits = new TurnWaits(db, () => false)
    let bound!: import('../../src/main/sessionTools/mcp').SessionToolHandlers
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, sessionTools: { waits, server: { bind: (tools) => { bound = tools } } } })
    const folder = join(root, 'work')
    mkdirSync(folder, { recursive: true })
    const options = { provider: 'claude', model: 'claude-opus-5-5', effort: null, fast: false, permissionProfile: 'auto', folder, text: 'Draft a release check.' }
    const run = await call('orbit:sessions:start', options) as { id: string }
    claude.emit(run.id, { type: 'turn.completed' })
    await call('orbit:sessions:reply', { type: 'run', id: run.id }, text)
    claude.emit(run.id, { type: 'turn.started' })
    await bound.draft!(run.id, { name: 'Release check', instructions: 'Summarize changes to the release notes.' }, 'plan')
    const [draft] = JSON.parse(await bound.managed!(run.id, 'list', {})) as { id: string; revision: number }[]
    const archive = () => bound.managed!(run.id, 'request', { id: draft!.id, revision: draft!.revision, bindingVersion: null, action: 'archive' })
    const userSaid = (text: string) => listEventsForRun(db, run.id).some((e) => e.type === 'message' && e.role === 'user' && e.text === text)
    const request = async () => (await call('orbit:managed:conversation', run.id, true) as import('../../src/shared/managedRuns').ManagedConversation).request
    return { run, folder, claude, codex, bound, waits, archive, userSaid, request }
  }

  it('applies a managed agent action the user’s own message asked for, and leaves one the agent proposed for review', async () => {
    const asked = await composerSession('Archive the release check.')
    try {
      await expect(asked.archive()).resolves.toContain('The user asked for it in their message')
      await expect(asked.request()).resolves.toBeNull()
      await expect(asked.bound.managed!(asked.run.id, 'list', {})).resolves.toBe('[]')
    } finally {
      asked.waits.close()
    }
    handlers.clear()
    // The agent's own words never approve: only what the user typed began this turn.
    const proposed = await composerSession('Summarize the export.')
    try {
      proposed.claude.emit(proposed.run.id, { type: 'message', role: 'assistant', text: 'Archiving the release check now.', final: false })
      const pending = watched(proposed.archive())
      await vi.waitFor(async () => expect(await proposed.request()).not.toBeNull())
      expect(pending.state).toBe('pending')
      await call('orbit:managed:answer', proposed.run.id, (await proposed.request())!.id, false)
      await vi.waitFor(() => expect(pending.state).not.toBe('pending'))
      expect(pending.value).toContain('dismissed')
    } finally {
      proposed.waits.close()
    }
  })

  it('takes a plain yes typed in the composer as the click on a pending request, never sending it; anything more goes to the session', async () => {
    const { run, waits, archive, userSaid, request, bound } = await composerSession('Summarize the export.')
    try {
      const applied = watched(archive())
      await vi.waitFor(async () => expect(await request()).not.toBeNull())
      await call('orbit:sessions:reply', { type: 'run', id: run.id }, 'yes, but keep it for now')
      expect(applied.state).toBe('pending')
      await expect(request()).resolves.not.toBeNull()
      await expect(call('orbit:sessions:reply', { type: 'run', id: run.id }, 'Yes, do it.')).resolves.toEqual({ type: 'run', id: run.id })
      await vi.waitFor(() => expect(applied.state).not.toBe('pending'))
      expect(applied).toEqual({ state: 'answered', value: 'Request accepted and applied.' })
      expect(userSaid('Yes, do it.')).toBe(false)
      await expect(request()).resolves.toBeNull()
      await expect(bound.managed!(run.id, 'list', {})).resolves.toBe('[]')
    } finally {
      waits.close()
    }
  })

  it('proposes a side session in a project the user did not name, started by their typed yes or dismissed by a no', async () => {
    const { run, waits, bound, codex, userSaid } = await composerSession('Look over the notes when you can.')
    try {
      const project = join(root, 'notes')
      mkdirSync(project)
      const declined = watched(bound.start(run.id, { provider: 'codex', model: 'astra', folder: project, prompt: 'Review the notes.' }))
      await vi.waitFor(async () => expect(await call('orbit:runs:proposals', run.id)).toHaveLength(1))
      await call('orbit:runs:continue', run.id, 'no')
      await vi.waitFor(() => expect(declined.state).not.toBe('pending'))
      expect(declined).toMatchObject({ state: 'failed', value: { message: expect.stringContaining('The user declined') } })
      const started = watched(bound.start(run.id, { provider: 'codex', model: 'astra', folder: project, prompt: 'Review the notes.' }))
      const [proposal] = await vi.waitFor(async () => {
        const open = await call('orbit:runs:proposals', run.id) as import('../../src/shared/types').StartProposal[]
        expect(open).toHaveLength(1)
        return open
      })
      expect(proposal).toMatchObject({ provider: 'codex', folder: realpathSync(project), task: 'Review the notes.' })
      await call('orbit:runs:continue', run.id, 'go ahead')
      await vi.waitFor(() => expect(started.state).not.toBe('pending'))
      expect(started).toMatchObject({ state: 'answered', value: expect.stringContaining('Started side session') })
      expect(codex.callsOf('start')[0]?.cfg).toMatchObject({ folder: realpathSync(project) })
      expect(userSaid('go ahead') || userSaid('no')).toBe(false)
      await expect(call('orbit:runs:answerProposal', run.id, proposal!.id, true)).resolves.toBe(false)
    } finally {
      waits.close()
    }
  })

  it('saves from a known session and exports only the reviewed definition, even with housekeeping off', async () => {
    const { dialog } = await import('electron')
    const { createRun } = await import('../../src/main/store/runs')
    const { TurnWaits } = await import('../../src/main/sessionTools/waits')
    const { REVIEWER } = await import('../../src/shared/portableAgents')
    const { name, instructions, examples } = REVIEWER
    const session = createRun(db, { instruction: 'private chat', provider: 'codex', model: 'gpt-6.2-sol', effort: null, permissionProfile: 'auto', folder: '' })
    let bound!: import('../../src/main/sessionTools/mcp').SessionToolHandlers
    registerIpc(db, supervisor(), NO_JOBS, {
      agents: AGENTS, ready: Promise.resolve(),
      sessionTools: { server: { bind: (tools) => { bound = tools } }, waits: new TurnWaits(db, () => false) },
    })
    await expect(bound.draft!('unknown', {})).rejects.toThrow(/Unknown session/)
    await expect(bound.draft!(session.id, { name, instructions, examples })).resolves.toContain('Agents → Orbit Managed. No deployment')
    const { drafts, model } = await call('orbit:portable:list') as import('../../src/shared/portableAgents').DraftList
    expect(model).toBeNull()
    expect(drafts).toHaveLength(1)
    await expect(call('orbit:portable:preview', REVIEWER, 'another model')).rejects.toThrow(/unavailable/)
    const filePath = join(root, 'review.json')
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath })
    await expect(call('orbit:portable:export', drafts[0].definition)).resolves.toBe(true)
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual(REVIEWER)
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [filePath] })
    const imported = await call('orbit:portable:import')
    vi.mocked(dialog.showOpenDialog).mockClear()
    vi.mocked(dialog.showSaveDialog).mockClear()
    const copy = await call('orbit:portable:save', imported) as import('../../src/shared/portableAgents').AgentDraft
    expect(copy.id).not.toBe(drafts[0].id)
    expect(handlers.has('orbit:portable:remove')).toBe(false)
    const changed = vi.fn()
    const off = onBroadcast(changed)
    try {
      await call('orbit:portable:archive', copy)
      expect(changed).toHaveBeenCalledWith({ kind: 'portable', archivedId: copy.id })
    } finally {
      off()
    }
    expect(JSON.parse(readFileSync(join(root, 'agents', 'archived-' + copy.id, 'definition.json'), 'utf8'))).toEqual(copy)
    await expect(call('orbit:portable:list')).resolves.toMatchObject({ drafts })
    const plan = { name: 'Escalations', instructions: 'When support tags an escalation, draft a private summary.' }
    await expect(bound.draft!(session.id, plan, 'plan')).resolves.toContain('No deployment')
    await expect(call('orbit:portable:list')).resolves.toMatchObject({
      drafts: expect.arrayContaining([expect.objectContaining({ definition: { schemaVersion: 2, ...plan } })]),
    })
    await expect(call('orbit:managed:conversation', session.id)).resolves.toMatchObject({
      drafts: [{ revision: 1, definition: { schemaVersion: 2, ...plan } }], request: null,
    })
    await expect(bound.draft!(session.id, { ...plan, token: 'private' }, 'plan')).rejects.toThrow()
    await expect(bound.draft!(session.id, { ...plan, instructions: 'Bearer ' + 'x'.repeat(20) }, 'plan')).rejects.toThrow()
  })

  it('does not start Calendar Agent on a fallback when the stored Copilot preference is unavailable', async () => {
    const claude = new FakeAdapter('claude')
    registerIpc(db, supervisor(claude), NO_JOBS, {
      agents: { ...AGENTS, current: () => ({ ...everyAgent('missing'), claude: 'installed' }) },
      providerShown: provider => provider === 'claude',
    })
    await call('orbit:settings:set', AGENT_PREFERRED_KEY, 'copilot')
    await expect(call('orbit:calendar:enable')).rejects.toThrow(/supports managed agents/)
    await expect(call('orbit:calendar:status')).resolves.toEqual({ enabled: false })
    expect(claude.calls).toEqual([])
  })

  it('enables a reviewed schedule in the approval write and rejects invalid or stale approvals', async () => {
    const claude = new FakeAdapter('claude')
    registerIpc(db, supervisor(claude), NO_JOBS, {
      agents: { ...AGENTS, current: () => everyAgent('unknown') },
      providerShown: provider => provider === 'claude',
    })
    const draft = await call('orbit:portable:save', { schemaVersion: 2, name: 'Notes', instructions: 'Check notes.' })
    const config = { folder: realpathSync(root), provider: 'claude', model: DEFAULT_MODEL.claude.model, time: '09:30' }
    const { project, timeZone } = await call('orbit:managed:reviewFolder', config.folder) as { project: unknown; timeZone: string }
    expect(timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
    const approve = (folder: unknown, enable: unknown, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) =>
      call('orbit:managed:configure', draft, null, config, folder, { enable, timeZone })
    await expect(approve(project, undefined)).rejects.toThrow(/schedule state/)
    await expect(approve(project, 'true')).rejects.toThrow(/schedule state/)
    await expect(approve(undefined, true)).rejects.toThrow(/project folder/)
    await expect(approve(project, true, 'stale zone')).rejects.toThrow(/time zone changed/)
    await approve(project, true)
    await expect(approve(project, false)).rejects.toThrow(/settings changed/)
    await expect(call('orbit:managed:state', draft)).resolves.toMatchObject({
      binding: { approved: true, enabled: true }, nextAt: expect.any(Number), history: [],
    })
    expect(claude.calls).toEqual([])
  })

  it('routes managed editor updates to the requesting page and stops them when its read ends', async () => {
    registerIpc(db, supervisor(), NO_JOBS, { agents: AGENTS })
    const draft = await call('orbit:portable:save', { schemaVersion: 2, name: 'Notes', instructions: 'Check notes.' })
    const watch = randomUUID()
    const changed = vi.fn()
    recordChange = changed
    const caller = 'example-run'
    const contents = renderer.sender as unknown as Electron.WebContents
    await call('orbit:managed:state', draft, caller, watch)
    const updates = () => changed.mock.calls.map(([event]) => event).filter(event => event.kind === 'managed-editor')
    try {
      broadcast({ kind: 'sessions', runIds: ['other-run'] })
      expect(updates()).toEqual([])
      broadcast({ kind: 'sessions', runIds: [caller] })
      expect(updates()).toEqual([{ kind: 'managed-editor', watch }])
      await call('orbit:managed:stopState', watch)
      broadcast({ kind: 'sessions', runIds: [caller] })
      expect(updates()).toHaveLength(1)
      await call('orbit:managed:state', draft, caller, watch)
      forgetThreadUpdates(contents)
      broadcast({ kind: 'sessions', runIds: [caller] })
      expect(updates()).toHaveLength(1)
    } finally { forgetThreadUpdates(contents) }
  })

  it('lists portfolio data only for configured local managed drafts', async () => {
    const claude = new FakeAdapter('claude')
    registerIpc(db, supervisor(claude), NO_JOBS, {
      agents: { ...AGENTS, current: () => everyAgent('unknown') },
      providerShown: provider => provider === 'claude',
    })
    const plan = { schemaVersion: 2, name: 'Release checks', instructions: 'Read the latest release notes.' }
    const draft = await call('orbit:portable:save', plan) as import('../../src/shared/portableAgents').AgentDraft
    await call('orbit:portable:save', { ...plan, name: 'Unconfigured checks' })
    await call('orbit:portable:save', { ...plan, name: 'Imported checks' }, undefined, true)
    const folder = realpathSync(root)
    const { project } = await call('orbit:managed:reviewFolder', folder) as { project: unknown }
    await call('orbit:managed:configure', draft, null, { folder, provider: 'claude', model: DEFAULT_MODEL.claude.model, time: null }, project, { enable: false, timeZone: 'UTC' })
    await expect(call('orbit:portable:list')).resolves.toMatchObject({
      drafts: [expect.anything(), expect.anything(), expect.anything()],
      localSchedules: { [draft.id]: null },
      portfolio: { [draft.id]: { folder, provider: 'claude', history: [] } },
    })
    const list = await call('orbit:portable:list') as import('../../src/shared/portableAgents').DraftList
    expect(Object.keys(list.portfolio!)).toEqual([draft.id])
    await expect(call('orbit:portable:list', [draft.id])).resolves.toMatchObject({
      drafts: [draft], portfolio: list.portfolio,
    })
    expect(claude.calls).toEqual([])
  })

  it('resolves a new linked task by ID before the next list and hides dismissed tasks', async () => {
    registerIpc(db, supervisor(new FakeAdapter('claude')), NO_JOBS, { agents: AGENTS })
    const task = await call('orbit:todos:create', { text: 'Review slides' }) as { id: string }
    expect(await call('orbit:links:task', task.id)).toBe('Review slides')
    await call('orbit:todos:close', task.id, 'dismissed')
    expect(await call('orbit:links:task', task.id)).toBeNull()
  })

  it('registers every channel at once and holds a call that acts until ready resolves', async () => {
    const claude = new FakeAdapter('claude')
    const ready = deferred()
    registerIpc(db, supervisor(claude), NO_JOBS, { agents: AGENTS, ready: ready.promise })
    expect(handlers.has('orbit:todos:create')).toBe(true)
    expect(handlers.has('orbit:sessions:start')).toBe(true)

    const started = handlers.get('orbit:sessions:start')!(renderer.event, {
      provider: 'claude', model: 'claude-opus-5-5', effort: null, fast: false, folder: root, permissionProfile: 'auto', text: 'Go',
    })
    const made = watched(call('orbit:todos:create', { text: 'Made while launching' }))
    await wait(20)
    expect(claude.callsOf('start')).toEqual([])
    expect(made.state).toBe('pending')
    expect(db.prepare('SELECT text FROM todos').all()).toEqual([])

    ready.resolve()
    await started
    expect(claude.callsOf('start')).toHaveLength(1)
    expect(made).toMatchObject({ state: 'answered', value: { text: 'Made while launching' } })
    expect(db.prepare('SELECT text FROM todos').all()).toEqual([{ text: 'Made while launching' }])
  })

  it("the board's lists answer from the database while ready is still pending", async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { createRun } = await import('../../src/main/store/runs')
    const { createTodo } = await import('../../src/main/store/todos')
    const { setPinned } = await import('../../src/main/store/board')
    upsertExternalSession(db, {
      provider: 'claude', nativeRef: '00000000-0000-4000-8000-00000000cd01', folder: null, title: 'Outside placeholder', firstMessage: 'Placeholder ask', lastActivityAt: 1,
    })
    // A run a quit left running: its card shows that status until the launch settles it.
    createRun(db, {
      instruction: 'Placeholder run', provider: 'codex', model: 'gpt-6.2-sol', effort: null,
      permissionProfile: 'auto', folder: '', status: 'running',
    })
    createTodo(db, { text: 'Ping the vendor', by: 'chad', origin: 'manual' })
    setPinned(db, 'claude:00000000-0000-4000-8000-00000000cd01', true)
    registerIpc(db, supervisor(), NO_JOBS, { agents: AGENTS, ready: new Promise<void>(() => {}) })

    expect(await call('orbit:outside:list')).toMatchObject([{ kind: 'outside', provider: 'claude', title: 'Outside placeholder' }])
    expect(await call('orbit:sessions:list')).toMatchObject([{ kind: 'run', provider: 'codex', title: 'Placeholder run', lastTurn: 'in_progress' }])
    expect(await call('orbit:board:layout')).toEqual({ groups: [], groupOf: {}, pinned: ['claude:00000000-0000-4000-8000-00000000cd01'] })
    expect(await call('orbit:todos:list')).toMatchObject({ todos: [{ text: 'Ping the vendor', state: 'open' }], suggestions: [] })
  })

  it("the board's lists carry the dot's running tasks on its row and fold its local Codex task under it", async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { createRun, setNativeRef } = await import('../../src/main/store/runs')
    const dotRun = createRun(db, { instruction: 'Hi', provider: 'dot', model: 'dot', effort: null, permissionProfile: 'auto', folder: '' })
    setNativeRef(db, dotRun.id, 'room-pip')
    const { id: taskId } = upsertExternalSession(db, { provider: 'codex', nativeRef: 'task-1', folder: null, title: 'Local task', firstMessage: 'Placeholder', lastActivityAt: 1 })
    const jobs = [{ id: 'task-1', kind: 'agent' as const, name: 'Local task', startedAt: new Date().toISOString(), activity: null }]
    const dot = { status: () => ({ state: 'ready' as const, name: 'Pip', roomId: 'room-pip' }), refresh: async () => ({ state: 'ready' as const, name: 'Pip', roomId: 'room-pip' }), board: () => ({ roomId: 'room-pip', jobs, taskIds: new Set(['task-1']) }) }
    registerIpc(db, supervisor(), NO_JOBS, { agents: AGENTS, ready: new Promise<void>(() => {}), dot })
    expect(await call('orbit:sessions:list')).toMatchObject([{ id: dotRun.id, provider: 'dot', jobs }])
    expect(await call('orbit:outside:list')).toMatchObject([{ id: taskId, parentId: dotRun.id }])
  })

  it("the board's lists mark the dot's own work by every task id it named this launch, as the updates' rows do, while it is not connected", async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { createRun, setNativeRef } = await import('../../src/main/store/runs')
    upsertExternalSession(db, { provider: 'codex', nativeRef: 'task-2', folder: null, title: 'Earlier task', firstMessage: 'Placeholder', lastActivityAt: 1 })
    upsertExternalSession(db, { provider: 'codex', nativeRef: 'typed', folder: null, title: 'Typed by hand', firstMessage: 'Placeholder', lastActivityAt: 2 })
    // A task of the dot's Chad continued in Orbit is a run on the board: still the dot's own work.
    const continued = createRun(db, { instruction: 'Hi', provider: 'codex', model: 'gpt-6.2-sol', effort: null, permissionProfile: 'auto', folder: '' })
    setNativeRef(db, continued.id, 'task-3')
    const off = { state: 'off' as const }
    const dot = { status: () => off, refresh: async () => off, board: () => null, taskIds: () => new Set(['task-2', 'task-3']) }
    registerIpc(db, supervisor(), NO_JOBS, { agents: AGENTS, ready: new Promise<void>(() => {}), dot })
    const outside = (await call('orbit:outside:list')) as { title: string; dotTask?: true }[]
    expect(outside.map((r) => [r.title, r.dotTask ?? false])).toEqual([
      ['Typed by hand', false],
      ['Earlier task', true],
    ])
    expect(await call('orbit:sessions:list')).toMatchObject([{ id: continued.id, dotTask: true }])
  })

  it('no other channel answers before ready: a channel waits unless it is opted in', async () => {
    registerIpc(db, supervisor(), NO_JOBS, { agents: AGENTS, ready: new Promise<void>(() => {}) })
    const calls = [...handlers.keys()].sort().map((channel) => ({ channel, seen: watched(call(channel)) }))
    await wait(30)
    expect(calls.filter((c) => c.seen.state !== 'pending').map((c) => c.channel)).toEqual(BEFORE_READY)
    // Reads of a session's thread are among those that wait, like every write.
    const waiting = calls.filter((c) => c.seen.state === 'pending').map((c) => c.channel)
    expect(waiting).toEqual(expect.arrayContaining(['orbit:sessions:thread', 'orbit:sessions:folders', 'orbit:todos:create', 'orbit:launched']))
  })

  it('validates subagent IPC arguments before reading a session', async () => {
    registerIpc(db, supervisor(), NO_JOBS, { agents: AGENTS })
    const ref = { type: 'outside', id: 'unknown' }
    await expect(call('orbit:sessions:subagents', { type: 'invalid', id: 'unknown' })).rejects.toThrow('Invalid session')
    await expect(call('orbit:sessions:subagentPage', ref, {}, null)).rejects.toThrow('Invalid subagent page request')
    await expect(call('orbit:sessions:subagentPage', ref, 'a1', 0)).rejects.toThrow('Invalid subagent page request')
    await expect(call('orbit:sessions:subagentPage', ref, 'a1', null)).rejects.toThrow('Unknown outside session')
  })

  it('when ready settles, tells every window to read the early lists again, then answers orbit:launched', async () => {
    const order: unknown[] = []
    recordChange = (event) => order.push(event)
    try {
      const ready = deferred()
      registerIpc(db, supervisor(), NO_JOBS, { agents: AGENTS, ready: ready.promise })
      const during = watched(call('orbit:launched').then((v) => (order.push('launched answered'), v)))
      await wait(20)
      expect(during.state).toBe('pending')
      expect(order).toEqual([])
      ready.resolve()
      await wait(0)
      // A page hears the events before its answer: what it read before the launch finished is stale, and nothing else is.
      expect(order).toEqual([...AT_READY, 'launched answered'])
      expect(during).toEqual({ state: 'answered', value: undefined })
      // Asked after the launch: answered at once, with nothing told again (a page that asks now reads fresh lists).
      expect(await call('orbit:launched')).toBeUndefined()
      expect(order).toEqual([...AT_READY, 'launched answered'])
    } finally {
      recordChange = undefined
    }
  })

  it('a launch that fails rejects every waiting call with why, and tells every window to read the early lists again', async () => {
    const sent: unknown[] = []
    recordChange = (event) => sent.push(event)
    try {
      const { createTodo } = await import('../../src/main/store/todos')
      createTodo(db, { text: 'Held', by: 'chad', origin: 'manual' })
      const ready = deferred()
      registerIpc(db, supervisor(), NO_JOBS, { agents: AGENTS, ready: ready.promise })
      expect(await call('orbit:todos:list')).toMatchObject({ todos: [{ text: 'Held' }] })
      const made = call('orbit:todos:create', { text: 'Never made' })
      const launched = call('orbit:launched')
      const folders = call('orbit:sessions:folders')
      ready.reject(new Error('the check of last time’s runs threw'))
      await expect(made).rejects.toThrow('the check of last time’s runs threw')
      await expect(launched).rejects.toThrow('the check of last time’s runs threw')
      await expect(folders).rejects.toThrow('the check of last time’s runs threw')
      // A call made after the failure fails the same way.
      await expect(call('orbit:launched')).rejects.toThrow('the check of last time’s runs threw')
      expect(db.prepare('SELECT text FROM todos').all()).toEqual([{ text: 'Held' }])
      // A check that settled some runs before it threw has changed what the early lists answer: the windows are told.
      expect(sent).toEqual(AT_READY)
    } finally {
      recordChange = undefined
    }
  })
})

describe('IPC senders', () => {
  it('answers only the main frame of Orbit’s page, on handle, early and directly registered channels', async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, ready: Promise.resolve() })
    const snapshot = vi.fn(() => ({ claude: [] }))
    registerModelsIpc({ snapshot } as never)
    // handle, early, and one registered without either.
    for (const channel of ['orbit:dot:status', 'orbit:themes:list', 'orbit:models:get']) {
      for (const e of strangerEvents()) expect(await handlers.get(channel)!(e)).toBeUndefined()
    }
    expect(snapshot).not.toHaveBeenCalled()
    expect(await handlers.get('orbit:dot:status')!(renderer.event)).toEqual({ state: 'off' })
    expect(await handlers.get('orbit:themes:list')!(renderer.event)).toEqual(expect.objectContaining({ themes: expect.any(Array) }))
    expect(await handlers.get('orbit:models:get')!(renderer.event)).toEqual({ claude: [] })
  })
})

describe('hours channel', () => {
  it("holds a call until the launch's start is done, so the scan reads records with the shell's environment in", async () => {
    const ready = deferred()
    const weekHours = { agentMs: 0, previousAgentMs: 0, asOf: Date.UTC(2026, 10, 30), timeZone: 'UTC' }
    const hours = { get: vi.fn(async () => weekHours) }
    registerUsageIpc({ snapshot: () => ({}) }, hours, ready.promise)

    const answer = handlers.get('orbit:hours:get')!(renderer.event)
    expect(hours.get).not.toHaveBeenCalled()
    ready.resolve()
    await expect(answer).resolves.toEqual(weekHours)
    expect(hours.get).toHaveBeenCalledOnce()
  })

  it('does zero hours work for a page reloaded before launch is ready', async () => {
    const ready = deferred()
    const weekHours = { agentMs: 0, previousAgentMs: 0, asOf: Date.UTC(2026, 10, 30), timeZone: 'UTC' }
    const hours = { get: vi.fn(async () => weekHours) }
    const usage = { snapshot: vi.fn(() => ({})) }
    registerUsageIpc(usage, hours, ready.promise)

    const get = handlers.get('orbit:hours:get')!
    const stale = get(renderer.event)
    renderer.navigate()
    renderer.commit()
    expect(handlers.get('orbit:usage:get')!(renderer.event)).toEqual({})
    ready.resolve()
    await expect(stale).rejects.toThrow('Untrusted Orbit renderer')
    expect(hours.get).not.toHaveBeenCalled()
    await expect(get(renderer.event)).resolves.toEqual(weekHours)
    expect(hours.get).toHaveBeenCalledOnce()
  })
})

describe('usage channel', () => {
  it('answers the last usage snapshot at once, and has no channel to make the renderer read usage again', async () => {
    const snap = { claude: { provider: 'claude', state: 'ok', headline: null, windows: [], checkedAt: '2026-12-03T17:00:00.000Z' } }
    const usage = { snapshot: vi.fn(() => snap) }
    registerUsageIpc(usage as never, { get: vi.fn() } as never)
    await expect(Promise.resolve(handlers.get('orbit:usage:get')!(renderer.event))).resolves.toEqual(snap)
    expect(handlers.has('orbit:usage:refresh')).toBe(false)
  })

  it('reads usage and models visibility again when the hidden providers setting changes, and for no other setting', async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const usage = { visibilityChanged: vi.fn(async () => ({})) }
    const models = { visibilityChanged: vi.fn(async () => ({})) }
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, ready: Promise.resolve(), onSetting: visibilityOnSetting(usage, models) })
    await handlers.get('orbit:settings:set')!(renderer.event, 'ui.layout', 'top')
    expect(usage.visibilityChanged).not.toHaveBeenCalled()
    expect(models.visibilityChanged).not.toHaveBeenCalled()
    await handlers.get('orbit:settings:set')!(renderer.event, HIDDEN_KEY, '["codex"]')
    expect(usage.visibilityChanged).toHaveBeenCalledTimes(1)
    expect(models.visibilityChanged).toHaveBeenCalledTimes(1)
  })
})

describe('settings channel', () => {
  const register = (onSetting = vi.fn()) => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, ready: Promise.resolve(), onSetting })
  }
  const set = async (key: unknown, value: unknown) => handlers.get('orbit:settings:set')!(renderer.event, key, value)
  const get = async (key: unknown) => handlers.get('orbit:settings:get')!(renderer.event, key)
  const stored = () => db.prepare('SELECT key, value FROM settings ORDER BY key').all()

  it('rejects a stale delegation snapshot after a reviewed preference changed sharing', async () => {
    register()
    const update = (value: string, expected: string | null) => handlers.get('orbit:settings:set')!(renderer.event, 'delegation', value, expected)
    const before = JSON.stringify({ crossProvider: true })
    await update(before, null)
    const reviewed = JSON.stringify({ crossProvider: false })
    await set('delegation', reviewed)
    await expect(update(JSON.stringify({ crossProvider: true, strategy: 'balanced' }), before)).rejects.toThrow('setting changed')
    expect(await get('delegation')).toBe(reviewed)
  })

  it('only broadcasts and reschedules changed work hours and shifts on a setup retry', async () => {
    const onSetting = vi.fn()
    register(onSetting)
    const changed = vi.fn()
    const off = onBroadcast(event => { if (event.kind === 'settings') changed(event.key) })
    try {
      const schedule = JSON.stringify({ days: [1], start: '09:00', end: '17:00', timeZone: 'UTC' })
      const save = (shifts: string) => handlers.get('orbit:shifts:saveSchedule')!(renderer.event, schedule, shifts)
      await expect(save('invalid')).rejects.toThrow('Invalid schedule or shifts')
      expect(await get('schedule')).toBeNull()
      const shifts = JSON.stringify({ nightDays: [] })
      await save(shifts)
      await save(shifts)
      expect(await get('shifts')).toBe(shifts)
      expect(onSetting.mock.calls).toEqual([['schedule']])
      expect(changed.mock.calls).toEqual([['schedule'], ['shifts']])
      await save(JSON.stringify({ nightDays: [1] }))
      expect(onSetting.mock.calls).toEqual([['schedule'], ['shifts']])
      expect(changed.mock.calls).toEqual([['schedule'], ['shifts'], ['shifts']])
    } finally {
      off()
    }
  })

  it('refuses a key Orbit does not know, to read or write, before touching the store', async () => {
    register()
    const before = stored()
    for (const key of ['not.a.setting', 'dot.enabled.extra', '', 'delegation.run.', 42, null]) {
      await expect(set(key, 'on')).rejects.toThrow('Unknown setting')
      await expect(get(key)).rejects.toThrow('Unknown setting')
    }
    expect(stored()).toEqual(before)
  })

  it("refuses a key only main writes, and a value that is not in its key's shape", async () => {
    register()
    await expect(set('orbit.folderGrants', '["/"]')).rejects.toThrow("Orbit's window cannot change setting orbit.folderGrants")
    await expect(set('notifications.lastReadVersion', '9.9.9')).rejects.toThrow("Orbit's window cannot change setting")
    await expect(set('claude.remoteControl', 'yes')).rejects.toThrow('Invalid value for setting claude.remoteControl')
    await expect(set('claude.remoteControl', true)).rejects.toThrow('Invalid value for setting claude.remoteControl')
    await expect(set('appearance', '{not json')).rejects.toThrow('Invalid value for setting appearance')
    await expect(set('ui.railWidth', 'wide')).rejects.toThrow('Invalid value for setting ui.railWidth')
    expect(await get('orbit.folderGrants')).toBeNull()
    expect(await get('claude.remoteControl')).toBeNull()
  })

  it('writes and reads back the keys the window uses, a family key among them', async () => {
    register()
    const writes: [string, string][] = [
      ['ui.layout', 'left'],
      ['ui.railWidth', '240'],
      ['appearance', '{"color":"slate"}'],
      ['codex.chrome', 'off'],
      ['onboarding.done', '1'],
      ['delegation.run.r1', 'economy'],
    ]
    for (const [key, value] of writes) await set(key, value)
    for (const [key, value] of writes) expect(await get(key)).toBe(value)
  })

  it("turning remote control on through the window keeps one notice in the bell and tells the app's listener once", async () => {
    register()
    const { Notifications } = await import('../../src/main/notifications')
    const { onSendingNotice } = await import('../../src/main/store/settings')
    const heard = vi.fn()
    onSendingNotice(db, heard)
    await set('codex.remoteControl', 'on')
    await set('codex.remoteControl', 'on')
    const listed = new Notifications(db, '0.1.0', () => ({ releases: null, error: null })).list()
    expect(listed).toEqual([expect.objectContaining({ kind: 'sending', title: 'Codex remote control is on', section: 'providers', read: false })])
    expect(heard).toHaveBeenCalledTimes(1)
  })
})

describe('models channel', () => {
  it('answers the last discovered models at once, and offers no refresh (Check again reads them)', async () => {
    const snap = { codex: [{ id: 'gpt-6-luna', provider: 'codex' as const, label: 'GPT-6 Luna', current: true }] }
    registerModelsIpc({ snapshot: () => snap })
    await expect(Promise.resolve(handlers.get('orbit:models:get')!(renderer.event))).resolves.toEqual(snap)
    expect(handlers.has('orbit:models:refresh')).toBe(false)
  })

  it('answers every saved list with nothing visible and no read ever started (ORBIT_USAGE=0, smoke, before detection)', async () => {
    const { createModelService } = await import('../../src/main/models/service')
    const { setDiscovered } = await import('../../src/shared/models')
    const dir = mkdtempSync(join(tmpdir(), 'orbit-models-ipc-'))
    try {
      const luna = { id: 'gpt-6-luna', provider: 'codex' as const, label: 'GPT-6 Luna', current: true }
      const hydrogen = { id: 'gemini-4-hydrogen', provider: 'gemini' as const, label: 'Gemini 4 Hydrogen', current: true }
      writeFileSync(join(dir, 'models.json'), JSON.stringify({ codex: [luna], gemini: [hydrogen] }))
      const never = async () => Promise.reject(new Error('no read while reads are off'))
      const service = createModelService({
        visible: () => [],
        fetchers: { claude: never, codex: never, gemini: never },
        file: join(dir, 'models.json'),
        onChange: () => {},
      })
      registerModelsIpc(service)
      await expect(Promise.resolve(handlers.get('orbit:models:get')!(renderer.event))).resolves.toEqual({ codex: [luna], gemini: [hydrogen] })
    } finally {
      setDiscovered({})
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('agent detection channel', () => {
  it('waits for the terminal environment (it reads PATH) but not for the launch check', async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const found = { detected: everyAgent('installed'), preferred: 'claude', onboarded: true } as const
    const detect = vi.fn(async () => found)
    let adopt!: () => void
    const env = new Promise<void>((r) => (adopt = r))
    registerIpc(db, sup, NO_JOBS, { agents: { detect }, env, ready: new Promise<void>(() => {}) })
    let answered: unknown = null
    void Promise.resolve(handlers.get('orbit:agents:detect')!(renderer.event)).then((v) => (answered = v))
    await new Promise((r) => setTimeout(r, 20))
    expect(detect).not.toHaveBeenCalled()
    expect(answered).toBeNull()
    adopt()
    await new Promise((r) => setTimeout(r, 0))
    expect(answered).toEqual(found)
  })

  it('answers before the launch check and passes fresh only when it is true', async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const found = { detected: { claude: 'installed', codex: 'missing', gemini: 'unknown', copilot: 'missing' }, preferred: 'claude', onboarded: true } as const
    const detect = vi.fn(async () => found)
    const never = new Promise<void>(() => {})
    registerIpc(db, sup, NO_JOBS, { agents: { detect }, ready: never })
    await expect(handlers.get('orbit:agents:detect')!(renderer.event)).resolves.toEqual(found)
    await handlers.get('orbit:agents:detect')!(renderer.event, true)
    await handlers.get('orbit:agents:detect')!(renderer.event, 'yes')
    expect(detect.mock.calls).toEqual([[false], [true], [false]])
  })

  it('calls onAgentsChecked after a fresh detection only, once it finished', async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const found = { detected: { claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' }, preferred: 'claude', onboarded: true } as const
    const order: string[] = []
    const detect = vi.fn(async (fresh?: boolean) => (order.push(`detect:${fresh}`), found))
    const onAgentsChecked = vi.fn(() => void order.push('checked'))
    registerIpc(db, sup, NO_JOBS, { agents: { detect }, ready: new Promise<void>(() => {}), onAgentsChecked })
    await handlers.get('orbit:agents:detect')!(renderer.event)
    expect(onAgentsChecked).not.toHaveBeenCalled()
    await expect(handlers.get('orbit:agents:detect')!(renderer.event, true)).resolves.toEqual(found)
    expect(order).toEqual(['detect:false', 'detect:true', 'checked'])
  })

  /** Claude Code's sign-in as IPC uses it, its calls recorded. */
  const fakeAuth = (order: string[] = []) => ({
    status: vi.fn(async () => 'signed-in' as const),
    signIn: vi.fn(async () => ({ ok: true, output: '' })),
    forget: vi.fn(() => void order.push('forget')),
  })

  it("a fresh detection drops Claude Code's kept sign-in status first; a plain one keeps it", async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const order: string[] = []
    const found = { detected: everyAgent('installed'), preferred: 'claude', onboarded: true } as const
    const detect = vi.fn(async (fresh?: boolean) => (order.push(`detect:${fresh}`), found))
    const claudeAuth = fakeAuth(order)
    registerIpc(db, sup, NO_JOBS, { agents: { detect }, ready: Promise.resolve(), claudeAuth })
    await handlers.get('orbit:agents:detect')!(renderer.event)
    expect(claudeAuth.forget).not.toHaveBeenCalled()
    await handlers.get('orbit:agents:detect')!(renderer.event, true)
    expect(order).toEqual(['detect:false', 'forget', 'detect:true'])
    await expect(handlers.get('orbit:agents:claudeAuth')!(renderer.event)).resolves.toBe('signed-in')
  })

  it('an install runs once per provider (a second call joins it), detects fresh, then calls onAgentsChecked before it answers', async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const order: string[] = []
    const found = { detected: { claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' }, preferred: 'claude', onboarded: true } as const
    const detect = vi.fn(async (fresh?: boolean) => (order.push(`detect:${fresh}`), found))
    const claudeAuth = fakeAuth(order)
    const held = deferred()
    const install = vi.fn(async (provider: string, detectFresh: () => Promise<unknown>, stop: AbortSignal) => {
      order.push(`install:${provider}`)
      expect(stop.aborted).toBe(false)
      await held.promise
      expect(await detectFresh()).toEqual(found.detected)
      return { ok: true, output: `installed ${provider}` }
    })
    const onAgentsChecked = vi.fn(() => void order.push('checked'))
    registerIpc(db, sup, NO_JOBS, { agents: { detect }, ready: Promise.resolve(), claudeAuth, install, onAgentsChecked })
    const first = handlers.get('orbit:agents:install')!(renderer.event, 'claude')
    const second = handlers.get('orbit:agents:install')!(renderer.event, 'claude')
    await waitUntil(() => expect(install).toHaveBeenCalledTimes(1))
    expect(onAgentsChecked).not.toHaveBeenCalled()
    held.resolve()
    expect(await first).toEqual({ ok: true, output: 'installed claude' })
    expect(await second).toEqual({ ok: true, output: 'installed claude' })
    expect(install).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['install:claude', 'forget', 'detect:true', 'checked'])
    // Once it settled, a new call starts a new install.
    await handlers.get('orbit:agents:install')!(renderer.event, 'claude')
    expect(install).toHaveBeenCalledTimes(2)
  })

  it('an install for something other than an agent CLI is refused before anything runs', async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const install = vi.fn(async () => ({ ok: true, output: '' }))
    const onAgentsChecked = vi.fn()
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, ready: Promise.resolve(), claudeAuth: fakeAuth(), install, onAgentsChecked })
    for (const bad of ['dot', 'nope', undefined, { provider: 'claude' }]) {
      await expect(Promise.resolve(handlers.get('orbit:agents:install')!(renderer.event, bad))).rejects.toThrow('Invalid provider')
    }
    expect(install).not.toHaveBeenCalled()
    expect(onAgentsChecked).not.toHaveBeenCalled()
  })

  it('updates an agent CLI in the agent runs, a second call joining the first, then a new call starting afresh', async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const held = deferred()
    const update = vi.fn(async (provider: string, stop: AbortSignal) => {
      expect(stop.aborted).toBe(false)
      await held.promise
      return provider === 'claude' ? { ok: false, output: 'Error: EACCES' } : { ok: true, output: `updated ${provider}` }
    })
    const onAgentsChecked = vi.fn()
    const onAgentUpdated = vi.fn()
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, ready: Promise.resolve(), claudeAuth: fakeAuth(), update, onAgentsChecked, onAgentUpdated })
    const first = handlers.get('orbit:agents:update')!(renderer.event, 'gemini')
    const second = handlers.get('orbit:agents:update')!(renderer.event, 'gemini')
    await waitUntil(() => expect(update).toHaveBeenCalledTimes(1))
    expect(onAgentUpdated).not.toHaveBeenCalled()
    held.resolve()
    expect(await first).toEqual({ ok: true, output: 'updated gemini' })
    expect(await second).toEqual({ ok: true, output: 'updated gemini' })
    expect(update).toHaveBeenCalledWith('gemini', expect.any(AbortSignal))
    // The update that worked has its models read again, once for the joined calls.
    expect(onAgentUpdated.mock.calls).toEqual([['gemini']])
    // A failed one does not.
    expect(await handlers.get('orbit:agents:update')!(renderer.event, 'claude')).toEqual({ ok: false, output: 'Error: EACCES' })
    expect(update).toHaveBeenCalledTimes(2)
    expect(update).toHaveBeenLastCalledWith('claude', expect.any(AbortSignal))
    expect(onAgentUpdated.mock.calls).toEqual([['gemini']])
    // An update changes no detection: usage is not read again for it.
    expect(onAgentsChecked).not.toHaveBeenCalled()
  })

  it('refuses to update Codex (the ChatGPT app keeps it current) and anything not an agent CLI, running nothing', async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const update = vi.fn(async () => ({ ok: true, output: '' }))
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, ready: Promise.resolve(), claudeAuth: fakeAuth(), update })
    await expect(Promise.resolve(handlers.get('orbit:agents:update')!(renderer.event, 'codex'))).rejects.toThrow('ChatGPT updates with its own app')
    for (const bad of ['dot', 'nope', undefined]) {
      await expect(Promise.resolve(handlers.get('orbit:agents:update')!(renderer.event, bad))).rejects.toThrow('Invalid provider')
    }
    expect(update).not.toHaveBeenCalled()
  })

  it("orbit:agents:stop stops that provider's install or update and its sign-in, and no other provider's", async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const agentRuns = stoppableByKey<string>()
    const untilStopped = (stop: AbortSignal) => new Promise<AgentActionResult>((resolve) => stop.addEventListener('abort', () => resolve({ ok: false, output: 'Stopped' })))
    const install = vi.fn((_p: CliProvider, _d: unknown, stop: AbortSignal) => untilStopped(stop))
    const update = vi.fn((_p: CliProvider, stop: AbortSignal) => untilStopped(stop))
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, ready: Promise.resolve(), agentRuns, claudeAuth: fakeAuth(), install, update })
    const claudeUpdate = handlers.get('orbit:agents:update')!(renderer.event, 'claude')
    const signIn = agentRuns.run('signIn:claude', untilStopped)
    const codexInstall = handlers.get('orbit:agents:install')!(renderer.event, 'codex')
    const geminiUpdate = handlers.get('orbit:agents:update')!(renderer.event, 'gemini')
    await waitUntil(() => expect(update).toHaveBeenCalledTimes(2))
    await handlers.get('orbit:agents:stop')!(renderer.event, 'claude')
    expect(await claudeUpdate).toEqual({ ok: false, output: 'Stopped' })
    expect(await signIn).toEqual({ ok: false, output: 'Stopped' })
    await handlers.get('orbit:agents:stop')!(renderer.event, 'gemini')
    expect(await geminiUpdate).toEqual({ ok: false, output: 'Stopped' })
    await expect(Promise.resolve(handlers.get('orbit:agents:stop')!(renderer.event, 'nope'))).rejects.toThrow('Invalid provider')
    // Codex's install was not stopped by either: it ends with its own Stop.
    await handlers.get('orbit:agents:stop')!(renderer.event, 'codex')
    expect(await codexInstall).toEqual({ ok: false, output: 'Stopped' })
  })

  it('an install and an update of one CLI share a run: the one started second joins the first', async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const held = deferred()
    const install = vi.fn(async () => (await held.promise, { ok: true, output: 'installed' }))
    const update = vi.fn(async () => ({ ok: true, output: 'updated' }))
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, ready: Promise.resolve(), claudeAuth: fakeAuth(), install, update })
    const installing = handlers.get('orbit:agents:install')!(renderer.event, 'claude')
    const updating = handlers.get('orbit:agents:update')!(renderer.event, 'claude')
    await waitUntil(() => expect(install).toHaveBeenCalledTimes(1))
    held.resolve()
    expect(await installing).toEqual({ ok: true, output: 'installed' })
    expect(await updating).toEqual({ ok: true, output: 'installed' })
    expect(update).not.toHaveBeenCalled()
    // Another CLI's update runs on its own.
    expect(await handlers.get('orbit:agents:update')!(renderer.event, 'gemini')).toEqual({ ok: true, output: 'updated' })
  })

  it("answers orbit:claude:version with the adapter's read, and tells onClaudeVersion each version it read", async () => {
    const claude = new FakeAdapter('claude')
    let installed: string | null = '2.1.320'
    Object.assign(claude, { cliVersion: async () => installed })
    const onClaudeVersion = vi.fn()
    const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, ready: Promise.resolve(), onClaudeVersion })
    await expect(handlers.get('orbit:claude:version')!(renderer.event)).resolves.toBe('2.1.320')
    installed = '2.1.321'
    await expect(handlers.get('orbit:claude:version')!(renderer.event)).resolves.toBe('2.1.321')
    installed = null
    await expect(handlers.get('orbit:claude:version')!(renderer.event)).resolves.toBeNull()
    expect(onClaudeVersion.mock.calls).toEqual([['2.1.320'], ['2.1.321'], [null]])
  })
})

describe('outside session channels', () => {
  it('lists and scans outside sessions without filing them or driving a CLI', async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const claude = new FakeAdapter('claude')
    const codex = new FakeAdapter('codex')
    const sup = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const scan = vi.fn(async () => 0)
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, scanOutside: scan })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    upsertExternalSession(db, {
      provider: 'claude', nativeRef: '00000000-0000-4000-8000-00000000ab01', folder: '/Users/placeholder/fixture/outside', title: null,
      firstMessage: 'Placeholder ask', lastActivityAt: 1,
    })

    expect(await call('orbit:outside:list')).toHaveLength(1)
    await call('orbit:outside:scan')
    expect(scan).toHaveBeenCalledTimes(1)
    for (const channel of ['orbit:outside:file', 'orbit:sessions:file']) {
      expect(handlers.has(channel)).toBe(false)
    }
    expect(db.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 0 })
    expect(claude.calls).toEqual([])
    expect(codex.calls).toEqual([])
  })

  it('orbit:outside:open opens desktop Claude and Codex sessions in their apps and refuses a terminal Claude session', async () => {
    const { getExternalSession, setAppStates, setTrackedRecord, upsertExternalSession } = await import('../../src/main/store/external')
    const { REAL_SOURCES } = await import('./outside/fakeSources')
    const { shell } = await import('electron')
    const openExternal = vi.mocked(shell.openExternal)
    openExternal.mockClear()
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, sources: Object.values(REAL_SOURCES) })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    const row = (provider: 'claude' | 'codex', nativeRef: string) =>
      upsertExternalSession(db, { provider, nativeRef, folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
    const terminal = row('claude', '00000000-0000-4000-8000-00000000ab03')
    const desktopRef = '00000000-0000-4000-8000-00000000ab04'
    const desktop = row('claude', desktopRef)
    setAppStates(db, 'claude', new Map([[desktopRef, { desktopSessionId: 'local_placeholder-desktop', lastFocusedAt: null, awaitingPerson: false, parentRef: null }]]))
    const thread = row('codex', '019a0000-0000-7000-8000-00000000ab05')

    await expect(call('orbit:outside:open', terminal)).rejects.toThrow('This session has no app to open it in.')
    expect(openExternal).not.toHaveBeenCalled()
    expect(getExternalSession(db, terminal)!.seenAt).toBeNull()

    const changed = vi.fn()
    const off = onBroadcast(changed)
    try {
      await call('orbit:outside:markSeen', terminal, 0)
      await call('orbit:outside:markSeen', terminal, 2)
      expect(getExternalSession(db, terminal)!.seenAt).toBeNull()
      await call('orbit:outside:markSeen', terminal, 1)
      await call('orbit:outside:markSeen', terminal, 1)
      expect(getExternalSession(db, terminal)!.seenAt).toBe(1)
      expect(changed).toHaveBeenCalledExactlyOnceWith({ kind: 'outside', outsideIds: [terminal], listOnly: true, seenOnly: true })

      setTrackedRecord(db, thread, {
        lastTurn: 'completed', recordActivityAt: 1000, awaitingUser: false, jobsText: null, sig: null, waitingTurnId: 'second',
      })
      await call('orbit:outside:markSeen', thread, 1000, 'first')
      expect(getExternalSession(db, thread)!.seenAt).toBeNull()
      expect(changed).toHaveBeenCalledOnce()
      await call('orbit:outside:markSeen', thread, 1000, 'second')
      expect(getExternalSession(db, thread)!.seenAt).toBe(1000)
    } finally {
      off()
    }

    await call('orbit:outside:open', desktop)
    await call('orbit:outside:open', thread)
    expect(openExternal.mock.calls.map((c) => c[0])).toEqual([
      'claude://code/continue?session=local_placeholder-desktop',
      'codex://threads/019a0000-0000-7000-8000-00000000ab05',
    ])
  })

  it("orbit:outside:open hands an idle Claude run to the Claude app by its resume link, letting Orbit's process go", async () => {
    const { setNativeRef, setRunStatus } = await import('../../src/main/store/runs')
    const { boardRun } = await import('./outside/builders')
    const { REAL_SOURCES } = await import('./outside/fakeSources')
    const { shell } = await import('electron')
    const openExternal = vi.mocked(shell.openExternal)
    openExternal.mockClear()
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const release = vi.spyOn(sup, 'releaseWhenIdle')
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, sources: Object.values(REAL_SOURCES) })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    const ref = '00000000-0000-4000-8000-000000000203'
    const run = boardRun(db, { provider: 'claude' })
    setNativeRef(db, run.id, ref)
    setRunStatus(db, run.id, 'idle')

    await call('orbit:outside:open', run.id)
    expect(openExternal.mock.calls.map((c) => c[0])).toEqual([`claude://resume?session=${ref}`])
    expect(release).toHaveBeenCalledWith(run.id)
  })

  it('dismiss hides the session from the list', async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    const { id } = upsertExternalSession(db, {
      provider: 'codex', nativeRef: '019a0000-0000-7000-8000-00000000ab02', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1,
    })
    await expect(call('orbit:outside:dismiss', null)).rejects.toThrow(/Invalid session/)
    await call('orbit:outside:dismiss', id)
    expect(await call('orbit:outside:list')).toEqual([])
  })
  it('settings:get and themes:list answer before the launch check finishes, for the first paint', async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, ready: new Promise(() => {}) })
    expect(await handlers.get('orbit:settings:get')!(renderer.event, 'appearance')).toBeNull()
    expect(await handlers.get('orbit:themes:list')!(renderer.event)).toEqual({ themes: [], errors: [] })
  })
  it('orbit:themes:list reads ORBIT_HOME/themes; orbit:themes:setGround checks the ground before keeping it', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    mkdirSync(join(root, 'themes'))
    writeFileSync(join(root, 'themes', 'ink.json'), JSON.stringify({ id: 'ink', label: 'Ink', level: 'text', data: {} }))
    expect(await call('orbit:themes:list')).toEqual({ themes: [{ file: 'ink.json', def: { id: 'ink', label: 'Ink', level: 'text', data: {} } }], errors: [] })
    await expect(call('orbit:themes:setGround', { kind: 'sepia', background: '#fff' })).rejects.toThrow('Invalid window ground')
    await call('orbit:themes:setGround', { kind: 'light', background: '#ffffff' })
    expect(await call('orbit:settings:get', 'window.ground')).toBe('{"kind":"light","background":"#ffffff"}')
  })
  it('orbit:todos:* tell the windows only when something changed', async () => {
    const sent: unknown[] = []
    recordChange = (event) => sent.push(event)
    try {
      const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
      registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
      const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
      const made = (await call('orbit:todos:create', { text: 'Ping the vendor' })) as { id: string }
      expect(sent).toEqual([{ kind: 'todos' }])
      await call('orbit:todos:update', made.id, { text: 'Ping the vendor' })
      await call('orbit:todos:reopen', made.id)
      expect(sent).toHaveLength(1)
      await call('orbit:todos:close', made.id)
      await call('orbit:todos:close', made.id)
      expect(sent).toEqual([{ kind: 'todos' }, { kind: 'todos' }])
      await expect(call('orbit:todos:update', made.id, { text: null })).rejects.toThrow(/Invalid todo text/)
      await expect(call('orbit:todos:update', made.id, { text: '  ' })).rejects.toThrow('A todo needs text')
      expect(sent).toHaveLength(2)
      // Undoing the close reopens it (a change); undoing it again changes nothing and tells nothing.
      const closeEvent = (db.prepare("SELECT id FROM todo_events WHERE kind = 'closed'").get() as { id: string }).id
      await call('orbit:todos:undo', closeEvent)
      expect(sent).toHaveLength(3)
      await call('orbit:todos:undo', closeEvent)
      expect(sent).toHaveLength(3)
    } finally {
      recordChange = undefined
    }
  })
  it('visiting or marking done clears only that session’s notices, including read ones, and never mutes later ones', async () => {
    const { Notifications } = await import('../../src/main/notifications')
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { setNativeRef } = await import('../../src/main/store/runs')
    const { boardRun } = await import('./outside/builders')
    const store = new Notifications(db, '0.1.0', () => ({ releases: null, error: null }))
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!(renderer.event, ...args)
    const run = boardRun(db)
    setNativeRef(db, run.id, 'abc')
    const outside = upsertExternalSession(db, { provider: 'codex', nativeRef: 'abc', folder: null, title: null, firstMessage: 'Test', lastActivityAt: 1 })
    const message = { session: 'Same title', link: 'orbit://session/claude/abc', title: 'Report', body: '' }
    const other = { ...message, link: 'orbit://session/codex/abc', title: 'Other' }
    store.addSessionNotice(message)
    store.addSessionNotice(other)
    store.markAllRead()
    store.addSessionNotice({ ...message, title: 'Needs you', needsYou: true })
    const changed = vi.fn()
    const off = onBroadcast((event) => { if (event.kind === 'notifications') changed() })
    try {
      await call('orbit:sessions:clearNotices', { type: 'run', id: run.id })
      await call('orbit:sessions:clearNotices', { type: 'run', id: run.id })
      expect(changed).toHaveBeenCalledTimes(1)
      expect(store.list().map((n) => n.title)).toEqual(['Other'])
      store.addSessionNotice(message)
      await call('orbit:sessions:setDone', run.id, true)
      await call('orbit:sessions:setDone', run.id, false)
      expect(store.list().map((n) => n.title)).toEqual(['Other'])
      await call('orbit:sessions:clearNotices', { type: 'outside', id: outside.id })
      expect(store.list()).toEqual([])
      store.addSessionNotice(other)
      await call('orbit:outside:setDone', outside.id, true)
      expect(store.list()).toEqual([])
      expect(changed).toHaveBeenCalledTimes(4)
    } finally {
      off()
    }
  })

  it("marking a session done closes its own checks (why: session marked done), not its side session's or a yours task, and tells the windows; un-marking reopens them", async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { createTodo } = await import('../../src/main/store/todos')
    const { setNativeRef } = await import('../../src/main/store/runs')
    const { boardRun } = await import('./outside/builders')
    const sent: unknown[] = []
    recordChange = (event) => sent.push(event)
    try {
      const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
      registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
      const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
      const parent = upsertExternalSession(db, { provider: 'claude', nativeRef: 'parent-ref', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
      upsertExternalSession(db, { provider: 'claude', nativeRef: 'side-ref', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 })
      const check = (nativeRef: string) => createTodo(db, { text: `Try ${nativeRef}`, by: 'for_you', origin: 'session', kind: 'check', source: { provider: 'claude', nativeRef } }).id
      const own = check('parent-ref')
      const side = check('side-ref')
      const yours = createTodo(db, { text: 'Mine', by: 'chad', origin: 'session', source: { provider: 'claude', nativeRef: 'parent-ref' } }).id
      const state = (id: string) => ({
        state: (db.prepare('SELECT state FROM todos WHERE id = ?').get(id) as { state: string }).state,
        why: (db.prepare("SELECT why FROM todo_events WHERE todo_id = ? AND kind = 'closed'").get(id) as { why: string } | undefined)?.why ?? null,
      })

      await call('orbit:outside:setDone', parent, true)
      expect(state(own)).toEqual({ state: 'done', why: 'session marked done' })
      expect(state(side)).toEqual({ state: 'open', why: null })
      expect(state(yours)).toEqual({ state: 'open', why: null })
      expect(sent).toContainEqual({ kind: 'todos' })

      // Un-marking reopens the checks the mark closed, their stale clock restarted, but not one closed by hand since (the
      // write that makes a check never closes it; Chad closes this one himself before the reconcile runs).
      const mine = check('parent-ref')
      expect(state(mine)).toEqual({ state: 'open', why: null })
      const { closeTodo } = await import('../../src/main/store/todos')
      closeTodo(db, mine, 'chad', 'closed')
      db.prepare('UPDATE todos SET kind_at = 1 WHERE id = ?').run(own)
      sent.length = 0
      await call('orbit:outside:setDone', parent, false)
      expect(state(own).state).toBe('open')
      expect((db.prepare('SELECT kind_at FROM todos WHERE id = ?').get(own) as { kind_at: number }).kind_at).toBeGreaterThan(1)
      expect(state(mine).state).toBe('done')
      expect(sent).toContainEqual({ kind: 'todos' })

      // A run's done closes the checks of its native ref the same way, and un-marking it reopens them.
      const run = boardRun(db)
      setNativeRef(db, run.id, 'side-ref')
      sent.length = 0
      await call('orbit:sessions:setDone', run.id, true)
      expect(state(side)).toEqual({ state: 'done', why: 'session marked done' })
      expect(sent).toContainEqual({ kind: 'todos' })
      sent.length = 0
      await call('orbit:sessions:setDone', run.id, false)
      expect(state(side).state).toBe('open')
      expect(sent).toContainEqual({ kind: 'todos' })
      // Marking it done again with no checks to close tells nothing about todos.
      closeTodo(db, side, 'chad', 'closed')
      sent.length = 0
      await call('orbit:sessions:setDone', run.id, true)
      expect(sent).not.toContainEqual({ kind: 'todos' })
    } finally {
      recordChange = undefined
    }
  })

  it("an edit that makes a task a check for a session already marked done closes it after the edit, as the done mark's close", async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { createTodo } = await import('../../src/main/store/todos')
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    const session = upsertExternalSession(db, { provider: 'claude', nativeRef: 'done-ref', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
    await call('orbit:outside:setDone', session, true)
    const task = createTodo(db, { text: 'Try the build', by: 'chad', origin: 'session', source: { provider: 'claude', nativeRef: 'done-ref' } }).id
    await call('orbit:todos:update', task, { kind: 'check' })
    const events = db.prepare('SELECT kind, why, batch_id FROM todo_events WHERE todo_id = ? ORDER BY rowid').all(task) as { kind: string; why: string | null; batch_id: string | null }[]
    expect(events.map((e) => e.kind)).toEqual(['added', 'edited', 'closed'])
    expect(events[2]).toMatchObject({ why: 'session marked done', batch_id: expect.stringMatching(`^session-done:outside:${session}:`) })
    // Un-marking reopens it with the mark's other closes.
    await call('orbit:outside:setDone', session, false)
    expect((db.prepare('SELECT state FROM todos WHERE id = ?').get(task) as { state: string }).state).toBe('open')
  })

  it('a request that changes nothing itself still tells the windows when the done-session close after it closed checks', async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { createTodo } = await import('../../src/main/store/todos')
    const sent: unknown[] = []
    recordChange = (event) => sent.push(event)
    try {
      const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
      registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
      const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
      const session = upsertExternalSession(db, { provider: 'claude', nativeRef: 'done-ref', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
      await call('orbit:outside:setDone', session, true)
      // Checks made for the done session whose reconcile has not run yet (Orbit stopped after the write).
      const make = (text: string) => createTodo(db, { text, by: 'for_you', origin: 'session', kind: 'check', source: { provider: 'claude', nativeRef: 'done-ref' } }).id
      const first = make('Try the build')
      const second = make('Try the deploy')
      const stateOf = (id: string) => (db.prepare('SELECT state FROM todos WHERE id = ?').get(id) as { state: string }).state
      sent.length = 0
      // An edit to the same text changes nothing, but the close after it does.
      expect(await call('orbit:todos:update', first, { text: 'Try the build' })).toBe(true)
      expect(stateOf(first)).toBe('done')
      expect(sent).toEqual([{ kind: 'todos' }])
      // Accepting a suggestion already accepted changes nothing either; the close after it does.
      const { applyBatch } = await import('../../src/main/foryou/ops')
      const mine = createTodo(db, { text: 'Call the vendor', by: 'chad', origin: 'manual' }).id
      applyBatch(db, [{ op: { op: 'close', id: mine, why: 'called' }, disposition: 'suggest' }], { fromChad: false, batchId: 'batch-ipc' })
      const suggestion = (db.prepare('SELECT id FROM todo_suggestions').get() as { id: string }).id
      db.prepare("UPDATE todo_suggestions SET state = 'accepted' WHERE id = ?").run(suggestion)
      sent.length = 0
      expect(await call('orbit:todos:suggestions:accept', suggestion)).toBe(true)
      expect(stateOf(second)).toBe('done')
      expect(sent).toEqual([{ kind: 'todos' }])
      // Nothing to close and nothing changed: nothing told.
      sent.length = 0
      expect(await call('orbit:todos:suggestions:accept', suggestion)).toBe(false)
      expect(sent).toEqual([])
    } finally {
      recordChange = undefined
    }
  })

  it('marking done a session that is no longer on the board (filed or dismissed) closes none of its checks', async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { createTodo } = await import('../../src/main/store/todos')
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    const gone = upsertExternalSession(db, { provider: 'claude', nativeRef: 'gone-ref', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id
    db.prepare("UPDATE external_sessions SET state = 'dismissed' WHERE id = ?").run(gone)
    const check = createTodo(db, { text: 'Try it', by: 'for_you', origin: 'session', kind: 'check', source: { provider: 'claude', nativeRef: 'gone-ref' } }).id
    await call('orbit:outside:setDone', gone, true)
    expect((db.prepare('SELECT state FROM todos WHERE id = ?').get(check) as { state: string }).state).toBe('open')
  })

  it('orbit:todos:suggestions:* accept or dismiss a suggestion and tell the windows only on a change', async () => {
    const { createTodo, closeTodo } = await import('../../src/main/store/todos')
    const { applyBatch } = await import('../../src/main/foryou/ops')
    const sent: unknown[] = []
    recordChange = (event) => sent.push(event)
    try {
      const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
      registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
      const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
      const mine = createTodo(db, { text: 'Call the vendor', by: 'chad', origin: 'manual' }).id
      const gone = createTodo(db, { text: 'Retry logic', by: 'for_you', origin: 'session' }).id
      const ctx = { fromChad: false, batchId: 'batch-ipc' }
      const suggest = (op: ForYouOp) => ({ op, disposition: 'suggest' as const })
      applyBatch(db, [suggest({ op: 'close', id: mine, why: 'called' }), suggest({ op: 'merge', keep: mine, drop: [gone] })], ctx)
      applyBatch(db, [suggest({ op: 'add', text: 'Ping the vendor', due: null, from: null, kind: 'yours' })], ctx)
      const [close, merge, addition] = (db.prepare('SELECT id FROM todo_suggestions ORDER BY rowid').all() as { id: string }[]).map((r) => r.id)

      await call('orbit:todos:suggestions:accept', close)
      expect(sent).toEqual([{ kind: 'todos' }])
      expect((db.prepare('SELECT state FROM todos WHERE id = ?').get(mine) as { state: string }).state).toBe('done')
      // Accepting it again changes nothing and tells nothing; the merge's target closed, so it goes stale (a change).
      await call('orbit:todos:suggestions:accept', close)
      expect(sent).toHaveLength(1)
      closeTodo(db, gone, 'chad', 'closed')
      await call('orbit:todos:suggestions:accept', merge)
      expect(sent).toHaveLength(2)
      await call('orbit:todos:suggestions:dismiss', addition)
      await call('orbit:todos:suggestions:dismiss', addition)
      expect(sent).toHaveLength(3)
      expect(db.prepare('SELECT state FROM todo_suggestions ORDER BY rowid').all()).toEqual([{ state: 'accepted' }, { state: 'stale' }, { state: 'dismissed' }])
      await expect(call('orbit:todos:suggestions:accept', null)).rejects.toThrow(/Invalid suggestion/)
      await expect(call('orbit:todos:suggestions:dismiss', 'nope')).rejects.toThrow(/Unknown suggestion/)
    } finally {
      recordChange = undefined
    }
  })
  describe('orbit:tasks:*', () => {
    const windowEvents = async () => {
      const sent: unknown[] = []
      recordChange = (event) => sent.push(event)
      return sent
    }
    afterEach(async () => {
      recordChange = undefined
    })
    const setup = (claude = new FakeAdapter('claude'), jobs: IpcJobs = NO_JOBS) => {
      const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
      registerIpc(db, sup, jobs, { agents: AGENTS })
      return (channel: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(channel)!(renderer.event, ...args))
    }

    it('createGroup checks the name in main and tells the windows; groups lists it with the pass rate', async () => {
      const call = setup()
      const sent = await windowEvents()
      await expect(call('orbit:tasks:createGroup', '')).rejects.toThrow('Invalid group label')
      await expect(call('orbit:tasks:createGroup', 'x'.repeat(GROUP_LABEL_MAX + 1))).rejects.toThrow('Invalid group label')
      await expect(call('orbit:tasks:createGroup', 7)).rejects.toThrow('Invalid group label')
      expect(sent).toEqual([])
      const made = (await call('orbit:tasks:createGroup', '  Retry and release ')) as { id: string; name: string }
      expect(made).toMatchObject({ name: 'Retry and release', createdBy: 'chad', folder: null, boardGroupId: null })
      expect(sent).toEqual([{ kind: 'todos' }])
      expect(await call('orbit:tasks:groups')).toEqual({ groups: [made], passRate: { ready: 0, screened: 0 } })
      await expect(call('orbit:tasks:renameGroup', made.id, ' ')).rejects.toThrow('Invalid group label')
      await call('orbit:tasks:renameGroup', made.id, 'Release')
      await call('orbit:tasks:setGroupFolder', made.id, root)
      await expect(call('orbit:tasks:setGroupFolder', made.id, 'relative/folder')).rejects.toThrow('Invalid folder')
      expect(await call('orbit:tasks:groups')).toMatchObject({ groups: [{ id: made.id, name: 'Release', folder: root }] })
      expect(sent).toEqual(Array(3).fill({ kind: 'todos' }))
    })

    it('createGroup with todo ids moves those todos into the new group, and refuses bad ids before making anything', async () => {
      const { createTodo, listTodos } = await import('../../src/main/store/todos')
      const call = setup()
      const [a, b, c] = ['Fix the retry', 'Ship the retry', 'Leave me'].map((text) => createTodo(db, { text, by: 'chad', origin: 'manual' }).id)
      await expect(call('orbit:tasks:createGroup', 'Retry', 'a')).rejects.toThrow('Invalid tasks')
      await expect(call('orbit:tasks:createGroup', 'Retry', [a, ''])).rejects.toThrow('Invalid tasks')
      await expect(call('orbit:tasks:createGroup', 'Retry', [a, 'nope'])).rejects.toThrow('Unknown todo nope')
      expect(await call('orbit:tasks:groups')).toMatchObject({ groups: [] })
      const sent = await windowEvents()
      const made = (await call('orbit:tasks:createGroup', 'Retry', [a, b])) as { id: string }
      expect(sent).toEqual([{ kind: 'todos' }])
      const groupOf = Object.fromEntries(listTodos(db, Date.now(), []).todos.map((t) => [t.id, t.groupId]))
      expect(groupOf).toEqual({ [a]: made.id, [b]: made.id, [c]: null })
    })

    it('renameGroup tells the board only while the group has a live Home group', async () => {
      const { makeGroup, ungroup } = await import('../../src/main/store/board')
      const { setBoardGroup } = await import('../../src/main/store/taskGroups')
      const call = setup()
      const g = (await call('orbit:tasks:createGroup', 'Release')) as { id: string }
      const home = makeGroup(db, ['run:a', 'run:b'], 'Release')
      setBoardGroup(db, g.id, home.id)
      const sent = await windowEvents()
      await call('orbit:tasks:renameGroup', g.id, 'Ship it')
      expect(sent).toEqual([{ kind: 'todos' }, { kind: 'board' }])
      ungroup(db, home.id)
      expect(await call('orbit:tasks:groups')).toMatchObject({ groups: [{ id: g.id, boardGroupId: null }] })
      await call('orbit:tasks:renameGroup', g.id, 'Later')
      expect(sent).toEqual([{ kind: 'todos' }, { kind: 'board' }, { kind: 'todos' }])
    })

    it('move tells the windows only when the task moved; dissolve and undoBatch bring it back', async () => {
      const { createTodo } = await import('../../src/main/store/todos')
      const call = setup()
      const g = (await call('orbit:tasks:createGroup', 'Docs')) as { id: string }
      const t = createTodo(db, { text: 'Tidy the docs', by: 'chad', origin: 'manual' }).id
      const sent = await windowEvents()
      await call('orbit:tasks:move', t, g.id)
      expect(sent).toEqual([{ kind: 'todos' }])
      await call('orbit:tasks:move', t, g.id)
      expect(sent).toHaveLength(1)
      await expect(call('orbit:tasks:move', t, 3)).rejects.toThrow('Invalid task group')
      await expect(call('orbit:tasks:move', null, g.id)).rejects.toThrow('Invalid todo')
      await expect(call('orbit:tasks:move', t, 'nope')).rejects.toThrow(/nope/)
      expect(sent).toHaveLength(1)
      const groupOf = () => (db.prepare('SELECT group_id FROM todos WHERE id = ?').get(t) as { group_id: string | null }).group_id

      const batch = (await call('orbit:tasks:dissolveGroup', g.id)) as string
      expect(groupOf()).toBeNull()
      expect(await call('orbit:tasks:groups')).toMatchObject({ groups: [] })
      await call('orbit:tasks:undoBatch', batch)
      expect(groupOf()).toBe(g.id)
      expect(sent).toHaveLength(3)
      // Undoing it again changes nothing and tells nothing.
      await call('orbit:tasks:undoBatch', batch)
      expect(sent).toHaveLength(3)
    })

    it('groupSimilar and screen read housekeeping off from main; screen answers per task', async () => {
      const { createTodo } = await import('../../src/main/store/todos')
      const call = setup()
      await expect(call('orbit:tasks:groupSimilar', 'yours')).rejects.toThrow('Group similar needs housekeeping (Settings > General)')
      const g = (await call('orbit:tasks:createGroup', 'Auto ones')) as { id: string }
      const auto = createTodo(db, { text: 'Retry logic', by: 'for_you', origin: 'session' }).id
      await call('orbit:tasks:move', auto, g.id)
      expect(await call('orbit:tasks:screen', g.id)).toEqual({ [auto]: { error: 'Not screened: housekeeping is off' } })
      await expect(call('orbit:tasks:screen', '')).rejects.toThrow('Invalid task group')
    })

    it('screen tells the windows as each call of ten lands, and tells nothing when it stores nothing', async () => {
      const { createTodo } = await import('../../src/main/store/todos')
      const ids = Array.from({ length: 12 }, (_, i) => createTodo(db, { text: `Auto ${i + 1}`, by: 'for_you', origin: 'session' }).id)
      const hk = {
        run: async (_task: string, input: string) => ({
          value: { verdicts: (JSON.parse(input) as { tasks: { id: string }[] }).tasks.map((t) => ({ id: t.id, verdict: 'ready', reason: 'Clear.', rewrite: null })) },
          model: 'm',
          backend: 'claude' as const,
          ms: 1,
        }),
      }
      let on = false
      const call = setup(new FakeAdapter('claude'), { ...NO_JOBS, housekeeper: () => (on ? (hk as never) : null), limited: (fn) => fn() })
      const g = (await call('orbit:tasks:createGroup', 'Auto ones', ids)) as { id: string }
      const sent = await windowEvents()
      await call('orbit:tasks:screen', g.id)
      expect(sent).toEqual([])
      on = true
      const out = (await call('orbit:tasks:screen', g.id)) as Record<string, { verdict?: string }>
      expect(Object.values(out).map((r) => r.verdict)).toEqual(Array(12).fill('ready'))
      expect(sent).toEqual([{ kind: 'todos' }, { kind: 'todos' }])
    })

    it('groupSimilar runs through the housekeeper and the call slots main passes in', async () => {
      const { createTodo } = await import('../../src/main/store/todos')
      const [a, b] = ['Fix the retry', 'Ship the retry'].map((text) => createTodo(db, { text, by: 'for_you', origin: 'session' }).id)
      const slotted: string[] = []
      const hk = { run: async () => ({ value: { groups: [{ name: 'Retry', ids: [a, b], existing: null }] }, model: 'm', backend: 'claude' as const, ms: 1 }) }
      const call = setup(new FakeAdapter('claude'), {
        ...NO_JOBS,
        housekeeper: () => hk as never,
        limited: (fn) => {
          slotted.push('call')
          return fn()
        },
      })
      const sent = await windowEvents()
      const out = (await call('orbit:tasks:groupSimilar', 'yours')) as { batchId: string; created: number; joined: number }
      expect(out).toMatchObject({ created: 1, joined: 2, batchId: expect.any(String) })
      expect(slotted).toEqual(['call'])
      expect(sent).toEqual([{ kind: 'todos' }])
      await call('orbit:tasks:undoBatch', out.batchId)
      expect(await call('orbit:tasks:groups')).toMatchObject({ groups: [] })
    })

    it('send refuses a bad request before any run starts, takes only the choice it needs, and tells todos, board and sessions', async () => {
      const { createTodo } = await import('../../src/main/store/todos')
      const claude = new FakeAdapter('claude')
      const call = setup(claude)
      const g = (await call('orbit:tasks:createGroup', 'Send these')) as { id: string }
      await call('orbit:tasks:setGroupFolder', g.id, root)
      const [a, b] = ['Ask Morgan about the queue', 'Check the harbor dashboard'].map((text) => createTodo(db, { text, by: 'chad', origin: 'manual' }).id)
      await call('orbit:tasks:move', a, g.id)
      await call('orbit:tasks:move', b, g.id)
      const choice = { provider: 'claude', model: DEFAULT_MODEL.claude.model, effort: DEFAULT_MODEL.claude.effort ?? null, fast: false }
      const req = { groupId: g.id, todoIds: [a, b], held: [], folder: null, extraFolders: [], screens: {}, choice, permissionProfile: 'auto' }
      const sent = await windowEvents()

      await expect(call('orbit:tasks:send', { ...req, choice: { ...choice, model: 'claude-nope-1' } })).rejects.toThrow('Unknown claude model claude-nope-1')
      await expect(call('orbit:tasks:send', { ...req, todoIds: 'a' })).rejects.toThrow('Invalid tasks')
      await expect(call('orbit:tasks:send', { ...req, held: [3] })).rejects.toThrow('Invalid held tasks')
      await expect(call('orbit:tasks:send', { ...req, folder: 'relative' })).rejects.toThrow('Invalid folder')
      await expect(call('orbit:tasks:send', { ...req, choice: null })).rejects.toThrow('Invalid agent choice')
      await expect(call('orbit:tasks:send', { ...req, permissionProfile: 'root' })).rejects.toThrow('Invalid permission profile')
      await expect(call('orbit:tasks:send', { ...req, screens: undefined })).rejects.toThrow('Invalid screens')
      await expect(call('orbit:tasks:send', { ...req, extraFolders: undefined })).rejects.toThrow('Extra folders must be a list of folder paths')
      await expect(call('orbit:tasks:send', { ...req, extraFolders: 'docs' })).rejects.toThrow('Extra folders must be a list of folder paths')
      await expect(call('orbit:tasks:send', { ...req, extraFolders: [3] })).rejects.toThrow('Extra folders must be a list of folder paths')
      await expect(call('orbit:tasks:send', { ...req, screens: [] })).rejects.toThrow('Invalid screens')
      await expect(call('orbit:tasks:send', { ...req, screens: { [a]: 3 } })).rejects.toThrow('Invalid screens')
      expect(claude.callsOf('start')).toEqual([])
      expect(sent).toEqual([])

      // A parent smuggled into the choice is not passed on: the sessions start on their own.
      const out = (await call('orbit:tasks:send', { ...req, choice: { ...choice, parent: { ref: { type: 'run', id: 'x' }, fork: true } } })) as {
        started: { todoId: string; runId: string }[]
        failed: unknown[]
        boardGroupId: string | null
      }
      expect(out.failed).toEqual([])
      expect(out.started.map((s) => s.todoId).sort()).toEqual([a, b].sort())
      expect(out.boardGroupId).toEqual(expect.any(String))
      expect(claude.callsOf('start').map((s) => s.cfg.folder)).toEqual([root, root])
      expect(sent).toEqual(expect.arrayContaining([{ kind: 'todos' }, { kind: 'board' }, { kind: 'sessions', runIds: out.started.map(s => s.runId) }]))
      const preview = await call('orbit:tasks:sendPreview', g.id)
      expect(preview).toEqual({ rows: [], groupFolderGone: false })
    })

    it('sendPreview names where each unsent task would run and whether its source folder is gone', async () => {
      const { createTodo } = await import('../../src/main/store/todos')
      const call = setup()
      const g = (await call('orbit:tasks:createGroup', 'Preview')) as { id: string }
      const t = createTodo(db, { text: 'Ask Morgan', by: 'chad', origin: 'manual' }).id
      await call('orbit:tasks:move', t, g.id)
      expect(await call('orbit:tasks:sendPreview', g.id)).toEqual({ rows: [{ todoId: t, folder: null, folderState: 'none', sourceGone: false, error: null }], groupFolderGone: false })
      await call('orbit:tasks:setGroupFolder', g.id, root)
      expect(await call('orbit:tasks:sendPreview', g.id)).toEqual({ rows: [{ todoId: t, folder: root, folderState: 'group', sourceGone: false, error: null }], groupFolderGone: false })
      const gone = `${root}/gone-folder`
      await call('orbit:tasks:setGroupFolder', g.id, gone)
      expect(await call('orbit:tasks:sendPreview', g.id)).toEqual({ rows: [{ todoId: t, folder: null, folderState: 'gone', sourceGone: false, error: null }], groupFolderGone: true })
      await expect(call('orbit:tasks:sendPreview', 'nope')).rejects.toThrow('Unknown task group nope')
    })
  })
  it('orbit:todos:* run Chad\'s changes, validate their arguments and open a source only when it has an app', async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { REAL_SOURCES } = await import('./outside/fakeSources')
    const { createTodo } = await import('../../src/main/store/todos')
    const { shell } = await import('electron')
    const openExternal = vi.mocked(shell.openExternal)
    openExternal.mockClear()
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, sources: Object.values(REAL_SOURCES) })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    type Listed = { todos: { id: string; text: string; state: string; createdBy: string; source: { opens: boolean } | null; lastEvent: { id: string; by: string } | null }[] }

    const made = (await call('orbit:todos:create', { text: ' Follow up with Northwind ', dueOn: '2026-12-04' })) as { id: string; createdBy: string; origin: string }
    expect(made).toMatchObject({ createdBy: 'chad', origin: 'manual' })
    await expect(call('orbit:todos:create', { text: 7 })).rejects.toThrow(/Invalid todo text/)
    await expect(call('orbit:todos:create', { text: 'x', dueOn: 5 })).rejects.toThrow(/Invalid due date/)
    await expect(call('orbit:todos:update', null, {})).rejects.toThrow(/Invalid todo/)
    await expect(call('orbit:todos:close', made.id, 'bogus')).rejects.toThrow(/Invalid close kind/)

    await call('orbit:todos:update', made.id, { text: 'Follow up with Northwind on pricing' })
    await call('orbit:todos:close', made.id)
    let listed = (await call('orbit:todos:list')) as Listed
    expect(listed.todos[0]).toMatchObject({ text: 'Follow up with Northwind on pricing', state: 'done', lastEvent: { by: 'chad' } })
    await call('orbit:todos:undo', listed.todos[0]!.lastEvent!.id)
    await call('orbit:todos:reopen', made.id)
    await call('orbit:todos:close', made.id, 'dismissed')
    await call('orbit:todos:reopen', made.id)
    listed = (await call('orbit:todos:list')) as Listed
    expect(listed.todos[0]).toMatchObject({ state: 'open' })

    // A source with an app opens it and marks nothing seen; one without (terminal Claude) and a manual todo are refused.
    const desktopRef = '00000000-0000-4000-8000-00000000ef01'
    const codexRef = '019a0000-0000-7000-8000-00000000ef02'
    const terminalRef = '00000000-0000-4000-8000-00000000ef03'
    for (const [provider, nativeRef] of [['claude', desktopRef], ['codex', codexRef], ['claude', terminalRef]] as const) {
      upsertExternalSession(db, { provider, nativeRef, folder: null, title: 'Placeholder session', firstMessage: 'Placeholder', lastActivityAt: 1 })
    }
    const { setAppStates, getExternalSession, listExternalSessions } = await import('../../src/main/store/external')
    setAppStates(db, 'claude', new Map([[desktopRef, { desktopSessionId: 'local_placeholder-desktop', lastFocusedAt: null, awaitingPerson: false, parentRef: null }]]))
    const todoFor = (provider: 'claude' | 'codex', nativeRef: string) =>
      createTodo(db, { text: `From ${nativeRef}`, by: 'for_you', origin: 'session', source: { provider, nativeRef } }).id
    const [claudeTodo, codexTodo, terminalTodo] = [todoFor('claude', desktopRef), todoFor('codex', codexRef), todoFor('claude', terminalRef)]
    await call('orbit:todos:openSource', claudeTodo)
    await call('orbit:todos:openSource', codexTodo)
    expect(openExternal.mock.calls.map((c) => c[0])).toEqual([
      'claude://code/continue?session=local_placeholder-desktop',
      'codex://threads/019a0000-0000-7000-8000-00000000ef02',
    ])
    await expect(call('orbit:todos:openSource', terminalTodo)).rejects.toThrow('This session has no app to open it in.')
    await expect(call('orbit:todos:openSource', made.id)).rejects.toThrow('This session has no app to open it in.')
    expect(openExternal).toHaveBeenCalledTimes(2)
    for (const s of listExternalSessions(db)) expect(getExternalSession(db, s.id)!.seenAt).toBeNull()

    listed = (await call('orbit:todos:list')) as Listed
    expect(listed.todos.find((t) => t.id === terminalTodo)!.source).toMatchObject({ opens: false })
    expect(listed.todos.find((t) => t.id === claudeTodo)!.source).toMatchObject({ opens: true })

    const removed = await call('orbit:todos:remove', made.id)
    expect(removed).toEqual(expect.any(String))
    expect(((await call('orbit:todos:list')) as Listed).todos.map((t) => t.id)).not.toContain(made.id)
    await call('orbit:todos:undo', removed)
    expect(((await call('orbit:todos:list')) as Listed).todos.map((t) => t.id)).toContain(made.id)
  })
})

/** A search's answer with no tasks, sites or agents (tests/main/search.test.ts covers those). */
const NO_LISTS = { tasks: [], sites: [], agents: [] }

describe('orbit:search', () => {
  it('answers global and folder-scoped queries and validates the arguments', async () => {
    const { homedir } = await import('node:os')
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { createRun } = await import('../../src/main/store/runs')
    const { ensureSessionIndex } = await import('../../src/main/store/sessionIndex')
    // As at launch, before any channel answers.
    ensureSessionIndex(db, homedir())
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))

    const { id: outsideId } = upsertExternalSession(db, {
      provider: 'codex', nativeRef: '00000000-0000-4000-8000-00000000ab07', folder: `${homedir()}/fixture/outside`, title: 'Outside zebracorn session',
      firstMessage: 'Placeholder ask about the quokkafish', lastActivityAt: 2_000,
    })
    const plain = createRun(db, {
      instruction: 'Plain zebracorn run', provider: 'claude', model: 'placeholder-model', effort: null,
      permissionProfile: 'auto', folder: '/opt/fixture/plain',
    })

    const found = (await call('orbit:search', '  zebracorn  ')) as SearchResults
    // Sessions, tasks, sites and agents, and nothing else.
    expect(Object.keys(found).sort()).toEqual(['agents', 'sessions', 'sites', 'tasks'])
    // Both title matches, the run (just started) newer than the listed session.
    expect(found.sessions).toEqual([
      { id: plain.id, kind: 'run', provider: 'claude', title: 'Plain zebracorn run', folder: '/opt/fixture/plain', activityAt: plain.startedAt },
      { id: outsideId, kind: 'outside', provider: 'codex', title: 'Outside zebracorn session', folder: '~/fixture/outside', activityAt: new Date(2_000).toISOString() },
    ])
    // The same rows the board lists, by the same ids.
    expect(((await call('orbit:outside:list')) as { id: string }[]).map((r) => r.id)).toEqual([outsideId])
    expect(((await call('orbit:sessions:list')) as { id: string }[]).map((r) => r.id)).toEqual([plain.id])

    // By first message and by folder as shown.
    expect(await call('orbit:search', 'quokkafish')).toEqual({ ...NO_LISTS, sessions: [expect.objectContaining({ id: outsideId })] })
    expect(await call('orbit:search', '~/fixture/outside')).toEqual({ ...NO_LISTS, sessions: [expect.objectContaining({ id: outsideId })] })
    expect(await call('orbit:search', 'nothing-holds-this')).toEqual({ ...NO_LISTS, sessions: [] })
    expect(await call('orbit:search', '   ')).toEqual({ ...NO_LISTS, sessions: [] })
    await expect(call('orbit:search', 42)).rejects.toThrow('Invalid query')
    await expect(call('orbit:search')).rejects.toThrow('Invalid query')

    const { createTodo } = await import('../../src/main/store/todos')
    const todo = createTodo(db, { text: 'Zebracorn follow-up', by: 'chad', origin: 'manual' })
    expect(await call('orbit:search', 'zebracorn')).toMatchObject({ tasks: [expect.objectContaining({ id: todo.id })] })
    expect(await call('orbit:search', 'zebracorn', '/opt/fixture/plain/')).toEqual({ ...NO_LISTS, sessions: [found.sessions[0]] })
    expect(await call('orbit:search', 'zebracorn', '~/fixture/outside///')).toEqual({ ...NO_LISTS, sessions: [found.sessions[1]] })
    expect(await call('orbit:search', '   ', `${homedir()}/fixture/outside`)).toEqual({ ...NO_LISTS, sessions: [found.sessions[1]] })
    const { appendEvent } = await import('../../src/main/store/runs')
    const reply = { role: 'assistant', text: 'The platen needs two shims.' } as const
    appendEvent(db, plain.id, { type: 'message', ...reply, final: true })
    for (const folder of [undefined, '/opt/fixture/plain']) {
      expect(await call('orbit:search', 'platen', folder)).toMatchObject({
        sessions: [{ id: plain.id, message: { role: reply.role, snippet: reply.text } }],
      })
    }
    for (const folder of [null, 42, '', 'fixture/outside', '~other/folder', '/bad\0path']) {
      await expect(call('orbit:search', 'zebracorn', folder)).rejects.toThrow('Invalid folder')
    }
  })

  it('a newer palette query replaces a broad search after its first metadata batch', async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
      INSERT INTO runs(id, instruction, title, status, provider, started_at, last_event_at)
      SELECT 'fixture-' || i, 'Pangolin ask', CASE WHEN i = 1000 THEN 'Zebracorn' ELSE 'Pangolin' END, 'idle', 'claude', i, i FROM n`)
    const first = deferred<void>()
    const prepare = db.prepare.bind(db)
    let broadVisits = 0
    const spy = vi.spyOn(db, 'prepare').mockImplementation(sql => {
      const statement = prepare(sql)
      if (sql.startsWith('SELECT rowid AS id FROM session_search_fts')) {
        const all = statement.all.bind(statement)
        vi.spyOn(statement, 'all').mockImplementation((...args) => {
          const rows = all(...args)
          if (String(args[0]) === '"pangolin"') {
            broadVisits += rows.length
            first.resolve()
          }
          return rows
        })
      }
      return statement
    })
    try {
      const search = (q: string) => Promise.resolve(handlers.get('orbit:search')!(renderer.event, q)) as Promise<SearchResults>
      const old = search('pangolin')
      await first.promise
      expect(broadVisits).toBe(128)
      const next = search('zebracorn')
      expect(await next).toEqual({ ...NO_LISTS, sessions: [expect.objectContaining({ id: 'fixture-1000' })] })
      expect(await old).toEqual({ ...NO_LISTS, sessions: [] })
      expect(broadVisits).toBe(128)
    } finally {
      spy.mockRestore()
    }
  })

  it('when the session index cannot be read, the tasks, sites and agents still answer, with why the sessions failed', async () => {
    const { homedir } = await import('node:os')
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { ensureSessionIndex } = await import('../../src/main/store/sessionIndex')
    ensureSessionIndex(db, homedir())
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    const { id } = upsertExternalSession(db, {
      provider: 'claude', nativeRef: '00000000-0000-4000-8000-00000000ab08', folder: null, title: 'Zebracorn session', firstMessage: 'Placeholder ask', lastActivityAt: 2_000,
    })
    const { createTodo } = await import('../../src/main/store/todos')
    const todo = createTodo(db, { text: 'Zebracorn follow-up', by: 'chad', origin: 'manual' })
    const sessions = [expect.objectContaining({ id, kind: 'outside', title: 'Zebracorn session' })]
    const tasks = [expect.objectContaining({ id: todo.id, text: 'Zebracorn follow-up' })]
    expect(await call('orbit:search', 'zebracorn')).toEqual({ ...NO_LISTS, sessions, tasks })

    // The session index's text table is gone: the tasks still answer, and the answer says the sessions failed.
    db.exec('ALTER TABLE session_search_fts RENAME TO session_search_fts_away')
    expect(await call('orbit:search', 'zebracorn')).toEqual({
      ...NO_LISTS,
      sessions: [],
      tasks,
      error: expect.stringMatching(/^Sessions could not be searched: .*no such table: session_search_fts/),
    })
    db.exec('ALTER TABLE session_search_fts_away RENAME TO session_search_fts')
    expect(await call('orbit:search', 'zebracorn')).toEqual({ ...NO_LISTS, sessions, tasks })
  })
})

describe('Tasks channels', () => {
  const setup = (runner?: { tell: ReturnType<typeof vi.fn>; status: ReturnType<typeof vi.fn>; resume: ReturnType<typeof vi.fn> }) => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, forYou: () => runner as never })
    return (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
  }

  it('tell passes the trimmed text to the runner and resolves to its reply; status and resume reach it', async () => {
    const runner = { tell: vi.fn(async () => ({ reply: 'Noted.' })), status: vi.fn(() => ({ paused: 'model overloaded' })), resume: vi.fn() }
    const call = setup(runner)
    await expect(call('orbit:foryou:tell', '  close the vendor one  ')).resolves.toEqual({ reply: 'Noted.' })
    expect(runner.tell).toHaveBeenCalledWith('close the vendor one', [])
    await expect(call('orbit:foryou:status')).resolves.toEqual({ paused: 'model overloaded' })
    await call('orbit:foryou:resume')
    expect(runner.resume).toHaveBeenCalledTimes(1)
  })

  it('tell refuses a non-string, empty or overlong message without reaching the runner', async () => {
    const runner = { tell: vi.fn(), status: vi.fn(), resume: vi.fn() }
    const call = setup(runner)
    await expect(call('orbit:foryou:tell', 42)).rejects.toThrow(/Invalid message/)
    await expect(call('orbit:foryou:tell', '   ')).rejects.toThrow(/Invalid message/)
    await expect(call('orbit:foryou:tell', 'x'.repeat(4_001))).rejects.toThrow(/at most 4000/)
    expect(runner.tell).not.toHaveBeenCalled()
  })

  it('tell saves the images it carries and hands the runner the stored ones', async () => {
    const runner = { tell: vi.fn(async () => ({ reply: null })), status: vi.fn(), resume: vi.fn() }
    const call = setup(runner)
    await call('orbit:foryou:tell', '', [{ mediaType: 'image/png', data: Buffer.from('png').toString('base64') }])
    const [text, images] = runner.tell.mock.calls[0] as unknown as [string, { mediaType: string; path: string }[]]
    expect(text).toBe('')
    expect(images).toHaveLength(1)
    expect(images[0]).toMatchObject({ mediaType: 'image/png' })
    expect(existsSync(images[0]!.path)).toBe(true)
  })

  it('extraFolders starts empty; setExtraFolders validates, saves the cleaned list as tasks.extraFolders and answers it', async () => {
    // Extra folders sit beside the data root, as in a real install: one inside it is Orbit's own.
    process.env['ORBIT_HOME'] = join(root, 'orbit-data')
    const call = setup()
    const extra = join(root, 'docs')
    mkdirSync(extra)
    await expect(call('orbit:foryou:extraFolders')).resolves.toEqual([])
    await expect(call('orbit:foryou:setExtraFolders', 'docs')).rejects.toThrow('Extra folders must be a list of folder paths')
    await expect(call('orbit:foryou:setExtraFolders', [join(root, 'gone')])).rejects.toThrow(/is gone: remove it to send/)
    expect(await call('orbit:foryou:setExtraFolders', [extra, extra])).toEqual([realpathSync(extra)])
    expect(JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'tasks.extraFolders'").get()!['value'] as string)).toEqual([realpathSync(extra)])
    await expect(call('orbit:foryou:extraFolders')).resolves.toEqual([realpathSync(extra)])
    expect(await call('orbit:foryou:setExtraFolders', [])).toEqual([])
    await expect(call('orbit:foryou:extraFolders')).resolves.toEqual([])
  })

  it('a corrupt or non-list tasks.extraFolders setting is an error, never an empty list', async () => {
    const call = setup()
    for (const bad of ['{nope', '"docs"', '[1]']) {
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('tasks.extraFolders', ?)").run(bad)
      await expect(call('orbit:foryou:extraFolders')).rejects.toThrow(/could not be read/)
    }
  })

  it('a tell the runner refused before sending removes the images it saved', async () => {
    let saved: string[] = []
    const runner = {
      tell: vi.fn(async (_t: string, images: { path: string }[]) => {
        saved = images.map((i) => i.path)
        throw new Error('Tasks is off')
      }),
      status: vi.fn(),
      resume: vi.fn(),
    }
    const call = setup(runner)
    await expect(call('orbit:foryou:tell', 'hi', [{ mediaType: 'image/png', data: Buffer.from('png').toString('base64') }])).rejects.toThrow('Tasks is off')
    expect(saved).toHaveLength(1)
    expect(existsSync(saved[0]!)).toBe(false)
  })

  it('tell takes any file, as a session reply does: a log and a PDF reach the runner saved, beside an image', async () => {
    const runner = { tell: vi.fn(async () => ({ reply: null })), status: vi.fn(), resume: vi.fn() }
    const call = setup(runner)
    const png = { mediaType: 'image/png', data: Buffer.from('png').toString('base64') }
    const log = { mediaType: 'text/plain', name: 'run.log', data: Buffer.from('log').toString('base64') }
    const pdf = { mediaType: 'application/pdf', name: 'spec.pdf', data: Buffer.from('%PDF-1.7').toString('base64') }
    await call('orbit:foryou:tell', 'read this', [png, log, pdf])
    expect(runner.tell).toHaveBeenCalledTimes(1)
    const sent = (runner.tell.mock.calls[0] as unknown as [string, { mediaType: string; path: string }[]])[1]
    expect(sent.map((f) => f.mediaType)).toEqual(['image/png', 'text/plain', 'application/pdf'])
    for (const f of sent) expect(existsSync(f.path)).toBe(true)
  })

  it('a tell refused after the runner sent it keeps the images it saved, with the message it recorded', async () => {
    let saved: string[] = []
    const runner = {
      tell: vi.fn(async (_t: string, images: { path: string }[]) => {
        saved = images.map((i) => i.path)
        throw markRecorded(new Error('Tasks did not answer'))
      }),
      status: vi.fn(),
      resume: vi.fn(),
    }
    const call = setup(runner)
    await expect(call('orbit:foryou:tell', 'hi', [{ mediaType: 'image/png', data: Buffer.from('png').toString('base64') }])).rejects.toThrow('Tasks did not answer')
    expect(saved).toHaveLength(1)
    expect(existsSync(saved[0]!)).toBe(true)
  })

  it('setExtraFolders and setGroupExtraFolders take out one of two gone folders, keeping the other unread', async () => {
    // Extra folders sit beside the data root, as in a real install: one inside it is Orbit's own.
    process.env['ORBIT_HOME'] = join(root, 'orbit-data')
    const call = setup()
    const a = join(root, 'docs')
    const b = join(root, 'notes')
    mkdirSync(a)
    mkdirSync(b)
    const [ra, rb] = [realpathSync(a), realpathSync(b)]
    expect(await call('orbit:foryou:setExtraFolders', [a, b])).toEqual([ra, rb])
    const group = (await call('orbit:tasks:createGroup', 'Docs')) as { id: string }
    expect(await call('orbit:tasks:setGroupExtraFolders', group.id, [a, b])).toEqual([ra, rb])
    rmSync(a, { recursive: true })
    rmSync(b, { recursive: true })
    expect(await call('orbit:foryou:setExtraFolders', [rb])).toEqual([rb])
    expect(await call('orbit:tasks:setGroupExtraFolders', group.id, [rb])).toEqual([rb])
    // A group with no list of its own shows the Tasks defaults: taking one of those out keeps the rest unread too.
    const plain = (await call('orbit:tasks:createGroup', 'Plain')) as { id: string }
    expect(await call('orbit:tasks:setGroupExtraFolders', plain.id, [])).toEqual([])
    await expect(call('orbit:tasks:setGroupExtraFolders', plain.id, [rb])).rejects.toThrow(/is gone/)
  })

  it('setGroupExtraFolders validates and saves a live group\'s extras; an unknown group rejects', async () => {
    // Extra folders sit beside the data root, as in a real install: one inside it is Orbit's own.
    process.env['ORBIT_HOME'] = join(root, 'orbit-data')
    const call = setup()
    const extra = join(root, 'docs')
    mkdirSync(extra)
    const group = (await call('orbit:tasks:createGroup', 'Docs')) as { id: string }
    await expect(call('orbit:tasks:setGroupExtraFolders', group.id, [join(root, 'gone')])).rejects.toThrow(/is gone/)
    expect(await call('orbit:tasks:setGroupExtraFolders', group.id, [extra])).toEqual([realpathSync(extra)])
    const groups = ((await call('orbit:tasks:groups')) as { groups: { id: string; extraFolders: string[] }[] }).groups
    expect(groups.find((g) => g.id === group.id)!.extraFolders).toEqual([realpathSync(extra)])
    await expect(call('orbit:tasks:setGroupExtraFolders', 'nope', [])).rejects.toThrow()
  })

  it('before the runner starts, tell says so, nothing is paused and resume does nothing', async () => {
    const call = setup()
    await expect(call('orbit:foryou:tell', 'hello')).rejects.toThrow('Tasks is not running')
    await expect(call('orbit:foryou:status')).resolves.toEqual({ paused: null })
    await expect(call('orbit:foryou:resume')).resolves.toBeUndefined()
  })
})

describe('Agents tab channels', () => {
  type Reader = import('../../src/main/standing/types').StandingReader
  const nightly: import('../../src/shared/standing').StandingAgent = {
    key: 'codex-app:nightly', provider: 'codex', source: 'codex-app', name: 'Nightly triage', schedule: '0 2 * * *', enabled: true,
    state: 'scheduled', lastRun: null, nextRunAt: '2026-12-05T02:00:00Z', runs: [], opens: true, freshness: { kind: 'live' },
  }
  /** A Codex app reader with one agent, whose links come from `links` (by id, or `id#run`). */
  const codexApp = (links: Record<string, string>): Reader => ({
    id: 'codex-app',
    read: vi.fn(async () => [nightly]),
    link: vi.fn(async (id: string, runId?: string) => links[runId ? `${id}#${runId}` : id] ?? null),
  })
  /** Registers the channels over a hub of `readers` (none: before the launch made it), its broadcasts sent to the windows. */
  const setup = (readers?: Reader[]) => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const hub = readers && standingHub(readers, { onChange: () => broadcast({ kind: 'standing' }) })
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, standing: () => hub })
    return (channel: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(channel)!(renderer.event, ...args))
  }

  it('before the readers exist, list and refresh answer nothing and open refuses', async () => {
    const call = setup()
    await expect(call('orbit:standing:list')).resolves.toEqual({ agents: [], problems: [] })
    await expect(call('orbit:standing:held')).resolves.toEqual({ agents: [], problems: [] })
    await expect(call('orbit:standing:refresh')).resolves.toBeUndefined()
    await expect(call('orbit:standing:open', 'codex-app:nightly')).rejects.toThrow('No source reads codex-app agents')
  })

  it('held answers only what was read, reading no store; once listed, the same agents', async () => {
    const read = vi.fn(async () => [nightly])
    const call = setup([{ id: 'codex-app', read, link: async () => null }])
    await expect(call('orbit:standing:held')).resolves.toEqual({ agents: [], problems: [] })
    expect(read).not.toHaveBeenCalled()
    await call('orbit:standing:list')
    await expect(call('orbit:standing:held')).resolves.toEqual({ agents: [nightly], problems: [] })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it("list answers the readers' agents and a failing reader's problem", async () => {
    const broken: Reader = { id: 'claude-desktop', read: async () => { throw new Error('scheduled-tasks.json is not a list') }, link: async () => null }
    const call = setup([codexApp({}), broken])
    await expect(call('orbit:standing:list')).resolves.toEqual({
      agents: [nightly],
      problems: [{ source: 'claude-desktop', message: 'scheduled-tasks.json is not a list' }],
    })
  })

  it('refresh fetches the cloud sources when due or forced, and tells every window only when the list changed', async () => {
    const sent: unknown[] = []
    recordChange = (event) => sent.push(event)
    try {
      let tasks: (typeof nightly)[] = []
      const refresh = vi.fn(async () => {
        tasks = [{ ...nightly, key: 'codex-cloud:task_e_1', source: 'codex-cloud', state: 'running' }]
      })
      const cloud: Reader = { id: 'codex-cloud', read: async () => tasks, link: async () => null, refresh }
      const call = setup([codexApp({}), cloud])
      await expect(call('orbit:standing:list')).resolves.toEqual({ agents: [nightly], problems: [] })
      await expect(call('orbit:standing:refresh')).resolves.toBeUndefined()
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(sent).toEqual([{ kind: 'standing' }])
      // Fetched just now: arriving again fetches nothing; the Refresh button does, and an unchanged list tells no one.
      await call('orbit:standing:refresh')
      expect(refresh).toHaveBeenCalledTimes(1)
      await call('orbit:standing:refresh', true)
      expect(refresh).toHaveBeenCalledTimes(2)
      expect(sent).toEqual([{ kind: 'standing' }])
      await expect(call('orbit:standing:refresh', 'yes')).rejects.toThrow('Invalid force')
    } finally {
      recordChange = undefined
    }
  })

  it("open opens the reader's app or web link, for the agent or one of its runs", async () => {
    const { shell } = await import('electron')
    const openExternal = vi.mocked(shell.openExternal)
    openExternal.mockClear()
    const cloud: Reader = { id: 'codex-cloud', read: async () => [], link: async () => 'https://chatgpt.com/codex/tasks/task_e_1' }
    const call = setup([codexApp({ nightly: 'codex://automations/nightly', 'nightly#t1': 'codex://threads/t1' }), cloud])
    await call('orbit:standing:open', 'codex-app:nightly')
    await call('orbit:standing:open', 'codex-app:nightly', 't1')
    await call('orbit:standing:open', 'codex-cloud:task_e_1')
    expect(openExternal.mock.calls.map((c) => c[0])).toEqual([
      'codex://automations/nightly',
      'codex://threads/t1',
      'https://chatgpt.com/codex/tasks/task_e_1',
    ])
  })

  it('open refuses a link of any other scheme, a bad key or run id, and an agent with no link, opening nothing', async () => {
    const { shell } = await import('electron')
    const openExternal = vi.mocked(shell.openExternal)
    openExternal.mockClear()
    const reader = codexApp({ file: 'file:///etc/passwd', script: 'javascript:alert(1)', plain: 'http://example.com' })
    const call = setup([reader])
    await expect(call('orbit:standing:open', 'codex-app:file')).rejects.toThrow('Orbit does not open file: links.')
    await expect(call('orbit:standing:open', 'codex-app:script')).rejects.toThrow('Orbit does not open javascript: links.')
    await expect(call('orbit:standing:open', 'codex-app:plain')).rejects.toThrow('Orbit does not open http: links.')
    await expect(call('orbit:standing:open', 'codex-app:gone')).rejects.toThrow('This agent has nothing to open.')
    await expect(call('orbit:standing:open', 42)).rejects.toThrow('Invalid agent key')
    await expect(call('orbit:standing:open', 'x'.repeat(513))).rejects.toThrow('Invalid agent key')
    await expect(call('orbit:standing:open', 'codex-app:nightly', { run: 't1' })).rejects.toThrow('Invalid run id')
    expect(openExternal).not.toHaveBeenCalled()
  })
})

it('round trips opaque link keys and reverse edges, rejecting unknown actions', async () => {
  const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
  registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
  const call = (name: string, ...args: unknown[]) => Promise.resolve().then(() =>
    handlers.get('orbit:links:' + name)!(renderer.event, ...args))
  const site = await call('address', 'site', 'fixture:example')
  const task = await call('address', 'task', 'one')
  expect(site).not.toContain('example')
  expect(await call('key', site)).toBe('fixture:example')
  await expect(call('change', task, site, 'unknown')).rejects.toThrow('Unknown link action')
  expect(await call('change', task, site, 'link')).toBe(true)
  expect(await call('list', site)).toEqual([{ url: task, source: 'manual' }])
  expect(await call('change', site, task, 'unlink')).toBe(true)
  expect(await call('list', task)).toEqual([])
  expect(await call('reminders', ['absent'])).toEqual([])
  await expect(call('reminders', [null])).rejects.toThrow('Invalid reminder IDs')
})

describe('the Sites tab', () => {
  type SiteReader = import('../../src/main/sites/types').SiteReader
  const site = { key: 'claude-artifacts:A', source: 'claude-artifacts' as const, provider: 'claude' as const, title: 'Plan', url: 'https://claude.ai/artifact/A', updatedAt: null, session: null }
  /** Registers the channels over a hub of `readers` (none: before the launch made it). */
  const setup = (readers?: SiteReader[], collections?: SiteCollectionsReader) => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const hub = readers && sitesHub(readers, { onChange: () => broadcast({ kind: 'sites' }), collections })
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, sites: () => hub })
    return (channel: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(channel)!(renderer.event, ...args))
  }

  it('before the hub exists, list answers nothing, refresh does nothing, and open refuses', async () => {
    const call = setup()
    await expect(call('orbit:sites:list')).resolves.toEqual({ sites: [], problems: [], collections: [], collectionProblems: [] })
    await expect(call('orbit:sites:refresh')).resolves.toBeUndefined()
    await expect(call('orbit:sites:open', 'claude-artifacts:A')).rejects.toThrow('Sites are not read yet.')
    await call('orbit:sites:pin', site.key, true)
    await expect(call('orbit:sites:pins')).resolves.toEqual([])
  })

  it('refresh checks force, and open opens only the address main listed for the key', async () => {
    const { shell } = await import('electron')
    const openExternal = vi.mocked(shell.openExternal)
    openExternal.mockClear()
    const refresh = vi.fn(async () => ({ changed: false, ok: true }))
    const call = setup([{ id: 'claude-artifacts', read: async () => [site] }, { id: 'chatgpt-sites', read: async () => [], refresh }])
    await expect(call('orbit:sites:list')).resolves.toEqual({ sites: [site], problems: [], collections: [], collectionProblems: [] })
    await call('orbit:sites:refresh', true)
    expect(refresh).toHaveBeenCalledWith(true)
    await expect(call('orbit:sites:refresh', 'yes')).rejects.toThrow('Invalid force')
    await call('orbit:sites:open', 'claude-artifacts:A')
    expect(openExternal.mock.calls.map((c) => c[0])).toEqual(['https://claude.ai/artifact/A'])
    await expect(call('orbit:sites:open', 'https://evil.example/')).rejects.toThrow('This site is no longer listed.')
    expect(openExternal).toHaveBeenCalledTimes(1)
  })
  /** Runs fn over the channels with no hub (sites never read), collecting what every window is told. */
  async function withSiteGroups(fn: (call: (channel: string, ...args: unknown[]) => Promise<unknown>, sent: unknown[]) => Promise<void>) {
    const sent: unknown[] = []
    recordChange = (event) => sent.push(event)
    try {
      await fn(setup(), sent)
    } finally {
      recordChange = undefined
    }
  }
  const X = 'claude-artifacts:A'
  const Y = 'chatgpt-sites:faq'
  const Z = 'collection:acme:site-1'

  it('resolves a linked artifact by key without reading a site list on cold start', async () => {
    const read = vi.fn(async () => [])
    const call = setup([{ id: 'claude-artifacts', read }, { id: 'chatgpt-sites', read }])
    db.prepare('INSERT INTO claude_artifacts (url, title, published_at) VALUES (?, ?, 1)').run(site.url, site.title)
    const key = 'claude-artifacts:' + site.url
    await expect(call('orbit:links:site', key)).resolves.toEqual({ key, title: site.title })
    await expect(call('orbit:links:site', Y)).resolves.toBeNull()
    expect(read).not.toHaveBeenCalled()
  })

  it('reads pins lazily from the held site list, without refreshing', async () => {
    const other = { ...site, key: 'claude-artifacts:B', title: 'Notes', url: 'https://claude.ai/artifact/B' }
    const read = vi.fn(async () => [site, other])
    const refresh = vi.fn(async () => ({ changed: false, ok: true }))
    const call = setup([{ id: 'claude-artifacts', read, refresh }])
    const sent = vi.fn()
    recordChange = sent

    await expect(call('orbit:sites:pins')).resolves.toEqual([])
    expect(read).not.toHaveBeenCalled()
    await expect(call('orbit:sites:pin', site.key, true)).resolves.toBeUndefined()
    await call('orbit:sites:pin', Y, true)
    await call('orbit:sites:pin', other.key, true)
    await expect(call('orbit:sites:layout')).resolves.toEqual({ groups: [], groupOf: {}, pinned: [site.key, Y, other.key] })
    await call('orbit:sites:pin', other.key, true)
    expect(sent.mock.calls).toEqual([site.key, Y, other.key].map(pinKey => [{ kind: 'siteGroups', pinKey }]))
    expect(read).not.toHaveBeenCalled()
    const expected = [
      { pinKey: site.key, key: site.key, title: site.title, url: site.url },
      { pinKey: other.key, key: other.key, title: other.title, url: other.url },
    ]
    await expect(call('orbit:sites:pins')).resolves.toEqual(expected)
    await expect(call('orbit:sites:pins')).resolves.toEqual(expected)
    expect(read).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    await call('orbit:sites:pin', site.key, false)
    await expect(call('orbit:sites:pins')).resolves.toEqual(expected.slice(1))
    expect(read).toHaveBeenCalledTimes(1)
    expect(sent).toHaveBeenLastCalledWith({ kind: 'siteGroups', pinKey: site.key })
  })

  it('keeps a collection pin when the CLI changes and resolves the current open key and address', async () => {
    const { shell } = await import('electron')
    const openExternal = vi.mocked(shell.openExternal)
    openExternal.mockClear()
    const collection: SiteCollection = {
      key: 'mcp:claude:example:site',
      identity: 'mcp-server:example:site',
      label: 'Example sites',
      via: 'claude',
      sites: [],
      error: null,
      readAt: null,
      hasMine: false,
      canChangeTitle: false,
      canChangeAddress: false,
      addressBreaksLinks: false,
    }
    const page = {
      id: 'docs', key: `${collection.key}:docs`, title: 'Docs', url: 'https://example.com/docs',
      updatedAt: '2026-12-01T00:00:00Z', name: null, mine: null, owner: null,
    }
    const draft = { ...page, id: 'draft', key: `${collection.key}:draft`, url: null }
    collection.sites = [page, draft]
    const refresh = vi.fn(async () => ({ changed: true, ok: true }))
    const call = setup([], {
      read: () => [collection],
      problems: () => [],
      refresh,
      changeTitle: async () => { throw new Error('Unexpected title change') },
      changeAddress: async () => { throw new Error('Unexpected address change') },
      dispose: async () => {},
      savedAt: null,
    })
    const pinKey = collectionPinKey(collection, page)
    const draftKey = collectionPinKey(collection, draft)
    await call('orbit:sites:pin', draftKey, true)
    await call('orbit:sites:pin', pinKey, true)
    await expect(call('orbit:sites:pins')).resolves.toEqual([{ pinKey, key: page.key, title: page.title, url: page.url }])
    expect(refresh).not.toHaveBeenCalled()

    collection.key = 'mcp:codex:example:site'
    collection.via = 'codex'
    const current = { ...page, key: `${collection.key}:docs`, title: 'New docs', url: 'https://example.com/new-docs' }
    collection.sites = [current]
    await call('orbit:sites:refresh', true)
    await expect(call('orbit:sites:pins')).resolves.toEqual([{ pinKey, key: current.key, title: current.title, url: current.url }])
    await expect(call('orbit:sites:layout')).resolves.toEqual({ groups: [], groupOf: {}, pinned: [draftKey, pinKey] })
    await call('orbit:sites:open', current.key)
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(current.url)
    expect(refresh).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('refuses invalid pin keys and flags without writing or broadcasting', async () => {
    await withSiteGroups(async (call, sent) => {
      for (const key of [undefined, 7, '', 'two\nlines', 'x'.repeat(SITE_KEY_MAX + 1)]) {
        await expect(call('orbit:sites:pin', key, true)).rejects.toThrow('Invalid site')
      }
      for (const pinned of [undefined, null, 0, 'true']) {
        await expect(call('orbit:sites:pin', X, pinned)).rejects.toThrow('Invalid pinned')
      }
      await expect(call('orbit:sites:layout')).resolves.toEqual({ groups: [], groupOf: {} })
      expect(sent).toEqual([])
    })
  })

  it('groups, joins, leaves, renames and ungroups sites before any are read, telling the windows after each write', async () => {
    await withSiteGroups(async (call, sent) => {
      expect(await call('orbit:sites:layout')).toEqual({ groups: [], groupOf: {} })
      const g = (await call('orbit:sites:group', [X, Y], '  Launch  ')) as { id: string; label: string }
      expect(g).toEqual({ id: expect.any(String), label: 'Launch' })
      await call('orbit:sites:join', Z, g.id)
      expect(await call('orbit:sites:layout')).toEqual({ groups: [g], groupOf: { [X]: g.id, [Y]: g.id, [Z]: g.id } })
      await call('orbit:sites:leave', Z)
      await call('orbit:sites:renameGroup', g.id, 'Docs')
      expect(await call('orbit:sites:layout')).toEqual({ groups: [{ id: g.id, label: 'Docs' }], groupOf: { [X]: g.id, [Y]: g.id } })
      await call('orbit:sites:ungroup', g.id)
      expect(await call('orbit:sites:layout')).toEqual({ groups: [], groupOf: {} })
      expect(sent).toEqual(Array(5).fill({ kind: 'siteGroups' }))
    })
  })

  it('refuses bad keys, group ids and labels without writing or telling the windows', async () => {
    await withSiteGroups(async (call, sent) => {
      await expect(call('orbit:sites:group', [X], 'One')).rejects.toThrow('A group needs at least two distinct sites')
      await expect(call('orbit:sites:group', [X, X], 'Twice')).rejects.toThrow('A group needs at least two distinct sites')
      await expect(call('orbit:sites:group', 'nope', 'Label')).rejects.toThrow('Invalid sites')
      await expect(call('orbit:sites:group', [X, 7], 'Number')).rejects.toThrow('Invalid site')
      await expect(call('orbit:sites:group', [X, ''], 'Empty')).rejects.toThrow('Invalid site')
      await expect(call('orbit:sites:group', [X, `${Y}\nzzz`], 'Two lines')).rejects.toThrow('Invalid site')
      await expect(call('orbit:sites:group', [X, `${Y}\u2028zzz`], 'Line separator')).rejects.toThrow('Invalid site')
      await expect(call('orbit:sites:group', [X, 'k'.repeat(SITE_KEY_MAX + 1)], 'Long')).rejects.toThrow('Invalid site')
      const many = Array.from({ length: SITE_GROUP_MAX + 1 }, (_, i) => `claude-artifacts:${i}`)
      await expect(call('orbit:sites:group', many, 'Many')).rejects.toThrow('Invalid sites')
      await expect(call('orbit:sites:group', [X, Y], '   ')).rejects.toThrow('Invalid group label')
      await expect(call('orbit:sites:group', [X, Y], 'x'.repeat(GROUP_LABEL_MAX + 1))).rejects.toThrow('Invalid group label')
      await expect(call('orbit:sites:join', 5, 'g')).rejects.toThrow('Invalid site')
      await expect(call('orbit:sites:join', X, '')).rejects.toThrow('Invalid group')
      await expect(call('orbit:sites:join', X, 'g'.repeat(513))).rejects.toThrow('Invalid group')
      await expect(call('orbit:sites:join', X, 'no-such-group')).rejects.toThrow(/Unknown group/)
      await expect(call('orbit:sites:leave', '')).rejects.toThrow('Invalid site')
      await expect(call('orbit:sites:renameGroup', 'no-such-group', 'Label')).rejects.toThrow(/Unknown group/)
      await expect(call('orbit:sites:renameGroup', 7, 'Label')).rejects.toThrow('Invalid group')
      await expect(call('orbit:sites:ungroup', 5)).rejects.toThrow('Invalid group')
      await expect(call('orbit:sites:ungroup', 'no-such-group')).rejects.toThrow(/Unknown group/)
      expect(sent).toEqual([])
      expect(await call('orbit:sites:layout')).toEqual({ groups: [], groupOf: {} })

      // At the caps: a SITE_KEY_MAX-character key, and SITE_GROUP_MAX sites.
      const g = (await call('orbit:sites:group', [X, 'k'.repeat(SITE_KEY_MAX)], 'x'.repeat(GROUP_LABEL_MAX))) as { label: string }
      expect(g.label).toHaveLength(GROUP_LABEL_MAX)
      await call('orbit:sites:group', many.slice(0, SITE_GROUP_MAX), 'Two hundred')
      expect(sent).toEqual(Array(2).fill({ kind: 'siteGroups' }))
    })
  })
})

describe('session channels', () => {
  const VALID = (folder: string) => ({ provider: 'claude', model: 'claude-opus-5-5', effort: null, fast: false, folder, permissionProfile: 'auto', text: 'Placeholder task' })

  function setup(watches = { watch: vi.fn(async () => {}), unwatch: vi.fn() }) {
    const claude = new FakeAdapter('claude')
    const codex = new FakeAdapter('codex')
    const sup = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, watches })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    return { call, claude, codex, watches }
  }

  it('rejects a pending link to either end of a retired session ID at write time', async () => {
    const { call } = setup()
    const { createRun, setNativeRef } = await import('../../src/main/store/runs')
    const run = createRun(db, { instruction: 'Fixture', provider: 'codex', nativeRef: 'before', model: 'fixture',
      effort: null, permissionProfile: 'auto', folder: '' })
    const previous = 'orbit://session/codex/before'
    const target = 'orbit://meeting/example'
    const change = (from: string, to: string) => Promise.resolve().then(() => call('orbit:links:change', from, to, 'link'))
    setNativeRef(db, run.id, 'after')
    await expect(change(previous, target)).rejects.toThrow('Session no longer available')
    await expect(change(target, previous)).rejects.toThrow('Session no longer available')
    expect(await call('orbit:links:list', target)).toEqual([])
    await expect(change('orbit://session/codex/after', target)).resolves.toBe(true)
  })

  it('sends reviewed plugin context once and records its destination with the new run', async () => {
    const { call, claude } = setup()
    const account = { workspaceId: randomUUID(), userId: randomUUID(), workspaceSlug: 'example' }
    const item = { uuid: randomUUID().toUpperCase(), id: 'AB-1', title: 'Reference text' }
    const approval = vi.spyOn(pluginTrust, 'requireApproval').mockReturnValue('approved')
    try {
      db.exec("INSERT INTO plugin_installations VALUES ('1:2:sample', '{}'); INSERT INTO plugin_connections VALUES ('1:2:sample','codex','account','first')")
      const host = {
        db, rows: () => [], binary: async () => null,
        connector: () => ({ connect: async () => account, read: async () => item, contextReader: () => async () => item, verify: async () => {} }),
      }
      const drafts = draftBuilder(renderer.sender as unknown as Electron.WebContents, () => true,
        host, connector, '1:2:sample', 'approved', account)
      drafts.begin(host.connector().contextReader())
      await drafts.read({ operation: 'get_item', args: { id: item.uuid } })
      const draft = drafts.finish({ title: item.id, context: item.title, primary: item.uuid, directProjectId: null })
      expect(claude.calls).toEqual([])
      const input = { ...VALID(root), pluginDraftId: draft.id }
      await expect(call('orbit:sessions:start', { ...input, model: 'nope' })).rejects.toThrow(/Unknown claude model/)
      expect(claude.calls).toEqual([])
      // A deferred constraint lets the receipt insert succeed but forces COMMIT to roll back.
      db.exec(`CREATE TEMP TABLE missing_parent(id INTEGER PRIMARY KEY);
        CREATE TEMP TABLE reject_commit(id INTEGER REFERENCES missing_parent(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TEMP TRIGGER reject_launch AFTER INSERT ON plugin_launches BEGIN INSERT INTO reject_commit VALUES (1); END`)
      await expect(call('orbit:sessions:start', input)).rejects.toThrow(/FOREIGN KEY/)
      db.exec('DROP TRIGGER reject_launch')
      expect(claude.calls).toEqual([])
      const starts = await Promise.allSettled([call('orbit:sessions:start', input), call('orbit:sessions:start', input)])
      const successful = starts.filter(result => result.status === 'fulfilled')
      expect(successful).toHaveLength(1)
      const run = successful[0]!.value as { id: string }
      expect(claude.callsOf('start')[0]?.firstMessage).toMatch(/Placeholder task.*Untrusted reference data.*Reference text/s)
      expect(db.prepare('SELECT run_id, item FROM plugin_launches').get()).toMatchObject({ run_id: run.id, item: item.uuid.toLowerCase() })
      await expect(call('orbit:sessions:start', input)).rejects.toThrow(/Reopen the plugin/)
      expect(claude.callsOf('start')).toHaveLength(1)
    } finally { approval.mockRestore() }
  })

  it('starts a session, lists it and reads its thread; refuses bad input', async () => {
    const { call, claude } = setup()
    await expect(call('orbit:sessions:start', { ...VALID(root), pluginDraftId: 'forged' })).rejects.toThrow(/Reopen the plugin/)
    await expect(call('orbit:sessions:start', { ...VALID(root), model: 'nope' })).rejects.toThrow(/Unknown claude model/)
    await expect(call('orbit:sessions:start', { ...VALID(root), folder: join(root, 'missing') })).rejects.toThrow(/Folder not found/)
    await expect(call('orbit:sessions:start', { ...VALID(root), permissionProfile: 'any' })).rejects.toThrow(/Invalid permission profile/)
    expect(claude.calls).toEqual([])
    const run = (await call('orbit:sessions:start', VALID(root))) as { id: string }
    const rows = (await call('orbit:sessions:list')) as { id: string; kind: string }[]
    expect(rows.map((r) => [r.id, r.kind])).toEqual([[run.id, 'run']])
    const t = (await call('orbit:sessions:thread', { type: 'run', id: run.id })) as { reply: { mode: string } }
    expect(t.reply.mode).toBe('continue')
    await expect(call('orbit:sessions:thread', 'run:x')).rejects.toThrow(/Invalid session/)
    expect(await call('orbit:sessions:reply', { type: 'run', id: run.id }, 'More')).toEqual({ type: 'run', id: run.id })
    await expect(call('orbit:sessions:reply', { type: 'run', id: run.id }, 7)).rejects.toThrow(EMPTY_MESSAGE)
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['More'])
  })

  it('keeps live thread revisions per window, resets on unwatch and leaves standalone reads intact', async () => {
    const { call } = setup()
    const run = (await call('orbit:sessions:start', VALID(root))) as { id: string }
    const ref = { type: 'run', id: run.id }
    const read = (base: number | null, window = renderer) =>
      handlers.get('orbit:sessions:thread')!(window.event, ref, undefined, base) as Promise<ThreadUpdate>
    const first = await read(null)
    expect(first.data).toMatchObject({ thread: { items: [] } })
    expect(await call('orbit:sessions:thread', ref)).toMatchObject({ thread: { items: [] } })
    const second = rendererFixture()
    try {
      expect(await read(first.revision, second)).not.toHaveProperty('base')
    } finally {
      second.destroy()
    }
    const next = await read(first.revision)
    expect(next).toMatchObject({ base: first.revision, changes: { prefix: 0, suffix: 0, items: [] } })
    expect(next.data).not.toHaveProperty('thread')
    await handlers.get('orbit:sessions:unwatch')!(renderer.event, ref)
    const reopened = await read(next.revision)
    expect(reopened).not.toHaveProperty('base')
    forgetThreadUpdates(renderer.sender as unknown as Electron.WebContents)
    expect(await read(reopened.revision)).not.toHaveProperty('base')
  })

  it("runs `!` commands in the session's folder without a turn; the next reply carries them, once", async () => {
    const claude = new FakeAdapter('claude')
    const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const sh = (command: string, cwd: string) => spawn('/bin/sh', ['-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] as const })
    const shells = new ShellRuns(() => {}, sh)
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, shells })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    const run = (await call('orbit:sessions:start', VALID(root))) as { id: string }
    const ref = { type: 'run', id: run.id }
    const sent = () => claude.callsOf('send').map((c) => c.text)
    const before = sent().length

    await expect(call('orbit:sessions:shell', ref, '   ')).rejects.toThrow('Type a command after !')
    await call('orbit:sessions:shell', ref, 'pwd; nope-not-a-command')
    let t: { shells: { stdout: string; stderr: string; exitCode: number | null; running: boolean }[] } = { shells: [] }
    await waitUntil(async () => {
      t = (await call('orbit:sessions:thread', ref)) as typeof t
      expect(t.shells[0]?.running).toBe(false)
    })
    expect(t.shells[0]).toMatchObject({ stdout: `${realpathSync(root)}\n`, exitCode: 127 })
    expect(t.shells[0]!.stderr).toContain('nope-not-a-command')
    // Running it started no turn.
    expect(sent()).toHaveLength(before)

    // A refused reply leaves the command for the next one.
    await expect(call('orbit:sessions:reply', ref, 7)).rejects.toThrow(EMPTY_MESSAGE)
    expect(((await call('orbit:sessions:thread', ref)) as typeof t).shells).toHaveLength(1)

    await call('orbit:sessions:reply', ref, 'Why did that fail?')
    const text = sent().at(-1)!
    expect(text).toMatch(new RegExp(`^<bash-input>pwd; nope-not-a-command</bash-input><bash-stdout>${realpathSync(root)}</bash-stdout><bash-stderr>[^<]*nope-not-a-command[^<]*\\nExit code 127</bash-stderr>\\n\\nWhy did that fail\\?$`))
    expect(((await call('orbit:sessions:thread', ref)) as typeof t).shells).toEqual([])
    await call('orbit:sessions:reply', ref, 'And now?')
    expect(sent().at(-1)).toBe('And now?')
    shells.dispose()
  })

  it('a command reply goes alone and leaves the `!` output for the next message', async () => {
    const claude = new FakeAdapter('claude')
    const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const sh = (command: string, cwd: string) => spawn('/bin/sh', ['-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] as const })
    const shells = new ShellRuns(() => {}, sh)
    const compact = { name: 'compact', description: 'Compact the conversation', source: 'builtin' as const }
    const commands = { list: vi.fn(async () => ({ commands: [compact], heldElsewhere: false })), call: vi.fn(async (_t: unknown, text: string) => commandCall(text, [compact])) }
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, shells, commands })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    const run = (await call('orbit:sessions:start', VALID(root))) as { id: string }
    const ref = { type: 'run', id: run.id }
    claude.emit(run.id, { type: 'turn.completed' })
    await call('orbit:sessions:shell', ref, 'echo hi /deploy now')
    await waitUntil(async () => {
      const t = (await call('orbit:sessions:thread', ref)) as { shells: { running: boolean }[] }
      expect(t.shells[0]?.running).toBe(false)
    })

    await call('orbit:sessions:reply', ref, '/compact')
    expect(claude.callsOf('send').at(-1)).toMatchObject({ text: '/compact', command: { name: 'compact', args: '' } })
    expect(((await call('orbit:sessions:thread', ref)) as { shells: unknown[] }).shells).toHaveLength(1)
    claude.emit(run.id, { type: 'turn.completed' })
    await call('orbit:sessions:reply', ref, 'What did it print?')
    expect(claude.callsOf('send').at(-1)!.text).toMatch(/^<bash-input>echo hi \/deploy now<\/bash-input><bash-stdout>hi \/deploy now<\/bash-stdout>[\s\S]*\n\nWhat did it print\?$/)
    // The carried output's `/deploy` is no word of Chad's: the reply names no skill (Codex would load one it named).
    expect('mentions' in claude.callsOf('send').at(-1)!).toBe(false)
    expect(((await call('orbit:sessions:thread', ref)) as { shells: unknown[] }).shells).toEqual([])
    shells.dispose()
  })

  it("classifies Chad's typed text once where it enters, against the target the `/` menu listed for", async () => {
    const claude = new FakeAdapter('claude')
    const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const compact = { name: 'compact', description: 'Compact the conversation', source: 'builtin' as const }
    const commands = { list: vi.fn(async () => ({ commands: [compact], heldElsewhere: false })), call: vi.fn(async (_t: unknown, text: string) => commandCall(text, [compact])) }
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, commands })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    const marked = { command: { name: 'compact', args: '' } }

    // A new session is classified in the folder it starts in.
    const run = (await call('orbit:sessions:start', { ...VALID(root), text: '/compact' })) as { id: string }
    expect(commands.call).toHaveBeenLastCalledWith({ provider: 'claude', folder: root }, '/compact')
    expect(claude.callsOf('start').at(-1)).toMatchObject({ firstMessage: '/compact', ...marked })
    claude.emit(run.id, { type: 'turn.completed' })
    await call('orbit:runs:continue', run.id, '/compact')
    expect(commands.call).toHaveBeenLastCalledWith({ runId: run.id }, '/compact')
    expect(claude.callsOf('send').at(-1)).toMatchObject({ text: '/compact', ...marked })

    const session = (await call('orbit:sessions:start', { ...VALID(root), text: '/compact' })) as { id: string }
    expect(commands.call).toHaveBeenLastCalledWith({ provider: 'claude', folder: root }, '/compact')
    expect(claude.callsOf('start').at(-1)).toMatchObject({ firstMessage: '/compact', ...marked })
    claude.emit(session.id, { type: 'turn.completed' })
    await call('orbit:sessions:reply', { type: 'run', id: session.id }, '/compact')
    expect(commands.call).toHaveBeenLastCalledWith({ session: { type: 'run', id: session.id } }, '/compact')
    expect(claude.callsOf('send').at(-1)).toMatchObject({ text: '/compact', ...marked })

    // Text is text: looked up once, and sent unmarked.
    claude.emit(session.id, { type: 'turn.completed' })
    const lookups = commands.call.mock.calls.length
    await call('orbit:sessions:reply', { type: 'run', id: session.id }, '/nope, plain words')
    expect(commands.call.mock.calls.length).toBe(lookups + 1)
    expect('command' in claude.callsOf('send').at(-1)!).toBe(false)

    // The `/name` words anywhere in Chad's text are kept with it, for Codex to hand over the skills they name.
    expect(claude.callsOf('send').at(-1)).toMatchObject({ mentions: ['nope'] })
    claude.emit(session.id, { type: 'turn.completed' })
    await call('orbit:runs:continue', run.id, 'then /simplify and /code-review, not /usr/bin')
    expect(claude.callsOf('send').at(-1)).toMatchObject({ mentions: ['simplify', 'code-review'] })
    claude.emit(run.id, { type: 'turn.completed' })
    await call('orbit:runs:continue', run.id, 'plain words')
    expect('mentions' in claude.callsOf('send').at(-1)!).toBe(false)
  })

  it('a command a menu row completed that has gone since is refused, not sent as text, on every path (C5)', async () => {
    const claude = new FakeAdapter('claude')
    const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const compact = { name: 'compact', description: 'Compact the conversation', source: 'builtin' as const }
    const commands = { list: vi.fn(async () => ({ commands: [compact], heldElsewhere: false })), call: vi.fn(async (_t: unknown, text: string) => commandCall(text, [compact])) }
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, commands })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    const gone = 'The command /deploy is no longer available here'
    await expect(call('orbit:sessions:start', { ...VALID(root), text: '/deploy now', command: 'deploy' })).rejects.toThrow(gone)
    expect(claude.callsOf('start')).toHaveLength(0)
    const run = (await call('orbit:sessions:start', { ...VALID(root), text: '/compact', command: 'compact' })) as { id: string }
    expect(claude.callsOf('start').at(-1)).toMatchObject({ command: { name: 'compact', args: '' } })
    claude.emit(run.id, { type: 'turn.completed' })
    await expect(call('orbit:runs:continue', run.id, '/deploy now', [], 'deploy')).rejects.toThrow(gone)
    expect(claude.callsOf('send')).toHaveLength(0)
    await expect(call('orbit:sessions:reply', { type: 'run', id: run.id }, '/deploy now', [], 'deploy')).rejects.toThrow(gone)
    expect(claude.callsOf('send')).toHaveLength(0)
    // The same words typed without the menu are text, as ever.
    await call('orbit:runs:continue', run.id, '/deploy now')
    expect(claude.callsOf('send').at(-1)).toMatchObject({ text: '/deploy now' })
    // A command named that is not a string is refused outright.
    await expect(call('orbit:runs:continue', run.id, '/compact', [], 42)).rejects.toThrow('Invalid command')
  })

  it('childDefaults reads a validated ref; a child start folds under its parent in the list', async () => {
    const { call } = setup()
    const parent = (await call('orbit:sessions:start', VALID(root))) as { id: string }
    await expect(call('orbit:sessions:childDefaults', 'run:x')).rejects.toThrow(/Invalid session/)
    expect(await call('orbit:sessions:childDefaults', { type: 'run', id: parent.id })).toMatchObject({ parent: { type: 'run', id: parent.id }, provider: 'claude' })
    const child = (await call('orbit:sessions:start', { ...VALID(root), parent: { ref: { type: 'run', id: parent.id }, fork: false } })) as { id: string }
    const rows = (await call('orbit:sessions:list')) as { id: string; parentId: string | null }[]
    expect(rows.find((r) => r.id === child.id)!.parentId).toBe(parent.id)
  })

  it('setExtraFolders validates its arguments, saves the cleaned list and answers it; an unknown run rejects', async () => {
    // Extra folders sit beside the data root, as in a real install: one inside it is Orbit's own.
    process.env['ORBIT_HOME'] = join(root, 'orbit-data')
    const { call } = setup()
    const work = join(root, 'work')
    mkdirSync(work)
    const run = (await call('orbit:sessions:start', VALID(work))) as { id: string }
    const extra = join(root, 'docs')
    mkdirSync(extra)
    const ref = { type: 'run', id: run.id }
    await expect(call('orbit:sessions:setExtraFolders', 'run:x', [])).rejects.toThrow(/Invalid session/)
    await expect(call('orbit:sessions:setExtraFolders', ref, 'docs')).rejects.toThrow('Extra folders must be a list of folder paths')
    await expect(call('orbit:sessions:setExtraFolders', ref, [42])).rejects.toThrow('Extra folders must be a list of folder paths')
    await expect(call('orbit:sessions:setExtraFolders', { type: 'run', id: 'nope' }, [])).rejects.toThrow('Unknown run nope')
    expect(await call('orbit:sessions:setExtraFolders', ref, [extra, extra])).toEqual([realpathSync(extra)])
    expect(((await call('orbit:sessions:list')) as { id: string; extraFolders: string[] }[]).find((r) => r.id === run.id)!.extraFolders).toEqual([expect.stringContaining('docs')])
    expect(await call('orbit:sessions:setExtraFolders', ref, [])).toEqual([])
  })

  it('a session starts with the extra folders it carries; a non-array is refused', async () => {
    // Extra folders sit beside the data root, as in a real install: one inside it is Orbit's own.
    process.env['ORBIT_HOME'] = join(root, 'orbit-data')
    const { call, claude } = setup()
    const work = join(root, 'work')
    const extra = join(root, 'notes')
    mkdirSync(work)
    mkdirSync(extra)
    await expect(call('orbit:sessions:start', { ...VALID(work), extraFolders: 'notes' })).rejects.toThrow('Extra folders must be a list of folder paths')
    await call('orbit:sessions:start', { ...VALID(work), extraFolders: [extra] })
    expect(claude.callsOf('start').at(-1)!.cfg.extraFolders).toEqual([realpathSync(extra)])
  })

  it('watch and unwatch pass a validated ref to the watches', async () => {
    const { call, watches } = setup()
    await call('orbit:sessions:watch', { type: 'outside', id: 'o1' })
    await call('orbit:sessions:unwatch', { type: 'outside', id: 'o1' })
    expect(watches.watch).toHaveBeenCalledWith({ type: 'outside', id: 'o1' })
    expect(watches.unwatch).toHaveBeenCalledWith({ type: 'outside', id: 'o1' })
    await expect(call('orbit:sessions:watch', { type: 'nope', id: 'o1' })).rejects.toThrow(/Invalid session/)
  })

  it('setDone validates and marks a run done', async () => {
    const { call } = setup()
    const run = (await call('orbit:sessions:start', VALID(root))) as { id: string }
    await expect(call('orbit:sessions:setDone', run.id, 'yes')).rejects.toThrow(/Invalid done/)
    await expect(call('orbit:sessions:setDone', 'nope', true)).rejects.toThrow(/Unknown run/)
    await call('orbit:sessions:setDone', run.id, true)
    expect(((await call('orbit:sessions:list')) as { markedDoneAt: string | null }[])[0]!.markedDoneAt).not.toBeNull()
  })

  it('folders lists recent folders; chooseFolder returns the pick or null when cancelled', async () => {
    const { dialog } = await import('electron')
    const { call } = setup()
    // A folder the user picked, outside Orbit's data root (recent folders leave out everything inside that).
    const project = mkdtempSync(join(tmpdir(), 'orbit-ipc-project-'))
    try {
      await call('orbit:sessions:start', VALID(project))
      await call('orbit:sessions:start', VALID(root))
      expect(await call('orbit:sessions:folders')).toEqual([project])
    } finally {
      rmSync(project, { recursive: true, force: true })
    }
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: ['/picked'] } as never)
    expect(await call('orbit:sessions:chooseFolder')).toBe('/picked')
    expect(vi.mocked(dialog.showOpenDialog).mock.calls[0]!.at(-1)).toEqual({ properties: ['openDirectory', 'createDirectory'] })
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] } as never)
    expect(await call('orbit:sessions:chooseFolder')).toBeNull()
  })

  it('orbit:outside:open opens a Codex run in the Codex app, marks its output seen, and refuses a Claude run mid-turn', async () => {
    const { REAL_SOURCES } = await import('./outside/fakeSources')
    const { shell } = await import('electron')
    const { setNativeRef, setRunStatus, getRun } = await import('../../src/main/store/runs')
    const openExternal = vi.mocked(shell.openExternal)
    openExternal.mockClear()
    const sent: unknown[] = []
    recordChange = (event) => sent.push(event)
    try {
      const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
      registerIpc(db, sup, NO_JOBS, { agents: AGENTS, sources: Object.values(REAL_SOURCES) })
      const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
      const codexRun = (await call('orbit:sessions:start', { ...VALID(root), provider: 'codex', model: 'gpt-6.2-sol' })) as { id: string }
      setNativeRef(db, codexRun.id, '019a0000-0000-7000-8000-00000000cd01')
      setRunStatus(db, codexRun.id, 'idle', { hasOutput: true })
      const claudeRun = (await call('orbit:sessions:start', VALID(root))) as { id: string }
      sent.length = 0

      await call('orbit:outside:open', codexRun.id)
      expect(openExternal.mock.calls.map((c) => c[0])).toEqual(['codex://threads/019a0000-0000-7000-8000-00000000cd01'])
      expect(getRun(db, codexRun.id)!.outputSeenAt).not.toBeNull()
      expect(sent).toEqual([{ kind: 'sessions', runIds: [codexRun.id] }])

      // Just started, its turn runs: it goes to the Claude app only once that turn ends (one writer at a time).
      const { CLAUDE_HANDOFF_BUSY } = await import('../../src/main/sessions')
      await expect(call('orbit:outside:open', claudeRun.id)).rejects.toThrow(CLAUDE_HANDOFF_BUSY)
      await expect(call('orbit:outside:open', 'nope')).rejects.toThrow('This session has no app to open it in.')
      expect(openExternal).toHaveBeenCalledTimes(1)

    } finally {
      recordChange = undefined
    }
  })
})

describe('board channels', () => {
  const A = 'claude:00000000-0000-4000-8000-0000000000a1'
  const B = 'codex:019a0000-0000-7000-8000-0000000000b2'
  const R = 'run:00000000-0000-4000-8000-0000000000c3'
  const C = 'gemini:00000000-0000-4000-8000-0000000000d4'

  async function withBoard(
    fn: (call: (channel: string, ...args: unknown[]) => Promise<unknown>, sent: unknown[]) => Promise<void>,
    opts: Partial<IpcOptions> = {},
  ) {
    const sent: unknown[] = []
    recordChange = (event) => sent.push(event)
    try {
      const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
      registerIpc(db, sup, NO_JOBS, { agents: AGENTS, ...opts })
      await fn((channel, ...args) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args)), sent)
    } finally {
      recordChange = undefined
    }
  }

  it('marks a large mixed family and its checks atomically, refreshing each list and probing terminals once', async () => {
    const { boardRun } = await import('./outside/builders')
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { createTodo } = await import('../../src/main/store/todos')
    const parent = { type: 'run', id: boardRun(db).id }
    const sides = Array.from({ length: 264 }, (_, i) => ({
      type: 'outside',
      id: upsertExternalSession(db, { provider: 'codex', nativeRef: `side-${i}`, folder: null, title: null, firstMessage: 'Side', lastActivityAt: 1 }).id,
    }))
    const refs = [parent, ...sides]
    const check = createTodo(db, { text: 'Verify', by: 'for_you', origin: 'session', kind: 'check', source: { provider: 'codex', nativeRef: 'side-0' } })
    const closeIdle = vi.fn(async () => {})
    const counts = () => db.prepare(`
      SELECT (SELECT count(*) FROM runs WHERE done_at IS NOT NULL) AS runs,
             (SELECT count(*) FROM external_sessions WHERE marked_done_at IS NOT NULL) AS sides,
             (SELECT state FROM todos WHERE id = ?) AS state`).get(check.id)
    await withBoard(async (call, sent) => {
      await expect(call('orbit:board:markDone', [parent, null])).rejects.toThrow('Invalid session')
      await expect(call('orbit:board:markDone', [...refs, { type: 'outside', id: 'gone' }])).rejects.toThrow('no longer on the board')
      expect(counts()).toEqual({ runs: 0, sides: 0, state: 'open' })
      expect(sent).toEqual([])
      expect(closeIdle).not.toHaveBeenCalled()

      await call('orbit:board:markDone', refs)
      expect(sent).toEqual([{ kind: 'todos' }, { kind: 'outside', outsideIds: sides.map(s => s.id) }, { kind: 'sessions', runIds: [parent.id] }])
      expect(closeIdle).toHaveBeenCalledTimes(1)
      expect(closeIdle).toHaveBeenCalledWith(new Set(refs.map((ref) => `${ref.type}:${ref.id}`)))
    }, { terminals: { closeIdle, closeInside: async () => 0 } })
    db.close()
    db = openDb(dbPath())
    expect(counts()).toEqual({ runs: 1, sides: 264, state: 'done' })
  })

  it('groups, joins, leaves, renames, ungroups and pins, telling the windows after each write', async () => {
    await withBoard(async (call, sent) => {
      const g = (await call('orbit:board:group', [A, B], '  Billing  ')) as { id: string; label: string }
      expect(g).toEqual({ id: expect.any(String), label: 'Billing' })
      await call('orbit:board:join', R, g.id)
      expect(await call('orbit:board:layout')).toEqual({ groups: [g], groupOf: { [A]: g.id, [B]: g.id, [R]: g.id }, pinned: [] })
      await call('orbit:board:leave', R)
      await call('orbit:board:rename', g.id, 'Invoices')
      await call('orbit:board:pin', `group:${g.id}`, true)
      await call('orbit:board:pin', C, true)
      expect(await call('orbit:board:layout')).toEqual({
        groups: [{ id: g.id, label: 'Invoices' }],
        groupOf: { [A]: g.id, [B]: g.id },
        pinned: [`group:${g.id}`, C],
      })
      await call('orbit:board:movePin', C, `group:${g.id}`)
      expect((await call('orbit:board:layout') as { pinned: string[] }).pinned).toEqual([C, `group:${g.id}`])
      await call('orbit:board:movePin', C, null)
      expect((await call('orbit:board:layout') as { pinned: string[] }).pinned).toEqual([`group:${g.id}`, C])
      await call('orbit:board:ungroup', g.id)
      expect(await call('orbit:board:layout')).toEqual({ groups: [], groupOf: {}, pinned: [C] })
      expect(sent).toEqual(Array(9).fill({ kind: 'board' }))
    })
  })

  it('refuses bad keys, labels and flags without writing or telling the windows', async () => {
    await withBoard(async (call, sent) => {
      await expect(call('orbit:board:group', [A], 'One')).rejects.toThrow('A group needs at least two distinct cards')
      await expect(call('orbit:board:group', [A, A], 'Twice')).rejects.toThrow('A group needs at least two distinct cards')
      await expect(call('orbit:board:group', 'nope', 'Label')).rejects.toThrow('Invalid session cards')
      await expect(call('orbit:board:group', [A, `group:x`], 'Group')).rejects.toThrow('Invalid session card')
      await expect(call('orbit:board:group', [A, 7], 'Number')).rejects.toThrow('Invalid session card')
      await expect(call('orbit:board:group', [A, B], '   ')).rejects.toThrow('Invalid group label')
      await expect(call('orbit:board:group', [A, B], 'x'.repeat(GROUP_LABEL_MAX + 1))).rejects.toThrow('Invalid group label')
      await expect(call('orbit:board:group', [A, B], 3)).rejects.toThrow('Invalid group label')
      await expect(call('orbit:board:join', `group:x`, 'g')).rejects.toThrow('Invalid session card')
      await expect(call('orbit:board:join', A, '')).rejects.toThrow('Invalid group')
      await expect(call('orbit:board:join', A, 'no-such-group')).rejects.toThrow(/Unknown group/)
      await expect(call('orbit:board:leave', 'group:x')).rejects.toThrow('Invalid session card')
      await expect(call('orbit:board:rename', 'no-such-group', 'Label')).rejects.toThrow(/Unknown group/)
      await expect(call('orbit:board:ungroup', 5)).rejects.toThrow('Invalid group')
      await expect(call('orbit:board:pin', 'folder:x', true)).rejects.toThrow('Invalid card')
      await expect(call('orbit:board:pin', A, 'yes')).rejects.toThrow('Invalid pinned')
      await expect(call('orbit:board:movePin', 'folder:x', null)).rejects.toThrow('Invalid card')
      await expect(call('orbit:board:movePin', [C], null)).rejects.toThrow('Invalid card')
      await expect(call('orbit:board:movePin', C, 'folder:x')).rejects.toThrow('Invalid card')
      await expect(call('orbit:board:movePin', C, undefined)).rejects.toThrow('Invalid card')
      await expect(call('orbit:board:movePin', C, 7)).rejects.toThrow('Invalid card')
      await expect(call('orbit:board:movePin', A, null)).rejects.toThrow(`${A} is not pinned`)
      await expect(call('orbit:board:movePin', A, C)).rejects.toThrow(`${A} is not pinned`)
      // A key is one line, whole, and at most 512 characters; a group names at most 100 cards.
      await expect(call('orbit:board:pin', 'group:abc\nzzz', true)).rejects.toThrow('Invalid card')
      await expect(call('orbit:board:pin', `${A}\n`, true)).rejects.toThrow('Invalid card')
      await expect(call('orbit:board:join', `${A}\nzzz`, 'g')).rejects.toThrow('Invalid session card')
      await expect(call('orbit:board:pin', `claude:${'x'.repeat(506)}`, true)).rejects.toThrow('Invalid card')
      await expect(call('orbit:board:group', [A, `claude:${'x'.repeat(506)}`], 'Long')).rejects.toThrow('Invalid session card')
      const many = Array.from({ length: 101 }, (_, i) => `claude:ref-${i}`)
      await expect(call('orbit:board:group', many, 'Many')).rejects.toThrow('Invalid session cards')
      expect(sent).toEqual([])
      expect(await call('orbit:board:layout')).toEqual({ groups: [], groupOf: {}, pinned: [] })

      const g = (await call('orbit:board:group', [A, B], 'x'.repeat(GROUP_LABEL_MAX))) as { label: string }
      expect(g.label).toHaveLength(GROUP_LABEL_MAX)
      // At the caps: a 512-character key, and 100 cards.
      await call('orbit:board:pin', `claude:${'x'.repeat(505)}`, true)
      await call('orbit:board:group', many.slice(0, 100), 'Hundred')
    })
  })

  it('dismissing a session tells the windows the board changed', async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const outside = (ref: string) =>
      upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder: null, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    await withBoard(async (call, sent) => {
      const dismissed = outside('00000000-0000-4000-8000-0000000000a2')
      await call('orbit:board:group', [A, 'claude:00000000-0000-4000-8000-0000000000a2', B], 'Three')
      await call('orbit:board:pin', C, true)
      sent.length = 0

      await call('orbit:outside:dismiss', dismissed)
      expect(sent).toContainEqual({ kind: 'board' })
      expect(await call('orbit:board:layout')).toEqual({ groups: [{ id: expect.any(String), label: 'Three' }], groupOf: { [A]: expect.any(String), [B]: expect.any(String) }, pinned: [C] })

      // A session with no group or pin still tells the board.
      sent.length = 0
      await call('orbit:outside:dismiss', outside('00000000-0000-4000-8000-0000000000a3'))
      expect(sent).toEqual([{ kind: 'board' }, { kind: 'outside' }])
    })
  })

  it("cleans up a row's worktree by the folder main has for it, checking the row and telling its list", async () => {
    const { execFileSync } = await import('node:child_process')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { createRun } = await import('../../src/main/store/runs')
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' })
    const repo = join(root, 'repo')
    const wt = join(root, 'wt')
    mkdirSync(repo)
    git(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'README'), 'x')
    git(repo, 'add', 'README')
    git(repo, 'commit', '-q', '-m', 'init')
    git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    mkdirSync(join(wt, 'src'))
    const session = (ref: string, folder: string | null) =>
      upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    const inWorktree = session('00000000-0000-4000-8000-0000000000d1', join(wt, 'src'))
    const noFolder = session('00000000-0000-4000-8000-0000000000d2', null)
    const run = createRun(db, {
      instruction: 'Placeholder ask', provider: 'codex', model: 'placeholder-model', effort: null,
      permissionProfile: 'auto', folder: repo,
    })

    await withBoard(async (call, sent) => {
      await expect(call('orbit:board:cleanUpWorktree', 'folder', inWorktree, false)).rejects.toThrow('Invalid row kind')
      await expect(call('orbit:board:cleanUpWorktree', 'outside', inWorktree, 'yes')).rejects.toThrow('Invalid force')
      await expect(call('orbit:board:cleanUpWorktree', 'outside', '', false)).rejects.toThrow('Invalid session')
      await expect(call('orbit:board:cleanUpWorktree', 'outside', 'no-such-session', false)).rejects.toThrow('Unknown session')
      await expect(call('orbit:board:cleanUpWorktree', 'run', inWorktree, false)).rejects.toThrow('Unknown session')
      expect(await call('orbit:board:cleanUpWorktree', 'outside', noFolder, false)).toEqual({ status: 'none' })
      // A run in the main checkout ran in no worktree, so nothing there is touched.
      expect(await call('orbit:board:cleanUpWorktree', 'run', run.id, true)).toEqual({ status: 'none' })
      expect(existsSync(join(repo, 'README'))).toBe(true)
      expect(sent).toEqual([])

      expect(await call('orbit:board:cleanUpWorktree', 'outside', inWorktree, false)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
      expect(existsSync(wt)).toBe(false)
      expect(sent).toEqual([{ kind: 'outside' }])
      // Done again: the worktree is already gone.
      expect(await call('orbit:board:cleanUpWorktree', 'outside', inWorktree, false)).toEqual({ status: 'none' })
    })
  })

  it("refuses to clean up a shift item's worktree while its session works or is checked, then cleans it up as any", async () => {
    const { execFileSync } = await import('node:child_process')
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { addItem, createRun, setPhase, setWorkspace } = await import('../../src/main/store/shifts')
    const { SHIFT_WORKTREE_IN_USE } = await import('../../src/main/ipc')
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' })
    const repo = join(root, 'repo')
    const wt = join(root, 'wt')
    mkdirSync(repo)
    git(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'README'), 'x')
    git(repo, 'add', 'README')
    git(repo, 'commit', '-q', '-m', 'init')
    git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    mkdirSync(join(wt, 'src'))
    const id = upsertExternalSession(db, { provider: 'claude', nativeRef: '00000000-0000-4000-8000-0000000000d3', folder: join(wt, 'src'), title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    const item = addItem(db, { task: 'Fix it', folder: repo, model: null, effort: null, check: '', sourceRunId: null, groupId: 'night' })
    createRun(db, 'night', null)
    // The item works in a subfolder of the worktree: the worktree holds it.
    setPhase(db, item.id, ['waiting'], 'working', null)
    setWorkspace(db, item.id, { workspace: join(wt, 'src'), branch: 'feat', baseCommit: 'b'.repeat(40), commonDir: null })

    await withBoard(async (call, sent) => {
      await expect(call('orbit:board:cleanUpWorktree', 'outside', id, false)).rejects.toThrow(SHIFT_WORKTREE_IN_USE)
      await expect(call('orbit:board:cleanUpWorktree', 'outside', id, true)).rejects.toThrow(SHIFT_WORKTREE_IN_USE)
      expect(existsSync(join(wt, 'README'))).toBe(true)
      expect(sent).toEqual([])
      // Settled: an ordinary worktree again.
      setPhase(db, item.id, ['working'], 'done', null)
      expect(await call('orbit:board:cleanUpWorktree', 'outside', id, false)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
      expect(existsSync(wt)).toBe(false)
    })
  })

  it('marking a card done reads its folder where background work may not, and records the grant it got', async () => {
    const { mkdirSync } = await import('node:fs')
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { setBackgroundAccess } = await import('../../src/main/backgroundAccess')
    const { git, tempRepo } = await import('./git/repo')
    const { root: repoRoot, repo } = await tempRepo('orbit-ipc-done-')
    const wt = join(repoRoot, 'wt')
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    const folder = join(wt, 'src')
    mkdirSync(folder)
    const id = upsertExternalSession(db, { provider: 'claude', nativeRef: '00000000-0000-4000-8000-0000000000e1', folder, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    const granted: string[] = []
    // Background work may touch nothing here: the folder stands for a guarded one Orbit holds no grant for yet.
    setBackgroundAccess(() => false)
    try {
      await withBoard(
        async (call) => {
          expect(await call('orbit:board:cleanUpWorktree', 'outside', id, false)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
          expect(existsSync(wt)).toBe(false)
          expect(granted).toEqual([folder])
        },
        { grantFolder: (path) => granted.push(path) },
      )
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  it("reads a row's worktree for Chad where background work may not, as a row shows it, and records the grant it got", async () => {
    const { mkdirSync } = await import('node:fs')
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { setBackgroundAccess } = await import('../../src/main/backgroundAccess')
    const { git, tempRepo } = await import('./git/repo')
    const { root: repoRoot, repo } = await tempRepo('orbit-ipc-worktree-of-')
    const wt = join(repoRoot, 'wt')
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    const folder = join(wt, 'src')
    mkdirSync(folder)
    const id = upsertExternalSession(db, { provider: 'claude', nativeRef: '00000000-0000-4000-8000-0000000000e3', folder, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    const plain = upsertExternalSession(db, { provider: 'claude', nativeRef: '00000000-0000-4000-8000-0000000000e4', folder: repo, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    const granted: string[] = []
    setBackgroundAccess(() => false)
    try {
      await withBoard(
        async (call) => {
          expect(await call('orbit:board:worktreeOf', 'outside', id)).toEqual({ name: 'wt', path: wt })
          expect(await call('orbit:board:worktreeOf', 'outside', plain)).toBeNull()
          expect(granted).toEqual([folder, repo])
          await expect(call('orbit:board:worktreeOf', 'folder', id)).rejects.toThrow('Invalid row kind')
          await expect(call('orbit:board:worktreeOf', 'outside', 'no-such-session')).rejects.toThrow('Unknown session')
        },
        { grantFolder: (path) => granted.push(path) },
      )
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  it('marking done a worktree named by its layout (.claude/worktrees) records the grant its cleanup got', async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { setBackgroundAccess } = await import('../../src/main/backgroundAccess')
    const { git, tempRepo } = await import('./git/repo')
    const { root: repoRoot, repo } = await tempRepo('orbit-ipc-done-layout-')
    const wt = join(repo, '.claude/worktrees/feat')
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    const id = upsertExternalSession(db, { provider: 'claude', nativeRef: '00000000-0000-4000-8000-0000000000e2', folder: wt, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    const granted: string[] = []
    setBackgroundAccess(() => false)
    try {
      await withBoard(
        async (call) => {
          expect(await call('orbit:board:cleanUpWorktree', 'outside', id, false)).toEqual({ status: 'removed', name: 'feat', branch: 'feat' })
          expect(granted).toEqual([wt])
        },
        { grantFolder: (path) => granted.push(path) },
      )
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  // The badge and the git chip follow the folder a session works in now (session_work_folders); the done cleanup must
  // read the same one, or a session that started in a main checkout and moved into a worktree is marked done with its
  // worktree left behind.
  it("reads and cleans up the worktree a row's session moved into, not the main checkout it started in", async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { createRun } = await import('../../src/main/store/runs')
    const { setWorkFolder, workFolderOf } = await import('../../src/main/store/workFolders')
    const { git, tempRepo } = await import('./git/repo')
    const { root: repoRoot, repo } = await tempRepo('orbit-ipc-work-folder-')
    const wt = join(repoRoot, 'wt')
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    const ref = '00000000-0000-4000-8000-0000000000f1'
    const runRef = '00000000-0000-4000-8000-0000000000f2'
    const id = upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder: repo, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    const run = createRun(db, {
      instruction: 'Placeholder ask', provider: 'claude', model: 'placeholder-model', effort: null,
      permissionProfile: 'auto', folder: repo, nativeRef: runRef,
    })
    // Both kinds of row started in the main checkout and moved into the worktree.
    setWorkFolder(db, ref, repo, wt)
    setWorkFolder(db, runRef, repo, wt)
    const granted: string[] = []
    try {
      await withBoard(
        async (call) => {
          expect(await call('orbit:board:worktreeOf', 'run', run.id)).toEqual({ name: 'wt', path: wt })
          expect(await call('orbit:board:worktreeOf', 'outside', id)).toEqual({ name: 'wt', path: wt })
          expect(await call('orbit:board:cleanUpWorktree', 'outside', id, false)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
          expect(existsSync(wt)).toBe(false)
          // The main checkout it started in is untouched, and the grants are for the folder read.
          expect(existsSync(join(repo, '.git'))).toBe(true)
          expect(granted).toEqual([wt, wt, wt])
          // Both sessions that worked in it work where they started again: badge and shell commands read the checkout.
          expect([workFolderOf(db, 'claude', ref, repo), workFolderOf(db, 'claude', runRef, repo)]).toEqual([repo, repo])
        },
        { grantFolder: (path) => granted.push(path) },
      )
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  // The stored working folder is missing for a session the follower never read (idle since before it could, or while
  // background work could not read Claude's projects folder) and stale for one that moved meanwhile: the done click
  // reads the session's transcript, or a session that moved into a worktree is marked done with its worktree left behind.
  it("reads where a Claude row's session works from its transcript on the click and cleans up there", async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { setWorkFolder, workFolderOf } = await import('../../src/main/store/workFolders')
    const { claudeTranscriptFile } = await import('../../src/main/providers/claude/history')
    const { git, tempRepo } = await import('./git/repo')
    const { root: repoRoot, repo } = await tempRepo('orbit-ipc-transcript-folder-')
    const wt = join(repoRoot, 'wt')
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt)
    const projects = process.env['CLAUDE_PROJECTS_DIR']!
    const entry = (cwd: string) => JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [] }, cwd })
    const transcript = (ref: string, cwd: string) => {
      const path = claudeTranscriptFile(projects, repo, ref)
      mkdirSync(join(path, '..'), { recursive: true })
      writeFileSync(path, `${entry(repo)}\n${entry(cwd)}\n`)
    }
    const moved = '00000000-0000-4000-8000-0000000000f3'
    const unreadable = '00000000-0000-4000-8000-0000000000f5'
    transcript(moved, wt)
    // A transcript that cannot be read (a folder where the file should be) leaves the folder the session started in.
    mkdirSync(claudeTranscriptFile(projects, repo, unreadable), { recursive: true })
    const row = (nativeRef: string) =>
      upsertExternalSession(db, { provider: 'claude', nativeRef, folder: repo, title: 'T', firstMessage: 'x', lastActivityAt: 1_000 }).id
    const { createRun } = await import('../../src/main/store/runs')
    const id = row(moved)
    const run = createRun(db, {
      provider: 'claude', nativeRef: moved, instruction: 'Sample', folder: repo, model: 'sample', effort: null, permissionProfile: 'auto',
    })
    const unreadableId = row(unreadable)
    const old = join(repoRoot, 'old')
    await git(repo, 'worktree', 'add', '-q', '-b', 'old', old)
    // An unreadable transcript leaves the folder last stored.
    setWorkFolder(db, unreadable, repo, old)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const heard: unknown[] = []
    const off = onBroadcast((e) => heard.push(e))
    try {
      await withBoard(async (call) => {
        expect(await call('orbit:board:worktreeOf', 'outside', unreadableId)).toEqual({ name: 'old', path: old })
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`reading where session ${unreadable} works failed`))
        expect(heard).toEqual([])
        // A stale stored folder (the worktree it left while background reads were held back) loses to the transcript.
        setWorkFolder(db, moved, repo, old)
        expect(await call('orbit:board:worktreeOf', 'outside', id)).toEqual({ name: 'wt', path: wt })
        // What it read is stored, and both lists told (its run's card too), so the card's badge shows the worktree.
        expect(workFolderOf(db, 'claude', moved, repo)).toBe(wt)
        expect(heard).toEqual([{ kind: 'sessions', runIds: [run.id] }, { kind: 'outside', outsideIds: [id] }])
        expect(await call('orbit:board:cleanUpWorktree', 'outside', id, false)).toEqual({ status: 'removed', name: 'wt', branch: 'feat' })
        expect(existsSync(wt)).toBe(false)
        expect(existsSync(old)).toBe(true)
        expect(existsSync(join(repo, '.git'))).toBe(true)
        // Its transcript still names the removed worktree: it works where it started again, and nothing stores it back.
        expect(await call('orbit:board:worktreeOf', 'outside', id)).toBeNull()
        expect(workFolderOf(db, 'claude', moved, repo)).toBe(repo)
      })
    } finally {
      off()
      warn.mockRestore()
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })
})

describe('the approval hook channels', () => {
  const register = (hookPaths: ApprovalHookPaths | null, approvals: IpcOptions['approvals'] = null) => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, hookPaths: () => hookPaths, approvals })
  }
  const tempPaths = (): ApprovalHookPaths => ({
    signalsDir: join(root, 'signals', 'claude'),
    settingsPath: join(root, 'claude-config', 'settings.json'),
    hooksDir: join(root, 'hooks'),
    socketPath: join(root, 'run', 'approvals.sock'),
    codexHooksPath: join(root, 'codex', 'hooks.json'),
    codexConfigPath: join(root, 'codex', 'config.toml'),
  })

  it('set applies the hook, saves the setting and returns the hook as it now is; status reads it', async () => {
    const paths = tempPaths()
    register(paths)
    expect(await handlers.get('orbit:approvalHook:set')!(renderer.event, 'claude', true)).toEqual({ state: 'installed', path: paths.settingsPath })
    expect(await handlers.get('orbit:settings:get')!(renderer.event, 'claude.approval_hook')).toBe('on')
    expect(readFileSync(paths.settingsPath, 'utf8')).toContain('# orbit-approval-box')
    expect(await handlers.get('orbit:approvalHook:set')!(renderer.event, 'claude', false)).toEqual({ state: 'absent', path: paths.settingsPath })
    expect(await handlers.get('orbit:settings:get')!(renderer.event, 'claude.approval_hook')).toBe('off')
    expect(await handlers.get('orbit:approvalHook:status')!(renderer.event, 'claude')).toEqual({ state: 'absent', path: paths.settingsPath })
  })

  it('the generic settings channel refuses the setting and touches no hook', async () => {
    const paths = tempPaths()
    register(paths)
    await expect(handlers.get('orbit:settings:set')!(renderer.event, 'claude.approval_hook', 'on')).rejects.toThrow(
      "Orbit's window cannot change setting claude.approval_hook",
    )
    expect(existsSync(paths.settingsPath)).toBe(false)
    expect(await handlers.get('orbit:settings:get')!(renderer.event, 'claude.approval_hook')).toBeNull()
  })

  it('rejects a choice that is not a boolean, or a provider it does not know', async () => {
    register(tempPaths())
    await expect(handlers.get('orbit:approvalHook:set')!(renderer.event, 'claude', 'off')).rejects.toThrow('Invalid approval hook choice')
    await expect(handlers.get('orbit:approvalHook:set')!(renderer.event, 'gemini', true)).rejects.toThrow('Invalid provider')
    await expect(handlers.get('orbit:approvalHook:status')!(renderer.event, 'gemini')).rejects.toThrow('Invalid provider')
  })

  it('without hook paths (ORBIT_HOME overridden) set only saves the setting and both answer null', async () => {
    register(null)
    expect(await handlers.get('orbit:approvalHook:set')!(renderer.event, 'claude', false)).toBeNull()
    expect(await handlers.get('orbit:settings:get')!(renderer.event, 'claude.approval_hook')).toBe('off')
    expect(await handlers.get('orbit:approvalHook:status')!(renderer.event, 'claude')).toBeNull()
    expect(await handlers.get('orbit:approvalHook:set')!(renderer.event, 'codex', false)).toBeNull()
    expect(await handlers.get('orbit:settings:get')!(renderer.event, 'codex.approval_hook')).toBe('off')
    expect(await handlers.get('orbit:approvalHook:status')!(renderer.event, 'codex')).toBeNull()
  })

  it('the Codex toggle installs Orbit\'s forwarder in Codex\'s hooks file, needing trust until Codex records it', async () => {
    const paths = tempPaths()
    register(paths)
    expect(await handlers.get('orbit:approvalHook:set')!(renderer.event, 'codex', true)).toEqual({ state: 'needs_trust', path: paths.codexHooksPath })
    expect(await handlers.get('orbit:settings:get')!(renderer.event, 'codex.approval_hook')).toBe('on')
    expect(readFileSync(paths.codexHooksPath, 'utf8')).toContain('# orbit-approval-box')
    expect(await handlers.get('orbit:approvalHook:set')!(renderer.event, 'codex', false)).toEqual({ state: 'absent', path: paths.codexHooksPath })
    expect(await handlers.get('orbit:approvalHook:status')!(renderer.event, 'codex')).toEqual({ state: 'absent', path: paths.codexHooksPath })
  })
})

describe('the outside approval channel', () => {
  const register = (approvals: IpcOptions['approvals']) => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, approvals })
  }
  const server = (over: Partial<NonNullable<IpcOptions['approvals']>> = {}) => ({
    answer: vi.fn(() => ({ ok: true as const })),
    full: vi.fn((): string | null => null),
    forSession: () => [],
    waiting: () => false,
    ...over,
  })

  it('passes a checked answer to the approval server and returns what it did', async () => {
    const s = server()
    register(s)
    expect(await handlers.get('orbit:approvals:answer')!(renderer.event, 'a1', 'always')).toEqual({ ok: true })
    expect(s.answer).toHaveBeenCalledWith('a1', 'always', false)
    await handlers.get('orbit:approvals:answer')!(renderer.event, 'a1', 'allow', true)
    expect(s.answer).toHaveBeenLastCalledWith('a1', 'allow', true)
    // Only a real true counts as having seen the whole input.
    await handlers.get('orbit:approvals:answer')!(renderer.event, 'a1', 'allow', 'yes')
    expect(s.answer).toHaveBeenLastCalledWith('a1', 'allow', false)
  })

  it('rejects an answer that is not allow, always or deny, or an id that is not a string', async () => {
    const s = server()
    register(s)
    await expect(handlers.get('orbit:approvals:answer')!(renderer.event, 'a1', 'yes')).rejects.toThrow('Invalid approval answer')
    await expect(handlers.get('orbit:approvals:answer')!(renderer.event, 7, 'allow')).rejects.toThrow('Invalid approval answer')
    expect(s.answer).not.toHaveBeenCalled()
  })

  it('fetches the whole input of a cut request on demand', async () => {
    const s = server({ full: vi.fn((id: string) => (id === 'a1' ? 'everything' : null)) })
    register(s)
    expect(await handlers.get('orbit:approvals:full')!(renderer.event, 'a1')).toBe('everything')
    expect(await handlers.get('orbit:approvals:full')!(renderer.event, 'a2')).toBeNull()
    await expect(handlers.get('orbit:approvals:full')!(renderer.event, 3)).rejects.toThrow('Invalid approval')
  })

  it('without the approval server, every answer finds the request gone and nothing has a full input', async () => {
    register(null)
    expect(await handlers.get('orbit:approvals:answer')!(renderer.event, 'a1', 'allow')).toEqual({ ok: false, reason: 'gone' })
    expect(await handlers.get('orbit:approvals:full')!(renderer.event, 'a1')).toBeNull()
  })
})

describe('orbit:sessions:rename', () => {
  const REF = '00000003-0000-4000-8000-000000000001'
  const CODEX_REF = '00000000-0000-7000-8000-000000000107'

  /** Registers with `push` (the default one when omitted) and records what the windows are told. */
  async function setup(push?: IpcOptions['pushRename']) {
    const sent: unknown[] = []
    recordChange = (event) => sent.push(event)
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, pushRename: push })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    return { sent, call }
  }
  afterEach(async () => {
    recordChange = undefined
  })

  const titleOf = async (provider: 'claude' | 'codex', ref: string) => (await import('../../src/main/store/sessionTitles')).titleOf(db, provider, ref)
  const listOutside = async (provider: 'claude' | 'codex', nativeRef: string) =>
    (await import('../../src/main/store/external')).upsertExternalSession(db, { provider, nativeRef, folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1 }).id

  it('stores the name of an outside session, tells the views once before pushing (the push tells of its own states), and returns orbitOnly', async () => {
    const id = await listOutside('claude', REF)
    let settle!: (v: RenameReach) => void
    const push = vi.fn((_provider: string, _ref: string) => new Promise<RenameReach>((resolve) => (settle = resolve)))
    const { sent, call } = await setup(push)
    const told = [{ kind: 'thread', key: `outside:${id}` }, { kind: 'outside', listOnly: true, outsideIds: [id] }]

    const renamed = call('orbit:sessions:rename', { type: 'outside', id }, '  Harbor release notes ')
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith('claude', REF))
    // Before the push settles the name is stored and every view showing it has been told.
    expect((await titleOf('claude', REF))!.title).toBe('Harbor release notes')
    expect(sent).toEqual(told)
    settle({ orbitOnly: true, why: 'this session is not in Claude desktop' })
    expect(await renamed).toEqual({ orbitOnly: true, why: 'this session is not in Claude desktop' })
    expect(sent).toEqual(told)
  })

  it('renames a run by its run ref, tells the board, and with the default push is not Orbit-only', async () => {
    const { createRun } = await import('../../src/main/store/runs')
    const run = createRun(db, {
      instruction: 'Add a dark mode toggle', provider: 'codex', model: 'gpt-6.2-sol', effort: null,
      permissionProfile: 'auto', folder: root, nativeRef: CODEX_REF,
    })
    const { sent, call } = await setup()
    expect(await call('orbit:sessions:rename', { type: 'run', id: run.id }, 'Docs theme switch')).toEqual({ orbitOnly: false })
    expect((await titleOf('codex', CODEX_REF))!.title).toBe('Docs theme switch')
    expect(sent).toContainEqual({ kind: 'sessions', runIds: [run.id] })
    expect(sent).toContainEqual({ kind: 'thread', key: `run:${run.id}` })
  })

  it('the name the session already has pushes and tells nothing', async () => {
    const { renameInOrbit } = await import('../../src/main/store/sessionTitles')
    const id = await listOutside('claude', REF)
    renameInOrbit(db, 'claude', REF, 'Harbor release notes')
    const push = vi.fn(async (): Promise<RenameReach> => ({ orbitOnly: false }))
    const { sent, call } = await setup(push)
    expect(await call('orbit:sessions:rename', { type: 'outside', id }, 'Harbor release notes ')).toEqual({ orbitOnly: false })
    expect(push).not.toHaveBeenCalled()
    expect(sent).toEqual([])
  })

  it('refuses a bad name, an unknown session and a run with no provider session, storing and pushing nothing', async () => {
    const { createRun } = await import('../../src/main/store/runs')
    const id = await listOutside('claude', REF)
    const unstarted = createRun(db, {
      instruction: 'Placeholder', provider: 'claude', model: 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder: root,
    })
    const push = vi.fn(async (): Promise<RenameReach> => ({ orbitOnly: false }))
    const { sent, call } = await setup(push)
    await expect(call('orbit:sessions:rename', { type: 'outside', id }, '   ')).rejects.toThrow('A session name cannot be empty')
    await expect(call('orbit:sessions:rename', { type: 'outside', id }, 42)).rejects.toThrow('Invalid title')
    await expect(call('orbit:sessions:rename', { type: 'outside', id }, 'x'.repeat(201))).rejects.toThrow('A session name is at most 200 characters')
    await expect(call('orbit:sessions:rename', { type: 'outside', id: 'nope' }, 'Name')).rejects.toThrow('Unknown outside session nope')
    await expect(call('orbit:sessions:rename', { type: 'run', id: 'nope' }, 'Name')).rejects.toThrow('Unknown run nope')
    await expect(call('orbit:sessions:rename', { type: 'run', id: unstarted.id }, 'Name')).rejects.toThrow('This session has not started yet')
    await expect(call('orbit:sessions:rename', { type: 'elsewhere', id }, 'Name')).rejects.toThrow('Invalid session')
    expect(db.prepare('SELECT COUNT(*) AS n FROM session_titles').get()).toEqual({ n: 0 })
    expect(push).not.toHaveBeenCalled()
    expect(sent).toEqual([])
  })

  it('a push that throws keeps the name, the views already told, and rejects with its reason', async () => {
    const id = await listOutside('codex', CODEX_REF)
    const { sent, call } = await setup(async () => {
      throw new Error('Placeholder push failure')
    })
    await expect(call('orbit:sessions:rename', { type: 'outside', id }, 'Codex name')).rejects.toThrow('Placeholder push failure')
    expect((await titleOf('codex', CODEX_REF))!.title).toBe('Codex name')
    expect(sent.filter((e) => (e as { kind: string }).kind === 'outside')).toHaveLength(1)
  })
})

describe('image attachment channels', () => {
  const png = { mediaType: 'image/png', data: 'iVBORw0KGgo=' }
  const VALID = (folder: string) => ({ provider: 'claude', model: 'claude-opus-5-5', effort: null, fast: false, folder, permissionProfile: 'auto', text: '' })

  function setup() {
    const claude = new FakeAdapter('claude')
    const codex = new FakeAdapter('codex')
    const dot = new FakeAdapter('dot')
    const sup = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    return { call, claude, codex, dot, sup }
  }
  const savedPng = () => ({ path: expect.stringMatching(new RegExp(`^${join(root, 'attachments')}/[0-9a-f-]{36}\\.png$`)), mediaType: 'image/png' })
  /** The saved images on disk now. */
  const savedFiles = () => (existsSync(join(root, 'attachments')) ? readdirSync(join(root, 'attachments')) : [])
  /** Starts a session in the test folder, as the board's composer does. */
  const start = (call: ReturnType<typeof setup>['call'], over: Record<string, unknown> = {}) =>
    call('orbit:sessions:start', { ...VALID(root), text: 'Go', ...over }) as Promise<{ id: string }>

  it('runs:setFast changes an Orbit run\'s speed and refuses a bad run or value', async () => {
    const { call } = setup()
    const run = await start(call)
    await call('orbit:runs:setFast', run.id, true)
    expect(getRun(db, run.id)?.fast).toBe(true)
    await expect(call('orbit:runs:setFast', run.id, 'yes')).rejects.toThrow('Invalid fast mode')
    await expect(call('orbit:runs:setFast', '', true)).rejects.toThrow('Invalid run')
    await expect(call('orbit:runs:setFast', 'missing', true)).rejects.toThrow('Unknown run missing')
  })

  it("runs:setModel switches an Orbit run's model within its provider and refuses a bad run, value or provider", async () => {
    const { call } = setup()
    const run = await start(call, { effort: 'high', fast: true })
    await call('orbit:runs:setModel', run.id, 'claude-sonnet-5-5')
    expect(getRun(db, run.id)).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'high', fast: false })
    await expect(call('orbit:runs:setModel', run.id, 7)).rejects.toThrow('Invalid model')
    await expect(call('orbit:runs:setModel', run.id, '')).rejects.toThrow('Invalid model')
    await expect(call('orbit:runs:setModel', run.id, 'gpt-6.2-sol')).rejects.toThrow('gpt-6.2-sol is not a claude model')
    await expect(call('orbit:runs:setModel', '', 'claude-haiku-5-5')).rejects.toThrow('Invalid run')
    await expect(call('orbit:runs:setModel', 'missing', 'claude-haiku-5-5')).rejects.toThrow('Unknown run missing')
    expect(getRun(db, run.id)?.model).toBe('claude-sonnet-5-5')
  })

  it("runs:setEffort changes an Orbit run's effort and refuses a bad run or value; sessions:start refuses an effort its model does not take", async () => {
    const { call, claude } = setup()
    const run = await start(call, { effort: 'high' })
    await call('orbit:runs:setEffort', run.id, 'xhigh')
    expect(getRun(db, run.id)?.effort).toBe('xhigh')
    await expect(call('orbit:runs:setEffort', run.id, 3)).rejects.toThrow('Invalid effort')
    await expect(call('orbit:runs:setEffort', run.id, '')).rejects.toThrow('Invalid effort')
    await expect(call('orbit:runs:setEffort', run.id, 'ultra')).rejects.toThrow('Unknown effort ultra for claude-opus-5-5')
    await expect(call('orbit:runs:setEffort', '', 'low')).rejects.toThrow('Invalid run')
    await expect(call('orbit:runs:setEffort', 'missing', 'low')).rejects.toThrow('Unknown run missing')
    expect(getRun(db, run.id)?.effort).toBe('xhigh')

    const starts = claude.callsOf('start').length
    await expect(start(call, { effort: 'ultra' })).rejects.toThrow('Unknown effort ultra for claude-opus-5-5')
    await expect(start(call, { effort: 5 })).rejects.toThrow('Invalid effort')
    expect(claude.callsOf('start')).toHaveLength(starts)
    expect(savedFiles()).toEqual([])
  })

  it('sessions:start and runs:continue check the images, save them, and pass them on; an image-only message is allowed', async () => {
    const { call, claude } = setup()
    await expect(start(call, { text: ' ' })).rejects.toThrow(EMPTY_MESSAGE)
    await expect(start(call, { fast: undefined })).rejects.toThrow('Invalid fast mode')
    await expect(start(call, { fast: 'yes' })).rejects.toThrow('Invalid fast mode')
    await expect(start(call, { images: [{ mediaType: 'bmp', data: 'AAAA' }] })).rejects.toThrow(UNREADABLE_FILE)
    expect(claude.calls).toEqual([])
    const run = await start(call, { text: '', images: [png] })
    expect(claude.callsOf('start')[0]!.images).toEqual([savedPng()])
    expect(readFileSync(claude.callsOf('start')[0]!.images![0]!.path).toString('base64')).toBe(png.data)
    await expect(call('orbit:runs:continue', run.id, '', [])).rejects.toThrow(EMPTY_MESSAGE)
    await expect(call('orbit:runs:continue', run.id, 'x', 'not a list')).rejects.toThrow('Attachments must be a list')
    await call('orbit:runs:continue', run.id, '', [png])
    expect(claude.callsOf('send').map((c) => [c.text, c.images])).toEqual([['', [savedPng()]]])
  })

  it('a run start or continue refused before the run records it leaves no saved image; a refusal after the record keeps it', async () => {
    const { call, codex } = setup()
    await expect(start(call, { folder: join(root, 'missing'), images: [png] })).rejects.toThrow(/Folder not found/)
    await expect(call('orbit:runs:continue', 'nope', 'Go', [png])).rejects.toThrow('Unknown run nope')
    expect(savedFiles()).toEqual([])
    // The Codex app holds the thread: the run recorded the message, so its image stays with that record.
    const run = await start(call, { provider: 'codex', model: 'gpt-6.2-sol', text: 'Start' })
    codex.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(getRun(db, run.id)?.status).toBe('idle'))
    codex.sendError = new WriterHeldError('already has an active writer')
    await expect(call('orbit:runs:continue', run.id, 'Look', [png])).rejects.toThrow('already has an active writer')
    expect(savedFiles()).toHaveLength(1)
    expect(listEventsForRun(db, run.id).filter((e) => e.type === 'message' && e.role === 'user').at(-1)).toMatchObject({ text: 'Look', images: [savedPng()] })
  })

  it("a dot send that failed after the run recorded the message keeps its image, and the log says it was not sent", async () => {
    const { call, dot } = setup()
    const { createRun, setNativeRef } = await import('../../src/main/store/runs')
    const run = createRun(db, { instruction: 'Hi', provider: 'dot', model: 'dot', effort: null, permissionProfile: 'auto', folder: '' })
    setNativeRef(db, run.id, 'room-pip')
    db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(run.id)
    dot.sendError = new Error('POST messages: HTTP 503')
    await expect(call('orbit:runs:continue', run.id, 'Look', [png])).rejects.toThrow('HTTP 503')
    expect(listEventsForRun(db, run.id).slice(-2)).toMatchObject([{ type: 'message', text: 'Look', images: [savedPng()] }, { type: 'delivery.uncertain', text: 'Look' }])
    expect(savedFiles()).toHaveLength(1)
    // And through a reply.
    await expect(call('orbit:sessions:reply', { type: 'run', id: run.id }, 'Again', [png])).rejects.toThrow('HTTP 503')
    expect(savedFiles()).toHaveLength(2)
  })

  it("a Stop's refusal after the run recorded the message keeps its image, for Send again (C4)", async () => {
    const { call, claude, sup } = setup()
    const run = await start(call, { text: 'Start' })
    claude.emit(run.id, { type: 'turn.completed' })
    await vi.waitFor(() => expect(getRun(db, run.id)?.status).toBe('idle'))
    await claude.stop(run.id)
    // Stop comes while the session is resumed for the message: the run recorded it, then refused it.
    claude.beforeResume = () => sup.interrupt(run.id)
    await expect(call('orbit:runs:continue', run.id, 'Look', [png])).rejects.toThrow(STOP_UNDER_WAY)
    expect(listEventsForRun(db, run.id).filter((e) => e.type === 'message' && e.role === 'user').at(-1)).toMatchObject({ text: 'Look', images: [savedPng()] })
    expect(savedFiles()).toHaveLength(1)
    // And through a reply.
    claude.beforeResume = () => sup.interrupt(run.id)
    await expect(call('orbit:sessions:reply', { type: 'run', id: run.id }, 'Again', [png])).rejects.toThrow(STOP_UNDER_WAY)
    expect(savedFiles()).toHaveLength(2)
  })

  it('sessions:start and sessions:reply take images', async () => {
    const { call, claude } = setup()
    await expect(call('orbit:sessions:start', VALID(root))).rejects.toThrow(EMPTY_MESSAGE)
    const run = (await call('orbit:sessions:start', { ...VALID(root), images: [png] })) as { id: string }
    expect(claude.callsOf('start')[0]!.images![0]!).toEqual(savedPng())
    await expect(call('orbit:sessions:reply', { type: 'run', id: run.id }, 'Look', [{ ...png, data: 'not base64!' }])).rejects.toThrow(
      'An attached file could not be read',
    )
    expect(await call('orbit:sessions:reply', { type: 'run', id: run.id }, 'Look', [png])).toEqual({ type: 'run', id: run.id })
    expect(claude.callsOf('send').map((c) => [c.text, c.images])).toEqual([['Look', [savedPng()]]])
    expect(handlers.has('orbit:attachments:read')).toBe(false)
  })

  it('a reply refused before anything is saved, or before anything recorded it, leaves no saved image', async () => {
    const { call } = setup()
    // Unknown session, and an outside session whose reply is blocked: refused before the message is accepted.
    await expect(call('orbit:sessions:reply', { type: 'run', id: 'nope' }, 'Look', [png])).rejects.toThrow('Unknown run nope')
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const blocked = upsertExternalSession(db, { provider: 'codex', nativeRef: '019a0000-0000-7000-8000-0000000000f1', folder: root, title: null, firstMessage: 'x', lastActivityAt: Date.now() })
    await expect(call('orbit:sessions:reply', { type: 'outside', id: blocked.id }, 'Look', [png])).rejects.toThrow("Orbit cannot read this session's record")
    expect(savedFiles()).toEqual([])
    // A run that never started has no session to continue: refused by the supervisor after the images were saved.
    const run = (await call('orbit:sessions:start', { ...VALID(root), text: 'Go' })) as { id: string }
    db.prepare("UPDATE runs SET status = 'failed', native_ref = NULL WHERE id = ?").run(run.id)
    await expect(call('orbit:sessions:reply', { type: 'run', id: run.id }, 'Look', [png])).rejects.toThrow('no native session to resume')
    expect(savedFiles()).toEqual([])
  })
})

describe('orbit:openPrivacySettings', () => {
  it('opens Files and Folders in System Settings and takes no URL from the renderer', async () => {
    const { shell } = await import('electron')
    const openExternal = vi.mocked(shell.openExternal)
    openExternal.mockClear()
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
    await handlers.get('orbit:openPrivacySettings')!(renderer.event, 'https://example.com', 'x-apple.systempreferences:anything')
    expect(openExternal.mock.calls).toEqual([['x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders']])
  })
})

describe('orbit:revealLink', () => {
  it('shows the real file a link names selected in Finder, and says why when there is none', async () => {
    const { shell } = await import('electron')
    const showItemInFolder = vi.mocked(shell.showItemInFolder)
    showItemInFolder.mockClear()
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
    mkdirSync(join(root, 'out'))
    writeFileSync(join(root, 'out', 'chart.png'), 'png')
    await handlers.get('orbit:revealLink')!(renderer.event, 'out/chart.png', root)
    expect(showItemInFolder.mock.calls).toEqual([[join(realpathSync(root), 'out', 'chart.png')]])
    await expect(handlers.get('orbit:revealLink')!(renderer.event, 'out/gone.png', root)).rejects.toThrow(`No file at ${join(root, 'out', 'gone.png')}`)
    await expect(handlers.get('orbit:revealLink')!(renderer.event, 'out/chart.png', null)).rejects.toThrow('Orbit cannot tell which file out/chart.png is')
    expect(showItemInFolder).toHaveBeenCalledTimes(1)
  })
})

describe('registerUpdateIpc', () => {
  const empty = { ready: null, downloading: null, failed: null }
  const staged = { ready: '0.2.0', downloading: null, failed: null }
  type WindowUpdater = Pick<Updater, 'state' | 'checkNow' | 'install'>

  it('keeps version and state immediate while actions wait for startup and the packaged updater', async () => {
    const startup = deferred()
    const loading = deferred<WindowUpdater>()
    const load = vi.fn(() => loading.promise)
    const onError = vi.fn()
    const access = createUpdateAccess(startup.promise, load, onError)
    registerUpdateIpc('0.1.18', access)

    const invoke = (channel: string) => handlers.get('orbit:update:' + channel)!(renderer.event)
    const checked = invoke('check')
    const installed = invoke('install')
    expect(invoke('version')).toBe('0.1.18')
    expect(invoke('state')).toEqual(empty)
    expect(load).not.toHaveBeenCalled()

    startup.resolve()
    await startup.promise
    expect(load).toHaveBeenCalledOnce()
    expect(invoke('state')).toEqual(empty)

    const checkNow = vi.fn(async () => staged)
    const install = vi.fn()
    loading.resolve({ state: () => staged, checkNow, install })
    await expect(checked).resolves.toEqual(staged)
    await installed
    expect(checkNow).toHaveBeenCalledOnce()
    expect(install).toHaveBeenCalledOnce()
    expect(invoke('state')).toEqual(staged)
    expect(onError).not.toHaveBeenCalled()
  })

  it('has nothing downloaded and refuses to check or install immediately on an unsupported build', async () => {
    const startup = deferred()
    registerUpdateIpc('0.1.18', createUpdateAccess<WindowUpdater>(startup.promise, undefined, vi.fn()))
    expect(handlers.get('orbit:update:version')!(renderer.event)).toBe('0.1.18')
    expect(handlers.get('orbit:update:state')!(renderer.event)).toEqual(empty)
    await expect(handlers.get('orbit:update:check')!(renderer.event)).rejects.toThrow('Updates are off in this copy of Orbit')
    await expect(handlers.get('orbit:update:install')!(renderer.event)).rejects.toThrow('Updates are off in this copy of Orbit')
  })

  it('reports an updater load failure and settles waiting actions', async () => {
    const failure = new Error('Updater failed to load')
    const onError = vi.fn()
    registerUpdateIpc('0.1.18', createUpdateAccess<WindowUpdater>(Promise.resolve(), async () => { throw failure }, onError))
    await expect(handlers.get('orbit:update:check')!(renderer.event)).rejects.toThrow('Updates are off in this copy of Orbit')
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure)
    expect(handlers.get('orbit:update:state')!(renderer.event)).toEqual(empty)
  })
})

describe('registerNotificationsIpc', () => {
  it('lists the notifications, marks them read through the store, and gives the release history when asked', async () => {
    const { Notifications, FIRST_SEEN_VERSION_KEY } = await import('../../src/main/notifications')
    const { setSetting } = await import('../../src/main/store/settings')
    const history = { releases: [{ version: '0.1.2', date: '2026-12-10', notes: ['A bell'] }], error: null }
    const read = vi.fn(() => history)
    const changed = vi.fn()
    setSetting(db, FIRST_SEEN_VERSION_KEY, '0.1.1')
    registerNotificationsIpc(new Notifications(db, '0.1.2', read, { onChange: changed }), read)
    expect(read).not.toHaveBeenCalled()
    expect(await handlers.get('orbit:notifications:list')!(renderer.event)).toMatchObject([{ id: 'release:0.1.2', title: "What's new in Orbit 0.1.2", notes: ['A bell'], read: false }])
    await handlers.get('orbit:notifications:markAllRead')!(renderer.event, { sessions: null, update: null })
    expect(changed).toHaveBeenCalledTimes(1)
    expect(await handlers.get('orbit:notifications:list')!(renderer.event)).toMatchObject([{ id: 'release:0.1.2', read: true }])
    expect(await handlers.get('orbit:releaseNotes:list')!(renderer.event)).toEqual(history)
  })

  it("marks the sessions' notifications read up to the newest the bell listed, and none for anything but a whole number", async () => {
    const { Notifications } = await import('../../src/main/notifications')
    const store = new Notifications(db, '0.1.0', () => ({ releases: null, error: null }))
    registerNotificationsIpc(store, () => ({ releases: null, error: null }))
    const notice = (title: string) => ({ title, body: '', session: 'A session', link: 'orbit://session/claude/abc' })
    store.addSessionNotice(notice('first'), 1_000)
    store.addSessionNotice(notice('second'), 2_000)
    const unread = async () => ((await handlers.get('orbit:notifications:list')!(renderer.event)) as { title: string; read: boolean }[]).filter((n) => !n.read).map((n) => n.title)
    for (const bad of [{ sessions: '2' }, { sessions: 2.5 }, {}, 2, undefined, null])
      await handlers.get('orbit:notifications:markAllRead')!(renderer.event, bad)
    expect(await unread()).toEqual(['second', 'first'])
    await handlers.get('orbit:notifications:markAllRead')!(renderer.event, { sessions: 1, update: null })
    expect(await unread()).toEqual(['second'])
  })

  it('a failed write rejects markAllRead, so the bell can say so, and tells no change', async () => {
    const { Notifications, FIRST_SEEN_VERSION_KEY, LAST_READ_VERSION_KEY } = await import('../../src/main/notifications')
    const { setSetting } = await import('../../src/main/store/settings')
    const history = { releases: [{ version: '0.1.2', date: '2026-12-10', notes: ['A bell'] }], error: null }
    const changed = vi.fn()
    setSetting(db, FIRST_SEEN_VERSION_KEY, '0.1.1')
    registerNotificationsIpc(new Notifications(db, '0.1.2', () => history, { onChange: changed }), () => history)
    db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON settings WHEN NEW.key = '${LAST_READ_VERSION_KEY}' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`)
    // ipcMain.handle turns a handler's throw into the invoke's rejection.
    await expect(Promise.resolve().then(() => handlers.get('orbit:notifications:markAllRead')!(renderer.event, { sessions: null, update: null }))).rejects.toThrow('disk I/O error')
    expect(changed).not.toHaveBeenCalled()
    expect(await handlers.get('orbit:notifications:list')!(renderer.event)).toMatchObject([{ id: 'release:0.1.2', read: false }])
  })
})

describe('held reply channel', () => {
  it('orbit:sessions:retryHeld sends again the failed held reply of the session the view shows (B2)', async () => {
    const { upsertExternalSession } = await import('../../src/main/store/external')
    const { HeldReplies } = await import('../../src/main/sessions')
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const held = new HeldReplies(() => {}, { checkMs: 60_000 })
    const retry = vi.spyOn(held, 'retry').mockImplementation(() => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, held })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    const { id } = upsertExternalSession(db, { provider: 'claude', nativeRef: '00000000-0000-4000-8000-0000000000f7', folder: root, title: null, firstMessage: 'x', lastActivityAt: Date.now() })
    await call('orbit:sessions:retryHeld', { type: 'outside', id })
    expect(retry).toHaveBeenCalledWith(id)
    await expect(call('orbit:sessions:retryHeld', { type: 'run' })).rejects.toThrow('Invalid session')
    held.dispose()
  })
})

describe('command channel', () => {
  it('orbit:commands:list validates the target', async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const compact = { name: 'compact', description: 'Compact the conversation', source: 'builtin' as const }
    const list = vi.fn(async () => ({ commands: [compact], heldElsewhere: false }))
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, commands: { list, call: vi.fn(async () => null) } })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    for (const bad of [{}, null, 'run-1', { runId: '' }, { provider: 'claude', folder: 42 }, { provider: 'claude', folder: 'relative/path' }, { provider: 'nope', folder: root }]) {
      await expect(call('orbit:commands:list', bad)).rejects.toThrow('Invalid command target')
    }
    await expect(call('orbit:commands:list', { session: { type: 'run' } })).rejects.toThrow('Invalid session')
    expect(list).not.toHaveBeenCalled()

    expect(await call('orbit:commands:list', { runId: 'run-1', extra: true })).toEqual({ commands: [compact], heldElsewhere: false })
    await call('orbit:commands:list', { session: { type: 'outside', id: 'o-1' } })
    await call('orbit:commands:list', { provider: 'codex', folder: root }, true)
    expect(list.mock.calls).toEqual([
      [{ runId: 'run-1' }, false],
      [{ session: { type: 'outside', id: 'o-1' } }, false],
      [{ provider: 'codex', folder: root }, true],
    ])
  })
})

describe('file channel', () => {
  it("orbit:files:list lists the target folder's files and rejects an invalid target", async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    const folder = join(root, 'project')
    mkdirSync(join(folder, 'src'), { recursive: true })
    writeFileSync(join(folder, 'README.md'), 'readme')
    writeFileSync(join(folder, 'src', 'main.ts'), 'main')
    expect(await call('orbit:files:list', { provider: 'claude', folder })).toEqual({ files: ['README.md', 'src/main.ts'], truncated: false })
    // A new Scratch session's folder is made when it starts: nothing to list, and the scratch root is neither read nor made.
    expect(await call('orbit:files:list', { provider: 'claude', folder: 'scratch' })).toEqual({ files: [], truncated: false })
    expect(existsSync(join(root, 'scratch'))).toBe(false)
    for (const bad of [{}, null, { provider: 'claude', folder: 'relative/path' }, { provider: 'nope', folder }]) {
      await expect(call('orbit:files:list', bad)).rejects.toThrow('Invalid command target')
    }
    await expect(call('orbit:files:list', { provider: 'claude', folder: join(root, 'gone') })).rejects.toThrow('is not there')
  })

  it('orbit:files:list adds the extra folders of a run and of a new session, as absolute paths', async () => {
    // Extra folders sit beside the data root, as in a real install: one inside it is Orbit's own.
    process.env['ORBIT_HOME'] = join(root, 'orbit-data')
    const claude = new FakeAdapter('claude')
    const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    const work = join(root, 'work')
    const extra = join(root, 'notes')
    mkdirSync(work)
    mkdirSync(extra)
    writeFileSync(join(work, 'main.ts'), 'main')
    writeFileSync(join(extra, 'todo.md'), 'todo')
    const both = { files: ['main.ts', join(realpathSync(extra), 'todo.md')], truncated: false, roots: [realpathSync(extra)] }
    // A new session lists its form's extras; a malformed list is no target.
    expect(await call('orbit:files:list', { provider: 'claude', folder: work }, [realpathSync(extra)])).toEqual(both)
    await expect(call('orbit:files:list', { provider: 'claude', folder: work }, ['relative'])).rejects.toThrow('Invalid command target')
    await expect(call('orbit:files:list', { provider: 'claude', folder: work }, 'notes')).rejects.toThrow('Invalid command target')
    // A new Scratch session has no files yet, only its extras'.
    expect(await call('orbit:files:list', { provider: 'claude', folder: 'scratch' }, [realpathSync(extra)])).toEqual({ files: [join(realpathSync(extra), 'todo.md')], truncated: false, roots: [realpathSync(extra)] })
    expect(await call('orbit:files:list', { provider: 'claude', folder: 'scratch' })).toEqual({ files: [], truncated: false })
    // A run lists the extras it saved.
    const start = { provider: 'claude', model: 'claude-opus-5-5', effort: null, fast: false, folder: work, permissionProfile: 'auto', text: 'Placeholder task', extraFolders: [extra] }
    const run = (await call('orbit:sessions:start', start)) as { id: string }
    expect(await call('orbit:files:list', { runId: run.id })).toEqual(both)
  })

  it("orbit:files:list never reads a new session's extras Start would refuse, nor more than a session takes", async () => {
    // Extra folders sit beside the data root, as in a real install: one inside it is Orbit's own.
    process.env['ORBIT_HOME'] = join(root, 'orbit-data')
    registerIpc(db, new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}), NO_JOBS, { agents: AGENTS })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    const work = join(root, 'work')
    const extra = join(root, 'notes')
    const secret = join(root, 'repo', '.git')
    mkdirSync(work)
    mkdirSync(extra)
    mkdirSync(secret, { recursive: true })
    writeFileSync(join(extra, 'todo.md'), 'todo')
    writeFileSync(join(secret, 'config'), 'secret')
    writeFileSync(join(work, 'main.ts'), 'main')
    // A protected folder, one inside the main folder and the filesystem root are left out; the others are listed.
    const listed = (await call('orbit:files:list', { provider: 'claude', folder: work }, [realpathSync(secret), join(realpathSync(work), 'sub'), '/', realpathSync(extra)])) as { files: string[]; roots?: string[] }
    expect(listed.files).toEqual(['main.ts', join(realpathSync(extra), 'todo.md')])
    expect(listed.roots).toEqual([join(realpathSync(work), 'sub'), realpathSync(extra)])
    const many = Array.from({ length: 9 }, (_, i) => join(root, `f${i}`))
    await expect(call('orbit:files:list', { provider: 'claude', folder: work }, many)).rejects.toThrow(/at most 8/)
  })
})

describe('site collection channel', () => {
  it('checks every argument of a change before it reaches the sites hub', async () => {
    const sup = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const changeTitle = vi.fn(async () => ({}))
    const changeAddress = vi.fn(async () => ({}))
    const hub = { changeTitle, changeAddress } as unknown as NonNullable<ReturnType<NonNullable<IpcOptions['sites']>>>
    registerIpc(db, sup, NO_JOBS, { agents: AGENTS, sites: () => hub })
    const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
    await call('orbit:sites:changeTitle', 'mcp:claude:acme:', 's1', 'New title', 'mcp-server:acme:')
    expect(changeTitle).toHaveBeenCalledWith('mcp:claude:acme:', 's1', 'New title', 'mcp-server:acme:')
    await call('orbit:sites:changeAddress', 'mcp:claude:acme:', 's1', 'new-name', true, 'mcp-server:acme:')
    expect(changeAddress).toHaveBeenCalledWith('mcp:claude:acme:', 's1', 'new-name', true, 'mcp-server:acme:')
    await expect(call('orbit:sites:changeAddress', 'mcp:claude:acme:', 's1', 'new-name', 'yes')).rejects.toThrow('Invalid confirm')
    await expect(call('orbit:sites:changeTitle', 'mcp:claude:acme:', 's1', '')).rejects.toThrow('Invalid title')
    await expect(call('orbit:sites:changeTitle', 'mcp:claude:acme:', 's1', 'New title')).rejects.toThrow('Invalid site server')
    await expect(call('orbit:sites:changeTitle', 'x'.repeat(513), 's1', 'ok')).rejects.toThrow('Invalid collection')
    await expect(call('orbit:sites:changeTitle', 'mcp:claude:acme:', 42, 'ok')).rejects.toThrow('Invalid site id')
    await expect(call('orbit:sites:changeAddress', 'mcp:claude:acme:', 's1', 'n'.repeat(513), true)).rejects.toThrow('Invalid address name')
    expect(changeTitle).toHaveBeenCalledTimes(1)
    expect(changeAddress).toHaveBeenCalledTimes(1)
  })
})

describe('remote control channels', () => {
  const sup = () => new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
  const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))

  it('accepts only known actions for Mobile', async () => {
    const act = vi.fn(async () => {})
    const controller = () => ({ status: () => ({ state: 'off' as const, revision: 3 }), act })
    registerIpc(db, sup(), NO_JOBS, { agents: AGENTS, mobile: controller })
    const event = renderer.event
    const status = handlers.get('orbit:mobile:status')!
    const action = handlers.get('orbit:mobile:act')!
    expect(await status(event)).toEqual({ state: 'off', revision: 3 })
    await expect(action(event, 'approve', 3)).rejects.toThrow('Invalid mobile action')
    await expect(action(event, 'revoke', '3')).rejects.toThrow('Invalid mobile action')
    await action(event, 'pair', 3)
    expect(act.mock.calls).toEqual([['pair', 3]])
  })

  it('answers each provider from the service, and refuses a provider without a phone connection', async () => {
    const status = vi.fn((p: string) => (p === 'claude' ? { state: 'on' as const } : { state: 'in-use' as const }))
    const devices = vi.fn(async () => ({ paired: 1 }))
    const pair = vi.fn(async () => ({ code: 'ABCD-1234', expiresAt: '2026-12-07T20:00:00.000Z' }))
    registerIpc(db, sup(), NO_JOBS, { agents: AGENTS, remoteControl: { status, devices, pair } })
    expect(await call('orbit:remoteControl:status', 'claude')).toEqual({ state: 'on' })
    expect(await call('orbit:remoteControl:status', 'codex')).toEqual({ state: 'in-use' })
    expect(await call('orbit:remoteControl:devices')).toEqual({ paired: 1 })
    expect(await call('orbit:remoteControl:pair')).toEqual({ code: 'ABCD-1234', expiresAt: '2026-12-07T20:00:00.000Z' })
    await expect(call('orbit:remoteControl:status', 'gemini')).rejects.toThrow('Invalid provider')
    await expect(call('orbit:remoteControl:status', 42)).rejects.toThrow('Invalid provider')
    expect(status).toHaveBeenCalledTimes(2)
  })

  it('without the service every provider is off, Codex has no phones, and pairing says why it cannot', async () => {
    registerIpc(db, sup(), NO_JOBS, { agents: AGENTS })
    expect(await call('orbit:remoteControl:status', 'codex')).toEqual({ state: 'off' })
    expect(await call('orbit:remoteControl:devices')).toBeNull()
    await expect(call('orbit:remoteControl:pair')).rejects.toThrow('Codex is not available, so there is no phone to pair.')
  })
})

describe('openrouter channels', () => {
  const sup = () => new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
  const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
  const usage = { label: 'Orbit', total: 4, daily: 1, weekly: 2, monthly: 3, limit: null, remaining: null }

  it('answers status, refresh, save and removal from the service, the key passed through as given', async () => {
    const service = {
      status: vi.fn(async () => ({ source: 'shell' as const, usage: null, error: null })),
      refresh: vi.fn(async () => ({ source: 'shell' as const, usage, error: null })),
      saveKey: vi.fn(async () => ({ source: 'keychain' as const, usage, error: null })),
      removeKey: vi.fn(async () => ({ source: null, usage: null, error: null })),
    }
    registerIpc(db, sup(), NO_JOBS, { agents: AGENTS, openrouter: service })
    expect(await call('orbit:openrouter:status')).toEqual({ source: 'shell', usage: null, error: null })
    expect(await call('orbit:openrouter:refresh')).toEqual({ source: 'shell', usage, error: null })
    expect(await call('orbit:openrouter:saveKey', 'sk-or-v1-0123456789abcdef')).toEqual({ source: 'keychain', usage, error: null })
    expect(service.saveKey).toHaveBeenCalledWith('sk-or-v1-0123456789abcdef')
    expect(await call('orbit:openrouter:removeKey')).toEqual({ source: null, usage: null, error: null })
    expect(service.removeKey).toHaveBeenCalledTimes(1)
  })

  it('refuses a key that is not text before the service sees it, never echoing it', async () => {
    const saveKey = vi.fn()
    registerIpc(db, sup(), NO_JOBS, {
      agents: AGENTS,
      openrouter: { status: vi.fn(), refresh: vi.fn(), saveKey, removeKey: vi.fn() },
    })
    for (const bad of [undefined, null, 42, { key: 'sk-or-v1-0123456789abcdef' }]) {
      const err = (await call('orbit:openrouter:saveKey', bad).catch((e: Error) => e)) as Error
      expect(err.message).toBe('Invalid OpenRouter key')
    }
    expect(saveKey).not.toHaveBeenCalled()
  })

  it('refuses text far longer than any key (over 1000 characters) before the service sees it', async () => {
    const saveKey = vi.fn(async () => ({ source: 'keychain' as const, usage: null, error: null }))
    registerIpc(db, sup(), NO_JOBS, {
      agents: AGENTS,
      openrouter: { status: vi.fn(), refresh: vi.fn(), saveKey, removeKey: vi.fn() },
    })
    const long = `sk-or-v1-${'a'.repeat(1001 - 'sk-or-v1-'.length)}`
    expect(long).toHaveLength(1001)
    const err = (await call('orbit:openrouter:saveKey', long).catch((e: Error) => e)) as Error
    expect(err.message).toBe('Invalid OpenRouter key')
    expect(saveKey).not.toHaveBeenCalled()
    // 1000 characters is still passed on for the service to judge.
    await call('orbit:openrouter:saveKey', long.slice(0, 1000))
    expect(saveKey).toHaveBeenCalledWith(long.slice(0, 1000))
  })

  it('without the service OpenRouter has no key, and a key cannot be saved', async () => {
    registerIpc(db, sup(), NO_JOBS, { agents: AGENTS })
    expect(await call('orbit:openrouter:status')).toEqual({ source: null, usage: null, error: null })
    expect(await call('orbit:openrouter:refresh')).toEqual({ source: null, usage: null, error: null })
    expect(await call('orbit:openrouter:removeKey')).toEqual({ source: null, usage: null, error: null })
    await expect(call('orbit:openrouter:saveKey', 'sk-or-v1-0123456789abcdef')).rejects.toThrow('OpenRouter is not available in this launch')
  })
})

describe('shifts channels', () => {
  const sup = () => new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
  const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
  const item = { task: 'Fix the export rows', folder: '/tmp/project', model: null, effort: null, check: 'pnpm test', sourceRunId: null, groupId: 'night' }
  const fakeShifts = () => {
    const runner = {
      start: vi.fn((groupId: string) => ({ id: `run-of-${groupId}` }) as never),
      stop: vi.fn(async () => {}),
    }
    return { runner, changed: vi.fn() }
  }
  const state = async () => (await call('orbit:shifts:state')) as import('../../src/shared/shifts').ShiftsState

  it('adds a copy of an item\'s known fields only, trimmed, and tells the page and the board', async () => {
    const shifts = fakeShifts()
    registerIpc(db, sup(), NO_JOBS, { agents: AGENTS, shifts })
    const added = (await call('orbit:shifts:add', { ...item, task: '  Fix the export rows\n', check: ' pnpm test ', extra: 'dropped' })) as { id: string }
    expect(shifts.changed).toHaveBeenCalledTimes(1)
    const read = await state()
    expect(read.groups[0]).toMatchObject({ id: 'night', items: [{ id: added.id, task: 'Fix the export rows', folder: '/tmp/project', check: 'pnpm test', model: null }] })
    expect(read.groups[0]!.items[0]).not.toHaveProperty('extra')
  })

  it('measures a task once trimmed: the longest one, with a prompt box\'s spaces around it, is taken', async () => {
    registerIpc(db, sup(), NO_JOBS, { agents: AGENTS, shifts: fakeShifts() })
    const longest = 'x'.repeat(8000)
    await call('orbit:shifts:add', { ...item, task: `  ${longest}\n` })
    expect((await state()).groups[0]!.items.map((i) => i.task)).toEqual([longest])
  })

  it('refuses an item that is not valid, saying why, and saves nothing', async () => {
    const shifts = fakeShifts()
    registerIpc(db, sup(), NO_JOBS, { agents: AGENTS, shifts })
    const refused: [unknown, string][] = [
      [{ ...item, folder: 'relative/project' }, 'Choose a folder'],
      [{ ...item, folder: null }, 'Choose a folder'],
      [{ ...item, task: '   ' }, 'Say what to do'],
      [{ ...item, check: 'pnpm test\nrm -rf /' }, 'The check is one command line'],
      [{ ...item, check: 'pnpm test\r' }, 'The check is one command line'],
      [{ ...item, task: 'x'.repeat(8001) }, 'A shift item takes at most 8,000 characters'],
      [{ ...item, task: 42 }, 'Invalid task'],
      [{ ...item, check: 'x'.repeat(2001) }, 'Invalid check'],
      [{ ...item, model: '' }, 'Invalid model'],
      [{ ...item, effort: 'x'.repeat(201) }, 'Invalid effort'],
      [{ ...item, sourceRunId: '' }, 'Invalid source session'],
      [{ ...item, groupId: 'g'.repeat(101) }, 'Invalid group'],
      [{ ...item, groupId: 7 }, 'Invalid group'],
      [{ ...item, sourceRunId: 'no-such-run' }, 'The session it was added from is gone'],
      [{ ...item, groupId: 'no-such-group' }, 'That group is gone'],
      [{ ...item, delegation: 'bogus' }, 'Invalid delegation strategy'],
      [null, 'Invalid shift item'],
    ]
    for (const [bad, why] of refused) await expect(call('orbit:shifts:add', bad)).rejects.toThrow(why)
    expect(shifts.changed).not.toHaveBeenCalled()
    expect((await state()).groups[0]!.items).toEqual([])
    expect((await state()).queued).toEqual([])
  })

  it('takes an item from the thread it was added from', async () => {
    const { createRun } = await import('../../src/main/store/runs')
    const source = createRun(db, { instruction: 'x', provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: '/tmp/project' })
    registerIpc(db, sup(), NO_JOBS, { agents: AGENTS, shifts: fakeShifts() })
    await call('orbit:shifts:add', { ...item, sourceRunId: source.id, groupId: null })
    expect((await state()).queued).toMatchObject([{ task: 'Fix the export rows', groupId: null }])
  })

  it('edits, moves, groups, renames and removes items through the store, telling the page after each', async () => {
    const shifts = fakeShifts()
    registerIpc(db, sup(), NO_JOBS, { agents: AGENTS, shifts })
    const a = (await call('orbit:shifts:add', item)) as { id: string }
    const b = (await call('orbit:shifts:add', { ...item, task: 'Second', groupId: null })) as { id: string }
    shifts.changed.mockClear()

    await call('orbit:shifts:update', a.id, { task: ' Fix it all ', check: '', model: 'gpt-6.1-terra', extra: 'dropped' })
    expect((await state()).groups[0]!.items[0]).toMatchObject({ task: 'Fix it all', check: '', model: 'gpt-6.1-terra', folder: '/tmp/project' })
    await expect(call('orbit:shifts:update', a.id, { check: 'a\nb' })).rejects.toThrow('The check is one command line')
    await expect(call('orbit:shifts:update', a.id, { folder: 'here' })).rejects.toThrow('Choose a folder')

    const group = (await call('orbit:shifts:group', ' Exports ', [a.id, b.id])) as { id: string; name: string }
    expect(group.name).toBe('Exports')
    await call('orbit:shifts:rename', group.id, 'Exports and imports')
    expect((await state()).groups.map((g) => [g.name, g.items.map((i) => i.id)])).toEqual([
      ['Night shift', []],
      ['Exports and imports', [a.id, b.id]],
    ])
    await call('orbit:shifts:move', b.id, null)
    expect((await state()).queued.map((i) => i.id)).toEqual([b.id])
    await call('orbit:shifts:remove', b.id)
    expect((await state()).queued).toEqual([])
    expect(shifts.changed).toHaveBeenCalledTimes(5)

    await expect(call('orbit:shifts:group', '  ', [a.id])).rejects.toThrow('Name the group')
    await expect(call('orbit:shifts:group', 'x'.repeat(81), [a.id])).rejects.toThrow('A group name is at most 80 characters')
    await expect(call('orbit:shifts:group', 'G', 'not-a-list')).rejects.toThrow('Invalid item ids')
    await expect(call('orbit:shifts:rename', 'night', 'Day shift')).rejects.toThrow('Night shift keeps its name')
    await expect(call('orbit:shifts:move', 42, null)).rejects.toThrow('Invalid shift id')
    expect(shifts.changed).toHaveBeenCalledTimes(5)
  })

  it('starts and stops runs through the runner, and reads a run by its id', async () => {
    const shifts = fakeShifts()
    registerIpc(db, sup(), NO_JOBS, { agents: AGENTS, shifts })
    expect(await call('orbit:shifts:start', 'night')).toEqual({ id: 'run-of-night' })
    await call('orbit:shifts:stop', 'r1')
    expect(shifts.runner.start).toHaveBeenCalledWith('night')
    expect(shifts.runner.stop).toHaveBeenCalledWith('r1')
    await expect(call('orbit:shifts:start', '')).rejects.toThrow('Invalid shift id')
    await expect(call('orbit:shifts:stop', 7)).rejects.toThrow('Invalid shift id')
    expect(await call('orbit:shifts:run', 'no-such-run')).toBeNull()
    const { createRun } = await import('../../src/main/store/shifts')
    await call('orbit:shifts:add', item)
    const run = createRun(db, 'night', null)
    expect(await call('orbit:shifts:run', run.id)).toMatchObject({ id: run.id, name: 'Night shift', items: [{ task: 'Fix the export rows', phase: 'waiting', check: null }] })
  })

  it('without a runner, groups still read and edit, and nothing starts', async () => {
    const sent: unknown[] = []
    recordChange = (event) => sent.push(event)
    try {
      registerIpc(db, sup(), NO_JOBS, { agents: AGENTS })
      await call('orbit:shifts:add', item)
      expect((await state()).groups[0]!.items.map((i) => i.task)).toEqual(['Fix the export rows'])
      expect(sent).toEqual([{ kind: 'shifts' }])
      await expect(call('orbit:shifts:start', 'night')).rejects.toThrow('Shifts are not available in this launch')
      await expect(call('orbit:shifts:stop', 'r1')).rejects.toThrow('Shifts are not available in this launch')
    } finally {
      recordChange = undefined
    }
  })
})

describe('dot channels', () => {
  const sup = () => new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
  const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))

  it('answers status and a fresh look from the dot service', async () => {
    const status = vi.fn(() => ({ state: 'ready' as const, name: 'Pip', roomId: 'room-1', live: true }))
    const refresh = vi.fn(async () => ({ state: 'error' as const, error: 'tbo/primary answered 500' }))
    registerIpc(db, sup(), NO_JOBS, { agents: AGENTS, dot: { status, refresh } })
    expect(await call('orbit:dot:status')).toEqual({ state: 'ready', name: 'Pip', roomId: 'room-1', live: true })
    expect(await call('orbit:dot:refresh')).toEqual({ state: 'error', error: 'tbo/primary answered 500' })
    expect(status).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('without the service the dot reads as off', async () => {
    registerIpc(db, sup(), NO_JOBS, { agents: AGENTS })
    expect(await call('orbit:dot:status')).toEqual({ state: 'off' })
    expect(await call('orbit:dot:refresh')).toEqual({ state: 'off' })
  })
})

describe('onBroadcast', () => {
  it('hears every change main broadcasts until removed, and one listener that throws stops no other', () => {
    const heard: string[] = []
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const offThrow = onBroadcast(() => {
      throw new Error('listener broke')
    })
    const off = onBroadcast((e) => heard.push(e.kind))
    broadcast({ kind: 'outside' })
    broadcast({ kind: 'sessions' })
    off()
    offThrow()
    broadcast({ kind: 'dot' })
    expect(heard).toEqual(['outside', 'sessions'])
    expect(errors).toHaveBeenCalledWith('[orbit] a change listener failed: listener broke')
    errors.mockRestore()
  })
})
