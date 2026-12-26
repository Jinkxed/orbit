// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { StatementSync } from 'node:sqlite'
import { setImmediate as settle } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MAX_ATTACHMENTS, MAX_IMAGE_BYTES, MAX_MESSAGE_FILE_BYTES } from '../../../src/shared/attachments'
import type { CliProvider, NormalizedEvent } from '../../../src/shared/types'
import * as attachments from '../../../src/main/attachments'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { dropWaitingFollowUps, wakeFollowUps } from '../../../src/main/mobile/controls'
import { mobileHome } from '../../../src/main/mobile/home'
import { mobileRun, targetOf, type MobileDeps } from '../../../src/main/mobile/run'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { openDb } from '../../../src/main/store/db'
import { appendEvent, createRun, getRun, openDelivery, setRunDone } from '../../../src/main/store/runs'
import { RunSupervisor } from '../../../src/main/supervisor'
import { deferred } from '../../deferred'
import { msg } from '../helpers'

const queuedFile = { mediaType: 'text/plain', name: 'totals.txt', data: 'dGVzdA==' }

class BoundFake extends FakeAdapter {
  private turn?: string
  private deliveries = new Map<string, { request: unknown; generation: string }>()

  override emit(id: string, event: NormalizedEvent) {
    if (event.type === 'turn.started') this.turn = event.turnId
    else if (event.type === 'turn.completed') this.turn = undefined
    else if (event.type === 'request.opened') {
      this.deliveries.set(event.providerRequestId, { request: event.prompt, generation: randomUUID() })
    } else if (event.type === 'request.closed') this.deliveries.delete(event.providerRequestId)
    super.emit(id, event)
  }

  currentRequest(_id: string, key: string) { return this.deliveries.get(key) }
  currentStopTurn(_id: string, _ref: string) { return this.turn }
  async interruptCurrentTurn(id: string, _ref: string, turn: string, beforeWrite: () => void) {
    if (this.turn !== turn) return false
    beforeWrite()
    await this.interrupt(id)
    return true
  }
}

async function setup(provider: CliProvider = 'codex') {
  const root = mkdtempSync('/private/tmp/orbit721-controls-test-')
  vi.stubEnv('ORBIT_HOME', root)
  const db = openDb(join(root, 'state.db'))
  let active = true
  let interactive = true
  onTestFinished(() => {
    active = false
    db.close()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })
  const agents = {
    codex: new BoundFake('codex'), claude: new FakeAdapter('claude'),
    gemini: new BoundFake('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot'),
  }
  const agent = agents[provider]
  const wake = (id: string) => wakeFollowUps(db, [id])
  const supervisor = new RunSupervisor(db, agents, wake, {}, { onDeliveryIdle: wake })
  const run = await supervisor.startRun(provider, msg('Check the totals'), { folder: root })
  const deps: MobileDeps = { db, supervisor, home: root, sources: [], folderChecks: macOSBlocks(),
    interactive: () => interactive, claude: { currentRequest: () => undefined }, codex: agents.codex, gemini: agents.gemini }
  const emit = (event: NormalizedEvent) => agent.emit(run.id, event)
  emit({ type: 'turn.started', turnId: 'turn-a' })
  const target = targetOf(run, true)!
  const card = 'opaque-card'
  const send = (raw: object, peer = 'phone') => mobileRun(deps, target, 'phone', () => active, card)(peer, { session: card, ...raw })
  const read = async () => {
    const result = await send({ action: 'read' })
    if (!('controls' in result) || !result.controls) throw new Error('Missing active turn controls')
    return result.controls.generation
  }
  const home = mobileHome(deps, 'phone', () => active)
  return { run, deps, agent, emit, send, read, target, root, supervisor, home,
    optOut: () => { interactive = false }, revoke: () => { active = false } }
}

it('requires an opted-in Home card, an authenticated peer and the same confirmed turn to stop', async () => {
  const h = await setup()
  const generation = await h.read()
  const request = { action: 'stop', id: 'stop', generation, confirmed: true }
  expect(await h.send(request, 'stranger')).toEqual({ status: 'denied' })
  const single = mobileRun(h.deps, h.target, 'phone', () => true)
  expect(await single('phone', { ...request, session: h.run.id })).toEqual({ status: 'denied' })
  expect(await single('phone', { action: 'read' })).not.toHaveProperty('controls')
  expect(await single('phone', { action: 'read' })).not.toHaveProperty('queueAttachments')
  expect(await h.send({ ...request, confirmed: false })).toEqual({ status: 'invalid' })
  h.emit({ type: 'turn.completed' })
  h.emit({ type: 'turn.started', turnId: 'turn-b' })
  expect(await h.send(request)).toEqual({ status: 'stale' })
  const fresh = { ...request, generation: await h.read() }
  expect(await h.send(fresh)).toEqual({ status: 'stopRequested' })
  expect(await h.send(fresh)).toEqual({ status: 'stopRequested' })
  expect(await h.send({ ...fresh, confirmed: false })).toEqual({ status: 'conflict' })
  expect(h.agent.callsOf('interrupt')).toHaveLength(1)
  h.optOut()
  expect(await h.send({ ...fresh, id: 'another' })).toEqual({ status: 'denied' })
})

