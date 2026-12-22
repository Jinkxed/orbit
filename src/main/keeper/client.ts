/**
 * Orbit's side of a run keeper (keeper.ts): start one, attach to a live one, or read what a dead one left. A kept
 * child is a ChildLike, so an adapter drives it as it drives a child it spawned itself.
 */
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, rmdirSync, rmSync, statSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { join, resolve } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { commandLineMatches, spawnDetached } from '../detached'
import { errorMessage } from '../../shared/errors'
import { isMissing } from '../fsErrors'
import { ensurePrivateDir, writeFileAtomicSync } from '../fsAtomic'
import { parseJsonObject, readJsonObjectSync } from '../jsonl'
import { lineSplitter } from '../lines'
import { directoryKey, orbitHome } from '../paths'
import { type ChildLike, readLastLines } from '../providers/common'
import { sleep } from '../timeout'
import { answering } from '../unixSocket'
import { isKeptClaudeChild, type KeptClaudeChild } from '../providers/claude/args'
import { claudeConfigRefusal, type ClaudeKeeperConfig } from './keeper'
import { keeperArgs, type KeeperLaunch } from './mode'
import { clipTitle } from './notify'
import { keeperInput } from './trust'
import {
  isKeeperGen,
  isRunId,
  KEEPER_FILES,
  KEEPER_PROTOCOL,
  keeperDir,
  keeperSocket,
  keepersRoot,
  newKeeperGen,
  keptLine,
  parseKeeperBuffer,
  runKeepersDir,
  envelopeLines,
  type ClientMessage,
  type KeeperExit,
  type KeeperHello,
  type KeeperMessage,
  type KeeperMeta,
  type KeptLine,
} from './protocol'

const CONNECT_RETRY_MS = 25
/**
 * How long detach waits, by default, for a kept child's connection and its queued writes to reach the keeper. A quit
 * gives its own, its deadline (the Claude adapter's dispose).
 */
export const DETACH_WAIT_MS = 2000

/** How this process starts keepers, once Orbit's main entry set it (setKeeperLaunch). */
let orbitLaunch: KeeperLaunch | null = null

/** Sets how keepers start: Orbit's app sets its own binary in keeper mode (mode.ts orbitKeeperLaunch) at startup. */
export function setKeeperLaunch(launch: KeeperLaunch): void {
  orbitLaunch = launch
}

/** How keepers start: as Orbit set it, or, in a process that set none (tests, live suites), from source. */
export function defaultKeeperLaunch(): KeeperLaunch {
  return orbitLaunch ?? sourceKeeperLaunch()
}

/**
 * The keeper's TypeScript source under Node, as the scripts run (scripts/ts-resolve.mjs), for tests and live suites,
 * which import this module from src/main/keeper. Throws when the source is not beside this module (a built Orbit that
 * never set its launch).
 */
export function sourceKeeperLaunch(): KeeperLaunch {
  const source = join(__dirname, 'keeper.ts')
  const resolver = resolve(__dirname, '../../../scripts/ts-resolve.mjs')
  if (existsSync(source) && existsSync(resolver)) {
    return { command: process.execPath, args: ['--experimental-transform-types', '--no-warnings', '--import', resolver, source] }
  }
  throw new Error(`Orbit set no keeper launch, and the keeper's source is not at ${source}`)
}

export interface SpawnKeptOptions extends Omit<ClaudeKeeperConfig, 'gen'> {
  /** The child's environment (the keeper passes its own on). Default: this process's. */
  env?: NodeJS.ProcessEnv
  /** Tests run the keeper from its source. */
  launch?: KeeperLaunch
}

/**
 * Starts a keeper of a new generation for one Claude child, detached and from /, and returns the kept child at once:
 * what is written to it waits until the keeper answers. Its config goes on the keeper's stdin (detached.ts
 * spawnDetached `input`), so nothing about the run (its title, cut to clipTitle's length) is on a command line or in a
 * file, and no other process can change it before the keeper reads it. The config is checked first by the keeper's own
 * rules (keeper.ts claudeConfigRefusal, and its size, trust.ts keeperInput), so a run the keeper would refuse throws
 * here, before anything starts. A keeper that fails to start, or exits before it answers, surfaces as the child's
 * 'error'; one that runs is waited for however long its start takes (spawnConfirmed). A kill before Orbit reached it
 * stops the keeper itself (KeptChild.kill).
 */
