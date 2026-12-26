// @vitest-environment node
import { tmpdir } from 'node:os'
import { StatementSync, type DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promptText } from '../../../src/main/providers/claude/history'
import { CodexAdapter, ticketContext, userInput } from '../../../src/main/providers/codex/adapter'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { userRequestParts } from '../../../src/main/providers/gemini/transcript'
import { DeliveryCancelledError, StoppedBeforeSendError, type ProviderAdapter } from '../../../src/main/providers/types'
import { reconcileRun } from '../../../src/main/recovery'
import { capabilityRunKey } from '../../../src/main/sessionTools/capabilityUpdates'
import { openDb } from '../../../src/main/store/db'
import { getRun, lastUserTurn, listEventsForRun, openDelivery } from '../../../src/main/store/runs'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { addItem, setSession } from '../../../src/main/store/shifts'
import { RunSupervisor } from '../../../src/main/supervisor'
import { CAPABILITIES, CAPABILITY_VERSION, capabilityVersion } from '../../../src/shared/capabilities'
import { DELEGATION_KEY, parseDelegation } from '../../../src/shared/delegation'
import { CAPABILITY_NOTICE, DELEGATION_OPENER, withoutDelegation, withoutOrbitContext } from '../../../src/shared/orbitContext'
import { isSettingKey, isWindowSettingKey } from '../../../src/shared/settingKeys'
import { CLI_PROVIDERS, type Provider } from '../../../src/shared/types'
import { deferred } from '../../deferred'
import { msg } from '../helpers'
import { FakeAppServer, loadFixture, noSkills, serveThreadHistory } from '../providers/fakeAppServer'

const folder = tmpdir()
let db: DatabaseSync
let tools: boolean
let adapters: Record<Provider, FakeAdapter>
let sup: RunSupervisor

function restart() {
  adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }
  sup = new RunSupervisor(db, adapters, () => {}, {}, { sessionTools: () => tools })
}

beforeEach(() => {
  db = openDb(':memory:')
  tools = true
  restart()
})

afterEach(() => {
  vi.restoreAllMocks()
  db.close()
})

const seen = (id: string) => getSetting(db, capabilityRunKey(id))
const previous = (id: string, version = 'previous') => setSetting(db, capabilityRunKey(id), version)

/** Read the provider copy back through Codex's history parser, including its separate policy part. */
async function codexTurn(text: string) {
  const server = new FakeAppServer(loadFixture('simple'))
  const content = [...userInput(msg(text)), ticketContext]
  const items = [{ id: 'user', type: 'userMessage', content }]
  const turns = [{ id: 'turn', status: 'completed', startedAt: 1, completedAt: 2, items }]
  serveThreadHistory(server, () => ({ thread: { id: 'thread', createdAt: 1, updatedAt: 2, turns } }))
  const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: '/fake/codex', env: {}, spawn: () => server })
  try {
    return (await adapter.readHistory('thread'))!.turns[0]!
  } finally {
    await adapter.dispose()
  }
}

