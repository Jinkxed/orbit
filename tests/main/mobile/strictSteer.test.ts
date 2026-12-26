// @vitest-environment node
import { join } from 'node:path'
import { StatementSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { mobileRun, targetOf, type MobileDeps } from '../../../src/main/mobile/run'
import { CodexAdapter, ticketContext } from '../../../src/main/providers/codex/adapter'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { openDb } from '../../../src/main/store/db'
import { listEventsForRun, openPending } from '../../../src/main/store/runs'
import { RunSupervisor } from '../../../src/main/supervisor'
import { useTempOrbitHome } from '../../processes'
import { msg } from '../helpers'
import { FakeAppServer, HOLD, loadFixture, Reject } from '../providers/fakeAppServer'

useTempOrbitHome()

async function setup() {
  const home = process.env['ORBIT_HOME']!
  const db = openDb(':memory:')
  const server = new FakeAppServer(loadFixture('simple'))
  let threads = 0
  server.handlers.set('thread/start', () => ({ thread: { id: `thread-${++threads}` } }))
  server.handlers.set('turn/start', () => ({ turn: { id: `turn-${threads}` } }))
  const spawn = vi.fn(() => server)
  const rootsFor = (folder: string) => join(folder, 'injected')
  const codex = new CodexAdapter({ binPath: '/fake/codex', spawn, callTimeoutMs: 500, landingTimeoutMs: 60_000,
    injectSkills: async (folder) => ({ dir: rootsFor(folder), skills: [] }) })
  onTestFinished(async () => {
    vi.useRealTimers()
    await codex.closeForSmoke()
    db.close()
  })
  const supervisor = new RunSupervisor(db, { codex, claude: new FakeAdapter('claude'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
  const run = await supervisor.startRun('codex', msg('Check the totals'), { folder: home })
  const target = targetOf(run, true)!
  const threadId = target.nativeRef
  const turnId = 'turn-1'
  const notifyTurn = (event: 'started' | 'completed', id = turnId) => server.emitLine({ method: `turn/${event}`, params: {
    threadId, turn: { id, status: event === 'started' ? 'inProgress' : 'completed', items: [], error: null },
  } })
  notifyTurn('started')
  let active = true
  let interactive = true
  const deps: MobileDeps = { db, supervisor, home, sources: [], folderChecks: macOSBlocks(),
    claude: { currentRequest: () => undefined }, interactive: () => interactive,
    steer: { current: codex.canSteer.bind(codex), send: codex.steerCurrentTurn.bind(codex) },
  }
  const handle = mobileRun(deps, target, 'phone', () => active, 'card')
  const send = (raw: object) => handle('phone', { session: 'card', ...raw })
  const read = () => send({ action: 'read' })
  const page = await read()
  if (!('controls' in page) || !page.controls?.steer) throw new Error('The initial turn should be steerable')
  const generation = page.controls.generation
  const request = { action: 'steer', id: 'operation', generation, text: 'Check the gross total\nFocus on Zürich.' }
  const userMessages = () => listEventsForRun(db, run.id, { type: 'message' })
    .filter(event => event.type === 'message' && event.role === 'user')
  const changeRoots = async () => {
    await codex.start({ runId: 'other-run', folder: join(home, 'other'), model: run.model, permissionProfile: 'auto' }, msg('Other work'))
  }
  return { codex, deps, run, server, spawn, threadId, turnId, notifyTurn, send, read, request, userMessages, changeRoots,
    roots: rootsFor(home), revoke: () => { active = false }, optOut: () => { interactive = false } }
}

it.each(['warm', 'cold', 'revoked', 'replaced', 'approval'] as const)('does one turn read per live steer guard with %s state', async mode => {
  const h = await setup()
  if (mode === 'cold') await h.changeRoots()
  h.server.handlers.set('turn/steer', () => ({ turnId: h.turnId }))
  const statements = vi.spyOn(StatementSync.prototype, 'get')
  const lists = vi.spyOn(StatementSync.prototype, 'all')
  onTestFinished(() => { statements.mockRestore(); lists.mockRestore() })
  const calls = (sql: string) => statements.mock.contexts.filter(context => (context as StatementSync).sourceSQL.includes(sql)).length
  const turns = () => calls('AS failed,')
  const permissions = () => lists.mock.contexts.filter(context => (context as StatementSync).sourceSQL
    .includes("FROM pending_requests WHERE run_id = ? AND state = 'open'")).length
  const guardWork: number[][] = []
  const steer = h.deps.steer!
  const send = steer.send
  steer.send = (id, params, current) => send(id, params, () => {
    if (mode === 'revoked') h.revoke()
    else if (mode === 'replaced') h.notifyTurn('started', 'replacement')
    const before = [turns(), permissions()]
    const allowed = current()
    guardWork.push([turns() - before[0]!, permissions() - before[1]!])
    return allowed
  })
  if (mode === 'approval') openPending(h.deps.db, h.run.id, { kind: 'approval', providerRequestId: 'approval', prompt: {} })
  const accepted = mode === 'warm' || mode === 'cold'
  expect(await h.send(h.request)).toEqual({ status: accepted ? 'accepted' : mode === 'revoked' ? 'denied' : 'stale' })
  const guards = mode === 'cold' ? 5 : mode === 'warm' ? 4 : mode === 'approval' ? 0 : 1
  expect(guardWork).toEqual(Array.from({ length: guards }, () => mode === 'revoked' ? [0, 0] : [1, 1]))
  expect(turns()).toBe(mode === 'revoked' || mode === 'approval' ? 1 : guards + 1)
  expect(h.server.sent('turn/steer')).toHaveLength(accepted ? 1 : 0)
  expect(h.spawn).toHaveBeenCalledTimes(1)
})

it('steers literal text on the owning connection under the run’s roots and records it once after an exact ack', async () => {
  const h = await setup()
  expect(h.codex.canSteer('other-run', h.threadId, h.turnId)).toBe(false)
  expect(h.codex.canSteer(h.run.id, 'other-thread', h.turnId)).toBe(false)
  expect(h.codex.canSteer(h.run.id, h.threadId, 'other-turn')).toBe(false)
  await h.changeRoots()
  // Simulate a joined terminal, where a user-message item would otherwise be stored as terminal input.
  ;(h.codex as unknown as { terminalThreads: Map<string, number> }).terminalThreads.set(h.threadId, 1)
  h.server.handlers.set('turn/steer', (p) => {
    h.server.emitLine({ method: 'item/started', params: { threadId: h.threadId, turnId: h.turnId, item: {
      type: 'userMessage', id: 'steer-item', clientId: p.clientUserMessageId, content: p.input,
    } } })
    return { turnId: h.turnId }
  })
  const before = h.server.received.length
  expect(await h.send({ ...h.request, text: '/review' })).toEqual({ status: 'invalid' })
  expect(await h.send(h.request)).toEqual({ status: 'accepted' })
  expect(await h.send(h.request)).toEqual({ status: 'accepted' })
  expect(h.server.received.slice(before)).toMatchObject([
    { method: 'skills/extraRoots/set', params: { extraRoots: [h.roots] } },
    { method: 'turn/steer', params: { threadId: h.threadId, expectedTurnId: h.turnId,
      input: [{ type: 'text', text: h.request.text, text_elements: [] }, ticketContext], clientUserMessageId: expect.any(String) } },
  ])
  expect(h.userMessages()).toMatchObject([{ text: 'Check the totals' }, { text: h.request.text, steer: true }])
  expect(await h.read()).toMatchObject({ messages: ['Check the totals', h.request.text], controls: { steer: true, generation: h.request.generation } })
})

it.each(['opt-out', 'revocation'] as const)('writes neither roots nor steer after %s while waiting for the roots lock', async (reason) => {
  const h = await setup()
  let started!: (id: unknown) => void
  const startedOtherTurn = new Promise<unknown>(resolve => { started = resolve })
  h.server.handlers.set('turn/start', (_params, id) => {
    started(id)
    return HOLD
  })
  const changing = h.changeRoots()
  const otherTurnId = await startedOtherTurn
  const rootsSet = h.server.sent('skills/extraRoots/set')
  expect(rootsSet.at(-1)?.params).toMatchObject({ extraRoots: [join(h.run.folder, 'other', 'injected')] })

  const sending = h.send(h.request)
  // Let steering finish its in-memory roots preparation and wait behind the other turn's pending reply.
  await new Promise<void>(resolve => setImmediate(resolve))
  if (reason === 'revocation') h.revoke()
  else h.optOut()
  h.server.emitLine({ id: otherTurnId, result: { turn: { id: 'turn-2' } } })
  await changing

  expect(await sending).toEqual({ status: reason === 'revocation' ? 'denied' : 'stale' })
  expect(h.server.sent('skills/extraRoots/set')).toEqual(rootsSet)
  expect(h.server.sent('turn/steer')).toHaveLength(0)
  expect(h.server.sent('turn/start')).toHaveLength(2)
  expect(h.userMessages()).toHaveLength(1)
})

it.each(['replacement', 'opt-out', 'revocation', 'disconnect'] as const)('sends no steer after %s during roots preparation', async (reason) => {
  const h = await setup()
  await h.changeRoots()
  let started!: () => void
  const startedRoots = new Promise<void>(resolve => { started = resolve })
  let rootsId: unknown
  h.server.handlers.set('skills/extraRoots/set', (_params, id) => {
    rootsId = id
    started()
    return HOLD
  })
  const sending = h.send(h.request)
  await startedRoots
  if (reason === 'replacement') {
    h.notifyTurn('completed')
    h.notifyTurn('started', 'new-turn')
  } else if (reason === 'opt-out') h.optOut()
  else if (reason === 'revocation') h.revoke()
  else await h.codex.closeForSmoke()
  if (reason !== 'disconnect') h.server.emitLine({ id: rootsId, result: {} })
  expect(await sending).toEqual({ status: reason === 'revocation' ? 'denied' : 'stale' })
  expect(h.server.sent('turn/steer')).toHaveLength(0)
  expect(h.server.sent('turn/start')).toHaveLength(2)
  expect(h.spawn).toHaveBeenCalledTimes(1)
  expect(h.userMessages()).toHaveLength(1)
})

it.each([
  [new Reject('no active turn to steer'), 'stale'],
  [new Reject('expected active turn id `turn-1` but found `turn-2`'), 'stale'],
  [{ turnId: 'different-turn' }, 'unknown'],
  [null, 'unknown'],
] as const)('reserves the receipt for a native refusal or an inexact acknowledgement (%#)', async (response, status) => {
  const h = await setup()
  h.server.handlers.set('turn/steer', () => response)
  expect(await h.send(h.request)).toEqual({ status })
  expect(await h.send(h.request)).toEqual({ status })
  expect(h.server.sent('turn/steer')).toHaveLength(1)
  expect(h.server.sent('turn/start')).toHaveLength(1)
  expect(h.userMessages()).toHaveLength(1)
})

it('hides steer after the owning server refuses the method and keeps queueing available', async () => {
  const h = await setup()
  h.server.handlers.set('turn/steer', () => new Reject('Method not found', -32601))
  expect(await h.send(h.request)).toEqual({ status: 'stale' })
  expect(await h.read()).toMatchObject({ controls: { steer: false, queue: true } })
  expect(await h.send({ ...h.request, id: 'retry' })).toEqual({ status: 'stale' })
  expect(h.server.sent('turn/steer')).toHaveLength(1)
  expect(h.server.sent('turn/start')).toHaveLength(1)
})

it('keeps delivery unknown if the connection closes after the steer write', async () => {
  const h = await setup()
  h.server.handlers.set('turn/steer', () => {
    h.server.die(1)
    return HOLD
  })
  expect(await h.send(h.request)).toEqual({ status: 'unknown' })
  expect(await h.send(h.request)).toEqual({ status: 'unknown' })
  expect(h.server.sent('turn/steer')).toHaveLength(1)
  expect(h.server.sent('turn/start')).toHaveLength(1)
  expect(h.userMessages()).toHaveLength(1)
})

it('keeps a timed-out steer afloat and rechecks its waiting successor when the turn ends', async () => {
  const h = await setup()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let written!: () => void
  const wroteSteer = new Promise<void>(resolve => { written = resolve })
  h.server.handlers.set('turn/steer', () => {
    written()
    return HOLD
  })
  let settled = false
  const first = h.send(h.request).finally(() => { settled = true })
  await wroteSteer
  await vi.advanceTimersByTimeAsync(500)
  expect(settled).toBe(false)
  const second = h.send({ ...h.request, id: 'second' })
  await vi.advanceTimersByTimeAsync(1)
  expect(h.server.sent('turn/steer')).toHaveLength(1)
  h.notifyTurn('completed')
  expect(await first).toEqual({ status: 'unknown' })
  expect(await second).toEqual({ status: 'stale' })
  expect(h.server.sent('turn/steer')).toHaveLength(1)
  expect(h.server.sent('turn/start')).toHaveLength(1)
  expect(h.userMessages()).toHaveLength(1)
})
