// @vitest-environment node
// Counts helper starts for "A process start is counted" (AGENTS.md): a stopped phone helper is started again by
// itself, on a capped backoff, and never after a deliberate stop. Waits run on a hand clock; nothing is timed.
import { expect, it, onTestFinished, vi } from 'vitest'
import { MobileHost, reconnectWait } from '../../../src/main/mobile/host'
import { handClock } from '../dot/handClock'
import { pilot } from './host'

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)) }

// A stand-in for the orbit-mobile helper: it either listens (answers its start) or exits, as the test says.
function standIn() {
  let exit!: () => void
  const closed = new Promise<void>(resolve => { exit = resolve })
  let listen!: (address: string) => void
  const listening = new Promise<string>(resolve => { listen = resolve })
  const ended = { done: true as const, value: undefined }
  const lines = {
    next: () => closed.then(() => ended),
    return: async () => ended,
    [Symbol.asyncIterator]() { return this },
  }
  const pipe = {
    lines, closed, stop: () => exit(), send: () => {},
    start: () => Promise.race([listening.then(address => ({ address, identity: {} })),
      closed.then(() => { throw new Error('Mobile helper unavailable') })]),
  }
  return { pipe, exit, listen: () => listen('100.64.0.1') }
}

async function saved(options: { grant?: string } = {}) {
  const h = await pilot()
  onTestFinished(h.dispose)
  h.deps.db.exec("INSERT INTO mobile_grant(id, sealed) VALUES (1, X'01')")
  const grant = options.grant ?? JSON.stringify({ peer: 'phone', identity: {}, target: 'home' })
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