it('queues a single text follow-up behind the named turn and tracks final delivery', async () => {
  const h = await setup()
  const request = { action: 'queue', id: 'queue', generation: await h.read(), text: 'Check another total' }
  expect(await h.send({ ...request, images: [] })).toEqual({ status: 'invalid' })
  expect(await h.send({ ...request, padding: 'x'.repeat(8192) })).toEqual({ status: 'invalid' })
  expect(await h.send(request)).toEqual({ status: 'queued' })
  expect(await h.send(request)).toEqual({ status: 'queued' })
  expect(await h.send({ ...request, id: 'second' })).toEqual({ status: 'busy' })
  expect(h.agent.callsOf('send')).toHaveLength(0)
  h.emit({ type: 'turn.completed' })
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id: request.id })).toEqual({ status: 'accepted' }))
  expect(h.agent.callsOf('send')).toEqual([{ method: 'send', runId: h.run.id, text: request.text }])
})

it('advertises queued attachments with controls and saves an attachment-only follow-up at dispatch', async () => {
  const h = await setup()
  const bytes = Buffer.alloc(12 * 1024, 1)
  const image = { mediaType: 'image/png', data: bytes.toString('base64') }
  const request = { action: 'queue', id: 'uploads', generation: await h.read(), text: '', images: [image, queuedFile] }
  expect(await h.send({ action: 'read' })).toMatchObject({ queueAttachments: true, controls: { queue: true } })
  expect(await h.send(request)).toEqual({ status: 'queued' })
  expect(await h.send(request)).toEqual({ status: 'queued' })
  expect(await h.send({ ...request, images: [image, { ...queuedFile, data: 'YQ==' }] })).toEqual({ status: 'conflict' })
  expect(await h.send({ ...request, images: [image, { ...queuedFile, name: 'renamed.txt' }] })).toEqual({ status: 'conflict' })
  await expect(readdir(join(h.root, 'attachments'))).rejects.toHaveProperty('code', 'ENOENT')
  h.emit({ type: 'turn.completed' })
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id: request.id })).toEqual({ status: 'accepted' }))
  expect(await h.send(request)).toEqual({ status: 'accepted' })
  expect(h.agent.callsOf('send')).toMatchObject([{ text: '', images: [
    { mediaType: 'image/png' }, { mediaType: 'text/plain', name: queuedFile.name },
  ] }])
  const [sentImage, sentFile] = h.agent.callsOf('send')[0]!.images!
  expect(await readFile(sentImage!.path)).toEqual(bytes)
  expect(await readFile(sentFile!.path, 'utf8')).toBe('test')
  expect(await h.send({ action: 'read' })).not.toHaveProperty('queueAttachments')
})

it('rejects invalid queued uploads before reserving or saving anything', async () => {
  const h = await setup()
  const request = { action: 'queue', id: 'invalid-uploads', generation: await h.read(), text: 'Check this file' }
  const payloads = [
    { text: ' ', images: [] },
    { text: '/command', images: [queuedFile] },
    { images: [queuedFile], confirmed: true },
    { images: [queuedFile], generation: 'x'.repeat(8192) },
    { images: [{ ...queuedFile, path: '/private/host.txt' }] },
    { images: [{ ...queuedFile, data: 'bad!' }] },
    { images: Array.from({ length: MAX_ATTACHMENTS + 1 }, () => queuedFile) },
    { images: [{ mediaType: 'image/png', data: Buffer.alloc(MAX_IMAGE_BYTES + 1).toString('base64') }] },
    { images: [queuedFile, { ...queuedFile, data: Buffer.alloc(MAX_MESSAGE_FILE_BYTES).toString('base64') }] },
  ]
  for (const payload of payloads) expect(await h.send({ ...request, ...payload })).toEqual({ status: 'invalid' })
  expect(await h.send({ action: 'receipt', id: request.id })).toEqual({ status: 'missing' })
  await expect(readdir(join(h.root, 'attachments'))).rejects.toHaveProperty('code', 'ENOENT')
})

