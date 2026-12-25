/**
 * Orbit's own Codex app-server: one `codex app-server --listen unix://$ORBIT_HOME/run/codex.sock` process, detached so
 * its turns outlive an Orbit quit, recorded in $ORBIT_HOME/codex-server.json. See the detached runs spec. Electron-free.
 */
import { type ChildProcess, execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { OPENROUTER_ENV_KEY } from '../../../shared/openrouter'
import { lstatSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, type Stats } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { commandLineMatches, processesMatching, spawnDetached, stopPid, unixSocketPaths } from '../../detached'
import { pidAlive } from '../../outside/liveness'
import { ensurePrivateDir, privateDirRefusal, writeFileAtomicSync } from '../../fsAtomic'
import { errorMessage } from '../../../shared/errors'
import { isMissing } from '../../fsErrors'
import { orbitHome, unixSocketPath } from '../../paths'
import { parseJsonObject, readTextSync } from '../../jsonl'
import { sleep, unlessAborted, withDeadline } from '../../timeout'
import { answering } from '../../unixSocket'
import { readLastLines, STDERR_TAIL } from '../common'
import { JsonRpcClient } from '../jsonrpc'
import { allPages } from './pages'
import type { InitializeParams } from './protocol/InitializeParams'
import type { ThreadLoadedListParams } from './protocol/v2/ThreadLoadedListParams'
import type { ThreadLoadedListResponse } from './protocol/v2/ThreadLoadedListResponse'
import type { ThreadReadParams } from './protocol/v2/ThreadReadParams'
import type { ThreadReadResponse } from './protocol/v2/ThreadReadResponse'
import { connectWsLines, type WsLines } from './wsLines'

/** Orbit's app-server client name; the app-server records it as the originator of threads Orbit creates. */
export const CODEX_CLIENT_NAME = 'orbit'

/** The initialize params every Orbit app-server connection sends (runs and housekeeping alike). */
export const CODEX_INITIALIZE: InitializeParams = {
  clientInfo: { name: CODEX_CLIENT_NAME, title: 'Orbit', version: '0.1.0' },
  capabilities: { experimentalApi: true, requestAttestation: false },
}

/** How long the recorded server may take to answer a check (connect, initialize, a thread read). */
const CHECK_TIMEOUT_MS = 5000
const POLL_MS = 50
/** How long a launch waits for a server being stopped to exit (stopPid: a SIGTERM, then a SIGKILL, 5 s each). */
const STOPPING_WAIT_MS = 12_000
/** How many times ensureCodexServer starts over when the server it found is stopped under it, or taken back. */
const ENSURE_ATTEMPTS = 3
/** The version recorded for a server Orbit took back (adoptUnrecorded). */
const UNKNOWN_VERSION = 'unknown'

/** How the app-server refuses a thread it has no record of ("thread not loaded"), or a bad id. */
export const NO_THREAD_RE = /^(thread not loaded|invalid thread id)\b/

/** The server Orbit started: its pid, socket, `codex --version` output, and the app-server args before --listen. */
export interface CodexServerRecord {
  pid: number
  sock: string
  version: string
  args: string[]
  /** The native executable at launch (binIdentity). Absent for scripts, unreadable binaries and older records. */
  binIdentity?: string
  /**
   * Which OPENROUTER_API_KEY the server was started with (serverEnvKey: a short hash, never the key; empty for none):
   * Codex reads a shell key from its own environment (OpenRouter's route), so a server started before the key
   * was set or changed is restarted once idle. Absent on a record from before it: as none.
   */
  envKey?: string
  /**
   * The pid of the process stopping it (stopCodexServer), while it does: a launch never reuses it, and waits for the
   * stop to end before it starts another on the same socket.
   */
  stopping?: number
}

export interface CodexServerOptions {
  bin: string
  /** The app-server args before `--listen`. */
  args: string[]
  /** Added to Orbit's own environment for `codex --version` and the server. */
  env?: NodeJS.ProcessEnv
  /**
   * Ends the wait on a codex still starting (there is no time limit on it): a `codex --version` still running is killed,
   * and a new server that has not answered yet is left to the next start, which replaces it if it still does not.
   */
  signal?: AbortSignal
}

/**
 * The socket the server listens on, beside the approval socket. The server makes this path a symlink to its real
 * socket under /private/tmp/codex-daemon-<uid>/, and removes both when it exits. Throws when the path is too long for
 * a Unix socket.
 */
export function codexServerSocket(): string {
  return unixSocketPath(join(orbitHome(), 'run', 'codex.sock'), 'Codex app-server socket')
}

/** A new socket for one terminal's relay to the app-server (startTerminalRelay), beside the server's own. */
export function codexTerminalSocket(): string {
  // Never longer than codex.sock (macOS caps a socket path at 104 bytes), so any data root the server's socket fits, this
  // fits. One Orbit runs per data root, so a count is unique among the sockets that answer.
  terminalSockets = (terminalSockets % 9999) + 1
  return unixSocketPath(join(orbitHome(), 'run', `t${terminalSockets}.sock`), 'Codex terminal relay socket')
}
let terminalSockets = 0

/** A terminal relay socket's name (codexTerminalSocket). */
const TERMINAL_SOCKET_RE = /^(?:t\d{1,4}|x[\w-]{16})\.sock$/

/** A command can stay on the clipboard across launches. Never reuse its destination for another thread. */
export function externalTerminalSocket(): string {
  return unixSocketPath(join(orbitHome(), 'run', `x${randomBytes(12).toString('base64url')}.sock`), 'Shared terminal socket')
}

/**
 * Removes the terminal relay sockets in Orbit's run folder that nothing answers on (a crash left them), but those in
 * `keep`. Only sockets: a file or link of such a name is left alone.
 */
export async function removeStaleTerminalSockets(keep: ReadonlySet<string>): Promise<void> {
  const dir = join(orbitHome(), 'run')
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (err) {
    if (isMissing(err)) return
    throw err
  }
  const isSocket = (p: string) => lstatSync(p, { throwIfNoEntry: false })?.isSocket() === true
  const stale = names
    .filter((n) => TERMINAL_SOCKET_RE.test(n))
    .map((n) => join(dir, n))
    .filter((p) => !keep.has(p) && isSocket(p))
  await Promise.all(
    stale.map(async (p) => {
      if (!(await answering(p))) rmSync(p, { force: true })
    }),
  )
}

export const codexServerRecordPath = (): string => join(orbitHome(), 'codex-server.json')

/** The server's stdout and stderr, from its start. */
export const codexServerLogPath = (): string => join(orbitHome(), 'codex-server.log')

/** The record of the server Orbit started, or null when there is none (or it is unreadable, so it is replaced). */
export function readCodexServerRecord(): CodexServerRecord | null {
  const raw = readTextSync(codexServerRecordPath())
  if (raw === null) return null
  const r = parseJsonObject<Partial<CodexServerRecord>>(raw)
  const valid =
    r !== null &&
    Number.isInteger(r.pid) &&
    typeof r.sock === 'string' &&
    typeof r.version === 'string' &&
    Array.isArray(r.args) &&
    (r.binIdentity === undefined || typeof r.binIdentity === 'string') &&
    (r.envKey === undefined || typeof r.envKey === 'string') &&
    (r.stopping === undefined || Number.isInteger(r.stopping))
  if (valid) return r as CodexServerRecord
  console.warn(`[orbit] ignoring an unreadable codex app-server record at ${codexServerRecordPath()}`)
  return null
}

/** Whether the server `record` names runs now: its pid runs with its app-server command line (a reused pid does not). */
export const recordedServerRunning = (record: CodexServerRecord): Promise<boolean> => commandLineMatches(record.pid, serverCommand(record.sock))

/**
 * The recorded server, started first when there is none. The recorded one is reused when it is alive, answers on its
 * socket, and matches the wanted version, args, executable identity (when known) and environment key. If only the
 * identity or key differs, the server is kept while a turn runs and restarted once idle. On a version or args mismatch
 * with a turn running this throws an error naming the mismatch, except for servers taken back at an unknown version.
 * A recorded server that no longer answers is stopped and replaced, once linking its socket back (only the
 * link was lost) has not made it answer. One being stopped (the watcher stops an idle server) is never reused, even
 * when its stop starts while this checks it: this waits for it to exit and starts afresh. A server of Orbit's running
 * on the socket with no record is taken back rather than started over (adoptUnrecorded), and one answering there that
 * Orbit cannot place fails the call. Never falls back to anything else: a server that cannot start throws with its
 * output.
 */
export async function ensureCodexServer(opts: CodexServerOptions): Promise<CodexServerRecord> {
  for (let attempt = 1; ; attempt++) {
    const server = await ensureOnce(opts)
    if (server) return server
    if (attempt === ENSURE_ATTEMPTS) {
      throw new Error(`Orbit's codex app-server at ${codexServerSocket()} was stopped or taken back each time Orbit connected to it; try again`)
    }
  }
}

/** One ensureCodexServer attempt; null when the recorded server was being stopped, so the attempt starts over. */
async function ensureOnce(opts: CodexServerOptions): Promise<CodexServerRecord | null> {
  const env = { ...process.env, ...opts.env }
  const sock = codexServerSocket()
  const record = readCodexServerRecord()
  if (record?.stopping !== undefined) {
    await untilStopped(record)
    return null
  }
  const identity = await unlessAborted(binIdentity(opts.bin), opts.signal)
  opts.signal?.throwIfAborted()
  // The wanted version, whether the recorded pid is the server, and a connection to the socket are read at once.
  const checking = checkConnection(sock)
  let version: string
  let ours: boolean
  try {
    ;[version, ours] = await Promise.all([readCodexVersion(opts.bin, identity, env, opts.env, opts.signal), record ? commandLineMatches(record.pid, serverCommand(sock)) : false])
  } catch (err) {
    void checking.then((c) => c?.close())
    throw err
  }
  const want = { sock, version, args: opts.args, envKey: serverEnvKey(env), ...(identity ? { binIdentity: identity } : {}) }
  const check = await checking
  // A server answering on the socket that no record names is never started over: that would unlink its socket, and
  // codex refuses a second server on a path one still holds.
  const unrecordedAnswers = check !== null && !(record && ours)
  if (!record || !ours) check?.close()
  else {
    if (!check && (await relink(record.pid, sock))) return null
    if (!check) {
      console.warn(`[orbit] codex app-server ${record.pid} does not answer on ${record.sock}; starting a new one`)
    } else {
      try {
        const sameCommand = record.version === want.version && sameArgs(record.args, want.args)
        // When the executable has an identity, an older record without one cannot tell which file is running.
        const sameBinary = !identity || record.binIdentity === identity
        const sameEnv = (record.envKey ?? '') === want.envKey
        if (sameCommand && sameBinary && sameEnv) return stillCurrent(record) ? record : null
        const busy = await activeThreadIds(check.rpc)
        // A changed executable or environment key does not interrupt turns on a server with matching version and args.
        if (busy.length && sameCommand) return stillCurrent(record) ? record : null
        // One taken back is used while its turns run, so Orbit can follow them and answer what they ask.
        if (busy.length && record.version === UNKNOWN_VERSION) return stillCurrent(record) ? record : null
        if (busy.length) {
          throw new Error(
            `Orbit's codex app-server (pid ${record.pid}) runs ${record.version} with "${record.args.join(' ')}", but ` +
              `${want.version} with "${want.args.join(' ')}" is wanted, and it is not restarted while a turn runs on ` +
              `${busy.length === 1 ? 'thread' : 'threads'} ${busy.join(', ')}. Try again once ${busy.length === 1 ? 'that turn ends' : 'those turns end'}.`,
          )
        }
      } finally {
        check.close()
      }
      if (!stillCurrent(record)) return null
    }
    opts.signal?.throwIfAborted()
    await stopRecorded(record)
  }
  opts.signal?.throwIfAborted()
  if (await adoptUnrecorded(sock, readCodexServerRecord())) return null
  if (unrecordedAnswers) throw new Error(`a codex app-server answers on ${sock}, but Orbit cannot tell which process it is; try again`)
  return startServer(opts.bin, want, env, opts.signal)
}

/**
 * Takes back a server of Orbit's running on `sock` that `seen` (the record as it is now) does not name. Codex holds
 * one control socket per listen path, exclusively ("app-server control socket is already in use"), so until then every
 * new server would fail. Recorded at an unknown version, ensureOnce uses it while its turns run and restarts it once
 * idle. True when ensureCodexServer should start over: it recorded one, found the recorded server itself (which `ps`
 * could not place a moment ago), or another start recorded a server meanwhile. Throws when lsof cannot say.
 */
async function adoptUnrecorded(sock: string, seen: CodexServerRecord | null): Promise<boolean> {
  // startServer puts the listen args last.
  const listen = ` ${listenArgs(sock).join(' ')}`
  const pids = await processesMatching((c) => c.includes(' app-server ') && c.endsWith(listen))
  // Without a list the start goes ahead: a server still holding the path makes it fail with codex's own reason.
  if (pids === null) console.warn(`[orbit] ps could not list processes to look for a codex app-server already on ${sock}`)
  for (const pid of pids ?? []) {
    if (pid === seen?.pid) return true
    // A match holding no app-server socket (a launcher wrapping the server) is not the server.
    if (!(await relink(pid, sock))) continue
    if (JSON.stringify(readCodexServerRecord()) !== JSON.stringify(seen)) return true
    console.warn(`[orbit] codex app-server ${pid} runs on ${sock} with no record; taking it back`)
    writeRecord({ pid, sock, version: UNKNOWN_VERSION, args: [] })
    return true
  }
  return false
}

/**
 * Links `sock` back to the socket of the app-server `pid` when that link is gone or wrong: to the first Unix socket the
 * process has open that answers as an app-server (lsof also lists the peer path of sockets it only connects to). True
 * when it linked one. Throws when lsof cannot say.
 */
async function relink(pid: number, sock: string): Promise<boolean> {
  const paths = await unixSocketPaths(pid)
  if (paths === null) throw new Error(`lsof could not say which socket codex app-server ${pid} holds; try again`)
  for (const path of paths) {
    if (path === sock) continue
    const check = await checkConnection(path)
    if (!check) continue
    check.close()
    ensurePrivateDir(dirname(sock))
    removeFile(sock)
    symlinkSync(path, sock)
    return true
  }
  return false
}

/** Whether `record` is still the recorded server, and not being stopped. */
function stillCurrent(record: CodexServerRecord): boolean {
  const now = readCodexServerRecord()
  return now !== null && now.pid === record.pid && now.stopping === undefined
}

/** The record without its stopping mark. */
const unmarked = ({ stopping: _stopping, ...rest }: CodexServerRecord): CodexServerRecord => rest

/** A short hash of the OPENROUTER_API_KEY in `env`, empty when it has none: what CodexServerRecord.envKey records. */
export const serverEnvKey = (env: NodeJS.ProcessEnv): string => {
  const key = env[OPENROUTER_ENV_KEY]?.trim()
  return key ? createHash('sha256').update(key).digest('hex').slice(0, 16) : ''
}

/**
 * Waits (up to STOPPING_WAIT_MS) until the stop of the server `record` names is over: its record removed, replaced or
 * unmarked by the process stopping it. When that process is gone mid-stop (a watcher Orbit's launch stopped), the stop
 * is over too: a server still running is unmarked for reuse, and the record of one that exited is removed.
 */
async function untilStopped(record: CodexServerRecord): Promise<void> {
  const until = Date.now() + STOPPING_WAIT_MS
  while (Date.now() < until) {
    const now = readCodexServerRecord()
    if (!now || now.pid !== record.pid || now.stopping === undefined) return
    if (!pidAlive(now.stopping)) {
      if (pidAlive(now.pid)) writeRecord(unmarked(now))
      else forget(now)
      return
    }
    await sleep(POLL_MS)
  }
}

/**
 * Stops the recorded server (it drains on SIGTERM), marked as stopping first so no launch reuses it meanwhile, then
 * removes its record and socket. Does nothing when none runs. With `unless`, which is asked once the mark is written,
 * a true answer unmarks the server and leaves it running (the watcher passes whether Orbit is running, so a launch
 * that came while it decided keeps its server). True when no server is left recorded.
 */
export async function stopCodexServer(opts: { unless?: () => Promise<boolean> } = {}): Promise<boolean> {
  const record = readCodexServerRecord()
  if (!record) return true
  const marked: CodexServerRecord = { ...record, stopping: process.pid }
  writeRecord(marked)
  if (opts.unless && (await opts.unless())) {
    if (readCodexServerRecord()?.pid === record.pid) writeRecord(unmarked(record))
    return false
  }
  await stopRecorded(marked)
  return true
}

/** Stops the server `record` names, marked as stopping, and removes its record and socket unless a newer one replaced them. */
async function stopRecorded(record: CodexServerRecord): Promise<void> {
  if (record.stopping !== process.pid) writeRecord({ ...record, stopping: process.pid })
  await stopPid(record.pid, serverCommand(record.sock))
  forget(record)
}

/** Removes the record of the server `record` names, and its socket, unless a newer server's record replaced it. */
function forget(record: CodexServerRecord): void {
  const now = readCodexServerRecord()
  if (now && now.pid !== record.pid) return
  removeFile(codexServerRecordPath())
  removeFile(record.sock)
}

/**
 * The recorded server's loaded threads with a turn running: none when no server of Orbit's runs, null when the one
 * that runs cannot say (it does not answer, or a read fails), so a quit never stops a server it could not check.
 */
export async function codexServerBusyThreads(): Promise<string[] | null> {
  const record = readCodexServerRecord()
  if (!record || !(await recordedServerRunning(record))) return []
  const check = await checkConnection(record.sock)
  if (!check) return null
  try {
    return await activeThreadIds(check.rpc)
  } catch {
    return null
  } finally {
    check.close()
  }
}

/** The socket Orbit found is not one only this user could have made; Orbit never talks to it. */
export class UntrustedSocketError extends Error {
  override readonly name = 'UntrustedSocketError'
}

/** The server's socket is not there (yet, or any more): retryable, as connecting to a missing socket is. */
function missingSocket(sock: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`the codex app-server socket ${sock} is not there`), { code: 'ENOENT' })
}

