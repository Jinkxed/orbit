import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { userInfo } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import type { Readable } from 'node:stream'
import { errorMessage } from '../shared/errors'
import type { ShellRun } from '../shared/shell'
import { claudeChildEnv, claudeSessionEnv } from './providers/claude/binary'
import { throttleByKey } from './throttle'
import { withDeadline } from './timeout'

/** Shells that run POSIX `sh` syntax, which Orbit's probe and command script are written in. */
const POSIX_SHELLS = new Set(['zsh', 'bash', 'sh', 'ksh', 'dash'])

/**
 * Chad's login shell, from the user database; zsh when it names none. With `posixOnly` (Orbit's own scripts, written in
 * POSIX `sh`), zsh too for one that is not POSIX (fish); a terminal he types in takes his shell as it is.
 */
export const loginShell = (posixOnly = true): string => {
  try {
    const shell = userInfo().shell
    return shell && (!posixOnly || POSIX_SHELLS.has(basename(shell))) ? shell : '/bin/zsh'
  } catch {
    return '/bin/zsh'
  }
}

/**
 * The most output, per stream, a command keeps: Claude Code's own bound on shell output it reads back
 * (BASH_MAX_OUTPUT_LENGTH, default 30000 characters, middle-truncated).
 */
const SHELL_OUTPUT_MAX = 30_000

/** The marker that stands where the middle of long output was cut. */
const truncationMarker = (n: number): string => `\n\n... [${n} characters truncated] ...\n\n`

/** The slice of a command's process ShellRuns uses. */
export interface ShellChild {
  stdout: Readable
  stderr: Readable
  readonly pid?: number | undefined
  on(event: 'close' | 'exit', cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  on(event: 'error', cb: (err: Error) => void): unknown
  kill(signal?: NodeJS.Signals): boolean
}

/** Starts a command in a folder; may first wait for what it needs (the terminal's environment). */
export type SpawnShell = (command: string, cwd: string) => ShellChild | Promise<ShellChild>

/** Marks where the environment starts among whatever Chad's shell profile prints on start. */
const ENV_MARK = '__ORBIT_ENV__'

/** Variables that describe the probe's own shell process, not Chad's setup. */
const PROBE_VARS = new Set(['PWD', 'OLDPWD', 'SHLVL', '_'])

/**
 * The environment Chad's terminal has: his login shell started interactive and as a login shell (`-il`), so
 * .zprofile and .zshrc both run, where nvm, pnpm, LANG and the like are set. A plain `-l` shell misses those, and an
 * app opened from Finder has only a minimal environment. Rejects when the shell prints none within a minute.
 */
export function terminalEnv(shell = loginShell()): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    const probe = execFile(shell, ['-ilc', `printf '\\n${ENV_MARK}\\0'; env -0`], { encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: claudeChildEnv() }, (err, out) => {
      const at = out?.lastIndexOf(`${ENV_MARK}\0`) ?? -1
      if (at === -1) return reject(new Error(`Orbit could not read your shell's environment: ${err ? errorMessage(err) : 'it printed none'}`))
      const env: Record<string, string> = {}
      for (const entry of out.slice(at + ENV_MARK.length + 1).split('\0')) {
        const eq = entry.indexOf('=')
        if (eq > 0 && !PROBE_VARS.has(entry.slice(0, eq))) env[entry.slice(0, eq)] = entry.slice(eq + 1)
      }
      resolve(env)
    })
    // A profile that asks something (an update prompt) reads end of file instead of waiting out the timeout.
    probe.stdin?.end()
  })
}

/**
 * The script every command runs in: it evaluates the command, given apart as `$1` so nothing in it (a trailing
 * backslash, an open heredoc) can reach the rest, then exits with its status. The command is never the shell's last
 * step, so the shell never replaces itself with it (exec), and Stop can end the shell apart from the command. The
 * evaluated text shifts `$1` off first, so the command sees no arguments, as in a terminal; `$0` is the shell's name.
 */
export const SHELL_SCRIPT = 'eval "shift; $1"\nexit $?'

/** The terminal's environment, read once per launch; a failed read is tried again with the next command. */
let envRead: Promise<Record<string, string>> | null = null

/**
 * Starts reading the terminal's environment now, or returns the read under way: a profile that loads nvm can take
 * many seconds to start, so the composer starts it once a `!` is typed rather than when the command is sent.
 */