export function spawnKept(opts: SpawnKeptOptions): KeptChild {
  const { env = process.env, launch = defaultKeeperLaunch(), ...rest } = opts
  const cfg: ClaudeKeeperConfig = { ...rest, title: clipTitle(rest.title), gen: newKeeperGen() }
  const refused = claudeConfigRefusal(cfg)
  if (refused) throw new Error(refused)
  cfg.cwdId = directoryKey(statSync(cfg.cwd, { bigint: true }))
  const input = keeperInput(cfg)
  const dir = keeperDir(cfg.runId, cfg.gen)
  const sock = keeperSocket(cfg.runId, cfg.gen)
  // The keeper's folder and the two above it only this user can reach: its socket, buffer and logs go there.
  for (const d of [keepersRoot(), runKeepersDir(cfg.runId), dir]) ensurePrivateDir(d)
  // What the child runs as, for Orbit's own reads later (readKeptChild); the keeper never reads it.
  writeFileAtomicSync(join(dir, KEEPER_FILES.child), JSON.stringify(cfg.child), 0o600)
  const { keeper, confirmed } = spawnConfirmed({
    launch,
    args: keeperArgs(launch, 'claude', dir),
    logPath: join(dir, KEEPER_FILES.log),
    env,
    input,
    name: `the keeper of run ${cfg.runId}`,
    before: 'Orbit connected',
    probe: () =>
      connectOnce(sock).catch((err: unknown) => {
        if (notListening(err)) return null
        throw err
      }),
    everyMs: CONNECT_RETRY_MS,
  })
  // Registered as it spawns, so no exit is missed; a keeper that never started has only its 'error'.
  const gone = new Promise<void>((resolve) => {
    keeper.once('exit', () => resolve())
    keeper.once('error', () => keeper.pid === undefined && resolve())
  })
  const stopKeeper = (signal: NodeJS.Signals = 'SIGTERM'): Promise<void> => {
    if (keeper.exitCode === null && keeper.signalCode === null) keeper.kill(signal)
    return gone
  }
  const child = new KeptChild(cfg.runId, cfg.gen, () => confirmed, stopKeeper)
  child.ready.catch((err: unknown) => {
    void stopKeeper()
    // A kill before it was reached (a Stop) is Orbit's own doing, not the keeper's failure.
    if (!child.endedByKill) child.surfaceError(err instanceof Error ? err : new Error(String(err)))
  })
  return child
}

export interface SpawnConfirmedOptions<T> {
  launch: KeeperLaunch
  /** Its arguments (mode.ts keeperArgs). */
  args: string[]
  logPath: string
  /** Its environment, ORBIT_HOME set to this process's. */
  env: NodeJS.ProcessEnv
  /** Its config, as its stdin (trust.ts keeperInput). */
  input: string
  /** What it is, and what it ends before when it exits too soon, for the errors. */
  name: string
  before: string
  /**
   * Its answer once it confirmed it runs (a connection to its socket, its record); null while it has not yet. A throw is
   * a failure to look, never a not yet: the wait rejects with it.
   */
  probe: (keeper: ChildProcess) => Promise<T | null>
  /** How soon its probe looks again at first; each wait after doubles, up to PROBE_BACKOFF_MS. */
  everyMs: number
}

/**
 * The longest spawnConfirmed waits between looks. A keeper's start has no time limit and can wait many seconds behind an
 * endpoint-security agent, so the looks slow down rather than run at their first pace for as long as it is held; its
 * exit or failure to start still ends the wait at once.
 */
const PROBE_BACKOFF_MS = 100

/**
 * Starts a keeper, detached and from /, with its config on its stdin, and returns its process with `confirmed`: its
 * probe's first answer, looked for every `everyMs` at first and then less often (PROBE_BACKOFF_MS), and once more as
 * soon as the keeper exits or fails to start (then rejecting with why, its log named, when that look finds none). A
 * probe that throws rejects it with that error at once.
 * No clock ends the wait: an endpoint-security agent can hold the keeper's exec for many seconds (17.6 s measured on
 * Chad's Mac), so a keeper is waited for while it runs, and a caller that must end sooner (a quit, a Stop) ends it.
 */
