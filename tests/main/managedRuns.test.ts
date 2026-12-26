// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { managedEditorUpdates, type ManagedEditorScope } from '../../src/main/agents/editorUpdates'
import { upsertExternalSession } from '../../src/main/store/external'
import * as runsStore from '../../src/main/store/runs'
import type { ChangeEvent } from '../../src/shared/types'
import { HOUSEKEEPING_MODELS } from '../../src/main/housekeeping/types'
import { hasManagedReview } from '../../src/main/managedRequests'
import { slackScreen } from '../../src/main/managedSlack'
import { calendarPlan } from '../../src/shared/calendarAgent'
import { CALENDAR_ACCOUNT, CALENDAR_KEY, HOURLY, calendarFolder, isCalendarPlan } from '../../src/main/agents/calendar'
import { ManagedRuns, projectFolder } from '../../src/main/managedRuns'
import { setPinned } from '../../src/main/store/board'
import { sessionPlacement } from '../../src/shared/outside'
import { boardRows } from '../../src/main/outside/file'
import { PortableAgents } from '../../src/main/portableAgents'
import type { ProviderAdapter } from '../../src/main/providers/types'
import { FakeAdapter } from '../../src/main/providers/fake'
import { promptText } from '../../src/main/providers/claude/history'
import { replyToSession, startSession } from '../../src/main/sessions'
import { createRun, getRun, listEventsForRun, openDeliveryMessage, setNativeRef, setRunEffort, setRunExtraFolders, setRunStopping } from '../../src/main/store/runs'
import { macOSBlocks } from '../../src/main/folderGrant'
import { sessionCapabilities } from '../../src/main/sessionTools/capabilities'
import { ManagedAgentConversation } from '../../src/main/sessionTools/managedAgents'
import { openDb, transaction } from '../../src/main/store/db'
import { getSetting, setSetting } from '../../src/main/store/settings'
import { RunSupervisor } from '../../src/main/supervisor'
import { markTurnsRead, recordWait, upsertOutsideTurns } from '../../src/main/store/agentTurns'
import { addRecordUsage, costOfSession } from '../../src/main/store/costs'
import { setScan } from '../../src/main/store/scans'
import { NO_TOKENS } from '../../src/main/cost/types'
import type { ManagedConfig } from '../../src/shared/managedRuns'
import { DEFAULT_MODEL, GEMINI_FASTEST, MODELS_SHOWN_KEY, setDiscovered } from '../../src/shared/models'
import { REVIEWER, type AgentPlan } from '../../src/shared/portableAgents'
import templates from '../../src/renderer/agents/templates.json'

const PLAN: AgentPlan = {
  schemaVersion: 2, name: 'Upstream release watcher',
  instructions: 'Check official release notes for changes relevant to this project. Review previous checks to avoid duplicates.',
}
const MORNING_BRIEF: AgentPlan = {
  schemaVersion: 2, name: 'Morning brief',
  instructions: 'Summarize the synthetic release notes in this conversation. Compare with the last completed check when available.',
}
const MODEL = DEFAULT_MODEL.claude.model
const CODEX_MODEL = DEFAULT_MODEL.codex.model
const local = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime()
let root: string
let agents: PortableAgents
let db: ReturnType<typeof openDb>
let supervisor: RunSupervisor
let provider: FakeAdapter
let codex: FakeAdapter
let managed: ManagedRuns
let config: ManagedConfig
let clock: number
let providerAvailable: boolean
let quitting: boolean
const sessions = () => ({
  db, supervisor, sources: [], home: root, folderChecks: macOSBlocks(),
  providerShown: () => providerAvailable, live: { holderNow: async () => false as const },
  log: vi.fn(),
})
const onChange = vi.fn()
const service = () => new ManagedRuns(agents, sessions(), onChange, () => quitting, () => clock)

const onManagedTurn = vi.fn()
function openEngine() {
  onManagedTurn.mockClear()
  onChange.mockClear()
  db = openDb(join(root, 'orbit.db'))
  provider = new FakeAdapter('claude')
  codex = new FakeAdapter('codex')
  supervisor = new RunSupervisor(db, { claude: provider, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, {}, {
    onManagedTurn: (id, runId, turn) => {
      onManagedTurn(id, runId)
      managed.turnSettled(id, runId, turn)
    },
  })
  managed = service()
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-managed-')))
  vi.stubEnv('ORBIT_HOME', join(root, 'orbit-data'))
  const folder = join(root, 'work')
  mkdirSync(folder)
  agents = new PortableAgents(() => root)
  config = { provider: 'claude', model: MODEL, folder, time: '09:15' }
  clock = local(18, 8)
  providerAvailable = true
  quitting = false
  openEngine()
})

afterEach(() => {
  vi.unstubAllEnvs()
  managed.dispose()
  db.close()
  rmSync(root, { recursive: true, force: true })
  setDiscovered({})
})

function approve(enabled = false, plan = PLAN) {
  const draft = agents.save(plan)
  managed.configure(draft, null, config)
  if (enabled) managed.schedule(draft, managed.state(draft).binding!.token, true)
  return draft
}
const token = (draft: ReturnType<typeof approve>) => managed.state(draft).binding!.token

function placement(id: string, pinned = false) {
  const [row] = boardRows(db, [], { only: 'runs', runIds: [id] })
  return sessionPlacement(row, Date.now(), pinned)
}

it('keeps auto-done local to the agent across restart and schedule edits without changing its next run', async () => {
  const draft = approve(true)
  const before = managed.state(draft)
  expect(before.binding?.autoDone).toBe(false)
  const old = token(draft)
  expect(() => managed.setAutoDone(draft, old, 'yes')).toThrow(/Invalid/)
  managed.setAutoDone(draft, old, true)
  expect(onChange).toHaveBeenLastCalledWith({ kind: 'managed-preference', agentId: draft.id })
  expect(() => managed.setAutoDone(draft, old, false)).toThrow(/changed/)
  expect(managed.state(draft)).toMatchObject({ nextAt: before.nextAt, binding: { enabled: true, approved: true, autoDone: true } })
  managed.configure(draft, token(draft), { ...config, time: '10:00' }, projectFolder(config.folder), true)
  managed.dispose()
  db.close()
  openEngine()
  expect(managed.state(draft).binding?.autoDone).toBe(true)
  expect(managed.state(approve(false, MORNING_BRIEF)).binding?.autoDone).toBe(false)
  clock = local(18, 10)
  await managed.tick()
  const id = managed.state(draft).runId!
  expect(placement(id)?.column).toBe('working')
  expect(provider.callsOf('start')[0].firstMessage).toContain('“Run complete.” on its own line')
  provider.emit(id, { type: 'message', role: 'assistant', text: 'Updated\nRun complete.', final: true })
  provider.emit(id, { type: 'turn.completed' })
  expect(placement(id)).toMatchObject({ column: 'previous', done: true, unseen: false })
  expect(placement(id, true)).toMatchObject({ column: 'recent', done: true })
  expect(managed.state(draft).history[0]?.outcome).toBe('completed')
  runsStore.setWaitsOnYou(db, id, true)
  expect(placement(id)).toMatchObject({ column: 'needs_you', done: false })
  runsStore.setRunDone(db, id, true)
  expect(placement(id)?.done).toBe(true)
})

it('leaves reports and personal follow-ups visible, and exposes managed failures', async () => {
  const draft = approve()
  const answer = (id: string) => {
    provider.emit(id, { type: 'message', role: 'assistant', text: 'Report\nRun complete.', final: true })
    provider.emit(id, { type: 'turn.completed' })
  }
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  answer(id)
  expect(placement(id)).toMatchObject({ column: 'recent', done: false })
  managed.setAutoDone(draft, token(draft), true)
  await managed.runNow(draft, token(draft))
  answer(id)
  expect(placement(id)?.done).toBe(true)
  await supervisor.continueRun(id, { text: 'Explain the change', images: [] })
  expect(placement(id)?.column).toBe('working')
  answer(id)
  expect(placement(id)).toMatchObject({ column: 'recent', done: false })
  await managed.runNow(draft, token(draft))
  answer(id)
  expect(placement(id)?.done).toBe(false)
  await managed.runNow(draft, token(draft))
  provider.emit(id, { type: 'run.failed', message: 'Temporarily unavailable' })
  expect(placement(id)?.column).toBe('recent')
  await managed.runNow(draft, token(draft))
  answer(id)
  expect(placement(id)?.done).toBe(false)
  runsStore.markOutputSeen(db, id)
  await managed.runNow(draft, token(draft))
  answer(id)
  expect(placement(id)?.done).toBe(true)
  await managed.runNow(draft, token(draft))
  provider.emit(id, { type: 'run.failed', message: 'Unavailable' })
  expect(placement(id)).toMatchObject({ column: 'recent', done: false })
  runsStore.setRunDone(db, id, true)
  expect(placement(id)?.column).toBe('previous')
})

it.each(['pin', 'question', 'interrupt', 'steer'] as const)('keeps managed work visible after a %s', async reason => {
  const draft = approve()
  managed.setAutoDone(draft, token(draft), true)
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  if (reason === 'pin') setPinned(db, boardRows(db, [], { only: 'runs', runIds: [id] })[0].cardKey, true)
  if (reason === 'steer') runsStore.appendEvent(db, id, { type: 'message', role: 'user', text: 'Explain', steer: true, final: true })
  provider.emit(id, { type: 'message', role: 'assistant', text: reason === 'question' ? 'Can you approve this? I am blocked until then.' : 'Updated\nRun complete.', final: true })
  provider.emit(id, { type: 'turn.completed', ...(reason === 'interrupt' && { interrupted: true }) })
  expect(placement(id)).toMatchObject({ column: 'recent', done: false })
})

it('does not hide an unanswered approval on a successful managed turn', async () => {
  const draft = approve()
  managed.setAutoDone(draft, token(draft), true)
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  provider.emit(id, { type: 'request.opened', kind: 'approval', providerRequestId: 'check', prompt: 'Continue?' })
  provider.emit(id, { type: 'message', role: 'assistant', text: 'Updated\nRun complete.', final: true })
  provider.emit(id, { type: 'turn.completed' })
  expect(placement(id)).toMatchObject({ column: 'needs_you', reason: 'approval', done: false })
})

it('excludes Copilot from managed settings and automatic dispatch', async () => {
  const copilot = { provider: 'copilot' as const, model: 'copilot-default' }
  const draft = approve(true)
  expect(managed.state(draft).models.map(model => model.provider)).not.toContain('copilot')
  expect(() => managed.configure(agents.save(PLAN), null, { ...config, ...copilot })).toThrow(/available model/)
  await expect(managed.enableCalendar(copilot)).rejects.toThrow(/supports managed agents/)
  await expect(managed.investigate(draft, 'missing-attempt', copilot)).rejects.toThrow(/supports managed agents/)

  const approved = token(draft)
  db.prepare("UPDATE managed_runs SET binding = json_set(binding, '$.provider', ?, '$.model', ?) WHERE agent_id = ?")
    .run(copilot.provider, copilot.model, draft.id)
  clock = local(18, 9, 16)
  await managed.tick()
  await expect(managed.runNow(draft, approved)).rejects.toThrow(/available model/)
  expect(db.prepare('SELECT count(*) AS count FROM managed_attempts').get()).toEqual({ count: 0 })
})

it('keeps an outstanding check through a model edit but starts a changed schedule from approval', () => {
  const draft = approve(true)
  clock = local(18, 10)
  const updated = { ...config, provider: 'codex' as const, model: CODEX_MODEL }
  managed.configure(draft, token(draft), updated, projectFolder(config.folder), true)
  expect(managed.state(draft).nextAt).toBe(local(18, 9, 15))
  managed.configure(draft, token(draft), { ...updated, time: '09:30' }, projectFolder(config.folder), true)
  expect(managed.state(draft).nextAt).toBe(local(19, 9, 30))
})

it('claims today once across concurrent ticks and restart, then continues in the same parent at the next local slot', async () => {
  const draft = approve(true, MORNING_BRIEF)
  db.prepare("UPDATE managed_runs SET binding = json_remove(binding, '$.cadence') WHERE agent_id = ?").run(draft.id)
  expect(managed.state(draft).nextAt).toBe(local(18, 9, 15))
  await managed.tick()
  expect(provider.calls).toEqual([])
  // Several missed dates, but only the current date can catch up.
  clock = local(21, 16)
  await Promise.all([managed.tick(), managed.tick()])
  const id = managed.state(draft).runId!
  expect(provider.callsOf('start')).toHaveLength(1)
  expect(provider.callsOf('start')[0]).toMatchObject({
    cfg: { runId: id, folder: config.folder, model: MODEL, permissionProfile: 'auto' },
    firstMessage: expect.stringContaining(MORNING_BRIEF.instructions),
  })
  expect(getRun(db, id)?.effort).toBeNull()
  expect(provider.callsOf('start')[0]?.cfg.effort).toBeUndefined()
  expect(provider.callsOf('start')[0]?.firstMessage).toContain(`scheduled daily check set for 09:15 (${Intl.DateTimeFormat().resolvedOptions().timeZone})`)
  expect(provider.callsOf('start')[0]?.firstMessage).toContain('starts a new managed session')
  expect(provider.callsOf('start')[0]?.firstMessage).toContain('report a fresh baseline')
  expect(provider.callsOf('start')[0]?.firstMessage).toContain('{"id":"managed-history"}')
  provider.emit(id, { type: 'turn.completed' })
  const child = await startSession(sessions(), {
    provider: 'claude', model: MODEL, folder: config.folder, permissionProfile: 'auto', fast: false, text: 'Inspect the relevant release',
    parent: { ref: { type: 'run', id }, fork: false },
  })
  expect(managed.state(draft).busy).toBe(true)
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/busy/)
  provider.emit(child.id, { type: 'turn.completed' })
  managed.dispose()
  db.close()
  openEngine()
  await managed.tick()
  expect(provider.calls).toEqual([])
  // Clock rollback never replays a claimed local date.
  clock = local(20, 14)
  await managed.tick()
  expect(provider.calls).toEqual([])
  expect(managed.state(draft).nextAt).toBe(local(22, 9, 15))
  clock = local(22, 9, 15)
  await managed.tick()
  expect(managed.state(draft).runId).toBe(id)
  expect(provider.callsOf('start')).toEqual([])
  expect(provider.callsOf('resume')[0]?.cfg.nativeRef).toBe(getRun(db, id)?.nativeRef)
  expect(provider.callsOf('resume')[0]?.cfg.effort).toBeUndefined()
  expect(provider.callsOf('send')).toEqual([expect.objectContaining({ runId: id, text: expect.stringContaining(MORNING_BRIEF.instructions) })])
  expect(provider.callsOf('send')[0]?.text).toContain('scheduled daily check')
  expect(provider.callsOf('send')[0]?.text).toContain('continues the same managed session. Compare with the last comparable completed check')
  expect(provider.callsOf('send')[0]?.text).toContain('{"id":"managed-history"}')
  expect(provider.callsOf('send')[0]?.text).not.toContain('report a fresh baseline')
  provider.emit(id, { type: 'turn.completed' })
  await managed.runNow(draft, token(draft))
  expect(provider.callsOf('send')[1]?.text).toContain('started manually with Run now')
  expect(provider.callsOf('send')[1]?.text).toContain('continues the same managed session')
  expect(provider.callsOf('send')[1]?.text).toContain('{"id":"managed-history"}')
  expect(agents.history(draft.id)).toEqual([draft])
  expect(db.prepare('SELECT parent_ref FROM runs WHERE id = ?').get(child.id)?.parent_ref).toContain(getRun(db, id)!.nativeRef)
  expect(listEventsForRun(db, id).filter((e) => e.type === 'message' && e.role === 'user')).toHaveLength(3)
})

it('uses native history for a template-based morning brief after detach and approved model and folder changes', async () => {
  const template = templates.find(({ name }) => name === 'Project change briefing')!
  const instructions = 'Sources and scope: Synthetic morning release notes.\n\n' + template.instructions
  const draft = agents.save({ ...MORNING_BRIEF, instructions })
  expect(managed.state(draft)).toMatchObject({ binding: null, runId: null, history: [] })
  managed.configure(draft, null, config)
  await managed.runNow(draft, token(draft))
  const original = managed.state(draft).runId!
  expect(provider.callsOf('start')[0]?.firstMessage).toContain(instructions)
  expect(provider.callsOf('start')[0]?.firstMessage).toContain('{"id":"managed-history"}')
  provider.emit(original, { type: 'turn.completed' })

  managed.resetSession(draft, token(draft))
  await managed.runNow(draft, token(draft))
  const detached = managed.state(draft).runId!
  expect(detached).not.toBe(original)
  expect(provider.callsOf('start')[1]?.firstMessage).toContain('report a fresh baseline')
  provider.emit(detached, { type: 'turn.completed' })

  const folder = join(root, 'second-project')
  mkdirSync(folder)
  managed.configure(draft, token(draft), { ...config, folder, provider: 'codex', model: CODEX_MODEL })
  await managed.runNow(draft, token(draft))
  const moved = managed.state(draft).runId!
  expect(codex.callsOf('start')[0]).toMatchObject({
    cfg: { folder, runId: moved, model: CODEX_MODEL },
    firstMessage: expect.stringContaining('report a fresh baseline'),
  })
  expect(codex.callsOf('start')[0]?.firstMessage).toContain('{"id":"managed-history"}')
  expect(managed.state(draft).history.map(({ runId }) => runId)).toEqual([moved, detached, original])
  expect(agents.history(draft.id)).toEqual([draft])
})

