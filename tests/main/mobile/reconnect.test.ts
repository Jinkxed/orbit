// @vitest-environment node
// Counts helper starts for "A process start is counted" (AGENTS.md): a stopped phone helper is started again by
// itself, on a capped backoff, and never after a deliberate stop. Waits run on a hand clock; nothing is timed.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as attachments from '../../../src/main/attachments'
import { MobileHost, reconnectWait } from '../../../src/main/mobile/host'
import { mobileHome } from '../../../src/main/mobile/home'
import { openDb } from '../../../src/main/store/db'
import { unlessAborted } from '../../../src/main/timeout'
import { deferred } from '../../deferred'
import { handClock } from '../dot/handClock'
import { pilot } from './host'

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)) }

// A stand-in for the orbit-mobile helper: it either listens (answers its start) or exits, as the test says.
function standIn() {
  const input = new PassThrough()
  const lines = createInterface({ input })[Symbol.asyncIterator]()
  let exit!: () => void
  const closed = new Promise<void>(resolve => { exit = resolve })
  let listen!: (address: string) => void
  const listening = new Promise<string>(resolve => { listen = resolve })
  const replies: object[] = []
  const pending: ReturnType<typeof deferred<object>>[] = []
  const stop = () => { input.end(); exit() }
  const pipe = {
    lines, closed, stop, send: (line: string) => {
      const reply = JSON.parse(line)
      replies.push(reply)
      pending.shift()?.resolve(reply)
    },
    start: () => Promise.race([listening.then(address => ({ address, identity: {} })),
      closed.then(() => { throw new Error('Mobile helper unavailable') })]),
  }
  return { pipe, replies, exit: stop, listen: () => listen('100.64.0.1'), request(request: object, peer = 'phone') {
    const reply = deferred<object>()
    pending.push(reply)
    input.write(JSON.stringify({ peer, request }) + '\n')
    return reply.promise
  } }
}

async function saved(options: { grant?: string } = {}) {
  const h = await pilot()
  onTestFinished(h.dispose)
  h.deps.db.exec("INSERT INTO mobile_grant(id, sealed) VALUES (1, X'01')")
  let grant = options.grant ?? JSON.stringify({ peer: 'phone', identity: {}, target: 'home' })
  let readable = true
  const vault = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text: string) => Buffer.from(text),
    decryptStringAsync: async () => {
      if (!readable) throw new Error('Keychain unavailable')
      return { result: grant, shouldReEncrypt: false }
    },
  }
  const helpers: ReturnType<typeof standIn>[] = []
  const time = handClock(0)
  let online = true
  const problem = vi.fn()
  const host = new MobileHost({ ...h.deps, claude: { currentRequest: () => undefined } } as never, vault as never,
    () => {
      const helper = standIn()
      helpers.push(helper)
      return helper.pipe as never
    }, problem, () => {}, time.clock, () => online)
  onTestFinished(() => host.stop())
  return {
    h, host, helpers, problem,
    // The pending retry's wait, or undefined when none is pending.
    wait: () => (time.pending() ? time.dueIn() : undefined),
    pending: time.pending,
    advance: time.advance,
    offline: (value: boolean) => { online = !value },
    unreadable: () => { readable = false },
    replace() {
      host.revoke()
      grant = JSON.stringify({ peer: 'replacement', identity: {}, target: 'home' })
      h.deps.db.exec("INSERT INTO mobile_grant(id, sealed) VALUES (1, X'02')")
      host.start()
    },
    // Lets the one pending wait run out, as its timer would.
    async fire() {
      expect(time.pending()).toBe(1)
      await time.advance(time.dueIn())
      await settle()
    },
    async connect() {
      await settle()
      helpers.at(-1)!.listen()
      await settle()
      expect(host.state).toBe('paired')
    },
    async crash() {
      helpers.at(-1)!.exit()
      await settle()
    },
  }
}

it('starts a saved pairing again after its helper exits, without a click', async () => {
  const t = await saved()
  t.host.start()
  await t.connect()
  await t.crash()
  expect(t.host.state).toBe('connecting')
  expect(t.host.retrying).toBe(true)
  expect(t.problem).not.toHaveBeenCalled()
  expect(t.wait()).toBe(reconnectWait.first)
  await t.fire()
  expect(t.helpers).toHaveLength(2)
  expect(t.host.retrying).toBe(false)
  await t.connect()
})

