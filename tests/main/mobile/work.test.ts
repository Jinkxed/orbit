// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as reviews from '../../../src/main/managedRequests'
import { ManagedRuns } from '../../../src/main/managedRuns'
import { mobileHome } from '../../../src/main/mobile/home'
import { PortableAgents } from '../../../src/main/portableAgents'
import { claimManagedAttempt } from '../../../src/main/store/managedAttempts'
import { getRun, setRunDone, setRunStatus, setWaitsOnYou } from '../../../src/main/store/runs'
import { addItem, createRun, finishSettledRuns, recordCheck, recordOutcome, setPhase, setSession } from '../../../src/main/store/shifts'
import { createTodo, listTodos, updateTodo } from '../../../src/main/store/todos'
import { DEFAULT_MODEL } from '../../../src/shared/models'
import { NIGHT_GROUP_ID } from '../../../src/shared/shifts'
import { deferred } from '../../deferred'
import { pilot } from './host'

const plan = { schemaVersion: 2, name: 'Release watcher', instructions: 'Review today’s release notes.' }
const model = DEFAULT_MODEL.claude.model

async function setup() {
  const h = await pilot()
  onTestFinished(h.dispose)
  const portable = new PortableAgents(() => h.deps.home)
  const hidden = new Set<string>()
  const sessions = { ...h.deps, providerShown: (provider: string) => !hidden.has(provider), live: { holderNow: async () => false as const } }
  const managed = new ManagedRuns(portable, sessions, vi.fn(), () => false)
  let active = true
  let interactive = true
  let revision = 0
  const todosChanged = vi.fn()
  const deps = { ...sessions, claude: { currentRequest: () => undefined }, work: { managed, todosChanged },
    interactive: () => interactive, controlRevision: () => revision }
  const connect = () => mobileHome(deps, 'phone', () => active)
  const handle = connect()
  const send = (raw: object) => handle('phone', raw)
  const read = async <T>(section: string) => await send({ action: 'work', workSection: section }) as T
  const review = (folder = deps.home) => {
    const ref = portable.save(plan)
    managed.configure(ref, null, { folder, provider: 'claude', model, time: null })
    return ref
  }
  return { ...h, deps, hidden, connect, handle, send, read, managed, portable, review, todosChanged,
    controls(value: boolean) { interactive = value; revision++ },
    revoke() { active = false },
  }
}

type TaskPage = { status: string; more: boolean; tasks: { id: string; text: string; generation: string; canDraft: boolean; session?: string; linked: boolean }[] }
type AgentPage = { agents: { id: string; generation?: string; state: string; needsYou?: boolean; session?: string; attempts: { state: string; session?: string }[] }[] }

it('gates Work to the interactive Home peer and rejects surplus fields', async () => {
  const h = await setup()
  const work = { action: 'work', workSection: 'tasks' }
  expect(await h.handle('other', work)).toEqual({ status: 'denied' })
  expect(await h.send({ ...work, session: h.runId })).toEqual({ status: 'invalid' })
  expect(await h.send({ action: 'workTaskAdd', id: randomUUID(), text: 'Task', images: [] })).toEqual({ status: 'invalid' })
  h.controls(false)
  expect(await h.send(work)).toEqual({ status: 'locked' })
  expect(await h.send({ action: 'workReceipt', id: randomUUID() })).toEqual({ status: 'locked' })
  h.revoke()
  expect(await h.send(work)).toEqual({ status: 'denied' })
})

