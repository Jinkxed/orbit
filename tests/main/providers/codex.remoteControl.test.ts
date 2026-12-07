// @vitest-environment node
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CodexAdapter } from '../../../src/main/providers/codex/adapter'
import {
  CodexRemoteControl,
  NO_REASON,
  NOT_INSTALLED,
  RECONNECT_MAX_MS,
  RECONNECT_MIN_MS,
  type RemoteControlLog,
  remoteControlFailure,
  KEEPS_STOPPING,
  QUICK_LOSSES,
  type Schedule,
  serverLog,
  STABLE_MS,
} from '../../../src/main/providers/codex/remoteControl'
import {
  CODEX_SERVER_LOG_MAX,
  CODEX_SERVER_LOG_SCAN_MAX,
  codexServerEnv,
  codexServerLogPath,
  codexServerLogSince,
  codexServerLogSize,
  REMOTE_CONTROL_LOG_TARGET,
} from '../../../src/main/providers/codex/server'
import type { RemoteControlConnectionStatus } from '../../../src/main/providers/codex/protocol/v2/RemoteControlConnectionStatus'
import { FakeAppServer, Reject, loadFixture, noSkills } from './fakeAppServer'

type Json = Record<string, unknown>

/**
 * The phone connection warning the real server logs while the ChatGPT app holds this Mac's connection (codex-cli
 * 0.173.0-alpha.4.1, probed 2026-12-07), its colors kept and its ids, host and request ids scrubbed.
 */
const IN_USE_LINE =
  '\x1b[2m2026-12-07T19:31:38.689601Z\x1b[0m \x1b[33m WARN\x1b[0m \x1b[2mcodex_app_server_transport::transport::remote_control::websocket\x1b[0m\x1b[2m:\x1b[0m ' +
  'failed to connect to app-server remote control websocket \x1b[3mwebsocket_url\x1b[0m\x1b[2m=\x1b[0mwss://chatgpt.com/backend-api/wham/remote/control/server ' +
  'installation_id=00000000-0000-0000-0000-000000000000 server=mac.local error=failed to connect app-server remote control websocket ' +
  '`wss://chatgpt.com/backend-api/wham/remote/control/server`: HTTP error: 409 Conflict, request-id: 00000000-0000-0000-0000-000000000000, ' +
  'cf-ray: 0000000000000000-XXX, body: {"detail":"Remote app server already online"} error_kind=Other reconnect_attempt=1 ' +
  'reconnect_delay=4.955649711s has_enrollment=true server_id=Some("srv_test") environment_id=Some("env_test") subscribe_cursor_present=false'

/** The same warning for a refusal of another kind (an expired sign-in, say). */
const UNAUTHORIZED_LINE = IN_USE_LINE.replace('409 Conflict', '401 Unauthorized').replace('{"detail":"Remote app server already online"}', '{"detail":"Unauthorized"}')

/** A log the test writes to, as the server writes codex-server.log. */
class FakeLog implements RemoteControlLog {
  text = ''
  watchers = new Set<() => void>()
  /** The byte each read started from. */
  reads: number[] = []
  /** Bytes cut from it before, which its offsets count (codexServerLogSize). */
  cut = 0
  bytes = () => Buffer.byteLength(this.text)
  size = () => this.cut + this.bytes()
  warningsSince = (from: number) => {
    this.reads.push(from)
    return Buffer.from(this.text).subarray(Math.max(0, from - this.cut)).toString('utf8').split('\n').filter(Boolean)
  }
  watch = (cb: () => void) => {
    this.watchers.add(cb)
    return () => this.watchers.delete(cb)
  }
  write(line: string): void {
    this.text += `${line}\n`
    for (const cb of this.watchers) cb()
  }
  /** Emptied: by Orbit, or a new server's log, which starts empty. */
  truncate(): void {
    this.text = ''
  }
}

/** A fake app-server's remote control, as the real one keeps it: per server, told to every connection as it changes. */
function serveRemoteControl(s: FakeAppServer, initial: RemoteControlConnectionStatus) {
  let status = initial
  let environmentId: string | null = initial === 'disabled' ? null : 'env-1'
  const state = () => ({ status, serverName: 'mac', installationId: 'inst-1', environmentId })
  const push = (next: RemoteControlConnectionStatus) => {
    status = next
    environmentId = next === 'disabled' ? null : 'env-1'
    s.emitLine({ method: 'remoteControl/status/changed', params: state() })
  }
  s.handlers.set('remoteControl/status/read', () => state())
  s.handlers.set('remoteControl/enable', () => {
    push('connecting')
    return state()
  })
  s.handlers.set('remoteControl/disable', () => {
    push('disabled')
    return state()
  })
  return { push, status: () => status }
}

