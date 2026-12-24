/**
 * A run keeper: a small detached process that owns one CLI child's pipes, so the child outlives Orbit quitting,
 * crashing or being rebuilt. Orbit attaches over a Unix socket (protocol.ts) and attaches again after it restarts;
 * stdout lines no client has acked are kept in the keeper's folder and replayed, so a crash loses nothing.
 *
 * Electron-free. Orbit starts it as a keeper mode of its own code, `<keeper> --orbit-keeper claude <keeper folder>`
 * (mode.ts, client.ts spawnKept), detached and from /, so a keeper never pins a worktree; the child itself runs in the
 * run's folder. Its config comes on stdin, so the run's title is never on a command line ps shows or in a file.
 * Modes: `claude` keeps one Claude Code child. `codex-watch` is the Codex watcher (codexWatch.ts).
 *
 * A keeper takes orders only from Orbit (trust.ts): it runs only when its parent is Orbit, reads its config only from
 * the pipe Orbit started it with, and runs only the claude CLI, with a command line it builds itself from the config's
 * typed fields (buildClaudeArgs), never one the config spells out.
 *
 * A keeper never dies while its child lives except by an explicit kill: every client message and every file write is
 * caught and logged, so a bad envelope or a folder Orbit removed (or a full disk) costs a log line, not the child.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { appendFileSync, closeSync, ftruncateSync, openSync, realpathSync, rmSync, statSync, writeSync } from 'node:fs'
import type { Server, Socket } from 'node:net'
import type { Readable } from 'node:stream'
import { constants } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { errorMessage } from '../../shared/errors'
import { isRecord } from '../../shared/guards'
import type { WorkNoticeKey } from '../../shared/workNotices'
import { directoryKey } from '../paths'
import { ensurePrivateDir, writeFileAtomicSync } from '../fsAtomic'
import { parseJsonObject } from '../jsonl'
import { lineSplitter, readLines } from '../lines'
import { buildClaudeArgs, keptChildRefusal, type KeptClaudeChild } from '../providers/claude/args'
import { claudeBinRefusal } from '../providers/claude/binary'
import { pendingClaudeJobs } from '../providers/claude/history'
import { answering, listenUnixSocket } from '../unixSocket'
import { parseCodexWatchConfig, recordCodexWatcher, startCodexWatch } from './codexWatch'
import { KEEPER_FLAG, type KeeperInvocation, type KeeperLauncher, type KeeperMode, keeperInvocation, keeperLauncher } from './mode'
import { keeperNotices, type Notify } from './notify'
import {
  ackMark,
  bufferLine,
  KEEPER_FILES,
  KEEPER_PROTOCOL,
  isKeeperGen,
  isRunId,
  envelopeLines,
  keeperDir,
  keeperSocket,
  keeperWriter,
  type ClientMessage,
  type KeeperExit,
  type KeeperHello,
  type KeeperMeta,
  type KeptLine,
} from './protocol'
import { launcherRefusal, type ParentProcess, readPipedConfig } from './trust'

export interface ClaudeKeeperConfig {
  runId: string
  /** This keeper's generation (protocol.ts newKeeperGen): its folder and socket are the run's and this generation's. */
  gen: string
  /** The Claude session id, whose record says which background jobs still run. */
  sessionId: string
  /** The run's title, for the notification when it needs Chad while Orbit is closed. */
  title: string
  /** The claude CLI Orbit resolved: an absolute path to an executable (binary.ts claudeBinRefusal). */
  bin: string
  /** What the child runs, from which the keeper builds its command line (args.ts). */
  child: KeptClaudeChild
  /** The child's folder. */
  cwd: string
  /** Folder checked in Orbit before starting this detached keeper. */
  cwdId?: string
  /** How often an idle detached child with background jobs running is checked again (the adapter's JOBS_CHECK_MS). */
  jobsCheckMs: number
}

/** The keeper's outside world; tests inject their own. */
export interface KeeperDeps {
  notify: Notify
  /** The session's background jobs still running; while there are any, an idle detached child is kept. */
  pendingJobs(sessionId: string): Promise<readonly unknown[]>
  /** No client attached this long after start (the Orbit that spawned the keeper died first): the detached rules apply. */
  firstClientMs: number
  exit(code: number): void
  log(message: string): void
}

