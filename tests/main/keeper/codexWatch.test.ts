// @vitest-environment node
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { processInfo } from '../../../src/main/detached'
import { sourceKeeperLaunch } from '../../../src/main/keeper/client'
import { clipTitle, TITLE_MAX_CHARS, type Notify } from '../../../src/main/keeper/notify'
import {
  codexOrbitsDir,
  codexWatcherLogPath,
  codexWatcherPidPath,
  codexWatchTitlesPath,
  type CodexWatchDeps,
  orbitPresencePath,
  orbitRunning,
  parseCodexWatchConfig,
  readCodexWatcherRecord,
  readCodexWatchTitles,
  startCodexWatch,
} from '../../../src/main/keeper/codexWatch'
import {
  CODEX_INITIALIZE,
  codexServerRecordPath,
  codexServerSocket,
  ensureCodexServer,
  stopCodexServer,
} from '../../../src/main/providers/codex/server'
import {
  clearOrbitPresence,
  ensureCodexWatcher,
  rewatchCodexTurns,
  startCodexWatcher,
  stopCodexWatcher,
  writeCodexWatchTitles,
  writeOrbitPresence,
} from '../../../src/main/providers/codex/watcher'
import { connectWsLines, type WsLines } from '../../../src/main/providers/codex/wsLines'
import { JsonRpcClient } from '../../../src/main/providers/jsonrpc'
import { alive, killAll, shortOrbitHome, waitUntil } from '../../processes'
import { startFreshServer } from '../../fixtures/codex/freshServer'
import { fakeCodexBin } from '../../fixtures/nodeLauncher'
import { ps } from '../../../src/main/outside/liveness'

const ROOT = resolve(__dirname, '../../..')
const FAKE = fakeCodexBin()
const ARGS = ['app-server', '--enable', 'default_mode_request_user_input']
/** TypeScript scripts under Node, as `pnpm acceptance` runs them. */
const TS_NODE = ['--experimental-transform-types', '--no-warnings', '--import', join(ROOT, 'scripts/ts-resolve.mjs')]
/** The keeper run from its TypeScript source. */
const LAUNCH = sourceKeeperLaunch()

type Json = Record<string, unknown>

let home = ''
let serverPid = 0
/** Every process a test started, killed in afterEach if still alive. */
const pids = new Set<number>()
const controls: { rpc: JsonRpcClient; lines: WsLines }[] = []

beforeEach(async () => {
  chmodSync(FAKE, 0o755)
  home = shortOrbitHome()
  process.env['ORBIT_HOME'] = home
  serverPid = (await startFreshServer(FAKE, ARGS)).pid
  pids.add(serverPid)
})

afterEach(async () => {
  for (const c of controls.splice(0)) {
    c.rpc.close(new Error('test over'))
    c.lines.close()
  }
  await stopCodexWatcher()
  await stopCodexServer()
  await killAll(pids)
  pids.clear()
  rmSync(home, { recursive: true, force: true })
  delete process.env['ORBIT_HOME']
})

async function control(): Promise<(method: string, params: Json) => Promise<unknown>> {
  const lines = await connectWsLines(codexServerSocket())
  const rpc = new JsonRpcClient(lines.stdout, lines.stdin, 'fake codex')
  controls.push({ rpc, lines })
  await rpc.request('initialize', CODEX_INITIALIZE)
  return (method, params) => rpc.request(method, params)
}

const active = (flags: string[] = []) => ({ type: 'active', activeFlags: flags })
const idleStatus = (threadId: string) => ({ method: 'thread/status/changed', params: { threadId, status: { type: 'idle' } } })
const thread = (id: string, status: unknown) => ({ id, status, turns: [] })