it('captures once across reconnect, checks receipts, reviews task text and rejects a stale completion', async () => {
  const h = await setup()
  const { db } = h.deps
  const add = { action: 'workTaskAdd', id: randomUUID(), text: '  Review the summary  ' }
  expect(await h.send(add)).toEqual({ status: 'accepted' })
  expect(await h.connect()('phone', add)).toEqual({ status: 'accepted' })
  expect(await h.send({ action: 'workReceipt', id: add.id })).toEqual({ status: 'accepted' })
  expect(await h.send({ ...add, text: 'Different task' })).toEqual({ status: 'conflict' })
  expect(listTodos(db, Date.now(), []).todos).toHaveLength(1)
  expect(h.todosChanged).toHaveBeenCalledTimes(1)
  const [task] = (await h.read<TaskPage>('tasks')).tasks
  expect(task).toMatchObject({ text: 'Review the summary', linked: false })
  const target = { workTarget: task!.id, generation: task!.generation }
  expect(await h.send({ action: 'workTaskDraft', ...target })).toEqual({ status: 'ok', workDraft: 'Review the summary' })
  expect(h.agent.callsOf('start')).toHaveLength(1)
  updateTodo(db, task!.id, { text: 'Review the new summary' }, 'chad')
  const done = { action: 'workTaskDone', id: randomUUID(), ...target }
  expect(await h.send(done)).toEqual({ status: 'stale' })
  expect(await h.send({ action: 'workTaskDraft', ...target })).toEqual({ status: 'stale' })
  const [updated] = (await h.read<TaskPage>('tasks')).tasks
  expect(await h.send({ ...done, generation: updated!.generation })).toEqual({ status: 'accepted' })
  expect(await h.send({ ...done, generation: updated!.generation })).toEqual({ status: 'accepted' })
  expect((await h.read<TaskPage>('tasks')).tasks).toEqual([])
  expect(listTodos(db, Date.now(), []).todos[0]).toMatchObject({ state: 'done', origin: 'manual' })
  expect(h.todosChanged).toHaveBeenCalledTimes(2)
})

it('pages tasks and shows only eligible source links with bounded text', async () => {
  const h = await setup()
  const { db } = h.deps
  const linked = createTodo(db, { text: 'Check the report', by: 'chad', origin: 'session',
    source: { provider: 'claude', nativeRef: getRun(db, h.runId)!.nativeRef! } })
  for (let n = 0; n < 17; n++) createTodo(db, { text: '漢'.repeat(1100) + '😀', by: 'chad', origin: 'manual' })
  const first = await h.read<TaskPage>('tasks')
  expect(first).toMatchObject({ status: 'ok', more: true })
  expect(first.tasks).toHaveLength(16)
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(64_000)
  const second = await h.send({ action: 'work', workSection: 'tasks', offset: 16 }) as TaskPage
  const task = second.tasks.find(item => item.id === linked.id)!
  expect(task.session).toEqual(expect.any(String))
  expect(await h.send({ action: 'read', session: task.session })).toMatchObject({ status: 'ok' })
  setRunDone(db, h.runId, true)
  expect(await h.send({ action: 'read', session: task.session })).toEqual({ status: 'unavailable' })
  expect((await h.send({ action: 'work', workSection: 'tasks', offset: 16 }) as TaskPage).tasks.find(item => item.id === linked.id))
    .toMatchObject({ id: linked.id, linked: true, session: undefined })
})

it('keeps pasted paths and multiline task text without treating them as commands', async () => {
  const h = await setup()
  const text = '/tmp/report\r\nCheck the result'
  expect(await h.send({ action: 'workTaskAdd', id: randomUUID(), text })).toEqual({ status: 'accepted' })
  expect(listTodos(h.deps.db, Date.now(), []).todos[0]?.text).toBe('/tmp/report\nCheck the result')
  expect((await h.read<TaskPage>('tasks')).tasks[0]?.canDraft).toBe(false)
})