/**
 * Substrings without which a line cannot be one the keeper tracks, so other lines skip JSON.parse. Child stdout: an
 * init or a result (busy), a can_use_tool request or its cancel (open requests). Client input: a user message (busy),
 * a control_response (a request answered).
 */
const TRACKED_OUT = ['"init"', '"result"', 'control_request', 'control_cancel_request']
const TRACKED_IN = ['"user"', 'control_response']

/** How long a new keeper waits for the Orbit that spawned it before acting as detached. */
export const FIRST_CLIENT_MS = 30_000
/**
 * How long a keeper whose child exited waits without socket progress for its client to close the connection
 * (its last acks arrive before that) before exiting anyway.
 */
const EXIT_FLUSH_MS = 2000
/** Acked lines buffer.jsonl may hold before an ack rewrites it with only the unacked ones. */
const COMPACT_AFTER = 256

const log = (message: string): void => console.error(`[keeper ${new Date().toISOString()}] ${message}`)

function defaultDeps(): KeeperDeps {
  return {
    notify: keeperNotices(log),
    pendingJobs: (sessionId) => pendingClaudeJobs(sessionId),
    firstClientMs: FIRST_CLIENT_MS,
    exit: (code) => process.exit(code),
    log,
  }
}

/** Starts keeping one Claude child: resolves once the socket listens and the child is spawned. */
export async function startClaudeKeeper(cfg: ClaudeKeeperConfig, deps: Partial<KeeperDeps> = {}): Promise<void> {
  await new ClaudeKeeper(cfg, { ...defaultDeps(), ...deps }).start()
}

class ClaudeKeeper {
  private readonly dir: string
  private readonly sock: string
  private server: Server | null = null
  private child: ChildProcessWithoutNullStreams | null = null
  private client: { socket: Socket; send: ReturnType<typeof keeperWriter> } | null = null
  /** The last line number given out, and the highest a client acked. */
  private n = 0
  private acked = 0
  /** A result sent as the client detached may never have been handled by Orbit. */
  private outcome?: { n: number; failed: boolean }
  private readonly unacked: KeptLine[] = []
  /** buffer.jsonl, open for appending; null once the keeper is done with it. */
  private bufferFd: number | null = null
  /** How many lines buffer.jsonl holds, acked ones included. */
  private inBuffer = 0
  /** can_use_tool requests with no control_response written to the child yet, by request id. */
  private readonly open = new Map<string, { entry: KeptLine; notice: WorkNoticeKey }>()
  private readonly notified = new Set<string>()
  private busy = false
  private exited: KeeperExit | null = null
  private jobsTimer: NodeJS.Timeout | null = null
  private firstClientTimer: NodeJS.Timeout | null = null
  private checkingJobs = false

  /** The child's command line, built here from the config's typed fields. */
  private readonly args: string[]

  constructor(
    private readonly cfg: ClaudeKeeperConfig,
    private readonly deps: KeeperDeps,
  ) {
    this.dir = keeperDir(cfg.runId, cfg.gen)
    this.sock = keeperSocket(cfg.runId, cfg.gen)
    const refused = claudeBinRefusal(cfg.bin)
    if (refused) throw new Error(refused)
    this.args = keptClaudeArgs(cfg)
  }

  async start(): Promise<void> {
    const taken = () => new Error(`a keeper already runs run ${this.cfg.runId} generation ${this.cfg.gen}`)
    if (await answering(this.sock)) throw taken()
    // The generation's folder is this keeper's alone (the spawner may have made it, for child.json and keeper.log).
    ensurePrivateDir(this.dir)
    this.bufferFd = openSync(this.file(KEEPER_FILES.buffer), 'a', 0o600)
    const server = await listenUnixSocket(this.sock, (socket) => this.accept(socket), (err) => this.deps.log(`socket: ${errorMessage(err)}`))
    if (!server) {
      this.closeBuffer()
      throw taken()
    }
    this.server = server
    try {
      if (this.cfg.cwdId && directoryKey(statSync(this.cfg.cwd, { bigint: true })) !== this.cfg.cwdId) {
        throw new Error('The project folder changed during launch.')
      }
      this.spawnChild()
    } catch (error) {
      server.close()
      this.closeBuffer()
      throw error
    }
    this.firstClientTimer = setTimeout(() => {
      this.firstClientTimer = null
      if (this.exited) return
      this.deps.log(`no client attached within ${this.deps.firstClientMs}ms; acting as detached`)
      this.detached()
    }, this.deps.firstClientMs)
  }