it('gives managed starts connector guidance without repeating it or probing on continuations', async () => {
  const snapshot = vi.fn()
  Object.assign(provider, { connectorSnapshot: snapshot })
  const instructions = 'Read the fixture release board and summarize new items privately.'
  const draft = approve(true, { ...PLAN, instructions })
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  provider.emit(id, { type: 'turn.completed' })
  clock = local(18, 9, 15)
  await managed.tick()

  const first = provider.callsOf('start')[0]!.firstMessage
  const next = provider.callsOf('send')[0]!.text
  expect(first).toContain('For connector-dependent work, verify the required operation, account and scope with your own provider before use.')
  expect(first).toContain('An unverified Orbit hint alone is inconclusive.')
  expect(first).toContain('If access is missing, unverified or refused, leave that part of the task undone and report the blocker.')
  expect(next).not.toContain('For connector-dependent work')
  for (const text of [first, next]) {
    expect(text).toContain('Stop and ask here if approval is needed.')
    expect(text).toContain(instructions)
  }
  expect(listEventsForRun(db, id).filter((event) => event.type === 'message' && event.role === 'user'))
    .toEqual([expect.objectContaining({ text: first }), expect.objectContaining({ text: next })])
  expect(snapshot).not.toHaveBeenCalled()
})

it('keeps managed launch origin on the Home row after restart, reset and archive', async () => {
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  provider.emit(id, { type: 'turn.completed' })
  const ordinary = await startSession(sessions(), {
    provider: 'claude', model: MODEL, folder: config.folder, permissionProfile: 'auto', fast: false,
    text: `Orbit Managed check for “${PLAN.name}”`,
  })
  const rows = (runIds?: string[]) => boardRows(db, [], { only: 'runs', runIds })
  expect(rows([id])).toEqual([expect.objectContaining({ id, startedByManagedAgent: true })])
  expect(rows([ordinary.id])[0]?.startedByManagedAgent).toBeUndefined()

  managed.resetSession(draft, token(draft))
  managed.archive(draft)
  managed.dispose()
  db.close()
  openEngine()

  expect(rows().filter(row => row.startedByManagedAgent).map(row => row.id)).toEqual([id])
  expect(rows([id])).toEqual([expect.objectContaining({ id, startedByManagedAgent: true })])
})

it('persists named effort across restarts and uses it for both the initial and reused session', async () => {
  const draft = agents.save(PLAN)
  const selected = { ...config, provider: 'codex', model: CODEX_MODEL, effort: 'high' }
  managed.configure(draft, null, selected)
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  expect(getRun(db, id)?.effort).toBe('high')
  expect(codex.callsOf('start')[0]?.cfg).toMatchObject({ runId: id, model: CODEX_MODEL, effort: 'high' })
  expect(() => managed.configure(draft, token(draft), { ...selected, effort: 'medium' })).toThrow(/busy/)
  codex.emit(id, { type: 'turn.completed' })

  managed.dispose()
  db.close()
  openEngine()
  expect(managed.state(draft).binding?.effort).toBe('high')
  managed.configure(draft, token(draft), { ...selected, time: '10:00' })
  managed.schedule(draft, token(draft), true)
  clock = local(18, 10)
  await managed.tick()
  expect(codex.callsOf('resume')[0]?.cfg).toMatchObject({ runId: id, model: CODEX_MODEL, effort: 'high' })
  expect(codex.callsOf('send')).toHaveLength(1)
  expect(managed.state(draft).runId).toBe(id)
  codex.emit(id, { type: 'turn.completed' })

  managed.configure(draft, token(draft), { ...selected, effort: 'medium' })
  expect(managed.state(draft)).toMatchObject({ runId: null, binding: { effort: 'medium', enabled: false } })
  await managed.runNow(draft, token(draft))
  expect(codex.callsOf('start')[0]?.cfg).toMatchObject({ model: CODEX_MODEL, effort: 'medium' })
  expect(managed.state(draft).runId).not.toBe(id)
})

it('rejects a configured effort when discovery removes it and accepts the default on a model with no efforts', async () => {
  const draft = agents.save(PLAN)
  const selected = { ...config, provider: 'codex', model: CODEX_MODEL, effort: 'high' }
  expect(() => managed.configure(draft, null, { ...selected, effort: 1 })).toThrow(/valid reasoning effort/)
  expect(() => managed.configure(draft, null, { ...selected, effort: 'unsupported' })).toThrow(/effort is unavailable/)
  managed.configure(draft, null, selected)
  const approved = token(draft)
  codex.checkModel = async () => {
    setDiscovered({ codex: [{ id: CODEX_MODEL, provider: 'codex', label: 'Fixture model', efforts: [] }] })
  }
  await expect(managed.runNow(draft, approved)).rejects.toThrow(/effort is unavailable/)
  expect(codex.callsOf('start')).toEqual([])
  expect(managed.state(draft)).toMatchObject({ binding: { effort: 'high' }, canRun: false })
  expect(() => managed.schedule(draft, approved, true)).toThrow(/effort is unavailable/)
  expect(() => managed.configure(draft, approved, selected)).toThrow(/effort is unavailable/)

  managed.configure(draft, approved, { ...selected, effort: null })
  await managed.runNow(draft, token(draft))
  expect(codex.callsOf('start')[0]?.cfg.effort).toBeUndefined()
  expect(managed.state(draft).binding?.effort).toBeNull()
})

it.each(['high', null])('withholds the first prompt when the newly created session drifts from approved effort %s', async (effort) => {
  const draft = agents.save(PLAN)
  managed.configure(draft, null, { ...config, provider: 'codex', model: CODEX_MODEL, effort })
  const start = codex.start.bind(codex)
  vi.spyOn(codex, 'start').mockImplementationOnce((cfg, message, signal) => {
    setRunEffort(db, cfg.runId, 'medium')
    return start(cfg, message, signal)
  })
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/session settings changed/)
  expect(codex.sessionsCreated).toBe(0)
  expect(managed.state(draft)).toMatchObject({ runId: null, binding: { effort }, lastAttempt: 'failed' })
})

it.each(['before launch', 'during resume'] as const)('refuses a reused session whose effort changes %s', async (when) => {
  const draft = agents.save(PLAN)
  managed.configure(draft, null, { ...config, provider: 'codex', model: CODEX_MODEL, effort: 'high' })
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  codex.emit(id, { type: 'turn.completed' })
  const changeEffort = () => setRunEffort(db, id, 'medium')
  if (when === 'during resume') codex.beforeResume = changeEffort
  else {
    changeEffort()
    expect(managed.state(draft)).toMatchObject({ canRun: false, error: expect.stringMatching(/session settings changed/) })
  }
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/session settings changed/)
  expect(codex.callsOf('send')).toEqual([])
  expect(managed.state(draft).binding?.effort).toBe('high')
})

it('keeps a legacy schedule on its existing session after the user picks an effort in the thread', async () => {
  const draft = approve(true)
  clock = local(18, 10)
  await managed.tick()
  const id = managed.state(draft).runId!
  provider.emit(id, { type: 'turn.completed' })
  await supervisor.setEffort(id, 'medium')
  expect(managed.state(draft)).toMatchObject({ runId: id, canRun: true, error: null })
  expect(managed.state(draft).binding).not.toHaveProperty('effort')

  clock = local(19, 10)
  await managed.tick()
  expect(provider.callsOf('resume')).toMatchObject([{ cfg: { runId: id, effort: 'medium' } }])
  expect(provider.callsOf('send')).toMatchObject([{ runId: id }])
  provider.emit(id, { type: 'turn.completed' })

  // Saving timing from the current UI records an explicit default, still without pinning the existing session's effort.
  managed.configure(draft, token(draft), { ...config, time: '10:00', effort: null })
  await managed.runNow(draft, token(draft))
  expect(provider.callsOf('resume')[1]?.cfg).toMatchObject({ runId: id, effort: 'medium' })
  expect(managed.state(draft)).toMatchObject({ runId: id, binding: { effort: null } })
})

it('stays inert on configuration and enabling after the daily time, and can pause and run manually', async () => {
  clock = local(18, 12)
  const draft = approve(true)
  await managed.tick()
  expect(provider.calls).toEqual([])
  expect(managed.state(draft).nextAt).toBe(local(19, 9, 15))
  const beforePause = token(draft)
  managed.schedule(draft, beforePause, false)
  await expect(managed.runNow(draft, beforePause)).rejects.toThrow(/settings or instructions changed/)
  clock = local(19, 10)
  await managed.tick()
  expect(provider.calls).toEqual([])
  await managed.runNow(draft, token(draft))
  expect(provider.callsOf('start')).toHaveLength(1)
  expect(managed.state(draft)).toMatchObject({ nextAt: null, busy: true, status: 'Working' })
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/busy/)
  expect(provider.callsOf('send')).toHaveLength(0)
})

it('claims before handoff, refuses concurrent manual work, and never retries failed scheduled handoffs on restart', async () => {
  const draft = approve(true)
  clock = local(18, 10)
  let fail!: (err: Error) => void
  let checking!: () => void
  const entered = new Promise<void>((resolve) => { checking = resolve })
  provider.checkModel = () => {
    checking()
    return new Promise<void>((_, reject) => { fail = reject })
  }
  const pending = managed.tick()
  await entered
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/already starting/)
  const restarted = service()
  expect(restarted.state(draft).error).toContain('closed before confirming')
  await restarted.tick()
  expect(provider.calls).toEqual([])
  fail(new Error('The provider cannot start this model'))
  await pending
  expect(restarted.state(draft).error).toBe('The provider cannot start this model')
  restarted.dispose()
  managed.dispose()
  db.close()
  openEngine()
  await managed.tick()
  expect(provider.calls).toEqual([])
})

it('keeps v1 and imported plans inert, including updated imports, and requires reapproval for saved revisions', async () => {
  const imported = agents.save(PLAN, undefined, true)
  const revision = agents.save({ ...PLAN, instructions: 'Inspect the report.' }, imported)
  expect(revision.imported).toBe(true)
  expect(() => managed.configure(revision, null, config)).toThrow(/reference only/)
  expect(() => managed.configure(agents.save(REVIEWER), null, config)).toThrow(/reference only/)
  const draft = approve(true)
  const oldToken = token(draft)
  const edited = agents.save({ ...PLAN, instructions: 'New criteria.' }, draft)
  managed.draftSaved(edited.id)
  expect(managed.listDetails([edited]).portfolio[edited.id]?.needsApproval).toBe(true)
  clock = local(18, 11)
  await managed.tick()
  await expect(managed.runNow(draft, oldToken)).rejects.toThrow(/agent changed/)
  await expect(managed.runNow(edited, oldToken)).rejects.toThrow(/approve the saved revision/)
  expect(provider.calls).toEqual([])
  managed.configure(edited, token(edited), config)
  expect(managed.listDetails([edited]).portfolio[edited.id]?.needsApproval).toBe(false)
  expect(managed.state(edited).binding).toMatchObject({ revision: edited.revision, enabled: false, approved: true })
  await managed.runNow(edited, token(edited))
  expect(provider.callsOf('start')[0]?.firstMessage).toContain('New criteria.')
})

it.each(['pause', 'archive', 'save'] as const)('rechecks the approval immediately before a prepared first send when the user chooses %s', async (action) => {
  const draft = approve(true)
  const oldToken = token(draft)
  const start = provider.start.bind(provider)
  vi.spyOn(provider, 'start').mockImplementationOnce((cfg, message, signal) => {
    if (action === 'pause') managed.schedule(draft, oldToken, false)
    if (action === 'archive') managed.archive(draft)
    if (action === 'save') managed.draftSaved(agents.save({ ...PLAN, instructions: 'Changed.' }, draft).id)
    return start(cfg, message, signal)
  })
  clock = local(18, 10)
  const delivery = managed.tick()
  expect(managed.busy).toBe(true)
  await delivery
  expect(managed.busy).toBe(false)
  expect(provider.sessionsCreated).toBe(0)
  const id = provider.callsOf('start')[0]!.cfg.runId
  expect(openDeliveryMessage(db, id)?.event.resend).toBe('none')
  if (action === 'archive') {
    expect(agents.list().drafts).toEqual([])
    expect(db.prepare("SELECT agent_id FROM managed_runs").all()).toEqual([])
  } else {
    expect(managed.state(agents.list().drafts[0]!).binding?.enabled).toBe(false)
  }
})

it('refuses missing providers, unavailable or unsafe sessions, and changed project paths', async () => {
  const draft = approve()
  providerAvailable = false
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/model is unavailable/)
  providerAvailable = true
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  provider.emit(id, { type: 'turn.completed' })
  const other = join(root, 'other')
  mkdirSync(other)
  setRunExtraFolders(db, id, [other])
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/unexpected permissions or folders/)
  setRunExtraFolders(db, id, [])
  const original = join(root, 'original')
  renameSync(config.folder, original)
  symlinkSync(other, config.folder)
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/project folder changed/)
  rmSync(config.folder)
  renameSync(original, config.folder)
  db.prepare("UPDATE runs SET permission_profile = 'full' WHERE id = ?").run(id)
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/unexpected permissions or folders/)
  db.prepare("UPDATE runs SET permission_profile = 'auto' WHERE id = ?").run(id)
  db.prepare('UPDATE runs SET native_ref = NULL WHERE id = ?').run(id)
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/session is unavailable/)
  expect(provider.callsOf('start')).toHaveLength(1)
  expect(provider.callsOf('send')).toHaveLength(0)
  managed.resetSession(draft, token(draft))
  await managed.runNow(draft, token(draft))
  expect(managed.state(draft).runId).not.toBe(id)
  expect(getRun(db, id)).not.toBeNull()
})

it('refuses unavailable or altered continuations at dispatch and keeps them out of normal replay', async () => {
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  provider.emit(id, { type: 'turn.completed' })
  provider.beforeResume = () => {
    db.prepare("UPDATE runs SET permission_profile = 'full' WHERE id = ?").run(id)
  }
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/unexpected permissions/)
  expect(provider.callsOf('send')).toHaveLength(0)
  expect(openDeliveryMessage(db, id)?.event.resend).toBe('none')
  expect(provider.callsOf('start')).toHaveLength(1)
})

it('does not send into a parent held in the terminal or a run awaiting approval', async () => {
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  provider.emit(id, { type: 'turn.completed' })
  const held = vi.spyOn(supervisor, 'terminalHolds').mockReturnValue(true)
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/open elsewhere/)
  held.mockRestore()
  provider.emit(id, { type: 'request.opened', kind: 'approval', providerRequestId: 'fixture-request', prompt: 'Authorize something' })
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/needs attention/)
  expect(provider.callsOf('send')).toHaveLength(0)
})

it('does no scheduled work during quit', async () => {
  const draft = approve(true)
  clock = local(18, 10)
  quitting = true
  await managed.tick()
  expect(managed.state(draft).lastAt).toBeNull()
  expect(provider.calls).toEqual([])
})

it('allows a pre-execution v2 draft to run only after explicit local approval', async () => {
  const draft = { id: randomUUID(), revision: 3, updatedAt: '2026-12-17T12:00:00.000Z', definition: PLAN }
  const dir = join(root, 'agents', draft.id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'definition.json'), JSON.stringify(draft), { mode: 0o600 })
  expect(agents.list().drafts).toEqual([draft])
  expect(managed.listDetails([draft]).localSchedules).toEqual({})
  expect(managed.state(draft)).toMatchObject({ canRun: false, binding: null })
  expect(() => managed.schedule(draft, null, true)).toThrow(/settings changed/)
  await expect(managed.runNow(draft, null)).rejects.toThrow(/approve the saved revision/)
  clock = local(18, 10)
  await managed.tick()
  expect(provider.calls).toEqual([])
  expect(db.prepare('SELECT agent_id FROM managed_runs').all()).toEqual([])
  managed.configure(draft, null, config)
  expect(managed.listDetails([draft]).localSchedules).toEqual({ [draft.id]: null })
  await managed.tick()
  expect(provider.calls).toEqual([])
  await managed.runNow(draft, token(draft))
  expect(provider.callsOf('start')[0]?.firstMessage).toContain('revision 3')
})

it('requires reapproval and a fresh parent if a path-only local binding is upgraded', async () => {
  const draft = approve(true)
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  provider.emit(id, { type: 'turn.completed' })
  // Simulate a local binding persisted before directory identity was saved.
  db.prepare("UPDATE managed_runs SET binding = json_remove(binding, '$.folderId') WHERE agent_id = ?").run(draft.id)
  expect(managed.state(draft)).toMatchObject({ binding: { approved: false, enabled: false }, canRun: false, runId: id })
  expect(managed.listDetails([draft]).localSchedules).toEqual({ [draft.id]: null })
  clock = local(18, 10)
  await managed.tick()
  expect(provider.callsOf('send')).toHaveLength(0)
  managed.configure(draft, token(draft), config)
  await managed.runNow(draft, token(draft))
  expect(managed.state(draft).runId).not.toBe(id)
})