describe('codex watcher (keeper codex-watch mode)', () => {
  it('notifies once per approval or question, never answers, and once no watched turn runs stops the server and exits', async () => {
    const fake = await control()
    await fake('fake/thread', {
      thread: thread('t-a', active(['waitingOnApproval'])),
      pending: [{ method: 'item/commandExecution/requestApproval', params: { threadId: 't-a', turnId: 'x', itemId: 'exec-a', command: 'touch a' } }],
    })
    await fake('fake/thread', {
      thread: thread('t-b', active()),
      pending: [{ method: 'item/tool/requestUserInput', params: { threadId: 't-b', turnId: 'y', itemId: 'call-b', questions: [] } }],
    })
    // The pidfile the starter wrote names this process here, since the watcher runs in it.
    writeFileSync(codexWatcherPidPath(), JSON.stringify({ pid: process.pid }))
    writeCodexWatchTitles({ 't-a': 'Fix login', 't-b': 'Write docs' })
    const notes: Parameters<Notify>[] = []
    const logs: string[] = []
    let exitCode: number | null = null
    await startCodexWatch({}, { notify: (title, body, key) => notes.push([title, body(), key]), exit: (code) => (exitCode = code), log: (m) => logs.push(m) })
    await waitUntil(() => expect(notes).toHaveLength(2))
    expect(notes).toEqual(expect.arrayContaining([
      ['Orbit', 'Fix login needs you', 'notices.approval'],
      ['Orbit', 'Write docs needs you', 'notices.blocked'],
    ]))
    // Its log names threads by id, never by their runs' titles.
    expect(logs).toEqual(expect.arrayContaining([expect.stringContaining('notifying for thread t-a'), expect.stringContaining('notifying for thread t-b')]))
    expect(logs.join('\n')).not.toMatch(/Fix login|Write docs/)

    // Sent again (as after each resume): no second notification.
    await fake('fake/redeliver', { threadId: 't-a' })
    await fake('fake/emit', { message: idleStatus('t-a') })
    await new Promise((r) => setTimeout(r, 200))
    expect(notes).toHaveLength(2)
    expect(await fake('fake/responses', {})).toEqual([])
    expect(exitCode).toBeNull()
    expect(alive(serverPid)).toBe(true)
    expect(existsSync(codexWatchTitlesPath())).toBe(true)

    await fake('fake/emit', { message: idleStatus('t-b') })
    await waitUntil(() => expect(exitCode).toBe(0))
    await waitUntil(() => expect(alive(serverPid)).toBe(false))
    expect(existsSync(codexServerRecordPath())).toBe(false)
    expect(existsSync(codexWatcherPidPath())).toBe(false)
    // The titles are Orbit's to keep pruned (recordTitles); the watcher never removes them.
    expect(readCodexWatchTitles()).toEqual({ 't-a': 'Fix login', 't-b': 'Write docs' })
    expect(notes).toHaveLength(2)
  })

  it('checks only the exact turns in flight at quit for outcomes missed before resume', async () => {
    const fake = await control()
    for (const [id, status] of [['a', 'completed'], ['b', 'failed'], ['c', 'interrupted'], ['d', 'completed'], ['old', 'completed']]) {
      await fake('fake/thread', { thread: { id, status: { type: status === 'failed' ? 'systemError' : 'idle' }, turns: [{ id: 'turn-' + id, status }] } })
    }
    await fake('fake/thread', { thread: thread('running', active()) })
    await writeOrbitPresence()
    clearOrbitPresence({ a: 'turn-a', b: 'turn-b', c: 'turn-c', d: 'other', running: 'live' })
    const notify = vi.fn<Notify>()
    const exit = vi.fn()
    await startCodexWatch({ titles: { a: 'Build', b: 'Tests' } }, {
      notify: (title, body, key) => notify(title, body(), key), exit, log: () => {},
    })
    expect(notify.mock.calls).toEqual(expect.arrayContaining([
      ['Orbit', 'Build · Turn finished', 'notices.finished'],
      ['Orbit', 'Tests failed', 'notices.blocked'],
    ]))
    expect(readdirSync(codexOrbitsDir())).toEqual([])
    const reads = (await fake('fake/log', {}) as { method: string; params: Json }[]).filter(r => r.method === 'thread/turns/list')
    expect(reads).toHaveLength(4)
    for (const threadId of ['a', 'b', 'c', 'd']) {
      expect(reads.map(r => r.params)).toContainEqual({ threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' })
    }
    await fake('fake/emit', { threadId: 'running', message: {
      method: 'turn/completed', params: { threadId: 'running', turn: { id: 'live', status: 'completed' } },
    } })
    await fake('fake/emit', { message: idleStatus('running') })
    await waitUntil(() => expect(exit).toHaveBeenCalledOnce())
    expect(notify).toHaveBeenCalledTimes(3)
  })

  it('uses detached Codex turn outcomes once per turn and skips interruptions', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-a', active()) })
    const notify = vi.fn<Notify>()
    const exit = vi.fn()
    await startCodexWatch({ titles: { 't-a': 'Check the build' } }, { notify: (title, body, key) => notify(title, body(), key), exit, log: () => {}, orbitRunning: async () => false })
    const end = (id: string, status: string) => fake('fake/emit', { threadId: 't-a', message: {
      method: 'turn/completed', params: { threadId: 't-a', turn: { id, status } },
    } })
    await end('one', 'completed')
    await end('one', 'completed')
    await end('two', 'interrupted')
    await end('three', 'failed')
    await fake('fake/emit', { message: idleStatus('t-a') })
    await waitUntil(() => expect(exit).toHaveBeenCalledOnce())
    expect(notify.mock.calls).toEqual([
      ['Orbit', 'Check the build · Turn finished', 'notices.finished'],
      ['Orbit', 'Check the build failed', 'notices.blocked'],
    ])
  })

  it('reads titles only from a 0600 file of this user, not through a symlink: otherwise it notifies untitled and says why', async () => {
    const fake = await control()
    await fake('fake/thread', {
      thread: thread('t-a', active(['waitingOnApproval'])),
      pending: [{ method: 'item/commandExecution/requestApproval', params: { threadId: 't-a', turnId: 'x', itemId: 'exec-a', command: 'touch a' } }],
    })
    const planted = join(home, 'planted.json')
    writeFileSync(planted, JSON.stringify({ 't-a': 'Planted title' }), { mode: 0o600 })
    symlinkSync(planted, codexWatchTitlesPath())
    const notes: string[][] = []
    const logs: string[] = []
    await startCodexWatch({}, { notify: (title, body) => notes.push([title, body()]), exit: () => {}, log: (m) => logs.push(m), orbitRunning: async () => false })
    await waitUntil(() => expect(notes).toEqual([['Orbit', 'A Codex session needs you']]))
    expect(logs).toEqual(expect.arrayContaining([expect.stringMatching(/not reading the titles: .* goes through a symlink/)]))
    // A looser file is no better.
    rmSync(codexWatchTitlesPath())
    writeFileSync(codexWatchTitlesPath(), JSON.stringify({ 't-a': 'Loose title' }))
    chmodSync(codexWatchTitlesPath(), 0o644)
    expect(readCodexWatchTitles()).toEqual({})
    // Orbit's own write puts a trusted one back.
    writeCodexWatchTitles({ 't-a': 'Fix login' })
    expect(readCodexWatchTitles()).toEqual({ 't-a': 'Fix login' })
  })

  it('a watcher started with no watched turn running stops the server at once', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-idle', { type: 'idle' }) })
    let exitCode: number | null = null
    await startCodexWatch({}, { notify: () => {}, exit: (code) => (exitCode = code), log: () => {} })
    await waitUntil(() => expect(exitCode).toBe(0))
    await waitUntil(() => expect(alive(serverPid)).toBe(false))
  })

  it('startCodexWatcher runs it detached from / with a pidfile; it exits by itself once the turn ends', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-run', active()) })
    writeCodexWatchTitles({ 't-run': 'Long task' })
    const pid = await startCodexWatcher({ launch: LAUNCH })
    pids.add(pid)
    expect(JSON.parse(readFileSync(codexWatcherPidPath(), 'utf8'))).toMatchObject({ pid })
    // The run titles go to a file only this user reads, never onto its command line.
    const command = (await ps(['-ww', '-o', 'command=', '-p', String(pid)]) ?? '').trim()
    expect(command).toBe([LAUNCH.command, ...LAUNCH.args, '--orbit-keeper', 'codex-watch'].join(' '))
    expect(JSON.parse(readFileSync(codexWatchTitlesPath(), 'utf8'))).toEqual({ 't-run': 'Long task' })
    for (const path of [codexWatchTitlesPath(), codexWatcherPidPath(), codexWatcherLogPath()]) expect(statSync(path).mode & 0o777).toBe(0o600)
    // Its own process group, so it is not stopped with Orbit's.
    expect((await ps(['-o', 'pgid=', '-p', String(pid)]) ?? '').trim()).toBe(String(pid))
    // Connected and resumed: the status change reaches it.
    await waitUntil(() => expect(readFileSync(join(home, 'codex-watcher.log'), 'utf8')).toMatch(/watching 1 thread/))
    expect(alive(serverPid)).toBe(true)
    await fake('fake/emit', { message: idleStatus('t-run') })
    await waitUntil(() => expect(alive(pid)).toBe(false))
    await waitUntil(() => expect(alive(serverPid)).toBe(false))
    expect(existsSync(codexWatcherPidPath())).toBe(false)
  })

  it('startCodexWatcher resolves once the watcher passed its launcher check and recorded itself; its spawn alone records nothing', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-run', active()) })
    const started = startCodexWatcher({ launch: LAUNCH })
    // A watcher that has not passed its check yet would refuse once Orbit is gone: nothing may take it for one running.
    expect(readCodexWatcherRecord()).toBeNull()
    const pid = await started
    pids.add(pid)
    expect(readCodexWatcherRecord()).toMatchObject({ pid })
    expect(alive(pid)).toBe(true)
  })

  it('startCodexWatcher rejects, naming the exit, when the watcher ends before it confirms (as one refusing its launcher does)', async () => {
    const refuses = { command: process.execPath, args: ['-e', 'process.exit(1)', '--'] }
    await expect(startCodexWatcher({ launch: refuses })).rejects.toThrow(/exited \(code 1\) before it confirmed/)
    expect(readCodexWatcherRecord()).toBeNull()
  })

  it('startCodexWatcher counts a watcher that recorded itself and finished (exit 0) before its record was looked for as confirmed', async () => {
    // As the real watcher does with nothing to watch: records itself, stops the idle server, removes its record, exits 0.
    const record = `const p = require('node:path').join(process.env.ORBIT_HOME, 'codex-watcher.json'); require('node:fs').writeFileSync(p, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), command: 'w' }), { mode: 0o600 }); require('node:fs').rmSync(p); process.exit(0)`
    const finishes = { command: process.execPath, args: ['-e', record, '--'] }
    await expect(startCodexWatcher({ launch: finishes })).resolves.toBeGreaterThan(0)
    expect(readCodexWatcherRecord()).toBeNull()
  })

  it("startCodexWatcher rejects with a failure to read the watcher's record, logged, rather than wait it out as no answer", async () => {
    // Once it started, a record path that cannot be read: a folder there.
    // It notes when it ran, so the wait is timed from there: its start can wait seconds in an endpoint-security agent's queue.
    const ranAt = join(home, 'ran-at')
    const unreadable = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(ranAt)}, String(Date.now())); fs.mkdirSync(require('node:path').join(process.env.ORBIT_HOME, 'codex-watcher.json')); setTimeout(() => {}, 5000)`
    const waits = { command: process.execPath, args: ['-e', unreadable, '--'] }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(ensureCodexWatcher({}, { launch: waits })).resolves.toBe(false)
    // Ended by the failed read, not by the watcher's exit or the wait for an answer running out.
    expect(Date.now() - Number(readFileSync(ranAt, 'utf8'))).toBeLessThan(4000)
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not start the codex watcher: EISDIR/))
    warn.mockRestore()
    rmSync(codexWatcherPidPath(), { recursive: true })
  })

  it('startCodexWatcher rejects, naming why, when the watcher cannot start at all (its spawn error is heard, never thrown)', async () => {
    const missing = { command: join(home, 'no-such-orbit'), args: [] }
    const started = Date.now()
    await expect(startCodexWatcher({ launch: missing })).rejects.toThrow(/the codex watcher failed to start: .*ENOENT/)
    // Ended by the spawn error, not by the wait for a record running out.
    expect(Date.now() - started).toBeLessThan(2000)
    expect(readCodexWatcherRecord()).toBeNull()
  })

  it('stopCodexWatcher stops the watcher and leaves the server running', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-run', active()) })
    writeCodexWatchTitles({ 't-run': 'Long task' })
    const pid = await startCodexWatcher({ launch: LAUNCH })
    pids.add(pid)
    await waitUntil(() => expect(readFileSync(join(home, 'codex-watcher.log'), 'utf8')).toMatch(/watching 1 thread/))
    await stopCodexWatcher()
    expect(alive(pid)).toBe(false)
    expect(existsSync(codexWatcherPidPath())).toBe(false)
    expect(alive(serverPid)).toBe(true)
    // Stopped with the turn still running (Orbit's launch takes it back): its title stays.
    expect(readCodexWatchTitles()).toEqual({ 't-run': 'Long task' })
    // Nothing to stop the second time.
    await expect(stopCodexWatcher()).resolves.toBeUndefined()
  })

  /** Deps for a watcher run in this process, Orbit's presence as `orbit` says, polling fast. */
  function inProcess(orbit: { running: boolean } = { running: false }) {
    const notes: string[] = []
    const state = { exitCode: null as number | null }
    const deps: CodexWatchDeps = {
      notify: (_title, body) => notes.push(body()),
      exit: (code) => (state.exitCode = code),
      log: () => {},
      orbitRunning: async () => orbit.running,
    }
    return { notes, state, deps }
  }

  it('a thread whose status cannot be read stays unknown: the server is not stopped under it, and it is read again until it can be', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-x', active()), readError: 'internal error: busy' })
    const { state, deps } = inProcess()
    await startCodexWatch({ pollMs: 50 }, deps)
    await new Promise((r) => setTimeout(r, 400))
    expect(state.exitCode).toBeNull()
    expect(alive(serverPid)).toBe(true)

    await fake('fake/thread', { thread: thread('t-x', { type: 'idle' }) })
    await waitUntil(() => expect(state.exitCode).toBe(0))
    await waitUntil(() => expect(alive(serverPid)).toBe(false))
  })

  it('started before the recorded server publishes its socket, it connects once the socket is there, and stops the idle server', async () => {
    await stopCodexServer()
    // Gone before the next starts: one still answering on the socket would be taken back (adopted) instead of started.
    await waitUntil(() => expect(alive(serverPid)).toBe(false))
    // Recorded before it answers, its socket held until the watcher has started: the socket comes only after the watcher
    // began waiting for it, with no time guessed. Its failure is not the test's: the watcher may stop the server before
    // this start sees it answer.
    const hold = join(home, 'listen-hold')
    const ensuring = ensureCodexServer({ bin: FAKE, args: ARGS, env: { FAKE_CODEX_VERSION: '1.0.0', FAKE_CODEX_LISTEN_HOLD: hold } })
    // The record is written once the fake's --version run and its spawn are done: waited for, failing at once if the
    // start ends without one.
    await waitUntil(() => expect(existsSync(codexServerRecordPath())).toBe(true), ensuring)
    const pid = (JSON.parse(readFileSync(codexServerRecordPath(), 'utf8')) as { pid: number }).pid
    pids.add(pid)
    expect(existsSync(codexServerSocket())).toBe(false)
    const { state, deps } = inProcess()
    const watching = startCodexWatch({ pollMs: 50 }, deps)
    writeFileSync(hold, '')
    await watching
    await waitUntil(() => expect(state.exitCode).toBe(0))
    await waitUntil(() => expect(alive(pid)).toBe(false))
    await ensuring.catch(() => {})
  })

  it('stops waiting for the socket only for a reason it names: no record, a server being stopped, or one not running', async () => {
    await stopCodexServer()
    await waitUntil(() => expect(alive(serverPid)).toBe(false))
    const { deps } = inProcess()
    await expect(startCodexWatch({ pollMs: 50 }, deps)).rejects.toThrow(/is not there; stopped waiting: no server is recorded$/)
    const record = { sock: codexServerSocket(), version: '1.0.0', args: ARGS }
    // This test process runs, but is no app-server; a stop under way is never waited on either.
    writeFileSync(codexServerRecordPath(), JSON.stringify({ ...record, pid: process.pid }))
    await expect(startCodexWatch({ pollMs: 50 }, deps)).rejects.toThrow(`stopped waiting: the recorded server (pid ${process.pid}) is not running as an app-server`)
    writeFileSync(codexServerRecordPath(), JSON.stringify({ ...record, pid: process.pid, stopping: process.pid }))
    await expect(startCodexWatch({ pollMs: 50 }, deps)).rejects.toThrow(`stopped waiting: the recorded server (pid ${process.pid}) is being stopped`)
    rmSync(codexServerRecordPath())
  })

  it('a resume refused for any reason but a missing thread is tried again; only a missing thread is forgotten', async () => {
    const fake = await control()
    const ask = { method: 'item/commandExecution/requestApproval', params: { threadId: 't-y', turnId: 'x', itemId: 'exec-y', command: 'touch y' } }
    await fake('fake/thread', { thread: thread('t-y', active(['waitingOnApproval'])), pending: [ask], resumeError: 'internal error: try later' })
    await fake('fake/thread', { thread: thread('t-z', active()), readError: 'thread not loaded: t-z' })
    writeCodexWatchTitles({ 't-y': 'Fix login' })
    const { notes, state, deps } = inProcess()
    await startCodexWatch({ pollMs: 50 }, deps)
    await new Promise((r) => setTimeout(r, 300))
    expect(notes).toEqual([])
    expect(state.exitCode).toBeNull()

    // Resumed once the server takes it: the pending request comes, and is notified.
    await fake('fake/thread', { thread: thread('t-y', active(['waitingOnApproval'])), pending: [ask] })
    await waitUntil(() => expect(notes).toEqual(['Fix login needs you']))
    // t-z, which the server has no record of, never holds the stop back.
    await fake('fake/emit', { message: idleStatus('t-y') })
    await waitUntil(() => expect(state.exitCode).toBe(0))
  })

  it('while Orbit runs it only watches; once Orbit is gone it notifies what is pending, and stops the idle server only with Orbit gone', async () => {
    const fake = await control()
    const ask = { method: 'item/commandExecution/requestApproval', params: { threadId: 't-a', turnId: 'x', itemId: 'exec-a', command: 'touch a' } }
    await fake('fake/thread', { thread: thread('t-a', active(['waitingOnApproval'])), pending: [ask] })
    writeCodexWatchTitles({ 't-a': 'Fix login' })
    const orbit = { running: true }
    const { notes, state, deps } = inProcess(orbit)
    await startCodexWatch({ pollMs: 50 }, deps)
    await new Promise((r) => setTimeout(r, 300))
    expect(notes).toEqual([])

    // Orbit crashed: the request it showed is notified, once.
    orbit.running = false
    await waitUntil(() => expect(notes).toEqual(['Fix login needs you']))
    await new Promise((r) => setTimeout(r, 200))
    expect(notes).toHaveLength(1)

    // Orbit is back as the turn ends: the server it uses is not stopped.
    orbit.running = true
    await fake('fake/emit', { message: idleStatus('t-a') })
    await new Promise((r) => setTimeout(r, 300))
    expect(state.exitCode).toBeNull()
    expect(alive(serverPid)).toBe(true)

    orbit.running = false
    await waitUntil(() => expect(state.exitCode).toBe(0))
    await waitUntil(() => expect(alive(serverPid)).toBe(false))
  })

  it("Orbit runs only while a presence file names a live process that started when it says (a reused pid is not Orbit)", async () => {
    await expect(orbitRunning()).resolves.toBe(false)
    mkdirSync(codexOrbitsDir(), { mode: 0o700 })
    const record = (p: { pid: number; startedAt: string }) => {
      writeFileSync(orbitPresencePath(p), JSON.stringify(p))
      return orbitPresencePath(p)
    }
    // This process's start as ps has it, which is what the check reads. Not its own clock's start (uptime): that
    // trails ps by however long the machine held the launch, and a test worker's Node can be held past the slack
    // (measured 2026-12-04: up to 16 s with eight launching at once; the Electron binary stayed under a second).
    const startedAt = new Date((await processInfo(process.pid))!.startedAt).toISOString()
    const live = record({ pid: process.pid, startedAt })
    await expect(orbitRunning()).resolves.toBe(true)
    rmSync(live)
    // Another process under this pid now, and an Orbit that crashed: neither is Orbit, and their files go.
    const reused = record({ pid: process.pid, startedAt: '2001-01-01T00:00:00.000Z' })
    const crashed = record({ pid: 99_999_999, startedAt })
    await expect(orbitRunning()).resolves.toBe(false)
    expect(existsSync(reused)).toBe(false)
    expect(existsSync(crashed)).toBe(false)
  })

  it('two Orbits on one ORBIT_HOME: Orbit is gone only once neither runs, whichever quits first', async () => {
    // Another Orbit (another build), recorded by its own process as Orbit records itself at connect.
    const watcher = join(ROOT, 'src/main/providers/codex/watcher.ts')
    const script = `import { writeOrbitPresence } from ${JSON.stringify(watcher)}; await writeOrbitPresence(); console.log('ready'); setInterval(() => {}, 1000)`
    const other = spawn(process.execPath, [...TS_NODE, '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'], env: process.env })
    pids.add(other.pid!)
    await new Promise<void>((r) => other.stdout!.on('data', (d: Buffer) => String(d).includes('ready') && r()))
    await expect(orbitRunning()).resolves.toBe(true)
    // This Orbit connects, then quits: the other still runs.
    await writeOrbitPresence()
    clearOrbitPresence()
    await expect(orbitRunning()).resolves.toBe(true)
    // The other quits without a word (a crash): no live recorded Orbit is left.
    await killAll([other.pid!])
    await expect(orbitRunning()).resolves.toBe(false)
  })

  it("records this Orbit with ps's own start time, the one a check compares, never one counted from Node's start", async () => {
    // An endpoint-security agent can hold a process's exec for many seconds after ps's start time: Node's own count
    // would then read as another process, and the watcher would take a running Orbit for gone.
    await writeOrbitPresence()
    const [file] = readdirSync(codexOrbitsDir())
    const presence = JSON.parse(readFileSync(join(codexOrbitsDir(), file!), 'utf8')) as { pid: number; startedAt: string }
    const info = await processInfo(process.pid)
    expect(presence).toEqual({ pid: process.pid, startedAt: new Date(info!.startedAt).toISOString() })
    clearOrbitPresence()
    expect(readdirSync(codexOrbitsDir())).toEqual([])
  })

  it('a quit while the first presence write still reads ps leaves no presence behind', async () => {
    // A fresh module, so this write is its first and still waits on ps when the quit comes.
    vi.resetModules()
    const fresh = await import('../../../src/main/providers/codex/watcher')
    const writing = fresh.writeOrbitPresence()
    fresh.clearOrbitPresence()
    await writing
    expect(existsSync(codexOrbitsDir()) ? readdirSync(codexOrbitsDir()) : []).toEqual([])
  })

  it('stopCodexWatcher never signals a process that is not the recorded watcher: another command line, or another start time', async () => {
    // A run keeper whose config happens to hold the mode's name, under a reused pid.
    const keeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', '--orbit-keeper', 'claude', '{"title":" codex-watch "}'], { stdio: 'ignore' })
    pids.add(keeper.pid!)
    await waitUntil(async () => expect((await ps(['-o', 'command=', '-p', String(keeper.pid)]) ?? '')).toContain('codex-watch'), once(keeper, 'exit'))
    const now = new Date().toISOString()
    const command = (await ps(['-ww', '-o', 'command=', '-p', String(keeper.pid)]) ?? '').trim()
    for (const record of [
      { pid: keeper.pid, startedAt: now, command: `${process.execPath} --orbit-keeper codex-watch` },
      { pid: keeper.pid, startedAt: '2001-01-01T00:00:00.000Z', command },
    ]) {
      writeFileSync(codexWatcherPidPath(), JSON.stringify(record))
      await stopCodexWatcher()
      expect(alive(keeper.pid!)).toBe(true)
      expect(existsSync(codexWatcherPidPath())).toBe(false)
    }
  })

  it('ensureCodexWatcher starts one watcher for turns that start together, and none while one runs', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-run', active()) })
    await Promise.all([ensureCodexWatcher({ 't-run': 'A' }, { launch: LAUNCH }), ensureCodexWatcher({ 't-run': 'A' }, { launch: LAUNCH })])
    const first = readCodexWatcherRecord()!
    pids.add(first.pid)
    await ensureCodexWatcher({ 't-run': 'A', 't-two': 'B' }, { launch: LAUNCH })
    expect(readCodexWatcherRecord()).toEqual(first)
    expect(JSON.parse(readFileSync(codexWatchTitlesPath(), 'utf8'))).toEqual({ 't-run': 'A', 't-two': 'B' })
    await stopCodexWatcher()
    expect(alive(first.pid)).toBe(false)
  })

  it('stopCodexWatcher removes only the record of the watcher it stopped: one started meanwhile keeps its record', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-run', active()) })
    const old = await startCodexWatcher({ launch: LAUNCH })
    pids.add(old)
    const stopping = stopCodexWatcher()
    const starting = startCodexWatcher({ launch: LAUNCH })
    await stopping
    const newer = await starting
    pids.add(newer)
    expect(alive(old)).toBe(false)
    expect(readCodexWatcherRecord()?.pid).toBe(newer)
    expect(alive(newer)).toBe(true)
  })

  it('a watcher ensured while the last one is being stopped starts once that stop is done, so the turns stay watched', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-run', active()) })
    // The last watcher, slow to stop (it ignores SIGTERM, so the stop waits until its SIGKILL).
    const old = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)", '--', '--orbit-keeper', 'codex-watch'], { stdio: 'ignore' })
    pids.add(old.pid!)
    await waitUntil(async () => expect((await ps(['-o', 'command=', '-p', String(old.pid)]) ?? '')).toContain('codex-watch'), once(old, 'exit'))
    const command = (await ps(['-ww', '-o', 'command=', '-p', String(old.pid)]) ?? '').trim()
    writeFileSync(codexWatcherPidPath(), JSON.stringify({ pid: old.pid, startedAt: new Date().toISOString(), command }))
    const stopping = stopCodexWatcher()
    const ensured = ensureCodexWatcher({ 't-run': 'A' }, { launch: LAUNCH })
    await Promise.all([stopping, ensured])
    const record = readCodexWatcherRecord()
    if (record) pids.add(record.pid)
    expect(alive(old.pid!)).toBe(false)
    expect(record).not.toBeNull()
    expect(record!.pid).not.toBe(old.pid)
    expect(alive(record!.pid)).toBe(true)
  }, 30_000)

  it('the titles file holds only the titles of the threads busy or starting now, so it never grows; the same map writes nothing', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-run', active()) })
    // Recorded by the Orbit that quit before this one, for a turn long done.
    writeCodexWatchTitles({ 't-old': 'Earlier run' })
    await expect(ensureCodexWatcher({ 't-run': 'A' }, { launch: LAUNCH })).resolves.toBe(true)
    pids.add(readCodexWatcherRecord()!.pid)
    expect(readCodexWatchTitles()).toEqual({ 't-run': 'A' })
    await ensureCodexWatcher({ 't-run': 'Renamed', 't-two': 'B' }, { launch: LAUNCH })
    expect(readCodexWatchTitles()).toEqual({ 't-run': 'Renamed', 't-two': 'B' })
    const after = statSync(codexWatchTitlesPath()).ino
    await ensureCodexWatcher({ 't-two': 'B', 't-run': 'Renamed' }, { launch: LAUNCH })
    expect(statSync(codexWatchTitlesPath()).ino).toBe(after)
    await ensureCodexWatcher({ 't-two': 'B' }, { launch: LAUNCH })
    expect(readCodexWatchTitles()).toEqual({ 't-two': 'B' })
    // Compared with the file itself: titles another Orbit on this home wrote there, or a file gone, are written again.
    writeFileSync(codexWatchTitlesPath(), JSON.stringify({ 't-other': 'Theirs' }), { mode: 0o600 })
    await ensureCodexWatcher({ 't-two': 'B' }, { launch: LAUNCH })
    expect(readCodexWatchTitles()).toEqual({ 't-two': 'B' })
    rmSync(codexWatchTitlesPath())
    await ensureCodexWatcher({ 't-two': 'B' }, { launch: LAUNCH })
    expect(readCodexWatchTitles()).toEqual({ 't-two': 'B' })
  })

  it('cuts long titles rather than fail, and a config over the limit a keeper reads fails at once, starting nothing', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-run', active()) })
    await expect(ensureCodexWatcher({ 't-run': 'x'.repeat(100_000) }, { launch: LAUNCH })).resolves.toBe(true)
    pids.add(readCodexWatcherRecord()!.pid)
    expect([...readCodexWatchTitles()['t-run']!].length).toBe(TITLE_MAX_CHARS)
    // Exactly that many characters, whatever falls at the cut: a space there is kept, not trimmed off.
    const spaced = `${'a'.repeat(TITLE_MAX_CHARS - 2)} ${'b'.repeat(10)}`
    expect(clipTitle(spaced)).toBe(`${'a'.repeat(TITLE_MAX_CHARS - 2)} \u2026`)
    expect([...clipTitle('\u{1F680}'.repeat(TITLE_MAX_CHARS + 1))].length).toBe(TITLE_MAX_CHARS)
    await stopCodexWatcher()
    const many = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`thread-${i}`, 'y'.repeat(TITLE_MAX_CHARS)]))
    await expect(startCodexWatcher({ launch: LAUNCH }, many)).rejects.toThrow(/bytes, over the \d+ a keeper reads/)
    expect(readCodexWatcherRecord()).toBeNull()
  })

  it('rewatchCodexTurns starts the watcher again for turns the server still runs, with the titles recorded for them', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-run', active()) })
    writeCodexWatchTitles({ 't-run': 'Long task', 't-done': 'Finished long ago' })
    await rewatchCodexTurns({ launch: LAUNCH })
    const record = readCodexWatcherRecord()
    if (record) pids.add(record.pid)
    expect(record).not.toBeNull()
    expect(alive(record!.pid)).toBe(true)
    expect(JSON.parse(readFileSync(codexWatchTitlesPath(), 'utf8'))).toEqual({ 't-run': 'Long task' })
  })

  it('rewatchCodexTurns starts nothing when no turn runs on the server', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-idle', { type: 'idle' }) })
    await rewatchCodexTurns({ launch: LAUNCH })
    expect(readCodexWatcherRecord()).toBeNull()
  })

  it('a newer title map written while a coalesced watcher start is under way stays: the start never writes an older one', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-run', active()) })
    await Promise.all([ensureCodexWatcher({ 't-run': 'A' }, { launch: LAUNCH }), ensureCodexWatcher({ 't-run': 'A', 't-two': 'B' }, { launch: LAUNCH })])
    pids.add(readCodexWatcherRecord()!.pid)
    expect(JSON.parse(readFileSync(codexWatchTitlesPath(), 'utf8'))).toEqual({ 't-run': 'A', 't-two': 'B' })
    await stopCodexWatcher()
  })
})

describe('codex watcher titles', () => {
  it('the titles it started with (its stdin) stand in for any the file lacks; the file holds the later ones', async () => {
    const fake = await control()
    for (const id of ['t-a', 't-b']) {
      await fake('fake/thread', {
        thread: thread(id, active(['waitingOnApproval'])),
        pending: [{ method: 'item/commandExecution/requestApproval', params: { threadId: id, turnId: 'x', itemId: `exec-${id}`, command: 'touch a' } }],
      })
    }
    writeCodexWatchTitles({ 't-b': 'Renamed later' })
    const notes: string[] = []
    await startCodexWatch({ titles: { 't-a': 'Known at start', 't-b': 'Old name' } }, { notify: (_t, body) => notes.push(body()), exit: () => {}, log: () => {}, orbitRunning: async () => false })
    await waitUntil(() => expect(notes.sort()).toEqual(['Known at start needs you', 'Renamed later needs you']))
  })

  it('once it stopped the idle server it exits, whatever is at the titles path (it never touches the file)', async () => {
    const fake = await control()
    await fake('fake/thread', { thread: thread('t-idle', { type: 'idle' }) })
    // Not a file it could remove.
    mkdirSync(codexWatchTitlesPath())
    let exitCode: number | null = null
    await startCodexWatch({}, { notify: () => {}, exit: (code) => (exitCode = code), log: () => {}, orbitRunning: async () => false })
    await waitUntil(() => expect(exitCode).toBe(0))
    expect(alive(serverPid)).toBe(false)
    expect(statSync(codexWatchTitlesPath()).isDirectory()).toBe(true)
  })

  it('its stdin config is a JSON object of an optional positive pollMs and string titles, and nothing else', () => {
    expect(parseCodexWatchConfig('{"titles":{"t":"A"}}')).toEqual({ titles: { t: 'A' } })
    expect(parseCodexWatchConfig('{"pollMs":50}')).toEqual({ pollMs: 50 })
    for (const bad of ['', 'null', '[]', '{"pollMs":0}', '{"titles":{"t":1}}', '{"titles":"x"}', '{"args":["-x"]}']) {
      expect(() => parseCodexWatchConfig(bad), bad).toThrow(/codex watcher config/)
    }
  })
})