function setup(
  opts: {
    initial?: RemoteControlConnectionStatus
    /** Every server starts with this phone connection status, not only the first. */
    everyServer?: RemoteControlConnectionStatus
    installed?: boolean | (() => boolean)
    handlers?: Record<string, (p: Json) => unknown>
    now?: () => number
    pairingPollMs?: number
    /** Reconnects wait for fireReconnect() instead of running at once. */
    holdReconnects?: boolean
  } = {},
) {
  let refuseSpawn = false
  const servers: FakeAppServer[] = []
  const remotes: Array<ReturnType<typeof serveRemoteControl>> = []
  const adapter = new CodexAdapter({
    injectSkills: noSkills,
    binPath: '/fake/codex',
    env: {},
    spawn: () => {
      if (refuseSpawn) throw new Error('codex would not start')
      const s = new FakeAppServer(loadFixture('simple'))
      // A server Orbit took back may have it on already; a new one starts with it off.
      remotes.push(serveRemoteControl(s, opts.everyServer ?? (servers.length === 0 ? (opts.initial ?? 'disabled') : 'disabled')))
      for (const [method, handler] of Object.entries(opts.handlers ?? {})) s.handlers.set(method, handler)
      servers.push(s)
      return s
    },
  })
  const log = new FakeLog()
  const onChange = vi.fn()
  const installed = typeof opts.installed === 'function' ? opts.installed : () => (opts.installed as boolean | undefined) ?? true
  // Each reconnect's delay, as scheduled; run at once unless held, and how many were cancelled. A connection's wait to be
  // healthy (STABLE_MS) runs only by fireStable(); a pairing code's next check runs after its time, and is recorded.
  const delays: number[] = []
  const held: Array<() => void> = []
  const stables: Array<{ cb: () => void; live: boolean }> = []
  const pairingWaits: number[] = []
  let cancelled = 0
  const schedule: Schedule = (cb, ms, what) => {
    if (what === 'stable') {
      const wait = { cb, live: true }
      stables.push(wait)
      return () => void (wait.live = false)
    }
    if (what === 'pairing') {
      pairingWaits.push(ms)
      const timer = setTimeout(cb, ms)
      return () => clearTimeout(timer)
    }
    delays.push(ms)
    let live = true
    const cancel = () => {
      if (live) cancelled++
      live = false
    }
    if (opts.holdReconnects) {
      held.push(() => {
        if (live) cb()
        live = false
      })
      return cancel
    }
    const timer = setTimeout(() => {
      live = false
      cb()
    }, 0)
    return () => {
      cancel()
      clearTimeout(timer)
    }
  }
  const rc = new CodexRemoteControl({ host: adapter, installed, log, onChange, now: opts.now, schedule, pairingPollMs: opts.pairingPollMs ?? 1 })
  controllers.push(rc)
  return {
    adapter,
    rc,
    log,
    onChange,
    servers,
    remotes,
    server: (i = 0) => servers[i]!,
    remote: (i = 0) => remotes[i]!,
    delays,
    fireReconnect: () => held.shift()?.(),
    /** The connection up now has been up STABLE_MS. */
    fireStable: () => {
      const wait = stables.findLast((w) => w.live)
      if (!wait) throw new Error('no connection is waiting to be healthy')
      wait.live = false
      wait.cb()
    },
    pairingWaits,
    cancelled: () => cancelled,
    refuseSpawns: (refuse: boolean) => void (refuseSpawn = refuse),
  }
}

const controllers: CodexRemoteControl[] = []
afterEach(() => {
  for (const rc of controllers.splice(0)) rc.dispose()
})

/** The params of each call of `method` the server got. */
const calls = (s: FakeAppServer, method: string) => s.sent(method).map((m) => m['params'])

describe('remoteControlFailure', () => {
  it('reads the 409 "already online" warning as another app holding the connection', () => {
    expect(remoteControlFailure([IN_USE_LINE])).toEqual({ state: 'in-use' })
  })

  it('reads any other warning as an error that says what failed, without the ids', () => {
    const failure = remoteControlFailure([UNAUTHORIZED_LINE])
    expect(failure).toEqual({ state: 'error', reason: 'Codex could not connect to ChatGPT for the phone: HTTP error: 401 Unauthorized.' })
  })

  it('takes the latest phone connection warning, past lines of other targets', () => {
    const other = '2026-12-07T19:40:00Z ERROR codex_core::exec: something else'
    expect(remoteControlFailure([UNAUTHORIZED_LINE, IN_USE_LINE, other])).toEqual({ state: 'in-use' })
    expect(remoteControlFailure([IN_USE_LINE, UNAUTHORIZED_LINE, other])?.state).toBe('error')
  })

  it('is null when no line is a phone connection warning', () => {
    expect(remoteControlFailure(['2026-12-07T19:40:00Z ERROR codex_core::exec: something else'])).toBeNull()
    expect(remoteControlFailure([])).toBeNull()
  })
})

