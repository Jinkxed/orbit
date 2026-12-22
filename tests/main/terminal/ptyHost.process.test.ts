import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node-pty'
import { afterEach, describe, expect, it } from 'vitest'
import { HOST_STOPPED, TerminalManager, type HostChannel } from '../../../src/main/terminal/manager'
import type { FromHost } from '../../../src/main/terminal/protocol'
import { PtyHost, type ReadChildren } from '../../../src/main/terminal/ptyHost'
import { directoryIdentity } from '../../../src/main/paths'
import type { TerminalInfo } from '../../../src/shared/terminal'
import { alive, waitUntil } from '../../processes'

/** The real terminal host, in this process: what the utility process runs, minus its message port. */
function inProcessHost(children?: ReadChildren, spawnPty = spawn): HostChannel & { host: PtyHost } {
  const listeners: ((msg: FromHost) => void)[] = []
  const exits: (() => void)[] = []
  const host = new PtyHost(spawnPty, (msg) => queueMicrotask(() => listeners.forEach((l) => l(msg))), children)
  return {
    host,
    post: (msg) => host.handle(msg),
    onMessage: (cb) => void listeners.push(cb),
    onExit: (cb) => void exits.push(cb),
    kill: () => {
      host.killAll()
      exits.forEach((e) => e())
    },
  }
}

// Apple's shell with no profile and a fixed environment: nothing of the machine's user setup reaches the test.
const ENV = { PATH: '/usr/bin:/bin', HOME: tmpdir(), TERM: 'xterm-256color', PS1: '$ ' }
const SHELL = { file: '/bin/zsh', args: ['-f'], env: ENV }