it('refuses a different directory at the same path during handoff, pauses, and starts a fresh session after reapproval', async () => {
  const draft = approve(true)
  expect(managed.listDetails([draft]).localSchedules).toEqual({ [draft.id]: { time: '09:15', cadence: 'daily' } })
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  provider.emit(id, { type: 'turn.completed' })
  writeFileSync(join(config.folder, 'release-notes.txt'), 'A regular project edit preserves folder approval.')
  expect(managed.state(draft).binding?.approved).toBe(true)
  provider.beforeResume = () => {
    // Keep the original entry alive so the replacement must have a different identity.
    renameSync(config.folder, join(root, 'original'))
    mkdirSync(config.folder)
  }
  clock = local(18, 10)
  await managed.tick()
  expect(provider.callsOf('resume')).toHaveLength(1)
  expect(provider.callsOf('send')).toHaveLength(0)
  expect(managed.state(draft)).toMatchObject({ binding: { approved: false, enabled: false }, canRun: false, runId: id })
  expect(managed.listDetails([draft]).localSchedules).toEqual({ [draft.id]: null })
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/project folder changed/)
  expect(() => managed.schedule(draft, token(draft), true)).toThrow(/project folder changed/)
  managed.configure(draft, token(draft), config)
  await managed.runNow(draft, token(draft))
  expect(provider.callsOf('start')).toHaveLength(2)
  expect(managed.state(draft).runId).not.toBe(id)
  expect(getRun(db, id)).not.toBeNull()
})

it('can enable the schedule again after pause positively prevented a first prompt with a native parent already created', async () => {
  const draft = approve(true)
  let refusedRunId = ''
  vi.spyOn(provider, 'start').mockImplementationOnce(async (cfg, message) => {
    refusedRunId = cfg.runId
    message.beforeCreate?.()
    setNativeRef(db, cfg.runId, 'prepared-native-session')
    managed.schedule(draft, token(draft), false)
    message.beforeWrite?.()
    throw new Error('unexpected first dispatch')
  })
  clock = local(18, 10)
  await managed.tick()
  expect(refusedRunId).toBeTruthy()
  expect(getRun(db, refusedRunId)?.nativeRef).toBe('prepared-native-session')
  expect(openDeliveryMessage(db, refusedRunId)?.event.resend).toBe('none')
  expect(managed.state(draft)).toMatchObject({ runId: null, binding: { enabled: false } })
  managed.schedule(draft, token(draft), true)
  await managed.tick()
  expect(managed.state(draft).runId).toBeNull()
  clock = local(19, 9, 15)
  await managed.tick()
  expect(managed.state(draft).runId).toBeTruthy()
  expect(managed.state(draft).runId).not.toBe(refusedRunId)
  expect(provider.sessionsCreated).toBe(1)
})

it.each([false, true])('keeps the first parent attached on uncertain handoff (dispatch entered: %s)', async (dispatch) => {
  const draft = approve(true)
  const start = vi.spyOn(provider, 'start')
  const failure = new Error('Provider connection ended without confirming delivery')
  if (dispatch) provider.beforeStartResolves = () => { throw failure }
  else provider.startError = failure
  clock = local(18, 10)
  await managed.tick()
  const firstRun = start.mock.calls[0]![0].runId
  expect(managed.state(draft)).toMatchObject({ runId: firstRun, error: failure.message })
  clock = local(19, 10)
  await managed.tick()
  expect(managed.state(draft).runId).toBe(firstRun)
  expect(start).toHaveBeenCalledTimes(1)
  expect(provider.callsOf('send')).toHaveLength(0)
})

it('blocks a parent prompt at dispatch if a side session became active while its parent resumed', async () => {
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  provider.emit(id, { type: 'turn.completed' })
  const send = vi.spyOn(provider, 'send')
  provider.beforeResume = async () => {
    await startSession(sessions(), {
      provider: 'claude', model: MODEL, folder: config.folder, permissionProfile: 'auto', fast: false, text: 'Active side work',
      parent: { ref: { type: 'run', id }, fork: false },
    })
  }
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/side session is working/)
  expect(send).toHaveBeenCalledTimes(1)
  expect(provider.callsOf('send')).toHaveLength(0)
  expect(openDeliveryMessage(db, id)?.event.resend).toBe('none')
})

it('withholds a scheduled continuation archived during resume and keeps the original session', async () => {
  const draft = approve(true)
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  provider.emit(id, { type: 'turn.completed' })
  provider.beforeResume = async () => managed.archive(draft)
  clock = local(18, 10)
  await managed.tick()
  expect(provider.callsOf('send')).toHaveLength(0)
  expect(getRun(db, id)).not.toBeNull()
  expect(openDeliveryMessage(db, id)).toBeNull()
  expect(agents.list().drafts).toEqual([])
  expect(db.prepare('SELECT agent_id FROM managed_runs').all()).toEqual([])
})

it('can resume the same scheduled parent after pausing during continuation preparation', async () => {
  const draft = approve(true)
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  provider.emit(id, { type: 'turn.completed' })
  provider.beforeResume = async () => managed.schedule(draft, token(draft), false)
  clock = local(18, 10)
  await managed.tick()
  expect(managed.state(draft)).toMatchObject({ runId: id, binding: { enabled: false } })
  expect(provider.callsOf('send')).toHaveLength(0)
  expect(openDeliveryMessage(db, id)).toBeNull()
  provider.beforeResume = async () => {}
  managed.schedule(draft, token(draft), true)
  clock = local(19, 10)
  await managed.tick()
  expect(managed.state(draft).runId).toBe(id)
  expect(provider.callsOf('send')).toHaveLength(1)
})

it('rechecks directory identity before resuming the provider after asynchronous preparation', async () => {
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  provider.emit(id, { type: 'turn.completed' })
  const adapter: ProviderAdapter = provider
  const resume = vi.spyOn(adapter, 'resume')
  resume.mockImplementationOnce(async (_cfg, _signal, beforeResume) => {
    renameSync(config.folder, config.folder + '-previous')
    mkdirSync(config.folder)
    beforeResume?.()
    throw new Error('unexpected provider launch')
  })
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/project folder changed/)
  expect(provider.callsOf('send')).toHaveLength(0)
})

it('skips weekends on weekday schedules, with no catch-up for Friday on Saturday', async () => {
  const draft = agents.save(PLAN)
  managed.configure(draft, null, { ...config, cadence: 'weekdays' })
  managed.schedule(draft, token(draft), true)
  expect(managed.state(draft).nextAt).toBe(local(18, 9, 15)) // Friday
  clock = local(19, 12)
  await managed.tick()
  expect(provider.calls).toEqual([])
  expect(managed.state(draft).nextAt).toBe(local(21, 9, 15))
  clock = local(21, 12)
  await Promise.all([managed.tick(), managed.tick()])
  expect(provider.callsOf('start')).toHaveLength(1)
  expect(provider.callsOf('start')[0]?.firstMessage).toContain('scheduled weekday check')
})

function managedChat(folder = config.folder) {
  const run = createRun(db, {
    provider: 'claude', model: MODEL, effort: null, folder, permissionProfile: 'auto', nativeRef: randomUUID(),
    instruction: 'Discuss a managed agent', status: 'idle',
  })
  return run.id
}

it('discovers scoped plans and applies configure, enable, pause and run only through one-shot native requests', async () => {
  const caller = managedChat()
  const peer = managedChat()
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  const draft = agents.save(PLAN, undefined, false, caller)
  const ref = { id: draft.id, revision: draft.revision }
  const list = (run: string) => JSON.parse(chat.call(run, 'list', {}))
  const verify = () => JSON.parse(chat.call(caller, 'verify', ref))
  const request = (action: string, args = {}) => {
    chat.call(caller, 'request', { ...ref, bindingVersion: verify().bindingVersion, action, ...args })
    return chat.conversation(caller).request!.id
  }
  expect(list(caller)).toEqual([{ ...ref, name: PLAN.name }])
  expect(list(peer)).toEqual([])
  expect(chat.conversation(caller).drafts).toMatchObject([{ ...ref, definition: PLAN }])
  expect(JSON.parse(chat.call(caller, 'read', ref))).toMatchObject({ binding: null, instructions: PLAN.instructions })
  const { folder, ...settings } = config
  expect(() => request('configure', { ...settings, folder })).toThrow('Unexpected managed agent argument')
  const configure = request('configure', { ...settings, cadence: 'weekdays' })
  expect(verify()).toMatchObject({ binding: null, lastAttempt: null })
  expect(() => request('configure', settings)).toThrow(/already has a request/)
  await expect(chat.answer(peer, configure, true)).rejects.toThrow(/expired or was already answered/)
  await chat.answer(caller, configure, true)
  expect(verify()).toMatchObject({ binding: { ...config, cadence: 'weekdays', approved: true, enabled: false } })
  expect(list(peer)).toEqual([{ ...ref, name: PLAN.name }])
  await expect(chat.answer(caller, configure, true)).rejects.toThrow(/expired or was already answered/)
  await chat.answer(caller, request('enable'), true)
  expect(verify()).toMatchObject({ binding: { enabled: true }, nextAt: local(18, 9, 15) })
  await chat.answer(caller, request('pause'), false)
  expect(verify().binding.enabled).toBe(true)
  await chat.answer(caller, request('pause'), true)
  expect(verify()).toMatchObject({ binding: { enabled: false }, nextAt: null })
  expect(provider.calls).toEqual([])
  await chat.answer(caller, request('run_now'), true)
  expect(provider.callsOf('start')).toHaveLength(1)
  expect(verify()).toMatchObject({ lastAttempt: 'sent', runId: expect.any(String), status: 'Working' })
})

it('refuses cross-project access and proposals stale by binding, model availability, revision or folder replacement', async () => {
  const caller = managedChat()
  const otherFolder = join(root, 'other')
  mkdirSync(otherFolder)
  const outsider = managedChat(otherFolder)
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  const draft = approve()
  const ref = { id: draft.id, revision: draft.revision }
  expect(JSON.parse(chat.call(outsider, 'list', {}))).toEqual([])
  expect(() => chat.call(outsider, 'verify', ref)).toThrow(/unavailable in the session’s scope/)
  const propose = (action: string) => {
    chat.call(caller, 'request', { ...ref, action, bindingVersion: token(draft) })
    return chat.conversation(caller).request!.id
  }
  const enable = propose('enable')
  const oldVersion = token(draft)
  managed.configure(draft, oldVersion, { ...config, time: '10:00' })
  await expect(chat.answer(caller, enable, true)).rejects.toThrow(/settings changed/)
  expect(() => chat.call(caller, 'request', { ...ref, action: 'enable', bindingVersion: oldVersion })).toThrow(/settings changed/)
  const pending = propose('enable')
  providerAvailable = false
  await expect(chat.answer(caller, pending, true)).rejects.toThrow(/provider or model is unavailable/)
  providerAvailable = true
  const run = propose('run_now')
  renameSync(config.folder, join(root, 'previous'))
  mkdirSync(config.folder)
  await expect(chat.answer(caller, run, true)).rejects.toThrow(/project or agent changed/)
  expect(provider.calls).toEqual([])

  const sourced = agents.save(PLAN, undefined, false, caller)
  const { folder: _folder, ...settings } = config
  chat.call(caller, 'request', { id: sourced.id, revision: 1, action: 'configure', bindingVersion: null, ...settings })
  const stale = chat.conversation(caller).request!.id
  const edited = agents.save({ ...PLAN, instructions: 'Review the new release.' }, sourced)
  await expect(chat.answer(caller, stale, true)).rejects.toThrow(/agent changed/)
  expect(managed.state(edited).binding).toBeNull()
})

it('reviews and reads back requested effort, preserving it on approval and rejecting stale choices', async () => {
  const caller = managedChat()
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  const draft = agents.save(PLAN, undefined, false, caller)
  const ref = { id: draft.id, revision: draft.revision }
  const read = () => JSON.parse(chat.call(caller, 'read', ref))
  const propose = (action: string, args: Record<string, unknown> = {}) => {
    chat.call(caller, 'request', { ...ref, action, bindingVersion: read().bindingVersion, ...args })
    return chat.conversation(caller).request!
  }
  const settings = { provider: 'codex', model: CODEX_MODEL, time: null }
  expect(read().models).toContainEqual(expect.objectContaining({ id: CODEX_MODEL, efforts: expect.arrayContaining(['high']) }))
  expect(() => propose('configure', { ...settings, effort: 'unsupported' })).toThrow(/effort is unavailable/)
  const request = propose('configure', { ...settings, effort: 'high' })
  expect(request.config!.effort).toBe('high')
  expect(read().binding).toBeNull()
  setDiscovered({ codex: [{ id: CODEX_MODEL, provider: 'codex', label: 'Fixture model', efforts: ['medium'] }] })
  await expect(chat.answer(caller, request.id, true)).rejects.toThrow(/effort is unavailable/)
  expect(read().binding).toBeNull()

  setDiscovered({})
  await chat.answer(caller, propose('configure', { ...settings, effort: 'high' }).id, true)
  expect(read().binding.effort).toBe('high')
  expect(JSON.parse(chat.call(caller, 'verify', ref)).binding.effort).toBe('high')
  const approve = propose('approve')
  expect(approve.config!.effort).toBe('high')
  await chat.answer(caller, approve.id, true)
  const retime = propose('configure', { ...settings, time: '10:00' })
  expect(retime.config!.effort).toBe('high')
  await chat.answer(caller, retime.id, true)
  expect(read().binding).toMatchObject({ effort: 'high', time: '10:00' })
  await chat.answer(caller, propose('configure', { ...settings, effort: null }).id, true)
  expect(read().binding.effort).toBeNull()
})

it.each(['directory replacement', 'symlink retarget'])('rejects native approval after %s and allows a fresh review', (change) => {
  const draft = agents.save(PLAN)
  const other = join(root, 'other')
  mkdirSync(other)
  const folder = change === 'symlink retarget' ? join(root, 'shortcut') : config.folder
  if (change === 'symlink retarget') symlinkSync(config.folder, folder)
  const reviewed = projectFolder(folder)
  expect(reviewed.folder).toBe(config.folder)
  if (change === 'symlink retarget') {
    rmSync(folder)
    symlinkSync(other, folder)
  } else {
    renameSync(folder, join(root, 'original'))
    mkdirSync(folder)
  }
  const input = { ...config, folder }
  expect(() => managed.configure(draft, null, input, reviewed)).toThrow(/project folder changed/)
  expect(managed.state(draft).binding).toBeNull()
  managed.configure(draft, null, input, projectFolder(folder))
  expect(managed.state(draft).binding?.folder).toBe(realpathSync(folder))
})

it('keeps a review available if an in-flight interrupt is refused', async () => {
  const { caller, propose, view, answer } = proposals()
  const draft = approve()
  const result = propose(draft, 'enable')
  const review = view()!
  setRunStopping(db, caller, true)
  await expect(answer()).rejects.toThrow(/Wait for Stop/)
  expect(view()).toEqual(review)
  expect(managed.state(draft).binding?.enabled).toBe(false)
  setRunStopping(db, caller, false)
  await answer()
  await expect(result).resolves.toContain('applied')
  expect(managed.state(draft).binding?.enabled).toBe(true)
})

it.each(['stop', 'idle stop', 'complete'])('cancels an unanswered review on turn %s even if the tool stays connected', async (end) => {
  const run = await startSession(sessions(), {
    provider: 'claude', model: MODEL, folder: config.folder, permissionProfile: 'auto', fast: false, text: 'Review schedules',
  })
  if (end === 'idle stop') provider.emit(run.id, { type: 'turn.completed' })
  const draft = approve()
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  const result = chat.call(run.id, 'request', { id: draft.id, revision: draft.revision, action: 'enable', bindingVersion: token(draft) })
  const id = chat.conversation(run.id).request!.id
  if (end === 'complete') provider.emit(run.id, { type: 'turn.completed' })
  else await supervisor.interrupt(run.id)
  expect(hasManagedReview(db, run.id)).toBe(false)
  await expect(result).resolves.toContain('cancelled')
  await expect(chat.answer(run.id, id, true)).rejects.toThrow(/expired/)
  expect(managed.state(draft).binding?.enabled).toBe(false)
})

