/**
 * The terminal host's logic, apart from the utility process that runs it (host.ts) so tests drive it in process: it
 * starts each terminal in a pty, passes its input, size and end through, and sends its output, activity and exit back.
 * Output is sent as written, batched per terminal; nothing of it is logged or kept here.
 */
import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { basename } from 'node:path'
import type { IPty, IPtyForkOptions } from 'node-pty'
import { errorMessage } from '../../shared/errors'
import { directoryKey } from '../paths'
import type { FromHost, ToHost } from './protocol'

export type SpawnPty = (file: string, args: string[], opts: IPtyForkOptions) => IPty

/** How many child processes each process has, by pid; null when the table could not be read. */
export type ReadChildren = () => Promise<Map<number, number> | null>

/** Every process's parent from `ps` (Apple's, so no endpoint-security wait), counted per parent. */
export const readChildren: ReadChildren = () =>
  new Promise((resolve) => {
    try {
      execFile('/bin/ps', ['-A', '-o', 'ppid='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
        if (err) return resolve(null)
        const counts = new Map<number, number>()
        for (const line of out.split('\n')) {
          const ppid = Number(line.trim())
          if (ppid > 0) counts.set(ppid, (counts.get(ppid) ?? 0) + 1)
        }
        resolve(counts)
      })
    } catch {
      // A start the system refuses outright (spawn EPERM) is a table not read.
      resolve(null)
    }
  })

const workingDirectory = (path: string): string | null => {
  try {
    const info = statSync(path, { bigint: true })
    return info.isDirectory() ? directoryKey(info) : null
  } catch {
    return null
  }
}

/** Output waits this long for more before it is sent, so a burst goes as one message rather than thousands. */
const BATCH_MS = 4
/** A batch this large goes at once. */
const BATCH_MAX = 64 * 1024
/** How often what a running terminal runs is read, while any runs. */
const ACTIVITY_POLL_MS = 1000
const IDLE_POLL_MS = 10_000

interface Live {
  program: string
  visible: boolean
  idle: boolean
  pty: IPty
  pending: string
  timer: NodeJS.Timeout | null
  /** The activity last sent (foreground and children), so only a change is told. */
  activity: string
}

export class PtyHost {
  private readonly live = new Map<string, Live>()
  /** Reads what the terminals run while any runs; none with no terminal, so an idle host never wakes. */
  private poll: NodeJS.Timeout | null = null
  /** Reads run one at a time, in order: a probe waits for the read under way, then reads again. */
  private reads: Promise<void> = Promise.resolve()
  private reading = 0
  /** Idle terminals share a single table read even when they went idle at different times. */
  private idlePollAt = 0

  constructor(
    private readonly spawnPty: SpawnPty,
    private readonly send: (msg: FromHost) => void,
    private readonly children: ReadChildren = readChildren,
  ) {}

  handle(msg: ToHost): void {
    switch (msg.type) {
      case 'spawn':
        return this.spawn(msg)
      case 'visibility': {
        const live = this.live.get(msg.id)
        if (!live || live.visible === msg.visible) return
        live.visible = msg.visible
        if (live.visible) void this.readActivity()
        return
      }
      case 'input': {
        const live = this.live.get(msg.id)
        if (!live) return
        live.idle = false
        return live.pty.write(msg.data)
      }
      case 'resize':
        return this.resize(msg.id, msg.cols, msg.rows)
      case 'kill':
        return this.kill(msg.id, msg.signal)
      case 'pause':
        return this.live.get(msg.id)?.pty.pause()
      case 'resume':
        return this.live.get(msg.id)?.pty.resume()
      case 'probe':
        return void this.readActivity().then(() => this.send({ type: 'probed', seq: msg.seq }))
    }
  }

  /** Hangs up every terminal (the host is going away): each pty's program gets SIGHUP, as when a terminal window closes. */
  killAll(): void {
    for (const id of [...this.live.keys()]) this.kill(id, 'SIGHUP')
  }

