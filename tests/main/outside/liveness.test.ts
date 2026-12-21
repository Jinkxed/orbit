// @vitest-environment node
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { backgroundJob, ClaudeLiveness, HOST_PS_TTL_MS, hostSessionIds, pidAlive, readProcStarts, readRegistry } from '../../../src/main/outside/liveness'
import type { LivenessDeps } from '../../../src/main/outside/liveness'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { getExternalSession, setAppStates, setClaudeRunning, setTrackedRecord, upsertExternalSession } from '../../../src/main/store/external'
import { fakeJobs } from '../../fakeJobs'
import { waitUntil } from '../../processes'
import { watchFixture } from '../../watchFixture'
import { jobsText } from '../../../src/main/store/external'

let root: string
let registry: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-liveness-'))
  process.env['ORBIT_HOME'] = root
  registry = join(root, 'sessions')
  mkdirSync(registry)
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const REF = (n: number): string => `00000000-0000-4000-8000-00000000000${n}`
const START = 'Tue Dec 1 10:00:00 2026'

/** A registry record as a running CLI writes it. */
function record(pid: number, sessionId: string, over: Record<string, unknown> = {}): void {
  writeFileSync(
    join(registry, `${pid}.json`),
    JSON.stringify({ pid, sessionId, procStart: START, peerProtocol: 1, kind: 'interactive', messagingSocketPath: `/tmp/placeholder/${pid}.sock`, hostSessionId: null, ...over }),
  )
}

/** A Claude session as the watcher records it: a live process holding it, `jobs` background jobs. */
function claudeSession(n: number, jobs = 0): string {
  const { id } = upsertExternalSession(db, {
    provider: 'claude', nativeRef: REF(n), folder: root, title: null, firstMessage: 'Placeholder', lastActivityAt: Date.now(), startedIn: 'terminal',
  })
  setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: Date.now(), awaitingUser: false, jobsText: jobsText(fakeJobs(jobs)), sig: 's' })
  setClaudeRunning(db, [REF(n)], true)
  return id
}

describe('readRegistry', () => {
  it('only offers a verified background job with a plain short id for attachment', async () => {
    record(11, REF(1), { kind: 'bg', jobId: 'a1234567' })
    record(12, REF(2), { kind: 'bg', jobId: '--help' })
    record(13, REF(3), { kind: 'interactive', jobId: 'b1234567' })
    const rows = await readRegistry(registry)
    const jobs = (verified: boolean) => rows.flatMap(r => backgroundJob({ ...r, verified }) ?? [])
    expect(jobs(true)).toEqual(['a1234567'])
    expect(jobs(false)).toEqual([])
  })

  it('reads the pid records only, never a key file, skipping malformed ones', async () => {
    record(11, REF(1), { hostSessionId: 'local_placeholder' })
    writeFileSync(join(registry, '11.placeholderhash.key'), 'not json and never read')
    writeFileSync(join(registry, '12.json'), '{ not json')
    writeFileSync(join(registry, '13.json'), JSON.stringify({ pid: 99, sessionId: REF(3) }))
    writeFileSync(join(registry, '14.json'), JSON.stringify({ pid: 14 }))
    expect(await readRegistry(registry)).toEqual([
      { pid: 11, sessionId: REF(1), hostSessionId: 'local_placeholder', socketPath: '/tmp/placeholder/11.sock', peerProtocol: 1, kind: 'interactive', procStart: START },
    ])
    expect(await readRegistry(join(root, 'missing'))).toEqual([])
  })
})

describe('pidAlive and readProcStarts', () => {
  it('tell a running process from one that exited', async () => {
    expect(pidAlive(process.pid)).toBe(true)
    const child = spawn('sleep', ['30'], { stdio: 'ignore' })
    const starts = await readProcStarts([child.pid!])
    expect(starts?.get(child.pid!)).toMatch(/^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d\d:\d\d:\d\d \d{4}$/)
    const exited = new Promise((r) => child.once('exit', r))
    child.kill()
    await exited
    expect(pidAlive(child.pid!)).toBe(false)
    expect(await readProcStarts([child.pid!])).toEqual(new Map())
  })
})