it('lets the reviewed task start through Home with the chosen project and model', async () => {
  const h = await setup()
  const text = 'Review the report'
  await h.send({ action: 'workTaskAdd', id: randomUUID(), text })
  const [task] = (await h.read<TaskPage>('tasks')).tasks
  const draft = await h.send({ action: 'workTaskDraft', workTarget: task!.id, generation: task!.generation })
  expect(draft).toEqual({ status: 'ok', workDraft: text })
  expect(h.agent.callsOf('start')).toHaveLength(1)
  const home = await h.send({ action: 'read' }) as {
    status: string; revision: string; projects: { id: string }[]; models: { id: string; effort: string }[]
  }
  const [choice] = home.models
  const [project] = home.projects
  const result = await h.send({ action: 'start', id: randomUUID(), text, model: choice!.id, effort: choice!.effort,
    project: project!.id, revision: home.revision })
  expect(result).toMatchObject({ status: 'accepted', session: expect.any(String) })
  expect(h.agent.callsOf('start').at(-1)?.firstMessage).toBe(text)
})

it('shows shift outcome, brief and session without check commands or output', async () => {
  const h = await setup()
  const { db, home } = h.deps
  const item = addItem(db, { task: 'Review sample', folder: home, groupId: NIGHT_GROUP_ID, model: null, effort: null, check: 'fixture-command', sourceRunId: null })
  const shift = createRun(db, NIGHT_GROUP_ID, null)
  setSession(db, item.id, h.runId)
  setPhase(db, item.id, ['waiting'], 'check_failed', 'internal diagnostic')
  recordCheck(db, item.id, { result: 'failed', detail: 'raw test output' })
  recordOutcome(db, item.id, { summary: 'Two checks failed in /example/private/path.', changes: null })
  finishSettledRuns(db)
  const response = await h.send({ action: 'work', workSection: 'shifts' })
  expect(response).toMatchObject({ status: 'ok', shifts: [{ id: shift.id, state: 'finished', items: [
    { id: item.id, state: 'check_failed', check: 'failed', brief: 'Two checks failed in [local path]', session: expect.any(String) },
  ] }] })
  expect(JSON.stringify(response)).not.toMatch(/raw test output|fixture-command|internal diagnostic|\/example/)
  h.hidden.add('claude')
  expect(await h.send({ action: 'work', workSection: 'shifts' })).toMatchObject({
    shifts: [{ items: [{ session: undefined, brief: undefined, linked: true }] }],
  })
})

it('keeps a late check failure in the four-item Shift brief', async () => {
  const h = await setup()
  const { db, home } = h.deps
  const items = Array.from({ length: 6 }, (_, index) => addItem(db, {
    task: `Check ${index + 1}`, folder: home, groupId: NIGHT_GROUP_ID, model: null,
    effort: null, check: 'fixture-command', sourceRunId: null,
  }))
  const shift = createRun(db, NIGHT_GROUP_ID, null)
  for (const item of items.slice(0, -1)) {
    setPhase(db, item.id, ['waiting'], 'done', null)
    recordCheck(db, item.id, { result: 'passed', detail: null })
  }
  const question = items[4]!
  setSession(db, question.id, h.runId)
  setRunStatus(db, h.runId, 'idle')
  setWaitsOnYou(db, h.runId, true)
  const failed = items[5]!
  setPhase(db, failed.id, ['waiting'], 'check_failed', null)
  recordCheck(db, failed.id, { result: 'failed', detail: null })
  finishSettledRuns(db)

  const page = await h.read<{ shifts: { id: string; more: boolean; items: { id: string; state: string; check: string }[] }[] }>('shifts')
  const [brief] = page.shifts
  expect(brief).toMatchObject({ id: shift.id, more: true })
  expect(brief!.items).toHaveLength(4)
  expect(brief!.items).toContainEqual(expect.objectContaining({ id: question.id, state: 'needs_you' }))
  expect(brief!.items).toContainEqual(expect.objectContaining({ id: failed.id, state: 'check_failed', check: 'failed' }))
})

