import { describe, expect, it, vi } from 'vitest'
import { HOST_STOPPED, REPLAY_MAX, TerminalManager, type HostChannel } from '../../../src/main/terminal/manager'
import type { FromHost, ToHost } from '../../../src/main/terminal/protocol'
import { ptyEnv } from '../../../src/main/terminal/env'
import { ARTIFACT_TOOLS_VAR, claudeSessionEnv } from '../../../src/main/providers/claude/binary'
import { cleanUpWithTerminals } from '../../../src/main/terminal/cleanup'
import type { TerminalInfo } from '../../../src/shared/terminal'
import type { WorktreeCleanup } from '../../../src/shared/types'

/**
 * A host that records what it is asked and answers only when the test says; a probe it answers at once (as having read
 * nothing new) unless `answersProbes` is turned off.
 */
function fakeHost() {
  const posted: ToHost[] = []
  let message: (msg: FromHost) => void = () => {}
  let exit: () => void = () => {}
  const state = { answersProbes: true }
  const channel: HostChannel = {
    post: (msg) => {
      if (msg.type === 'probe') {
        if (state.answersProbes) queueMicrotask(() => message({ type: 'probed', seq: msg.seq }))
        return
      }
      posted.push(msg)
    },
    onMessage: (cb) => void (message = cb),
    onExit: (cb) => void (exit = cb),
    kill: vi.fn(),
  }
  return { channel, posted, state, say: (msg: FromHost) => message(msg), die: () => exit() }
}

const spec = (cwd = '/work/a') => ({ file: '/bin/zsh', args: ['-l'], cwd, env: {} })
const SIZE = { cols: 80, rows: 24 }

function setUp() {
  const host = fakeHost()
  const forks = vi.fn(() => host.channel)
  const changes: [string, TerminalInfo[]][] = []
  const data: [string, string][] = []
  const agentSubmits: string[] = []
  /** Each pid's current folder, as lsof would read it. */
  const cwds = new Map<number, string>()
  const manager = new TerminalManager(
    forks,
    { changed: (k, l) => changes.push([k, l]), data: (id, d) => data.push([id, d]), agentSubmit: (k) => agentSubmits.push(k) },
    async (pids) => new Map(pids.flatMap((p) => (cwds.has(p) ? [[p, cwds.get(p)!] as const] : []))),
    // The fake pids are not this test's processes: their real descendants must never be read, let alone killed.
    async () => [],
  )
  return { host, forks, changes, data, agentSubmits, manager, cwds }
}