export function warmTerminalEnv(): Promise<Record<string, string>> {
  return (envRead ??= terminalEnv().catch((err: unknown) => {
    envRead = null
    throw err
  }))
}

/** How long a launch waits for the terminal's environment (adoptTerminalEnv) before going on with its own. */
const ENV_READ_MS = 10_000

/**
 * Variables a launch never takes from the shell, besides Electron's and Chromium's own (NOT_ADOPTED_PREFIXES): the
 * probe shell's (PROBE_VARS) and its terminal session's, NODE_OPTIONS (Orbit's fuses ignore it anyway), and the two
 * Orbit's launch decided on before the read: ORBIT_HOME (the data root, and so whether this launch manages the
 * approval hooks) and ORBIT_SMOKE.
 */
export const NOT_ADOPTED = new Set([...PROBE_VARS, 'TERM_SESSION_ID', 'NODE_OPTIONS', 'ORBIT_HOME', 'ORBIT_SMOKE'])
export const NOT_ADOPTED_PREFIXES = ['ELECTRON_', 'CHROME_']

/**
 * What of the shell's environment a launch takes over `current` (process.env): every variable but NOT_ADOPTED, the
 * Electron and Chromium ones, and an ORBIT_* this process already has (set by whoever started Orbit).
 */
export function adoptableEnv(shell: Record<string, string>, current: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(shell)) {
    if (NOT_ADOPTED.has(name) || NOT_ADOPTED_PREFIXES.some((p) => name.startsWith(p))) continue
    if (name.startsWith('ORBIT_') && current[name] !== undefined) continue
    out[name] = value
  }
  return out
}

/**
 * Makes the terminal's environment (terminalEnv's) Orbit's own, once at launch and before any CLI is looked up or
 * started, as VS Code does: an app opened from Finder or the Dock gets launchd's minimal environment, with no PATH to
 * ~/.local/bin (claude, agy), Homebrew or nvm, and none of what Chad's profile sets for the CLIs and Orbit's own path
 * helpers (CLAUDE_CONFIG_DIR, CODEX_HOME, API keys, NVM_DIR, LANG). Every CLI child inherits process.env. The shell's
 * variables go over the launch's (adoptableEnv); none is removed. A read that fails, finds no PATH or takes longer than
 * `timeoutMs` keeps the launch's environment, said in the log. Either way, ~/.local/bin then joins PATH (addLocalBin).
 */
export async function adoptTerminalEnv(
  read: () => Promise<Record<string, string>> = warmTerminalEnv,
  log: (message: string) => void = (m) => console.warn(m),
  timeoutMs = ENV_READ_MS,
): Promise<void> {
  try {
    const env = await withDeadline(read(), timeoutMs, `your shell gave no environment within ${timeoutMs / 1000}s`)
    if (!env['PATH']) throw new Error('your shell set no PATH')
    Object.assign(process.env, adoptableEnv(env, process.env))
  } catch (err) {
    log(`[orbit] keeping the launch environment (PATH ${process.env['PATH'] ?? 'none'}): ${errorMessage(err)}`)
  }
  addLocalBin(process.env)
}

/** Puts `dir` last on `env`'s PATH when it is not on it, so the terminal's own order still decides. */
export function addToPath(env: NodeJS.ProcessEnv, dir: string): void {
  const path = env['PATH'] ?? ''
  if (!path.split(delimiter).includes(dir)) env['PATH'] = path ? `${path}${delimiter}${dir}` : dir
}

/**
 * ~/.local/bin on `env`'s PATH when it exists there: the Claude Code and Antigravity installers put their CLIs in it, and
 * the Claude one edits no shell profile, so a terminal's PATH may lack it and an agent installed from Orbit would be gone
 * after a relaunch. The home is `env`'s HOME (the terminal's, once adopted); without one, nothing changes.
 */
export function addLocalBin(env: NodeJS.ProcessEnv): void {
  const home = env['HOME']
  if (!home) return
  const dir = join(home, '.local', 'bin')
  if (existsSync(dir)) addToPath(env, dir)
}

/**
 * Reads the terminal's environment again and makes it Orbit's own (adoptTerminalEnv), for after something changed it (an
 * agent installed from Orbit, whose installer may have edited the shell's profile). Commands started after it use the
 * new read too.
 */
export async function rereadTerminalEnv(log?: (message: string) => void): Promise<void> {
  envRead = null
  await adoptTerminalEnv(warmTerminalEnv, log)
}