  private file(name: string): string {
    return join(this.dir, name)
  }

  private spawnChild(): void {
    const child = spawn(this.cfg.bin, this.args, { cwd: this.cfg.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    this.child = child
    // Writes after the child died surface through 'close', not as stream errors.
    child.stdin.on('error', () => {})
    child.on('error', (err) => {
      this.onStderr(`claude at ${this.cfg.bin} failed: ${err.message}\n`)
      if (child.pid === undefined) this.finish(null, null)
    })
    // 'close' fires after stdout ended, so every line is handled before the exit.
    child.on('close', (code, signal) => this.finish(code, signal))
    readLines(child.stdout, (line) => this.onLine(line))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (text: string) => this.onStderr(text))
    const meta: KeeperMeta = {
      keeperPid: process.pid,
      childPid: child.pid ?? null,
      runId: this.cfg.runId,
      sessionId: this.cfg.sessionId,
      startedAt: new Date().toISOString(),
      protocol: KEEPER_PROTOCOL,
    }
    this.guard('writing meta.json', () => writeFileAtomicSync(this.file(KEEPER_FILES.meta), JSON.stringify(meta), 0o600))
  }

  /**
   * Runs one step of the keeper's work, logging instead of throwing: nothing a client sends or a file write meets
   * (a removed folder, a full disk) may end the keeper while its child lives.
   */
  private guard(what: string, fn: () => void): void {
    try {
      fn()
    } catch (err) {
      try {
        this.deps.log(`${what} failed: ${errorMessage(err)}`)
      } catch {
        // a log that cannot be written is no reason to stop either
      }
    }
  }

  private onLine(line: string): void {
    if (!line.trim() || this.exited) return
    const entry: KeptLine = { n: ++this.n, line, at: Date.now() }
    this.unacked.push(entry)
    // A line buffer.jsonl could not take is still kept in memory, and replayed to the next client of this keeper.
    if (this.bufferFd !== null) {
      this.guard('writing buffer.jsonl', () => {
        writeSync(this.bufferFd!, bufferLine(entry))
        this.inBuffer++
      })
    }
    // Most lines are streamed text, which says nothing the keeper tracks: only a line that may is parsed.
    const m = TRACKED_OUT.some((s) => line.includes(s)) ? parseJsonObject<Record<string, unknown>>(line) : null
    const type = m?.['type']
    if (type === 'system' && m?.['subtype'] === 'init') this.busy = true
    else if (type === 'result') {
      if (this.busy && typeof m?.['is_error'] === 'boolean') this.outcome = { n: entry.n, failed: m['is_error'] }
      this.busy = false
      this.open.clear() // Claude can finish without cancelling each outstanding request.
    } else if (type === 'control_request' && isRecord(m?.['request']) && m['request']['subtype'] === 'can_use_tool') {
      if (typeof m['request_id'] === 'string') this.open.set(m['request_id'], {
        entry,
        notice: m['request']['tool_name'] === 'AskUserQuestion' ? 'notices.blocked' : 'notices.approval',
      })
    } else if (type === 'control_cancel_request' && typeof m?.['request_id'] === 'string') this.open.delete(m['request_id'])
    if (this.client) return this.client.send({ t: 'out', ...entry })
    this.notifyOpen()
    if (type === 'result') {
      this.notifyOutcome()
      void this.endIfIdle()
    }
  }

  private onStderr(text: string): void {
    this.guard('writing stderr.log', () => appendFileSync(this.file(KEEPER_FILES.stderr), text, { mode: 0o600 }))
    if (this.client) this.client.send({ t: 'err', text })
  }

  private accept(socket: Socket): void {
    // 'close' follows an error.
    socket.on('error', () => {})
    // One client at a time. The single-instance lock covers only the real data root; Orbits on a shared ORBIT_HOME take
    // none, so a second one must not take a live client's keeper.
    if (this.client) {
      socket.end(envelopeLines([{ t: 'refused', reason: `another client is attached to run ${this.cfg.runId}` }]))
      return
    }
    if (this.firstClientTimer) clearTimeout(this.firstClientTimer)
    this.firstClientTimer = null
    this.clearJobsTimer()
    const hello: KeeperHello = {
      t: 'hello',
      protocol: KEEPER_PROTOCOL,
      childPid: this.child?.pid ?? null,
      busy: this.busy,
      exited: this.exited,
      // A child that exited waits on nothing.
      open: this.exited ? [] : [...this.open.keys()],
      keptThrough: this.n,
      guardedAnswers: true,
    }
    const sources = this.child ? [socket, this.child.stdout, this.child.stderr] : [socket]
    const send = keeperWriter(socket, hello, this.replay(this.n), sources)
    this.client = { socket, send }
    if (this.exited) {
      send({ t: 'exit', code: this.exited.code, signal: this.exited.signal })
      return
    }
    socket.on('data', lineSplitter((line) => this.onClientLine(line)))
    socket.on('close', () => {
      if (this.client?.socket !== socket) return
      this.client = null
      this.notifyOutcome()
      // What the next reader of buffer.jsonl needs is only the unacked lines. Once the child exited, the client that
      // took the exit removes the folder.
      if (!this.exited && this.inBuffer > this.unacked.length) this.guard('compacting buffer.jsonl', () => this.compactBuffer())
      if (!this.exited) this.detached()
    })
  }

  private *replay(through: number): Generator<KeptLine> {
    // Acked requests still open come first. Read the rest by sequence, since acks trim the front.
    yield* [...this.open.values()].map(({ entry }) => entry).filter((l) => l.n <= this.acked).sort((a, b) => a.n - b.n)
    for (let n = this.acked + 1; n <= through; n++) {
      const line = this.unacked[n - this.acked - 1]
      if (line) yield line
    }
  }

  private onClientLine(line: string): void {
    const msg = parseClientMessage(line)
    if (!msg) return this.deps.log(`ignored a client line that is not a valid envelope (${line.length} bytes)`)
    this.guard(`handling a client '${msg.t}'`, () => this.onClientMessage(msg))
  }

  private onClientMessage(msg: ClientMessage): void {
    switch (msg.t) {
      case 'in': {
        const m = parseJsonObject<unknown>(msg.line)
        const refused = rawInputRefusal(msg.line, m, (id) => this.open.has(id))
        if (refused) return this.deps.log(`dropped a client input line (${msg.line.length} bytes): ${refused}`)
        return this.toChild(msg.line, m)
      }
      case 'answer': {
        // A cancellation and replacement can reach the keeper while Orbit is
        // answering an earlier occurrence with the very same provider id.
        const m = parseJsonObject<unknown>(msg.line)
        const id = answerOf(m)?.id
        const stdin = this.child?.stdin
        const sent = !!id && this.open.get(id)?.entry.n === msg.n && !!stdin && !stdin.destroyed && !stdin.writableEnded
        if (sent) this.toChild(msg.line, m)
        if (this.client) this.client.send({ t: 'answered', n: msg.n, sent })
        return
      }
      case 'end':
        this.child?.stdin.end()
        return
      case 'kill':
        this.child?.kill(msg.signal)
        return
      case 'ack':
        return this.ack(msg.n)
    }
  }

  /** Writes `line` to the child and notes what it does to the keeper's state; `m` is the line parsed, when it was. */
  private toChild(line: string, m: unknown = TRACKED_IN.some((s) => line.includes(s)) ? parseJsonObject<unknown>(line) : null): void {
    const stdin = this.child?.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) return
    stdin.write(`${line}\n`)
    if (isRecord(m) && m['type'] === 'user') this.busy = true
    else {
      const answered = answerOf(m)
      if (answered) this.open.delete(answered.id)
    }
  }