/**
 * Connects to the app-server on `sock`, once the socket it really is (the server makes `sock` a symlink to one under
 * /private/tmp/codex-daemon-<uid>/) sits in a folder only this user can reach: owned by this uid, mode 0700. A socket
 * anywhere else may be another user's posing as Orbit's server, so it is refused with UntrustedSocketError. The
 * connection goes to the real socket that was checked, never back through `sock`, which may lead elsewhere by then. A
 * socket that is not there rejects as missing (code ENOENT), with nothing connected: one that appears after the check
 * was never checked. Every failure rejects, never throws, so a caller's catch sees it: a check that fails (a folder
 * that cannot be read) reads as a socket that does not answer.
 */
export async function connectCodexServer(sock: string, timeoutMs?: number): Promise<WsLines> {
  return connectWsLines(trustedCodexSocket(sock), timeoutMs)
}

/** The real socket `sock` leads to, checked as connectCodexServer checks it; throws as it rejects. */
export function trustedCodexSocket(sock: string): string {
  let real: string
  try {
    real = realpathSync(sock)
  } catch (err) {
    if (isMissing(err)) throw missingSocket(sock)
    throw err
  }
  const refused = privateDirRefusal(dirname(real))
  if (refused) {
    throw new UntrustedSocketError(`refusing the codex app-server socket ${real}: its folder must be owned by this user with mode 0700 (${refused})`)
  }
  return real
}