/**
 * The command in Chad's login shell (SHELL_SCRIPT, `-c`) with his terminal's environment (terminalEnv), in `cwd`,
 * without the session ties Orbit may have inherited (claudeChildEnv). Not a login shell itself: macOS's /etc/zprofile
 * would reorder that PATH. Its own process group (detached), so Stop ends a whole pipeline; no stdin, so a command that
 * asks for input reads end of file instead of hanging.
 */
export const spawnLoginShell: SpawnShell = (command, cwd) => loginShellWith(claudeChildEnv, command, cwd)

/** A session's `!` command: spawnLoginShell with the artifact tools on, as for the session itself (claudeSessionEnv). */
export const spawnSessionShell: SpawnShell = (command, cwd) => loginShellWith(claudeSessionEnv, command, cwd)

async function loginShellWith(envOf: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv, command: string, cwd: string): Promise<ShellChild> {
  const env = envOf(await warmTerminalEnv())
  const shell = loginShell()
  return spawn(shell, ['-c', SHELL_SCRIPT, basename(shell), command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
}

/**
 * The start of an escape sequence up to its end: a control sequence (colors, cursor moves); an OS command (hyperlinks),
 * whose body never runs across a line, so a stray opener is no sequence; a short one (`\x1b(B` charset, `\x1b7`).
 */
const CSI = String.raw`\x1b\[[0-?]*[ -/]*`
const OSC = String.raw`\x1b\][^\x07\x1b\n]*`
const SHORT = String.raw`\x1b[ -/]*`

/** Escape sequences (colors, cursor moves, hyperlinks) a command may write without a terminal; the thread shows plain text. */
const ANSI_RE = new RegExp(String.raw`${CSI}[@-~]|${OSC}(?:\x07|\x1b\\)|${SHORT}[0-~]`, 'g')

/** `text` without its escape sequences (ANSI_RE): a command's output, or a log line, as plain text. */
export const stripAnsi = (text: string): string => text.replace(ANSI_RE, '')

/** What a chunk may end with that the next one finishes: an escape sequence under way, or a `\r` before its `\n`. */
const UNFINISHED_RE = new RegExp(String.raw`(?:${CSI}|${OSC}\x1b?|${SHORT}|\r)$`)

/** The most held back for the next chunk; an unfinished sequence longer than this is output as it is. */
const UNFINISHED_MAX = 4096

/** Whether a string's last code unit opens a surrogate pair (so cutting after it would split a character). */
const endsInHighSurrogate = (s: string): boolean => /[\uD800-\uDBFF]$/.test(s)

/**
 * One stream's output kept within SHELL_OUTPUT_MAX as it arrives, escape sequences already stripped: its head, and a
 * rolling tail, with how much was cut between them, so a command that writes without end never holds more than the
 * bound. Cuts fall between characters, never inside one. An escape sequence or CRLF split across chunks is held until
 * the next chunk completes it, or the stream ends (finish).
 */
class Bounded {
  private head = ''
  private tail = ''
  private cut = 0
  /** The end of the last chunk, held for the next (UNFINISHED_RE). */
  private held = ''
  /** The visible text, kept until more output comes. */
  private shown: string | null = ''

  add(chunk: string): void {
    chunk = this.held + chunk
    // Only the end can be unfinished, so only its last UNFINISHED_MAX characters are searched.
    this.held = UNFINISHED_RE.exec(chunk.length > UNFINISHED_MAX ? chunk.slice(-UNFINISHED_MAX) : chunk)?.[0] ?? ''
    this.keep(chunk.slice(0, chunk.length - this.held.length))
  }

  /** The stream ended: a held `\r` is output after all; an escape sequence it never finished goes, as in a terminal. */
  finish(): void {
    if (this.held === '\r') this.keep(this.held)
    this.held = ''
  }

  private keep(chunk: string): void {
    if (!chunk) return
    chunk = stripAnsi(chunk).replace(/\r\n/g, '\n')
    const half = Math.floor(SHELL_OUTPUT_MAX / 2)
    if (this.head.length < half) {
      let room = half - this.head.length
      if (endsInHighSurrogate(chunk.slice(0, room))) room--
      this.head += chunk.slice(0, room)
      chunk = chunk.slice(room)
    }
    this.tail += chunk
    if (this.tail.length > half) {
      let from = this.tail.length - half
      if (endsInHighSurrogate(this.tail.slice(0, from))) from++
      this.cut += from
      this.tail = this.tail.slice(from)
    }
    this.shown = null
  }

  text(): string {
    this.shown ??= this.cut ? this.head + truncationMarker(this.cut) + this.tail : this.head + this.tail
    return this.shown
  }
}

interface Live {
  /** Its output fields are filled in once it ends (snapshot reads the live streams until then). */
  run: ShellRun
  /** Null until it started, and once it ended. */
  child: ShellChild | null
  stdout: Bounded
  stderr: Bounded
  /** Ends it, with what to record (once). */
  end(patch: Partial<ShellRun>): void
  /** The kill that follows a Stop the command ignored. */
  forceKill: ReturnType<typeof setTimeout> | null
}

/** How long a stopped command has to end before it is killed outright. */
const FORCE_KILL_MS = 3000
/** At most one change per session in this window while output streams. */
const OUTPUT_BROADCAST_MS = 200

/**
 * Shell commands Chad runs from a session's composer (`!cmd`), by session key: started at once, their output read
 * as it comes (bounded), and kept until his next message to the session carries them to the agent (carry). Running
 * one starts no turn. Each change hands the session's commands to `changed` (throttled while output streams). Held in
 * memory, like held replies: a quit stops any still running and drops the rest.
 */
export class ShellRuns {
  private readonly bySession = new Map<string, Live[]>()
  private readonly changed: (key: string) => void

  constructor(
    changed: (key: string, shells: ShellRun[]) => void,
    private readonly spawnShell: SpawnShell = spawnSessionShell,
  ) {
    this.changed = throttleByKey((key) => changed(key, this.list(key)), OUTPUT_BROADCAST_MS)
  }

  /** How many commands are running now, across every session (the quit guard counts them). */
  activeCount(): number {
    let n = 0
    for (const lives of this.bySession.values()) for (const l of lives) if (l.run.running) n++
    return n
  }

  /** Every command kept for the session, oldest first, running ones included. */
  list(key: string): ShellRun[] {
    return (this.bySession.get(key) ?? []).map(snapshot)
  }

  /** Runs `command` in `cwd` for the session; the thread hears of it at once and as its output comes. */
  start(key: string, cwd: string, command: string): ShellRun {
    const run: ShellRun = { id: randomUUID(), command, stdout: '', stderr: '', exitCode: null, signal: null, error: null, stopped: false, running: true }
    const live: Live = {
      run,
      child: null,
      stdout: new Bounded(),
      stderr: new Bounded(),
      forceKill: null,
      end: (patch) => {
        if (!run.running) return
        live.stdout.finish()
        live.stderr.finish()
        // Its output is final now: read once, not on every list.
        Object.assign(run, patch, { running: false, stdout: live.stdout.text(), stderr: live.stderr.text() })
        // A stopped command's group keeps its forced kill: the shell closing says nothing of what it started.
        if (live.forceKill && !run.stopped) clearTimeout(live.forceKill)
        live.child = null
        this.changed(key)
      },
    }
    this.bySession.set(key, [...(this.bySession.get(key) ?? []), live])
    void this.launch(key, live, command, cwd)
    this.changed(key)
    return snapshot(live)
  }

  /** Starts the command's process and reads it; one stopped before it started is killed as it starts. */
  private async launch(key: string, live: Live, command: string, cwd: string): Promise<void> {
    try {
      const child = await this.spawnShell(command, cwd)
      if (live.run.stopped) return signalGroup(child, 'SIGKILL')
      live.child = child
      // Whole characters only: a chunk may end inside one.
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        live.stdout.add(chunk)
        this.changed(key)
      })
      child.stderr.on('data', (chunk: string) => {
        live.stderr.add(chunk)
        this.changed(key)
      })
      child.on('error', (err) => live.end({ error: errorMessage(err) }))
      child.on('close', (code, signal) => live.end({ exitCode: code, signal }))
    } catch (err) {
      live.end({ error: errorMessage(err) })
    }
  }

  /**
   * Stops the commands running in the session: the shell is killed first, so it runs nothing after the running part
   * (`a; b` never runs b), then what it started (its process group) gets SIGTERM to clean up, and is killed outright
   * if it still runs FORCE_KILL_MS later. SIGINT is no use here: a process may inherit it ignored. One not started yet
   * ends at once. With `id`, only that command.
   */
  stop(key: string, id?: string): void {
    for (const live of this.bySession.get(key) ?? []) {
      if (!live.run.running || live.run.stopped || (id !== undefined && live.run.id !== id)) continue
      live.run.stopped = true
      const child = live.child
      if (!child) {
        live.end({})
        continue
      }
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      signalGroup(child, 'SIGTERM')
      live.forceKill = setTimeout(() => signalGroup(child, 'SIGKILL'), FORCE_KILL_MS)
      live.forceKill.unref?.()
    }
  }

  /**
   * Sends the session's next message with the commands it carries (the finished ones, oldest first). Once it is sent,
   * or `recorded` says a refusal came after the session recorded it, they are the record's and are forgotten.
   */
  async carry<T>(key: string, send: (shells: ShellRun[]) => Promise<T>, recorded: (err: unknown) => boolean): Promise<T> {
    const carried = (this.bySession.get(key) ?? []).filter((l) => !l.run.running).map(snapshot)
    const ids = carried.map((r) => r.id)
    try {
      const sent = await send(carried)
      this.consume(key, ids)
      return sent
    } catch (err) {
      if (recorded(err)) this.consume(key, ids)
      throw err
    }
  }

  /** Takes back finished commands a message failed to carry (a held reply's), ahead of the session's own. */
  restore(key: string, runs: readonly ShellRun[]): void {
    if (!runs.length) return
    const back = runs.map((run): Live => ({ run: { ...run }, child: null, stdout: new Bounded(), stderr: new Bounded(), forceKill: null, end: () => {} }))
    this.bySession.set(key, [...back, ...(this.bySession.get(key) ?? [])])
    this.changed(key)
  }

  private consume(key: string, ids: readonly string[]): void {
    if (!ids.length) return
    const left = (this.bySession.get(key) ?? []).filter((l) => !ids.includes(l.run.id))
    if (left.length) this.bySession.set(key, left)
    else this.bySession.delete(key)
    this.changed(key)
  }

  /** Stops every command (quit): running ones are killed, and ones still waiting to start never do. */
  dispose(): void {
    for (const lives of this.bySession.values()) {
      for (const l of lives) {
        if (!l.run.running) continue
        l.run.stopped = true
        if (l.child) signalGroup(l.child, 'SIGKILL')
      }
    }
  }
}