  private ack(n: number): void {
    if (!Number.isInteger(n) || n <= this.acked) return
    this.acked = Math.min(n, this.n)
    const kept = this.unacked.findIndex((l) => l.n > this.acked)
    const dropped = kept === -1 ? this.unacked.length : kept
    if (dropped === 0) return
    this.unacked.splice(0, dropped)
    const fd = this.bufferFd
    if (fd === null) return
    // buffer.jsonl is emptied when nothing is left unacked, rewritten once acked lines pile up, and marked otherwise.
    if (this.unacked.length === 0) {
      ftruncateSync(fd, 0)
      this.inBuffer = 0
    } else if (!this.exited && this.inBuffer - this.unacked.length >= COMPACT_AFTER) {
      this.compactBuffer()
    } else {
      writeSync(fd, ackMark(this.acked))
    }
  }

  /** Rewrites buffer.jsonl with only the unacked lines, atomically, and appends to the new file from then on. */
  private compactBuffer(): void {
    if (this.bufferFd === null) return
    const path = this.file(KEEPER_FILES.buffer)
    writeFileAtomicSync(path, this.unacked.map(bufferLine).join(''), 0o600)
    closeSync(this.bufferFd)
    this.bufferFd = openSync(path, 'a', 0o600)
    this.inBuffer = this.unacked.length
  }

