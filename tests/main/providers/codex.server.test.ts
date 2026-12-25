// @vitest-environment node
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { CodexAdapter, SHELL_KEY_STALE, TERMINAL_ROOTS } from '../../../src/main/providers/codex/adapter'
import * as serverHelpers from '../../../src/main/providers/codex/server'
import { KEEPER_ANSWER_MS } from '../../../src/main/keeper/trust'
import { CODEX_DISPOSE_MS, QUIT_LET_GO_MS } from '../../../src/main/providers/types'
import { codexOrbitsDir, orbitRunning } from '../../../src/main/keeper/codexWatch'
import {
  type CodexServerRecord,
  binIdentity,
  checkConnection,
  codexServerBusyThreads,
  codexServerLogPath,
  connectCodexServer,
  codexServerRecordPath,
  codexServerSocket,
  ensureCodexServer,
  readCodexServerRecord,
  stopCodexServer,
  timedRequest,
} from '../../../src/main/providers/codex/server'
import { connectWsLines } from '../../../src/main/providers/codex/wsLines'
import { keychainReadArgs } from '../../../src/main/openrouter/keychain'
import { openRouterRoute } from '../../../src/main/openrouter/route'
import { JsonRpcClient } from '../../../src/main/providers/jsonrpc'
import { alive, killAll, shortOrbitHome, waitUntil } from '../../processes'
import type { NormalizedEvent, RunConfig } from '../../../src/main/providers/types'
import { FakeAppServer, HOLD, loadFixture, noSkills } from './fakeAppServer'
import { startFreshServer } from '../../fixtures/codex/freshServer'
import { fakeCodexBin } from '../../fixtures/nodeLauncher'
import { ps } from '../../../src/main/outside/liveness'
import * as detached from '../../../src/main/detached'
import { letRunsGo } from '../../../src/main/supervisor'
import { deferred } from '../../deferred'

const FAKE = fakeCodexBin()
const ARGS = ['app-server', '--enable', 'default_mode_request_user_input']

let home = ''
/** Every server pid a test started, so cleanup kills only those. */
const started = new Set<number>()

/** The error `p` rejects with; a test fails when it resolves instead. */
const failure = (p: Promise<unknown>): Promise<Error> =>
  p.then(
    () => {
      throw new Error('expected a failure')
    },
    (e: unknown) => e as Error,
  )

async function ensure(env: Record<string, string> = {}, args = ARGS, signal?: AbortSignal): Promise<CodexServerRecord> {
  const record = await ensureCodexServer({ bin: FAKE, args, env: { FAKE_CODEX_VERSION: '1.0.0', ...env }, signal })
  started.add(record.pid)
  return record
}

beforeEach(() => {
  home = shortOrbitHome()
  process.env['ORBIT_HOME'] = home
})

afterEach(async () => {
  // This test's own home and servers, taken before anything is awaited, so a cleanup that outlives its hook never
  // touches the next test's: its servers are killed first, and the stop (which reads ORBIT_HOME) and the unset run only
  // while ORBIT_HOME is still its own.
  const mine = home
  const pids = [...started]
  started.clear()
  await killAll(pids)
  if (process.env['ORBIT_HOME'] === mine) await stopCodexServer()
  if (process.env['ORBIT_HOME'] === mine) delete process.env['ORBIT_HOME']
  rmSync(mine, { recursive: true, force: true })
})

