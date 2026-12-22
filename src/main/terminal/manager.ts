/**
 * Orbit's terminals, in the main process: up to one of each kind per session, each a pty in the terminal host (a
 * utility process started when the first terminal opens, and again after it dies). What a terminal writes goes to the
 * windows as it comes and is kept, bounded, only in memory, so a panel opened again (or a new window) shows it; it is
 * never logged or stored. Terminals end with Orbit, before their worktree is removed, and idle ones with their session.
 */
import { ProgramStatus } from '../programStatus'
import { throttleByKey } from '../throttle'
import type { Activities } from '../../shared/shell'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename } from 'node:path'
import { isInside } from '../paths'
import { waitAtMost } from '../timeout'
import { TERMINAL_CONFIRM_MS, type TerminalInfo, type TerminalKind } from '../../shared/terminal'
import type { FromHost, ToHost } from './protocol'

/** The terminal host as the manager drives it: a utility process in Orbit, an in-process PtyHost in tests. */
export interface HostChannel {
  post(msg: ToHost): void
  onMessage(cb: (msg: FromHost) => void): void
  /** It exited (or crashed). */
  onExit(cb: () => void): void
  kill(): void
}

/** What a terminal runs, and where. */
export interface TerminalSpec {
  file: string
  args: string[]
  cwd: string
  cwdId?: string
  env: Record<string, string>
}

export interface TerminalEvents {
  /** A session's terminals changed (one opened, ended, or became busy or idle). */
  changed(key: string, terminals: TerminalInfo[]): void
  /** Output from a terminal, as written. */
  data(id: string, data: string): void
  /** An agent's TUI (keyed as its session) took a prompt (Enter): a turn may start there (RunSupervisor.terminalSubmitted). */
  agentSubmit?(key: string): void
}

/** Each process's current working folder, by pid, as far as it can be read. */
export type ReadCwds = (pids: number[]) => Promise<Map<number, string>>

/** The working folders from `lsof` (Apple's), as the worktree check reads them; none it could not read. */
export const readCwds: ReadCwds = (pids) =>
  new Promise((resolve) => {
    if (pids.length === 0) return resolve(new Map())
    execFile('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fpn'], { cwd: '/', encoding: 'utf8' }, (_err, out) => {
      const cwds = new Map<number, string>()
      let pid = 0
      for (const line of (out ?? '').split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1))
        else if (line.startsWith('n') && pid) cwds.set(pid, line.slice(1))
      }
      resolve(cwds)
    })
  })

/** Every descendant of the given processes now (their jobs and what those started), read from the process table. */
export type ReadDescendants = (pids: number[]) => Promise<number[]>

/**
 * The descendants from `ps` (Apple's). Read while a terminal's program still runs: once it exits, a job that ignored
 * the hangup is reparented to launchd and loses its terminal, so nothing ties it to the terminal any more.
 */
export const readDescendants: ReadDescendants = (pids) =>
  new Promise((resolve) => {
    if (pids.length === 0) return resolve([])
    try {
      execFile('/bin/ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
        if (err) return resolve([])
        const children = new Map<number, number[]>()
        for (const line of out.split('\n')) {
          const [pid, ppid] = line.trim().split(/\s+/).map(Number) as [number, number]
          if (pid > 0 && ppid > 0) children.set(ppid, [...(children.get(ppid) ?? []), pid])
        }
        const found: number[] = []
        const queue = [...pids]
        for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
          for (const child of children.get(pid) ?? []) {
            found.push(child)
            queue.push(child)
          }
        }
        resolve(found)
      })
    } catch {
      resolve([])
    }
  })

/** SIGKILL to each process still running of `pids`. */
const killAllOf = (pids: number[]): void => {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Gone already.
    }
  }
}