it('broadcasts idle request expiry and an old deadline cannot clear a replacement', async () => {
  vi.useFakeTimers()
  try {
    const caller = managedChat()
    const draft = approve()
    const changed = vi.fn()
    const chat = new ManagedAgentConversation(db, agents, managed, root, changed)
    const propose = () => {
      chat.call(caller, 'request', { id: draft.id, revision: draft.revision, action: 'enable', bindingVersion: token(draft) })
      return chat.conversation(caller).request!.id
    }
    const first = propose()
    vi.advanceTimersByTime(10 * 60_000)
    await chat.answer(caller, first, false)
    const replacement = propose()
    changed.mockClear()
    vi.advanceTimersByTime(20 * 60_000)
    expect(changed).not.toHaveBeenCalled()
    expect(chat.conversation(caller).request?.id).toBe(replacement)
    expect(hasManagedReview(db, caller)).toBe(true)
    vi.advanceTimersByTime(10 * 60_000)
    expect(changed).toHaveBeenCalledExactlyOnceWith(caller)
    expect(hasManagedReview(db, caller)).toBe(false)
    expect(chat.conversation(caller).request).toBeNull()
    await expect(chat.answer(caller, replacement, true)).rejects.toThrow(/expired or was already answered/)
    expect(managed.state(draft).binding?.enabled).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

it('runs on selected local dates, keeps the parent and child, and preserves per-attempt outcomes across restart', async () => {
  const draft = agents.save(PLAN)
  managed.configure(draft, null, { ...config, cadence: 'custom', days: [6, 1] }) // Saturday and Monday
  managed.schedule(draft, token(draft), true)
  expect(managed.state(draft)).toMatchObject({ nextAt: local(19, 9, 15), binding: { days: [1, 6] } })
  expect(managed.listDetails([draft]).localSchedules).toEqual({ [draft.id]: { time: '09:15', cadence: 'custom', days: [1, 6] } })
  clock = local(18, 12)
  await managed.tick()
  expect(provider.calls).toEqual([])

  clock = local(19, 11)
  await Promise.all([managed.tick(), managed.tick()])
  const id = managed.state(draft).runId!
  const first = managed.state(draft).history[0]!
  expect(first).toMatchObject({ at: clock, trigger: 'scheduled', outcome: 'handed_off', runId: id })
  const child = await startSession(sessions(), {
    provider: 'claude', model: MODEL, folder: config.folder, permissionProfile: 'auto', fast: false, text: 'Inspect a synthetic release',
    parent: { ref: { type: 'run', id }, fork: false },
  })
  provider.emit(child.id, { type: 'turn.completed' })
  expect(managed.state(draft).history[0]).toEqual(first)
  await supervisor.continueRun(id, { text: 'Child review is ready.', images: [] }) // A handoff into the same turn.
  provider.emit(id, { type: 'turn.completed' })
  const completed = { ...first, outcome: 'completed' }
  expect(managed.state(draft).history).toEqual([completed])

  managed.dispose()
  db.close()
  openEngine()
  await managed.tick()
  clock = local(20, 12)
  await managed.tick()
  expect(provider.calls).toEqual([])
  expect(managed.state(draft)).toMatchObject({ nextAt: local(21, 9, 15), history: [completed] })

  clock = local(21, 9, 15)
  await managed.tick()
  expect(provider.callsOf('start')).toHaveLength(0)
  expect(provider.callsOf('send')).toEqual([expect.objectContaining({ runId: id, text: expect.stringContaining('same managed session') })])
  expect(managed.state(draft).history).toEqual([
    expect.objectContaining({ at: clock, trigger: 'scheduled', outcome: 'handed_off', runId: id, sessionLink: first.sessionLink }),
    completed,
  ])
  await supervisor.interrupt(id)
  expect(managed.state(draft).history[0]?.outcome).toBe('interrupted')
  await supervisor.continueRun(id, { text: 'Separate conversation turn.', images: [] })
  provider.emit(id, { type: 'turn.completed' })
  expect(managed.state(draft).history.map((attempt) => attempt.outcome)).toEqual(['interrupted', 'completed'])
  expect(db.prepare('SELECT parent_ref FROM runs WHERE id = ?').get(child.id)?.parent_ref).toContain(getRun(db, id)!.nativeRef)
})

it('keeps a bounded history across reset, isolates MCP history by project and removes attempts with the binding', async () => {
  const draft = approve()
  const caller = managedChat()
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  const ref = { id: draft.id, revision: draft.revision }
  const discover = (id: string) => sessionCapabilities(db, caller, { id, alternatives: true }, ['orbit_capabilities', 'read_managed_agent'], {})
  const ids = ['managed-history', 'managed-schedule']
  const before = ids.map(discover)
  for (let n = 0; n < 12; n++) {
    await managed.runNow(draft, token(draft))
    provider.emit(managed.state(draft).runId!, { type: 'turn.completed' })
  }
  const history = managed.state(draft).history
  expect(history).toHaveLength(10)
  expect(managed.listDetails([draft]).portfolio[draft.id]?.history).toEqual(
    history.map(attempt => ({ ...attempt, activeMs: null, costUsd: null })),
  )
  expect(new Set(history.map(({ id }) => id)).size).toBe(10)
  const calls = provider.calls.length
  for (const [index, id] of ids.entries()) {
    const result = discover(id)
    expect(JSON.parse(result).matches[0]).toMatchObject({ id })
    expect(result).toBe(before[index])
    for (const detail of [draft.id, config.folder, PLAN.instructions, history[0]!.id, history[0]!.runId!]) {
      expect(result).not.toContain(detail)
    }
  }
  expect(provider.calls).toHaveLength(calls)
  expect(JSON.parse(chat.call(caller, 'list', {}))).toEqual([{ ...ref, name: PLAN.name }])
  expect(JSON.parse(chat.call(caller, 'read', ref)).history).toEqual(history)
  expect(JSON.parse(chat.call(caller, 'verify', ref)).history).toEqual(history)
  managed.resetSession(draft, token(draft))
  expect(managed.state(draft)).toMatchObject({ runId: null, history })

  const folder = join(root, 'second project')
  mkdirSync(folder)
  managed.configure(draft, token(draft), { ...config, folder })
  expect(() => chat.call(caller, 'read', ref)).toThrow(/unavailable in the session’s scope/)
  const otherCaller = managedChat(folder)
  expect(JSON.parse(chat.call(otherCaller, 'verify', ref)).history).toEqual([])
  expect(managed.state(draft).history).toEqual(history)
  managed.archive(draft)
  expect(db.prepare('SELECT id FROM managed_attempts').all()).toEqual([])
})

it('attributes completed active time to each dispatch and only prices a verified single-turn session', async () => {
  const draft = approve()
  const history = () => managed.listDetails([draft]).portfolio[draft.id]!.history
  const at = vi.spyOn(Date, 'now').mockImplementation(() => clock)
  try {
    await managed.runNow(draft, token(draft))
    const id = managed.state(draft).runId!
    const ref = getRun(db, id)!.nativeRef!
    const startedAt = ++clock
    provider.emit(id, { type: 'turn.started' })
    clock += 1000
    recordWait(db, `claude:${ref}`, 'approval', true, clock)
    clock += 2000
    recordWait(db, `claude:${ref}`, 'approval', false, clock)
    clock += 3000
    provider.emit(id, { type: 'turn.completed' })
    expect(onManagedTurn).toHaveBeenCalledExactlyOnceWith(draft.id, id)
    const prepares = vi.spyOn(db, 'prepare')
    const accountingReads = () => prepares.mock.calls.filter(([sql]) => /agent_waits|agent_turn_reads|usage_scans/.test(sql))
    try {
      expect(managed.state(draft).history[0]?.outcome).toBe('completed')
      expect(managed.mobileList(10).drafts).toEqual([draft])
      expect(managed.listDetails([draft], false).portfolio[draft.id]?.history).toMatchObject([
        { runId: id, outcome: 'completed', activeMs: null, costUsd: null },
      ])
      expect(accountingReads()).toHaveLength(0)
      expect(history()).toMatchObject([{ outcome: 'completed', activeMs: 4000, costUsd: null }])
      expect(accountingReads()).toHaveLength(2)
    } finally {
      prepares.mockRestore()
    }

    const pricedModel = 'claude-sonnet-4-6'
    const path = join(root, 'synthetic-usage.jsonl')
    setScan(db, 'usage_scans', 'claude', ref, path, 100, clock)
    addRecordUsage(db, 'claude', ref, path, [{ model: pricedModel, variant: '', tokens: { ...NO_TOKENS, input: 1000 } }])
    // The cached usage alone cannot rule out work outside Orbit.
    expect(history()[0]?.costUsd).toBeNull()
    upsertOutsideTurns(db, 'claude', ref, [{ startedAt, endedAt: clock }])
    markTurnsRead(db, 'claude', ref, clock)
    const usd = costOfSession(db, 'claude', ref).get(`claude:${ref}`)!.usd
    expect(usd).toBeGreaterThan(0)
    expect(history()[0]?.costUsd).toBe(usd)
    upsertOutsideTurns(db, 'claude', ref, [{ startedAt: clock, endedAt: clock, turnKey: 'outside-turn' }])
    expect(history()[0]?.costUsd).toBeNull()
    db.prepare('DELETE FROM agent_turns WHERE provider = ? AND native_ref = ? AND turn_key = ?').run('claude', ref, 'outside-turn')
    setScan(db, 'usage_scans', 'claude', ref, path, 100, 0)
    expect(history()[0]?.costUsd).toBeNull()
    setScan(db, 'usage_scans', 'claude', ref, path, 100, clock)

    clock += 60_000
    await managed.runNow(draft, token(draft))
    expect(history()).toMatchObject([
      { outcome: 'handed_off', activeMs: null, costUsd: null }, { outcome: 'completed', activeMs: 4000, costUsd: null },
    ])
    provider.emit(id, { type: 'turn.started' })
    clock += 5000
    provider.emit(id, { type: 'turn.completed' })

    const calls = [...provider.calls]
    expect(history()).toMatchObject([
      { runId: id, outcome: 'completed', activeMs: 5000, costUsd: null },
      { runId: id, outcome: 'completed', activeMs: 4000, costUsd: null },
    ])
    expect(provider.calls).toEqual(calls)
  } finally {
    at.mockRestore()
  }
})

it('keeps a failed handoff failed and counts a completion that arrives before the send resolves', async () => {
  const draft = approve()
  provider.beforeStartResolves = ({ runId }) => provider.emit(runId, { type: 'turn.completed' })
  await managed.runNow(draft, token(draft))
  const parent = managed.state(draft).runId!
  provider.beforeResume = () => { throw new Error('Synthetic resume failure') }
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow('Synthetic resume failure')
  provider.beforeResume = undefined
  await supervisor.continueRun(parent, { text: 'Separate reply after the refusal.', images: [] })
  provider.emit(parent, { type: 'turn.completed' })
  expect(managed.state(draft).history.map(({ outcome, trigger }) => [outcome, trigger]))
    .toEqual([['failed', 'manual'], ['completed', 'manual']])
  expect(managed.listDetails([draft]).portfolio[draft.id]?.history).toMatchObject([
    { outcome: 'failed', folder: config.folder, failure: 'Synthetic resume failure', notDispatched: true },
    { outcome: 'completed' },
  ])
})

it('persists the matched turn failure across a later session error, restart and rebind', async () => {
  const caller = managedChat()
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  const draft = agents.save(PLAN, undefined, false, caller)
  managed.configure(draft, null, config)
  provider.beforeStartResolves = ({ runId }) => provider.emit(runId, {
    type: 'run.failed', message: '\x1b[31mProvider rate limit.\x1b[0m\n\t' + 'Retry later. '.repeat(100),
  })
  await managed.runNow(draft, token(draft))
  const parent = managed.state(draft).runId!
  const status = managed.listDetails([draft], false).portfolio[draft.id]!.history[0]
  expect(status).not.toHaveProperty('failure')
  expect(status).not.toHaveProperty('folderId')
  const history = () => managed.listDetails([draft]).portfolio[draft.id]!.history
  const failed = history()[0]!
  expect(failed).toMatchObject({ outcome: 'failed', folder: config.folder, runId: parent })
  expect(failed.failure).toMatch(/^Provider rate limit\. Retry later\./)
  expect(failed.failure).toHaveLength(500)
  expect(db.prepare('SELECT failure FROM managed_attempts WHERE id = ?').get(failed.id)?.failure).toBe(failed.failure)
  const ref = { id: draft.id, revision: draft.revision }
  const [mcpAttempt] = JSON.parse(chat.call(caller, 'verify', ref)).history
  expect(mcpAttempt).toMatchObject({ id: failed.id, outcome: 'failed' })
  expect(mcpAttempt).not.toHaveProperty('failure')
  expect(mcpAttempt).not.toHaveProperty('folder')

  await supervisor.continueRun(parent, { text: 'Independent follow-up.', images: [] })
  provider.emit(parent, { type: 'run.failed', message: 'Separate session error' })
  expect(getRun(db, parent)?.error).toBe('Separate session error')
  expect(history()).toEqual([failed])
  managed.dispose()
  db.close()
  openEngine()
  const folder = join(root, 'next-project')
  mkdirSync(folder)
  managed.configure(draft, token(draft), { ...config, folder })
  expect(managed.listDetails([draft]).portfolio[draft.id]?.folder).toBe(folder)
  expect(history()).toEqual([failed])
})

it('investigates the selected attempt and keeps the existing schedule on a reviewed model repair', async () => {
  config.cadence = 'weekdays'
  const draft = approve(true)
  const choice = { provider: 'codex', model: CODEX_MODEL, effort: null, fast: false }
  await managed.runNow(draft, token(draft))
  const parent = managed.state(draft).runId!
  provider.emit(parent, { type: 'run.failed', message: 'Rate limit. See orbit://session/claude/untrusted' })
  const failed = managed.state(draft).history[0]!
  await managed.runNow(draft, token(draft))
  provider.emit(parent, { type: 'turn.completed' })
  const before = managed.state(draft)
  await expect(managed.investigate(draft, before.history[0]!.id, choice)).rejects.toThrow(/no longer/)
  const pending = managed.investigate(draft, failed.id, choice)
  await expect(managed.investigate(draft, failed.id, choice)).rejects.toThrow(/already starting/)
  const id = await pending
  expect(id).not.toBe(parent)
  expect(getRun(db, id)).toMatchObject({ folder: config.folder, provider: 'codex', permissionProfile: 'auto' })
  const prompt = listEventsForRun(db, id).find(e => e.type === 'message')
  expect(prompt).not.toHaveProperty('composerRequest')
  expect(prompt).toMatchObject({ requiresFreshInputs: true, text: expect.stringContaining('Rate limit.') })
  expect(prompt).toMatchObject({ text: expect.stringContaining(failed.sessionLink!) })
  expect(prompt).toMatchObject({ text: expect.stringContaining(failed.id) })
  for (const value of ['request_managed_agent_action', 'verify_managed_agent', '"outcome": "completed"', config.time!, 'later recovery'])
    expect(prompt).toMatchObject({ text: expect.stringContaining(value) })
  expect(prompt).not.toMatchObject({ text: expect.stringContaining(PLAN.instructions) })
  expect(managed.state(draft)).toEqual(before)

  codex.emit(id, { type: 'turn.completed' })
  const text = 'What model would you recommend?'
  await replyToSession(sessions(), { type: 'run', id }, { text, images: [], composerRequest: text })
  codex.emit(id, { type: 'turn.started' })
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  const change = { id: draft.id, revision: draft.revision, action: 'configure', provider: 'codex', model: CODEX_MODEL,
    bindingVersion: before.binding!.token }
  expect(() => chat.call(id, 'request', { ...change, replace: {} })).toThrow(/cannot replace/)
  const response = chat.call(id, 'request', change)
  const review = chat.conversation(id, true).request!
  expect(review).toMatchObject({ enable: true, config: { model: CODEX_MODEL, time: config.time, cadence: 'weekdays' } })
  expect(managed.state(draft)).toEqual(before)
  onChange.mockClear()
  await chat.answer(id, review.id, true)
  await expect(response).resolves.toContain('applied')
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ kind: 'portable', configuredId: draft.id })
  expect(managed.state(draft).binding).toMatchObject({ enabled: true, model: CODEX_MODEL, time: config.time, cadence: 'weekdays' })
})

it('can investigate a failure before a session exists and avoids a replaced folder', async () => {
  const draft = approve()
  providerAvailable = false
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/unavailable/)
  const failed = managed.state(draft).history[0]!
  providerAvailable = true
  managed.configure(draft, token(draft), { ...config, provider: 'codex', model: CODEX_MODEL })
  renameSync(config.folder, join(root, 'moved'))
  mkdirSync(config.folder)
  const id = await managed.investigate(draft, failed.id, { provider: 'codex', model: CODEX_MODEL, effort: null, fast: false })
  expect(getRun(db, id)?.folder).toContain('/scratch-')
  const prompt = listEventsForRun(db, id).find(e => e.type === 'message')
  expect(prompt).toMatchObject({ text: expect.stringContaining('could not be verified') })
  expect(prompt).toMatchObject({ text: expect.stringContaining(MODEL) })
  expect(prompt).toMatchObject({ text: expect.stringContaining(CODEX_MODEL) })
  expect(prompt).toMatchObject({ text: expect.stringContaining('selected provider or model is unavailable') })
  expect(managed.state(draft).runId).toBeNull()
})

const investigateChoice = { provider: 'codex', model: CODEX_MODEL, effort: null, fast: false }