describe('TerminalManager', () => {
  it('starts the host with the first terminal and spawns it there at its size', () => {
    const { host, forks, manager } = setUp()
    expect(forks).not.toHaveBeenCalled()
    const t = manager.open('s', 'shell', spec(), SIZE)
    expect(forks).toHaveBeenCalledTimes(1)
    expect(host.posted).toEqual([{ type: 'spawn', id: t.id, file: '/bin/zsh', args: ['-l'], cwd: '/work/a', env: {}, cols: 80, rows: 24 }])
    expect(manager.get(t.id)).toMatchObject({ id: t.id, running: true })
    expect(manager.get('missing')).toBeNull()
    host.say({ type: 'exit', id: t.id, exitCode: 0, signal: 0 })
    expect(manager.get(t.id)).toMatchObject({ id: t.id, running: false })
    expect(t).toMatchObject({ key: 's', kind: 'shell', running: true, busy: false })
  })

  it('returns the running terminal of a kind rather than opening a second, and replaces one that ended', () => {
    const { host, manager } = setUp()
    const first = manager.open('s', 'shell', spec(), SIZE)
    expect(manager.open('s', 'shell', spec(), SIZE).id).toBe(first.id)
    host.say({ type: 'exit', id: first.id, exitCode: 0, signal: 0 })
    const second = manager.open('s', 'shell', spec(), SIZE)
    expect(second.id).not.toBe(first.id)
    expect(manager.list('s').map((t) => t.id)).toEqual([second.id])
  })

  it('lists a session’s agent terminal before its shell', () => {
    const { manager } = setUp()
    manager.open('s', 'shell', spec(), SIZE)
    manager.open('s', 'agent', spec(), SIZE)
    manager.open('other', 'shell', spec(), SIZE)
    expect(manager.list('s').map((t) => t.kind)).toEqual(['agent', 'shell'])
  })

  it('passes output on and keeps only the newest REPLAY_MAX of it', () => {
    const { host, data, manager } = setUp()
    const t = manager.open('s', 'shell', spec(), SIZE)
    const chunk = 'x'.repeat(REPLAY_MAX / 4)
    for (let i = 0; i < 6; i++) host.say({ type: 'data', id: t.id, data: i === 5 ? `${chunk}END` : chunk })
    expect(data).toHaveLength(6)
    const kept = manager.replay(t.id)
    expect(kept.length).toBeLessThanOrEqual(REPLAY_MAX)
    expect(kept.endsWith('END')).toBe(true)
  })

  it('sends input and sizes only to a running terminal', () => {
    const { host, manager } = setUp()
    const t = manager.open('s', 'shell', spec(), SIZE)
    manager.input(t.id, 'ls\r')
    manager.resize(t.id, { cols: 100, rows: 30 })
    host.say({ type: 'exit', id: t.id, exitCode: 0, signal: 0 })
    manager.input(t.id, 'late\r')
    expect(host.posted.slice(1)).toEqual([
      { type: 'input', id: t.id, data: 'ls\r' },
      { type: 'resize', id: t.id, cols: 100, rows: 30 },
    ])
  })

  it('reads a shell busy while another program is in front; an agent reads busy, yet is left to its run at a quit', () => {
    const { host, manager, agentSubmits } = setUp()
    const shell = manager.open('s', 'shell', spec(), SIZE)
    const agent = manager.open('s', 'agent', { ...spec(), file: '/usr/local/bin/codex' }, SIZE)
    expect(manager.find('s', 'agent')).toMatchObject({ busy: true })
    expect(manager.busyCount()).toBe(0)
    // Typing into the TUI is no job of a shell's. Only a prompt (Enter) reaches its run, which counts its turns.
    manager.input(agent.id, 'hello')
    manager.input(agent.id, '\x1b\r')
    expect(agentSubmits).toEqual([])
    manager.input(agent.id, '\r')
    expect(manager.busyCount()).toBe(0)
    expect(agentSubmits).toEqual(['s'])
    host.say({ type: 'activity', id: shell.id, foreground: 'vim', children: true })
    expect(manager.busyCount()).toBe(1)
    host.say({ type: 'activity', id: shell.id, foreground: 'zsh', children: false })
    expect(manager.busyCount()).toBe(0)
  })

  it('reports why a terminal could not start, and its exit code or signal', () => {
    const { host, manager } = setUp()
    const a = manager.open('a', 'shell', spec(), SIZE)
    const b = manager.open('b', 'shell', spec(), SIZE)
    const c = manager.open('c', 'shell', spec(), SIZE)
    host.say({ type: 'failed', id: a.id, message: 'posix_spawnp failed.' })
    host.say({ type: 'exit', id: b.id, exitCode: 2, signal: 0 })
    host.say({ type: 'exit', id: c.id, exitCode: 0, signal: 1 })
    expect(manager.find('a', 'shell')).toMatchObject({ running: false, error: 'posix_spawnp failed.', exitCode: null })
    expect(manager.find('b', 'shell')).toMatchObject({ running: false, exitCode: 2, signal: null })
    expect(manager.find('c', 'shell')).toMatchObject({ running: false, exitCode: null, signal: 1 })
  })

  it('calls a terminal’s onEnd once, however it ends', () => {
    const { host, manager } = setUp()
    const onEnd = vi.fn()
    const t = manager.open('s', 'agent', spec(), SIZE, onEnd)
    host.say({ type: 'exit', id: t.id, exitCode: 0, signal: 0 })
    host.say({ type: 'exit', id: t.id, exitCode: 0, signal: 0 })
    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it('close hangs a terminal up and resolves once it has exited; an ended one is forgotten', async () => {
    const { host, manager } = setUp()
    const t = manager.open('s', 'shell', spec(), SIZE)
    let closed = false
    const closing = manager.close(t.id).then(() => (closed = true))
    expect(host.posted.at(-1)).toEqual({ type: 'kill', id: t.id, signal: 'SIGHUP' })
    await Promise.resolve()
    expect(closed).toBe(false)
    host.say({ type: 'exit', id: t.id, exitCode: 1, signal: 0 })
    await closing
    await manager.close(t.id)
    expect(manager.list('s')).toEqual([])
  })

  it('before a worktree goes, ends and forgets the idle terminals inside it, and the busy ones only when forced', async () => {
    const { host, manager } = setUp()
    manager.open('a', 'shell', spec('/repo/.wt/x'), SIZE)
    const busy = manager.open('b', 'shell', spec('/repo/.wt/x/sub'), SIZE)
    manager.open('c', 'shell', spec('/repo'), SIZE)
    host.say({ type: 'activity', id: busy.id, foreground: 'vim', children: true })
    // closeInside reads the folders first, then hangs up.
    const answerKills = async () => {
      await vi.waitFor(() => expect(host.posted.some((m) => m.type === 'kill')).toBe(true))
      for (const m of host.posted.splice(0)) if (m.type === 'kill') host.say({ type: 'exit', id: m.id, exitCode: 0, signal: 1 })
    }
    host.posted.length = 0
    const first = manager.closeInside('/repo/.wt/x', false)
    await answerKills()
    await first
    expect(['a', 'b', 'c'].map((k) => manager.find(k, 'shell')?.running ?? 'gone')).toEqual(['gone', true, true])
    const forced = manager.closeInside('/repo/.wt/x', true)
    await answerKills()
    await forced
    expect(['b', 'c'].map((k) => manager.find(k, 'shell')?.running ?? 'gone')).toEqual(['gone', true])
  })

  it('a session marked done ends and forgets its idle terminals and those already ended; a busy one runs on', async () => {
    const { host, manager } = setUp()
    const ended = manager.open('s', 'shell', spec(), SIZE)
    host.say({ type: 'exit', id: ended.id, exitCode: 0, signal: 0 })
    manager.open('s', 'shell', spec(), SIZE)
    manager.open('s', 'agent', spec(), SIZE)
    host.posted.length = 0
    manager.open('child', 'shell', spec(), SIZE)
    manager.open('other', 'shell', spec(), SIZE)
    const closing = manager.closeIdle(new Set(['s', 'child']))
    await vi.waitFor(() => expect(host.posted.some((m) => m.type === 'kill')).toBe(true))
    for (const m of host.posted.splice(0)) if (m.type === 'kill') host.say({ type: 'exit', id: m.id, exitCode: 0, signal: 1 })
    await closing
    expect(manager.list('s').map((t) => t.kind)).toEqual(['agent'])
    expect(manager.list('child')).toEqual([])
    expect(manager.list('other')).toHaveLength(1)
    expect(manager.replay(ended.id)).toBe('')
  })

  it('counts a shell just typed in as busy until the host reads what it runs, then tells a pending quit', async () => {
    vi.useFakeTimers()
    try {
      const { manager, changes } = setUp()
      const t = manager.open('s', 'shell', spec(), SIZE)
      expect(manager.busyCount()).toBe(0)
      manager.input(t.id, 'make\r')
      expect(manager.busyCount()).toBe(1)
      changes.length = 0
      await vi.advanceTimersByTimeAsync(300)
      // The read found nothing new: idle again, and said so.
      expect(manager.busyCount()).toBe(0)
      expect(changes.map(([key]) => key)).toEqual(['s'])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['agent', 'attach'] as const)('protects %s terminals even between submitted turns', (kind) => {
    const { host, manager } = setUp()
    const terminal = manager.open('s', kind, spec(), SIZE)
    expect(manager.hasRunningTerminal()).toBe(true)
    host.say({ type: 'exit', id: terminal.id, exitCode: 0, signal: 0 })
    expect(manager.hasRunningTerminal()).toBe(false)
  })

  it('protects a shell from automatic restart through startup and a builtin that looks idle, until exit', () => {
    const { host, manager } = setUp()
    const shell = manager.open('s', 'shell', spec(), SIZE)
    expect(manager.hasRunningTerminal()).toBe(true)
    host.say({ type: 'spawned', id: shell.id, pid: 101 })
    host.say({ type: 'activity', id: shell.id, foreground: 'zsh', children: true })
    expect(manager.hasRunningTerminal()).toBe(true)
    // A shell running read and a shell at its prompt have the same foreground and child count.
    host.say({ type: 'activity', id: shell.id, foreground: 'zsh', children: false })
    expect(manager.busyCount()).toBe(0)
    expect(manager.hasRunningTerminal()).toBe(true)
    const other = manager.open('other', 'shell', spec(), SIZE)
    host.say({ type: 'exit', id: shell.id, exitCode: 0, signal: 0 })
    expect(manager.hasRunningTerminal()).toBe(true)
    host.say({ type: 'exit', id: other.id, exitCode: 0, signal: 0 })
    expect(manager.hasRunningTerminal()).toBe(false)
  })

  it('cannot confirm idle when the host stops taking probes', async () => {
    const { host, manager } = setUp()
    manager.open('one', 'shell', spec(), SIZE)
    host.channel.post = () => { throw new Error('closed') }
    expect(await manager.probe()).toBe(false)
  })

  it('does not count a terminal opened during a probe as checked', async () => {
    const { host, manager } = setUp()
    manager.open('one', 'shell', spec(), SIZE)
    host.state.answersProbes = false
    const read = manager.probe()
    manager.open('two', 'shell', spec(), SIZE)
    host.say({ type: 'probed', seq: 1 })
    expect(await read).toBe(false)
  })

  it('ends no terminal as idle when what they run cannot be read now', async () => {
    vi.useFakeTimers()
    try {
      const { host, manager } = setUp()
      manager.open('s', 'shell', spec(), SIZE)
      host.state.answersProbes = false
      host.posted.length = 0
      const closing = manager.closeIdle(new Set(['s']))
      await vi.advanceTimersByTimeAsync(2_500)
      await closing
      expect(host.posted.filter((m) => m.type === 'kill')).toEqual([])
      expect(manager.find('s', 'shell')?.running).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a terminal that turned busy while it was being read, though it was idle when the close began', async () => {
    const { host, manager } = setUp()
    const t = manager.open('s', 'shell', spec(), SIZE)
    host.state.answersProbes = false
    const closing = manager.closeIdle(new Set(['s']))
    // The fresh read finds a job started since the last poll.
    host.say({ type: 'activity', id: t.id, foreground: 'zsh', children: true })
    // Then answers the probe waiting for it.
    host.say({ type: 'probed', seq: 1 })
    await closing
    expect(host.posted.filter((m) => m.type === 'kill')).toEqual([])
    expect(manager.find('s', 'shell')?.running).toBe(true)
  })

  it('at quit, kills outright a terminal that ignores the hangup before its host is stopped', async () => {
    vi.useFakeTimers()
    try {
      const { host, manager } = setUp()
      const t = manager.open('s', 'shell', spec(), SIZE)
      const disposing = manager.dispose(1000)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(host.posted.filter((m) => m.type === 'kill').map((m) => (m as { signal: string }).signal)).toEqual(['SIGHUP', 'SIGKILL'])
      host.say({ type: 'exit', id: t.id, exitCode: 0, signal: 9 })
      await disposing
      expect(host.channel.kill).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a second close of a terminal still ending kills it outright and waits for the same end', async () => {
    const { host, manager } = setUp()
    const t = manager.open('s', 'shell', spec(), SIZE)
    const first = manager.close(t.id)
    const second = manager.close(t.id)
    // The kill goes once its jobs are read (and killed first).
    await vi.waitFor(() =>
      expect(host.posted.filter((m) => m.type === 'kill')).toEqual([
        { type: 'kill', id: t.id, signal: 'SIGHUP' },
        { type: 'kill', id: t.id, signal: 'SIGKILL' },
      ]),
    )
    host.say({ type: 'exit', id: t.id, exitCode: 0, signal: 9 })
    await Promise.all([first, second])
    expect(manager.find('s', 'shell')).toMatchObject({ running: false, closed: true })
  })

  it('a shell with children of its own (a script it runs, a job, a stopped editor) is busy though it is in front', () => {
    const { host, manager } = setUp()
    const t = manager.open('s', 'shell', spec(), SIZE)
    host.say({ type: 'activity', id: t.id, foreground: '/bin/zsh', children: true })
    expect(manager.busyCount()).toBe(1)
    host.say({ type: 'activity', id: t.id, foreground: 'zsh', children: false })
    expect(manager.busyCount()).toBe(0)
  })

  it('picks the terminals in a worktree by their program’s current folder, not the one it started in', async () => {
    const { host, manager, cwds } = setUp()
    const movedIn = manager.open('a', 'shell', spec('/elsewhere'), SIZE)
    const movedOut = manager.open('b', 'shell', spec('/repo/.wt/x'), SIZE)
    host.say({ type: 'spawned', id: movedIn.id, pid: 101 })
    host.say({ type: 'spawned', id: movedOut.id, pid: 102 })
    cwds.set(101, '/repo/.wt/x/src')
    cwds.set(102, '/elsewhere')
    host.posted.length = 0
    const closing = manager.closeInside('/repo/.wt/x', false)
    await vi.waitFor(() => expect(host.posted.some((m) => m.type === 'kill')).toBe(true))
    expect(host.posted.filter((m) => m.type === 'kill').map((m) => m.id)).toEqual([movedIn.id])
    host.say({ type: 'exit', id: movedIn.id, exitCode: 0, signal: 1 })
    expect(await closing).toBe(1)
    expect(manager.find('b', 'shell')?.running).toBe(true)
  })

  it('marks every running terminal stopped when its host dies, and starts a new host for the next one', () => {
    const { host, forks, manager } = setUp()
    const onEnd = vi.fn()
    manager.open('s', 'agent', spec(), SIZE, onEnd)
    host.die()
    expect(manager.find('s', 'agent')).toMatchObject({ running: false, error: HOST_STOPPED })
    expect(onEnd).toHaveBeenCalledTimes(1)
    manager.open('s', 'shell', spec(), SIZE)
    expect(forks).toHaveBeenCalledTimes(2)
  })

  it('on dispose hangs every terminal up, then stops the host once they exit', async () => {
    const { host, manager } = setUp()
    const t = manager.open('s', 'shell', spec(), SIZE)
    const disposing = manager.dispose(10_000)
    // The hangup goes once their jobs are read.
    await vi.waitFor(() => expect(host.posted.at(-1)).toEqual({ type: 'kill', id: t.id, signal: 'SIGHUP' }))
    expect(host.channel.kill).not.toHaveBeenCalled()
    host.say({ type: 'exit', id: t.id, exitCode: 0, signal: 1 })
    await disposing
    expect(host.channel.kill).toHaveBeenCalledTimes(1)
  })

  it('on dispose stops the host after the wait when a terminal never exits', async () => {
    const { host, manager } = setUp()
    manager.open('s', 'shell', spec(), SIZE)
    await manager.dispose(20)
    expect(host.channel.kill).toHaveBeenCalledTimes(1)
  })
})

describe('terminal environment', () => {
  it('drops unset variables, Orbit’s, Electron’s and a session’s own, and names a truecolor terminal whose program is Orbit', () => {
    const env = ptyEnv({
      PATH: '/bin',
      UNSET: undefined,
      ELECTRON_RUN_AS_NODE: '1',
      CHROME_X: '1',
      ORBIT_HOME: '/x',
      ORBIT_OTHER: '1',
      NODE_OPTIONS: '--inspect',
      CLAUDECODE: '1',
      PWD: '/somewhere',
      TERM: 'dumb',
      LANG: 'en_US.UTF-8',
    })
    expect(env).toEqual({ PATH: '/bin', LANG: 'en_US.UTF-8', TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Orbit' })
  })

  it("passes the artifact tools variable through, so a session's terminals keep it", () => {
    expect(ptyEnv(claudeSessionEnv())[ARTIFACT_TOOLS_VAR]).toBe('1')
  })
})

describe('cleanUpWithTerminals', () => {
  const kept = (over: Partial<Extract<WorktreeCleanup, { status: 'kept' }>> = {}): WorktreeCleanup => ({ status: 'kept', name: 'wt', branch: 'b', uncommitted: 0, unsaved: 0, running: 1, ...over })
  const removed: WorktreeCleanup = { status: 'removed', name: 'wt', branch: 'b' }

  it('forced, ends every terminal there first, then cleans up once', async () => {
    const closeInside = vi.fn(async () => 2)
    const cleanUp = vi.fn(async () => removed)
    expect(await cleanUpWithTerminals('/wt', true, cleanUp, { closeInside })).toBe(removed)
    expect(closeInside).toHaveBeenCalledWith('/wt', true)
    expect(cleanUp).toHaveBeenCalledTimes(1)
  })

  it('keeps every terminal when the worktree is kept for its changes', async () => {
    const closeInside = vi.fn(async () => 1)
    for (const result of [kept({ uncommitted: 2 }), kept({ unsaved: 1 })]) {
      expect(await cleanUpWithTerminals('/wt', false, async () => result, { closeInside })).toBe(result)
    }
    expect(closeInside).not.toHaveBeenCalled()
  })

  it('when processes alone kept it, ends Orbit’s idle terminals there and cleans up again', async () => {
    const closeInside = vi.fn(async () => 1)
    const cleanUp = vi.fn().mockResolvedValueOnce(kept()).mockResolvedValueOnce(removed)
    expect(await cleanUpWithTerminals('/wt', false, cleanUp, { closeInside })).toBe(removed)
    expect(closeInside).toHaveBeenCalledWith('/wt', false)
    expect(cleanUp).toHaveBeenCalledTimes(2)
  })

  it('does not clean up again when none of the processes were Orbit’s idle terminals', async () => {
    const result = kept()
    const cleanUp = vi.fn(async () => result)
    expect(await cleanUpWithTerminals('/wt', false, cleanUp, { closeInside: async () => 0 })).toBe(result)
    expect(cleanUp).toHaveBeenCalledTimes(1)
  })
})

it('tracks a reported subtask in its terminal until exit, without consuming the terminal data', () => {
  const { host, manager, data } = setUp()
  const { id } = manager.open('run:r1', 'shell', spec(), SIZE)
  const report = '\x1b]7501;state=working:id=test:progress=20\x07'
  host.say({ type: 'data', id, data: report })
  expect(data).toEqual([[id, report]])
  expect(manager.activity()).toEqual([['run:r1', [{ state: 'working', text: 'test · 20%' }]]])
  host.say({ type: 'activity', id, foreground: '/bin/zsh', children: false })
  expect(manager.activity()).toEqual([])
  host.say({ type: 'data', id, data: report })
  host.say({ type: 'exit', id, exitCode: 0, signal: 0 })
  expect(manager.activity()).toEqual([])
})