/** The most output kept per terminal for a panel opened again, in UTF-16 code units; the oldest goes first. */
export const REPLAY_MAX = 2 * 1024 * 1024
/** Output is kept in blocks of about this size, so a long run of tiny writes (keystroke echo) is few strings. */
const BLOCK = 64 * 1024
/** How long a terminal Orbit ends (cleanup, a session done) has to exit on SIGHUP before it is killed outright. */
export const HANGUP_GRACE_MS = 3_000
/** How long a terminal killed outright at quit gets to exit before its host is stopped anyway. */
const KILL_WAIT_MS = 500
/** How long the host has to read what the terminals run before Orbit ends idle ones (probe); past it, none ends. */
const PROBE_MS = 2_000

/** A folder's real path (symlinks resolved, as lsof reports folders), or the folder as given when it cannot be read. */
const realPath = (folder: string): string => {
  try {
    return realpathSync(folder)
  } catch {
    return folder
  }
}

/** Why a terminal stopped when its host went away under it. */
export const HOST_STOPPED = 'The terminal stopped because its host process ended'

interface Rec {
  status: ProgramStatus
  info: TerminalInfo
  /** The folder it started in, until its program's current one is read (cwd). */
  cwd: string
  /** Its program's pid once started. */
  pid: number | null
  /** Typed in since the host last read what it runs: counted busy until it does (busyCount). */
  unconfirmed: boolean
  /** How many inputs it has had, so a read asked before the latest one does not confirm it. */
  typed: number
  /** The program it started, by name (`zsh`), so another in its foreground reads as busy. */
  program: string
  chunks: string[]
  length: number
  /** Called once, when it ends however it ends. */
  onEnd: (() => void) | undefined
  /** Resolves when it ends. */
  ended: Promise<void>
  end: () => void
}

const busy = (r: Rec): boolean => r.info.busy || r.unconfirmed

export class TerminalManager {
  private readonly recs = new Map<string, Rec>()
  private host: HostChannel | null = null
  /** Probes asked of the host (probe), answered by sequence number. */
  private probes = 0
  private starts = 0
  private readonly probed = new Map<number, () => void>()
  /** The read asked for after input (confirmSoon), while one is due. */
  private confirming: NodeJS.Timeout | null = null

  constructor(
    private readonly fork: () => HostChannel,
    private readonly events: TerminalEvents,
    private readonly cwds: ReadCwds = readCwds,
    private readonly descendants: ReadDescendants = readDescendants,
  ) {}

  private readonly report = throttleByKey((key) => this.changed(key), 200)

  roots(key: string): number[] {
    return [...this.recs.values()].flatMap(({ info, pid }) => info.key === key && info.running && !info.closed && pid ? [pid] : [])
  }

  activity(): Activities {
    const result: Activities = []
    for (const { info, status } of this.recs.values()) {
      const entries = status.list()
      if (entries.length && !info.closed) result.push([info.key, entries])
    }
    return result
  }

  /** The session's terminals, agent first. */
  list(key: string): TerminalInfo[] {
    return [...this.recs.values()]
      .filter((r) => r.info.key === key)
      .sort((a, b) => a.info.kind.localeCompare(b.info.kind))
      .map((r) => ({ ...r.info }))
  }

  /** The session's terminal of `kind`, running or ended, if it has one. */
  find(key: string, kind: TerminalKind): TerminalInfo | null {
    const rec = this.recOf(key, kind)
    return rec ? { ...rec.info } : null
  }

  /** The terminal `id` (running or ended), or null when this manager does not hold it. */
  get(id: string): TerminalInfo | null {
    const rec = this.recs.get(id)
    return rec ? { ...rec.info } : null
  }

  /** What a terminal wrote that is still kept (REPLAY_MAX), for a panel opened again. */
  replay(id: string): string {
    return this.recs.get(id)?.chunks.join('') ?? ''
  }