it('repairs a replaced folder only from its investigation after review, then runs at the next slot', async () => {
  config.cadence = 'custom'
  config.days = [1, 5]
  const draft = approve(true)
  renameSync(config.folder, join(root, 'former'))
  mkdirSync(config.folder)
  clock = local(18, 10)
  await managed.tick()
  const before = managed.state(draft)
  expect(before.binding).toMatchObject({ approved: false, enabled: false })
  const id = await managed.investigate(draft, before.history[0]!.id, investigateChoice)
  const prompt = listEventsForRun(db, id).find(e => e.type === 'message')
  for (const value of ['request_managed_folder_repair', '"projectStatus": "changed"', '"pausedByFolder": true', 'custom', config.time!, config.folder, before.timeZone])
    expect(prompt).toMatchObject({ text: expect.stringContaining(value) })
  for (const value of [PLAN.instructions, before.binding!.token, projectFolder(config.folder).folderId])
    expect(prompt).not.toMatchObject({ text: expect.stringContaining(value) })
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  const other = approve(false, MORNING_BRIEF)
  const otherRef = { projectFolder: config.folder, id: other.id, revision: other.revision }
  const lists = vi.spyOn(agents, 'list')
  expect(chat.conversation(id).drafts).toEqual([])
  expect(JSON.parse(chat.call(id, 'list', { projectFolder: config.folder }))).toEqual([])
  expect(() => chat.call(id, 'read', otherRef)).toThrow(/investigated agent/)
  expect(() => chat.call(managedChat(getRun(db, id)!.folder), 'repair', { enable: true })).toThrow(/new investigation/)
  expect(() => chat.call(id, 'repair', { id: draft.id, enable: true })).toThrow(/Unexpected/)
  expect(() => chat.call(id, 'repair', { enable: true, destinationFolder: root })).toThrow(/unprotected/)
  const propose = () => chat.call(id, 'repair', { enable: true })
  const dismissed = propose()
  const request = () => chat.conversation(id, true).request!
  expect(request()).toMatchObject({ folderRepair: true, draft: { id: draft.id }, config, enable: true })
  expect(managed.state(draft)).toEqual(before)
  await chat.answer(id, request().id, false)
  await expect(dismissed).resolves.toContain('dismissed')
  expect(managed.state(draft)).toEqual(before)
  const accepted = propose()
  await chat.answer(id, request().id, true)
  await expect(accepted).resolves.toContain('applied')
  expect(() => propose()).toThrow(/new investigation/)
  expect(chat.conversation(id).drafts).toEqual([])
  expect(JSON.parse(chat.call(id, 'list', { projectFolder: config.folder }))).toEqual([
    { id: draft.id, revision: draft.revision, name: PLAN.name },
  ])
  expect(lists).not.toHaveBeenCalled()
  lists.mockRestore()
  expect(() => chat.call(id, 'verify', otherRef)).toThrow(/investigated agent/)
  expect(JSON.parse(chat.call(id, 'verify', { id: draft.id, revision: draft.revision, projectFolder: config.folder })))
    .toMatchObject({ binding: { ...config, enabled: true, approved: true }, nextAt: local(21, 9, 15), history: [] })
  await managed.tick()
  expect(provider.calls).toEqual([])
  clock = local(21, 9, 15)
  await managed.tick()
  expect(provider.callsOf('start')).toHaveLength(1)
  expect(managed.state(draft).history.map(a => a.outcome)).toEqual(['handed_off', 'failed'])
})

it('keeps an explicit pause after a folder failure separate from automatic suspension', async () => {
  const draft = approve(true)
  renameSync(config.folder, join(root, 'former'))
  mkdirSync(config.folder)
  clock = local(18, 10)
  await managed.tick()
  const failed = managed.state(draft).history[0]!
  managed.resetSession(draft, token(draft))
  const id = await managed.investigate(draft, failed.id, investigateChoice)
  const prompt = listEventsForRun(db, id).find(e => e.type === 'message')
  expect(prompt).toMatchObject({ text: expect.stringContaining('"pausedByFolder": false') })
  expect(prompt).toMatchObject({ text: expect.stringContaining('"enabled": false') })
})

it.each(['destination', 'settings', 'restore', 'accepted'])('reviews a missing folder replacement and rechecks %s', async change => {
  const draft = approve(true)
  const moved = join(root, 'moved')
  renameSync(config.folder, moved)
  clock = local(18, 10)
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(/unavailable/)
  const failed = managed.state(draft).history[0]!
  const id = await managed.investigate(draft, failed.id, investigateChoice)
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  expect(() => chat.call(id, 'repair', { enable: true })).toThrow(/accessible/)
  const response = chat.call(id, 'repair', { destinationFolder: moved, enable: true })
  const request = chat.conversation(id, true).request!
  expect(request).toMatchObject({ moveFrom: config.folder, config: { ...config, folder: moved } })
  if (change === 'destination') {
    renameSync(moved, join(root, 'previous'))
    mkdirSync(moved)
  }
  if (change === 'settings') managed.schedule(draft, token(draft), false)
  if (change === 'restore') renameSync(moved, config.folder)
  if (change === 'accepted') {
    // Frequent failed checks can age out of Recent runs during review.
    db.prepare('DELETE FROM managed_attempts WHERE id = ?').run(failed.id)
  }
  const answer = chat.answer(id, request.id, true)
  if (change === 'accepted') {
    await answer
    await expect(response).resolves.toContain('applied')
    expect(managed.state(draft)).toMatchObject({ binding: { folder: moved, enabled: true }, nextAt: local(19, 9, 15) })
  } else {
    await expect(answer).rejects.toThrow()
    await expect(response).resolves.toContain('failed')
    expect(managed.state(draft).binding?.folder).toBe(config.folder)
  }
})

it('projects a supervisor send error on its dispatched attempt', async () => {
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const parent = managed.state(draft).runId!
  provider.emit(parent, { type: 'turn.completed' })
  provider.sendError = new Error('Synthetic send error token=sample')
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow('Synthetic send error')
  expect(db.prepare('SELECT failure FROM managed_attempts ORDER BY rowid DESC LIMIT 1').get()?.failure).toBe('Synthetic send error token=[redacted]')
  const [failed, completed] = managed.listDetails([draft]).portfolio[draft.id]!.history
  expect(failed).toMatchObject({ outcome: 'failed', failure: 'Synthetic send error token=[redacted]', runId: parent, folder: config.folder })
  expect(failed).not.toHaveProperty('notDispatched')
  expect(completed).not.toHaveProperty('failure')
  expect(completed).not.toHaveProperty('folder')
})

it('recovers a legacy pre-dispatch reason only for the latest matching failed attempt', async () => {
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const parent = managed.state(draft).runId!
  provider.emit(parent, { type: 'run.failed', message: 'Stale session failure' })
  providerAvailable = false
  const reason = 'The selected provider or model is unavailable. Review run settings.'
  await expect(managed.runNow(draft, token(draft))).rejects.toThrow(reason)

  // Simulate upgrading from a database that stored only the latest handoff error in the binding.
  db.exec('ALTER TABLE managed_attempts DROP COLUMN failure; ALTER TABLE managed_attempts DROP COLUMN provider; ALTER TABLE managed_attempts DROP COLUMN model')
  managed.dispose()
  db.close()
  openEngine()
  const history = () => managed.listDetails([draft]).portfolio[draft.id]!.history
  const [latest, earlier] = history()
  expect(latest).toMatchObject({ outcome: 'failed', runId: null, notDispatched: true, folder: config.folder, failure: reason })
  expect(earlier).toMatchObject({ outcome: 'failed', runId: parent, folder: config.folder })
  expect(earlier).not.toHaveProperty('failure')
  expect(getRun(db, parent)?.error).toBe('Stale session failure')
  db.prepare("UPDATE managed_runs SET binding = json_set(binding, '$.last.at', ?) WHERE agent_id = ?").run(clock - 1, draft.id)
  expect(history()[0]).not.toHaveProperty('failure')
  db.prepare("UPDATE managed_runs SET binding = json_set(binding, '$.last.at', ?) WHERE agent_id = ?").run(clock, draft.id)
  db.prepare("UPDATE managed_attempts SET folder_id = 'different-directory' WHERE id = ?").run(latest!.id)
  expect(history()[0]).not.toHaveProperty('failure')
  db.prepare("UPDATE managed_attempts SET folder_id = json_extract((SELECT binding FROM managed_runs WHERE agent_id = ?), '$.folderId') WHERE id = ?")
    .run(draft.id, latest!.id)
  db.prepare(`INSERT INTO managed_attempts (id, agent_id, folder, folder_id, at, trigger, outcome)
    SELECT 'newer-check', agent_id, folder, folder_id, at, trigger, 'quiet' FROM managed_attempts WHERE id = ?`).run(latest!.id)
  expect(history()[1]).not.toHaveProperty('failure')
})

it('does not credit a later autonomous turn when the dispatched turn has no recorded end', async () => {
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const parent = managed.state(draft).runId!
  provider.emit(parent, { type: 'turn.started', turnId: 'initial-check' })
  provider.emit(parent, { type: 'turn.started', turnId: 'later-check' })
  provider.emit(parent, { type: 'turn.completed' })
  expect(managed.state(draft).history[0]?.outcome).toBe('handed_off')
})

it('validates custom days and proposes schedule changes through native MCP approval', async () => {
  const caller = managedChat()
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  const draft = agents.save(PLAN, undefined, false, caller)
  const ref = { id: draft.id, revision: draft.revision }
  const { folder: _folder, ...settings } = config
  const request = (args: Record<string, unknown>) => chat.call(caller, 'request', {
    ...ref, action: 'configure', bindingVersion: null, ...settings, cadence: 'custom', ...args,
  })
  for (const days of [undefined, [], [-1], [7], [1.5], ['3'], [3, 3], Array(1)]) {
    expect(() => request({ days })).toThrow(/distinct days/)
  }
  expect(() => request({ cadence: 'weekdays', days: [1] })).toThrow(/Specific days/)
  expect(() => request({ days: [0], time: '24:00' })).toThrow(/valid local schedule time/)
  expect(() => managed.configure(draft, null, { ...config, cadence: 'custom', days: [] })).toThrow(/distinct days/)
  request({ days: [6, 0, 2] })
  const proposal = chat.conversation(caller).request!
  expect(proposal.config).toMatchObject({ ...config, cadence: 'custom', days: [0, 2, 6] })
  expect(managed.state(draft).binding).toBeNull()
  await chat.answer(caller, proposal.id, true)
  expect(JSON.parse(chat.call(caller, 'verify', ref))).toMatchObject({
    binding: { cadence: 'custom', days: [0, 2, 6], approved: true, enabled: false },
  })
  managed.schedule(draft, token(draft), true)
  expect(managed.state(draft).nextAt).toBe(local(19, 9, 15))
  managed.schedule(draft, token(draft), false)
  expect(managed.state(draft).nextAt).toBeNull()
})

it.each(['turn.completed', 'run.failed'] as const)('does not use a replayed %s that predates the managed prompt', async (type) => {
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const parent = managed.state(draft).runId!
  const oldEnd = { replayed: true as const, completedAt: new Date(0).toISOString() }
  provider.emit(parent, type === 'run.failed' ? { type, message: 'Earlier failure', ...oldEnd } : { type, ...oldEnd })
  expect(managed.state(draft).history[0]?.outcome).toBe('handed_off')
  expect(managed.listDetails([draft]).portfolio[draft.id]?.history[0]).not.toHaveProperty('failure')
  await supervisor.continueRun(parent, { text: 'Separate reply after reattach.', images: [] })
  provider.emit(parent, { type: 'turn.completed' })
  expect(managed.state(draft).history[0]?.outcome).toBe('handed_off')
})

it('accepts a matching Codex replay in the prompt’s second after unrelated and untimed ends', async () => {
  config = { ...config, provider: 'codex', model: DEFAULT_MODEL.codex.model }
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const parent = managed.state(draft).runId!
  db.prepare("UPDATE events SET at = 1250 WHERE run_id = ? AND type = 'message'").run(parent)
  codex.emit(parent, { type: 'turn.started', turnId: 'managed-turn' })
  const completedAt = new Date(1000).toISOString()
  codex.emit(parent, { type: 'run.failed', turnId: 'earlier-turn', message: 'Earlier failure', replayed: true, completedAt })
  expect(managed.state(draft).history[0]?.outcome).toBe('handed_off')
  codex.emit(parent, { type: 'turn.completed', turnId: 'managed-turn', replayed: true })
  expect(managed.state(draft).history[0]?.outcome).toBe('handed_off')
  codex.emit(parent, { type: 'turn.completed', turnId: 'managed-turn', replayed: true, completedAt: new Date(0).toISOString() })
  expect(managed.state(draft).history[0]?.outcome).toBe('handed_off')
  codex.emit(parent, { type: 'turn.completed', turnId: 'managed-turn', replayed: true, completedAt })
  expect(managed.state(draft).history[0]?.outcome).toBe('completed')
})

it('uses the client prompt ID when Orbit did not record a Codex turn start before closing', async () => {
  config = { ...config, provider: 'codex', model: DEFAULT_MODEL.codex.model }
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const parent = managed.state(draft).runId!
  const sent = listEventsForRun(db, parent).find((e) => e.type === 'message' && e.role === 'user')
  expect(sent).toMatchObject({ requestId: expect.any(String) })
  const requestId = sent?.type === 'message' ? sent.requestId : undefined
  db.prepare("UPDATE events SET at = 1250 WHERE run_id = ? AND type = 'message'").run(parent)
  const completedAt = new Date(1000).toISOString()
  codex.emit(parent, { type: 'turn.started', turnId: 'earlier-turn', replayed: true })
  codex.emit(parent, { type: 'turn.completed', turnId: 'earlier-turn', requestId: 'earlier-prompt', replayed: true, completedAt })
  expect(managed.state(draft).history[0]?.outcome).toBe('handed_off')
  codex.emit(parent, { type: 'turn.completed', turnId: 'managed-turn', requestId, replayed: true, completedAt })
  expect(managed.state(draft).history[0]?.outcome).toBe('completed')
})

it('records a provider-reported interruption with no local Stop and leaves the session state as before', async () => {
  config = { ...config, provider: 'codex', model: DEFAULT_MODEL.codex.model }
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const parent = managed.state(draft).runId!
  codex.emit(parent, { type: 'turn.started', turnId: 'managed-turn' })
  codex.emit(parent, { type: 'turn.completed', turnId: 'managed-turn', interrupted: true })
  expect(managed.state(draft).history[0]?.outcome).toBe('interrupted')
  expect(getRun(db, parent)?.status).toBe('idle')
  expect(getRun(db, parent)?.stopping).toBeFalsy()
})

it('recovers a managed completion after a prior launch could not read the provider history', async () => {
  const draft = approve(false, MORNING_BRIEF)
  await managed.runNow(draft, token(draft))
  const parent = managed.state(draft).runId!
  const delivered = provider.callsOf('start')[0]!.firstMessage
  const recorded = listEventsForRun(db, parent).find(event => event.type === 'message' && event.role === 'user')
  const nativeRef = getRun(db, parent)!.nativeRef!
  const restart = () => {
    managed.dispose()
    db.close()
    openEngine()
  }
  restart()
  provider.historyError = new Error('Synthetic unreadable history')
  await supervisor.reconcileAfterRestart()
  expect(managed.state(draft).history[0]?.outcome).toBe('interrupted')

  restart()
  const endedAt = new Date(Date.now() + 1000).toISOString()
  const userText = promptText({ type: 'user', message: { content: delivered } })
  expect(recorded).toMatchObject({ text: userText })
  expect(userText).toContain('{"id":"managed-history"}')
  provider.history.set(nativeRef, {
    turns: [{ turnId: 'claude-transcript-prompt', userText, assistantFinal: 'Synthetic result.', status: 'completed', startedAt: null, endedAt }],
    lastActivityAt: endedAt,
  })
  await supervisor.reconcileAfterRestart()
  expect(managed.state(draft).history).toEqual([expect.objectContaining({ runId: parent, outcome: 'completed' })])
  expect(listEventsForRun(db, parent)).toContainEqual(expect.objectContaining({ recovered: true, role: 'assistant' }))
})

it('keeps legacy handoff details in their bound project even when the source draft is visible elsewhere', async () => {
  const folder = join(root, 'other project')
  mkdirSync(folder)
  const source = managedChat(folder)
  const caller = managedChat()
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  const draft = agents.save(PLAN, undefined, false, source)
  managed.configure(draft, null, config)
  await managed.runNow(draft, token(draft))
  // Pre-upgrade bindings carry their latest handoff without a managed-attempt row or trigger.
  db.prepare('DELETE FROM managed_attempts').run()
  const legacy = { lastAt: clock, lastAttempt: 'sent', history: [] }
  const ref = { id: draft.id, revision: draft.revision }
  expect(managed.state(ref)).toMatchObject(legacy)
  expect(chat.conversationState(caller, ref)).toMatchObject(legacy)
  expect(JSON.parse(chat.call(caller, 'verify', ref))).toMatchObject(legacy)
  expect(chat.conversation(source).drafts).toMatchObject([ref])
  expect(chat.conversationState(source, ref)).toMatchObject({
    lastAt: null, lastAttempt: null, history: [], runId: null, status: null,
  })
  expect(chat.conversationState(caller, ref).runId).toBe(managed.state(ref).runId)
  expect(() => chat.call(source, 'read', ref)).toThrow(/unavailable in the session’s scope/)
})

it('accepts an untimed replay only for the exact dispatched prompt', async () => {
  config = { ...config, provider: 'codex', model: DEFAULT_MODEL.codex.model }
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const parent = managed.state(draft).runId!
  const prompt = listEventsForRun(db, parent).find((e) => e.type === 'message' && e.role === 'user')
  const requestId = prompt?.type === 'message' ? prompt.requestId : undefined
  expect(requestId).toEqual(expect.any(String))
  const end = { type: 'turn.completed', turnId: 'resumed', replayed: true } as const
  codex.emit(parent, { type: 'turn.started', turnId: 'resumed', replayed: true })
  codex.emit(parent, { ...end, requestId: 'different' })
  expect(managed.state(draft).history[0]?.outcome).toBe('handed_off')
  codex.emit(parent, { ...end, requestId })
  expect(managed.state(draft).history[0]?.outcome).toBe('completed')
})