describe('hostSessionIds', () => {
  const CLI = '/Users/u/Library/Application Support/Claude/claude-code/2.1.345/e2e7/claude.app/Contents/MacOS/claude'
  const exes = [`  101 ${CLI}`, '  102 /Users/u/.local/bin/claude', '  103 /bin/zsh', '  104 /usr/bin/python3', `  105 ${CLI}`].join('\n')

  it('reads desktop session ids from the environment of Claude CLIs only where the desktop app set them', () => {
    const envs = [
      `  101 ${CLI} --output-format stream-json CLAUDE_CODE_HOST_SESSION_ID=local_1a-2b HOME=/Users/u`,
      '  102 claude CLAUDE_CODE_HOST_SESSION_ID=local_3c',
      `  105 ${CLI} NOT_CLAUDE_CODE_HOST_SESSION_ID=local_9`,
    ].join('\n')
    expect(hostSessionIds(envs, exes)).toEqual(new Set(['local_1a-2b', 'local_3c']))
  })

  it("takes a CLI's own session from its environment, not one its arguments mention", () => {
    const envs = `  101 ${CLI} -p see CLAUDE_CODE_HOST_SESSION_ID=local_arg HOME=/Users/u CLAUDE_CODE_HOST_SESSION_ID=local_own`
    expect(hostSessionIds(envs, exes)).toEqual(new Set(['local_own']))
  })

  it('never counts a process the session started that is not a Claude CLI, such as a server left running after it closed', () => {
    const envs = [
      '  103 /bin/zsh -c npm run dev CLAUDE_CODE_HOST_SESSION_ID=local_shell',
      '  104 python3 -m http.server 8766 CLAUDE_CODE_HOST_SESSION_ID=local_orphan',
      '  106 node server.js CLAUDE_CODE_HOST_SESSION_ID=local_gone',
    ].join('\n')
    expect(hostSessionIds(envs, exes)).toEqual(new Set())
  })
})