describe('ensureCodexServer', () => {
  it('starts a server on $ORBIT_HOME/run/codex.sock, detached with cwd /, and records it', async () => {
    const record = await startFreshServer(FAKE, ARGS)
    started.add(record.pid)
    expect(record.sock).toBe(join(home, 'run', 'codex.sock'))
    expect(codexServerSocket()).toBe(record.sock)
    expect(record.version).toBe('codex-cli 1.0.0')
    expect(record.args).toEqual(ARGS)
    expect(alive(record.pid)).toBe(true)
    expect(JSON.parse(readFileSync(codexServerRecordPath(), 'utf8'))).toEqual(record)
    expect(readFileSync(codexServerLogPath(), 'utf8')).toContain(`fake codex listening on ${record.sock} in /\n`)
    // Its own process group, so it is not stopped with Orbit's.
    expect((await ps(['-o', 'pgid=', '-p', String(record.pid)]))?.trim()).toBe(String(record.pid))
  })

  it('tightens a run folder that already exists with a looser mode to 0700', async () => {
    const run = join(home, 'run')
    mkdirSync(run, { mode: 0o755 })
    chmodSync(run, 0o755)
    await ensure()
    expect(statSync(run).mode & 0o777).toBe(0o700)
  })

  it('reuses the recorded server when its pid is alive, its socket answers, and version and args match', async () => {
    const first = await ensure()
    const again = await ensure()
    expect(again).toEqual(first)
    expect(first).not.toHaveProperty('binIdentity')
    expect(alive(first.pid)).toBe(true)
  })

  describe('native executable identity', () => {
    const bin = () => join(home, 'codex')
    let fixtureDir: string

    beforeAll(async () => {
      fixtureDir = shortOrbitHome()
      const source = join(fixtureDir, 'codex.c')
      // Build a native launcher once so each test can replace a real executable at the same path.
      writeFileSync(source, String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    const char *launchLog = getenv("ORBIT_TEST_CODEX_LAUNCH_LOG");
    if (launchLog) {
        FILE *log = fopen(launchLog, "a");
        if (log) {
            fprintf(log, "%s\n", argc >= 2 ? argv[1] : "unknown");
            fclose(log);
        }
    }
    if (argc == 2 && strcmp(argv[1], "--version") == 0) {
        puts("codex-cli 1.0.0");
        return 0;
    }
    const char *fake = getenv("ORBIT_TEST_FAKE_CODEX");
    if (fake) execv(fake, argv);
    return 1;
}
`)
      await promisify(execFile)('/usr/bin/clang', [source, '-o', join(fixtureDir, 'codex')])
    })

    afterAll(() => rmSync(fixtureDir, { recursive: true, force: true }))

    beforeEach(() => copyFileSync(join(fixtureDir, 'codex'), bin()))

    async function ensureNative(env: Record<string, string> = {}): Promise<CodexServerRecord> {
      const record = await ensureCodexServer({ bin: bin(), args: ARGS, env: { ORBIT_TEST_FAKE_CODEX: FAKE, ...env } })
      started.add(record.pid)
      return record
    }

    function replaceBinary(): void {
      const replacement = join(home, 'replacement')
      copyFileSync(bin(), replacement)
      renameSync(replacement, bin())
    }

    it('reuses the server when the executable identity is unchanged', async () => {
      const first = await ensureNative()
      expect(first.binIdentity).toBe(await binIdentity(bin()))
      expect(first.binIdentity).toBeTruthy()
      expect(readCodexServerRecord()).toEqual(first)
      await expect(ensureNative()).resolves.toEqual(first)
    })

    it('restarts an idle server whose executable was replaced at the same path and version', async () => {
      const first = await ensureNative({ FAKE_CODEX_LOADED: 't-idle' })
      const oldInode = statSync(bin()).ino
      replaceBinary()
      expect(statSync(bin()).ino).not.toBe(oldInode)

      const replaced = await ensureNative()
      expect(replaced.version).toBe(first.version)
      expect(replaced.pid).not.toBe(first.pid)
      expect(alive(first.pid)).toBe(false)
      expect(replaced.binIdentity).toBe(await binIdentity(bin()))
      expect(replaced.binIdentity).not.toBe(first.binIdentity)
      expect(readCodexServerRecord()).toEqual(replaced)
    })

    it('keeps the old executable while a turn is active and replaces it on the next idle ensure', async () => {
      const first = await ensureNative({ FAKE_CODEX_LOADED: 't-busy', FAKE_CODEX_ACTIVE: 't-busy' })
      replaceBinary()

      await expect(ensureNative()).resolves.toEqual(first)
      expect(readCodexServerRecord()).toEqual(first)
      expect(alive(first.pid)).toBe(true)

      const check = (await checkConnection(first.sock))!
      try {
        await check.rpc.request('fake/thread', { thread: { id: 't-busy', status: { type: 'idle' }, turns: [] } })
      } finally {
        check.close()
      }
      const replaced = await ensureNative()
      expect(replaced.pid).not.toBe(first.pid)
      expect(alive(first.pid)).toBe(false)
      expect(replaced.binIdentity).toBe(await binIdentity(bin()))
    })

    it('refreshes a live adapter before the next idle resume, preserving another launch in progress', async () => {
      let pending = true
      const adapter = new CodexAdapter({
        injectSkills: noSkills, binPath: bin(), env: { ORBIT_TEST_FAKE_CODEX: FAKE },
        launchPending: (id) => pending && id === 'a',
      })
      const cfg = (id: string) => ({ runId: id, nativeRef: 'thread-' + id, folder: home, model: 'test', permissionProfile: 'auto' as const })
      const first = await ensureNative()
      try {
        await adapter.resume(cfg('a'))
        expect(await adapter.sharedResumeCommand('thread-a')).toContain(' resume thread-a --remote ')
        await adapter.call('fake/log', {})
        replaceBinary()
        await adapter.resume(cfg('b'))
        await adapter.call('fake/log', {})
        expect(adapter.connectionGen).toBe(1)
        expect(alive(first.pid)).toBe(true)
        pending = false
        await adapter.resume(cfg('b'))
        const next = readCodexServerRecord()!
        started.add(next.pid)
        expect(adapter.connectionGen).toBe(2)
        expect(next.pid).not.toBe(first.pid)
        expect(next.binIdentity).toBe(await binIdentity(bin()))
        expect(alive(first.pid)).toBe(false)
      } finally {
        await adapter.dispose()
      }
    })

    it('shares concurrent warm binary reads and rechecks a launch that pins the connection while the read is out', async () => {
      const log = join(home, 'launches')
      let pinned = false
      const adapter = new CodexAdapter({
        injectSkills: noSkills, binPath: bin(), env: { ORBIT_TEST_FAKE_CODEX: FAKE, ORBIT_TEST_CODEX_LAUNCH_LOG: log },
        launchPending: () => pinned,
      })
      const cfg = { runId: 'r', nativeRef: 'thread-r', folder: home, model: 'test', permissionProfile: 'auto' as const }
      const check = serverHelpers.binIdentity
      const identity = vi.spyOn(serverHelpers, 'binIdentity')
      const launches = () => readFileSync(log, 'utf8').trim().split('\n')
      const release = deferred()
      try {
        await adapter.resume(cfg)
        await adapter.call('fake/log', {})
        const first = readCodexServerRecord()!
        started.add(first.pid)
        expect(launches()).toEqual(['--version', 'app-server'])
        expect(identity).not.toHaveBeenCalled()

        await adapter.resume(cfg)
        expect(identity).toHaveBeenCalledTimes(1)
        expect(launches()).toEqual(['--version', 'app-server'])

        const entered = deferred()
        identity.mockImplementationOnce(async (path) => {
          entered.resolve()
          await release.promise
          return check(path)
        })
        const warm = Promise.all([adapter.resume(cfg), adapter.resume(cfg)])
        await entered.promise
        expect(identity).toHaveBeenCalledTimes(2)
        pinned = true
        replaceBinary()
        release.resolve()
        await warm
        expect(readCodexServerRecord()?.pid).toBe(first.pid)
        expect(launches()).toEqual(['--version', 'app-server'])

        pinned = false
        await adapter.resume(cfg)
        const next = readCodexServerRecord()!
        started.add(next.pid)
        expect(identity).toHaveBeenCalledTimes(3)
        expect(next.pid).not.toBe(first.pid)
        expect(next.binIdentity).toBe(await check(bin()))
        expect(launches()).toEqual(['--version', 'app-server', '--version', 'app-server'])
      } finally {
        release.resolve()
        identity.mockRestore()
        await adapter.dispose()
      }
    })

    it.each(['completed', 'missing', 'compact', 'early compact', 'overlap', 'two replies'])('protects a terminal turn across disconnect until safe to refresh (%s)', async (notification) => {
      const adapter = new CodexAdapter({
        injectSkills: noSkills, binPath: bin(), env: { ORBIT_TEST_FAKE_CODEX: FAKE },
        ...(notification === 'missing' ? { landingTimeoutMs: 0 } : {}),
      })
      const cfg = { runId: 'r', nativeRef: 'thread-r', folder: home, model: 'test', permissionProfile: 'auto' as const }
      const first = await ensureNative()
      const threadId = cfg.nativeRef
      const notify = (id: string, status: 'inProgress' | 'completed') => {
        const turn = { id, status, items: [], error: null }
        const method = status === 'inProgress' ? 'turn/started' : 'turn/completed'
        return adapter.call('fake/emit', { threadId, message: { method, params: { threadId, turn } } })
      }
      const ended = vi.spyOn(adapter, 'terminalEnded')
      const joinThread = async (socket: string, run?: (rpc: JsonRpcClient) => Promise<void>) => {
        const lines = await connectWsLines(socket)
        const rpc = new JsonRpcClient(lines.stdout, lines.stdin, 'shared terminal')
        try {
          await expect(rpc.request('thread/resume', { threadId })).resolves.toMatchObject({ thread: { id: threadId } })
          await run?.(rpc)
        } finally {
          rpc.close(new Error('done'))
          lines.close()
        }
      }
      const socketOf = (command: string | null) => command!.split('unix://')[1]!.slice(0, -1)
      try {
        await adapter.call('fake/thread', { thread: { id: threadId, cwd: home, status: { type: 'idle' }, turns: [] } })
        await adapter.resume({ ...cfg, endsWithOrbit: true })
        const command = await adapter.sharedResumeCommand(threadId)
        const socket = socketOf(command)
        let turnId = 'compact'
        await joinThread(socket, async (rpc) => {
          await adapter.call('fake/log', {})
          replaceBinary()
          await adapter.resume(cfg)
          expect(adapter.connectionGen).toBe(1)
          expect(alive(first.pid)).toBe(true)
          if (notification === 'early compact') {
            const method = 'thread/compact/start'
            await adapter.call('fake/hold', { method })
            const answer = rpc.request(method, { threadId })
            await waitUntil(async () => expect(await adapter.call('fake/log', {})).toContainEqual(expect.objectContaining({ method })))
            await notify(turnId, 'inProgress')
            await adapter.call('fake/release', { method })
            await answer
          } else if (notification === 'compact') {
            await rpc.request('thread/compact/start', { threadId })
          } else {
            if (notification === 'overlap') await notify('previous', 'inProgress')
            const { turn } = (await rpc.request('turn/start', { threadId, input: [] })) as { turn: { id: string } }
            turnId = turn.id
            if (notification === 'two replies') {
              const second = (await rpc.request('turn/start', { threadId, input: [] })) as { turn: { id: string } }
              await notify(second.turn.id, 'completed')
            }
            if (notification === 'overlap') await notify('previous', 'completed')
          }
        })
        await waitUntil(() => expect(ended).toHaveBeenCalledWith(threadId))
        expect(await adapter.sharedResumeCommand(threadId)).toBe(command)
        if (notification !== 'missing') {
          // The terminal has its answer, but Orbit has not received turn/started yet.
          await adapter.resume(cfg)
          expect(adapter.connectionGen).toBe(1)
          if (notification === 'compact') await notify(turnId, 'inProgress')
          await notify(turnId, 'completed')
        }
        await adapter.resume(cfg)
        const next = readCodexServerRecord()!
        started.add(next.pid)
        expect(next.pid).not.toBe(first.pid)
        expect(alive(first.pid)).toBe(false)
        expect(existsSync(socket)).toBe(false)
        expect(next.binIdentity).toBe(await binIdentity(bin()))
        await joinThread(socketOf(await adapter.sharedResumeCommand(threadId)))
      } finally {
        await adapter.dispose()
      }
    })

    it('restarts an idle native server from a legacy record once', async () => {
      const first = await ensureNative({ FAKE_CODEX_LOADED: 't-idle' })
      const { binIdentity: _identity, ...legacy } = first
      writeFileSync(codexServerRecordPath(), JSON.stringify(legacy))

      const replaced = await ensureNative()
      expect(replaced.version).toBe(first.version)
      expect(replaced.pid).not.toBe(first.pid)
      expect(alive(first.pid)).toBe(false)
      expect(replaced.binIdentity).toBe(first.binIdentity)
      await expect(ensureNative()).resolves.toEqual(replaced)
    })
  })

  it('restarts on a version mismatch when no loaded thread has an active turn', async () => {
    const first = await ensure({ FAKE_CODEX_LOADED: 't-idle' })
    const upgraded = await ensure({ FAKE_CODEX_VERSION: '2.0.0' })
    expect(upgraded.pid).not.toBe(first.pid)
    expect(upgraded.version).toBe('codex-cli 2.0.0')
    expect(alive(first.pid)).toBe(false)
    expect(readCodexServerRecord()).toEqual(upgraded)
  })

  it('restarts on an args mismatch when no loaded thread has an active turn', async () => {
    const first = await ensure({ FAKE_CODEX_LOADED: 't-idle' })
    const base = await ensure({}, ['app-server'])
    expect(base.pid).not.toBe(first.pid)
    expect(base.args).toEqual(['app-server'])
    expect(alive(first.pid)).toBe(false)
    expect(readCodexServerRecord()).toEqual(base)
  })

  it("restarts, once idle, a server started with another OPENROUTER_API_KEY, recording a hash of it and never the key", async () => {
    const first = await ensure({ FAKE_CODEX_LOADED: 't-idle', OPENROUTER_API_KEY: 'sk-or-v1-first' })
    expect(await ensure({ OPENROUTER_API_KEY: 'sk-or-v1-first' })).toEqual(first)
    const changed = await ensure({ OPENROUTER_API_KEY: 'sk-or-v1-second' })
    expect(changed.pid).not.toBe(first.pid)
    expect(alive(first.pid)).toBe(false)
    expect(changed.envKey).toMatch(/^[0-9a-f]{16}$/)
    expect(changed.envKey).not.toBe(first.envKey)
    expect(readFileSync(codexServerRecordPath(), 'utf8')).not.toContain('sk-or-v1')
  })

  it('restarts, once idle, a server started with an OPENROUTER_API_KEY once the key is gone from the environment', async () => {
    const inherited = process.env['OPENROUTER_API_KEY']
    delete process.env['OPENROUTER_API_KEY']
    try {
      const first = await ensure({ FAKE_CODEX_LOADED: 't-idle', OPENROUTER_API_KEY: 'sk-or-v1-first' })
      expect(first.envKey).toMatch(/^[0-9a-f]{16}$/)
      const removed = await ensure()
      expect(removed.pid).not.toBe(first.pid)
      expect(alive(first.pid)).toBe(false)
      expect(removed.envKey ?? '').toBe('')
      expect(readCodexServerRecord()).toEqual(removed)
    } finally {
      if (inherited !== undefined) process.env['OPENROUTER_API_KEY'] = inherited
    }
  })

  it('keeps a server whose only difference is its OPENROUTER_API_KEY while a turn runs on it', async () => {
    const first = await ensure({ FAKE_CODEX_LOADED: 't-busy', FAKE_CODEX_ACTIVE: 't-busy', OPENROUTER_API_KEY: 'sk-or-v1-first' })
    const again = await ensure({ OPENROUTER_API_KEY: 'sk-or-v1-second' })
    expect(again.pid).toBe(first.pid)
    expect(alive(first.pid)).toBe(true)
  })

  it('reuses a server recorded before envKey existed when no OPENROUTER_API_KEY is set', async () => {
    const first = await ensure({ OPENROUTER_API_KEY: '' })
    const { envKey: _envKey, ...old } = first
    writeFileSync(codexServerRecordPath(), JSON.stringify(old))
    const again = await ensure({ OPENROUTER_API_KEY: '' })
    expect(again.pid).toBe(first.pid)
  })

  it('restarts, once idle, a server recorded before envKey existed when an OPENROUTER_API_KEY is set: its own cannot be told', async () => {
    const first = await ensure({ FAKE_CODEX_LOADED: 't-idle', OPENROUTER_API_KEY: '' })
    const { envKey: _envKey, ...old } = first
    writeFileSync(codexServerRecordPath(), JSON.stringify(old))
    const again = await ensure({ OPENROUTER_API_KEY: 'sk-or-v1-new' })
    expect(again.pid).not.toBe(first.pid)
    expect(alive(first.pid)).toBe(false)
    expect(again.envKey).toMatch(/^[0-9a-f]{16}$/)
  })

  it('errors on a mismatch, naming it, while a loaded thread has an active turn, and leaves that server running', async () => {
    const first = await ensure({ FAKE_CODEX_LOADED: 't-idle,t-busy', FAKE_CODEX_ACTIVE: 't-busy' })
    const err = await failure(ensure({ FAKE_CODEX_VERSION: '2.0.0' }))
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toMatch(/codex-cli 1\.0\.0/)
    expect(err.message).toMatch(/codex-cli 2\.0\.0/)
    expect(err.message).toMatch(/t-busy/)
    expect(err.message).not.toMatch(/t-idle/)
    expect(alive(first.pid)).toBe(true)
    expect(readCodexServerRecord()).toEqual(first)
  })

  it('starts fresh from a stale record: a dead pid, or a live pid that is not the server', async () => {
    mkdirSync(join(home, 'run'), { recursive: true })
    const stale = (pid: number) =>
      writeFileSync(codexServerRecordPath(), JSON.stringify({ pid, sock: codexServerSocket(), version: 'codex-cli 1.0.0', args: ARGS }))
    // A pid far past any live one, then this test process itself: neither is Orbit's server, and neither is killed.
    stale(99_999_999)
    const fresh = await ensure()
    expect(fresh.pid).not.toBe(99_999_999)
    await stopCodexServer()

    stale(process.pid)
    const again = await ensure()
    expect(again.pid).not.toBe(process.pid)
    expect(alive(process.pid)).toBe(true)
  })

  it('a server that exits before it answers fails with its output, and leaves no record', async () => {
    // Keep real timers for the preflight process scan: ps can need a retry while another process execs.
    // Freeze at spawn so only the exit, never a poll or handshake timer, can end the server wait.
    const spawnServer = detached.spawnDetached
    const launch = vi.spyOn(detached, 'spawnDetached').mockImplementationOnce((...args) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      return spawnServer(...args)
    })
    try {
      const err = await failure(ensure({ FAKE_CODEX_FAIL: 'fatal: config.toml is broken' }))
      expect(err).toBeInstanceOf(Error)
      expect(launch).toHaveBeenCalledOnce()
      expect(err.message).toMatch(/config\.toml is broken/)
      expect(existsSync(codexServerRecordPath())).toBe(false)
    } finally {
      launch.mockRestore()
      vi.useRealTimers()
    }
  })

  describe('waits for as long as codex runs, with no time limit', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('on `codex --version`', async () => {
      // On the real clock: the check runs under child_process's own timer, which faked timers never reach. Held past
      // the 5 s the check once allowed, as an endpoint-security agent's queue holds a healthy codex.
      const hold = join(home, 'version-hold')
      const releasedAt = Date.now() + 6000
      const release = setTimeout(() => writeFileSync(hold, ''), 6000)
      try {
        await ensure({ FAKE_CODEX_VERSION_HOLD: hold })
      } finally {
        clearTimeout(release)
      }
      expect(Date.now()).toBeGreaterThanOrEqual(releasedAt)
    })

    it('on the new server answering on its socket', async () => {
      // Orbit's clock (timers and Date) is faked and run a minute on while codex is held, four times the 15 s the wait
      // once allowed; codex itself runs on the real clock. Each step lets one poll of Orbit's run, so the wait sees the time pass as it would.
      const hold = join(home, 'listen-hold')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
      let outcome: string | null = null
      const starting = ensure({ FAKE_CODEX_LISTEN_HOLD: hold }).then(
        () => (outcome = 'started'),
        (err: Error) => (outcome = err.message),
      )
      // The server is started and recorded, then polled for while it is held.
      await waitUntil(async () => {
        await vi.advanceTimersByTimeAsync(50)
        expect(readCodexServerRecord()).not.toBeNull()
      })
      started.add(readCodexServerRecord()!.pid)
      for (let second = 0; second < 60; second++) await vi.advanceTimersByTimeAsync(1000)
      expect(outcome).toBeNull()
      writeFileSync(hold, '')
      await waitUntil(async () => {
        await vi.advanceTimersByTimeAsync(50)
        expect(outcome).not.toBeNull()
      })
      await starting
      expect(outcome).toBe('started')
    })
  })

  describe('the codex version, remembered across launches', () => {
    const SERVER = '../../../src/main/providers/codex/server'
    type Server = typeof import('../../../src/main/providers/codex/server')
    const kept = () => join(home, 'codex-versions.json')
    /** The version as a new launch reads it: a fresh copy of the module, so nothing is remembered in memory. */
    const atLaunch = async (bin: string, added: NodeJS.ProcessEnv): Promise<string> => {
      vi.resetModules()
      const server = (await import(SERVER)) as Server
      return server.codexVersion(bin, { ...process.env, ...added }, added)
    }

    it("a later launch takes the version an earlier one read for the same binary, whatever of Orbit's own environment changed", async () => {
      // A real binary (this worker's own, which prints its version), passed Orbit's whole environment as the app does,
      // with a variable that differs every launch (launchd numbers Orbit's service each time) and a secret.
      const bin = process.execPath
      process.env['ORBIT_TEST_LAUNCH'] = 'first'
      process.env['ORBIT_TEST_SECRET'] = 'sk-orbit-test-secret'
      try {
        const first = await atLaunch(bin, { ...process.env })
        expect(first).toMatch(/^v\d+\./)
        // What the file holds is what a later launch returns, so this one never ran the binary.
        writeFileSync(kept(), readFileSync(kept(), 'utf8').replace(first, 'codex-cli remembered'))
        process.env['ORBIT_TEST_LAUNCH'] = 'second'
        expect(await atLaunch(bin, { ...process.env })).toBe('codex-cli remembered')
        expect(readFileSync(kept(), 'utf8')).not.toContain('sk-orbit-test-secret')
      } finally {
        delete process.env['ORBIT_TEST_LAUNCH']
        delete process.env['ORBIT_TEST_SECRET']
      }
    })

    it('never remembers a script, which may run a codex that changed behind it, nor reads an unreadable file', async () => {
      const log = join(home, 'versions.log')
      const added = { FAKE_CODEX_VERSION: '1.0.0', FAKE_CODEX_VERSION_LOG: log }
      expect(await atLaunch(FAKE, added)).toBe('codex-cli 1.0.0')
      expect(await atLaunch(FAKE, added)).toBe('codex-cli 1.0.0')
      expect(readFileSync(log, 'utf8').split('\n').filter(Boolean)).toHaveLength(2)
      expect(existsSync(kept())).toBe(false)
      // A versions file that cannot be read is no failure: the binary is asked.
      mkdirSync(kept())
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      expect(await atLaunch(process.execPath, { ...process.env })).toMatch(/^v\d+\./)
      warn.mockRestore()
    })

    it("a binary's identity changes when it is rewritten in place, whatever its modified time; a script has none", async () => {
      const { binIdentity } = (await import(SERVER)) as Server
      // npm gives every file it installs one fixed time, so an upgrade can leave the modified time as it was.
      const NPM_TIME = new Date('1985-10-26T08:15:00Z')
      const bin = join(home, 'codex')
      writeFileSync(bin, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1, 2, 3]))
      utimesSync(bin, NPM_TIME, NPM_TIME)
      const before = await binIdentity(bin)
      expect(before).not.toBe('')
      writeFileSync(bin, readFileSync(bin))
      utimesSync(bin, NPM_TIME, NPM_TIME)
      expect(await binIdentity(bin)).not.toBe(before)
      writeFileSync(bin, '#!/bin/sh\nexec codex "$@"\n')
      expect(await binIdentity(bin)).toBe('')
    })
  })

  describe('a start ended by its signal (a Stop, or its connection closed)', () => {
    it('ends a held `codex --version`; the next start runs it again', async () => {
      const hold = join(home, 'version-hold')
      const ending = new AbortController()
      const starting = ensure({ FAKE_CODEX_VERSION_HOLD: hold }, ARGS, ending.signal)
      ending.abort(new Error('stopped'))
      await expect(starting).rejects.toThrow('stopped')
      expect(readCodexServerRecord()).toBeNull()
      writeFileSync(hold, '')
      const record = await ensure({ FAKE_CODEX_VERSION_HOLD: hold })
      expect(alive(record.pid)).toBe(true)
    })

    it('leaves a held `codex --version` running for another start still waiting on it', async () => {
      const hold = join(home, 'version-hold')
      const ending = new AbortController()
      const stopped = ensure({ FAKE_CODEX_VERSION_HOLD: hold }, ARGS, ending.signal)
      const waiting = ensure({ FAKE_CODEX_VERSION_HOLD: hold })
      ending.abort(new Error('stopped'))
      await expect(stopped).rejects.toThrow('stopped')
      writeFileSync(hold, '')
      const record = await waiting
      expect(alive(record.pid)).toBe(true)
    })

    it('ends the wait on a new server that has not answered; the next start replaces it', async () => {
      const hold = join(home, 'listen-hold')
      const ending = new AbortController()
      const starting = ensure({ FAKE_CODEX_LISTEN_HOLD: hold }, ARGS, ending.signal)
      await waitUntil(() => expect(readCodexServerRecord()).not.toBeNull(), starting)
      const held = readCodexServerRecord()!.pid
      started.add(held)
      ending.abort(new Error('stopped'))
      await expect(starting).rejects.toThrow('stopped')
      // Recorded and running, it is the next start's to check.
      expect(readCodexServerRecord()?.pid).toBe(held)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const record = await ensure()
      warn.mockRestore()
      expect(record.pid).not.toBe(held)
      await waitUntil(() => expect(alive(held)).toBe(false))
    })
  })

  it('stopCodexServer stops the recorded server and removes its record and socket', async () => {
    const record = await ensure()
    await stopCodexServer()
    await waitUntil(() => expect(alive(record.pid)).toBe(false))
    expect(existsSync(codexServerRecordPath())).toBe(false)
    expect(existsSync(record.sock)).toBe(false)
  })

  describe('a server of Orbit\'s still running after its record and socket link were lost', () => {
    /** A private folder for the server's real socket and its lock on the listen path, as /private/tmp/codex-daemon-<uid>. */
    const daemonDir = (): string => {
      const dir = join(home, 'daemon')
      mkdirSync(dir, { mode: 0o700 })
      return dir
    }
    /** Starts a server, then loses its record and the link at Orbit's socket path, leaving it running. */
    async function lose(env: Record<string, string>): Promise<CodexServerRecord> {
      const lost = await ensure(env)
      rmSync(codexServerRecordPath())
      rmSync(lost.sock)
      return lost
    }

    it('is taken back, and restarted once no turn runs on it, where a new server alone fails on the held path', async () => {
      const env = { FAKE_CODEX_SOCK_DIR: daemonDir() }
      const lost = await lose(env)
      const fresh = await ensure(env)
      expect(fresh.pid).not.toBe(lost.pid)
      await waitUntil(() => expect(alive(lost.pid)).toBe(false))
      expect(readCodexServerRecord()).toEqual(fresh)
      const lines = await connectCodexServer(fresh.sock)
      lines.close()
    })

    it('with a turn running is recorded again and used as it is, its socket linked back', async () => {
      const busyEnv = { FAKE_CODEX_SOCK_DIR: daemonDir(), FAKE_CODEX_LOADED: 'thr-busy', FAKE_CODEX_ACTIVE: 'thr-busy' }
      const lost = await lose(busyEnv)
      const taken = await ensure(busyEnv)
      expect(taken).toEqual({ pid: lost.pid, sock: lost.sock, version: 'unknown', args: [] })
      expect(alive(lost.pid)).toBe(true)
      // Reachable again at Orbit's path, so runs, the watcher and the next launch can use or stop it.
      await expect(codexServerBusyThreads()).resolves.toEqual(['thr-busy'])
    })

    it('still recorded, with only its socket link lost, is linked back and reused, never stopped mid-turn', async () => {
      const env = { FAKE_CODEX_SOCK_DIR: daemonDir(), FAKE_CODEX_LOADED: 'thr-busy', FAKE_CODEX_ACTIVE: 'thr-busy' }
      const record = await ensure(env)
      rmSync(record.sock)
      await expect(ensure(env)).resolves.toEqual(record)
      expect(alive(record.pid)).toBe(true)
      await expect(codexServerBusyThreads()).resolves.toEqual(['thr-busy'])
    })

    it('answering on the socket, but not a process Orbit can place, is never started over', async () => {
      mkdirSync(join(home, 'run'), { mode: 0o700, recursive: true })
      const sock = codexServerSocket()
      // Its command line does not end with the listen args, so neither the record nor the process scan names it.
      const other = spawn(FAKE, ['app-server', '--listen', `unix://${sock}`, '--trailing'], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, FAKE_CODEX_VERSION: '1.0.0' },
      })
      started.add(other.pid!)
      await waitUntil(async () => (await connectCodexServer(sock)).close(), once(other, 'exit'))
      const err = await failure(ensure())
      expect(err.message).toMatch(/answers on .*codex\.sock, but Orbit cannot tell which process it is/)
      expect(alive(other.pid!)).toBe(true)
      expect(existsSync(sock)).toBe(true)
      expect(readCodexServerRecord()).toBeNull()
    })

    it('leaves a process that only names the path, holding no socket, alone', async () => {
      mkdirSync(join(home, 'run'), { mode: 0o700, recursive: true })
      const lookalike = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)', 'app-server', '--listen', `unix://${codexServerSocket()}`], {
        stdio: 'ignore',
      })
      started.add(lookalike.pid!)
      const fresh = await ensure()
      expect(fresh.pid).not.toBe(lookalike.pid)
      expect(alive(lookalike.pid!)).toBe(true)
    })
  })

  it('refuses a socket path too long for macOS', () => {
    process.env['ORBIT_HOME'] = `/tmp/${'x'.repeat(100)}`
    expect(() => codexServerSocket()).toThrow(/too long/)
  })
})