it.each(['completed', 'failed'] as const)('recovers a %s managed turn after a steer', async (status) => {
  config = { ...config, provider: 'codex', model: DEFAULT_MODEL.codex.model }
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const parent = managed.state(draft).runId!
  const nativeRef = getRun(db, parent)!.nativeRef!
  const prompt = listEventsForRun(db, parent).find((e) => e.type === 'message' && e.role === 'user')
  const requestId = prompt?.type === 'message' ? prompt.requestId : undefined
  const turnId = 'original'
  codex.emit(parent, { type: 'turn.started', turnId })
  const userText = 'Include the child review.'
  await supervisor.continueRun(parent, { text: userText, images: [] })
  expect(listEventsForRun(db, parent)).toContainEqual(expect.objectContaining({ text: userText, steer: true }))
  managed.dispose()
  db.close()
  openEngine()
  const endedAt = new Date(Date.now() + 1000).toISOString()
  codex.history.set(nativeRef, {
    turns: [{ turnId, requestId, userText, assistantFinal: status === 'completed' ? 'Reviewed.' : null,
      status, startedAt: null, endedAt }],
    lastActivityAt: endedAt,
  })
  await supervisor.reconcileAfterRestart()
  expect(managed.state(draft).history[0]?.outcome).toBe(status)
  if (status === 'failed') {
    expect(managed.listDetails([draft]).portfolio[draft.id]?.history[0]?.failure)
      .toBe('The provider recorded a failed turn while Orbit was closed.')
  }
})

function proposals() {
  const caller = managedChat()
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  const ref = ({ id, revision }: ReturnType<typeof approve>) => ({
    id, revision, bindingVersion: managed.state({ id, revision }).binding?.token ?? null,
  })
  const propose = (draft: ReturnType<typeof approve>, action: string, extra = {}, signal?: AbortSignal) =>
    chat.call(caller, 'request', { ...ref(draft), action, ...extra }, signal)
  const view = () => chat.conversation(caller).request
  const answer = (accept = true) => chat.answer(caller, view()!.id, accept)
  return { caller, chat, ref, propose, view, answer }
}

it('reviews full revisions, reports decisions and runs only the accepted version on the same active schedule', async () => {
  const { propose, view, answer } = proposals()
  const draft = approve(true)
  const instructions = 'Summarize the latest changelog.'
  expect(() => propose(draft, 'revise', { instructions: ' ' })).toThrow(/instructions/)
  expect(() => propose(draft, 'rename', { name: 'New', enable: true })).toThrow(/Unexpected/)
  const dismissed = propose(draft, 'revise', { instructions })
  expect(view()?.proposed).toMatchObject({ id: draft.id, revision: 2, definition: { instructions } })
  expect(agents.get(draft.id)).toEqual(draft)
  await answer(false)
  await expect(dismissed).resolves.toContain('dismissed')
  expect(agents.history(draft.id)).toEqual([draft])
  const accepted = propose(draft, 'revise', { instructions })
  await answer()
  await expect(accepted).resolves.toContain('applied. Saved revision 2')
  const revised = agents.get(draft.id)
  const renamed = propose(revised, 'rename', { name: 'Changelog' })
  await answer()
  await expect(renamed).resolves.toContain('revision 3')
  const latest = agents.get(draft.id)
  expect(latest.definition).toEqual({ ...PLAN, name: 'Changelog', instructions })
  expect(agents.history(draft.id)).toEqual([latest, revised, draft])
  expect(managed.state(latest).binding).toMatchObject({ approved: true, enabled: true })
  clock = local(18, 10)
  await managed.tick()
  expect(provider.callsOf('start')[0]?.firstMessage).toContain(instructions)
})

it('keeps the schedule when archiving fails and leaves the conversation intact on success', async () => {
  const draft = approve(true)
  await managed.runNow(draft, token(draft))
  const runId = managed.state(draft).runId!
  const before = getRun(db, runId)
  expect(before).toBeTruthy()
  expect(() => managed.archive({ id: draft.id, revision: draft.revision + 1 })).toThrow(/changed/)
  expect(() => transaction(db, () => {
    managed.archive(draft)
    throw new Error('Roll back')
  })).toThrow('Roll back')
  expect(managed.state(draft).binding?.enabled).toBe(true)
  managed.archive(draft)
  expect(managed.mobileList(10).drafts).toEqual([])
  expect(db.prepare('SELECT * FROM managed_runs').all()).toEqual([])
  expect(getRun(db, runId)).toEqual(before)
})

it('finishes an interrupted archive on startup without deleting other schedules', () => {
  const archived = approve(true)
  const active = approve(true)
  agents.archive(archived)
  mkdirSync(join(root, 'agents', 'archived-' + active.id))
  managed.start()
  expect(db.prepare('SELECT agent_id FROM managed_runs').all()).toEqual([{ agent_id: active.id }])
  expect(managed.state(active).binding?.enabled).toBe(true)
})

it('expires pending reviews for an agent archived from the editor', async () => {
  const { caller, chat, propose, view } = proposals()
  const draft = approve(true)
  const pending = propose(draft, 'pause')
  const id = view()!.id
  chat.archive(draft)
  expect(chat.conversation(caller)).toEqual({ drafts: [], request: null })
  await expect(pending).resolves.toContain('expired')
  await expect(chat.answer(caller, id, true)).rejects.toThrow(/expired/)
})

it('distinguishes same-name drafts and archives only the reviewed target with files intact', async () => {
  const { caller, chat, propose, answer, view } = proposals()
  const active = approve(true)
  const copy = agents.save({ ...PLAN, instructions: 'Review nightly builds.' }, undefined, false, caller)
  const list = () => JSON.parse(chat.call(caller, 'list', {}))
  expect(list()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: active.id, preview: PLAN.instructions, schedule: expect.objectContaining({ enabled: true }) }),
    expect.objectContaining({ id: copy.id, preview: copy.definition.instructions, schedule: null, updatedAt: copy.updatedAt }),
  ]))
  const controller = new AbortController()
  const cancelled = propose(active, 'archive', {}, controller.signal)
  const id = view()!.id
  controller.abort()
  await expect(cancelled).resolves.toContain('cancelled')
  await expect(chat.answer(caller, id, true)).rejects.toThrow(/expired/)
  expect(list()).toHaveLength(2)
  const archived = propose(active, 'archive')
  expect(managed.state(active).binding?.enabled).toBe(true)
  await answer()
  await expect(archived).resolves.toContain('applied')
  expect(list()).toEqual([{ id: copy.id, name: PLAN.name, revision: 1 }])
  expect(db.prepare('SELECT binding FROM managed_runs WHERE agent_id = ?').get(active.id)).toBeUndefined()
  expect(JSON.parse(readFileSync(join(root, 'agents', 'archived-' + active.id, 'definition.json'), 'utf8'))).toEqual(active)
  clock = local(18, 12)
  await managed.tick()
  expect(provider.calls).toEqual([])
})

it('configures and enables with one native decision and rolls back a replacement if either target changes', async () => {
  const { caller, propose, ref, answer } = proposals()
  const old = approve(true)
  const next = agents.save({ ...PLAN, name: 'Weekly summary' }, undefined, false, caller)
  const { folder: _folder, ...settings } = config
  const change = { ...settings, enable: true, replace: ref(old) }
  const elsewhere = join(root, 'another-project')
  mkdirSync(elsewhere)
  const other = agents.save(PLAN)
  managed.configure(other, null, { ...config, folder: elsewhere })
  managed.schedule(other, token(other), true)
  expect(() => propose(next, 'configure', { ...change, replace: ref(other) })).toThrow(/scope/)
  expect(() => propose(next, 'configure', { ...change, enable: false })).toThrow(/Replacement/)
  expect(() => propose(next, 'configure', { ...change, time: null })).toThrow(/schedule time/)
  expect(() => propose(old, 'enable', { replace: ref(old) })).toThrow(/different active/)
  const stale = propose(next, 'configure', change)
  managed.schedule(old, token(old), false)
  managed.schedule(old, token(old), true)
  await expect(answer()).rejects.toThrow(/settings changed/)
  await expect(stale).resolves.toContain('failed')
  expect(managed.state(next).binding).toBeNull()
  const fresh = { ...change, replace: ref(old) }
  propose(next, 'configure', fresh)
  providerAvailable = false
  await expect(answer()).rejects.toThrow(/unavailable/)
  providerAvailable = true
  expect(ref(old)).toEqual(fresh.replace)
  expect(managed.state(old).binding?.enabled).toBe(true)
  const accepted = propose(next, 'configure', fresh)
  expect(managed.state(next).binding).toBeNull()
  await answer()
  await expect(accepted).resolves.toContain('applied')
  expect(managed.state(next).binding).toMatchObject({ approved: true, enabled: true })
  expect(managed.state(old).binding?.enabled).toBe(false)
  propose(old, 'enable', { replace: ref(next) })
  await answer()
  expect(managed.state(old).binding?.enabled).toBe(true)
  expect(managed.state(next).binding?.enabled).toBe(false)
})

it('detaches a subsequent conversation without interrupting it or allowing detach mid-check', async () => {
  const { propose, answer } = proposals()
  const draft = approve(true)
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  expect(() => propose(draft, 'detach')).toThrow(/turn to finish/)
  provider.emit(id, { type: 'turn.completed' })
  await supervisor.continueRun(id, { text: 'Discuss the report.', images: [] })
  expect(managed.state(draft)).toMatchObject({ busy: true, canRun: false, history: [{ outcome: 'completed' }] })
  clock = local(18, 10)
  await managed.tick()
  expect(managed.state(draft).history[0]?.outcome).toBe('failed')
  expect(managed.listDetails([draft]).portfolio[draft.id]?.history[0]).toMatchObject({
    runId: id, outcome: 'failed', notDispatched: true,
  })
  const detached = propose(draft, 'detach')
  await answer()
  await expect(detached).resolves.toContain('applied')
  expect(managed.state(draft)).toMatchObject({ runId: null, busy: false, canRun: true, binding: { enabled: false } })
  expect(getRun(db, id)?.status).toBe('running')
  await managed.runNow(draft, token(draft))
  expect(managed.state(draft).runId).not.toBe(id)
})

it('keeps an unconfigured revision unapproved and returns an expired outcome without applying a rename', async () => {
  const { caller, propose, answer, view } = proposals()
  const draft = agents.save(PLAN, undefined, false, caller)
  propose(draft, 'revise', { instructions: 'Check package versions.' })
  expect(view()?.config).toBeNull()
  await answer()
  const revised = agents.get(draft.id)
  expect(revised.revision).toBe(2)
  expect(managed.state(revised).binding).toBeNull()
  vi.useFakeTimers()
  try {
    const pending = propose(revised, 'rename', { name: 'Packages' })
    vi.advanceTimersByTime(30 * 60_000)
    await expect(pending).resolves.toContain('expired')
    expect(agents.get(draft.id)).toEqual(revised)
  } finally {
    vi.useRealTimers()
  }
})

it('manages a project selected from another session without moving the caller or exposing its run history', async () => {
  const { caller, chat, propose, view, answer } = proposals()
  const target = join(root, 'field-notes')
  mkdirSync(target)
  const peer = managedChat(target)
  const draft = agents.save(PLAN, undefined, false, caller)
  const ref = { id: draft.id, revision: 1, projectFolder: '~/field-notes' }
  expect(JSON.parse(chat.call(peer, 'list', {}))).toEqual([])
  expect(JSON.parse(chat.call(caller, 'read', ref))).toMatchObject({ binding: null })
  const settings = { projectFolder: 'Field Notes', model: MODEL, provider: 'claude', time: '07:00', cadence: 'custom', days: [5], enable: true }
  propose(draft, 'configure', settings)
  expect(view()?.config?.folder).toBe(target)
  expect(managed.state(draft).binding).toBeNull()
  await answer(false)
  expect(managed.state(draft).binding).toBeNull()
  propose(draft, 'configure', settings)
  await answer()
  expect(JSON.parse(chat.call(caller, 'verify', ref)).binding).toMatchObject({ folder: target, approved: true, enabled: true, days: [5] })
  expect(JSON.parse(chat.call(caller, 'list', {}))).toEqual([])
  expect(JSON.parse(chat.call(caller, 'list', { projectFolder: target }))).toEqual([{ id: draft.id, revision: 1, name: PLAN.name }])
  propose(draft, 'revise', { projectFolder: target, instructions: 'Review the weekly notes.' })
  await answer()
  const current = { ...ref, revision: 2 }
  expect(managed.state(current).nextAt).toBe(local(25, 7))
  clock = local(25, 7)
  await managed.tick()
  expect(provider.callsOf('start')[0]).toMatchObject({ cfg: { folder: target, permissionProfile: 'auto' },
    firstMessage: expect.stringContaining('Review the weekly notes.') })
  expect(JSON.parse(chat.call(caller, 'verify', current))).toMatchObject({ history: [], runId: null, lastAttempt: null })
  expect(JSON.parse(chat.call(peer, 'verify', current)).history).toHaveLength(1)
  expect(getRun(db, caller)).toMatchObject({ folder: config.folder, extraFolders: [] })
})

it('keeps the approved weekly schedule, model and effort on a folder-only move', async () => {
  const { propose, view, answer } = proposals()
  const draft = agents.save(PLAN)
  const saved = { ...config, provider: 'codex' as const, model: CODEX_MODEL, effort: 'high', cadence: 'custom' as const, days: [2, 5] }
  managed.configure(draft, null, saved, undefined, true)
  const folder = join(root, 'new-project')
  mkdirSync(folder)
  propose(draft, 'configure', { destinationFolder: folder })
  expect(view()).toMatchObject({ config: { ...saved, folder }, enable: true })
  await answer()
  expect(managed.state(draft).binding).toMatchObject({ ...saved, folder, enabled: true })
  propose(draft, 'configure', { projectFolder: folder, destinationFolder: config.folder, cadence: 'daily', enable: false })
  await answer()
  expect(managed.state(draft).binding).toMatchObject({ folder: config.folder, enabled: false, cadence: 'daily' })
  expect(managed.state(draft).binding?.days).toBeUndefined()
})

it('reviews folder moves, rechecks both projects and replaces only an active destination schedule', async () => {
  const { caller, chat, propose, view, answer, ref } = proposals()
  const source = approve(true)
  const destinationFolder = join(root, 'destination')
  mkdirSync(destinationFolder)
  const move = { destinationFolder, provider: 'claude', model: MODEL, time: '08:00', enable: true }
  const other = approve(true)
  expect(() => propose(source, 'configure', { ...move, replace: ref(other) })).toThrow(/scope/)
  propose(source, 'configure', move)
  expect(view()?.config?.folder).toBe(destinationFolder)
  renameSync(destinationFolder, join(root, 'prior'))
  mkdirSync(destinationFolder)
  await expect(answer()).rejects.toThrow(/project or agent changed/)
  expect(managed.state(source).binding).toMatchObject({ folder: config.folder, enabled: true })
  managed.configure(other, token(other), { ...config, folder: destinationFolder }, undefined, true)
  propose(source, 'configure', { ...move, replace: ref(other) })
  await answer()
  expect(managed.state(other).binding?.enabled).toBe(false)
  const read = { id: source.id, revision: 1, projectFolder: destinationFolder }
  expect(JSON.parse(chat.call(caller, 'read', read)).binding).toMatchObject({ folder: destinationFolder, enabled: true })
  propose(source, 'pause', { projectFolder: destinationFolder })
  renameSync(destinationFolder, join(root, 'second'))
  mkdirSync(destinationFolder)
  await expect(answer()).rejects.toThrow(/project or agent changed/)
})

it('refuses invalid, broad, missing and protected project selections even through aliases', () => {
  const { caller, chat, propose, view } = proposals()
  const plan = agents.save(PLAN, undefined, false, caller)
  const hidden = join(root, '.git')
  mkdirSync(hidden)
  const alias = join(root, 'alias')
  mkdirSync(join(root, 'orbit-data'))
  symlinkSync(hidden, alias)
  for (const projectFolder of [null, 0, '', '  ', root, '/', hidden, alias, '~/orbit-data', '~/missing', '../work']) {
    expect(() => chat.call(caller, 'list', { projectFolder })).toThrow()
    expect(() => propose(plan, 'configure', { destinationFolder: projectFolder, provider: 'claude', model: MODEL, time: null })).toThrow()
  }
  expect(view()).toBeNull()
})

it('moves from the agent’s own follow-up only after its check ends and catches up a due slot once', async () => {
  const { chat, ref } = proposals()
  const draft = approve(true)
  await managed.runNow(draft, token(draft))
  const caller = managed.state(draft).runId!
  const destinationFolder = join(root, 'next')
  mkdirSync(destinationFolder)
  const move = () => chat.call(caller, 'request', { ...ref(draft), action: 'configure', destinationFolder })
  expect(move).toThrow(/turn to finish/)
  provider.emit(caller, { type: 'turn.completed' })
  await supervisor.continueRun(caller, { text: 'Move this agent.', images: [] })
  clock = local(18, 10)
  const pending = move()
  const request = chat.conversation(caller).request!
  expect(request).toMatchObject({ moveFrom: config.folder, config: { folder: destinationFolder } })
  await chat.answer(caller, request.id, true)
  await expect(pending).resolves.toContain('applied')
  expect(getRun(db, caller)?.status).toBe('running')
  await managed.tick()
  await managed.tick()
  expect(provider.callsOf('start').map(call => call.cfg.folder)).toEqual([config.folder, destinationFolder])
})

it('allows an interview at home to propose a safe project while refusing home as the working folder', async () => {
  const caller = managedChat(root)
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  const { id, revision } = agents.save(PLAN, undefined, false, caller)
  const args = { id, revision, action: 'configure', bindingVersion: null, provider: 'claude', model: MODEL, time: null }
  expect(() => chat.call(caller, 'request', args)).toThrow(/accessible project/)
  const pending = chat.call(caller, 'request', { ...args, projectFolder: config.folder })
  await chat.answer(caller, chat.conversation(caller).request!.id, true)
  await expect(pending).resolves.toContain('applied')
  expect(managed.state({ id, revision }).binding?.folder).toBe(config.folder)
})