  private closeBuffer(): void {
    if (this.bufferFd !== null) closeSync(this.bufferFd)
    this.bufferFd = null
  }

  /** No client now: say so for any open request, and end an idle child. */
  private detached(): void {
    this.notifyOpen()
    void this.endIfIdle()
  }

  /** One notification per request that needs Chad while no client is attached. The log names the run, not its title. */
  private notifyOpen(): void {
    for (const [id, { notice }] of this.open) {
      if (this.notified.has(id)) continue
      this.notified.add(id)
      this.deps.log(`notifying: run ${this.cfg.runId} needs you (request ${id})`)
      this.deps.notify('Orbit', `${this.cfg.title} needs you`, notice)
    }
  }

  /** Acknowledged lines belong to the app, including alerts it flushes during quit. */
  private notifyOutcome(): void {
    const result = this.outcome
    this.outcome = undefined
    if (!result || result.n <= this.acked || this.busy) return
    if (result.failed) this.notifyFailure()
    else this.deps.notify('Orbit', `${this.cfg.title} · Turn finished`, 'notices.finished')
  }

  private notifyFailure(): void {
    this.deps.notify('Orbit', `${this.cfg.title} failed`, 'notices.blocked')
  }

  private idleDetached(): boolean {
    return !this.client && !this.busy && this.open.size === 0 && !this.exited && this.child !== null
  }

  /**
   * With no client and no turn running, nothing can send to the child until Orbit opens again, and a lingering child
   * would collide with a `--resume` in a terminal: its stdin ends at once, unless background jobs still run (ending
   * the child ends them), in which case it is checked again every jobsCheckMs.
   */
  private async endIfIdle(): Promise<void> {
    if (this.checkingJobs) return
    this.clearJobsTimer()
    if (!this.idleDetached()) return
    this.checkingJobs = true
    let jobs: readonly unknown[]
    try {
      jobs = await this.deps.pendingJobs(this.cfg.sessionId)
    } catch (err) {
      this.deps.log(`reading background jobs failed; ending the idle child: ${errorMessage(err)}`)
      jobs = []
    } finally {
      this.checkingJobs = false
    }
    if (!this.idleDetached()) return
    if (jobs.length > 0) {
      this.jobsTimer = setTimeout(() => void this.endIfIdle(), this.cfg.jobsCheckMs)
      return
    }
    this.deps.log('idle with no client and no background jobs; ending the child')
    this.child?.stdin.end()
  }

  private clearJobsTimer(): void {
    if (this.jobsTimer) clearTimeout(this.jobsTimer)
    this.jobsTimer = null
  }

  /** The child is gone: record how, tell the client if one is attached, and exit. The folder stays for Orbit. */
  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return
    const exited: KeeperExit = { code, signal, at: new Date().toISOString() }
    this.exited = exited
    this.guard('writing exit.json', () => writeFileAtomicSync(this.file(KEEPER_FILES.exit), JSON.stringify(exited), 0o600))
    this.clearJobsTimer()
    if (this.firstClientTimer) clearTimeout(this.firstClientTimer)
    this.server?.close()
    this.guard('removing the socket', () => rmSync(this.sock, { force: true }))
    this.deps.log(`child exited (${signal ? `signal ${signal}` : `code ${code}`})`)
    const client = this.client
    if (!client) {
      if (this.busy && signal === null && code !== 0) this.notifyFailure()
      this.closeBuffer()
      return this.deps.exit(0)
    }
    let done = false
    // The client's acks keep reaching buffer.jsonl until it closes the connection: 'close' comes once both sides ended,
    // after every byte it sent was read. A client that never closes is not waited on past EXIT_FLUSH_MS.
    const exit = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      client.socket.off('drain', progress)
      client.socket.off('finish', progress)
      this.closeBuffer()
      this.deps.exit(0)
    }
    // A stalled replay may never reach finish. Allow a slow reader to keep draining it.
    const timer = setTimeout(exit, EXIT_FLUSH_MS)
    const progress = () => timer.refresh()
    client.socket.on('drain', progress)
    client.socket.once('finish', progress)
    client.socket.once('close', exit)
    client.send({ t: 'exit', code, signal })
  }
}

