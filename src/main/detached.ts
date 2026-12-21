/**
 * Processes Orbit starts to outlive it (a run keeper, the Codex app-server, the Codex watcher), and stopping them again
 * by a recorded pid. Electron-free: the keeper process imports this.
 */
import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { closeSync, constants, fchmodSync, openSync } from 'node:fs'
import { currentUid } from './fsAtomic'
import { pidAlive, ps } from './outside/liveness'
import { sleep } from './timeout'

/** A log opened empty, then written at its end (`truncateLog`). */
const TRUNCATE_APPEND = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_APPEND

/** How long a stopped process may take to exit after each signal. */
const STOP_TIMEOUT_MS = 5000
const POLL_MS = 50

export interface SpawnDetachedOptions {
  /**
   * Where its stdout and stderr go (0600): appended to, or started afresh with `truncateLog`. Either way it writes at the
   * file's end (O_APPEND), so another process may empty the file under it without leaving a hole of zeros.
   */
  logPath: string
  env: NodeJS.ProcessEnv
  truncateLog?: boolean
  /**
   * Written to its stdin, which is then closed: a pipe only this process and it hold, so what goes there (a keeper's
   * config) is never on a command line or in a file. Without it, its stdin is empty.
   */
  input?: string
}

/**
 * Starts `command` in its own process group, from /, with its output in a log file, and lets go of it (unref), so it
 * runs on when this process exits and never pins a folder. Its stdin is `input` or empty; once written, the pipe holds
 * it for the process to read even after this one exits. `pid` is undefined when it did not start; its 'error' says why.
 */
export function spawnDetached(command: string, args: string[], opts: SpawnDetachedOptions): ChildProcess {
  const logFd = openSync(opts.logPath, opts.truncateLog ? TRUNCATE_APPEND : 'a', 0o600)
  let child: ChildProcess
  try {
    // The mode applies only to a file this creates; one left looser by anything else is tightened.
    fchmodSync(logFd, 0o600)
    child = spawn(command, args, { detached: true, cwd: '/', stdio: [opts.input === undefined ? 'ignore' : 'pipe', logFd, logFd], env: opts.env })
  } finally {
    closeSync(logFd)
  }
  if (child.stdin) {
    // A process that exits before it reads makes the write fail (EPIPE); that surfaces as its exit, not here.
    child.stdin.on('error', () => {})
    child.stdin.end(opts.input)
  }
  child.unref()
  return child
}

/** What `ps` reports of a running process: when it started (epoch ms, to the second) and its whole command line. */
export interface ProcessInfo {
  startedAt: number
  command: string
}

/** Which process a recorded pid must be: one whose command line holds every needle, or one the function accepts. */
export type ProcessMatch = string | readonly string[] | ((info: ProcessInfo) => boolean)

/** `ps -o lstart=` prints a fixed-width date ("Wed Dec  2 18:09:01 2026") ahead of the command. */
const LSTART_WIDTH = 24
/**
 * How far a process's start may be from the time recorded for it: `ps` gives whole seconds, and the time is taken
 * just after the spawn. A process recording itself (Orbit's presence, the codex watcher) takes `ps`'s own time, never
 * one counted from Node's start (`Date.now() - process.uptime() * 1000`): an endpoint-security agent can hold the exec
 * between the two for many seconds (measured 2026-12-04: up to 17.6 s), far past this slack.
 */
const START_SLACK_MS = 5000

/**
 * The start time and full command line of `pid`, or null when it does not run (or `ps` fails). A command line `ps`
 * cannot read yet, while an exec replaces the process, is waited for (readPs).
 */
export function processInfo(pid: number): Promise<ProcessInfo | null> {
  return pidAlive(pid) ? readPs(pid) : Promise.resolve(null)
}

/**
 * This process's start time and command line as `ps` has them, for a record of itself a later check compares with `ps`
 * (sameProcess). Throws, saying `who` cannot record itself, when `ps` cannot say.
 */
export async function ownProcessInfo(who: string): Promise<ProcessInfo> {
  const info = await processInfo(process.pid)
  if (!info) throw new Error(`ps could not say how ${who} was started, so it cannot record itself`)
  return info
}