it.each(['before recording', 'after recording', 'after dispatch'] as const)('handles the saved queued attachment when delivery fails %s', async when => {
  const h = await setup()
  if (when === 'before recording') h.agent.checkMessage = () => { h.optOut() }
  else if (when === 'after recording') h.agent.beforeResume = async () => { h.optOut() }
  else h.agent.sendError = new Error('No acknowledgement')
  const request = { action: 'queue', id: 'cleanup', generation: await h.read(), text: '', images: [queuedFile] }
  expect(await h.send(request)).toEqual({ status: 'queued' })
  h.emit({ type: 'turn.completed' })
  const status = when === 'after dispatch' ? 'unknown' : 'dropped'
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id: request.id })).toEqual({ status }))
  expect(h.agent.callsOf('send')).toHaveLength(when === 'after dispatch' ? 1 : 0)
  if (when !== 'after dispatch') expect(openDelivery(h.deps.db, h.run.id)).toBeNull()
  expect(await readdir(join(h.root, 'attachments'))).toHaveLength(when === 'before recording' ? 0 : 1)
})

it('does not reuse a later controls grant for a waiting follow-up', async () => {
  const h = await setup()
  let revision = 1
  h.deps.controlRevision = () => revision
  const generation = await h.read()
  expect(await h.send({ action: 'queue', id: 'old', generation, text: 'Old grant', images: [queuedFile] })).toEqual({ status: 'queued' })
  revision += 2
  h.emit({ type: 'turn.completed' })
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id: 'old' })).toEqual({ status: 'dropped' }))
  expect(h.agent.callsOf('send')).toHaveLength(0)
  await expect(readdir(join(h.root, 'attachments'))).rejects.toHaveProperty('code', 'ENOENT')
})

it.each(['stop', 'opt-out', 'replacement'] as const)('drops a queued follow-up after %s', async reason => {
  const h = await setup()
  const generation = await h.read()
  expect(await h.send({ action: 'queue', id: 'queue', generation, text: 'Check totals' })).toEqual({ status: 'queued' })
  if (reason === 'stop') {
    expect(await h.send({ action: 'stop', id: 'stop', generation, confirmed: true })).toEqual({ status: 'stopRequested' })
  } else {
    h.emit({ type: 'turn.completed' })
    if (reason === 'opt-out') h.optOut()
    else h.emit({ type: 'turn.started', turnId: 'turn-b' })
  }
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id: 'queue' })).toEqual({ status: 'dropped' }))
  expect(h.agent.callsOf('send')).toHaveLength(0)
})

it('rechecks the turn and authorization in the strict native steer and reserves uncertain delivery', async () => {
  const h = await setup()
  const generation = await h.read()
  const input = { action: 'steer', id: 'steer', generation, text: 'Focus on the first result' }
  expect(await h.send(input)).toEqual({ status: 'stale' })
  const send = vi.fn<NonNullable<MobileDeps['steer']>['send']>(async (_id, _params, current) => {
    expect(current()).toBe(true)
    throw new Error('No provider receipt')
  })
  h.deps.steer = { current: (_id, _ref, turn) => turn === 'turn-a', send }
  expect(await h.send({ ...input, images: [queuedFile] })).toEqual({ status: 'invalid' })
  expect(await h.send(input)).toEqual({ status: 'unknown' })
  expect(await h.send(input)).toEqual({ status: 'unknown' })
  expect(send).toHaveBeenCalledTimes(1)
  send.mockResolvedValueOnce({ turnId: 'turn-a' })
  const accepted = { ...input, id: 'accepted' }
  expect(await h.send(accepted)).toEqual({ status: 'accepted' })
  expect(await h.send(accepted)).toEqual({ status: 'accepted' })
  expect(await h.send({ action: 'read' })).toMatchObject({ messages: ['Check the totals', input.text] })
  send.mockImplementationOnce(async (_id, params, current) => {
    h.revoke()
    return current() ? { turnId: params.expectedTurnId } : undefined
  })
  expect(await h.send({ ...input, id: 'revoked' })).toEqual({ status: 'denied' })
  expect(send).toHaveBeenLastCalledWith(h.run.id, {
    threadId: h.run.nativeRef, expectedTurnId: 'turn-a',
    input: [expect.objectContaining({ type: 'text', text: input.text })],
  }, expect.any(Function))
  expect(h.agent.callsOf('send')).toHaveLength(0)
})

it.each(['decline', 'cancel'])('binds the offered %s decision to the exact mobile request', async (negativeDecision) => {
  const h = await setup()
  const prompt = { method: 'item/commandExecution/requestApproval', params: {
    threadId: h.run.nativeRef, itemId: 'command', turnId: 'turn-a', command: 'pwd', cwd: h.root,
    availableDecisions: ['acceptForSession', negativeDecision],
  } }
  const providerRequestId = h.run.nativeRef + ':command'
  const open = () => h.emit({ type: 'request.opened', providerRequestId, kind: 'approval', prompt })
  open()
  const first = await h.send({ action: 'read' })
  if (!('prompt' in first) || !first.prompt) throw new Error('Missing approval')
  expect(first.prompt).toMatchObject({ kind: 'approval', allow: false, deny: true })
  const request = { action: 'denyRequest', id: 'decision', generation: first.prompt.generation }
  expect(await h.send({ ...request, action: 'allowOnce' })).toEqual({ status: 'invalid' })
  expect(await h.send({ ...request, action: 'acceptForSession' })).toEqual({ status: 'invalid' })
  h.emit({ type: 'request.closed', providerRequestId })
  open()
  expect(await h.send(request)).toEqual({ status: 'stale' })
  const second = await h.send({ action: 'read' })
  if (!('prompt' in second) || !second.prompt) throw new Error('Missing replacement approval')
  const fresh = { ...request, generation: second.prompt.generation }
  expect(await Promise.all([h.send(fresh), h.send(fresh)])).toContainEqual({ status: 'answered' })
  expect(await h.send(fresh)).toEqual({ status: 'answered' })
  expect(h.agent.callsOf('answer')).toMatchObject([{ answer: { kind: 'approval', decision: 'decline' } }])
})