/**
 * The bytes Orbit cut from the server's log in this process (truncateCodexServerLog, and a new server's fresh log).
 * Offsets into the log (codexServerLogSize) count them, so one taken before a cut names a point in what the server
 * wrote, never a byte of whatever the log holds after the cut. Offsets live only in this process (a run's connection
 * and the phone connection's reader keep theirs in memory), so the count does too.
 */
let logCut = 0

/** The bytes the log file holds now (not counting what Orbit cut: codexServerLogSize does). */
export function codexServerLogBytes(): number {
  try {
    return statSync(codexServerLogPath()).size
  } catch (err) {
    if (isMissing(err)) return 0
    throw err
  }
}

/**
 * Where the server's log ends now, as an offset counting what Orbit cut from it (logCut), so a later failure can quote
 * only what the server wrote since (codexServerLogSince), across a cut.
 */
export function codexServerLogSize(): number {
  return logCut + codexServerLogBytes()
}

/**
 * Empties the server's log (the server appends, spawnDetached, so its next line starts the file), counting what it held
 * as cut. A log not written yet is left be. What the server appends between the size read and the cut is lost without
 * being counted, so logCut can fall short by those bytes: an offset taken before the size read, or after the cut, reads
 * exactly what came after it, but one taken in between may quote a partial first line. No call can read a file's size
 * and empty it at once, and the window is a few microseconds against a line every half minute or so.
 */