it('revoking the host aborts Start preparation without needing a second connection', async () => {
  const t = await saved()
  t.host.start()
  await t.connect()
  const pipe = t.helpers[0]!
  const page = await pipe.request({ action: 'read' }) as {
    projects: { id: string }[]; models: { id: string; effort: string }[]; revision: string
  }
  const entered = deferred<AbortSignal>()
  const release = deferred()
  const start = t.h.agent.start.bind(t.h.agent)
  t.h.agent.start = async (cfg, message, signal) => {
    entered.resolve(signal!)
    await release.promise
    signal!.throwIfAborted()
    return start(cfg, message, signal)
  }
  void pipe.request({ action: 'start', id: randomUUID(), pendingReceipt: true, text: 'Held',
    project: page.projects[0]!.id, model: page.models[0]!.id, effort: page.models[0]!.effort, revision: page.revision })
  const signal = await entered.promise
  try {
    expect(signal.aborted).toBe(false)
    t.host.revoke()
    expect(signal.aborted).toBe(true)
  } finally {
    release.resolve()
    await settle()
  }
  expect(t.h.agent.callsOf('start')).toHaveLength(1)
  expect(t.helpers).toHaveLength(1)
})

it.each(['start', 'reply'] as const)('pairs serial gateway responses while a %s is awaiting the native provider', async action => {
  const t = await saved()
  t.host.start()
  await t.connect()
  const pipe = t.helpers[0]!
  const page = await pipe.request({ action: 'read' }) as {
    cards: { session: string }[]; projects: { id: string }[]; models: { id: string; effort: string }[]; revision: string
  }
  const session = action === 'reply' ? page.cards[0]!.session : undefined
  const id = randomUUID()
  const raw = { action, id, session, pendingReceipt: true, text: 'Send this once', ...(action === 'start' ? {
    project: page.projects[0]!.id, model: page.models[0]!.id, effort: page.models[0]!.effort, revision: page.revision,
  } : {}) }
  const waiting = deferred()
  const begin = deferred()
  if (action === 'start') t.h.agent.beforeStartResolves = async () => { begin.resolve(); await waiting.promise }
  else {
    const send = t.h.agent.send.bind(t.h.agent)
    t.h.agent.send = async (...args) => { await send(...args); begin.resolve(); await waiting.promise }
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  try {
    const receipt = { action: 'receipt', id, session }
    const first = pipe.request(raw)
    const lookup = pipe.request(receipt)
    await begin.promise
    expect(pipe.replies).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(250)
    expect(await first).toEqual({ status: 'sending' })
    expect(await lookup).toEqual({ status: 'sending' })
    expect(await pipe.request(receipt, 'stranger')).toEqual({ status: 'denied' })
    expect(await pipe.request(raw)).toEqual({ status: 'sending' })
    expect(await pipe.request({ ...raw, text: 'Conflicting content' })).toEqual({ status: 'conflict' })
    expect(await pipe.request({ ...raw, pendingReceipt: undefined })).toEqual({ status: 'unknown' })
    expect(await pipe.request({ ...receipt, id: randomUUID() })).toEqual({ status: 'missing' })
    if (action === 'reply') expect(await pipe.request({ ...raw, id: randomUUID() })).toEqual({ status: 'busy' })
    waiting.resolve()
    await settle()
    const result = await pipe.request(receipt)
    expect(result).toMatchObject({ status: 'accepted' })
    expect(await pipe.request(raw)).toEqual(result)
    expect(t.h.agent.callsOf('start')).toHaveLength(action === 'start' ? 2 : 1)
    expect(t.h.agent.callsOf('send')).toHaveLength(action === 'reply' ? 1 : 0)
  } finally { waiting.resolve() }
})

it.each(['legacy', 'timeout', 'disconnect', 'disconnect after write', 'revoke'] as const)('keeps a slow reply receipt safe on %s', async outcome => {
  const t = await saved()
  t.host.start()
  await t.connect()
  const pipe = t.helpers[0]!
  const page = await pipe.request({ action: 'read' }) as { cards: { session: string }[] }
  const session = page.cards[0]!.session
  const id = randomUUID()
  const receipt = { action: 'receipt', id, session }
  const raw = { action: 'reply', id, session, text: 'Fixture reply', pendingReceipt: outcome !== 'legacy' }
  const started = deferred()
  const release = deferred()
  const send = t.h.agent.send.bind(t.h.agent)
  const completeBeforeHold = outcome === 'legacy' || outcome === 'timeout' || outcome === 'disconnect after write'
  t.h.agent.send = async (...args) => {
    if (completeBeforeHold) await send(...args)
    started.resolve()
    await release.promise
    if (outcome === 'timeout') throw new Error('Provider acknowledgement timed out')
    if (!completeBeforeHold) await send(...args)
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  try {
    const result = pipe.request(raw)
    await started.promise
    await vi.advanceTimersByTimeAsync(250)
    if (outcome === 'legacy') {
      expect(pipe.replies).toHaveLength(1)
      release.resolve()
      expect(await result).toEqual({ status: 'accepted' })
      return
    }
    expect(await result).toEqual({ status: 'sending' })
    if (outcome === 'revoke') t.host.revoke()
    else if (outcome.startsWith('disconnect')) t.host.stop()
    release.resolve()
    await settle()
    if (outcome === 'timeout') {
      expect(await pipe.request(receipt)).toEqual({ status: 'unknown' })
      expect(await pipe.request(raw)).toEqual({ status: 'unknown' })
    } else {
      // A new database handle models a restart with only durable receipt state.
      const db = openDb(join(t.h.root, 'pilot.db'))
      try {
        const reopened = mobileHome({ ...t.h.deps, db, claude: { currentRequest: () => undefined } }, 'phone', () => true)
        expect(await reopened('phone', receipt)).toEqual({ status: outcome === 'revoke' ? 'missing' : 'unknown' })
        if (outcome !== 'revoke') expect(await reopened('phone', raw)).toEqual({ status: 'unknown' })
      } finally { db.close() }
    }
    expect(t.h.agent.callsOf('send')).toHaveLength(completeBeforeHold ? 1 : 0)
  } finally { release.resolve() }
})

it.each(['attachments', 'resume'] as const)('lets a replacement grant reply while revoked work is held at %s', async stage => {
  const t = await saved()
  t.host.start()
  await t.connect()
  const old = t.helpers[0]!
  const page = await old.request({ action: 'read' }) as { cards: { session: string }[] }
  const session = page.cards[0]!.session
  const id = randomUUID()
  const raw = { action: 'reply', id, session, text: 'Old draft', pendingReceipt: true }
  const receipt = { action: 'receipt', id, session }
  const entered = deferred()
  const held = deferred()
  const acknowledged = deferred()
  const sent = deferred()
  let aborted = false
  if (stage === 'attachments') {
    const save = vi.spyOn(attachments, 'saveAttachments').mockImplementationOnce(async () => {
      entered.resolve()
      await held.promise
      return []
    })
    onTestFinished(() => save.mockRestore())
  } else {
    const resume = t.h.agent.resume.bind(t.h.agent)
    vi.spyOn(t.h.agent, 'resume').mockImplementationOnce(async (cfg, signal) => {
      entered.resolve()
      try { await unlessAborted(held.promise, signal) } finally { aborted = signal?.aborted === true }
      await resume(cfg, signal)
    })
  }
  const send = t.h.agent.send.bind(t.h.agent)
  t.h.agent.send = async (...args) => { await send(...args); sent.resolve(); await acknowledged.promise }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  try {
    const waiting = old.request(raw)
    await entered.promise
    await vi.advanceTimersByTimeAsync(250)
    expect(await waiting).toEqual({ status: 'sending' })
    t.replace()
    await t.connect()
    const next = t.helpers.at(-1)!
    const ask = (request: object) => next.request(request, 'replacement')
    expect(await ask(receipt)).toEqual({ status: 'missing' })
    if (stage === 'resume') expect(aborted).toBe(true)
    const fresh = { ...raw, text: 'Replacement draft' }
    const replacing = ask(fresh)
    await settle()
    await vi.advanceTimersByTimeAsync(250)
    expect(await replacing).toEqual({ status: 'sending' })
    await sent.promise
    held.resolve()
    await settle()
    expect(await ask(receipt)).toEqual({ status: 'sending' })
    acknowledged.resolve()
    await settle()
    expect(await ask(receipt)).toEqual({ status: 'accepted' })
    expect(await ask(fresh)).toEqual({ status: 'accepted' })
    expect(t.h.agent.callsOf('send')).toMatchObject([{ text: 'Replacement draft' }])
  } finally {
    held.resolve()
    acknowledged.resolve()
  }
})

it('starts the helper once per failure, doubling the wait up to its cap', async () => {
  const t = await saved()
  t.host.start()
  await settle()
  const failures = 12
  const waits: number[] = []
  for (let i = 0; i < failures; i++) {
    await t.crash()
    expect(t.helpers).toHaveLength(i + 1)
    waits.push(t.wait()!)
    await t.fire()
  }
  // One start at launch and one per retry: never two for one failure.
  expect(t.helpers).toHaveLength(failures + 1)
  expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000, 300_000, 300_000, 300_000])
  expect(Math.max(...waits)).toBe(reconnectWait.cap)
  expect(t.problem).not.toHaveBeenCalled()
})