const SIGNALS = new Set(Object.keys(constants.signals))

/** The control request a line (parsed) answers: its id and the answer's subtype, or null when it answers none. */
function answerOf(m: unknown): { id: string; subtype: unknown } | null {
  if (!isRecord(m) || m['type'] !== 'control_response' || !isRecord(m['response'])) return null
  const id = m['response']['request_id']
  return typeof id === 'string' ? { id, subtype: m['response']['subtype'] } : null
}

/**
 * Why a client's raw input line ('in') is not passed to the child, or null when it is. Orbit writes the child's stdin
 * one JSON object per line: a user message, a control request of its own (initialize, interrupt, a model or permission
 * mode change, an MCP call), or an error answer to a control request it does not handle, which is never a permission
 * request. An answer to a permission request (can_use_tool) goes only through 'answer', which passes it on only while
 * that request is the one still open; so 'in' drops every control_response except an error answer to a request that
 * is not an open permission request (`permissionOpen`). A line holding a line break (the child would read it as two
 * lines, one of them able to be such an answer) or that is not one JSON object is dropped too: Orbit never sends one.
 * `m` is `line` parsed.
 */
export function rawInputRefusal(line: string, m: unknown, permissionOpen: (requestId: string) => boolean): string | null {
  if (/[\r\n]/.test(line)) return 'it holds a line break'
  if (!isRecord(m)) return 'it is not one JSON object'
  if (m['type'] !== 'control_response') return null
  const answered = answerOf(m)
  if (answered?.subtype !== 'error') return 'it answers a request, which only an answer may'
  return permissionOpen(answered.id) ? 'it answers a permission request, which only an answer may' : null
}

/** A client line as an envelope the keeper can act on, or null: every field checked, so a bad one is ignored, not thrown. */
export function parseClientMessage(line: string): ClientMessage | null {
  const m = parseJsonObject<Record<string, unknown>>(line)
  switch (m?.['t']) {
    case 'answer':
      return typeof m.line === 'string' && !m.line.includes('\n') && Number.isSafeInteger(m.n)
        ? { t: 'answer', n: m.n as number, line: m.line } : null
    case 'in':
      return typeof m['line'] === 'string' ? { t: 'in', line: m['line'] } : null
    case 'end':
      return { t: 'end' }
    case 'kill':
      return typeof m['signal'] === 'string' && SIGNALS.has(m['signal']) ? { t: 'kill', signal: m['signal'] as NodeJS.Signals } : null
    case 'ack':
      return Number.isSafeInteger(m['n']) ? { t: 'ack', n: m['n'] as number } : null
    default:
      return null
  }
}

/** The kept child's command line: the adapter's own builder, on the config's typed fields and this process's env. */
export function keptClaudeArgs(cfg: ClaudeKeeperConfig): string[] {
  const { resume, skillsDir, ...run } = cfg.child
  return buildClaudeArgs({ ...run, runId: cfg.runId, folder: cfg.cwd, nativeRef: cfg.sessionId }, { resume, ...(skillsDir !== undefined ? { skillsDir } : {}) })
}

const CONFIG_FIELDS = new Set(['runId', 'gen', 'sessionId', 'title', 'bin', 'cwd', 'cwdId', 'jobsCheckMs', 'child'])

/**
 * Why `c` is not a config a claude keeper runs, or null when it is: a run id and generation, a title, an absolute cwd, a
 * positive jobsCheckMs, the claude CLI (binary.ts claudeBinRefusal) and a valid child of its session (args.ts
 * keptChildRefusal), with no other field. spawnKept checks the config it sends by this same rule, so a run the keeper
 * would refuse fails in Orbit, before a keeper starts.
 */