export function truncateCodexServerLog(): void {
  try {
    const size = codexServerLogBytes()
    truncateSync(codexServerLogPath(), 0)
    logCut += size
  } catch (err) {
    if (!isMissing(err)) console.warn(`[orbit] could not empty the Codex server log: ${errorMessage(err)}`)
  }
}

/**
 * The log target of the server's phone connection (remote control). Its warnings are the only place the server says
 * why that connection failed: the status it reports carries no reason (remoteControl.ts reads them).
 */
export const REMOTE_CONTROL_LOG_TARGET = 'codex_app_server_transport::transport::remote_control'

/** Whether a line of the server's log is one of its phone connection's (remote control) warnings. */
export const isRemoteControlLine = (line: string): boolean => line.includes(REMOTE_CONTROL_LOG_TARGET)

/**
 * The environment Orbit's server runs with: `env`, with the phone connection's warnings added to the server's log
 * filter. Codex logs errors only when RUST_LOG is unset (tracing's default), so that stays the base; a RUST_LOG of the
 * user's stays, with the warnings added. Not part of what a server is reused by: one running without it keeps running,
 * and its phone connection's failures read as errors with no reason until it is next started.
 */
export function codexServerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base = env['RUST_LOG']?.trim() || 'error'
  return { ...env, RUST_LOG: `${base},${REMOTE_CONTROL_LOG_TARGET}=warn` }
}

