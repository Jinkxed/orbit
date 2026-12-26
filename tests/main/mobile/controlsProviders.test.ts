// @vitest-environment node
import { expect, it, onTestFinished } from 'vitest'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { mobileRun, targetOf, type MobileDeps } from '../../../src/main/mobile/run'
import { CodexAdapter } from '../../../src/main/providers/codex/adapter'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { GeminiAdapter } from '../../../src/main/providers/gemini/adapter'
import { RequestChangedError } from '../../../src/main/providers/types'
import { openDb } from '../../../src/main/store/db'
import { getRun, listOpenPendingForRun } from '../../../src/main/store/runs'
import { RunSupervisor } from '../../../src/main/supervisor'
import { useTempOrbitHome } from '../../processes'
import { msg } from '../helpers'
import { FakeAcpAgent, loadAcpFixture } from '../providers/fakeAcpAgent'
import { FakeAppServer, HOLD, loadFixture, noSkills } from '../providers/fakeAppServer'

useTempOrbitHome()

async function setup(provider: 'codex' | 'gemini') {
  const root = process.env.ORBIT_HOME!
  const db = openDb(':memory:')
  const server = new FakeAppServer(loadFixture('simple'))
  const acp = new FakeAcpAgent(loadAcpFixture('acp-write-and-run'))
  server.handlers.set('thread/start', () => ({ thread: { id: 'thread' } }))
  server.handlers.set('turn/start', () => ({ turn: { id: 'turn-a' } }))
  acp.handlers.set('session/prompt', () => HOLD)
  const codex = new CodexAdapter({ binPath: '/fake/codex', spawn: () => server, injectSkills: noSkills })
  const gemini = new GeminiAdapter({ binPath: '/fake/agy', spawn: () => acp.spawn(), instanceId: 'fixture', injectSkills: noSkills })
  const supervisor = new RunSupervisor(db, { codex, gemini,
    claude: new FakeAdapter('claude'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
  onTestFinished(async () => {
    if (provider === 'codex') await codex.closeForSmoke()
    else await gemini.dispose()
    db.close()
  })
  const run = await supervisor.startRun(provider, msg('Check the totals'), { folder: root })
  const target = targetOf(run, true)!
  const turn = (id: string) => server.emitLine({ method: 'turn/started', params: { threadId: target.nativeRef,
    turn: { id, status: 'inProgress', items: [], error: null } } })
  if (provider === 'codex') turn('turn-a')
  const deps: MobileDeps = { db, supervisor, codex, gemini, claude: { currentRequest: () => undefined },
    interactive: () => true, home: root, sources: [], folderChecks: macOSBlocks() }
  const send = (request: object) => mobileRun(deps, target, 'phone', () => true, 'card')('phone', { session: 'card', ...request })
  const prompt = async () => {
    const page = await send({ action: 'read' })
    if (!('prompt' in page) || !page.prompt) throw new Error('Missing live prompt')
    return page.prompt
  }
  return { codex, gemini, server, acp, run, db, turn, target, send, prompt,
    provider: provider === 'codex' ? codex : gemini }
}

it.each(['codex', 'gemini'] as const)('pins %s Allow once to the displayed live delivery', async provider => {
  const h = await setup(provider)
  const device = provider === 'codex' ? h.server : h.acp
  const nativeRef = h.target.nativeRef
  const ids = provider === 'codex' ? [40, 41] as const : [40, 40] as const
  const show = (index: 0 | 1, command: string) => device.emitLine({ id: ids[index], jsonrpc: '2.0',
    ...(provider === 'codex' ? { method: 'item/commandExecution/requestApproval', params: {
      threadId: nativeRef, turnId: 'turn-a', itemId: 'exec', command, cwd: h.run.folder,
      availableDecisions: ['accept', 'decline'],
    } } : { method: 'session/request_permission', params: {
      sessionId: nativeRef, options: [{ optionId: 'allow', kind: 'allow_once' }],
      toolCall: { kind: 'execute', rawInput: { CommandLine: command } },
    } }),
  })
  show(0, 'pwd')
  const original = await h.prompt()
  const key = listOpenPendingForRun(h.db, h.run.id)[0]!.providerRequestId
  const firstDelivery = h.provider.currentRequest(h.run.id, key)!
  show(1, 'printf replacement')
  const latest = await h.prompt()
  expect(latest).toMatchObject({ kind: 'approval', details: expect.stringContaining('printf replacement') })
  expect(latest.generation).not.toBe(original.generation)
  if (provider === 'codex') h.server.emitLine({ method: 'serverRequest/resolved', params: { threadId: nativeRef, requestId: ids[0] } })
  expect(await h.prompt()).toEqual(latest)
  expect(listOpenPendingForRun(h.db, h.run.id)).toHaveLength(1)
  await expect(h.provider.answer(h.run.id, key, { kind: 'approval', decision: 'accept' }, firstDelivery.generation))
    .rejects.toBeInstanceOf(RequestChangedError)
  const request = { action: 'allowOnce', id: 'allow', generation: original.generation }
  expect(await h.send(request)).toEqual({ status: 'stale' })
  expect(device.responsesTo(ids[0])).toHaveLength(0)
  expect(device.responsesTo(ids[1])).toHaveLength(0)
  expect(await h.send({ ...request, generation: latest.generation })).toEqual({ status: 'answered' })
  expect(device.responsesTo(ids[1])).toHaveLength(1)
})

it('targets the named Codex turn and leaves a replacement running when its start beats the Stop receipt', async () => {
  const h = await setup('codex')
  h.server.handlers.set('turn/interrupt', () => {
    h.turn('turn-b')
    h.server.emitLine({ method: 'turn/completed', params: { threadId: h.target.nativeRef,
      turn: { id: 'turn-a', status: 'interrupted', items: [], error: null } } })
    return {}
  })
  const page = await h.send({ action: 'read' })
  if (!('controls' in page) || !page.controls?.stop) throw new Error('Missing guarded Stop')
  expect(await h.send({ action: 'stop', id: 'stop', generation: page.controls.generation, confirmed: true }))
    .toEqual({ status: 'stopRequested' })
  expect(h.server.sent('turn/interrupt')).toMatchObject([{ params: { threadId: h.target.nativeRef, turnId: 'turn-a' } }])
  expect(getRun(h.db, h.run.id)).toMatchObject({ status: 'running' })
  expect(h.codex.currentStopTurn(h.run.id, h.target.nativeRef)).toBe('turn-b')
})

it('cancels the displayed Gemini turn once on its owning session', async () => {
  const h = await setup('gemini')
  const page = await h.send({ action: 'read' })
  if (!('controls' in page) || !page.controls?.stop) throw new Error('Missing guarded Stop')
  const request = { action: 'stop', id: 'stop', generation: page.controls.generation, confirmed: true }
  expect(await h.send(request)).toEqual({ status: 'stopRequested' })
  expect(await h.send(request)).toEqual({ status: 'stopRequested' })
  expect(h.acp.sent('session/cancel')).toMatchObject([{ params: { sessionId: h.target.nativeRef } }])
  expect(getRun(h.db, h.run.id)).toMatchObject({ status: 'interrupted' })
})

it('drops a phone follow-up if Codex reports the interrupted turn finished before acknowledging Stop', async () => {
  const h = await setup('codex')
  const page = await h.send({ action: 'read' })
  if (!('controls' in page) || !page.controls?.stop) throw new Error('Missing guarded Stop')
  const generation = page.controls.generation
  expect(await h.send({ action: 'queue', id: 'follow-up', text: 'Review the totals again', generation })).toEqual({ status: 'queued' })
  h.server.handlers.set('turn/interrupt', () => {
    h.server.emitLine({ method: 'turn/completed', params: { threadId: h.target.nativeRef,
      turn: { id: 'turn-a', status: 'interrupted', items: [], error: null } } })
    return {}
  })
  expect(await h.send({ action: 'stop', id: 'stop', generation, confirmed: true })).toEqual({ status: 'stopRequested' })
  expect(await h.send({ action: 'receipt', id: 'follow-up' })).toEqual({ status: 'dropped' })
  expect(h.server.sent('turn/start')).toHaveLength(1)
})