export function claudeConfigRefusal(c: unknown): string | null {
  if (!isRecord(c)) return 'the claude keeper config is not a JSON object'
  const extra = Object.keys(c).find((k) => !CONFIG_FIELDS.has(k))
  if (extra !== undefined) return `the claude keeper config has no field ${JSON.stringify(extra)}`
  const { runId, gen, title, cwd, jobsCheckMs, bin } = c
  if (typeof runId !== 'string' || !isRunId(runId) || typeof gen !== 'string' || !isKeeperGen(gen)) return 'the claude keeper config needs a run id and a generation'
  if (typeof title !== 'string') return 'the claude keeper config needs a title'
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return 'the claude keeper config needs an absolute cwd'
  if (c['cwdId'] !== undefined && (typeof c['cwdId'] !== 'string' || !/^\d+:\d+:-?\d+$/.test(c['cwdId']))) return 'invalid keeper folder identity'
  if (typeof jobsCheckMs !== 'number' || !(jobsCheckMs > 0)) return 'the claude keeper config needs a positive jobsCheckMs'
  if (typeof bin !== 'string') return 'the claude keeper config needs the claude CLI'
  return claudeBinRefusal(bin) ?? keptChildRefusal(c['sessionId'], c['child'])
}

/**
 * A claude keeper's config, as it came on stdin (`text`), for the keeper started with `folder` on its command line
 * (mode.ts KeeperInvocation): valid (claudeConfigRefusal), and for the run and generation whose folder that is. Throws
 * with the reason otherwise.
 */
export function parseClaudeConfig(text: string, folder: string | undefined): ClaudeKeeperConfig {
  const c = parseJsonObject<Record<string, unknown>>(text)
  const refused = claudeConfigRefusal(c)
  if (refused) throw new Error(refused)
  const cfg = c as unknown as ClaudeKeeperConfig
  const dir = keeperDir(cfg.runId, cfg.gen)
  if (!folder || resolve(folder) !== dir) throw new Error(`the config is for ${dir}, not the keeper folder it was started with (${folder ?? 'none'})`)
  return cfg
}

/**
 * Runs the keeper a command line asked for (keeperInvocation) until it ends, then `exit`s with its code: Orbit's main
 * entry in keeper mode passes Electron's exit, a keeper run from source (tests) Node's. First of all it checks that
 * Orbit started it (`launcher`, mode.ts keeperLauncher), and exits 1 with the reason logged when not; then it reads its
 * config from `input` (its stdin, trust.ts readPipedConfig), the only place it takes one from. Each kind then tells
 * Orbit it passed: a claude keeper by its socket's hello, the Codex watcher by its record (recordCodexWatcher). An error no handler
 * caught is logged, and the keeper goes on holding its child's pipes.
 */
export function runKeeper(
  { mode, folder }: KeeperInvocation,
  launcher: KeeperLauncher,
  exit: (code: number) => void,
  parent?: ParentProcess,
  input: Readable = process.stdin,
): void {
  process.on('uncaughtException', (err) => log(`uncaught: ${errorMessage(err)}`))
  const started = async (): Promise<void> => {
    const refused = await launcherRefusal(launcher, parent)
    if (refused) throw new Error(`refused to run: ${refused}`)
    switch (mode as KeeperMode) {
      case 'claude':
        return startClaudeKeeper(parseClaudeConfig(await readPipedConfig(input), folder), { exit })
      case 'codex-watch': {
        const cfg = parseCodexWatchConfig(await readPipedConfig(input))
        // Its record is its word to Orbit that it passed its check (watcher.ts startCodexWatcher).
        await recordCodexWatcher()
        return startCodexWatch(cfg, { notify: keeperNotices(log), exit, log })
      }
      default:
        throw new Error(`unknown keeper mode ${JSON.stringify(mode)}`)
    }
  }
  // A throw before the first await (a bad config) rejects too.
  Promise.resolve()
    .then(started)
    .catch((err: unknown) => {
      log(`failed: ${errorMessage(err)}`)
      exit(1)
    })
}

/** Whether this module is the process's entry script, as opposed to imported (by Orbit's main entry, or tests). */
function isEntry(): boolean {
  const script = process.argv[1]
  if (!script) return false
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

// Run from its TypeScript source under Node (client.ts sourceKeeperLaunch), as tests and live suites do.
if (isEntry()) {
  const keeper = keeperInvocation(process.argv.slice(2))
  if (keeper) runKeeper(keeper, keeperLauncher(process.execPath, false), (code) => process.exit(code))
  else {
    log(`started without ${KEEPER_FLAG}`)
    process.exit(1)
  }
}