/**
 * How big the server's log may grow before Orbit empties it (remoteControl.ts, which the server's phone connection
 * warnings concern). The server appends (spawnDetached), so emptying it is safe.
 */
export const CODEX_SERVER_LOG_MAX = 5 * 1024 * 1024

/**
 * The most of the server's log any read of it scans back (codexServerLogLines), on the main thread: hours of the phone
 * connection's warnings (one of about 700 bytes every half minute or so).
 */
export const CODEX_SERVER_LOG_SCAN_MAX = 1024 * 1024

/**
 * The last `max` lines `keep` accepts that the server wrote to its log after offset `from` (codexServerLogSize), scanning
 * back no more than CODEX_SERVER_LOG_SCAN_MAX. An offset from before a cut reads everything written since the cut.
 */
export function codexServerLogLines(from: number, max: number, keep: (line: string) => boolean): string[] {
  return readLastLines(codexServerLogPath(), max, Math.max(0, from - logCut), CODEX_SERVER_LOG_SCAN_MAX, keep)
}

/**
 * The last lines the server wrote to its log after offset `from`, without its phone connection's warnings: while
 * another app holds that connection, the server logs one every half minute or so, and none says why a run's connection
 * ended. The scan goes past them, so a run's own lines are found under hours of them.
 */
export function codexServerLogSince(from: number): string[] {
  return codexServerLogLines(from, STDERR_TAIL, (line) => !isRemoteControlLine(line))
}