describe('timedRequest', () => {
  it('rejects naming the method once the server has not answered in time, and gives the request up', async () => {
    const toServer = new PassThrough()
    const fromServer = new PassThrough()
    const rpc = new JsonRpcClient(fromServer, toServer, 'codex app-server')
    const sent: string[] = []
    toServer.on('data', (c: Buffer) => sent.push(c.toString()))
    await expect(timedRequest(rpc, 'thread/read', {}, 50)).rejects.toThrow('codex app-server did not answer thread/read within 0.05s')
    // A late answer to the given-up request goes nowhere.
    const id = (JSON.parse(sent[0]!) as { id: number }).id
    fromServer.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: {} })}\n`)
    await expect(timedRequest(rpc, 'fake/echo', {}, 50)).rejects.toThrow(/fake\/echo/)
    rpc.close(new Error('test over'))
  })
})

describe('connectWsLines', () => {
  let http: Server | null = null
  afterEach(() => {
    http?.close()
    http = null
  })

  /** An in-process WebSocket server on a unix socket; `onFrame` sees every frame the client sent. */
  async function listen(onFrame: (text: string, reply: (t: string) => void) => void): Promise<string> {
    mkdirSync(join(home, 'run'), { recursive: true })
    const sock = join(home, 'run', 'ws.sock')
    http = createServer()
    new WebSocketServer({ server: http }).on('connection', (ws) => ws.on('message', (d) => onFrame(String(d), (t) => ws.send(t))))
    await new Promise<void>((r) => http!.listen(sock, r))
    return sock
  }

  it('sends one frame per line and reads one line per frame', async () => {
    const frames: string[] = []
    const sock = await listen((text, reply) => {
      frames.push(text)
      reply(`{"echo":${text}}`)
    })
    const lines = await connectWsLines(sock)
    const got: string[] = []
    lines.stdout.on('data', (c: Buffer) => got.push(c.toString()))
    // Two lines in one write, then one split across writes (and across a multi-byte character).
    lines.stdin.write('{"a":1}\n{"b":2}\n{"c":"é')
    lines.stdin.write(Buffer.from('"}\n'))
    await vi.waitFor(() => expect(got.join('')).toBe('{"echo":{"a":1}}\n{"echo":{"b":2}}\n{"echo":{"c":"é"}}\n'))
    expect(frames).toEqual(['{"a":1}', '{"b":2}', '{"c":"é"}'])
    lines.close()
  })

  it('ends stdout and settles closed when the socket closes', async () => {
    const sock = await listen(() => {})
    const lines = await connectWsLines(sock)
    const ended = new Promise<void>((r) => lines.stdout.on('end', r))
    lines.stdout.resume()
    lines.close()
    await ended
    await expect(lines.closed).resolves.toMatchObject({ error: null })
  })

  it('a socket that does not answer rejects with an error naming it', async () => {
    const sock = join(home, 'run', 'nobody.sock')
    await expect(connectWsLines(sock)).rejects.toThrow(sock)
  })
})

describe('CodexAdapter on the socket', () => {
  const adapterFor = (env: Record<string, string> = {}) => new CodexAdapter({ injectSkills: noSkills, binPath: FAKE, env: { FAKE_CODEX_VERSION: '1.0.0', ...env } })
  const track = () => {
    const r = readCodexServerRecord()
    if (r) started.add(r.pid)
    return r
  }

  it('talks JSON-RPC through Orbit server; a closed connection leaves the server running for the next', async () => {
    const keep = { watch: async () => true, busyThreads: async () => null, stopServer: async () => {}, leave: () => {} }
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: FAKE, env: { FAKE_CODEX_VERSION: '1.0.0' }, serverSteps: keep })
    await expect(adapter.call('fake/echo', { hi: 1 })).resolves.toEqual({ hi: 1 })
    const record = track()!
    expect(record.args).toEqual(ARGS)
    await adapter.dispose()
    expect(adapter.connectionGen).toBeNull()
    expect(alive(record.pid)).toBe(true)

    const next = adapterFor()
    await expect(next.call('fake/echo', { again: true })).resolves.toEqual({ again: true })
    expect(track()!.pid).toBe(record.pid)
    // No turn runs there: the quit stops the server once the connection closed.
    await next.dispose()
    expect(next.connectionGen).toBeNull()
    expect(readCodexServerRecord()).toBeNull()
    await waitUntil(() => expect(alive(record.pid)).toBe(false))
  })

  it("a presence record that cannot be written fails the call at once with that error, starting no server", async () => {
    // A file where the presence folder goes, so writing Orbit's presence throws before anything is awaited.
    writeFileSync(join(home, 'codex-orbits'), 'not a folder')
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: FAKE, env: { FAKE_CODEX_VERSION: '1.0.0' }, callTimeoutMs: 20_000 })
    const at = Date.now()
    await expect(adapter.call('fake/echo', {})).rejects.toThrow(/codex-orbits/)
    expect(Date.now() - at).toBeLessThan(5000)
    expect(readCodexServerRecord()).toBeNull()
    expect(adapter.connectionGen).toBeNull()
  })

  it('a server that cannot start fails the call with its output, and never falls back to a stdio child', async () => {
    const adapter = adapterFor({ FAKE_CODEX_FAIL: 'fatal: codex home is unreadable' })
    await expect(adapter.call('fake/echo', {})).rejects.toThrow(/codex home is unreadable/)
    expect(readCodexServerRecord()).toBeNull()
  })

  it('a build that rejects the question flag is restarted without it, from the server output', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const adapter = adapterFor({ FAKE_CODEX_NO_ENABLE: '1' })
    await expect(adapter.call('fake/echo', { ok: 1 })).resolves.toEqual({ ok: 1 })
    expect(track()!.args).toEqual(['app-server'])
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/rejected --enable/))
    warn.mockRestore()
    await adapter.dispose()
  })

  it('a server that dies fails the pending call with its output', async () => {
    const adapter = adapterFor()
    await adapter.call('fake/echo', {})
    track()
    await expect(adapter.call('fake/crash', {})).rejects.toThrow(/fake codex crashed on request/)
    await waitUntil(() => expect(adapter.connectionGen).toBeNull())
  })
})

describe("the Codex terminal's relay", () => {
  /** Each folder's injection names its folder, so the roots set say whose skills a turn loads. */
  const inject = async (folder: string) => ({ dir: `/inject${folder}`, skills: [{ name: 'x', dir: `${folder}/x` }] })
  const runCfg = (extra: Partial<RunConfig> = {}): RunConfig & { nativeRef: string } => ({
    runId: 'r1',
    folder: '/w/a',
    model: 'gpt-6.1-terra',
    permissionProfile: 'auto',
    nativeRef: 'thr-a',
    ...extra,
  })
  const adapterWith = (injectSkills = inject) => new CodexAdapter({ injectSkills, binPath: FAKE, env: { FAKE_CODEX_VERSION: '1.0.0' } })
  const ends: (() => void)[] = []
  afterEach(() => {
    for (const end of ends.splice(0)) end()
  })

  /**
   * A thread Codex has, working in `cwd` (or the first of its selected `environments`), on `modelProvider` when given;
   * `turnError` makes Codex refuse a turn/start on it.
   */
  const thread = (adapter: CodexAdapter, id: string, cwd: string, more: { turnError?: string; environments?: { cwd: string }[]; modelProvider?: string } = {}) =>
    adapter.call('fake/thread', {
      thread: {
        id,
        cwd,
        status: { type: 'idle' },
        turns: [],
        environments: (more.environments ?? []).map((e) => ({ environmentId: 'local', runtimeWorkspaceRoots: [], ...e })),
        ...(more.modelProvider ? { modelProvider: more.modelProvider } : {}),
      },
      turnError: more.turnError,
    })

  /**
   * The terminal's Codex on the relay terminalLaunch made, on the run's thread (in the run's folder unless `cwd` says
   * otherwise, on `modelProvider` when given): a request goes there and resolves with its answer. `close` ends its terminal as Orbit does (the launch's
   * own end, then terminalEnded).
   */
  async function tui(adapter: CodexAdapter, cfg: RunConfig & { nativeRef: string }, cwd = cfg.folder, modelProvider?: string) {
    await thread(adapter, cfg.nativeRef, cwd, { modelProvider })
    const launch = await adapter.terminalLaunch(cfg)
    started.add(readCodexServerRecord()!.pid)
    ends.push(() => launch.end?.())
    const remote = launch.args[launch.args.indexOf('--remote') + 1]!
    const lines = await connectWsLines(remote.replace(/^unix:\/\//, ''))
    const rpc = new JsonRpcClient(lines.stdout, lines.stdin, 'tui')
    ends.push(() => {
      rpc.close(new Error('done'))
      lines.close()
    })
    const close = () => {
      launch.end!()
      adapter.terminalEnded(cfg.nativeRef)
    }
    return { launch, remote, rpc, close }
  }

  /** A request of the terminal's, whatever the fake answers (of the turn methods it has only turn/start and thread/goal/set). */
  const ask = (rpc: JsonRpcClient, method: string, params: unknown) => rpc.request(method, params).catch(() => {})

  /** What the server got, as `set <roots>` for each skill roots set and the method for the calls named. */
  const trail = async (adapter: CodexAdapter, shown: string[]) =>
    (await adapter.call<{ method: string; params: Record<string, unknown> }[]>('fake/log', {}))
      .filter((m) => m.method === 'skills/extraRoots/set' || shown.includes(m.method))
      .map((m) => (m.method === 'skills/extraRoots/set' ? `set ${(m.params['extraRoots'] as string[]).join(',') || '[]'}` : m.method))

  it('shares a live thread through one external relay across opens and removes it on quit', async () => {
    const adapter = adapterWith()
    const cfg = runCfg()
    expect(await adapter.sharedResumeCommand(cfg.nativeRef)).toBeNull()
    await thread(adapter, cfg.nativeRef, cfg.folder)
    started.add(readCodexServerRecord()!.pid)
    await adapter.resume(cfg)
    const [command, again] = await Promise.all([adapter.sharedResumeCommand(cfg.nativeRef), adapter.sharedResumeCommand(cfg.nativeRef)])
    expect(command).toContain(" resume thr-a --remote 'unix://")
    expect(again).toBe(command)
    const socket = command!.split('unix://')[1]!.slice(0, -1)
    expect(socket).not.toBe(codexServerSocket())
    const lines = await connectWsLines(socket)
    const rpc = new JsonRpcClient(lines.stdout, lines.stdin, 'external tui')
    await expect(rpc.request('thread/resume', { threadId: 'thr-b' })).rejects.toThrow(/only for the Codex thread/)
    await ask(rpc, 'turn/start', { threadId: cfg.nativeRef, input: [] })
    expect(await trail(adapter, ['turn/start'])).toContain('turn/start')
    rpc.close(new Error('done'))
    lines.close()
    await lines.closed
    expect(await adapter.sharedResumeCommand(cfg.nativeRef)).toBe(command)
    await adapter.dispose()
    expect(existsSync(socket)).toBe(false)
  })

  it("runs the terminal's turn under its own folder's skills, whichever folder's roots the server had", async () => {
    const adapter = adapterWith()
    const { launch, remote, rpc } = await tui(adapter, runCfg())
    expect(launch.args.slice(0, 2)).toEqual(['resume', 'thr-a'])
    // Its own socket in Orbit's run folder, never the server's.
    expect(remote).toMatch(/\/run\/t\d+\.sock$/)
    expect(remote.startsWith(`unix://${join(home, 'run')}/`)).toBe(true)
    // Never a longer path than the server's: any data root the server's socket fits, the terminal's fits.
    expect(remote.length).toBeLessThanOrEqual(`unix://${codexServerSocket()}`.length)
    // Another folder's skills listed first: the server now has /w/b's roots.
    await ask(rpc, 'skills/list', { cwds: ['/w/b'] })
    await ask(rpc, 'turn/start', { threadId: 'thr-a', input: [] })
    await ask(rpc, 'turn/steer', { threadId: 'thr-a', input: [], expectedTurnId: 'x' })
    expect(await trail(adapter, ['skills/list', 'turn/start', 'turn/steer'])).toEqual([
      'set /inject/w/b',
      'skills/list',
      'set /inject/w/a',
      'turn/start',
      // Already /w/a's: not set again.
      'turn/steer',
    ])
    await adapter.dispose()
  })

  it("loads a thread on OpenRouter on its route before the terminal joins it, the resume naming the model provider", async () => {
    const route = openRouterRoute('keychain', keychainReadArgs('Orbit OpenRouter'))
    const adapter = new CodexAdapter({
      injectSkills: inject,
      binPath: FAKE,
      env: { FAKE_CODEX_VERSION: '1.0.0' },
      route: async (model) => (model.startsWith('openrouter/') ? route : undefined),
    })
    const { launch } = await tui(adapter, runCfg({ model: 'openrouter/auto-code' }), '/w/a', 'orbit-openrouter')
    expect(launch.args.slice(0, 2)).toEqual(['resume', 'thr-a'])
    const resumes = (await adapter.call<{ method: string; params: Record<string, unknown> }[]>('fake/log', {})).filter((m) => m.method === 'thread/resume')
    expect(resumes).toHaveLength(1)
    expect(resumes[0]!.params).toMatchObject({
      threadId: 'thr-a',
      model: 'openrouter/auto-code',
      modelProvider: 'orbit-openrouter',
      config: { model_providers: { 'orbit-openrouter': route.providerConfig } },
    })
    await adapter.dispose()
  })

  it("leaves a thread on OpenRouter's model id but a provider of the user's own on that provider, needing no key of Orbit's", async () => {
    const adapter = new CodexAdapter({
      injectSkills: inject,
      binPath: FAKE,
      env: { FAKE_CODEX_VERSION: '1.0.0' },
      route: async () => Promise.reject(new Error('no key of Orbit asked for')),
    })
    await tui(adapter, runCfg({ model: 'openrouter/auto' }), '/w/a', 'openrouter')
    // Orbit loads nothing first: the terminal resumes it itself, on the provider it was made on.
    const methods = (await adapter.call<{ method: string }[]>('fake/log', {})).map((m) => m.method)
    expect(methods).toContain('thread/read')
    expect(methods).not.toContain('thread/resume')
    await adapter.dispose()
  })

  it("refuses a run on the shell's OpenRouter key while Orbit's server, kept for a running turn, holds an older one", async () => {
    const env = { FAKE_CODEX_VERSION: '1.0.0', FAKE_CODEX_LOADED: 't-busy', FAKE_CODEX_ACTIVE: 't-busy' }
    const first = new CodexAdapter({ injectSkills: inject, binPath: FAKE, env: { ...env, OPENROUTER_API_KEY: 'sk-or-v1-first' } })
    await first.call('fake/log', {})
    started.add(readCodexServerRecord()!.pid)
    const shellRoute = openRouterRoute('shell', keychainReadArgs('Orbit OpenRouter'))
    const keychainRoute = openRouterRoute('keychain', keychainReadArgs('Orbit OpenRouter'))
    const later = (route: typeof shellRoute) =>
      new CodexAdapter({ injectSkills: inject, binPath: FAKE, env: { ...env, OPENROUTER_API_KEY: 'sk-or-v1-second' },
        route: async () => route,
        storedItemIds: () => [],
        lastUserTurn: () => ({ lastUserText: null, lastUserAt: null }),
      })
    const onShell = later(shellRoute)
    // The preflight before a run is written starts nothing and asks nothing of the server: only the key is checked there.
    await expect(onShell.checkModel('openrouter/auto')).resolves.toBeUndefined()
    // The thread the server kept running, its turn in progress, on Orbit's OpenRouter provider.
    await onShell.call('fake/thread', {
      thread: {
        id: 't-busy',
        cwd: '/w/a',
        status: { type: 'active', activeFlags: [] },
        modelProvider: 'orbit-openrouter',
        turns: [{ id: 'turn-busy', status: 'inProgress', items: [] }],
      },
    })
    const busyRun = runCfg({ runId: 'r-busy', model: 'openrouter/auto', nativeRef: 't-busy' })
    // New work on the shell key is refused: a start, and a resume to send on.
    await expect(onShell.start(runCfg({ runId: 'r-new', model: 'openrouter/auto' }), { text: 'hi', images: [] })).rejects.toThrow(SHELL_KEY_STALE)
    await expect(onShell.resume(busyRun)).rejects.toThrow(SHELL_KEY_STALE)
    // A reattach to the turn that kept the server never is: it is taken back.
    await expect(onShell.reattach(busyRun)).resolves.toBe('attached')
    // Taken back, it still takes no new turn on that key: the next resume to send on, live now, asks as a cold one does.
    await expect(onShell.resume(busyRun)).rejects.toThrow(SHELL_KEY_STALE)
    // A saved key is read through the Keychain, never the server's environment: new work runs.
    const onKeychain = later(keychainRoute)
    await expect(onKeychain.resume({ ...busyRun, runId: 'r-keychain' })).resolves.toBeUndefined()
    // The same key the server holds runs on the shell too.
    const same = new CodexAdapter({ injectSkills: inject, binPath: FAKE, env: { ...env, OPENROUTER_API_KEY: 'sk-or-v1-first' }, route: async () => shellRoute })
    await expect(same.resume({ ...busyRun, runId: 'r-same' })).resolves.toBeUndefined()
    for (const a of [first, onShell, onKeychain, same]) await a.dispose()
  })

  it("loads nothing first for a thread on one of Codex's own models: the terminal resumes it itself", async () => {
    const adapter = adapterWith()
    await tui(adapter, runCfg())
    const methods = (await adapter.call<{ method: string }[]>('fake/log', {})).map((m) => m.method)
    expect(methods).not.toContain('thread/resume')
    await adapter.dispose()
  })

  it("loads the folder Codex has for another thread the terminal moved to, and a turn's own cwd over it", async () => {
    const adapter = adapterWith()
    await thread(adapter, 'thr-c', '/w/c')
    const { rpc } = await tui(adapter, runCfg())
    await rpc.request('turn/start', { threadId: 'thr-c', input: [] })
    // A review names no folder (review/start has no cwd): the thread's.
    await ask(rpc, 'review/start', { threadId: 'thr-a', target: { type: 'uncommittedChanges' } })
    await rpc.request('turn/start', { threadId: 'thr-a', cwd: '/w/d', input: [] })
    expect(await trail(adapter, ['turn/start', 'review/start'])).toEqual([
      'set /inject/w/c',
      'turn/start',
      'set /inject/w/a',
      'review/start',
      'set /inject/w/d',
      'turn/start',
    ])
    await adapter.dispose()
  })

  it("loads the folder of the environment the thread has selected for a turn that names none", async () => {
    const adapter = adapterWith()
    await thread(adapter, 'thr-g', '/w/a', { environments: [{ cwd: '/w/g' }] })
    const { rpc } = await tui(adapter, runCfg())
    await rpc.request('turn/start', { threadId: 'thr-g', input: [] })
    expect(await trail(adapter, ['turn/start'])).toEqual(['set /inject/w/g', 'turn/start'])
    await adapter.dispose()
  })

  it("holds no roots for a turn its terminal went before it was sent: another folder's list goes on at once", async () => {
    const adapter = adapterWith()
    const { launch, rpc } = await tui(adapter, runCfg())
    const other = await tui(adapter, runCfg({ runId: 'r2', nativeRef: 'thr-b' }))
    await adapter.call('fake/hold', { method: 'skills/extraRoots/set' })
    void ask(rpc, 'turn/start', { threadId: 'thr-a', input: [] })
    await waitUntil(async () => expect(await trail(adapter, [])).toEqual(['set /inject/w/a']))
    // The terminal goes while its folder's roots are being set: its turn is never sent.
    launch.end!()
    await adapter.call('fake/release', { method: 'skills/extraRoots/set' })
    await ask(other.rpc, 'skills/list', { cwds: ['/w/b'] })
    expect(await trail(adapter, ['turn/start', 'skills/list'])).toEqual(['set /inject/w/a', 'set /inject/w/b', 'skills/list'])
    await adapter.dispose()
  })

  it("loads the folder of the environment a turn selects, over its cwd and the thread's", async () => {
    const adapter = adapterWith()
    const { rpc } = await tui(adapter, runCfg())
    await ask(rpc, 'turn/start', { threadId: 'thr-a', input: [], cwd: '/w/c', environments: [{ environmentId: 'local', cwd: '/w/f' }] })
    // An empty list selects none: the thread's folder.
    await ask(rpc, 'turn/start', { threadId: 'thr-a', input: [], environments: [] })
    expect(await trail(adapter, ['turn/start'])).toEqual(['set /inject/w/f', 'turn/start', 'set /inject/w/a', 'turn/start'])
    await adapter.dispose()
  })

  it("refuses the terminal's own skill roots, which would leave Orbit's record of the server's wrong", async () => {
    const adapter = adapterWith()
    const { rpc } = await tui(adapter, runCfg())
    await ask(rpc, 'skills/list', { cwds: ['/w/a'] })
    await expect(rpc.request('skills/extraRoots/set', { extraRoots: ['/w/b'] })).rejects.toThrow(TERMINAL_ROOTS)
    await ask(rpc, 'turn/start', { threadId: 'thr-a', input: [] })
    // The server never had /w/b's: /w/a's, set for the list, still stand for the turn.
    expect(await trail(adapter, ['skills/list', 'turn/start'])).toEqual(['set /inject/w/a', 'skills/list', 'turn/start'])
    await adapter.dispose()
  })

  it("loads the folder the run's thread works in now, after a turn moved it from the run's", async () => {
    const adapter = adapterWith()
    const { rpc } = await tui(adapter, runCfg(), '/w/e')
    await ask(rpc, 'thread/queue/start', { threadId: 'thr-a' })
    expect(await trail(adapter, ['thread/queue/start'])).toEqual(['set /inject/w/e', 'thread/queue/start'])
    await adapter.dispose()
  })

  it('refuses a turn on a thread Codex cannot read, sending nothing', async () => {
    const adapter = adapterWith()
    await adapter.call('fake/thread', { thread: { id: 'thr-x', status: { type: 'idle' }, turns: [] }, readError: 'internal error' })
    const { rpc } = await tui(adapter, runCfg())
    await expect(rpc.request('turn/start', { threadId: 'thr-x', input: [] })).rejects.toThrow(/internal error/)
    expect(await trail(adapter, ['turn/start'])).toEqual([])
    await adapter.dispose()
  })

  it('removes the relay sockets a crash left, keeping any something answers on and any file of such a name', async () => {
    const run = join(home, 'run')
    mkdirSync(run, { recursive: true, mode: 0o700 })
    const stale = join(run, 't9876.sock')
    const live = join(run, 't5432.sock')
    const file = join(run, 't1234.sock')
    writeFileSync(file, '')
    // A socket nothing answers on, as a crashed relay leaves: listened on elsewhere, moved, then closed.
    const crashed = createNetServer()
    await new Promise<void>((r) => crashed.listen(join(run, 'gone.sock'), r))
    renameSync(join(run, 'gone.sock'), stale)
    await new Promise((r) => crashed.close(r))
    const answeringThere = createServer()
    await new Promise<void>((r) => answeringThere.listen(live, r))
    try {
      const adapter = adapterWith()
      await tui(adapter, runCfg())
      expect(existsSync(stale)).toBe(false)
      expect(existsSync(live)).toBe(true)
      expect(existsSync(file)).toBe(true)
      await adapter.dispose()
    } finally {
      await new Promise((r) => answeringThere.close(r))
    }
  })

  it("loads no folder's skills for a tool-less run's turn", async () => {
    const adapter = adapterWith()
    const { rpc } = await tui(adapter, runCfg({ tools: 'none' }))
    await ask(rpc, 'skills/list', { cwds: ['/w/b'] })
    await ask(rpc, 'thread/compact/start', { threadId: 'thr-a' })
    expect(await trail(adapter, ['thread/compact/start'])).toEqual(['set /inject/w/b', 'set []', 'thread/compact/start'])
    await adapter.dispose()
  })

  it("sets no roots for a goal the terminal only pauses, and the folder's for one it sets going", async () => {
    const adapter = adapterWith()
    const { rpc } = await tui(adapter, runCfg())
    await ask(rpc, 'skills/list', { cwds: ['/w/b'] })
    await ask(rpc, 'thread/goal/set', { threadId: 'thr-a', status: 'paused' })
    await ask(rpc, 'thread/goal/set', { threadId: 'thr-a', objective: 'ship it' })
    expect(await trail(adapter, ['thread/goal/set'])).toEqual(['set /inject/w/b', 'thread/goal/set', 'set /inject/w/a', 'thread/goal/set'])
    await adapter.dispose()
  })

  it("refuses the terminal's turn when its folder's skills cannot be prepared, sending nothing", async () => {
    const adapter = adapterWith(async (folder) => {
      if (folder === '/w/a') throw new Error('disk full')
      return inject(folder)
    })
    const { rpc } = await tui(adapter, runCfg())
    await expect(rpc.request('turn/start', { threadId: 'thr-a', input: [] })).rejects.toThrow(/disk full/)
    expect(await trail(adapter, ['turn/start'])).toEqual([])
    await adapter.dispose()
  })

  it("records a prompt typed in the terminal on the run while it is open, and after it went only while a turn it sent is outstanding", async () => {
    const adapter = adapterWith()
    const typed: string[] = []
    adapter.onEvent((_runId, e) => {
      if (e.type === 'message' && e.role === 'user') typed.push(e.text)
    })
    const cfg = runCfg()
    const quiet = await tui(adapter, cfg)
    await adapter.resume(cfg)
    const emit = (method: string, params: Record<string, unknown>) => adapter.call('fake/emit', { threadId: 'thr-a', message: { method, params: { threadId: 'thr-a', ...params } } })
    const prompt = (text: string, turnId: string) =>
      emit('item/started', { turnId, item: { type: 'userMessage', id: `item-${text}`, content: [{ type: 'text', text, text_elements: [] }] } })
    const completed = (turnId: string) => emit('turn/completed', { turn: { id: turnId, status: 'completed', items: [], error: null } })
    /** A prompt on the thread now that is another client's: never recorded (the fake answers in order). */
    const notRecorded = async (text: string) => {
      await prompt(text, `turn-${text}`)
      await adapter.call('fake/echo', {})
      expect(typed).not.toContain(text)
    }
    const turn = async (rpc: JsonRpcClient) => (await rpc.request('turn/start', { threadId: 'thr-a', input: [] })) as { turn: { id: string } }

    await prompt('one', 'turn-1')
    await waitUntil(() => expect(typed).toEqual(['one']))
    // A terminal that started no turn: once it went, a prompt on the thread is another client's.
    quiet.close()
    await notRecorded('elsewhere')

    // One whose turn Codex refused has none outstanding.
    const refused = await tui(adapter, cfg)
    await thread(adapter, 'thr-a', cfg.folder, { turnError: 'thread busy' })
    await expect(turn(refused.rpc)).rejects.toThrow(/thread busy/)
    refused.close()
    await notRecorded('after-refused')

    // One whose turn completed while it was open has none either.
    const finished = await tui(adapter, cfg)
    await completed((await turn(finished.rpc)).turn.id)
    finished.close()
    await notRecorded('after-finished')

    // One whose goal Codex took but started no turn for has none either.
    const goal = await tui(adapter, cfg)
    await goal.rpc.request('thread/goal/set', { threadId: 'thr-a', objective: 'ship it' })
    goal.close()
    await notRecorded('after-goal')

    // One whose turn ended before its answer reached Orbit (the end comes on Orbit's own connection) has none either.
    const early = await tui(adapter, cfg)
    const turnStarts = async () => (await trail(adapter, ['turn/start'])).filter((m) => m === 'turn/start').length
    const sent = await turnStarts()
    await adapter.call('fake/hold', { method: 'turn/start' })
    const answered = turn(early.rpc)
    await waitUntil(async () => expect(await turnStarts()).toBe(sent + 1))
    await completed('turn-early')
    await adapter.call('fake/release', { method: 'turn/start', result: { turn: { id: 'turn-early', items: [], status: 'completed', error: null } } })
    expect((await answered).turn.id).toBe('turn-early')
    early.close()
    await notRecorded('after-early')

    // One that went with turns still running: what it sent is the run's until each of them ended.
    const busy = await tui(adapter, cfg)
    const first = await turn(busy.rpc)
    const second = await turn(busy.rpc)
    busy.close()
    await prompt('two', second.turn.id)
    await waitUntil(() => expect(typed).toEqual(['one', 'two']))
    // The first's end, however late, leaves the second the terminal's.
    await completed(first.turn.id)
    await prompt('three', second.turn.id)
    await waitUntil(() => expect(typed).toEqual(['one', 'two', 'three']))
    await completed(second.turn.id)
    await notRecorded('later')
    expect(typed).toEqual(['one', 'two', 'three'])
    await adapter.dispose()
  })

  it('ends the relay with the terminal, and with a quit', async () => {
    const adapter = adapterWith()
    const first = await tui(adapter, runCfg())
    const second = await tui(adapter, runCfg({ runId: 'r2', nativeRef: 'thr-b' }))
    const path = (r: { remote: string }) => r.remote.replace(/^unix:\/\//, '')
    first.launch.end!()
    expect(existsSync(path(first))).toBe(false)
    expect(existsSync(path(second))).toBe(true)
    await adapter.dispose()
    expect(existsSync(path(second))).toBe(false)
  })
})