/**
 * What macOS's `ps` prints for a command line it cannot read: the process's name in parentheses. It does so while an
 * exec replaces the process (measured 2026-12-08: `(bash)` for a /bin/sh stand-in exec'ing node, in 2 starts of 40 at
 * idle; longer under load, as the exec waits on the endpoint-security agent). At rest no process shows it: this user's,
 * root's and other users' command lines all read, and a zombie shows `<defunct>`.
 */
const UNREADABLE_COMMAND = /^\(.*\)$/

/** The longest wait between reads of a command line `ps` cannot read yet. */
const UNREADABLE_POLL_MAX_MS = 1000

/**
 * What `ps` says of `pid`, or null when it says nothing (the process is gone, or `ps` failed). A command line `ps`
 * cannot read yet is read again, less often each time, for as long as the process runs: its exec ends, or the process
 * does. No time limit, as an exec can wait many seconds on the endpoint-security agent; only a process of this user's
 * that names itself `(name)` with no arguments reads so for longer, and such a process could stop Orbit anyway.
 */
async function readPs(pid: number): Promise<ProcessInfo | null> {
  for (let wait = POLL_MS; ; wait = Math.min(wait * 2, UNREADABLE_POLL_MAX_MS)) {
    const info = await readPsOnce(pid)
    if (!info || !UNREADABLE_COMMAND.test(info.command)) return info
    if (!pidAlive(pid)) return null
    await sleep(wait)
  }
}

/**
 * How `ps` runs when its start times are read: the C locale, so each reads as Date.parse understands, and UTC, so none
 * is ambiguous (in the hour a clock change repeats, a local time names two moments).
 */
const PS_START_ENV = (): NodeJS.ProcessEnv => ({ ...process.env, LC_ALL: 'C', TZ: 'UTC' })

/** One line of `ps -o lstart= -o command=` run with PS_START_ENV; null when its start does not read. */
function startLine(line: string): ProcessInfo | null {
  const startedAt = Date.parse(`${line.slice(0, LSTART_WIDTH)} UTC`)
  return Number.isNaN(startedAt) ? null : { startedAt, command: line.slice(LSTART_WIDTH).trim() }
}

function readPsOnce(pid: number): Promise<ProcessInfo | null> {
  return new Promise((resolve) =>
    execFile(
      'ps',
      ['-ww', '-o', 'lstart=', '-o', 'command=', '-p', String(pid)],
      { encoding: 'utf8', env: PS_START_ENV() },
      (err, out) => resolve(err ? null : startLine(out)),
    ),
  )
}

/**
 * When each of this user's processes started and its command line, from one `ps`. A command line `ps` cannot read yet
 * (an exec replacing the process) is read again until it can (readPs), as processesMatching does. Throws when `ps`
 * fails, prints a line it cannot read, or leaves out this process, so a failed or partial listing never reads as
 * nothing running.
 */
export async function userProcesses(): Promise<ProcessInfo[]> {
  const out = await ps(['-ww', '-U', String(currentUid()), '-o', 'pid=,lstart=,command='], PS_START_ENV())
  const lines = (out ?? '').split('\n').filter((line) => line.trim())
  const parsed = lines.map((line) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line)
    const info = m && startLine(m[2]!)
    return info && { pid: Number(m[1]), info }
  })
  if (!parsed.some((p) => p?.pid === process.pid) || parsed.includes(null)) {
    throw new Error(out === null ? 'ps could not list this user\'s processes' : `ps listed this user's processes in a form Orbit cannot read: ${lines.slice(0, 3).join(' | ')}`)
  }
  const listed = await Promise.all(parsed.map((p) => (UNREADABLE_COMMAND.test(p!.info.command) ? readPs(p!.pid) : p!.info)))
  return listed.filter((p) => p !== null)
}

/**
 * How long lsof may take to say what a process runs before it is killed and the answer is null. A keeper's launcher
 * check (trust.ts) runs it twice at most, so the whole check fits in a quit's wait for its keepers (QUIT_LET_GO_MS).
 */
export const LSOF_TIMEOUT_MS = 4000

/**
 * The executable `pid` runs, as the kernel has it (lsof's first text entry), or null when it does not run (or lsof
 * cannot say in `timeoutMs`). Not ps's command, which is argv[0] and so whatever the process's starter chose. lsof
 * never blocks on a kernel call (-b) and prints no warnings (-w); it still names the executable (checked 2026-12-03).
 * Tests give another `lsof`.
 */