/**
 * `codex --version` runs, by binary (as installed now: an upgrade at the same path is read again) and added environment,
 * each with its child while it runs and how many starts wait on it. Every connection checks the server's version, and
 * the binary does not change between connections.
 */
const versions = new Map<string, { read: Promise<string>; child: ChildProcess; waiting: number }>()

/** Where the versions read by earlier launches are kept, by the same key: a launch reads its binary's version there. */
export const codexVersionsPath = (): string => join(orbitHome(), 'codex-versions.json')
/** How many binaries' versions are kept: an upgrade adds one, so only the last few matter. */
const VERSIONS_KEPT = 8

/**
 * Which file `bin` is now, when its version may be remembered across launches: its real path, inode, change time and
 * size. The change time, not the modified time, which an installer may set (npm gives every file the same one):
 * replacing or rewriting the file always changes its inode or its change time. '' (never remembered) when it cannot be
 * read, or is a script (`#!`): a wrapper or a version manager's shim stays the same file while the codex it runs changes.
 */
const executableIdentity = (real: string, st: Stats, head: Buffer): string =>
  head.toString('latin1') === '#!' ? '' : `${real}:${st.ino}:${st.ctimeMs}:${st.size}`

export async function binIdentity(bin: string): Promise<string> {
  try {
    const real = await realpath(bin)
    const fd = await open(real, 'r')
    try {
      const head = Buffer.alloc(2)
      const [st] = await Promise.all([fd.stat(), fd.read(head, 0, 2, 0)])
      return executableIdentity(real, st, head)
    } finally {
      await fd.close()
    }
  } catch {
    return ''
  }
}