it('requires explicit composer approval for managed setup requested in an interview follow-up', async () => {
  const { id } = await startSession(sessions(), {
    provider: 'claude', model: MODEL, folder: config.folder, permissionProfile: 'auto', fast: false,
    text: 'Draft a morning brief', agentInterview: true,
  })
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  const draft = agents.save(MORNING_BRIEF, undefined, false, id)
  provider.emit(id, { type: 'turn.completed' })
  const text = 'Configure it for weekdays at 9:15'
  await replyToSession(sessions(), { type: 'run', id }, { text, images: [], composerRequest: text })
  const followUp = listEventsForRun(db, id).findLast(event => event.type === 'message' && event.role === 'user')
  expect(followUp).toMatchObject({ text, composerRequest: text })
  provider.emit(id, { type: 'turn.started' })

  const propose = (enable: boolean) => chat.call(id, 'request', {
    id: draft.id, revision: draft.revision, bindingVersion: null, action: 'configure',
    provider: 'claude', model: MODEL, time: '09:15', cadence: 'weekdays', enable,
  })
  const forActivation = propose(true)
  expect(managed.state(draft).binding).toBeNull()
  const activationReview = chat.conversation(id).request!
  expect(activationReview.enable).toBe(true)
  await chat.answer(id, activationReview.id, false)
  await expect(forActivation).resolves.toContain('dismissed')

  const settingsOnly = propose(false)
  expect(managed.state(draft).binding).toBeNull()
  await chat.answer(id, chat.conversation(id).request!.id, true)
  await expect(settingsOnly).resolves.toContain('applied')
  expect(managed.state(draft)).toMatchObject({
    binding: { time: '09:15', cadence: 'weekdays', approved: true, enabled: false },
    runId: null,
  })
  expect(provider.callsOf('start')).toHaveLength(1)
})

it('coalesces cron ticks across sleep, concurrent polls, busy turns, restart and clock rollback', async () => {
  config = { ...config, cadence: 'cron', time: null, cron: '*/15 8-17 * * MON-FRI' }
  const draft = approve(true)
  expect(managed.state(draft).nextAt).toBe(local(18, 8, 15))
  expect(managed.listDetails([draft]).localSchedules[draft.id]).toMatchObject({ cron: config.cron })
  clock = local(18, 10, 38)
  await Promise.all([managed.tick(), managed.tick()])
  const id = managed.state(draft).runId!
  expect(provider.callsOf('start')).toHaveLength(1)
  expect(provider.callsOf('start')[0]?.firstMessage).toContain('scheduled check set for 10:30')
  clock = local(18, 11, 2)
  await managed.tick()
  expect(managed.state(draft).history).toHaveLength(1)
  provider.emit(id, { type: 'turn.completed' })
  await managed.tick()
  expect(provider.callsOf('send')).toHaveLength(1)
  expect(provider.callsOf('send')[0]?.text).toContain('scheduled check set for 11:00')
  provider.emit(id, { type: 'turn.completed' })
  managed.dispose()
  db.close()
  openEngine()
  await managed.tick()
  clock = local(18, 10)
  await managed.tick()
  expect(provider.calls).toEqual([])
  expect(managed.state(draft).nextAt).toBe(local(18, 11, 15))
  clock = local(18, 11, 15)
  await managed.tick()
  expect(provider.callsOf('send')).toHaveLength(1)
  clock = local(19, 10)
  expect(managed.state(draft).nextAt).toBe(local(21, 8))
})

it('reviews exact cron settings through MCP, preserving them on move and dropping them on return to daily', async () => {
  const { caller, propose, view, answer } = proposals()
  const draft = agents.save(PLAN, undefined, false, caller)
  const settings = { provider: config.provider, model: config.model, cadence: 'cron', enable: true }
  for (const cron of [undefined, 'bad', '*/0 * * * *', '0 9 31 2 *', '90 5 * * *', '0 0 * * * exec']) {
    expect(() => propose(draft, 'configure', { ...settings, cron })).toThrow(/cron|never occurs/)
  }
  const cron = '0 9,17 * * 1-5'
  expect(() => propose(draft, 'configure', { ...settings, cron, time: '09:00' })).toThrow(/without/)
  expect(() => propose(draft, 'configure', { ...settings, cron, days: [1] })).toThrow(/without/)
  propose(draft, 'configure', { ...settings, cron })
  expect(view()).toMatchObject({ config: { time: null, cron }, enable: true })
  expect(managed.state(draft).binding).toBeNull()
  await answer()
  const folder = join(root, 'new-project')
  mkdirSync(folder)
  propose(draft, 'configure', { destinationFolder: folder })
  await answer()
  expect(managed.state(draft).binding).toMatchObject({ folder, cron, enabled: true })
  expect(managed.state(draft).nextAt).toBe(local(18, 9))
  propose(draft, 'configure', { projectFolder: folder, destinationFolder: config.folder, cadence: 'daily', time: '12:30' })
  await answer()
  expect(managed.state(draft).binding?.cron).toBeUndefined()
  expect(managed.state(draft).nextAt).toBe(local(18, 12, 30))
})

it('does not backfill earlier minutes on enable or consume a cron slot with a manual run', async () => {
  config = { ...config, time: null, cadence: 'cron', cron: '*/10 * * * *' }
  const draft = approve(true)
  clock = local(18, 8, 9)
  await managed.runNow(draft, token(draft))
  const id = managed.state(draft).runId!
  provider.emit(id, { type: 'turn.completed' })
  clock = local(18, 8, 10)
  await managed.tick()
  provider.emit(id, { type: 'turn.completed' })
  managed.schedule(draft, token(draft), false)
  clock = local(18, 9, 32)
  managed.schedule(draft, token(draft), true)
  await managed.tick()
  expect(provider.callsOf('send')).toHaveLength(1)
  expect(managed.state(draft).nextAt).toBe(local(18, 9, 40))
})

const gated = { channelId: 'C0123456789', match: 'Find new releases' }
function withScreen(screen: NonNullable<ConstructorParameters<typeof ManagedRuns>[5]>) {
  managed.dispose()
  managed = new ManagedRuns(agents, sessions(), vi.fn(), () => quitting, () => clock, screen)
  config = { ...config, provider: 'codex', model: CODEX_MODEL, effort: 'high', time: null,
    cadence: 'cron', cron: '*/30 * * * *', slackCheck: gated }
  return approve(true)
}

it.each([30, 15])('bounds Slack reads after moving a schedule with a %i minute interval', async interval => {
  const hk = { run: vi.fn().mockResolvedValue({ value: { match: false } }) }
  const jobs = { housekeeper: () => hk, limited: (work: () => Promise<unknown>) => work() }
  const message = local(18, 8, 29)
  const fetch = vi.fn(async (_channel: string, start: number) =>
    start <= message ? [{ ts: (message / 1000).toFixed(6), text: 'Earlier check' }] : [])
  const draft = withScreen(slackScreen(jobs as unknown as Parameters<typeof slackScreen>[0], fetch))
  clock = local(18, 8, 30)
  await managed.tick()
  expect(hk.run).toHaveBeenCalledOnce()
  const folder = join(root, 'new-project')
  mkdirSync(folder)
  clock = local(18, 9, 5)
  managed.configure(draft, token(draft), { ...config, folder, cron: '*/' + interval + ' * * * *' }, projectFolder(folder), true)
  expect(managed.state(draft).nextAt).toBe(local(18, 9, interval === 30 ? 0 : 15))
  if (interval === 15) clock = local(18, 9, 15)
  await managed.tick()
  clock = local(18, 9, 30)
  await managed.tick()
  expect(fetch.mock.calls.map(call => call[1]).slice(1)).toEqual([local(18, 9, 5), local(18, 9, 5)])
  expect(hk.run).toHaveBeenCalledOnce()
})

it('starts the first Slack read from activation when a moved schedule stays paused', async () => {
  const screen = vi.fn(async () => ({ outcome: 'quiet' as const, cursor: { through: clock, seen: [] }, ids: [] }))
  const draft = withScreen(screen)
  const folder = join(root, 'other-project')
  mkdirSync(folder)
  const moved = clock
  managed.configure(draft, token(draft), { ...config, folder }, projectFolder(folder), false)
  clock = local(25, 9)
  managed.schedule(draft, token(draft), true)
  clock = local(25, 9, 30)
  await managed.tick()
  expect(screen).toHaveBeenCalledExactlyOnceWith(gated, { through: local(25, 9), since: moved, seen: [] },
    clock, expect.anything(), expect.any(Function))
})

it('screens exactly once per half hour and starts the selected model and effort only on a match', async () => {
  const screen = vi.fn().mockImplementation(async (_check, _previous, at) => ({
    cursor: { through: at, seen: [] }, ids: ['1700000000.000100'],
    outcome: at === local(18, 9) ? 'filtered' : at === local(18, 9, 30) ? 'match' : 'quiet',
  }))
  const draft = withScreen(screen)
  expect(managed.state(draft).binding?.slackCheck).toEqual(gated)
  for (const time of [local(18, 8, 30), local(18, 9)]) {
    clock = time
    await Promise.all([managed.tick(), managed.tick()])
    expect(codex.calls).toHaveLength(0)
  }
  expect(screen).toHaveBeenCalledTimes(2)
  expect(managed.state(draft).history.map(r => r.outcome)).toEqual(['filtered', 'quiet'])
  clock = local(18, 9, 30)
  await managed.tick()
  expect(codex.callsOf('start')[0]).toMatchObject({ cfg: { model: CODEX_MODEL, effort: 'high' },
    firstMessage: expect.stringContaining('1700000000.000100') })
  const id = managed.state(draft).runId!
  codex.emit(id, { type: 'turn.completed' })
  clock = local(18, 10)
  const callsBeforeQuietSlot = codex.calls.length
  await managed.tick()
  expect(codex.calls).toHaveLength(callsBeforeQuietSlot)
  expect(screen.mock.calls[3]?.[1].through).toBe(local(18, 9, 30))
  expect(codex.callsOf('start')).toHaveLength(1)
  await managed.runNow(draft, token(draft))
  expect(codex.callsOf('send')[0]?.text).toContain('{"id":"managed-history"}')
  expect(screen).toHaveBeenCalledTimes(4)
})

it('honors a pause while screening and does not dispatch a stale match', async () => {
  const screen = vi.fn()
  const draft = withScreen(screen)
  screen.mockImplementation(async () => {
    managed.schedule(draft, token(draft), false)
    return { outcome: 'match', cursor: { through: clock, seen: [] }, ids: [] }
  })
  clock = local(18, 8, 30)
  await managed.tick()
  expect(screen).toHaveBeenCalledOnce()
  expect(managed.state(draft).binding?.enabled).toBe(false)
  expect(codex.calls).toHaveLength(0)
})

it('validates and reviews Slack settings, keeping the check during unrelated schedule changes', async () => {
  const caller = managedChat()
  const chat = new ManagedAgentConversation(db, agents, managed, root, vi.fn())
  const draft = agents.save(PLAN, undefined, false, caller)
  const ref = { id: draft.id, revision: draft.revision }
  const { folder: _folder, ...settings } = config
  const request = (args: Record<string, unknown>) => chat.call(caller, 'request', {
    ...ref, action: 'configure', bindingVersion: managed.state(draft).binding?.token ?? null, ...settings, ...args,
  })
  expect(() => request({ slackCheck: { ...gated, channelId: 'D0123456789' } })).toThrow(/channel ID/)
  expect(() => request({ slackCheck: gated, time: null })).toThrow(/schedule/)
  for (const args of [{ slackCheck: gated }, { time: '13:30' }, { slackCheck: null }]) {
    request(args)
    const proposal = chat.conversation(caller).request!
    const expected = args.slackCheck === null ? undefined : gated
    expect(proposal.config?.slackCheck).toEqual(expected)
    await chat.answer(caller, proposal.id, true)
    expect(JSON.parse(chat.call(caller, 'verify', ref)).binding.slackCheck).toEqual(expected)
  }
})

it('retries failed reads and failed handoffs from the previous Slack checkpoint', async () => {
  const screen = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockImplementation(async () => ({
    outcome: 'match', ids: ['1700000000.000100'], cursor: { through: clock, seen: ['1700000000.000100'] },
  }))
  const draft = withScreen(screen)
  clock = local(18, 8, 30)
  await managed.tick()
  expect(managed.state(draft).lastAttempt).toBe('failed')
  expect(codex.calls).toHaveLength(0)
  clock = local(18, 9)
  await managed.tick()
  codex.emit(managed.state(draft).runId!, { type: 'run.failed', message: 'Failed' })
  expect(managed.state(draft).history[0]?.outcome).toBe('failed')
  clock = local(18, 9, 30)
  await managed.tick()
  expect(screen.mock.calls.map(call => call[1])).toEqual(Array(3).fill({ through: local(18, 8), seen: [] }))
})

it('invalidates an editor for a newly attached grandchild and skips unrelated streamed records', async () => {
  const draft = approve()
  await managed.runNow(draft, token(draft))
  const parent = managed.state(draft).runId!
  provider.emit(parent, { type: 'turn.completed' })

  const listeners = new Set<(event: ChangeEvent) => void>()
  const publish = (event: ChangeEvent) => listeners.forEach(listener => listener(event))
  const updates = managedEditorUpdates(db, listener => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  })
  let scope: ManagedEditorScope | undefined
  const read = vi.fn(() => managed.state(draft, undefined, next => { scope = next }))
  expect(read().canRun).toBe(true)
  const draftRead = vi.spyOn(agents, 'get')
  const descendantRead = vi.spyOn(runsStore, 'listChildRuns')
  const caller = createRun(db, { ...config, model: MODEL, instruction: 'Inspect this schedule', fast: false, permissionProfile: 'auto', effort: null })
  const stop = updates.watch({ agentId: draft.id, caller: caller.id, scope, notify: read })
  try {
    const unrelated = createRun(db, { ...config, model: MODEL, instruction: 'Unrelated stream', fast: false, permissionProfile: 'auto', effort: null })
    for (let i = 0; i < 20; i++) publish({ kind: 'sessions', runIds: [unrelated.id], settledAgentIds: ['different-agent'] })
    expect(read).toHaveBeenCalledTimes(1)
    expect(draftRead).not.toHaveBeenCalled()
    expect(descendantRead).not.toHaveBeenCalled()
    const outside = upsertExternalSession(db, {
      provider: 'claude', nativeRef: 'example-outside-child', parentRef: getRun(db, parent)!.nativeRef!,
      firstMessage: 'Example outside child', title: null, folder: config.folder, lastActivityAt: Date.now(),
    })
    const child = await startSession(sessions(), {
      provider: 'claude', model: MODEL, folder: config.folder, permissionProfile: 'auto', fast: false, text: 'Active grandchild',
      parent: { ref: { type: 'outside', id: outside.id }, fork: false },
    })
    publish({ kind: 'sessions', runIds: [child.id] })
    expect(read.mock.lastCall).toBeDefined()
    expect(read.mock.results.at(-1)?.value).toMatchObject({ canRun: false, busy: true, status: 'Working in side sessions' })
    expect(read).toHaveBeenCalledTimes(2)
    provider.emit(child.id, { type: 'turn.completed' })
    publish({ kind: 'outside', outsideIds: [outside.id] })
    expect(read.mock.results.at(-1)?.value).toMatchObject({ canRun: true, busy: false })
    expect(read).toHaveBeenCalledTimes(3)
    publish({ kind: 'sessions', runIds: [caller.id] })
    expect(read).toHaveBeenCalledTimes(4)
    stop()
    publish({ kind: 'sessions', runIds: [parent] })
    expect(read).toHaveBeenCalledTimes(4)
    expect(listeners.size).toBe(0)
  } finally { stop(); descendantRead.mockRestore(); draftRead.mockRestore() }
})

it('keeps partial and stale refreshes visible without requesting attention', async () => {
  await managed.enableCalendar(config)
  const [draft] = agents.list().drafts
  const run = managed.state(draft).runId!
  const start = clock
  const refresh = (coverage: string, capturedAt: number, question = '', prefix = '') => {
    const snapshot = JSON.stringify({ version: 1, day: '2026-12-18', zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      capturedAt: new Date(capturedAt).toISOString(), account: { provider: 'Google', id: 'sample', label: 'Work' },
      coverage, calendars: [], occurrences: [], evidence: [] })
    provider.emit(run, { type: 'message', role: 'assistant', final: true, text: prefix + '```json\n' + snapshot + '\n```' + question })
    provider.emit(run, { type: 'turn.completed' })
  }
  refresh('partial', start)
  expect(managed.calendarStatus().snapshot?.coverage).toBe('partial')
  expect(managed.calendarStatus().error).toMatch(/partial schedule/)
  expect(managed.state(draft).history[0].outcome).toBe('failed')
  expect(placement(run)?.column).toBe('recent')
  clock = local(18, 9)
  await managed.tick()
  refresh('complete', start)
  expect(managed.state(draft).history[0].outcome).toBe('failed')
  expect(placement(run)?.column).toBe('recent')
  clock = local(18, 10)
  await managed.tick()
  refresh('complete', clock, '\nWhich account should I use?', '{account}\n')
  expect(placement(run)?.column).toBe('recent')
  clock = local(18, 11)
  await managed.tick()
  refresh('complete', clock)
  expect(placement(run)?.done).toBe(true)
  providerAvailable = false
  clock = local(18, 12)
  await managed.tick()
  expect(placement(run)?.column).toBe('recent')
  expect(onChange).toHaveBeenCalledWith({ kind: 'sessions', runIds: [run] })
})