  private spawn(msg: Extract<ToHost, { type: 'spawn' }>): void {
    if (this.live.has(msg.id)) return this.send({ type: 'failed', id: msg.id, message: 'A terminal with this id already runs' })
    let pty: IPty
    try {
      const options = { name: 'xterm-256color', cols: msg.cols, rows: msg.rows, cwd: msg.cwd, env: msg.env }
      if (msg.cwdId) {
        // The macOS helper enters its cwd after spawn returns. Inherit the verified directory via "." so
        // renaming it cannot redirect the child. This synchronous section runs only in the PTY utility process.
        const previous = process.cwd()
        try {
          process.chdir(msg.cwd)
          if (workingDirectory('.') !== msg.cwdId) throw new Error('The project folder changed during launch.')
          // node-pty sets PWD to its cwd argument. Restore the absolute value without a shell.
          pty = this.spawnPty('/usr/bin/env', ['PWD=' + msg.cwd, msg.file, ...msg.args], { ...options, cwd: '.' })
        } finally {
          try { process.chdir(previous) } catch { process.chdir('/') }
        }
      } else {
        // node-pty's helper would start, fail to enter it, and exit with no reason given.
        if (!workingDirectory(msg.cwd)) throw new Error(`The folder ${msg.cwd} does not exist`)
        pty = this.spawnPty(msg.file, msg.args, options)
      }
    } catch (err) {
      return this.send({ type: 'failed', id: msg.id, message: errorMessage(err) })
    }
    const live: Live = { program: basename(msg.file), visible: false, idle: false, pty, pending: '', timer: null, activity: '' }
    this.live.set(msg.id, live)
    this.send({ type: 'spawned', id: msg.id, pid: pty.pid })
    if (!this.poll) {
      // A tick never queues behind a read still under way.
      this.poll = setInterval(() => {
        if (this.reading === 0) void this.readActivity(false)
      }, ACTIVITY_POLL_MS)
      this.poll.unref()
    }
    pty.onData((data) => {
      live.pending += data
      if (live.pending.length >= BATCH_MAX) this.flush(msg.id, live)
      else live.timer ??= setTimeout(() => this.flush(msg.id, live), BATCH_MS)
    })
    pty.onExit(({ exitCode, signal }) => {
      this.flush(msg.id, live)
      this.live.delete(msg.id)
      if (this.live.size === 0 && this.poll) {
        clearInterval(this.poll)
        this.poll = null
      }
      this.send({ type: 'exit', id: msg.id, exitCode, signal: signal ?? 0 })
    })
  }

  private flush(id: string, live: Live): void {
    if (live.timer) clearTimeout(live.timer)
    live.timer = null
    if (!live.pending) return
    const data = live.pending
    live.pending = ''
    // A short program can report a question and exit entirely between two identical idle samples.
    // Deliver the next sample after output even if the foreground hasn't changed.
    live.idle = false
    live.activity = ''
    this.send({ type: 'data', id, data })
  }

  private resize(id: string, cols: number, rows: number): void {
    try {
      this.live.get(id)?.pty.resize(cols, rows)
    } catch {
      // It exited meanwhile: its exit is on its way.
    }
  }

  private kill(id: string, signal: 'SIGHUP' | 'SIGKILL'): void {
    try {
      this.live.get(id)?.pty.kill(signal)
    } catch {
      // Already gone: its exit is on its way.
    }
  }

  /** Each terminal's foreground program, and whether its program has children (a script it runs, a job, a stopped editor). */
  private readActivity(force = true): Promise<void> {
    this.reading++
    this.reads = this.reads.then(() => this.readOnce(force)).finally(() => void this.reading--)
    return this.reads
  }

  private async readOnce(force: boolean): Promise<void> {
    const now = Date.now()
    const all = force || now >= this.idlePollAt
    if (all) this.idlePollAt = now + IDLE_POLL_MS
    const due = [...this.live].filter(([, live]) => all || live.visible || !live.idle)
    if (!due.length) return
    // A table that cannot be read reads as children: a terminal whose state is unknown is never taken for idle.
    const counts = await this.children().catch(() => null)
    for (const [id, live] of due) {
      if (this.live.get(id) !== live) continue
      let foreground = ''
      try {
        foreground = live.pty.process
      } catch {
        // Unreadable: unknown, below.
      }
      // An unreadable foreground is unknown too: it reads as another program in front.
      const shown = foreground || '?'
      const children = counts === null || (counts.get(live.pty.pid) ?? 0) > 0
      live.idle = !children && basename(shown) === live.program
      const activity = `${shown}\0${children}`
      if (activity === live.activity) continue
      live.activity = activity
      this.send({ type: 'activity', id, foreground: shown, children })
    }
  }
}