  /**
   * Opens the session's terminal of `kind` running `spec`, or returns the one that already runs. An ended one is
   * replaced. Its start is reported through `changed` (running, or why it failed), and `onEnd` once it ends.
   */
  open(key: string, kind: TerminalKind, spec: TerminalSpec, size: { cols: number; rows: number }, onEnd?: () => void): TerminalInfo {
    const existing = this.recOf(key, kind)
    if (existing?.info.running) return { ...existing.info }
    const host = this.channel()
    if (existing) this.recs.delete(existing.info.id)
    const id = randomUUID()
    let end!: () => void
    const ended = new Promise<void>((resolve) => (end = resolve))
    const rec: Rec = {
      status: new ProgramStatus(),
      info: { id, key, kind, running: true, exitCode: null, signal: null, error: null, closed: false, busy: kind === 'agent' },
      cwd: spec.cwd,
      pid: null,
      unconfirmed: false,
      typed: 0,
      program: basename(spec.file),
      chunks: [],
      length: 0,
      onEnd,
      ended,
      end,
    }
    this.starts++
    this.recs.set(id, rec)
    host.post({ type: 'spawn', id, file: spec.file, args: spec.args, cwd: spec.cwd, cwdId: spec.cwdId, env: spec.env, ...size })
    this.changed(key)
    return { ...rec.info }
  }

  visible(id: string, visible: boolean): void {
    if (this.recs.get(id)?.info.running) this.host?.post({ type: 'visibility', id, visible })
  }

  hideAll(): void {
    for (const id of this.recs.keys()) this.visible(id, false)
  }

  input(id: string, data: string): void {
    const rec = this.recs.get(id)
    if (!rec?.info.running) return
    this.host?.post({ type: 'input', id, data })
    // What was typed into a shell may have started a job: unconfirmed (busy to a quit) until the host reads what it runs
    // again. Into an agent's TUI, only a prompt (a bare Enter; Option+Enter or a paste adds a line) starts a turn: its
    // run counts it (agentSubmit), not busyCount.
    if (rec.info.kind !== 'shell') {
      if (rec.info.kind === 'agent' && data === '\r') this.events.agentSubmit?.(rec.info.key)
      return
    }
    rec.unconfirmed = true
    rec.typed++
    this.confirmSoon()
  }

  /** Reads what the terminals run shortly after input, so a quit sees a job started a moment ago. */
  private confirmSoon(): void {
    if (this.confirming) return
    this.confirming = setTimeout(() => {
      this.confirming = null
      // Each as typed when the read was asked: input after that waits for the next read.
      const asked = [...this.recs.values()].filter((r) => r.unconfirmed).map((r) => ({ r, typed: r.typed }))
      void this.probe().then((read) => {
        if (!read) return this.confirmSoon()
        const keys = new Set<string>()
        for (const { r, typed } of asked) {
          if (r.typed !== typed) continue
          r.unconfirmed = false
          // Only a terminal that read idle counted for the input alone: a pending quit-when-idle hears of it.
          if (!r.info.busy) keys.add(r.info.key)
        }
        for (const key of keys) this.changed(key)
      })
    }, TERMINAL_CONFIRM_MS)
    this.confirming.unref?.()
  }

  resize(id: string, size: { cols: number; rows: number }): void {
    if (this.recs.get(id)?.info.running) this.host?.post({ type: 'resize', id, ...size })
  }

  /** A window falls behind drawing a terminal's output (`paused`), or caught up: its pty stops or resumes being read. */
  flow(id: string, paused: boolean): void {
    if (this.recs.get(id)?.info.running) this.host?.post({ type: paused ? 'pause' : 'resume', id })
  }

  /**
   * Ends a terminal and resolves once it has exited: SIGHUP, as closing a terminal window does; asked again while it
   * has not exited, SIGKILL to its program and every process left in its session (a job that ignores the hangup holds
   * the terminal open, so its program's exit never shows). One already ended is forgotten.
   */
  close(id: string): Promise<void> {
    const rec = this.recs.get(id)
    if (!rec) return Promise.resolve()
    if (!rec.info.running) {
      this.recs.delete(id)
      this.changed(rec.info.key)
      return Promise.resolve()
    }
    if (rec.info.closed) {
      // Its jobs first, read while its program still ties them to it, then the program.
      void this.descendants(rec.pid ? [rec.pid] : []).then((pids) => {
        killAllOf(pids)
        this.host?.post({ type: 'kill', id, signal: 'SIGKILL' })
      })
    } else {
      this.host?.post({ type: 'kill', id, signal: 'SIGHUP' })
      rec.info.closed = true
    }
    return rec.ended
  }