it('answers only the visible options of the current provider question', async () => {
  const h = await setup()
  const providerRequestId = h.run.nativeRef + ':question'
  const params = {
    threadId: h.run.nativeRef, turnId: 'turn-a', itemId: 'question',
    questions: [{ id: 'native-key', question: 'Which total?', options: [{ label: 'Net' }, { label: 'Gross' }] }],
  }
  h.emit({ type: 'request.opened', providerRequestId, kind: 'question', prompt: { method: 'item/tool/requestUserInput', params } })
  const page = await h.send({ action: 'read' })
  if (!('prompt' in page) || !page.prompt) throw new Error('Missing question')
  expect(page.prompt).toMatchObject({ kind: 'question', questions: [{ text: 'Which total?' }] })
  expect(JSON.stringify(page.prompt)).not.toContain('native-key')
  const request = { action: 'answer', id: 'choice', generation: page.prompt.generation }
  expect(await h.send({ ...request, answers: [{ choices: [2], text: '' }] })).toEqual({ status: 'invalid' })
  expect(await h.send({ ...request, answers: [{ choices: [], text: 'Other' }] })).toEqual({ status: 'invalid' })
  expect(await h.send({ ...request, answers: [{ choices: [0, 1], text: '' }] })).toEqual({ status: 'invalid' })
  expect(await h.send({ ...request, answers: [{ choices: [1], text: '' }] })).toEqual({ status: 'answered' })
  expect(h.agent.callsOf('answer')).toMatchObject([{ answer: { kind: 'question', answers: { 'native-key': 'Gross' } } }])
})

it('rechecks Claude question generation and opt-in after the phone confirms', async () => {
  const h = await setup('claude')
  const request = { subtype: 'can_use_tool' as const, tool_name: 'AskUserQuestion', input: {
    questions: [{ question: 'Which reports?', multiSelect: true, options: [{ label: 'Daily' }, { label: 'Weekly' }] }],
  } }
  let generation = 'original'
  h.deps.claude.currentRequest = () => ({ request, generation })
  h.emit({ type: 'request.opened', providerRequestId: 'question', kind: 'question', prompt: request })
  const read = async () => {
    const page = await h.send({ action: 'read' })
    if (!('prompt' in page) || !page.prompt) throw new Error('Missing question')
    return page.prompt.generation
  }
  const answer = { action: 'answer', id: 'answer', generation: await read(),
    answers: [{ choices: [0, 1], text: 'Monthly' }] }
  generation = 'replacement'
  expect(await h.send(answer)).toEqual({ status: 'stale' })
  const send = h.deps.supervisor.answer.bind(h.deps.supervisor)
  h.deps.supervisor.answer = async (...args) => {
    h.optOut()
    return send(...args)
  }
  expect(await h.send({ ...answer, generation: await read() })).toEqual({ status: 'stale' })
  expect(h.agent.callsOf('answer')).toHaveLength(0)
})

it('does not widen a Gemini approval beyond its allow-once option', async () => {
  const h = await setup('gemini')
  const open = (options: object[]) => h.emit({ type: 'request.opened', providerRequestId: 'g1:7', kind: 'approval',
    prompt: { method: 'session/request_permission', params: { sessionId: h.run.nativeRef, options,
      toolCall: { kind: 'execute', rawInput: { CommandLine: 'pwd' } } } } })
  const read = async () => {
    const page = await h.send({ action: 'read' })
    if (!('prompt' in page) || !page.prompt) throw new Error('Missing approval')
    return page.prompt
  }
  open([{ optionId: 'always', kind: 'allow_always' }])
  const first = await read()
  expect(first).toMatchObject({ kind: 'approval', allow: false, deny: true })
  open([{ optionId: 'once', kind: 'allow_once' }])
  const second = await read()
  expect(second).toMatchObject({ kind: 'approval', allow: true })
  expect(second.generation).not.toBe(first.generation)
  expect(await h.send({ action: 'allowOnce', id: 'allow', generation: second.generation })).toEqual({ status: 'answered' })
  expect(h.agent.callsOf('answer')).toMatchObject([{ answer: { kind: 'approval', decision: 'accept' } }])
})