describe('ClaudeLiveness', () => {
  const make = (over: Partial<LivenessDeps> = {}) => {
    const changes: [string[], string[]][] = []
    const liveness = new ClaudeLiveness({
      registryDir: () => registry,
      alive: () => true,
      procStarts: async (pids) => new Map(pids.map((p) => [p, START])),
      onChange: (started, gone) => changes.push([started, gone]),
      ...over,
    })
    return { liveness, changes }
  }

  it('reports a change of attachment even when the same session stays live', async () => {
    const onChange = vi.fn()
    const { liveness } = make({ onChange })
    record(11, REF(1))
    await liveness.refresh()
    record(11, REF(1), { kind: 'bg', jobId: '01234567' })
    await liveness.refresh()
    await liveness.refresh()
    record(11, REF(1))
    await liveness.refresh()
    expect(onChange.mock.calls).toEqual([[[REF(1)], [], []], [[], [], [REF(1)]], [[], [], [REF(1)]]])
  })

  it('holds a session while its record names a running pid that started when the record says', async () => {
    record(11, REF(1))
    record(12, REF(2), { procStart: 'Mon Nov 30 09:00:00 2026' }) // pid reused by a later process
    record(13, REF(3))
    const { liveness, changes } = make({ alive: (pid) => pid !== 13 })
    const snap = await liveness.refresh()
    expect([...snap!.holders.keys()]).toEqual([REF(1)])
    expect(liveness.holder(REF(1))).toMatchObject({ pid: 11, verified: true, socketPath: '/tmp/placeholder/11.sock' })
    expect(changes).toEqual([[[REF(1)], []]])
    // A record that goes away is the session closing.
    unlinkSync(join(registry, '11.json'))
    await liveness.refresh()
    expect(changes).toEqual([[[REF(1)], []], [[], [REF(1)]]])
  })

  it('tells onStarted the holders of each session a read finds newly held, the first read every held one', async () => {
    record(11, REF(1))
    const heard: { sessionId: string; pid: number; socketPath: string | null }[][] = []
    const { liveness } = make({ onStarted: (started) => heard.push(started.map(({ sessionId, pid, socketPath }) => ({ sessionId, pid, socketPath }))) })
    await liveness.refresh()
    // Nothing new: no call.
    await liveness.refresh()
    record(12, REF(2))
    await liveness.refresh()
    expect(heard).toEqual([
      [{ sessionId: REF(1), pid: 11, socketPath: '/tmp/placeholder/11.sock' }],
      [{ sessionId: REF(2), pid: 12, socketPath: '/tmp/placeholder/12.sock' }],
    ])
  })

  it("never counts Orbit's own CLI children as holders: another process on the same session still is one", async () => {
    record(21, REF(1))
    record(22, REF(2))
    record(23, REF(2))
    const own = new Set([21, 22])
    const { liveness } = make({ ownPids: () => own })
    const snap = await liveness.refresh()
    expect([...snap!.holders.keys()]).toEqual([REF(2)])
    expect(liveness.holder(REF(2))).toMatchObject({ pid: 23 })
    expect(snap!.isRunning(REF(1), null)).toBe(false)
  })

  it('tells the first read of a launch which sessions it shows held, once', async () => {
    record(31, REF(1))
    const first: string[][] = []
    const { liveness } = make({ onFirstRead: (held) => first.push([...held]) })
    await liveness.refresh()
    await liveness.refresh()
    expect(first).toEqual([[REF(1)]])
  })

  it('keeps a running holder it cannot verify (ps failed), marked unverified', async () => {
    record(11, REF(1))
    const { liveness } = make({ procStarts: async () => null })
    await liveness.refresh()
    expect(liveness.holder(REF(1))).toMatchObject({ verified: false })
  })

  it('falls back to ps only for desktop sessions no record accounts for, reading it at most once per window', async () => {
    record(11, REF(1), { hostSessionId: 'local_registered' })
    let now = 0
    const hostSessions = vi.fn(async () => new Set(['local_registered', 'local_old']))
    const { liveness } = make({ hostSessions, now: () => now })
    const registered = await liveness.refresh(['local_registered'])
    expect(registered!.isRunning(REF(1), 'local_registered')).toBe(true)
    expect(hostSessions).not.toHaveBeenCalled()
    const old = await liveness.refresh(['local_old', 'local_other'])
    expect(old!.isRunning(REF(2), 'local_old')).toBe(true)
    expect(old!.isRunning(REF(3), 'local_other')).toBe(false)
    expect(old!.isRunning(REF(3), null)).toBe(false)
    await liveness.refresh(['local_old'])
    expect(hostSessions).toHaveBeenCalledTimes(1)
    now = HOST_PS_TTL_MS
    await liveness.refresh(['local_old'])
    expect(hostSessions).toHaveBeenCalledTimes(2)
    const blind = make({ readRegistry: async () => { throw new Error('EACCES') } })
    expect(await blind.liveness.refresh()).toBeNull()
  })

  it('reads the registry once at a time: overlapping refreshes share a read, and one more follows', async () => {
    record(11, REF(1))
    const reads = vi.fn(readRegistry)
    const { liveness, changes } = make({ readRegistry: reads })
    const all = await Promise.all([liveness.refresh(), liveness.refresh(), liveness.refresh(), liveness.refresh()])
    expect(reads).toHaveBeenCalledTimes(2)
    expect(all.every((snap) => snap?.isRunning(REF(1), null))).toBe(true)
    // The change is published once, not once per caller.
    expect(changes).toEqual([[[REF(1)], []]])
  })

  it('asks ps for a pid start time once while the pid runs', async () => {
    record(11, REF(1))
    const procStarts = vi.fn(async (pids: number[]) => new Map(pids.map((p) => [p, START])))
    const { liveness } = make({ procStarts })
    await liveness.refresh()
    await liveness.refresh()
    expect(procStarts).toHaveBeenCalledTimes(1)
    record(12, REF(2))
    await liveness.refresh()
    expect(procStarts).toHaveBeenLastCalledWith([12])
  })

  it('checks every holder and reports those whose process is gone, once', async () => {
    record(11, REF(1))
    record(21, REF(2))
    const up = new Set([11, 21])
    const { liveness, changes } = make({ alive: (pid) => up.has(pid) })
    await liveness.refresh()
    liveness.check()
    expect(changes).toHaveLength(1)
    up.delete(21)
    liveness.check()
    expect(changes.at(-1)).toEqual([[], [REF(2)]])
    liveness.check()
    expect(changes).toHaveLength(2)
  })

  it('runs the exit check only while there are holders', async () => {
    vi.useFakeTimers()
    const up = new Set([11])
    const alive = vi.fn((pid: number) => up.has(pid))
    const { liveness, changes } = make({ alive, watch: () => ({ close: () => {} }), intervalMs: 2_000 })
    try {
      liveness.start()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(alive).not.toHaveBeenCalled() // no records, no holders: nothing to check
      record(11, REF(1))
      await liveness.refresh()
      alive.mockClear()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(alive).toHaveBeenCalledWith(11)
      up.delete(11)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(changes.at(-1)).toEqual([[], [REF(1)]])
      alive.mockClear()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(alive).not.toHaveBeenCalled()
    } finally {
      liveness.stop()
      vi.useRealTimers()
    }
  })

  it('reads the registry again when its folder changes', async () => {
    vi.useFakeTimers()
    let fire: () => void = () => {}
    const { liveness, changes } = make({ watch: (_dir, cb) => ((fire = cb), { close: () => {} }), debounceMs: 100 })
    try {
      liveness.start()
      await vi.advanceTimersByTimeAsync(0)
      record(11, REF(1))
      fire()
      fire()
      await vi.advanceTimersByTimeAsync(100)
      await vi.waitFor(() => expect(changes).toEqual([[[REF(1)], []]]))
    } finally {
      liveness.stop()
      vi.useRealTimers()
    }
  })

  it('moves the board within seconds of a real process exiting that leaves its record behind (a sleep child this test owns)', async () => {
    const id = claudeSession(6, 1)
    expect(getExternalSession(db, id)).toMatchObject({ processRunning: true, jobs: fakeJobs(1) })
    const child = spawn('sleep', ['30'], { stdio: 'ignore' })
    const [start] = (await readProcStarts([child.pid!]))!.values()
    record(child.pid!, REF(6), { procStart: start })
    let changedAt = 0
    const liveness = new ClaudeLiveness({
      registryDir: () => registry,
      onChange: (started, gone) => {
        setClaudeRunning(db, started, true)
        if (setClaudeRunning(db, gone, false) > 0) changedAt = performance.now()
      },
    })
    liveness.start()
    try {
      // Killed only once its first registry read (which runs ps) holds the process: one finishing after the kill, as a
      // loaded machine can, never sees it alive, so has no exit to report.
      await waitUntil(() => expect(liveness.holder(REF(6))).not.toBeNull(), once(child, 'exit'))
      expect(getExternalSession(db, id)?.processRunning).toBe(true)
      const killedAt = performance.now()
      child.kill()
      await waitUntil(() => expect(changedAt).toBeGreaterThan(0))
      const latency = changedAt - killedAt
      console.log(`[liveness] process exit to board change: ${Math.round(latency)} ms`)
      expect(latency).toBeLessThan(2_500)
      // Its background jobs died with it: the board no longer shows it working in background.
      expect(getExternalSession(db, id)).toMatchObject({ processRunning: false, jobs: [] })
    } finally {
      liveness.stop()
    }
  })

  it('a process that removes its record on exit reaches the board as fast as the folder watch reports it', async () => {
    const id = claudeSession(7, 1)
    const child = spawn('sleep', ['30'], { stdio: 'ignore' })
    const [start] = (await readProcStarts([child.pid!]))!.values()
    let changedAt = 0
    const liveness = new ClaudeLiveness({
      registryDir: () => registry,
      watch: watchFixture(`${child.pid}.json`),
      // The exit check is blinded to this pid, so only the registry folder can tell.
      alive: (pid) => pid === child.pid || pidAlive(pid),
      onChange: (_started, gone) => {
        if (setClaudeRunning(db, gone, false) > 0) changedAt = performance.now()
      },
    })
    liveness.start()
    try {
      // An empty initial scan proves both the addition and removal come through the watch.
      await liveness.refresh()
      expect(liveness.holder(REF(7))).toBeNull()
      record(child.pid!, REF(7), { procStart: start })
      await waitUntil(() => expect(liveness.holder(REF(7))).not.toBeNull(), once(child, 'exit'))
      const exitedAt = performance.now()
      child.kill()
      unlinkSync(join(registry, `${child.pid}.json`))
      await waitUntil(() => expect(changedAt).toBeGreaterThan(0))
      console.log(`[liveness] record removed to board change: ${Math.round(changedAt - exitedAt)} ms`)
      expect(changedAt - exitedAt).toBeLessThan(1_000)
      expect(getExternalSession(db, id)?.processRunning).toBe(false)
    } finally {
      liveness.stop()
      if (!child.killed) child.kill()
    }
  })
})