it('resets the wait after a connection that held, and keeps growing it after one that did not', async () => {
  const t = await saved()
  t.host.start()
  await settle()
  for (let i = 0; i < 3; i++) {
    await t.crash()
    await t.fire()
  }
  await t.connect()
  await t.advance(reconnectWait.held - 1)
  await t.crash()
  expect(t.wait()).toBe(40_000)
  await t.fire()
  await t.connect()
  await t.advance(reconnectWait.held)
  await t.crash()
  expect(t.wait()).toBe(reconnectWait.first)
})

it.each([
  ['cancel or quit', 'connected'],
  ['cancel or quit', 'retrying'],
  ['remove the pairing', 'connected'],
  ['remove the pairing', 'retrying'],
] as const)('never starts the helper after a deliberate stop (%s while %s)', async (stop, when) => {
  const t = await saved()
  t.host.start()
  await t.connect()
  if (when === 'retrying') await t.crash()
  if (stop === 'cancel or quit') t.host.stop()
  else t.host.revoke()
  await settle()
  expect(t.pending()).toBe(0)
  await t.advance(reconnectWait.cap * 10)
  await settle()
  expect(t.helpers).toHaveLength(1)
  expect(t.host.retrying).toBe(false)
  expect(t.host.state).toBe(stop === 'cancel or quit' ? 'offline' : 'off')
})