describe('CodexAdapter dispose and activeThreads', () => {
  /** An adapter on a fake child, its quit steps recorded in `order` with what the connection had seen by then. */
  function adapterWithFake(opts: Partial<ConstructorParameters<typeof CodexAdapter>[0]> = {}) {
    const servers: FakeAppServer[] = []
    const order: string[] = []
    const server = () => servers[0]!
    const state = () => `stops=${server().sent('thread/realtime/stop').length} killed=${server().killed}`
    const atQuit = {
      // Confirmed at once: the watcher passed its launcher check.
      watch: vi.fn(async (titles: Record<string, string>) => {
        order.push(`watch ${JSON.stringify(titles)} (${state()})`)
        return true
      }),
      busyThreads: vi.fn(async (): Promise<string[] | null> => []),
      stopServer: vi.fn(async () => void order.push(`stopServer (${state()})`)),
      leave: vi.fn(() => void order.push(`leave (${state()})`)),
    }
    const adapter = new CodexAdapter({ injectSkills: noSkills,
      binPath: '/fake/codex',
      env: {},
      serverSteps: atQuit,
      spawn: () => {
        const s = new FakeAppServer(loadFixture('simple'))
        s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'] } }))
        s.handlers.set('thread/realtime/start', () => ({}))
        s.handlers.set('thread/realtime/stop', () => ({}))
        servers.push(s)
        return s
      },
      ...opts,
    })
    return { adapter, server, order, atQuit }
  }
  const cfg = (runId: string, extra: Partial<RunConfig> = {}) => ({ runId, folder: '/tmp/orbit-test-folder', model: 'gpt-6.1-terra', permissionProfile: 'auto' as const, ...extra })
  /** Starts a turn on each run (resumed first), every turn/start answered as running. */
  async function running(adapter: CodexAdapter, server: () => FakeAppServer, runs: (RunConfig & { nativeRef: string })[]) {
    let turn = 0
    for (const r of runs) await adapter.resume(r)
    server().handlers.set('turn/start', () => ({ turn: { id: `turn-${++turn}`, items: [], status: 'inProgress', error: null } }))
    for (const r of runs) await adapter.send(r.runId, { text: 'go', images: [] })
  }

  it('activeThreads lists the runs with a turn running, with their threads and titles, leaving out runs that end with Orbit', async () => {
    const { adapter, server } = adapterWithFake()
    await adapter.resume({ ...cfg('run-a'), nativeRef: 'thread-a' })
    expect(adapter.activeThreads()).toEqual([])
    await running(adapter, server, [
      { ...cfg('run-b', { title: 'Fix login' }), nativeRef: 'thread-b' },
      { ...cfg('run-c'), nativeRef: 'thread-c' },
      { ...cfg('for-you-run', { endsWithOrbit: true }), nativeRef: 'thread-fy' },
    ])
    expect(adapter.activeThreads()).toEqual([
      { runId: 'run-b', threadId: 'thread-b', title: 'Fix login' },
      { runId: 'run-c', threadId: 'thread-c', title: 'a Codex session' },
    ])
    await adapter.dispose()
  })

  it("a turn of Orbit's starts the watcher with its run's title; dispose with it running closes the connection and leaves the server to the watcher", async () => {
    const { adapter, server, order, atQuit } = adapterWithFake()
    await running(adapter, server, [
      { ...cfg('run-a', { title: 'Fix login' }), nativeRef: 't-a' },
      { ...cfg('for-you-run', { endsWithOrbit: true }), nativeRef: 't-fy' },
    ])
    // Started with the turn, so a crash from here on still leaves a watcher; a run that ends with Orbit starts none.
    expect(order).toEqual(['watch {"t-a":"Fix login"} (stops=0 killed=false)'])
    await adapter.dispose()
    expect(atQuit.leave).toHaveBeenCalledWith({ 't-a': 'turn-1' })
    expect(order).toEqual(['watch {"t-a":"Fix login"} (stops=0 killed=false)', 'leave (stops=0 killed=true)', 'watch {"t-a":"Fix login"} (stops=0 killed=true)'])
    expect(atQuit.stopServer).not.toHaveBeenCalled()
    expect(server().killed).toBe(true)
  })

  it('a quit while a turn/start is unanswered leaves the server to the watcher: that turn may run with no session showing it', async () => {
    const { adapter, server, atQuit } = adapterWithFake()
    await adapter.resume({ ...cfg('run-a', { title: 'Fix login' }), nativeRef: 't-a' })
    server().handlers.set('turn/start', () => HOLD)
    void adapter.send('run-a', { text: 'go', images: [] }).catch(() => {})
    await vi.waitFor(() => expect(server().sent('turn/start')).toHaveLength(1))
    await adapter.dispose()
    expect(atQuit.busyThreads).not.toHaveBeenCalled()
    expect(atQuit.stopServer).not.toHaveBeenCalled()
    expect(atQuit.watch).toHaveBeenCalledWith({ 't-a': 'Fix login' })
  })

  it('dispose stops the server only when it says no thread has a turn running; a busy or silent server is left to the watcher', async () => {
    for (const busy of [['t-other'], null]) {
      const { adapter, atQuit } = adapterWithFake()
      atQuit.busyThreads.mockResolvedValue(busy)
      await adapter.resume({ ...cfg('run-a'), nativeRef: 't-a' })
      await adapter.dispose()
      expect(atQuit.stopServer).not.toHaveBeenCalled()
      // Watched for the busy thread no run of Orbit's holds; an idle run's title is not recorded.
      expect(atQuit.watch).toHaveBeenCalledWith({})
    }
  })

  it('dispose waits, within the quit deadline, for the watcher it starts to confirm it passed its launcher check', async () => {
    const { adapter, server, atQuit } = adapterWithFake()
    await running(adapter, server, [{ ...cfg('run-a', { title: 'Fix login' }), nativeRef: 't-a' }])
    let confirm!: (ok: boolean) => void
    atQuit.watch.mockImplementation(() => new Promise<boolean>((r) => (confirm = r)))
    let done = false
    const disposed = adapter.dispose().then(() => (done = true))
    await vi.waitFor(() => expect(atQuit.watch).toHaveBeenCalledTimes(2))
    // A quit that ended now would leave a watcher that refuses once Orbit is gone: the turn would go unwatched.
    await new Promise((r) => setTimeout(r, 200))
    expect(done).toBe(false)
    confirm(true)
    await disposed
  })

  it('a watcher that does not confirm by the quit deadline is logged, and the server is left running for the next launch', async () => {
    const { adapter, server, atQuit } = adapterWithFake()
    await running(adapter, server, [{ ...cfg('run-a', { title: 'Fix login' }), nativeRef: 't-a' }])
    atQuit.watch.mockImplementation(() => new Promise<boolean>(() => {}))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const at = Date.now()
    await adapter.dispose(at + 1500)
    expect(Date.now() - at).toBeLessThan(1500)
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/codex watcher did not confirm .*; the app-server runs on/))
    expect(atQuit.stopServer).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('dispose with only a run that ends with Orbit running stops live voice, closes the connection, then stops the server', async () => {
    const { adapter, server, order, atQuit } = adapterWithFake()
    await running(adapter, server, [{ ...cfg('for-you-run', { endsWithOrbit: true }), nativeRef: 't-fy' }])
    await adapter.resume({ ...cfg('run-v'), nativeRef: 'thread-v' })
    await adapter.startRealtime('run-v', { outputModality: 'audio', version: 'v3' } as never)
    await adapter.dispose()
    expect(server().sent('thread/realtime/stop').map((m) => m['params'])).toEqual([{ threadId: 'thread-v' }])
    expect(order).toEqual(['leave (stops=1 killed=true)', 'stopServer (stops=1 killed=true)'])
    expect(atQuit.watch).not.toHaveBeenCalled()
  })

  it('a slow connect and a voice stop that never answers share one quit deadline: the server is decided with time to spare', async () => {
    const { adapter, server, atQuit } = adapterWithFake()
    await adapter.resume({ ...cfg('run-v'), nativeRef: 'thread-v' })
    await adapter.startRealtime('run-v', { outputModality: 'audio', version: 'v3' } as never)
    server().handlers.set('thread/realtime/stop', () => HOLD)
    // The connection reads as still being made, so the quit waits on it before it stops the voice.
    ;(adapter as unknown as { conn: { link: { connecting: Promise<void> } } }).conn.link.connecting = new Promise(() => {})
    const decided: number[] = []
    atQuit.watch.mockImplementation(async () => {
      decided.push(Date.now())
      return true
    })
    atQuit.stopServer.mockImplementation(async () => void decided.push(Date.now()))
    // The waits end a millisecond or two past the quit's bound, timed by timers but bounded by Date.now(), so a check
    // may get a sliver of time: as a real server's, it does not answer within one (measured 2026-12-07: an instant
    // answer took that sliver under load and stopped the server).
    atQuit.busyThreads.mockImplementation(() => new Promise<string[] | null>(() => {}))
    const at = Date.now()
    await letRunsGo([{ provider: 'codex', dispose: () => adapter.dispose() }])
    // Decided inside the quit bound, with room left for the watcher to start; the time ran short, so the watcher has it.
    expect(decided).toHaveLength(1)
    expect(decided[0]! - at).toBeLessThan(CODEX_DISPOSE_MS - 500)
    expect(atQuit.watch).toHaveBeenCalled()
    expect(atQuit.stopServer).not.toHaveBeenCalled()
    expect(server().sent('thread/realtime/stop')).toHaveLength(1)
  })

  it('after the slowest old watcher stop, connect and server check a quit allows, the watcher Codex starts still gets a whole answer time', async () => {
    const { adapter, atQuit } = adapterWithFake()
    await adapter.resume({ ...cfg('run-a'), nativeRef: 't-a' })
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // The connection reads as still being made, and the server check never answers: each waits as long as it may.
      ;(adapter as unknown as { conn: { link: { connecting: Promise<void> } } }).conn.link.connecting = new Promise(() => {})
      atQuit.busyThreads.mockImplementation(() => new Promise(() => {}))
      // A watcher that confirms only just inside the time a new keeper may take to answer.
      atQuit.watch.mockImplementation(() => new Promise<boolean>((r) => setTimeout(() => r(true), KEEPER_ANSWER_MS - 1)))
      const at = Date.now()
      // The launch's stop of the old watcher never settles either, so Codex starts as late as a quit lets it.
      const done = letRunsGo([{ provider: 'codex', dispose: (deadline) => adapter.dispose(deadline) }], undefined, new Promise(() => {}))
      await vi.advanceTimersByTimeAsync(QUIT_LET_GO_MS)
      await done
      expect(atQuit.watch).toHaveBeenCalledTimes(1)
      expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/codex watcher did not confirm/))
      expect(Date.now() - at).toBeLessThanOrEqual(QUIT_LET_GO_MS)
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('a watcher that cannot start costs only its notifications: the connection still closes and the server keeps running', async () => {
    const { adapter, server, atQuit } = adapterWithFake()
    atQuit.watch.mockImplementation(() => {
      throw new Error("Orbit's run keeper is missing")
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await running(adapter, server, [{ ...cfg('run-a'), nativeRef: 't-a' }])
    await adapter.dispose()
    expect(server().killed).toBe(true)
    expect(atQuit.stopServer).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('run keeper is missing'))
    warn.mockRestore()
  })

  it('with no app-server of its own (a stdio child), dispose only closes the connection', async () => {
    const servers: FakeAppServer[] = []
    const adapter = new CodexAdapter({ injectSkills: noSkills,
      binPath: '/fake/codex',
      env: {},
      spawn: () => {
        const s = new FakeAppServer(loadFixture('simple'))
        s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'] } }))
        servers.push(s)
        return s
      },
    })
    await adapter.resume({ ...cfg('run-a'), nativeRef: 'thread-a' })
    await adapter.dispose()
    expect(servers[0]!.killed).toBe(true)
    expect(readCodexServerRecord()).toBeNull()
  })

  it('a reattach aborted at its deadline takes nothing: the late resume registers no session, emits no events, and unsubscribes', async () => {
    const { adapter, server } = adapterWithFake({ storedItemIds: () => [], lastUserTurn: () => ({ lastUserText: null, lastUserAt: null }) })
    const events: NormalizedEvent[] = []
    adapter.onEvent((_runId, e) => {
      if (e.type !== 'heartbeat') events.push(e)
    })
    await adapter.call('fake/warm', {}).catch(() => {})
    let resumeId: unknown
    server().handlers.set('thread/resume', (_p, id) => {
      resumeId = id
      return HOLD
    })
    server().handlers.set('thread/unsubscribe', () => ({ status: 'unsubscribed' }))
    const abort = new AbortController()
    const attempt = adapter.reattach({ ...cfg('run-late'), nativeRef: 't-late' }, abort.signal)
    await vi.waitFor(() => expect(resumeId).toBeDefined())
    abort.abort(new Error('Reattach timed out'))
    expect(adapter.activeThreads()).toEqual([])

    const item = { type: 'commandExecution', id: 'exec-1', command: 'sleep 25', status: 'inProgress' }
    const turn = { id: 'turn-1', items: [item], status: 'inProgress', error: null }
    server().emitLine({ id: resumeId, result: { thread: { id: 't-late', turns: [turn] } } })
    server().emitLine({ method: 'item/started', params: { threadId: 't-late', turnId: 'turn-1', item: { ...item, id: 'exec-2' } } })
    expect(await attempt).toBe('none')
    expect(server().sent('thread/turns/list')).toHaveLength(0)
    await vi.waitFor(() => expect(server().sent('thread/unsubscribe').map((m) => m['params'])).toEqual([{ threadId: 't-late' }]))
    expect(events).toEqual([])
    expect(adapter.activeThreads()).toEqual([])
    await expect(adapter.send('run-late', { text: 'hi', images: [] })).rejects.toThrow(/No live Codex session/)
    await adapter.dispose()
  })
})

describe("Orbit's server around a quit and a stop", () => {
  beforeEach(() => {
    // The first start in a fresh home cannot adopt a server. A machine-wide scan can wait on
    // unrelated processes mid-exec before the quit test even reaches its own server's launch.
    const scan = vi.spyOn(detached, 'processesMatching').mockResolvedValueOnce([])
    return () => scan.mockRestore()
  })

  /** Server processes listening on this test's socket, by pid, found by their command line. */
  const serversOnSocket = async (): Promise<number[]> => {
    try {
      const { stdout } = await promisify(execFile)('pgrep', ['-f', join(home, 'run', 'codex.sock')], { encoding: 'utf8' })
      return stdout.trim().split('\n').filter(Boolean).map(Number)
    } catch {
      return []
    }
  }

  it("dispose leaves the server running, under the watcher, while a thread no run of Orbit's holds has a turn running", async () => {
    const env = { FAKE_CODEX_VERSION: '1.0.0', FAKE_CODEX_LOADED: 't-other', FAKE_CODEX_ACTIVE: 't-other' }
    const record = await ensure(env)
    const watch = vi.fn(async () => true)
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: FAKE, env, serverSteps: { watch, busyThreads: codexServerBusyThreads, stopServer: async () => void (await stopCodexServer()), leave: () => {} } })
    await adapter.call('fake/echo', {})
    await adapter.dispose()
    expect(alive(record.pid)).toBe(true)
    expect(readCodexServerRecord()?.pid).toBe(record.pid)
    expect(watch).toHaveBeenCalledWith({})
  })

  it('codexServerBusyThreads: none with no server, the active threads of a live one, null when it cannot say', async () => {
    await expect(codexServerBusyThreads()).resolves.toEqual([])
    await ensure({ FAKE_CODEX_LOADED: 't-idle,t-busy', FAKE_CODEX_ACTIVE: 't-busy' })
    await expect(codexServerBusyThreads()).resolves.toEqual(['t-busy'])
    const lines = await connectWsLines(codexServerSocket())
    const rpc = new JsonRpcClient(lines.stdout, lines.stdin, 'fake codex')
    await rpc.request('fake/thread', { thread: { id: 't-broken', status: { type: 'active', activeFlags: [] }, turns: [] }, readError: 'internal error' })
    rpc.close(new Error('done'))
    lines.close()
    await expect(codexServerBusyThreads()).resolves.toBeNull()
  })

  it('a quit while the server is still being started waits for it, so no server is left running with no one to stop it', async () => {
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: FAKE, env: { FAKE_CODEX_VERSION: '1.0.0' } })
    const call = adapter.call('fake/echo', {}).catch(() => {})
    await adapter.dispose()
    await call
    // Give a server the quit did not wait for the time to come up.
    await new Promise((r) => setTimeout(r, 1500))
    const left = await serversOnSocket()
    for (const pid of left) started.add(pid)
    expect(left).toEqual([])
    expect(readCodexServerRecord()).toBeNull()
  })

  it('closeForSmoke waits for a server still being started, then stops it, whatever it says it runs, and never starts a watcher', async () => {
    const steps = {
      watch: vi.fn(async () => true),
      // A server that cannot say: a quit would leave it to the watcher.
      busyThreads: vi.fn(async (): Promise<string[] | null> => null),
      stopServer: async () => void (await stopCodexServer()),
      leave: vi.fn(),
    }
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: FAKE, env: { FAKE_CODEX_VERSION: '1.0.0' }, serverSteps: steps })
    const call = adapter.call('fake/echo', {}).catch(() => {})
    await adapter.closeForSmoke()
    await call
    // Give a server the smoke did not wait for the time to come up.
    await new Promise((r) => setTimeout(r, 1500))
    const left = await serversOnSocket()
    for (const pid of left) started.add(pid)
    expect(left).toEqual([])
    expect(readCodexServerRecord()).toBeNull()
    expect(steps.watch).not.toHaveBeenCalled()
  })

  it('a quit while the server takes long to start decides what becomes of it within the quit bound', async () => {
    // A codex whose app-server never answers on its socket: the start waits on it for as long as it runs. Its server is
    // Apple's sleep, which an endpoint-security agent never holds, so the test spends its time on the quit, not a start.
    const bin = join(__dirname, '../../fixtures/codex/slow-codex')
    const steps = { watch: vi.fn(), busyThreads: vi.fn(async (): Promise<string[] | null> => null), stopServer: vi.fn(async () => {}), leave: vi.fn() }
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: bin, env: {}, serverSteps: steps })
    const call = adapter.call('fake/echo', {}).catch(() => {})
    await waitUntil(() => expect(readCodexServerRecord()).not.toBeNull())
    const pid = readCodexServerRecord()!.pid
    started.add(pid)
    await letRunsGo([{ provider: 'codex', dispose: () => adapter.dispose() }])
    // Within the bound: the presence record went, and the server, which cannot say, was left to the watcher.
    expect(steps.leave).toHaveBeenCalled()
    expect(steps.watch).toHaveBeenCalled()
    expect(steps.stopServer).not.toHaveBeenCalled()
    // The start ends once its server does, within this test's ORBIT_HOME.
    await killAll([pid])
    await call
  })

  it('a quit whose server check is slow hands the server to the watcher within the quit bound, rather than leave it', async () => {
    // A server that comes up late (most of the connect wait), then answers its check only once Codex's time at the quit
    // (CODEX_DISPOSE_MS) is over, however fast it came up: a check that would end after the quit bound decides nothing.
    const env = { FAKE_CODEX_VERSION: '1.0.0', FAKE_CODEX_LISTEN_DELAY_MS: '2500' }
    const steps = {
      watch: vi.fn(),
      busyThreads: vi.fn(() => new Promise<string[] | null>((r) => setTimeout(() => r([]), CODEX_DISPOSE_MS))),
      stopServer: vi.fn(async () => {}),
      leave: vi.fn(),
    }
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: FAKE, env, serverSteps: steps })
    const call = adapter.call('fake/echo', {}).catch(() => {})
    await waitUntil(() => expect(readCodexServerRecord()).not.toBeNull())
    started.add(readCodexServerRecord()!.pid)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await letRunsGo([{ provider: 'codex', dispose: () => adapter.dispose() }])
    warn.mockRestore()
    expect(steps.leave).toHaveBeenCalled()
    // Decided within the bound: the watcher stops the server itself once it is idle.
    expect(steps.watch).toHaveBeenCalled()
    expect(steps.stopServer).not.toHaveBeenCalled()
    await call
  })

  it("records Orbit's presence (0600) when it connects to its server, and removes it when it quits", async () => {
    const adapter = new CodexAdapter({ injectSkills: noSkills, binPath: FAKE, env: { FAKE_CODEX_VERSION: '1.0.0' } })
    await adapter.call('fake/echo', {})
    started.add(readCodexServerRecord()!.pid)
    const files = readdirSync(codexOrbitsDir())
    expect(files).toHaveLength(1)
    const file = join(codexOrbitsDir(), files[0]!)
    const presence = JSON.parse(readFileSync(file, 'utf8')) as { pid: number; startedAt: string }
    expect(presence.pid).toBe(process.pid)
    expect(files[0]).toBe(`${process.pid}-${Date.parse(presence.startedAt)}.json`)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(codexOrbitsDir()).mode & 0o777).toBe(0o700)
    await expect(orbitRunning()).resolves.toBe(true)
    await adapter.dispose()
    expect(existsSync(file)).toBe(false)
    await expect(orbitRunning()).resolves.toBe(false)
  })

  it('a server being stopped is never handed out: a launch waits for it to exit and starts another', async () => {
    const env = { FAKE_CODEX_DRAIN_MS: '800' }
    const first = await ensure(env)
    const stopping = stopCodexServer()
    expect(readCodexServerRecord()).toMatchObject({ pid: first.pid, stopping: process.pid })
    const next = await ensure(env)
    started.add(next.pid)
    await stopping
    expect(next.pid).not.toBe(first.pid)
    expect(alive(first.pid)).toBe(false)
    expect(alive(next.pid)).toBe(true)
    expect(readCodexServerRecord()).toEqual({ ...next })
    expect(existsSync(next.sock)).toBe(true)
  })

  it('a stop whose stopper died midway (a watcher stopped at launch) is over: a running server is unmarked and reused', async () => {
    const record = await ensure()
    writeFileSync(codexServerRecordPath(), JSON.stringify({ ...record, stopping: 99_999_999 }))
    await expect(ensure()).resolves.toEqual(record)
    expect(readCodexServerRecord()).toEqual(record)
  })

  it('stopCodexServer with an `unless` that answers true leaves the server running and unmarked', async () => {
    const record = await ensure()
    await expect(stopCodexServer({ unless: async () => true })).resolves.toBe(false)
    expect(alive(record.pid)).toBe(true)
    expect(readCodexServerRecord()).toEqual(record)
    await expect(ensure()).resolves.toEqual(record)
  })

  it("refuses a socket whose real folder others can reach, and connects to the real socket in a private one", async () => {
    const open = join(home, 'open')
    mkdirSync(open, { mode: 0o755 })
    chmodSync(open, 0o755)
    await expect(ensure({ FAKE_CODEX_SOCK_DIR: open })).rejects.toThrow(/must be owned by this user with mode 0700/)
    expect(readCodexServerRecord()).toBeNull()

    const closed = join(home, 'private')
    mkdirSync(closed, { mode: 0o700 })
    const record = await ensure({ FAKE_CODEX_SOCK_DIR: closed })
    const lines = await connectCodexServer(record.sock)
    lines.close()
  })
})