it('requires a confirmed current agent, records one desktop run, and exposes its eligible session and history', async () => {
  const h = await setup()
  const draft = h.review()
  const { agents: [row] } = await h.read<AgentPage>('agents')
  expect(row).toMatchObject({ id: draft.id, state: 'ready', generation: expect.any(String) })
  const request = { action: 'workAgentRun', id: randomUUID(), workTarget: draft.id, generation: row!.generation }
  expect(await h.send(request)).toEqual({ status: 'invalid' })
  const confirmed = { ...request, confirmed: true }
  const duplicate = { ...confirmed, id: randomUUID() }
  const outcomes = await Promise.all([h.send(confirmed), h.send(duplicate)])
  expect(outcomes).toEqual([{ status: 'accepted' }, { status: 'stale' }])
  expect(await h.connect()('phone', confirmed)).toEqual({ status: 'accepted' })
  expect(await h.send({ action: 'workReceipt', id: request.id })).toEqual({ status: 'accepted' })
  expect(h.agent.callsOf('start')).toHaveLength(2)
  expect(h.agent.callsOf('start').at(-1)).toMatchObject({
    cfg: { permissionProfile: 'auto', folder: realpathSync(h.deps.home), model }, firstMessage: expect.stringContaining(plan.instructions),
  })
  const { agents: [ran] } = await h.read<AgentPage>('agents')
  expect(ran).toMatchObject({ state: 'busy', session: expect.any(String), attempts: [{ state: 'handed_off', session: expect.any(String) }] })
  expect(await h.send({ action: 'read', session: ran!.session })).toMatchObject({ status: 'ok' })
  expect(JSON.stringify(ran)).not.toContain(plan.instructions)
})

it('distinguishes a finished answer from an open question even when their thread headers match', async () => {
  const h = await setup()
  const draft = h.review()
  await h.managed.runNow(draft, h.managed.state(draft).binding!.token)
  const id = h.managed.state(draft).runId!
  const row = async () => (await h.read<AgentPage>('agents')).agents[0]
  const review = vi.spyOn(reviews, 'hasManagedReview').mockImplementation((db, run) => db === h.deps.db && run === id)
  try {
    expect(await row()).toMatchObject({ state: 'busy', detail: 'Review on Mac', needsYou: true })
  } finally {
    review.mockRestore()
  }
  h.agent.emit(id, { type: 'message', role: 'assistant', text: 'All checks passed.', final: true })
  h.agent.emit(id, { type: 'turn.completed' })
  expect(await row()).toMatchObject({ detail: 'Waiting for you', needsYou: false })
  setWaitsOnYou(h.deps.db, id, true)
  expect(await row()).toMatchObject({ detail: 'Waiting for you', needsYou: true })
  h.hidden.add('claude')
  const hidden = await row()
  expect(hidden?.session).toBeUndefined()
  expect(hidden?.needsYou).toBeUndefined()
})

it('rejects an agent revision, unsupported folder, and a stale scope after controls change', async () => {
  const h = await setup()
  const folder = join(h.deps.home, 'other')
  mkdirSync(folder)
  const outside = h.review(folder)
  const draft = h.review()
  const { agents } = await h.read<AgentPage>('agents')
  expect(agents.find(row => row.id === outside.id)).toMatchObject({ state: 'unavailable', generation: undefined })
  const generation = agents.find(row => row.id === draft.id)!.generation
  const run = { action: 'workAgentRun', id: randomUUID(), workTarget: draft.id, generation, confirmed: true }
  h.controls(false)
  h.controls(true)
  expect(await h.send(run)).toEqual({ status: 'stale' })
  const refreshed = (await h.read<AgentPage>('agents')).agents.find(row => row.id === draft.id)!
  h.portable.save({ ...plan, instructions: 'New instructions' }, draft)
  expect(await h.send({ ...run, generation: refreshed.generation })).toEqual({ status: 'stale' })
  expect(h.agent.callsOf('start')).toHaveLength(1)
})