export async function processExecutable(pid: number, opts: { lsof?: string; timeoutMs?: number } = {}): Promise<string | null> {
  return (await lsofNames(pid, ['-d', 'txt'], opts))?.[0] ?? null
}

/** The Unix socket paths `pid` has open, or null when lsof cannot say in time. None when it does not run. */
export async function unixSocketPaths(pid: number): Promise<string[] | null> {
  return (await lsofNames(pid, ['-U']))?.filter((n) => n.startsWith('/')) ?? null
}

/** The names (lsof's text entries) of `pid`'s open files that `select` picks; null when lsof cannot say in time. */
function lsofNames(pid: number, select: string[], opts: { lsof?: string; timeoutMs?: number } = {}): Promise<string[] | null> {
  const { lsof = '/usr/sbin/lsof', timeoutMs = LSOF_TIMEOUT_MS } = opts
  return new Promise((resolve) =>
    execFile(lsof, ['-b', '-w', '-a', '-p', String(pid), ...select, '-Fn'], { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' }, (err, out) => {
      // lsof exits 1 when it lists nothing; killed (the timeout) or unable to run, it cannot say.
      if (err && err.code !== 1) return resolve(null)
      resolve(out.split('\n').flatMap((l) => (l.startsWith('n') ? [l.slice(1)] : [])))
    }),
  )
}

/** The pids of this user's processes, other than this one, whose command line `match` accepts; null when `ps` cannot say. */
export async function processesMatching(match: (command: string) => boolean): Promise<number[] | null> {
  const out = await ps(['-ww', '-U', String(currentUid()), '-o', 'pid=,command='])
  if (out === null) return null
  const found = await Promise.all(
    out.split('\n').map(async (line) => {
      const m = /^\s*(\d+)\s(.*)$/.exec(line)
      const pid = Number(m?.[1])
      if (!m || pid === process.pid) return []
      // One an exec is replacing reads as its name in parentheses here too: read on until it can (readPs).
      const command = UNREADABLE_COMMAND.test(m[2]!) ? (await readPs(pid))?.command : m[2]!
      return command !== undefined && match(command) ? [pid] : []
    }),
  )
  return found.flat()
}

/** Whether `info` is the process started at `at` (epoch ms) with exactly the command line `command`, when given. */
export function sameProcess(info: ProcessInfo, at: number, command?: string): boolean {
  return Math.abs(info.startedAt - at) <= START_SLACK_MS && (command === undefined || info.command === command)
}

/**
 * Whether `pid` runs now as the process started at `startedAt` (epoch ms), with exactly the command line `command` when
 * given (sameProcess): false when it does not run or is another process, null when it runs and `ps` fails. A command
 * line `ps` cannot read yet is waited for (readPs).
 */
export async function isProcess(pid: number, startedAt: number, command?: string): Promise<boolean | null> {
  if (!pidAlive(pid)) return false
  const info = await readPs(pid)
  if (info) return sameProcess(info, startedAt, command)
  return pidAlive(pid) ? null : false
}

/**
 * Whether `pid` runs now as the process `match` describes, so a pid the system has given to another process since it
 * was recorded is never taken for Orbit's, or stopped.
 */
export async function processMatches(pid: number, match: ProcessMatch): Promise<boolean> {
  const info = await processInfo(pid)
  if (!info) return false
  if (typeof match === 'function') return match(info)
  return (typeof match === 'string' ? [match] : match).every((n) => info.command.includes(n))
}

/** Whether `pid` runs now with a command line holding every one of `needles` (processMatches). */
export const commandLineMatches = (pid: number, needles: string | readonly string[]): Promise<boolean> => processMatches(pid, needles)

/**
 * Stops `pid` when it is the process `match` describes (processMatches): SIGTERM, then SIGKILL when it has not exited
 * in time. Resolves once it is gone, or at once when it is not that process.
 */
export async function stopPid(pid: number, match: ProcessMatch): Promise<void> {
  if (!(await processMatches(pid, match))) return
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    try {
      process.kill(pid, signal)
    } catch {
      return // already gone
    }
    const until = Date.now() + STOP_TIMEOUT_MS
    while (Date.now() < until) {
      if (!pidAlive(pid)) return
      await sleep(POLL_MS)
    }
  }
}