/** The versions earlier launches read, by key, oldest first; none when the file is missing or cannot be read. */
function readVersions(): Record<string, string> {
  try {
    const raw = readTextSync(codexVersionsPath())
    const parsed = raw === null ? null : parseJsonObject<Record<string, unknown>>(raw)
    return Object.fromEntries(Object.entries(parsed ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'))
  } catch (err) {
    console.warn(`[orbit] could not read the remembered codex versions: ${(err as Error).message}`)
    return {}
  }
}

/** Remembers `version` for `key` as the newest, keeping VERSIONS_KEPT. Best effort: a failed write costs a later run. */
function rememberVersion(key: string, version: string): void {
  try {
    const kept = Object.entries(readVersions()).filter(([k]) => k !== key)
    const next = Object.fromEntries([...kept.slice(-(VERSIONS_KEPT - 1)), [key, version]])
    writeFileAtomicSync(codexVersionsPath(), `${JSON.stringify(next)}\n`, 0o600)
  } catch (err) {
    console.warn(`[orbit] could not remember the codex version: ${(err as Error).message}`)
  }
}

/**
 * The binary's version: what an earlier launch read for this very file (binIdentity), else `codex --version`, whose
 * start can wait many seconds behind an endpoint-security agent. No time limit: a codex that exits says why at once;
 * `signal` ends this start's wait on one that does not, and once no start waits on it, it is killed, so the next start
 * runs it afresh.
 */
export async function codexVersion(bin: string, env: NodeJS.ProcessEnv, added: NodeJS.ProcessEnv | undefined, signal?: AbortSignal): Promise<string> {
  return readCodexVersion(bin, await unlessAborted(binIdentity(bin), signal), env, added, signal)
}

function readCodexVersion(bin: string, identity: string, env: NodeJS.ProcessEnv, added: NodeJS.ProcessEnv | undefined, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  // Only what the added environment changes from Orbit's own can change what --version says, and it counts as a
  // digest: the key is written to a file, and that environment may hold keys or tokens. Orbit's own (all of it, as the
  // app passes it) differs every launch (launchd numbers its service, a boot changes SSH_AUTH_SOCK) and is left out.
  const changed = Object.entries(added ?? {}).filter(([k, v]) => process.env[k] !== v)
  const digest = createHash('sha256').update(JSON.stringify(changed.sort(([a], [b]) => a.localeCompare(b)))).digest('hex')
  const key = JSON.stringify([bin, identity, digest])
  if (identity && !versions.has(key)) {
    const kept = readVersions()
    const remembered = kept[key]
    if (remembered !== undefined) {
      // Newest again, so the binary in use is never the one a later upgrade's entry pushes out.
      if (Object.keys(kept).at(-1) !== key) rememberVersion(key, remembered)
      return Promise.resolve(remembered)
    }
  }
  let run = versions.get(key)
  if (!run) {
    let child!: ChildProcess
    const read = new Promise<string>((resolve, reject) => {
      child = execFile(bin, ['--version'], { env, encoding: 'utf8' }, (err, out) => {
        if (err) reject(new Error(`codex --version failed for ${bin}: ${err.message}`))
        else resolve(out.trim())
      })
    })
    const made = { read, child, waiting: 0 }
    versions.set(key, made)
    read.then(
      (version) => identity && rememberVersion(key, version),
      () => versions.get(key) === made && versions.delete(key),
    )
    run = made
  }
  const current = run
  current.waiting++
  let waits = true
  const leave = () => {
    if (waits) current.waiting--
    waits = false
  }
  current.read.then(leave, leave)
  return unlessAborted(current.read, signal, () => {
    leave()
    if (current.waiting > 0 || versions.get(key) !== current) return
    versions.delete(key)
    current.child.kill()
  })
}

const sameArgs = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i])

/** What the command line of the app-server listening on `sock` holds (commandLineMatches). */
const serverCommand = (sock: string): string[] => ['app-server', listenArgs(sock).join(' ')]

/** The args that make the app-server listen on `sock`, last on its command line. */
const listenArgs = (sock: string): string[] => ['--listen', `unix://${sock}`]

/** An initialized JSON-RPC connection to the server on `sock`, or null when it does not answer in time. */
export async function checkConnection(sock: string): Promise<{ rpc: JsonRpcClient; close(): void } | null> {
  const lines = await connectCodexServer(sock, CHECK_TIMEOUT_MS).catch(() => null)
  if (!lines) return null
  const rpc = new JsonRpcClient(lines.stdout, lines.stdin, 'codex app-server')
  const close = () => {
    rpc.close(new Error('codex app-server check closed'))
    lines.close()
  }
  try {
    await timedRequest(rpc, 'initialize', CODEX_INITIALIZE, CHECK_TIMEOUT_MS)
    rpc.notify('initialized')
    return { rpc, close }
  } catch {
    close()
    return null
  }
}