it.each(['turn replacement', 'Mac opt-out', 'pairing revocation'] as const)('refuses a Stop after %s during takeBack', async reason => {
  const h = await setup()
  const generation = await h.read()
  const handoff = h.supervisor as unknown as { takeBack(): Promise<void> }
  const prepare = vi.spyOn(handoff, 'takeBack').mockImplementationOnce(async () => {
    await Promise.resolve()
    if (reason === 'turn replacement') {
      h.emit({ type: 'turn.completed' })
      h.emit({ type: 'turn.started', turnId: 'turn-b' })
    } else if (reason === 'Mac opt-out') h.optOut()
    else h.revoke()
  })
  expect(await h.send({ action: 'stop', id: 'stop', generation, confirmed: true }))
    .toEqual({ status: reason === 'pairing revocation' ? 'denied' : 'stale' })
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(h.agent.callsOf('interrupt')).toHaveLength(0)
  expect(getRun(h.deps.db, h.run.id)).toMatchObject({ status: 'running' })
  expect(getRun(h.deps.db, h.run.id)?.stopping).toBeUndefined()
})

it('keeps a dropped follow-up receipt accessible after archiving its card', async () => {
  const h = await setup()
  const board = await h.home('phone', { action: 'read' })
  if (!('cards' in board) || !Array.isArray(board.cards)) throw new Error('Missing Home cards')
  const session = board.cards[0]!.session
  const page = await h.home('phone', { action: 'read', session }) as { controls?: { generation: string } }
  const queue = { session, action: 'queue', id: 'recover', generation: page.controls?.generation, text: 'Recover this draft' }
  expect(await h.home('phone', queue)).toEqual({ status: 'queued' })
  setRunDone(h.deps.db, h.run.id, true)
  expect(await h.home('phone', { action: 'read', session })).toEqual({ status: 'unavailable' })
  expect(await h.home('phone', queue)).toEqual({ status: 'unavailable' })
  const receipt = { action: 'receipt', session, id: queue.id }
  expect(await h.home('stranger', receipt)).toEqual({ status: 'denied' })
  await vi.waitFor(async () => expect(await h.home('phone', receipt)).toEqual({ status: 'dropped' }), { timeout: 2500 })
  expect(await h.home('phone', { ...receipt, session: session + ':recover' })).toEqual({ status: 'denied' })
  expect(await h.home('phone', { ...receipt, id: 'other' })).toEqual({ status: 'missing' })
  expect(h.agent.callsOf('send')).toHaveLength(0)
  h.revoke()
  expect(await h.home('phone', receipt)).toEqual({ status: 'denied' })
})

it('changes only the offered session model and effort while working and idle, once per request', async () => {
  const h = await setup()
  const read = async () => {
    const page = await h.send({ action: 'read' })
    if (!('settings' in page) || !page.settings) throw new Error('Missing session settings')
    return page.settings
  }
  const defaults = vi.fn(() => h.run)
  h.deps.startingChoice = defaults
  const initial = await read()
  expect(defaults).not.toHaveBeenCalled()
  expect(initial.model).toBe(h.run.model)
  const model = initial.models.find(m => m.id !== initial.model)!.id
  const request = { action: 'sessionSetting', id: 'switch', generation: initial.generation, model }
  const change = vi.fn()
  h.agent.setModel = change
  for (const extra of [{ model: 'unlisted' }, { effort: 'low' }, { images: [] }, { text: 'send' }]) {
    expect(await h.send({ ...request, ...extra })).toEqual({ status: 'invalid' })
  }
  expect(await h.send(request, 'stranger')).toEqual({ status: 'denied' })
  expect(await h.send(request)).toEqual({ status: 'updated' })
  expect(await h.send(request)).toEqual({ status: 'updated' })
  expect(await h.send({ ...request, model: initial.model })).toEqual({ status: 'conflict' })
  expect(change).toHaveBeenCalledExactlyOnceWith(h.run.id, model, expect.any(Function))
  expect(await h.send({ ...request, id: 'old' })).toEqual({ status: 'stale' })
  h.emit({ type: 'turn.completed' })
  const next = await read()
  expect(next.model).toBe(model)
  const effort = next.efforts.find(level => level !== next.effort)!
  const pick = { action: 'sessionSetting', generation: next.generation, id: 'level', effort }
  expect(await h.send({ ...pick, effort: 'invalid' })).toEqual({ status: 'invalid' })
  expect(await h.send(pick)).toEqual({ status: 'updated' })
  expect(getRun(h.deps.db, h.run.id)).toMatchObject({ model, effort, provider: h.run.provider, nativeRef: h.run.nativeRef })
  expect(h.agent.callsOf('send')).toHaveLength(0)
  h.optOut()
  expect(await h.send({ action: 'read' })).not.toHaveProperty('settings')
  expect(await h.send(pick)).toEqual({ status: 'denied' })
})