/** How a process that ran to its end ended, and what it printed (both streams, as they came, within SHELL_OUTPUT_MAX). */
export interface Ran {
  /** Null when a signal ended it. */
  code: number | null
  output: string
}

/**
 * Reads a started process to its end: its output, both streams together as they came, kept within SHELL_OUTPUT_MAX and
 * stripped of escape sequences. Rejects only when the process could not start. `stop` is its Stop: once it aborts (or
 * if it already has), the process's group (its own when started `detached`, else the process) is SIGKILLed and the read
 * answers at once, code null, with the output so far, so nothing the process left holding its pipes keeps it waiting.
 */
export function readToEnd(child: ShellChild, stop?: AbortSignal): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const out = new Bounded()
    let settled = false
    const settle = (end: () => void) => {
      if (settled) return
      settled = true
      stop?.removeEventListener('abort', stopped)
      end()
    }
    const ended = (code: number | null) =>
      settle(() => {
        out.finish()
        resolve({ code, output: out.text() })
      })
    function stopped() {
      signalGroup(child, 'SIGKILL')
      ended(null)
    }
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8')
      stream.on('data', (chunk: string) => !settled && out.add(chunk))
    }
    child.on('error', (err) => settle(() => reject(err)))
    child.on('close', (code) => ended(code))
    if (stop?.aborted) stopped()
    else stop?.addEventListener('abort', stopped, { once: true })
  })
}

/** A command as the thread reads it: a running one's output so far, a finished one as it ended. */
const snapshot = (l: Live): ShellRun => (l.run.running ? { ...l.run, stdout: l.stdout.text(), stderr: l.stderr.text() } : { ...l.run })

/** Signals a command's process group, else the process itself; one already gone is fine. */
export function signalGroup(child: ShellChild, sig: NodeJS.Signals): void {
  try {
    if (child.pid) process.kill(-child.pid, sig)
    else child.kill(sig)
  } catch {
    try {
      child.kill(sig)
    } catch {
      /* already gone */
    }
  }
}