export function spawnConfirmed<T>(opts: SpawnConfirmedOptions<T>): { keeper: ChildProcess; confirmed: Promise<T> } {
  const { launch, args, logPath, env, input, name, before, probe, everyMs } = opts
  const keeper = spawnDetached(launch.command, args, { logPath, env: { ...env, ORBIT_HOME: orbitHome() }, input })
  let gone: string | null = null
  let ended = () => {}
  const exited = new Promise<void>((r) => (ended = r))
  keeper.on('error', (err) => {
    gone ??= `${name} failed to start: ${err.message}`
    ended()
  })
  keeper.on('exit', (code, signal) => {
    gone ??= `${name} exited (${signal ? `signal ${signal}` : `code ${code}`}) before ${before}; see ${logPath}`
    ended()
  })
  const confirmed = (async (): Promise<T> => {
    let wait = everyMs
    for (;;) {
      // Read before the look, so a keeper that exits during it is looked for once more after.
      const why = gone
      const answer = await probe(keeper)
      if (answer !== null) return answer
      if (why !== null) throw new Error(why)
      await Promise.race([sleep(wait), exited])
      wait = Math.min(wait * 2, Math.max(everyMs, PROBE_BACKOFF_MS))
    }
  })()
  return { keeper, confirmed }
}

/**
 * Attaches to one keeper of a run. Rejects when it does not run, another client is attached, or it speaks another
 * protocol.
 */
export async function attachKept(runId: string, gen: string): Promise<KeptChild> {
  const sock = keeperSocket(runId, gen)
  const child = new KeptChild(runId, gen, () =>
    connectOnce(sock).catch((err: unknown) => {
      throw notListening(err) ? new Error(`no keeper runs run ${runId}`) : err
    }),
  )
  await child.ready
  return child
}

/**
 * The keeper answered but would not take this client: another client is attached, or it speaks another protocol. It
 * runs.
 */
export class KeeperRefusedError extends Error {
  override readonly name = 'KeeperRefusedError'
}

/** What a keeper left in its folder: lines no client acked, and how the child ended. */
export interface DeadKeeper {
  meta: KeeperMeta | null
  lines: KeptLine[]
  /** Null when the keeper died before its child did (or the child never exited). */
  exited: KeeperExit | null
  /** The last lines the child wrote to stderr, for a failure message. */
  stderrTail: string[]
}