it('rechecks access after an earlier model change and restores the model on provider refusal', async () => {
  const h = await setup()
  const page = await h.send({ action: 'read' })
  if (!('settings' in page) || !page.settings) throw new Error('Missing settings')
  const model = page.settings.models.find(m => m.id !== h.run.model)!.id
  const request = { action: 'sessionSetting', id: 'model', generation: page.settings.generation, model }
  h.agent.setModel = () => { throw new Error('Refused') }
  expect(await h.send(request)).toEqual({ status: 'refused' })
  expect(getRun(h.deps.db, h.run.id)?.model).toBe(h.run.model)
  const hold = deferred()
  h.agent.setModel = () => hold.promise
  const changing = h.supervisor.setModel(h.run.id, model)
  const current = await h.send({ action: 'read' })
  if (!('settings' in current) || !current.settings) throw new Error('Missing settings')
  const waiting = h.send({ ...request, id: 'pending', generation: current.settings.generation, model: h.run.model })
  h.optOut()
  hold.resolve()
  await changing
  expect(await waiting).toEqual({ status: 'stale' })
  expect(getRun(h.deps.db, h.run.id)?.model).toBe(model)
})

it.each(['opt-out', 'gateway restart', 'expiry'])('drops the follow-up and removes files after %s during a save', async reason => {
  const h = await setup()
  const restored = mobileRun(h.deps, h.target, 'phone', () => true, 'opaque-card')
  const clock = vi.spyOn(Date, 'now')
  const save = attachments.saveAttachments
  const spy = vi.spyOn(attachments, 'saveAttachments').mockImplementationOnce(async files => {
    const saved = await save(files)
    if (reason === 'opt-out') h.optOut()
    else if (reason === 'gateway restart') h.revoke()
    else clock.mockReturnValue(Date.now() + 30 * 60_000)
    return saved
  })
  onTestFinished(() => {
    clock.mockRestore()
    spy.mockRestore()
  })
  const request = { action: 'queue', id: 'revoked', generation: await h.read(), text: '', images: [queuedFile] }
  expect(await h.send(request)).toEqual({ status: 'queued' })
  h.emit({ type: 'turn.completed' })
  const receipt = { action: 'receipt', id: request.id, session: 'opaque-card' }
  await vi.waitFor(async () => expect(await restored('phone', receipt)).toEqual({ status: 'dropped' }))
  expect(h.agent.callsOf('send')).toHaveLength(0)
  expect(await readdir(join(h.root, 'attachments'))).toEqual([])
})

it('reports a dropped follow-up if the attachment store fails before dispatch', async () => {
  const h = await setup()
  await writeFile(join(h.root, 'attachments'), 'not a directory')
  const request = { action: 'queue', id: 'unsaved', generation: await h.read(), text: '', images: [queuedFile] }
  expect(await h.send(request)).toEqual({ status: 'queued' })
  h.emit({ type: 'turn.completed' })
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id: request.id })).toEqual({ status: 'dropped' }))
  expect(h.agent.callsOf('send')).toHaveLength(0)
})

it('keeps the gateway available for Stop while a model change awaits its provider', async () => {
  const h = await setup()
  const page = await h.send({ action: 'read' })
  if (!('settings' in page) || !page.settings || !page.controls) throw new Error('Missing settings')
  const model = page.settings.models.find(m => m.id !== h.run.model)!.id
  const request = { action: 'sessionSetting', id: 'slow', generation: page.settings.generation, model }
  const receipt = { action: 'receipt', id: request.id }
  const hold = deferred()
  h.agent.setModel = () => hold.promise
  try {
    expect(await h.send(request)).toEqual({ status: 'updating' })
    expect(await h.send(receipt)).toEqual({ status: 'updating' })
    expect(await h.send({ action: 'stop', id: 'stop', generation: page.controls.generation, confirmed: true }))
      .toEqual({ status: 'stopRequested' })
  } finally {
    hold.resolve()
  }
  await vi.waitFor(async () => expect(await h.send(receipt)).toEqual({ status: 'updated' }))
})

it('keeps an unchanged queued turn asleep until its one expiry alarm', async () => {
  const h = await setup()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  const id = 'waiting'
  const queue = { action: 'queue', generation: await h.read(), text: 'Follow up', id }
  const before = vi.getTimerCount()
  expect(await h.send(queue)).toEqual({ status: 'queued' })
  await settle()
  expect(vi.getTimerCount()).toBe(before + 1)
  const reads = vi.spyOn(StatementSync.prototype, 'get')
  onTestFinished(() => { reads.mockRestore() })
  wakeFollowUps(h.deps.db, ['other'])
  await settle()
  vi.advanceTimersByTime(30 * 60_000 - 1)
  await settle()
  expect(reads).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  await settle()
  expect(vi.getTimerCount()).toBe(before)
  expect(await h.send({ action: 'receipt', id })).toEqual({ status: 'dropped' })
  expect(h.agent.callsOf('send')).toHaveLength(0)
})