  /**
   * Ends and forgets the running terminals whose program's current folder (as `lsof` reads it, as the worktree check
   * does) is `folder` or inside it: the idle ones, and the busy ones too with `busyToo`. A busy one left running counts
   * as a process inside the folder, as any would. Resolves how many it ended.
   */
  async closeInside(folder: string, busyToo: boolean): Promise<number> {
    const real = realPath(folder)
    const running = [...this.recs.values()].filter((r) => r.info.running)
    const cwds = await this.cwds(running.flatMap((r) => (r.pid ? [r.pid] : [])))
    // lsof reports the real folder (/private/tmp for /tmp), so the worktree is compared by its real path as well.
    const inside = new Set(running.filter((r) => {
      const now = r.pid ? cwds.get(r.pid) : undefined
      return now ? isInside(real, now) || isInside(folder, now) : isInside(folder, r.cwd)
    }))
    // Probe last: a job may have started while the working folders were being read.
    if (!busyToo && inside.size && !(await this.probe())) return 0
    return this.closeAndForget((r) => inside.has(r) && (busyToo || !busy(r)), busyToo)
  }

  /**
   * Ends and forgets the marked sessions' idle terminals in one probe, and forgets those already ended with what they
   * kept; a busy one runs on until Chad closes it, and none ends when what they run cannot be read now.
   */
  async closeIdle(keys: ReadonlySet<string>): Promise<void> {
    const matching = [...this.recs.values()].filter((r) => keys.has(r.info.key))
    const ended = matching.filter((r) => !r.info.running)
    for (const r of ended) this.recs.delete(r.info.id)
    for (const key of new Set(ended.map((r) => r.info.key))) this.changed(key)
    if (matching.length > ended.length && (await this.probe())) await this.closeAndForget((r) => keys.has(r.info.key) && !busy(r))
  }

  /**
   * What the terminals run, read now by the host (each change reported before this resolves). False when it could not
   * be read or a new terminal started meanwhile: a caller then ends nothing as idle.
   */
  async probe(): Promise<boolean> {
    if (!this.host) return true
    // A new terminal opened during a probe was not in the host's sample.
    const starts = this.starts
    const seq = ++this.probes
    const answered = new Promise<void>((resolve) => this.probed.set(seq, resolve))
    try {
      this.host.post({ type: 'probe', seq })
      return await waitAtMost(answered, PROBE_MS) && starts === this.starts
    } catch {
      // A host that went away before it could take the probe cannot confirm idle.
      return false
    } finally {
      this.probed.delete(seq)
    }
  }

  /**
   * How many running shells are busy (TerminalInfo.busy) or just typed in: what a quit would stop. An agent's TUI is
   * left to its run, whose turn a quit would stop (RunSupervisor.terminalTurnCount): idle, it loses nothing.
   */
  busyCount(): number {
    let n = 0
    for (const r of this.recs.values()) if (r.info.running && r.info.kind === 'shell' && busy(r)) n++
    return n
  }

  /** Shell builtins and agent background jobs can look idle. A connector restart never hangs up a live terminal. */
  hasRunningTerminal(): boolean {
    for (const { info } of this.recs.values()) if (info.running) return true
    return false
  }

  /**
   * Orbit is quitting: every terminal is hung up, then the host is stopped once they have all exited or `waitMs` has
   * passed, whichever comes first.
   */
  async dispose(waitMs = 1500): Promise<void> {
    const running = [...this.recs.values()].filter((r) => r.info.running)
    // Their jobs, read before the hangup (after it, one that ignored it is no longer tied to its terminal).
    let jobs: number[] = []
    await waitAtMost(this.descendants(running.flatMap((r) => (r.pid ? [r.pid] : []))).then((found) => void (jobs = found)), KILL_WAIT_MS)
    const ends = Promise.all(running.map((r) => this.close(r.info.id)))
    // One that ignores the hangup is killed outright before its host goes, so none outlives Orbit.
    if (!(await waitAtMost(ends, waitMs))) {
      for (const r of running) if (r.info.running) void this.close(r.info.id)
      await waitAtMost(ends, KILL_WAIT_MS)
    }
    // And whatever their programs left that ignored the hangup.
    killAllOf(jobs)
    this.host?.kill()
    this.host = null
  }