/**
 * A request to the app-server that rejects when it has not answered within `ms`, and is then given up (the client
 * forgets it), so a late answer goes nowhere.
 */
export function timedRequest<T>(rpc: JsonRpcClient, method: string, params: unknown, ms: number): Promise<T> {
  const giveUp = new AbortController()
  const message = `codex app-server did not answer ${method} within ${ms / 1000}s`
  return withDeadline(rpc.request(method, params, giveUp.signal), ms, message, () => giveUp.abort(new Error(message))) as Promise<T>
}

/** Every thread the server has loaded, each call bounded by `timeoutMs`. */
export function loadedThreadIds(rpc: JsonRpcClient, timeoutMs: number): Promise<string[]> {
  return allPages('thread/loaded/list', (cursor) =>
    timedRequest<ThreadLoadedListResponse>(rpc, 'thread/loaded/list', { cursor } satisfies ThreadLoadedListParams, timeoutMs),
  )
}

/** The loaded threads with a turn running. thread/loaded/list gives ids only, so each one's status is read. */
async function activeThreadIds(rpc: JsonRpcClient): Promise<string[]> {
  const ids = await loadedThreadIds(rpc, CHECK_TIMEOUT_MS)
  const reads = await Promise.all(
    ids.map((threadId) =>
      timedRequest<ThreadReadResponse>(rpc, 'thread/read', { threadId, includeTurns: false } satisfies ThreadReadParams, CHECK_TIMEOUT_MS),
    ),
  )
  return reads.filter((r) => r.thread.status.type === 'active').map((r) => r.thread.id)
}

async function startServer(bin: string, want: Omit<CodexServerRecord, 'pid'>, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<CodexServerRecord> {
  signal?.throwIfAborted()
  ensurePrivateDir(dirname(want.sock))
  // A socket left by a server that did not exit cleanly; the new one makes its own.
  removeFile(want.sock)
  // The new server's log starts empty: what the last one wrote is cut.
  logCut += codexServerLogBytes()
  const child = spawnDetached(bin, [...want.args, ...listenArgs(want.sock)], { logPath: codexServerLogPath(), env: codexServerEnv(env), truncateLog: true })
  const exited = new Promise<string>((resolve) => {
    child.once('error', (err) => resolve(`failed to start: ${err.message}`))
    child.once('exit', (code, signal) => resolve(`exited (${signal ? `signal ${signal}` : `code ${code}`})`))
  })
  const output = () => {
    const tail = codexServerLogSince(0)
    return tail.length ? `. Its output:\n${tail.join('\n')}` : ''
  }
  const pid = child.pid
  if (pid === undefined) throw new Error(`codex app-server at ${bin} ${await exited}${output()}`)
  const record: CodexServerRecord = { pid, ...want }
  // Recorded before it answers, so a later launch finds it even if Orbit dies meanwhile.
  writeRecord(record)
  // Exit and Stop wake even a pending socket probe or the sleep between probes.
  const ended = new AbortController()
  void exited.then((how) => ended.abort(how))
  const stop = signal ? AbortSignal.any([signal, ended.signal]) : ended.signal
  while (!stop.aborted) {
    try {
      const probe = connectCodexServer(want.sock, CHECK_TIMEOUT_MS).then((lines) => lines.close())
      await unlessAborted(probe, stop)
      return record
    } catch (err) {
      if (err instanceof UntrustedSocketError) {
        await stopRecorded(record)
        throw err
      }
      await sleep(POLL_MS, stop)
    }
  }
  // A stopped wait leaves the server recorded for the next start to check.
  if (!ended.signal.aborted) throw stop.reason
  forget(record)
  throw new Error(`codex app-server at ${bin} ${ended.signal.reason} before it answered on ${want.sock}${output()}`)
}

function writeRecord(record: CodexServerRecord): void {
  writeFileAtomicSync(codexServerRecordPath(), `${JSON.stringify(record)}\n`, 0o600)
}

/** Removes a file or symlink (never what a symlink points at); one already gone is fine. */
function removeFile(path: string): void {
  try {
    lstatSync(path)
    unlinkSync(path)
  } catch (err) {
    if (!isMissing(err)) throw err
  }
}