it('delivers when a live voice hold ends after the completion wake', async () => {
  const h = await setup()
  const id = 'voice'
  expect(await h.send({ action: 'queue', generation: await h.read(), text: 'After voice', id })).toEqual({ status: 'queued' })
  const resume = deferred()
  const started = deferred()
  h.agent.resume = async () => { started.resolve(); await resume.promise }
  const hold = h.supervisor.holdForVoice(h.run.id, h.run.nativeRef!)
  await started.promise
  h.emit({ type: 'turn.completed' })
  wakeFollowUps(h.deps.db, [h.run.id])
  await settle()
  expect(h.agent.callsOf('send')).toHaveLength(0)
  resume.resolve()
  await hold
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id })).toEqual({ status: 'accepted' }))
  expect(h.agent.callsOf('send')).toHaveLength(1)
})

it('coalesces named queue wakeups and rechecks held messages before dispatch', async () => {
  const h = await setup()
  const id = 'held'
  expect(await h.send({ action: 'queue', generation: await h.read(), text: 'After review', id })).toEqual({ status: 'queued' })
  await settle()
  h.emit({ type: 'turn.completed' })
  const held = vi.spyOn(h.supervisor, 'heldFor').mockReturnValue([{ ...msg('Wait'), shells: [], error: null }])
  const wake = () => wakeFollowUps(h.deps.db, [h.run.id])
  wake()
  wake()
  await settle()
  expect(held).toHaveBeenCalledTimes(1)
  expect(h.agent.callsOf('send')).toHaveLength(0)
  held.mockRestore()
  wake()
  wake()
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id })).toEqual({ status: 'accepted' }))
  expect(h.agent.callsOf('send')).toHaveLength(1)
})

it('reads exactly one scoped queue receipt with an unchanged conversation', async () => {
  const h = await setup()
  const send = (raw: object) => h.home('phone', raw)
  const board = await send({ action: 'read' }) as { cards?: { session: string }[] }
  if (!board.cards?.length) throw new Error('Missing card')
  const session = board.cards[0]!.session
  const read = { action: 'read', session, trackTranscript: true }
  const before = await send(read) as { controls?: { generation: string }; transcriptDigest?: string }
  if (!before.controls || !before.transcriptDigest) throw new Error('Missing thread')
  expect(before).toMatchObject({ fastQueue: true })
  const id = randomUUID()
  const queue = { action: 'queue', session, generation: before.controls.generation, id, text: 'Follow up' }
  const refresh = { ...read, transcriptDigest: before.transcriptDigest, receiptID: id }
  const reads = vi.spyOn(StatementSync.prototype, 'get')
  onTestFinished(() => reads.mockRestore())
  const receiptReads = () => reads.mock.contexts.filter(context => (context as StatementSync).sourceSQL.includes('FROM mobile_receipts')).length
  expect(await send(read)).not.toHaveProperty('receiptStatus')
  expect(await send({ ...refresh, receiptID: `${session}:${id}` })).not.toHaveProperty('receiptStatus')
  expect(receiptReads()).toBe(0)
  expect(await send(refresh)).toMatchObject({ transcriptUnchanged: true, receiptID: id, receiptStatus: 'missing' })
  expect(receiptReads()).toBe(1)
  expect(await send(queue)).toEqual({ status: 'queued' })
  expect(await send(queue)).toEqual({ status: 'queued' })
  expect(await send({ ...queue, text: 'Changed' })).toEqual({ status: 'conflict' })
  reads.mockClear()
  expect(await send(refresh)).toMatchObject({ transcriptUnchanged: true, receiptID: id, receiptStatus: 'queued' })
  expect(receiptReads()).toBe(1)
  expect(await h.home('other', refresh)).toEqual({ status: 'denied' })
  const hold = deferred()
  const sent = deferred()
  const deliver = h.agent.send.bind(h.agent)
  h.agent.send = async (...args) => {
    await deliver(...args)
    sent.resolve()
    await hold.promise
  }
  h.emit({ type: 'turn.completed' })
  await sent.promise
  try {
    expect(await send(refresh)).toMatchObject({ receiptID: id, receiptStatus: 'sending' })
  } finally { hold.resolve() }
  await settle()
  expect(await send(refresh)).toMatchObject({ receiptID: id, receiptStatus: 'accepted' })
  expect(h.agent.callsOf('send')).toHaveLength(1)
  h.optOut()
  expect(await send(refresh)).not.toHaveProperty('fastQueue')
  expect(await send(refresh)).not.toHaveProperty('receiptStatus')
  expect(await send({ action: 'receipt', session, id })).toEqual({ status: 'accepted' })
})