describe.each(CLI_PROVIDERS)('%s capability updates', (provider) => {
  const start = () => sup.startRun(provider, msg('Initial task'), { folder })
  const finish = (id: string) => adapters[provider].emit(id, { type: 'turn.completed' })
  const sent = () => adapters[provider].callsOf('send').at(-1)!.text

  it('adds zero bytes on launch and unchanged sends, with one keyed read and no repeat write per send', async () => {
    const { id } = await start()
    expect(adapters[provider].callsOf('start')[0]?.firstMessage).toBe('Initial task')
    const key = capabilityRunKey(id)
    expect(isSettingKey(key)).toBe(true)
    expect(isWindowSettingKey(key)).toBe(false)
    expect(seen(id)).toBe(CAPABILITY_VERSION)
    finish(id)
    restart()
    const reads = vi.spyOn(StatementSync.prototype, 'get')
    const writes = vi.spyOn(StatementSync.prototype, 'run')
    for (const text of ['First reply', 'Second reply']) {
      await sup.continueRun(id, msg(text))
      expect(sent()).toBe(text)
      finish(id)
    }
    const forRun = ([k]: unknown[]) => k === key
    expect(reads.mock.calls.filter(forRun)).toEqual([[key], [key]])
    expect(writes.mock.calls.filter(forRun)).toEqual([])
  })

  it.each([
    ['revision', capabilityVersion(CAPABILITIES.map((entry, i) => i ? entry : { ...entry, revision: entry.revision + 1 }))],
    ['addition', capabilityVersion(CAPABILITIES.slice(1))],
    ['removal', capabilityVersion([...CAPABILITIES, { id: 'retired-feature', revision: 1 }])],
  ])('sends one generic notice after a registry %s and keeps the original message for recovery', async (_, version) => {
    const { id } = await start()
    finish(id)
    previous(id, version)
    const request = { ...msg('Continue'), composerRequest: 'Continue', mentions: ['example'] }
    await sup.continueRun(id, request)
    expect(sent()).toBe('Continue\n\n' + CAPABILITY_NOTICE)
    expect(sent()).toContain('orbit_capabilities if listed')
    expect(sent()).toMatch(/reconnect.*relaunch/)
    expect(sent()).not.toContain('retired-feature')
    expect(Buffer.byteLength(sent()) - Buffer.byteLength(request.text)).toBeLessThan(240)
    expect(withoutOrbitContext(sent())).toBe('Continue')
    expect(seen(id)).toBe(CAPABILITY_VERSION)
    expect(listEventsForRun(db, id).at(-1)).toMatchObject({ text: 'Continue', composerRequest: 'Continue', mentions: ['example'] })
    const userText = provider === 'claude' ? promptText({ type: 'user', message: { content: sent() } })
      : provider === 'gemini' ? userRequestParts('<USER_REQUEST>' + sent() + '</USER_REQUEST>').text
      : (await codexTurn(sent())).userText
    expect(reconcileRun(lastUserTurn(db, id), {
      precision: 'ms', lastActivityAt: null, turns: [{ userText, status: 'completed', assistantFinal: 'Done', startedAt: null, endedAt: null }],
    })).toEqual({ kind: 'recovered', assistantFinal: 'Done' })
    finish(id)
    restart()
    await sup.continueRun(id, msg('Next'))
    expect(sent()).toBe('Next')
  })

  it('waits for an eligible prompt on an unmarked session, including after tools are reconnected', async () => {
    tools = false
    const { id } = await start()
    finish(id)
    await sup.continueRun(id, msg('No tools'))
    expect(sent()).toBe('No tools')
    finish(id)
    tools = true
    await sup.continueRun(id, { ...msg('/compact'), command: { name: 'compact', args: '' } })
    expect(sent()).toBe('/compact')
    expect(seen(id)).toBeNull()
    finish(id)
    await sup.continueRun(id, msg('Now'))
    expect(sent()).toBe('Now\n\n' + CAPABILITY_NOTICE)
    finish(id)
    await sup.continueRun(id, msg('Again'))
    expect(sent()).toBe('Again')
  })

  it('leaves a failed send pending for Send again, without saving the notice or changing the attachments', async () => {
    const { id } = await start()
    finish(id)
    previous(id)
    const images = [{ mediaType: 'image/png' as const, path: '/synthetic/card.png' }]
    adapters[provider].sendError = new StoppedBeforeSendError()
    await expect(sup.continueRun(id, { text: '', images })).rejects.toThrow(StoppedBeforeSendError)
    expect(seen(id)).toBe('previous')
    expect(openDelivery(db, id)?.event).toMatchObject({ type: 'delivery.uncertain', text: '' })
    adapters[provider].sendError = undefined
    expect(await sup.resolveDelivery(id, 'resend')).toEqual({ ok: true })
    expect(adapters[provider].callsOf('send').at(-1)).toMatchObject({ text: CAPABILITY_NOTICE, images })
    expect(lastUserTurn(db, id).lastUserText).toBe('')
    expect(seen(id)).toBe(CAPABILITY_VERSION)
  })

  it('never advances a refused launch or withdrawn approval', async () => {
    const adapter = adapters[provider]
    adapter.startError = new Error('Launch failed')
    expect(seen((await start()).id)).toBeNull()
    adapter.startError = undefined
    const { id } = await start()
    finish(id)
    previous(id)
    await expect(sup.continueRun(id, msg('Withheld'), (dispatch) => {
      if (dispatch) throw new DeliveryCancelledError('Withdrawn')
    })).rejects.toThrow('Withdrawn')
    expect(adapter.callsOf('send')).toEqual([])
    expect(seen(id)).toBe('previous')
    expect(getRun(db, id)?.status).toBe('idle')
    await sup.continueRun(id, msg('Allowed'))
    expect(sent()).toBe('Allowed\n\n' + CAPABILITY_NOTICE)
  })

  it('checks the version when a held reply reaches the adapter and writes once', async () => {
    const { id } = await start()
    await sup.continueRun(id, { ...msg('/compact'), command: { name: 'compact', args: '' } })
    await sup.continueRun(id, msg('Held reply'))
    expect(adapters[provider].callsOf('send')).toEqual([])
    expect(sup.heldFor(id).map(reply => reply.text)).toEqual(['/compact', 'Held reply'])
    previous(id)
    const writes = vi.spyOn(StatementSync.prototype, 'run')
    finish(id)
    await vi.waitFor(() => expect(sent()).toBe('/compact'))
    expect(seen(id)).toBe('previous')
    finish(id)
    await vi.waitFor(() => expect(seen(id)).toBe(CAPABILITY_VERSION))
    expect(sent()).toBe('Held reply\n\n' + CAPABILITY_NOTICE)
    const key = capabilityRunKey(id)
    expect(writes.mock.calls.filter(([k]: unknown[]) => k === key)).toEqual([[key, CAPABILITY_VERSION]])
  })
})