describe("Orbit's codex server log", () => {
  it("keeps codex's default errors and adds the phone connection's warnings, over a RUST_LOG of the user's too", () => {
    expect(codexServerEnv({ PATH: '/bin' })).toEqual({ PATH: '/bin', RUST_LOG: `error,${REMOTE_CONTROL_LOG_TARGET}=warn` })
    expect(codexServerEnv({ RUST_LOG: 'codex_core=debug' })['RUST_LOG']).toBe(`codex_core=debug,${REMOTE_CONTROL_LOG_TARGET}=warn`)
  })

  it("leaves the phone connection's warnings out of what a run's lost connection quotes", () => {
    const home = mkdtempSync(join(tmpdir(), 'orbit-rc-'))
    const before = process.env['ORBIT_HOME']
    process.env['ORBIT_HOME'] = home
    try {
      writeFileSync(codexServerLogPath(), `${IN_USE_LINE}\nthread panicked: boom\n${IN_USE_LINE}\n`)
      expect(codexServerLogSince(0)).toEqual(['thread panicked: boom'])
      // Hours of warnings after it, far past the bytes a plain tail reads: the run's lines are still found.
      const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`)
      writeFileSync(codexServerLogPath(), `${lines.join('\n')}\n${`${IN_USE_LINE}\n`.repeat(500)}`)
      expect(codexServerLogSince(0)).toEqual(lines.slice(-20))
      // Past the scan's bound (warnings of more than a megabyte after them), the run's lines are not searched for.
      const past = Math.ceil(CODEX_SERVER_LOG_SCAN_MAX / IN_USE_LINE.length) + 1
      writeFileSync(codexServerLogPath(), `${lines.join('\n')}\n${`${IN_USE_LINE}\n`.repeat(past)}`)
      expect(codexServerLogSince(0)).toEqual([])
      // The reader's view: the latest warning, and an empty log once emptied, its offsets going on from where it was.
      expect(serverLog.warningsSince(0)).toEqual([IN_USE_LINE])
      const size = serverLog.size()
      serverLog.truncate()
      expect(serverLog.size()).toBe(size)
      expect(serverLog.warningsSince(0)).toEqual([])
    } finally {
      if (before === undefined) delete process.env['ORBIT_HOME']
      else process.env['ORBIT_HOME'] = before
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("Orbit's codex server log across Orbit's cuts", () => {
  let home: string
  let before: string | undefined
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'orbit-rc-'))
    before = process.env['ORBIT_HOME']
    process.env['ORBIT_HOME'] = home
  })
  afterEach(() => {
    if (before === undefined) delete process.env['ORBIT_HOME']
    else process.env['ORBIT_HOME'] = before
    rmSync(home, { recursive: true, force: true })
  })

  it('a run that took its offset before Orbit emptied the log reads every line written since, none cut', () => {
    writeFileSync(codexServerLogPath(), `${'x'.repeat(100)}\n`)
    const from = codexServerLogSize()
    serverLog.truncate()
    // The log grows past the run's offset as a byte count of the file: a raw offset would land mid-line.
    const run = ['run line one: thread panicked at codex-core', 'run line two: connection reset by peer', 'run line three: exiting with code 1']
    appendFileSync(codexServerLogPath(), `${run.join('\n')}\n`)
    expect(codexServerLogSince(from)).toEqual(run)
    // And an offset taken after the cut names a point in the new bytes.
    const later = codexServerLogSize()
    appendFileSync(codexServerLogPath(), 'after\n')
    expect(codexServerLogSince(later)).toEqual(['after'])
  })

  it(`the phone connection's reader scans back no more than ${CODEX_SERVER_LOG_SCAN_MAX} bytes`, () => {
    // Its only warning is at the start, under 2 MB of other lines: past the scan's bound, though the log is under its
    // ${CODEX_SERVER_LOG_MAX} byte limit.
    const other = `2026-12-07T19:40:00Z ERROR codex_core::exec: ${'o'.repeat(1000)}\n`
    writeFileSync(codexServerLogPath(), `${IN_USE_LINE}\n${other.repeat(2 * 1024)}`)
    expect(serverLog.warningsSince(0)).toEqual([])
    // Within the bound it is found.
    writeFileSync(codexServerLogPath(), `${IN_USE_LINE}\n${other.repeat(100)}`)
    expect(serverLog.warningsSince(0)).toEqual([IN_USE_LINE])
  })
})

describe('CodexRemoteControl', () => {
  it('is off, and connects to nothing, while the setting is off', async () => {
    const { rc, servers } = setup()
    await rc.set(false)
    expect(rc.status()).toEqual({ state: 'off' })
    expect(servers).toHaveLength(0)
  })

  it("turns it on, ephemerally, on Orbit's server when set on, and follows the server's status", async () => {
    const { rc, server, remote, onChange } = setup()
    await rc.set(true)
    expect(calls(server(), 'remoteControl/enable')).toEqual([{ ephemeral: true }])
    expect(rc.status()).toEqual({ state: 'connecting' })
    expect(onChange).toHaveBeenCalled()

    onChange.mockClear()
    remote().push('connected')
    await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'connected' }))
    expect(onChange).toHaveBeenCalledTimes(1)
    // The connection's own check (on coming up) found it on already, so it was turned on once.
    expect(calls(server(), 'remoteControl/enable')).toHaveLength(1)
  })

  it('turns it off, ephemerally, when set off', async () => {
    const { rc, server, remote } = setup()
    await rc.set(true)
    remote().push('connected')
    await rc.set(false)
    expect(calls(server(), 'remoteControl/disable')).toEqual([{ ephemeral: true }])
    expect(remote().status()).toBe('disabled')
    expect(rc.status()).toEqual({ state: 'off' })
  })

  it('connects at launch while on, turning it on on a server that has it off', async () => {
    const { rc, server } = setup()
    await rc.set(true)
    await vi.waitFor(() => expect(calls(server(), 'remoteControl/enable')).toEqual([{ ephemeral: true }]))
  })

  it('leaves it be on a server Orbit took back that has it on already: turning it on again would drop the phone', async () => {
    const { rc, server } = setup({ initial: 'connected' })
    await rc.set(true)
    await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'connected' }))
    expect(calls(server(), 'remoteControl/enable')).toHaveLength(0)
  })

  it('turns it off on a server that comes up with it on while the setting is off', async () => {
    const { adapter, rc, server, remote } = setup({ initial: 'connected' })
    await adapter.connected()
    await vi.waitFor(() => expect(remote().status()).toBe('disabled'))
    expect(calls(server(), 'remoteControl/disable')).toEqual([{ ephemeral: true }])
    expect(rc.status()).toEqual({ state: 'off' })
  })

  it('turns it on again on the new server after the server restarts, connecting again on its own', async () => {
    const { rc, server, remote, servers } = setup()
    await rc.set(true)
    remote().push('connected')
    await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'connected' }))

    server().die(1, ['codex app-server crashed'])
    await vi.waitFor(() => expect(servers).toHaveLength(2))
    await vi.waitFor(() => expect(calls(server(1), 'remoteControl/enable')).toEqual([{ ephemeral: true }]))
    expect(rc.status()).toEqual({ state: 'connecting' })
    remote(1).push('connected')
    await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'connected' }))
  })

  describe('a lost connection, while on', () => {
    /** Server `i`, once turned on, dies. */
    async function crash(t: ReturnType<typeof setup>, i: number): Promise<void> {
      await vi.waitFor(() => expect(calls(t.server(i), 'remoteControl/enable')).toHaveLength(1))
      t.server(i).die(1, ['codex app-server crashed'])
    }

    it(`is made again after a delay that doubles from ${RECONNECT_MIN_MS} ms up to ${RECONNECT_MAX_MS} ms while it keeps being lost soon after it comes up`, async () => {
      const t = setup({ holdReconnects: true })
      await t.rc.set(true)
      const doubling = [1000, 2000, 4000, 8000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000]
      for (let i = 0; i < doubling.length; i++) {
        await crash(t, i)
        await vi.waitFor(() => expect(t.delays).toHaveLength(i + 1))
        // Nothing is started before the delay runs.
        expect(t.servers).toHaveLength(i + 1)
        t.fireReconnect()
        await vi.waitFor(() => expect(t.servers).toHaveLength(i + 2))
      }
      expect(t.delays).toEqual(doubling)
      // The last one is turned on as any other: no give-up, though the status says it keeps stopping.
      await vi.waitFor(() => expect(calls(t.server(doubling.length), 'remoteControl/enable')).toEqual([{ ephemeral: true }]))
      expect(t.rc.status()).toEqual({ state: 'error', reason: KEEPS_STOPPING })
    })

    it(`waits the least again once a connection stayed up ${STABLE_MS} ms, and that healthy connection is turned on`, async () => {
      const t = setup({ holdReconnects: true })
      await t.rc.set(true)
      await crash(t, 0)
      await vi.waitFor(() => expect(t.delays).toHaveLength(1))
      t.fireReconnect()
      await crash(t, 1)
      await vi.waitFor(() => expect(t.delays).toEqual([1000, 2000]))
      t.fireReconnect()
      await vi.waitFor(() => expect(calls(t.server(2), 'remoteControl/enable')).toEqual([{ ephemeral: true }]))
      t.remote(2).push('connected')
      await vi.waitFor(() => expect(t.rc.status()).toEqual({ state: 'connected' }))
      t.fireStable()
      t.server(2).die(1)
      await vi.waitFor(() => expect(t.delays).toEqual([1000, 2000, 1000]))
    })

    it(`reads as an error after ${QUICK_LOSSES} quick losses in a row, while reconnects go on, until a connection stays up ${STABLE_MS} ms`, async () => {
      const t = setup({ holdReconnects: true })
      await t.rc.set(true)
      for (let i = 0; i < QUICK_LOSSES; i++) {
        expect(t.rc.status()).not.toEqual({ state: 'error', reason: KEEPS_STOPPING })
        await crash(t, i)
        await vi.waitFor(() => expect(t.delays).toHaveLength(i + 1))
        t.fireReconnect()
      }
      await vi.waitFor(() => expect(t.rc.status()).toEqual({ state: 'error', reason: KEEPS_STOPPING }))
      // Still trying: the next server is started and turned on, and while it is new the status still says so.
      await vi.waitFor(() => expect(calls(t.server(QUICK_LOSSES), 'remoteControl/enable')).toEqual([{ ephemeral: true }]))
      expect(t.rc.status()).toEqual({ state: 'error', reason: KEEPS_STOPPING })
      // Up long enough: healthy again.
      t.fireStable()
      expect(t.rc.status()).toEqual({ state: 'connecting' })
    })

    it('tries again after the next delay when a reconnect cannot make the connection, counting each as a quick loss', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const t = setup({ holdReconnects: true })
        await t.rc.set(true)
        await crash(t, 0)
        await vi.waitFor(() => expect(t.delays).toEqual([1000]))
        // The server will not start: no connection comes up, so no loss follows to schedule the next try.
        t.refuseSpawns(true)
        t.fireReconnect()
        await vi.waitFor(() => expect(t.delays).toEqual([1000, 2000]))
        t.fireReconnect()
        await vi.waitFor(() => expect(t.delays).toEqual([1000, 2000, 4000]))
        expect(t.rc.status()).toEqual({ state: 'error', reason: KEEPS_STOPPING })
        // It starts again: the next try connects and turns it on.
        t.refuseSpawns(false)
        t.fireReconnect()
        await vi.waitFor(() => expect(calls(t.server(1), 'remoteControl/enable')).toEqual([{ ephemeral: true }]))
        expect(t.delays).toHaveLength(3)
      } finally {
        warn.mockRestore()
      }
    })

    it('starts the delays over at a setting change, and cancels the one waiting when set off', async () => {
      const t = setup({ holdReconnects: true })
      await t.rc.set(true)
      await crash(t, 0)
      await vi.waitFor(() => expect(t.delays).toHaveLength(1))
      t.fireReconnect()
      await crash(t, 1)
      await vi.waitFor(() => expect(t.delays).toEqual([1000, 2000]))
      await t.rc.set(false)
      expect(t.cancelled()).toBe(1)
      // Off reads where the server stands (starting one to), and the cancelled reconnect starts nothing more.
      const servers = t.servers.length
      t.fireReconnect()
      await new Promise((r) => setTimeout(r, 20))
      expect(t.servers).toHaveLength(servers)
      // On again turns it on at once, and the next loss waits the least.
      await t.rc.set(true)
      await crash(t, servers - 1)
      await vi.waitFor(() => expect(t.delays).toEqual([1000, 2000, 1000]))
    })

    it('drops the reconnect waiting when a connection comes up by other means, or at dispose', async () => {
      const t = setup({ holdReconnects: true })
      await t.rc.set(true)
      await crash(t, 0)
      await vi.waitFor(() => expect(t.delays).toHaveLength(1))
      // A run connects meanwhile, starting the server: it is turned on, and the reconnect is dropped.
      await t.adapter.connected()
      await vi.waitFor(() => expect(calls(t.server(1), 'remoteControl/enable')).toEqual([{ ephemeral: true }]))
      expect(t.cancelled()).toBe(1)
      t.server(1).die(1)
      await vi.waitFor(() => expect(t.delays).toHaveLength(2))
      t.rc.dispose()
      expect(t.cancelled()).toBe(2)
    })

    it('while off, a loss schedules nothing, and every connection that comes up turns it off, however many were lost', async () => {
      const t = setup({ everyServer: 'connected' })
      let lost = 0
      t.adapter.onConnection((up) => void (up || lost++))
      for (let i = 0; i < 5; i++) {
        await t.adapter.connected()
        await vi.waitFor(() => expect(t.remote(i).status()).toBe('disabled'))
        expect(calls(t.server(i), 'remoteControl/disable')).toEqual([{ ephemeral: true }])
        t.server(i).die(1)
        await vi.waitFor(() => expect(lost).toBe(i + 1))
      }
      expect(t.delays).toEqual([])
      expect(t.servers).toHaveLength(5)
      expect(t.rc.status()).toEqual({ state: 'off' })
    })
  })

  it('does not connect again after a lost connection while off', async () => {
    const { adapter, rc, server, servers } = setup()
    await adapter.connected()
    server().die(1)
    await new Promise((r) => setTimeout(r, 20))
    expect(servers).toHaveLength(1)
    expect(rc.status()).toEqual({ state: 'off' })
  })

  describe('errored', () => {
    it("is in-use while ChatGPT answers that another app server is online, as the server's log says", async () => {
      const { rc, remote, log } = setup()
      await rc.set(true)
      log.write(IN_USE_LINE)
      remote().push('errored')
      await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'in-use' }))
    })

    it('becomes in-use once the warning reaches the log after the status, and connected once the other app lets go', async () => {
      const { rc, remote, log, onChange } = setup()
      await rc.set(true)
      remote().push('errored')
      await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'error', reason: NO_REASON }))
      log.write(IN_USE_LINE)
      expect(rc.status()).toEqual({ state: 'in-use' })
      onChange.mockClear()
      // The server keeps asking, logging each refusal: the status says nothing new.
      log.write(IN_USE_LINE)
      expect(onChange).not.toHaveBeenCalled()

      remote().push('connected')
      await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'connected' }))
      expect(log.watchers.size).toBe(0)
    })

    it('says what failed for any other refusal, and follows the log as the failure changes', async () => {
      const { rc, remote, log } = setup()
      await rc.set(true)
      log.write(UNAUTHORIZED_LINE)
      remote().push('errored')
      await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'error', reason: 'Codex could not connect to ChatGPT for the phone: HTTP error: 401 Unauthorized.' }))
      log.write(IN_USE_LINE)
      expect(rc.status()).toEqual({ state: 'in-use' })
    })

    it('reads only what the log gained since its last read, keeping the failure it read when that holds no warning', async () => {
      const { rc, remote, log, onChange } = setup()
      await rc.set(true)
      remote().push('errored')
      log.write(IN_USE_LINE)
      await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'in-use' }))
      const read = log.size()
      onChange.mockClear()
      log.write('2026-12-07T19:40:00Z ERROR codex_core::exec: something else')
      expect(log.reads.at(-1)).toBe(read)
      expect(rc.status()).toEqual({ state: 'in-use' })
      expect(onChange).not.toHaveBeenCalled()
    })

    it(`empties a log grown past ${CODEX_SERVER_LOG_MAX} bytes once read, then reads it from its start`, async () => {
      const { rc, remote, log } = setup()
      await rc.set(true)
      remote().push('errored')
      log.write(`${'x'.repeat(CODEX_SERVER_LOG_MAX)}\n${IN_USE_LINE}`)
      await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'in-use' }))
      expect(log.text).toBe('')
      log.write(UNAUTHORIZED_LINE)
      expect(log.reads.at(-1)).toBe(0)
      expect(rc.status()).toMatchObject({ state: 'error', reason: expect.stringContaining('401') })
    })

    it(`empties the log by the bytes the file holds, not by an offset that counts ${CODEX_SERVER_LOG_MAX} bytes cut before`, async () => {
      const { rc, remote, log } = setup()
      log.cut = CODEX_SERVER_LOG_MAX + 1024
      await rc.set(true)
      remote().push('errored')
      log.write(IN_USE_LINE)
      await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'in-use' }))
      expect(log.text).toBe(`${IN_USE_LINE}\n`)
      // And the next warning is read from where the last read ended.
      log.write(UNAUTHORIZED_LINE)
      expect(rc.status()).toMatchObject({ state: 'error', reason: expect.stringContaining('401') })
      expect(log.text).toContain(IN_USE_LINE)
    })

    it("ignores warnings from before Orbit turned it on, and reads a restarted server's log from its start", async () => {
      const { rc, remote, log } = setup()
      log.write(IN_USE_LINE)
      await rc.set(true)
      remote().push('errored')
      await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'error', reason: NO_REASON }))
      log.truncate()
      log.write(UNAUTHORIZED_LINE)
      expect(rc.status()).toMatchObject({ state: 'error', reason: expect.stringContaining('401') })
    })
  })

  it('turns it back on once when the server turns it off under Orbit, then says so', async () => {
    const { rc, server, remote } = setup()
    await rc.set(true)
    await vi.waitFor(() => expect(calls(server(), 'remoteControl/enable')).toHaveLength(1))
    remote().push('disabled')
    await vi.waitFor(() => expect(calls(server(), 'remoteControl/enable')).toHaveLength(2))
    remote().push('disabled')
    await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'error', reason: 'Codex turned the phone connection off.' }))
    expect(calls(server(), 'remoteControl/enable')).toHaveLength(2)
  })

  it('is unavailable when Codex is not installed, without connecting', async () => {
    const { rc, servers } = setup({ installed: false })
    await rc.set(true)
    expect(rc.status()).toEqual({ state: 'unavailable', reason: NOT_INSTALLED })
    expect(servers).toHaveLength(0)
    expect(await rc.devices()).toBeNull()
    await expect(rc.pair()).rejects.toThrow(NOT_INSTALLED)
  })

  it('checks whether Codex is installed at its start and at each connection up, never at a setting it already has or a status read', async () => {
    const installed = vi.fn(() => true)
    const { rc, remote, log } = setup({ installed })
    expect(installed).toHaveBeenCalledTimes(1)
    await rc.set(true)
    await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'connecting' }))
    // Its connection came up: checked again.
    expect(installed).toHaveBeenCalledTimes(2)
    // The same setting again, status reads, and the log's events (each reads the status): none checks.
    await rc.set(true)
    remote().push('errored')
    for (let i = 0; i < 5; i++) log.write(IN_USE_LINE)
    for (let i = 0; i < 5; i++) rc.status()
    await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'in-use' }))
    expect(installed).toHaveBeenCalledTimes(2)
  })

  it('picks up Codex installed while the setting is on, at the next apply or connection', async () => {
    let installed = false
    const t = setup({ installed: () => installed })
    await t.rc.set(true)
    expect(t.rc.status()).toEqual({ state: 'unavailable', reason: NOT_INSTALLED })
    expect(t.servers).toHaveLength(0)
    // Installed now; a run connects, which brings the server to the setting.
    installed = true
    await t.adapter.connected()
    await vi.waitFor(() => expect(calls(t.server(), 'remoteControl/enable')).toEqual([{ ephemeral: true }]))
    expect(t.rc.status()).toEqual({ state: 'connecting' })
  })

  it('an apply checks again while Codex reads as not installed', async () => {
    let installed = false
    const t = setup({ installed: () => installed })
    installed = true
    await t.rc.set(true)
    await vi.waitFor(() => expect(calls(t.server(), 'remoteControl/enable')).toEqual([{ ephemeral: true }]))
  })

  it('is unavailable with what Codex said when the installed codex refuses remote control', async () => {
    const { rc } = setup({ handlers: { 'remoteControl/enable': () => new Reject('remote control is disabled by managed requirements') } })
    await rc.set(true)
    expect(rc.status()).toEqual({ state: 'unavailable', reason: 'This Codex cannot connect to the phone: remote control is disabled by managed requirements.' })
    // Off again, then on: the refusal is not kept past the setting.
    await rc.set(false)
    expect(rc.status()).toEqual({ state: 'off' })
  })

  describe('pair', () => {
    it('returns the code to type in and when it expires, from unix seconds', async () => {
      const { rc, server } = setup({
        handlers: { 'remoteControl/pairing/start': () => ({ pairingCode: 'x'.repeat(78), manualPairingCode: 'ABCD-1234', environmentId: 'env-1', expiresAt: 1796673600 }) },
      })
      expect(await rc.pair()).toEqual({ code: 'ABCD-1234', expiresAt: new Date(1796673600 * 1000).toISOString() })
      expect(calls(server(), 'remoteControl/pairing/start')).toEqual([{ manualCode: true }])
    })

    /** A pairing/start that makes a code working until `expiresAt` (unix seconds), and a pairing/status per `claimed`. */
    const pairing = (expiresAt: number, claimed: (p: Json) => boolean) => ({
      'remoteControl/pairing/start': () => ({ pairingCode: 'long-code', manualPairingCode: 'ABCD-1234', environmentId: 'env-1', expiresAt }),
      'remoteControl/pairing/status': (p: Json) => ({ claimed: claimed(p) }),
    })
    const later = () => Math.floor(Date.now() / 1000) + 600

    it('follows the code until a phone claims it, then says so though the status is the same, and asks no more', async () => {
      let asks = 0
      const { rc, server, onChange } = setup({ handlers: pairing(later(), () => ++asks >= 3) })
      await rc.pair()
      onChange.mockClear()
      await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
      expect(rc.status()).toEqual({ state: 'off' })
      expect(calls(server(), 'remoteControl/pairing/status')).toEqual([{ pairingCode: 'long-code' }, { pairingCode: 'long-code' }, { pairingCode: 'long-code' }])
      await new Promise((r) => setTimeout(r, 20))
      expect(calls(server(), 'remoteControl/pairing/status')).toHaveLength(3)
      expect(onChange).toHaveBeenCalledTimes(1)
    })

    it("waits between checks through the class's one scheduler", async () => {
      let asks = 0
      const t = setup({ handlers: pairing(later(), () => ++asks >= 2), pairingPollMs: 7 })
      await t.rc.pair()
      await vi.waitFor(() => expect(t.onChange).toHaveBeenCalled())
      expect(t.pairingWaits).toEqual([7, 7])
    })

    it('stops at the code expiry, unclaimed, saying nothing', async () => {
      let now = Date.now()
      const { rc, server, onChange } = setup({ handlers: pairing(later(), () => false), now: () => now })
      await rc.pair()
      await vi.waitFor(() => expect(calls(server(), 'remoteControl/pairing/status').length).toBeGreaterThan(0))
      now += 601_000
      const asked = calls(server(), 'remoteControl/pairing/status').length
      await new Promise((r) => setTimeout(r, 20))
      expect(calls(server(), 'remoteControl/pairing/status').length).toBeLessThanOrEqual(asked + 1)
      const settled = calls(server(), 'remoteControl/pairing/status').length
      await new Promise((r) => setTimeout(r, 20))
      expect(calls(server(), 'remoteControl/pairing/status')).toHaveLength(settled)
      expect(onChange).not.toHaveBeenCalled()
    })

    it('stops following a code at a new pair(), the setting turning off, and dispose()', async () => {
      const codes = ['long-code', 'second-code']
      let started = 0
      const t = setup({
        handlers: {
          'remoteControl/pairing/start': () => ({ pairingCode: codes[started++ % 2], manualPairingCode: 'ABCD-1234', environmentId: 'env-1', expiresAt: later() }),
          'remoteControl/pairing/status': () => ({ claimed: false }),
        },
      })
      const asked = () => calls(t.server(), 'remoteControl/pairing/status').map((p) => (p as Json)['pairingCode'])
      const settles = async () => {
        await new Promise((r) => setTimeout(r, 20))
        const n = asked().length
        await new Promise((r) => setTimeout(r, 20))
        expect(asked()).toHaveLength(n)
      }
      await t.rc.pair()
      await vi.waitFor(() => expect(asked()).toContain('long-code'))
      await t.rc.pair()
      await vi.waitFor(() => expect(asked()).toContain('second-code'))
      const first = asked().lastIndexOf('long-code')
      await new Promise((r) => setTimeout(r, 20))
      expect(asked().lastIndexOf('long-code')).toBe(first)

      // The setting off ends it.
      await t.rc.set(true)
      await t.rc.set(false)
      await settles()

      // So does dispose.
      await t.rc.pair()
      await vi.waitFor(() => expect(asked().length).toBeGreaterThan(0))
      t.rc.dispose()
      await settles()
    })

    it('stops following a code when asking fails, and logs why', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const { rc, server, onChange } = setup({
          handlers: { ...pairing(later(), () => false), 'remoteControl/pairing/status': () => new Reject('unknown method') },
        })
        await rc.pair()
        await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not tell whether a phone paired with Codex')))
        await new Promise((r) => setTimeout(r, 20))
        expect(calls(server(), 'remoteControl/pairing/status')).toHaveLength(1)
        expect(onChange).not.toHaveBeenCalled()
      } finally {
        warn.mockRestore()
      }
    })

    it('follows no code whose expiry is past or unreadable, and rejects one with no time it stops working', async () => {
      const t = setup({ handlers: pairing(1, () => false) })
      expect((await t.rc.pair()).code).toBe('ABCD-1234')
      const nan = setup({ handlers: { ...pairing(1, () => false), 'remoteControl/pairing/start': () => ({ pairingCode: 'c', manualPairingCode: 'ABCD-1234', environmentId: 'env-1', expiresAt: 'soon' }) } })
      await expect(nan.rc.pair()).rejects.toThrow(/no time it stops working/)
      await new Promise((r) => setTimeout(r, 20))
      expect(calls(t.server(), 'remoteControl/pairing/status')).toEqual([])
      expect(calls(nan.server(), 'remoteControl/pairing/status')).toEqual([])
    })

    it('asks nothing while no connection is up, so following a code starts no server', async () => {
      const t = setup({ handlers: pairing(later(), () => false), pairingPollMs: 5 })
      await t.rc.pair()
      await vi.waitFor(() => expect(calls(t.server(), 'remoteControl/pairing/status').length).toBeGreaterThan(0))
      t.server().die(1)
      await new Promise((r) => setTimeout(r, 50))
      expect(t.servers).toHaveLength(1)
    })

    it('rejects when Codex makes no code to type in', async () => {
      const { rc } = setup({
        handlers: { 'remoteControl/pairing/start': () => ({ pairingCode: 'x', manualPairingCode: null, environmentId: 'env-1', expiresAt: 1 }) },
      })
      await expect(rc.pair()).rejects.toThrow(/no code to type in/)
    })
  })

  describe('devices', () => {
    const listed = (p: Json) =>
      p['cursor'] === null || p['cursor'] === undefined
        ? { data: [{ clientId: 'c1', deviceType: 'phone' }], nextCursor: 'page-2' }
        : { data: [{ clientId: 'c2', deviceType: 'phone' }], nextCursor: null }

    it("counts every device paired with this Mac's Codex environment, page after page", async () => {
      const { rc, server, remote } = setup({ handlers: { 'remoteControl/client/list': listed } })
      await rc.set(true)
      remote().push('connected')
      await vi.waitFor(() => expect(rc.status()).toEqual({ state: 'connected' }))
      expect(await rc.devices()).toEqual({ paired: 2 })
      expect(calls(server(), 'remoteControl/client/list').map((p) => (p as Json)['environmentId'])).toEqual(['env-1', 'env-1'])
    })

    it('reads the environment first when none was reported yet, and is null while the server names none', async () => {
      const { rc, server } = setup({ initial: 'errored', handlers: { 'remoteControl/client/list': listed } })
      expect(await rc.devices()).toEqual({ paired: 2 })
      expect(calls(server(), 'remoteControl/status/read').length).toBeGreaterThan(0)

      const off = setup({ handlers: { 'remoteControl/client/list': listed } })
      expect(await off.rc.devices()).toBeNull()
      expect(calls(off.server(), 'remoteControl/client/list')).toHaveLength(0)
    })

    it('is null when the list fails', async () => {
      const { rc } = setup({ initial: 'connected', handlers: { 'remoteControl/client/list': () => new Reject('backend unavailable') } })
      expect(await rc.devices()).toBeNull()
    })
  })
})