it('keeps Gemini Stop, Queue and later idle replies available beside a saved Mac retry', async () => {
  const h = await setup('gemini')
  const { db } = h.deps
  const id = h.run.id
  const messageSeq = appendEvent(db, id, { type: 'message', role: 'user', text: 'Saved', final: true })
  appendEvent(db, id, { type: 'delivery.uncertain', messageSeq, text: 'Saved', savedForRetry: true })
  h.emit({ type: 'turn.completed' })
  await h.supervisor.continueRun(id, msg('Another message'))
  h.emit({ type: 'turn.started', turnId: 'turn-b' })
  expect(await h.send({ action: 'read' })).toMatchObject({ controls: { queue: true, stop: true } })
  h.emit({ type: 'turn.completed' })
  expect(await h.send({ action: 'reply', text: 'Independent reply', id: 'later' })).toMatchObject({ status: 'accepted' })
  expect(openDelivery(db, id)?.event.messageSeq).toBe(messageSeq)
  h.emit({ type: 'turn.completed' })
  appendEvent(db, id, { type: 'delivery.uncertain', text: 'Unverified' })
  expect(await h.send({ action: 'reply', text: 'Wait', id: 'blocked' })).toMatchObject({ status: 'busy' })
})

it.each(['replacement', 'approval', 'failure'] as const)('rechecks a queued turn at native write after %s', async reason => {
  const h = await setup()
  const request = { action: 'queue', generation: await h.read(), text: 'Follow up', id: 'guarded-queue' }
  const deliver = h.agent.send.bind(h.agent)
  const reads = vi.spyOn(StatementSync.prototype, 'get')
  onTestFinished(() => reads.mockRestore())
  const count = () => reads.mock.contexts.filter(context => (context as StatementSync).sourceSQL.includes('AS failed,')).length
  const checked = deferred<number>()
  h.agent.send = (id, message, signal) => {
    if (reason === 'replacement') h.emit({ type: 'turn.started', turnId: 'next' })
    else if (reason === 'approval') h.emit({ type: 'request.opened', providerRequestId: 'decision', kind: 'approval', prompt: {} })
    else h.emit({ type: 'run.failed', message: 'Synthetic failure' })
    const before = count()
    return deliver(id, message, signal).finally(() => checked.resolve(count() - before))
  }
  expect(await h.send(request)).toEqual({ status: 'queued' })
  expect(count()).toBe(1)
  const turn = reads.mock.contexts.map(context => (context as StatementSync).sourceSQL).find(sql => sql.includes('AS failed,'))!
  const plan = h.deps.db.prepare('EXPLAIN QUERY PLAN ' + turn).all(h.run.id)
  expect(plan.some(row => String(row.detail).includes('SEARCH events USING INDEX idx_events_user'))).toBe(true)
  await settle()
  expect(count()).toBe(2)
  wakeFollowUps(h.deps.db, ['unrelated'])
  await settle()
  expect(count()).toBe(2)
  h.emit({ type: 'turn.completed' })
  expect(await checked.promise).toBe(1)
  await settle()
  expect(await h.send({ action: 'receipt', id: request.id })).toEqual({ status: 'dropped' })
  expect(h.agent.callsOf('send')).toHaveLength(0)
})

it('bounds waiting follow-ups across sessions and admits one again after a drop', async () => {
  const h = await setup()
  const { db } = h.deps
  const offers = await Promise.all(Array.from({ length: 9 }, async (_, index) => {
    const run = createRun(db, { instruction: 'Fixture', provider: 'codex', folder: h.root, status: 'running',
      model: h.run.model, effort: null, permissionProfile: 'auto', nativeRef: `queue-${index}` })
    appendEvent(db, run.id, { type: 'turn.started', turnId: `turn-${index}` })
    const handle = mobileRun(h.deps, targetOf(run, true)!, 'phone', () => true, run.id)
    const send = (raw: object) => handle('phone', { session: run.id, ...raw })
    const view = await send({ action: 'read' })
    if (!('controls' in view) || !view.controls?.queue) throw new Error('Missing queue offer')
    return { send, request: { action: 'queue', id: randomUUID(), text: 'Fixture follow-up', generation: view.controls.generation } }
  }))
  try {
    for (const { send, request } of offers.slice(0, 8)) expect(await send(request)).toEqual({ status: 'queued' })
    const { send, request } = offers.at(-1)!
    expect(await send(request)).toEqual({ status: 'busy' })
    expect(await send({ action: 'receipt', id: request.id })).toEqual({ status: 'missing' })
    dropWaitingFollowUps(db)
    expect(await send(request)).toEqual({ status: 'queued' })
    expect(h.agent.callsOf('send')).toHaveLength(0)
  } finally { dropWaitingFollowUps(db) }
})