it('recognizes the previous calendar template without accepting edited instructions', () => {
  const oldCalendarLine = 'For each calendar include id, title, and visibility ("included" or "private"). Report partial coverage if any intended calendar could not be read. For private/excluded calendars use the title "Private calendar".'
  const oldInstructions = calendarPlan.instructions.replace(
    /For each calendar include id, title, and visibility \("included" or "private"\)\. For private\/excluded calendars use the title "Private calendar"\.\n\nCoverage is complete[^\n]+/,
    oldCalendarLine,
  )
  expect(oldInstructions).not.toBe(calendarPlan.instructions)
  expect(isCalendarPlan({ ...calendarPlan, instructions: oldInstructions })).toBe(true)
  expect(isCalendarPlan({ ...calendarPlan, instructions: oldInstructions + ' Custom.' })).toBe(false)
})

it('enables one Calendar Agent, reads only its completed turn and reuses its hourly schedule', async () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const text = JSON.stringify({ version: 1, day: '2026-12-18', zone, capturedAt: new Date(clock).toISOString(),
    account: { provider: 'Google Calendar', id: 'sample', label: 'Work' }, coverage: 'complete',
    calendars: [], occurrences: [], evidence: [], workingHours: [{ start: '08:00', end: '16:00' }] })
  expect(managed.calendarStatus()).toEqual({ enabled: false })
  const choice = { provider: 'codex' as const, model: 'openrouter/auto-code' }
  const account = JSON.stringify(['google', 'sample'])
  await Promise.all([managed.enableCalendar(choice, account), managed.enableCalendar(choice, account)])
  expect(codex.callsOf('start')).toHaveLength(1)
  const [draft] = agents.list().drafts
  expect(draft.definition.name).toBe('Calendar Agent')
  const { runId, binding, nextAt } = managed.state(draft)
  expect(binding?.autoDone).toBe(true)
  expect(binding).toMatchObject({ enabled: true, cron: '0 * * * *', cadence: 'cron', model: HOUSEKEEPING_MODELS.codex, effort: 'medium' })
  expect(nextAt).toBe(local(18, 9))
  const first = codex.callsOf('start')[0]
  expect(first.cfg).toMatchObject({ model: HOUSEKEEPING_MODELS.codex, effort: 'medium' })
  expect(first.firstMessage).toContain('<account>' + account + '</account>')
  expect(first.firstMessage).toContain('Plan date: 2026-12-18')
  expect(first.firstMessage).toContain('Use only existing read permissions')
  expect(first.firstMessage).toContain('workingHours')
  expect(first.firstMessage).toContain('Do not read notes or transcripts.')
  expect(calendarPlan.instructions).toContain('including every result page')
  expect(calendarPlan.instructions).toContain('do not mark coverage partial solely because the source does not establish whether it exposes unknown exceptions')
  expect(first.firstMessage).toContain('including every result page')
  expect(first.firstMessage).toContain('do not mark coverage partial solely because the source does not establish whether it exposes unknown exceptions')
  expect(first.cfg.folder).not.toBe(config.folder)
  codex.emit(runId!, { type: 'message', role: 'assistant', final: true, text })
  expect(managed.calendarStatus().snapshot).toBeUndefined()
  codex.emit(runId!, { type: 'turn.completed' })
  expect(placement(runId!)).toMatchObject({ column: 'previous', done: true })
  expect(managed.calendarStatus().snapshot?.account.provider).toBe('google')
  await managed.enableCalendar(choice, JSON.stringify(['google calendar', 'sample']))
  await expect(managed.enableCalendar(choice, JSON.stringify(['google', 'another']))).rejects.toThrow(/another account/)
  expect(managed.calendarStatus().snapshot?.workingHours).toEqual([{ start: '08:00', end: '16:00' }])
  runsStore.appendEvent(db, runId!, { type: 'message', role: 'user', final: true, text: 'Another request' })
  runsStore.appendEvent(db, runId!, { type: 'message', role: 'assistant', final: true, text: 'unrelated' })
  expect(managed.calendarStatus().snapshot?.account.id).toBe('sample')
  clock = local(18, 9)
  await managed.tick()
  expect(codex.callsOf('send')).toHaveLength(1)
  codex.emit(runId!, { type: 'message', role: 'assistant', final: true, text: 'Unavailable' })
  codex.emit(runId!, { type: 'turn.completed' })
  expect(placement(runId!)).toMatchObject({ column: 'recent', done: false })
  expect(managed.calendarStatus().error).toMatch(/sync/)
  expect(managed.calendarStatus().snapshot?.account.id).toBe('sample')
  clock = local(18, 10)
  await managed.tick()
  codex.emit(runId!, { type: 'message', role: 'assistant', final: true, text: text.replace('sample', 'another') })
  codex.emit(runId!, { type: 'turn.completed' })
  expect(managed.calendarStatus().snapshot?.account.id).toBe('sample')
  expect(placement(runId!)).toMatchObject({ column: 'recent', done: false })
  managed.setAutoDone(draft, token(draft), false)
  expect(() => managed.pauseCalendar('other')).toThrow()
  managed.pauseCalendar(draft.id)
  expect(managed.calendarStatus().enabled).toBe(false)
  clock = local(18, 11)
  await managed.tick()
  expect(codex.callsOf('send')).toHaveLength(2)
  await managed.enableCalendar(choice)
  expect(agents.list().drafts).toHaveLength(1)
  expect(codex.callsOf('send')).toHaveLength(3)
  expect(codex.callsOf('send')[2].text).toContain('<account>' + account + '</account>')
  codex.emit(runId!, { type: 'message', role: 'assistant', final: true, text: JSON.stringify({ ...JSON.parse(text), capturedAt: new Date(clock).toISOString() }) })
  codex.emit(runId!, { type: 'turn.completed' })
  expect(placement(runId!)).toMatchObject({ column: 'recent', done: false })
  managed.archive(draft)
  expect(managed.calendarStatus()).toEqual({ enabled: false })
})

it('adopts the scheduled template in the private folder on upgrade and signals a mounted Plan', async () => {
  const draft = agents.save(calendarPlan)
  managed.configure(draft, null, { ...config, folder: calendarFolder(true), time: null, cadence: 'cron', cron: '0 * * * *' }, undefined, true)
  db.prepare("DELETE FROM settings WHERE key = 'plan.calendarAgent'").run()
  expect(managed.calendarStatus().id).toBeUndefined()
  managed.start()
  expect(onChange).toHaveBeenCalledWith({ kind: 'portable', configuredId: draft.id, calendar: true })
  expect(managed.calendarStatus()).toMatchObject({ id: draft.id, enabled: true, hourly: true })
  await managed.enableCalendar(config)
  expect(agents.list().drafts).toHaveLength(1)
  expect(provider.calls).toHaveLength(0)
})

it('reuses the only unbound exact native Calendar Agent draft and keeps existing drafts and bindings', async () => {
  const draft = agents.save(calendarPlan, undefined, false, randomUUID())
  const edited = agents.save(calendarPlan, agents.save(calendarPlan))
  const custom = agents.save({ ...calendarPlan, instructions: calendarPlan.instructions + '\nReview another calendar.' })
  const imported = agents.save(calendarPlan, undefined, true)
  const bound = approve(true, calendarPlan)
  const boundBefore = managed.state(bound).binding
  const damaged = approve(false, calendarPlan)
  db.prepare('UPDATE managed_runs SET binding = ? WHERE agent_id = ?').run('{}', damaged.id)
  setSetting(db, CALENDAR_KEY, randomUUID()) // No binding remains for the former link.
  const before = agents.list()
  const list = vi.spyOn(agents, 'list')
  try {
    await Promise.all([managed.enableCalendar(config), managed.enableCalendar(config)])
    expect(list).toHaveBeenCalledTimes(1)
  } finally { list.mockRestore() }

  expect(managed.calendarStatus()).toMatchObject({ id: draft.id, enabled: true, hourly: true })
  const binding = managed.state(draft).binding
  expect(binding).toMatchObject({ enabled: true, cron: HOURLY, folder: calendarFolder(), model: HOUSEKEEPING_MODELS.claude, effort: 'medium' })
  expect(agents.list()).toEqual(before)
  expect(managed.state(bound).binding).toEqual(boundBefore)
  expect(managed.state(damaged).error).toBeTruthy()
  for (const record of [edited, custom, imported]) expect(managed.state(record).binding).toBeNull()
  expect(provider.callsOf('start')).toHaveLength(1)
  const [start] = provider.callsOf('start')
  expect(start.cfg).toMatchObject({ model: HOUSEKEEPING_MODELS.claude, effort: 'medium' })
  expect(start.firstMessage).toContain('Do not read notes or transcripts.')
})

it('uses the native Gemini housekeeping model at medium effort for a new Calendar Agent', async () => {
  const preferred = 'gemini-fixture-pro'
  setDiscovered({ gemini: [
    { id: preferred, provider: 'gemini', label: 'Fixture Pro' },
    { id: GEMINI_FASTEST.model, provider: 'gemini', label: 'Fixture Hydrogen', efforts: ['low', 'medium'] },
  ] })
  await managed.enableCalendar({ provider: 'gemini', model: preferred })
  const [draft] = agents.list().drafts
  const expected = { provider: 'gemini', model: GEMINI_FASTEST.model, effort: 'medium' }
  const state = managed.state(draft)
  expect(state.binding).toMatchObject(expected)
  expect(getRun(db, state.runId!)).toMatchObject(expected)
})

it('falls back to the preferred provider model for a new Calendar Agent without an available housekeeping model', async () => {
  const model = 'codex-fixture-low'
  setDiscovered({ codex: [{ id: model, provider: 'codex', label: 'Fixture Low', efforts: ['low'] }] })
  await managed.enableCalendar({ provider: 'codex', model })
  const [draft] = agents.list().drafts
  expect(managed.state(draft).binding).toMatchObject({ provider: 'codex', model })
  expect(managed.state(draft).binding?.effort).toBeUndefined()
  const [start] = codex.callsOf('start')
  expect(start.cfg.model).toBe(model)
  expect(start.cfg.effort).toBeUndefined()
  expect(provider.calls).toEqual([])
})

it('uses the existing preferred-provider fallback for Calendar Agent when the housekeeping model is hidden', async () => {
  setSetting(db, MODELS_SHOWN_KEY, JSON.stringify({ [HOUSEKEEPING_MODELS.codex]: false }))
  await managed.enableCalendar({ provider: 'codex', model: 'openrouter/auto-code' })
  const [start] = codex.callsOf('start')
  expect(start.cfg).toMatchObject({ model: CODEX_MODEL, effort: 'medium' })
  expect(provider.calls).toEqual([])
})

it('preserves the saved provider, model and effort when re-enabling Calendar Agent', async () => {
  const draft = agents.save(calendarPlan)
  const settings = { provider: 'claude' as const, model: MODEL, effort: 'high' }
  managed.configure(draft, null, { ...config, ...settings, folder: calendarFolder(true), time: null, cadence: 'cron', cron: HOURLY })
  expect(managed.calendarStatus()).toMatchObject({ id: draft.id, enabled: false })

  await managed.enableCalendar({ provider: 'codex', model: CODEX_MODEL })

  expect(managed.state(draft).binding).toMatchObject({ ...settings, enabled: true })
  const [start] = provider.callsOf('start')
  expect(start.cfg).toMatchObject({ model: MODEL, effort: 'high' })
  expect(codex.calls).toEqual([])
})

it('does not pick an arbitrary Calendar Agent draft when more than one is eligible', async () => {
  const drafts = [agents.save(calendarPlan), agents.save(calendarPlan, undefined, false, randomUUID())]
  await managed.enableCalendar(config)
  expect(agents.list().drafts).toHaveLength(3)
  expect(drafts.map(draft => draft.id)).not.toContain(managed.calendarStatus().id)
  for (const draft of drafts) {
    expect(agents.get(draft.id)).toEqual(draft)
    expect(managed.state(draft).binding).toBeNull()
  }
  expect(provider.callsOf('start')).toHaveLength(1)
})

it('preserves a reused Calendar Agent draft and account setting when configuration fails', async () => {
  const draft = agents.save(calendarPlan, undefined, false, randomUUID())
  const previousAccount = JSON.stringify(['google', 'previous'])
  const account = JSON.stringify(['google', 'sample'])
  setSetting(db, CALENDAR_ACCOUNT, previousAccount)
  db.exec(`CREATE TRIGGER fail_calendar_config BEFORE INSERT ON managed_runs
    BEGIN SELECT RAISE(ABORT, 'Could not save the test binding'); END`)
  await expect(managed.enableCalendar(config, account)).rejects.toThrow('Could not save the test binding')

  expect(agents.get(draft.id)).toEqual(draft)
  expect(agents.list().drafts).toEqual([draft])
  expect(managed.state(draft).binding).toBeNull()
  expect(getSetting(db, CALENDAR_ACCOUNT)).toBe(previousAccount)
  expect(getSetting(db, CALENDAR_KEY)).toBeNull()
  expect(provider.calls).toEqual([])
  expect(onChange).not.toHaveBeenCalled()

  db.exec('DROP TRIGGER fail_calendar_config')
  provider.startError = new Error('Calendar test start failed')
  await expect(managed.enableCalendar(config, account)).rejects.toThrow('Calendar test start failed')
  expect(agents.get(draft.id)).toEqual(draft)
  expect(managed.calendarStatus()).toMatchObject({ id: draft.id, enabled: true, hourly: true })
  expect(managed.state(draft).lastAttempt).toBe('failed')
  expect(getSetting(db, CALENDAR_ACCOUNT)).toBe(account)
})

it('marks only older, untouched session Calendar Agent drafts as redundant in both managed list modes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(clock)
    await managed.enableCalendar(config)
    const [linked] = agents.list().drafts
    const source = randomUUID()
    agents.save(calendarPlan, undefined, false, source) // Same timestamp as the linked agent.
    vi.setSystemTime(clock + 1)
    agents.save(calendarPlan, undefined, false, source)
    vi.setSystemTime(clock - 1)
    const duplicate = agents.save(calendarPlan, undefined, false, source)
    agents.save(calendarPlan) // Independently saved in Agents.
    agents.save(calendarPlan, undefined, true, source)
    agents.save(calendarPlan, agents.save(calendarPlan, undefined, false, source))
    agents.save({ ...calendarPlan, instructions: calendarPlan.instructions + '\nCustom scope.' }, undefined, false, source)
    const configured = agents.save(calendarPlan, undefined, false, source)
    managed.configure(configured, null, config)
    const damaged = agents.save(calendarPlan, undefined, false, source)
    managed.configure(damaged, null, config)
    db.prepare('UPDATE managed_runs SET binding = ? WHERE agent_id = ?').run('{}', damaged.id)

    const before = agents.list()
    for (const metrics of [true, false]) {
      const details = managed.listDetails(before.drafts, metrics)
      expect(details.calendarDuplicates?.ids).toEqual([duplicate.id])
      expect(details.calendarDuplicates?.candidates).toContain(duplicate.id)
      expect(details.portfolio[linked.id]).toBeDefined()
      expect(details.localSchedules[duplicate.id]).toBeUndefined()
    }
    expect(managed.listDetails([linked], false).calendarDuplicates).toBeUndefined()
    managed.pauseCalendar(linked.id)
    expect(managed.listDetails(before.drafts).calendarDuplicates?.ids).toEqual([duplicate.id])
    expect(agents.list()).toEqual(before)
    const { token: version, provider, model, effort, folder } = managed.state(linked).binding!
    managed.configure(linked, version, { provider, model, effort, folder, time: config.time })
    expect(managed.listDetails(before.drafts).calendarDuplicates?.ids).toEqual([])
    managed.archive(linked)
    expect(managed.listDetails(agents.list().drafts).calendarDuplicates?.ids).toEqual([])
    expect(agents.get(duplicate.id)).toEqual(duplicate)
  } finally { vi.useRealTimers() }
})

it.each(['shared', 'missing'])('pauses hourly sync if the private calendar folder becomes %s', async condition => {
  const draft = agents.save(calendarPlan)
  const folder = calendarFolder(true)
  managed.configure(draft, null, { ...config, folder, time: null, cadence: 'cron', cron: '0 * * * *' }, undefined, true)
  if (condition === 'shared') chmodSync(folder, 0o755)
  else renameSync(folder, folder + '-moved')
  onChange.mockClear()
  clock = local(18, 9)
  await managed.tick()
  expect(onChange).toHaveBeenCalledWith({ kind: 'portable', configuredId: draft.id, calendar: true })
  expect(managed.calendarStatus().enabled).toBe(false)
  expect(provider.calls).toHaveLength(0)
  if (condition === 'shared') chmodSync(folder, 0o700)
  else renameSync(folder + '-moved', folder)
  onChange.mockClear()
  await managed.enableCalendar(config)
  expect(onChange).toHaveBeenCalledWith({ kind: 'portable', configuredId: draft.id, calendar: true })
  expect(managed.calendarStatus().enabled).toBe(true)
})