it('commits the Gemini notice only when the queued prompt succeeds and retries after a refusal', async () => {
  const { id } = await sup.startRun('gemini', msg('Begin'), { folder })
  const adapter = adapters.gemini
  adapter.emit(id, { type: 'turn.completed' })
  previous(id)
  const send = adapter.send.bind(adapter)
  let confirm!: (accepted: boolean) => void
  vi.spyOn(adapter as ProviderAdapter, 'send').mockImplementation(async (runId, message, signal) => {
    message.deliveryResult!(new Promise(resolve => { confirm = resolve }))
    await send(runId, message, signal)
  })
  for (const accepted of [false, true]) {
    await sup.continueRun(id, msg('Continue'))
    expect(adapter.callsOf('send').at(-1)?.text).toBe('Continue\n\n' + CAPABILITY_NOTICE)
    expect(seen(id)).toBe('previous')
    confirm(accepted)
    await Promise.resolve()
    expect(seen(id)).toBe(accepted ? CAPABILITY_VERSION : 'previous')
    adapter.emit(id, { type: 'turn.completed' })
  }
})

it('keeps the update when a Codex steer starts a new turn and leaves skill arguments intact', async () => {
  const { id } = await sup.startRun('codex', msg('Begin'), { folder })
  previous(id)
  const adapter = adapters.codex
  const send = adapter.send.bind(adapter)
  vi.spyOn(adapter as ProviderAdapter, 'send').mockImplementationOnce((runId, message, signal, onNewTurn) => {
    expect(message.text).toBe('Change scope\n\n' + CAPABILITY_NOTICE)
    return send(runId, onNewTurn!(), signal)
  })
  await sup.continueRun(id, msg('Change scope'))
  expect(adapter.callsOf('send')[0]?.text).toBe('Change scope\n\n' + CAPABILITY_NOTICE)
  adapter.emit(id, { type: 'turn.completed' })
  previous(id)
  const command = { name: 'example', args: 'task' }
  await sup.continueRun(id, { ...msg('/example task'), command })
  expect(adapter.callsOf('send').at(-1)).toMatchObject({ command, text: '/example task\n\n' + CAPABILITY_NOTICE })
})

it('keeps a fork, a delegated worker and a shift repair independent of their source', async () => {
  const provider = 'claude'
  setSetting(db, DELEGATION_KEY, JSON.stringify({ ...parseDelegation(null), strategy: 'balanced' }))
  const source = await sup.startRun(provider, msg('Original'), { folder })
  const parentRef = provider + ':' + source.nativeRef
  previous(source.id)
  const item = addItem(db, { task: 'Run checks', folder, model: null, effort: null, check: '', sourceRunId: source.id, groupId: null })
  const fork = await sup.startRun(provider, msg('Fork'), { folder, parentRef, forkFrom: { provider, nativeRef: source.nativeRef! } })
  const side = await sup.startRun(provider, msg('Side'), { folder, parentRef, onCreated: (run) => {
    db.prepare("INSERT INTO delegation_workers(run_id, lead_id, seq, role) VALUES (?, ?, 1, 'execute')").run(run.id, source.id)
  } })
  const shift = await sup.startRun(provider, msg('Shift'), { folder, parentRef, firstMessage: 'Run checks', onCreated: (run) => setSession(db, item.id, run.id) })
  for (const run of [fork, side, shift]) {
    expect(seen(run.id)).toBe(CAPABILITY_VERSION)
    const adapter = adapters[provider]
    expect(adapter.callsOf('start').find(c => c.cfg.runId === run.id)?.firstMessage).not.toContain('orbit_capabilities')
    adapter.emit(run.id, { type: 'turn.completed' })
    previous(run.id)
    await sup.continueRun(run.id, { ...msg('Follow up'), ...(run === shift && { shiftRepair: true as const }) })
    const prompt = adapter.callsOf('send').at(-1)!.text
    if (run === side) expect(prompt).toContain('Never delegate')
    if (run === shift) expect(prompt).toContain('same shift request and worker budget')
    expect(prompt).toContain(CAPABILITY_NOTICE)
    expect(withoutDelegation(prompt)).toBe('Follow up')
    expect(seen(run.id)).toBe(CAPABILITY_VERSION)
  }
  expect(seen(source.id)).toBe('previous')
})