it('rechecks the phone grant before a managed continuation can write after resume', async () => {
  const h = await setup()
  const draft = h.review()
  await h.managed.runNow(draft, h.managed.state(draft).binding!.token)
  const id = h.managed.state(draft).runId!
  h.agent.emit(id, { type: 'turn.completed' })
  const { agents: [row] } = await h.read<AgentPage>('agents')
  expect(row!.generation).toEqual(expect.any(String))
  h.agent.beforeResume = () => h.revoke()
  expect(await h.send({ action: 'workAgentRun', id: randomUUID(), workTarget: draft.id,
    generation: row!.generation, confirmed: true })).toEqual({ status: 'denied' })
  expect(h.agent.callsOf('send')).toHaveLength(0)
  h.agent.beforeResume = undefined
  const state = h.managed.state(draft)
  expect(state).toMatchObject({ canRun: true, runId: id })
  await h.managed.runNow(draft, state.binding!.token)
  expect(h.agent.callsOf('send')).toEqual([expect.objectContaining({ runId: id, text: expect.stringContaining(plan.instructions) })])
})

it('reserves an in-flight agent receipt once and refuses a grant replacement during model preflight', async () => {
  const h = await setup()
  const draft = h.review()
  const { agents: [row] } = await h.read<AgentPage>('agents')
  const entered = deferred()
  const proceed = deferred()
  h.agent.checkModel = async () => {
    entered.resolve()
    await proceed.promise
  }
  const request = { action: 'workAgentRun', id: randomUUID(), workTarget: draft.id, generation: row!.generation, confirmed: true }
  const launch = h.send(request)
  await Promise.race([entered.promise, launch])
  try {
    expect(await h.send(request)).toEqual({ status: 'unknown' })
    h.controls(false)
    h.controls(true)
  } finally {
    proceed.resolve()
    await launch
  }
  expect(await launch).toEqual({ status: 'locked' })
  expect(await h.send({ action: 'workReceipt', id: request.id })).toEqual({ status: 'failed' })
  expect(h.agent.callsOf('start')).toHaveLength(1)
})

it('retains only the visible definitions and rechecks changed and archived files on a phone poll', async () => {
  const h = await setup()
  const root = join(h.deps.home, 'agents')
  const native = h.review()
  for (let i = 0; i < 10; i++) {
    claimManagedAttempt(h.deps.db, native.id, { folder: h.deps.home, provider: 'claude', model },
      { id: randomUUID(), at: i, trigger: 'manual' })
  }
  const files: string[] = []
  for (let i = 1; i < 500; i++) {
    const id = randomUUID()
    files.push(id)
    mkdirSync(join(root, id), { mode: 0o700 })
    writeFileSync(join(root, id, 'definition.json'), JSON.stringify({
      id, revision: 1, definition: plan, updatedAt: new Date(i).toISOString(), imported: i % 3 === 0,
    }))
  }
  const read = vi.spyOn(h.portable, 'get')
  const editor = vi.spyOn(h.managed, 'state')
  const first = await h.read<AgentPage>('agents')
  expect(read).toHaveBeenCalledTimes(500)
  expect(first).toMatchObject({ more: true, incomplete: false })
  expect(first.agents).toHaveLength(12)
  expect(first.agents[0]!.attempts).toHaveLength(3)
  expect(first.agents.some(a => a.state === 'reference')).toBe(true)
  read.mockClear()
  expect(await h.read('agents')).toEqual(first)
  expect(read).not.toHaveBeenCalled()
  expect(editor).not.toHaveBeenCalled()
  const id = files[0]!
  const file = join(root, id, 'definition.json')
  writeFileSync(file + '.new', JSON.stringify({ id, revision: 2, definition: plan, updatedAt: '2099-01-01T00:00:00Z' }))
  renameSync(file + '.new', file)
  expect((await h.read<AgentPage>('agents')).agents[0]!.id).toBe(id)
  expect(read).toHaveBeenCalledExactlyOnceWith(id)
  writeFileSync(file, 'broken')
  expect(await h.read('agents')).toMatchObject({ incomplete: true, agents: first.agents })
  renameSync(join(root, id), join(root, 'archived-' + id))
  h.portable.archive(native)
  const later = await h.read<AgentPage>('agents')
  expect(later).toMatchObject({ more: true, incomplete: false })
  expect(later.agents.some(row => row.id === native.id)).toBe(false)
})