/** Reads one keeper's folder; null when it is not there. A torn or malformed file reads as missing. */
export async function readDeadKeeper(runId: string, gen: string): Promise<DeadKeeper | null> {
  const dir = keeperDir(runId, gen)
  try {
    await stat(dir)
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
  const [meta, buffer, exit] = await Promise.all([KEEPER_FILES.meta, KEEPER_FILES.buffer, KEEPER_FILES.exit].map((name) => readKeeperFile(runId, gen, name)))
  return {
    meta: parseJsonObject<KeeperMeta>(meta),
    lines: parseKeeperBuffer(buffer ?? ''),
    exited: parseJsonObject<KeeperExit>(exit),
    stderrTail: readLastLines(join(dir, KEEPER_FILES.stderr)),
  }
}

/** One file of a keeper's folder; null when it is not there. */
async function readKeeperFile(runId: string, gen: string, name: string): Promise<string | null> {
  try {
    return await readFile(join(keeperDir(runId, gen), name), 'utf8')
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
}

/** What one keeper's child was started as (KEEPER_FILES.child); null when missing or not a child a keeper takes. */
export async function readKeptChild(runId: string, gen: string): Promise<KeptClaudeChild | null> {
  const child = parseJsonObject<Record<string, unknown>>(await readKeeperFile(runId, gen, KEEPER_FILES.child))
  return isKeptClaudeChild(child) ? child : null
}

/** One keeper's meta.json; null when it is missing, torn or malformed. */
export async function readKeeperMeta(runId: string, gen: string): Promise<KeeperMeta | null> {
  const meta = parseJsonObject<KeeperMeta>(await readKeeperFile(runId, gen, KEEPER_FILES.meta))
  return meta && Number.isSafeInteger(meta.keeperPid) ? meta : null
}

/** The runs with a keeper folder, live or dead. */
export async function listKeepers(): Promise<string[]> {
  try {
    const entries = await readdir(keepersRoot(), { withFileTypes: true })
    return entries.filter((e) => e.isDirectory() && isRunId(e.name)).map((e) => e.name).sort()
  } catch (err) {
    if (isMissing(err)) return []
    throw err
  }
}

/** The generations of a run's keepers with a folder, oldest first. */
export async function keeperGens(runId: string): Promise<string[]> {
  try {
    const entries = await readdir(runKeepersDir(runId), { withFileTypes: true })
    return entries.filter((e) => e.isDirectory() && isKeeperGen(e.name)).map((e) => e.name).sort()
  } catch (err) {
    if (isMissing(err)) return []
    throw err
  }
}

/**
 * Whether one keeper of a run still runs: its socket answers, or its meta's pid runs with a command line naming this
 * keeper's folder (mode.ts keeperArgs), so a pid the system has given to another process never counts and a
 * meta.json torn or not written yet never makes a live keeper read as gone.
 */
export async function keeperAlive(runId: string, gen: string): Promise<boolean> {
  if (await answering(keeperSocket(runId, gen))) return true
  const meta = await readKeeperMeta(runId, gen)
  return meta !== null && (await commandLineMatches(meta.keeperPid, join(runId, gen)))
}

/**
 * Removes one keeper's folder once that keeper is gone (keeperAlive), as removeKeeperGen does. True when it went; a
 * keeper still running, or still shutting down, is left alone.
 */
export async function discardKeeperGen(runId: string, gen: string, forget: (gen: string) => void): Promise<boolean> {
  if (await keeperAlive(runId, gen)) return false
  removeKeeperGen(runId, gen, forget)
  return true
}

/**
 * Removes one keeper's folder, known gone, then `forget(gen)`, which drops that generation's handled-line cursor (only
 * once its folder went, never alone: its lines would replay as new), then the run's folder if nothing is left in it.
 * Throws when it cannot.
 */
export function removeKeeperGen(runId: string, gen: string, forget: (gen: string) => void): void {
  rmSync(keeperDir(runId, gen), { recursive: true, force: true })
  // The folder is gone, so a cursor left behind names a generation that never comes back: logged, and the rest goes on.
  try {
    forget(gen)
  } catch (err) {
    console.warn(`[orbit] could not drop the handled-line cursor of keeper ${runId}/${gen}: ${errorMessage(err)}`)
  }
  removeRunKeepersDirIfEmpty(runId)
}

/**
 * Removes the folders of a run's keepers that nothing took back, each once its keeper is gone (discardKeeperGen). A
 * keeper still running is left alone: another Orbit may hold it, and with no client it ends by itself when its turn
 * does. True when the run's folder went.
 */
export async function discardKeeper(runId: string, forget: (gen: string) => void): Promise<boolean> {
  for (const gen of await keeperGens(runId)) await discardKeeperGen(runId, gen, forget)
  return removeRunKeepersDirIfEmpty(runId)
}

/** Removes a run's keepers folder when no generation (nor anything else) is left in it. True when it went or was gone. */
export function removeRunKeepersDirIfEmpty(runId: string): boolean {
  try {
    rmdirSync(runKeepersDir(runId))
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (isMissing(err)) return true
    if (code === 'ENOTEMPTY' || code === 'EEXIST') return false
    throw err
  }
}

/**
 * Why Orbit let go of a keeper for good (KEEPER_FILES.released): 'undelivered', it let go before the keeper took its
 * first writes; 'stopped', it stopped the child itself.
 */
export type KeeperRelease = 'undelivered' | 'stopped'

/** Records why Orbit let go of a keeper (KEEPER_FILES.released). Throws when its folder is gone. */
export function markReleased(runId: string, gen: string, reason: KeeperRelease, at = new Date()): void {
  writeFileAtomicSync(join(keeperDir(runId, gen), KEEPER_FILES.released), JSON.stringify({ reason, at: at.toISOString() }), 0o600)
}

/** Why Orbit let go of a keeper for good, or null when it did not (or the record is unreadable). */
export function releasedAs(runId: string, gen: string): KeeperRelease | null {
  const reason = readJsonObjectSync<{ reason?: unknown }>(join(keeperDir(runId, gen), KEEPER_FILES.released))?.reason
  return reason === 'undelivered' || reason === 'stopped' ? reason : null
}

/**
 * A child kept by a keeper, over the keeper's socket. stdin lines go to the child, its stdout and stderr come back,
 * 'close' fires when it exits, and kill sends the signal through the keeper. Each stdout line is emitted as
 * ('out', n, line, buffered, at), buffered when the keeper had it before this connection (deliver), `at` when the keeper
 * received it (epoch ms; undefined from a keeper that sends none), and written to `stdout` only while nothing listens for
 * 'out'; `ack(n)` lets the keeper drop every line up to n. `detach()` lets go without stopping the child: nothing the keeper sends after it is delivered, so a
 * line or an exit in flight stays the keeper's, for the next client. A kill before the keeper was reached ends the start
 * instead: nothing written ever goes to it, and the keeper this Orbit started (`stopKeeper`) is stopped.
 */
export class KeptChild extends EventEmitter implements ChildLike {
  readonly stdin: Writable
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  /** The child's pid, once the keeper said hello. */
  pid: number | undefined = undefined
  hello: KeeperHello | null = null
  /** Settles with the keeper's hello, or rejects when the keeper cannot be reached or refuses. */
  readonly ready: Promise<KeeperHello>
  private socket: Socket | null = null
  /** Messages written before the socket connected; null once it did. */
  private queued: ClientMessage[] | null = []
  /** Socket writes the keeper's side has not taken in yet (their callback has not come). */
  private outstanding = 0
  /**
   * Some message never reached the keeper: written after the connection closed, queued or still in the socket's
   * buffer when detach gave up, or failed on the socket.
   */
  private lost = false
  /** detach gave up waiting for the connection: one made later is closed unused. */
  private abandoned = false
  /** Rejects `ready` (a later call does nothing): a kill before the keeper was reached. */
  private rejectReady!: (err: Error) => void
  /** The keeper's stop, once a kill before it was reached began it; 'close' follows it once. */
  private ending: Promise<void> | null = null
  private detached: Promise<boolean> | null = null
  /**
   * Envelopes that came after hello, held until the next macrotask: a caller that awaited `ready` attaches its
   * listeners first, so no replayed line is emitted to nobody. Null once delivered.
   */
  private held: KeeperMessage[] | null = []
  private detaching = false
  private exited = false
  /**
   * The highest line acked, and whether that is not sent yet: it goes out once per event-loop turn, so a burst of handled
   * lines is one ack.
   */
  private ackedN = 0
  private ackPending = false
  private flushScheduled = false

  constructor(
    private readonly runId: string,
    /** The keeper's generation (protocol.ts keeperDir). */
    readonly gen: string,
    connectSocket: () => Promise<Socket>,
    /**
     * Stops the keeper process this Orbit started for the child (spawnKept), resolving once it is gone; absent for one
     * it attached to, which it does not own.
     */
    private readonly stopKeeper?: (signal?: NodeJS.Signals) => Promise<void>,
  ) {
    super()
    const split = lineSplitter((line) => this.send({ t: 'in', line }))
    this.stdin = new Writable({
      write: (chunk: Buffer | string, _encoding, cb) => {
        split(chunk)
        cb()
      },
      final: (cb) => {
        split.flush()
        this.send({ t: 'end' })
        cb()
      },
    })
    this.ready = new Promise<KeeperHello>((resolve, reject) => {
      this.rejectReady = reject
      connectSocket().then((socket) => this.connected(socket, resolve, reject), reject)
    })
  }

  /** Whether a kill before the keeper was reached ended its start (endStart). */
  get endedByKill(): boolean {
    return this.ending !== null
  }

  /** Whether the keeper was reached: connected, so what was written before went to it. */
  get reached(): boolean {
    return this.queued === null
  }

  /**
   * Whether everything written so far reached the keeper: connected, and every socket write taken in. 'delivered' is
   * emitted each time this becomes true after a write.
   */
  get delivered(): boolean {
    return this.reached && this.outstanding === 0 && !this.lost
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.exited) return false
    if (!this.reached) this.endStart(signal)
    else this.send({ t: 'kill', signal })
    return true
  }

  /**
   * A kill before the keeper was reached: a queued kill would go only once it answers, behind what was written, so the
   * start ends here. Nothing queued goes, a connection made later is closed unused, `ready` rejects, and the keeper
   * this Orbit started is stopped; 'close' comes once it is gone (at once for one it does not own).
   */
  private endStart(signal: NodeJS.Signals): void {
    if (this.queued?.length) this.lost = true
    this.queued = []
    this.abandoned = true
    this.rejectReady(new Error(`Orbit stopped the keeper of run ${this.runId} before it answered`))
    const stopped = this.stopKeeper?.(signal) ?? Promise.resolve()
    this.ending ??= stopped.then(() => this.onExit(null, signal))
  }

  /** Every stdout line up to n is handled; the keeper need not replay it. Sent once per event-loop turn. */
  ack(n: number): void {
    if (n <= this.ackedN) return
    this.ackedN = n
    this.ackPending = true
    this.scheduleFlush()
  }

  /**
   * Lets go of the keeper; the child keeps running. Waits, up to `timeoutMs`, for the connection (when it is still
   * being made) and for what was written to reach the keeper, then for the connection to close. Resolves true when
   * everything written reached the keeper, false when some of it never will: the connection came too late (it is then
   * closed unused, so nothing queued goes later either), a write was still in the socket's buffer at the deadline (a
   * large message to a stalled keeper), or the connection closed first.
   */
  detach(timeoutMs = DETACH_WAIT_MS): Promise<boolean> {
    this.flush()
    this.detaching = true
    this.detached ??= new Promise<boolean>((resolve) => {
      const settle = () => {
        clearTimeout(timer)
        if (this.queued?.length || this.outstanding > 0) this.lost = true
        resolve(!this.lost)
      }
      const timer = setTimeout(() => {
        if (this.queued?.length || this.outstanding > 0) this.lost = true
        this.abandoned = true
        this.socket?.destroy()
        settle()
      }, timeoutMs)
      const whenClosed = (socket: Socket) => {
        if (socket.destroyed) return settle()
        socket.once('close', settle)
        if (!socket.writableEnded) socket.end()
      }
      if (this.socket) return whenClosed(this.socket)
      // Connected once and closed since.
      if (this.reached) return settle()
      this.ready.then(
        () => (this.socket ? whenClosed(this.socket) : settle()),
        () => {
          if (this.queued?.length) this.lost = true
          settle()
        },
      )
    })
    return this.detached
  }

  /** Emits 'error' when someone listens; an unheard error is logged instead of thrown. */
  surfaceError(err: Error): void {
    if (this.listenerCount('error') > 0) this.emit('error', err)
    else console.warn(`[orbit] ${err.message}`)
  }

  private readonly answers = new Map<number, (sent: boolean) => void>()

  answerIfOpen(n: number, line: string): Promise<boolean> {
    if (!this.hello?.guardedAnswers || this.detaching || !this.socket?.writable || this.answers.has(n)) return Promise.resolve(false)
    return new Promise((resolve, reject) => {
      const socket = this.socket!
      const lost = () => {
        this.answers.delete(n)
        reject(new Error('Lost connection before the keeper confirmed the answer'))
      }
      socket.once('close', lost)
      this.answers.set(n, sent => {
        socket.off('close', lost)
        this.answers.delete(n)
        resolve(sent)
      })
      this.send({ t: 'answer', n, line })
    })
  }

  private send(...msgs: ClientMessage[]): void {
    if (msgs.length === 0) return
    if (this.queued) this.queued.push(...msgs)
    else if (this.socket && !this.socket.destroyed && !this.socket.writableEnded) this.write(this.socket, msgs)
    else this.lost = true
  }

  /** One socket write, counted until the keeper's side took it in (the write's callback). */
  private write(socket: Socket, msgs: readonly ClientMessage[]): void {
    if (msgs.length === 0) return
    this.outstanding++
    socket.write(envelopeLines(msgs), (err) => {
      this.outstanding--
      if (err) this.lost = true
      else if (this.delivered) this.emit('delivered')
    })
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return
    this.flushScheduled = true
    setImmediate(() => this.flush())
  }

  /** Sends the pending ack. */
  private flush(): void {
    this.flushScheduled = false
    if (!this.ackPending) return
    this.ackPending = false
    this.send({ t: 'ack', n: this.ackedN })
  }

  private connected(socket: Socket, resolve: (hello: KeeperHello) => void, reject: (err: Error) => void): void {
    if (this.abandoned) {
      socket.destroy()
      return reject(new Error(`Orbit let go of the keeper of run ${this.runId} before it answered`))
    }
    this.socket = socket
    // 'close' follows an error.
    socket.on('error', () => {})
    socket.on('data', lineSplitter((line) => this.onMessage(line, resolve, reject)))
    socket.on('close', () => this.onClose(reject))
    const queued = this.queued ?? []
    this.queued = null
    this.write(socket, queued)
    if (this.detaching) socket.end()
  }

  private onMessage(line: string, resolve: (hello: KeeperHello) => void, reject: (err: Error) => void): void {
    const msg = parseJsonObject<KeeperMessage>(line)
    if (!msg) return
    if (this.hello && this.held) {
      this.held.push(msg)
      return
    }
    switch (msg.t) {
      case 'hello':
        if (msg.protocol !== KEEPER_PROTOCOL) {
          reject(new KeeperRefusedError(`the keeper of run ${this.runId} speaks protocol ${msg.protocol}; this Orbit speaks ${KEEPER_PROTOCOL}`))
          this.detaching = true
          this.socket?.destroy()
          return
        }
        this.hello = msg
        this.pid = msg.childPid ?? undefined
        setImmediate(() => {
          const held = this.held ?? []
          this.held = null
          for (const m of held) this.deliver(m, true)
        })
        return resolve(msg)
      case 'refused':
        return reject(new KeeperRefusedError(msg.reason))
      default:
        this.deliver(msg)
    }
  }

  /**
   * Passes an envelope on. 'out' gets a third argument, `buffered`: the line was written before this connection (its
   * number is at or below the hello's keptThrough), however many socket reads its replay spans. A keeper an earlier
   * Orbit started sends no keptThrough; its buffered lines are then the ones that arrived with its hello (`held`), the
   * replay it sends right behind it, so a backlog never reads as live.
   */
  private deliver(msg: KeeperMessage, held = false): void {
    // Let go: what the keeper sends now is the next client's (it stays unacked in the keeper's buffer).
    if (this.detaching) return
    switch (msg.t) {
      case 'answered':
        this.answers.get(msg.n)?.(msg.sent)
        return
      case 'out':
        if (this.listenerCount('out') === 0) this.stdout.write(`${msg.line}\n`)
        else {
          const keptThrough = this.hello?.keptThrough
          this.emit('out', msg.n, msg.line, keptThrough === undefined ? held : msg.n <= keptThrough, keptLine(msg.n, msg.line, msg.at).at)
        }
        return
      case 'err':
        this.stderr.write(msg.text)
        return
      case 'exit':
        return this.onExit(msg.code, msg.signal)
    }
  }

  /** As a process's 'close': after the last stdout line was read. */
  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exited = true
    this.stdout.end()
    this.stderr.end()
    const close = () => this.emit('close', code, signal)
    if (this.stdout.readableFlowing) this.stdout.once('end', close)
    else setImmediate(close)
  }

  private onClose(reject: (err: Error) => void): void {
    this.socket = null
    // Held envelopes (an exit among them) are delivered first.
    if (this.hello && this.held) return void setImmediate(() => this.onClose(reject))
    if (this.exited || this.detaching) return
    if (!this.hello) return reject(new Error(`the keeper of run ${this.runId} closed the connection before saying hello`))
    this.surfaceError(new Error(`lost the keeper of run ${this.runId}`))
  }
}

function notListening(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return isMissing(err) || code === 'ECONNREFUSED'
}

function connectOnce(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    socket.once('connect', () => {
      socket.off('error', reject)
      resolve(socket)
    })
    socket.once('error', reject)
  })
}