it('reconnects at once on a manual Reconnect during a pending retry, starting one helper and resetting the wait', async () => {
  const t = await saved()
  t.host.start()
  await settle()
  for (let i = 0; i < 3; i++) {
    await t.crash()
    if (i < 2) await t.fire()
  }
  expect(t.wait()).toBe(20_000)
  t.host.start()
  t.host.start()
  await settle()
  expect(t.helpers).toHaveLength(4)
  expect(t.pending()).toBe(0)
  await t.crash()
  expect(t.wait()).toBe(reconnectWait.first)
})

it('starts nothing while the Mac is offline, checking less often, and tries again promptly after a wake', async () => {
  const t = await saved()
  t.host.start()
  await t.connect()
  await t.crash()
  t.offline(true)
  const checks: number[] = []
  for (let i = 0; i < 8; i++) {
    checks.push(t.wait()!)
    await t.fire()
  }
  expect(checks).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000])
  expect(t.helpers).toHaveLength(1)
  expect(t.host.retrying).toBe(true)
  t.offline(false)
  await t.fire()
  expect(t.helpers).toHaveLength(2)
  // The offline checks counted no failures: the next wait follows the one failure so far.
  await t.crash()
  expect(t.wait()).toBe(10_000)
  await t.fire()
  await t.crash()
  expect(t.wait()).toBe(20_000)
  t.host.wake()
  expect(t.wait()).toBe(reconnectWait.first)
  await t.fire()
  expect(t.helpers).toHaveLength(4)
  // A wake says nothing about the helper: a failure after it waits on from the failures before it.
  await t.crash()
  expect(t.wait()).toBe(40_000)
  await t.fire()
  await t.connect()
  // A wake with nothing pending starts nothing.
  t.host.wake()
  expect(t.pending()).toBe(0)
  expect(t.helpers).toHaveLength(5)
})

it('reports a saved pairing it cannot read instead of retrying it', async () => {
  const t = await saved({ grant: JSON.stringify({ peer: 'phone', identity: {}, target: { type: 'run', id: 'gone' } }) })
  t.host.start()
  await settle()
  expect(t.host.state).toBe('offline')
  expect(t.helpers).toHaveLength(0)
  expect(t.pending()).toBe(0)
  expect(t.problem).toHaveBeenCalledTimes(1)
})

it('goes quietly offline, with no dialog, when an automatic retry cannot read the saved pairing', async () => {
  const t = await saved()
  t.host.start()
  await t.connect()
  await t.crash()
  t.unreadable()
  await t.fire()
  expect(t.host.state).toBe('offline')
  expect(t.helpers).toHaveLength(1)
  expect(t.pending()).toBe(0)
  expect(t.problem).not.toHaveBeenCalled()
  // A Reconnect the person asks for still explains the failure.
  t.host.start()
  await settle()
  expect(t.problem).toHaveBeenCalledTimes(1)
})

it('never retries a pairing that did not finish', async () => {
  const t = await saved()
  t.h.deps.db.exec('DELETE FROM mobile_grant')
  t.host.start('home')
  await settle()
  t.helpers[0]!.exit()
  await settle()
  expect(t.host.state).toBe('off')
  expect(t.pending()).toBe(0)
  expect(t.problem).toHaveBeenCalledTimes(1)
})