describe('terminal host (real ptys)', () => {
  let manager: TerminalManager
  let channel: ReturnType<typeof inProcessHost>
  let output: Map<string, string>
  let infos: Map<string, TerminalInfo[]>
  let cwd: string

  const setUp = (children?: ReadChildren, spawnPty = spawn) => {
    channel = inProcessHost(children, spawnPty)
    // A throttled report can arrive after disposal. Keep it in the originating test's maps.
    const messages = new Map<string, string>()
    const reports = new Map<string, TerminalInfo[]>()
    output = messages
    infos = reports
    manager = new TerminalManager(() => channel, {
      changed: (key, list) => reports.set(key, list),
      data: (id, data) => messages.set(id, (messages.get(id) ?? '') + data),
    })
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-term-')))
  }

  afterEach(async () => {
    await manager?.dispose()
    rmSync(cwd, { recursive: true, force: true })
  })

  const info = (key: string): TerminalInfo => infos.get(key)![0]!

  it('runs a shell in the folder, passes input and output through, keeps it for replay, and reports its exit', async () => {
    setUp()
    // The output is read before the shell is told to exit: what it writes in the instant before its exit can be lost on
    // macOS (see 'resizes the pty'; `pwd; echo ok; exit 3` on one line missed it in repeated runs).
    let ended!: () => void
    const exited = new Promise<void>((resolve) => (ended = resolve))
    const t = manager.open('s1', 'shell', { ...SHELL, cwd }, { cols: 80, rows: 24 }, ended)
    manager.input(t.id, 'pwd; echo "o""k"\r')
    await waitUntil(() => {
      expect(output.get(t.id)).toContain(cwd)
      expect(output.get(t.id)).toContain('ok')
    }, exited)
    manager.input(t.id, 'exit 3\r')
    await waitUntil(() => expect(info('s1').running).toBe(false))
    expect(info('s1')).toMatchObject({ exitCode: 3, signal: null, error: null, busy: false })
    expect(manager.replay(t.id)).toBe(output.get(t.id))
  })

  it('keeps the verified agent directory when the path is replaced between validation and PTY spawn', async () => {
    const previous = process.cwd()
    setUp(undefined, (file, args, options) => {
      renameSync(join(cwd, 'original'), join(cwd, 'moved'))
      mkdirSync(join(cwd, 'original'))
      return spawn(file, args, options)
    })
    const folder = join(cwd, 'original')
    mkdirSync(folder)
    let ended!: () => void
    const exited = new Promise<void>((resolve) => (ended = resolve))
    const t = manager.open('run:agent', 'agent', { ...SHELL, cwd: folder, cwdId: directoryIdentity(folder)! }, { cols: 80, rows: 24 }, ended)
    expect(process.cwd()).toBe(previous)
    manager.input(t.id, 'pwd -P\r')
    await waitUntil(() => expect(output.get(t.id)).toContain(join(cwd, 'moved')), exited)
  })

  it('resizes the pty', async () => {
    setUp()
    // The size is read while the shell runs on: what a program writes in the instant before its terminal's last program
    // exits can be lost on macOS (`stty size; exit` missed it in 74 of 200 runs, 2026-12-08), which is not what this tests.
    let ended!: () => void
    const exited = new Promise<void>((resolve) => (ended = resolve))
    const t = manager.open('s1', 'shell', { ...SHELL, cwd }, { cols: 80, rows: 24 }, ended)
    manager.resize(t.id, { cols: 132, rows: 43 })
    manager.input(t.id, 'stty size\r')
    await waitUntil(() => expect(output.get(t.id)).toContain('43 132'), exited)
  })

  it('clears a transient question even when the shell stays in the foreground', async () => {
    setUp()
    let ended!: () => void
    const exited = new Promise<void>((resolve) => (ended = resolve))
    const t = manager.open('run:q', 'shell', { ...SHELL, cwd }, { cols: 80, rows: 24 }, ended)
    let idle = false
    channel.onMessage((msg) => {
      if (msg.type === 'activity' && !msg.children && msg.foreground.endsWith('zsh')) idle = true
    })
    channel.post({ type: 'probe', seq: 100 })
    await waitUntil(() => expect(idle).toBe(true), exited)
    manager.input(t.id, "printf '\\033]7501;state=blocked:id=quick\\007'\r")
    await waitUntil(() => expect(output.get(t.id)).toContain('\x1b]7501;state=blocked:id=quick\x07'), exited)
    await waitUntil(() => expect(manager.activity()).toEqual([]), exited)
  })

  it('reads busy while a program other than the shell runs in its foreground, and idle once it ends', async () => {
    setUp()
    // Waits fail at once if the shell ends early, rather than wait out the stage.
    let ended!: () => void
    const exited = new Promise<void>((resolve) => (ended = resolve))
    const t = manager.open('s1', 'shell', { ...SHELL, cwd }, { cols: 80, rows: 24 }, ended)
    expect(manager.busyCount()).toBe(0)
    manager.input(t.id, 'sleep 30\r')
    // Counted busy at once (typed in, not yet read), then read busy.
    expect(manager.busyCount()).toBe(1)
    await waitUntil(() => expect(info('s1').busy).toBe(true), exited)
    expect(manager.busyCount()).toBe(1)
    manager.input(t.id, '\x03') // Ctrl+C ends the sleep; the shell is in front again, with no child.
    await waitUntil(() => expect(manager.busyCount()).toBe(0), exited)
    expect(info('s1').running).toBe(true)
  })

  it('reads busy while the shell has a job of its own, though the shell is in front', async () => {
    setUp()
    let ended!: () => void
    const exited = new Promise<void>((resolve) => (ended = resolve))
    const t = manager.open('s1', 'shell', { ...SHELL, cwd }, { cols: 80, rows: 24 }, ended)
    manager.input(t.id, 'sleep 30 &\r')
    await waitUntil(() => expect(info('s1').busy).toBe(true), exited)
    manager.input(t.id, 'kill %1\r')
    await waitUntil(() => expect(manager.busyCount()).toBe(0), exited)
  })

  /** A shell's pid as it prints it; fails at once if the shell ends first. */
  const shellPid = async (id: string, exited: Promise<void>): Promise<number> => {
    let pid = 0
    manager.input(id, 'echo "pid=$$"\r')
    await waitUntil(() => {
      pid = Number(/pid=(\d+)/.exec(output.get(id) ?? '')?.[1] ?? 0)
      expect(pid).toBeGreaterThan(0)
    }, exited)
    return pid
  }

  /** Opens the shell, with the promise of its end. */
  const openShell = () => {
    let ended!: () => void
    const exited = new Promise<void>((resolve) => (ended = resolve))
    return { t: manager.open('s1', 'shell', { ...SHELL, cwd }, { cols: 80, rows: 24 }, ended), exited }
  }

  it('closes a terminal with a hangup, and resolves once it has exited', async () => {
    setUp()
    const { t, exited } = openShell()
    const pid = await shellPid(t.id, exited)
    await manager.close(t.id)
    // zsh exits on its own when hung up (it reports exit code 1, not the signal); what matters is that it is gone.
    expect(info('s1')).toMatchObject({ running: false, error: null, closed: true, busy: false })
    expect(alive(pid)).toBe(false)
  })

  it('reads a shell as busy when the process table cannot be read: an unknown state is never taken for idle', async () => {
    setUp(() => Promise.reject(new Error('spawn EPERM')))
    const { exited } = openShell()
    await waitUntil(() => expect(manager.busyCount()).toBe(1), exited)
    expect(info('s1').running).toBe(true)
  })

  it('a forced close of a worktree’s terminals leaves no job running there, even one that ignores the hangup', async () => {
    setUp()
    const { t, exited } = openShell()
    let job = 0
    // `j=$!` apart: an interactive zsh reads `!"` as history expansion.
    manager.input(t.id, `(trap '' HUP; exec sleep 600) & j=$!; echo job=$j\r`)
    await waitUntil(() => {
      job = Number(/job=(\d+)/.exec(output.get(t.id) ?? '')?.[1] ?? 0)
      expect(job).toBeGreaterThan(0)
    }, exited)
    expect(await manager.closeInside(cwd, true)).toBe(1)
    await waitUntil(() => expect(alive(job)).toBe(false))
  })

  it('says why a terminal could not start', async () => {
    setUp()
    manager.open('s1', 'shell', { ...SHELL, cwd: join(cwd, 'gone') }, { cols: 80, rows: 24 })
    await waitUntil(() => expect(info('s1').running).toBe(false))
    expect(info('s1').error).toBe(`The folder ${join(cwd, 'gone')} does not exist`)
  })

  it('marks every running terminal stopped when its host goes, and the shells get the hangup', async () => {
    setUp()
    const { t, exited } = openShell()
    const pid = await shellPid(t.id, exited)
    channel.kill()
    expect(info('s1')).toMatchObject({ running: false, error: HOST_STOPPED })
    await waitUntil(() => expect(alive(pid)).toBe(false))
  })
})