  /**
   * Ends the running terminals `which` picks (SIGHUP, then SIGKILL for any still running after HANGUP_GRACE_MS) and,
   * once they have exited, forgets them with what they kept. Resolves how many it ended.
   */
  private async closeAndForget(which: (r: Rec) => boolean, wholeTree = false): Promise<number> {
    const picked = [...this.recs.values()].filter((r) => r.info.running && which(r))
    // Forced: their jobs, read before the hangup, are ended too (one that ignored it outlives its shell).
    const jobs = wholeTree ? await this.descendants(picked.flatMap((r) => (r.pid ? [r.pid] : []))) : []
    const ends = picked.map((r) => this.close(r.info.id))
    // Past the grace, killed outright with their jobs (a second close).
    if (!(await waitAtMost(Promise.all(ends), HANGUP_GRACE_MS))) {
      for (const r of picked) if (r.info.running) void this.close(r.info.id)
      await Promise.all(ends)
    }
    killAllOf(jobs)
    const keys = new Set(picked.map((r) => r.info.key))
    for (const r of picked) this.recs.delete(r.info.id)
    for (const key of keys) this.changed(key)
    return picked.length
  }

  private recOf(key: string, kind: TerminalKind): Rec | undefined {
    for (const r of this.recs.values()) if (r.info.key === key && r.info.kind === kind) return r
    return undefined
  }

  private channel(): HostChannel {
    if (this.host) return this.host
    const host = this.fork()
    this.host = host
    host.onMessage((msg) => this.received(msg))
    host.onExit(() => {
      if (this.host === host) this.host = null
      for (const rec of this.recs.values()) {
        if (rec.info.running) this.finish(rec, { exitCode: null, signal: null, error: HOST_STOPPED })
      }
    })
    return host
  }

  private received(msg: FromHost): void {
    if (msg.type === 'probed') return this.probed.get(msg.seq)?.()
    const rec = this.recs.get(msg.id)
    if (!rec) return
    switch (msg.type) {
      case 'spawned':
        rec.pid = msg.pid
        return
      case 'failed':
        return this.finish(rec, { exitCode: null, signal: null, error: msg.message })
      case 'data':
        if (rec.status.feed(msg.data)) this.report(rec.info.key)
        this.keep(rec, msg.data)
        return this.events.data(msg.id, msg.data)
      case 'activity': {
        // An agent's TUI is always busy; a shell is while another program is in front or it has children of its own
        // (a script it runs, a background job, an editor stopped with Ctrl+Z).
        const busy = rec.info.kind === 'agent' || basename(msg.foreground) !== rec.program || msg.children
        if (!busy && rec.status.end()) this.report(rec.info.key)
        if (busy === rec.info.busy) return
        rec.info.busy = busy
        return this.changed(rec.info.key)
      }
      case 'exit':
        return this.finish(rec, { exitCode: msg.signal ? null : msg.exitCode, signal: msg.signal || null, error: null })
    }
  }

  private finish(rec: Rec, how: Pick<TerminalInfo, 'exitCode' | 'signal' | 'error'>): void {
    if (!rec.info.running) return
    Object.assign(rec.info, how, { running: false, busy: false })
    rec.status.end()
    rec.end()
    const onEnd = rec.onEnd
    rec.onEnd = undefined
    onEnd?.()
    this.changed(rec.info.key)
  }

  private keep(rec: Rec, data: string): void {
    const last = rec.chunks.length - 1
    if (last >= 0 && rec.chunks[last]!.length + data.length <= BLOCK) rec.chunks[last] += data
    else rec.chunks.push(data)
    rec.length += data.length
    while (rec.length > REPLAY_MAX && rec.chunks.length > 1) rec.length -= rec.chunks.shift()!.length
  }

  private changed(key: string): void {
    this.events.changed(key, this.list(key))
  }
}