it('attaches a single update across overlapping steers', async () => {
  const { id } = await sup.startRun('claude', msg('Begin'), { folder })
  previous(id)
  const started = deferred()
  const release = deferred()
  const adapter = adapters.claude
  const send = adapter.send.bind(adapter)
  vi.spyOn(adapter, 'send').mockImplementationOnce(async (...args) => {
    await send(...args)
    started.resolve()
    await release.promise
  })
  const first = sup.continueRun(id, msg('One'))
  await started.promise
  try {
    await sup.continueRun(id, msg('Two'))
    expect(seen(id)).toBe('previous')
    expect(adapter.callsOf('send').map(c => c.text)).toEqual(['One\n\n' + CAPABILITY_NOTICE, 'Two'])
  } finally {
    release.resolve()
    await first
  }
  expect(seen(id)).toBe(CAPABILITY_VERSION)
})

it.each(['gemini', 'codex'] as const)('distinguishes a quoted notice from an earlier annotated reply on %s', async provider => {
  const { id } = await sup.startRun(provider, msg('Initial'), { folder })
  const adapter = adapters[provider]
  adapter.emit(id, { type: 'turn.completed' })
  previous(id)
  await sup.continueRun(id, msg('Inspect.'))
  const annotated = adapter.callsOf('send').at(-1)!.text
  expect(annotated).toBe('Inspect.\n\n' + CAPABILITY_NOTICE)
  adapter.emit(id, { type: 'turn.completed' })
  await sup.continueRun(id, msg(annotated))
  const quote = adapter.callsOf('send').at(-1)!.text
  expect(quote).not.toBe(annotated)
  const stored = lastUserTurn(db, id)
  expect(stored.lastUserText).toBe(annotated)
  for (const text of [quote, annotated]) {
    const userText = provider === 'codex' ? (await codexTurn(text)).userText : userRequestParts(text).text
    const result = reconcileRun(stored, {
      precision: 'ms', lastActivityAt: null, turns: [{ userText, status: 'completed', assistantFinal: 'OK', startedAt: null, endedAt: null }],
    })
    expect(result.kind === 'recovered').toBe(text === quote)
  }
  const example = 'Quote\n\n<orbit_context>\nOrbit capabilities changed. Example only.\n</orbit_context>'
  expect(withoutDelegation(example)).toBe(example)
})

it('preserves historical delegation, stored context and truncated Claude previews', () => {
  const policy = DELEGATION_OPENER + '\nEarlier policy\n</orbit_context>'
  const original = 'Task\n\n<orbit_context>\nContext from Orbit\n</orbit_context>'
  expect(withoutDelegation(original + '\n\n' + policy)).toBe(original)
  expect(withoutDelegation(original + '\n\n' + CAPABILITY_NOTICE + '\n\n' + policy)).toBe(original)
  for (const tail of [
    '<orbit_context> Orbit cap…',
    '<orbit_context> Orbit capabilities changed. Use only listed tools. Check orbit_ca…',
    CAPABILITY_NOTICE + ' <orbit_context> Orbit deleg…',
  ]) {
    const result = reconcileRun({ lastUserText: 'Task', lastUserAt: null, isFirst: false, hasLaterEvent: false }, {
      precision: 'ms', lastActivityAt: null, turns: [{ userText: 'Task ' + tail, status: 'completed', assistantFinal: 'OK', startedAt: null, endedAt: null }],
    })
    expect(result).toMatchObject({ kind: 'recovered' })
  }
})
