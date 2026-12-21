import { execFile } from 'node:child_process'
import { watch as fsWatch } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { errorMessage } from '../../shared/errors'
import { isMissing } from '../fsErrors'
import { isInside } from '../paths'

/** How often the known holders' pids are checked for an exit, while there are any. */
export const LIVENESS_CHECK_MS = 2_000
/** Writes to the registry folder within this window are read as one change. */
export const REGISTRY_DEBOUNCE_MS = 100
/** How long one `ps -E` reading of the desktop sessions serves the fallback. */
export const HOST_PS_TTL_MS = 10_000

/** Where each running Claude CLI keeps its record (`<pid>.json`): $CLAUDE_SESSIONS_REGISTRY_DIR, else ~/.claude/sessions. */
export function claudeSessionsRegistryDir(env: NodeJS.ProcessEnv = process.env): string {
  return env['CLAUDE_SESSIONS_REGISTRY_DIR'] || join(homedir(), '.claude', 'sessions')
}

/** A running Claude CLI, as its registry record names it. */
export interface SessionHolder {
  pid: number
  /** The CLI session id it holds: the transcript's name, Orbit's native ref. */
  sessionId: string
  /** The Claude desktop session (local_…) it runs for; null for one started in a terminal. */
  hostSessionId: string | null
  /** Its cross-session inbox, a Unix socket; null when it has none. */
  socketPath: string | null
  peerProtocol: number | null
  /** 'interactive' for a session a person drives (desktop or terminal). */
  kind: string | null
  /** Claude's short background job id, the argument to `claude attach`. */
  jobId?: string
  /** When the process started, as `ps -o lstart` prints it in UTC; null when the record has none. */
  procStart: string | null
  /** Its pid runs now and started at procStart: the record is not left over from an exited process. */
  verified: boolean
}

// A terminal can share a background session with Orbit. A desktop host or a foreground CLI has no such attachment.
export function backgroundJob(holder: SessionHolder | null): string | undefined {
  return holder?.verified && holder.kind === 'bg' && !holder.hostSessionId ? holder.jobId : undefined
}

type HolderRecord = Omit<SessionHolder, 'verified'>

/**
 * Read only: the registry's records (`<pid>.json` only; the `.key` files beside them are secrets and never opened). A
 * record that is unreadable, malformed, or not named for its own pid is skipped. A missing folder is no records.
 */
export async function readRegistry(dir: string): Promise<HolderRecord[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (err) {
    if (isMissing(err)) return []
    throw err
  }
  const read = async (name: string): Promise<HolderRecord | null> => {
    let raw: Record<string, unknown>
    try {
      raw = JSON.parse(await readFile(join(dir, name), 'utf8')) as Record<string, unknown>
    } catch {
      return null
    }
    const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
    const { pid, sessionId } = raw
    if (typeof pid !== 'number' || `${pid}.json` !== name || typeof sessionId !== 'string' || !sessionId) return null
    return {
      pid,
      sessionId,
      hostSessionId: str(raw['hostSessionId']),
      socketPath: str(raw['messagingSocketPath']),
      peerProtocol: typeof raw['peerProtocol'] === 'number' ? raw['peerProtocol'] : null,
      kind: str(raw['kind']),
      ...(typeof raw['jobId'] === 'string' && /^[a-f0-9]{8}$/.test(raw['jobId']) ? { jobId: raw['jobId'] } : {}),
      procStart: str(raw['procStart']),
    }
  }
  const records = await Promise.all(names.filter((n) => /^\d+\.json$/.test(n)).map(read))
  return records.filter((r) => r !== null)
}

/** Read only: `ps` with these arguments; its output, or null when it fails. ps exits 1 when no pid it was asked about exists. */
export async function ps(args: string[], env?: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    return (await promisify(execFile)('ps', args, { maxBuffer: 64 * 1024 * 1024, timeout: 5_000, ...(env ? { env } : {}) })).stdout
  } catch (err) {
    const e = err as { code?: unknown; stdout?: unknown }
    return e.code === 1 && typeof e.stdout === 'string' ? e.stdout : null
  }
}

/** Room for every process's full command line in one listing. */
const LISTING_BYTES = 64 * 1024 * 1024

/**
 * Runs a system-wide listing program from / (so lsof never counts itself inside a folder asked about) to its end, with
 * no time limit: process starts wait on the process. Exit 1 with output is a partial listing (lsof could not read some
 * processes); any other failure rejects, so a failed listing never passes as "nothing running".
 */
function listing(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(command, args, { cwd: '/', encoding: 'utf8', maxBuffer: LISTING_BYTES }, (err, out) => {
      if (err && !((err as { code?: unknown }).code === 1 && out)) return reject(err)
      resolve(out)
    }),
  )
}

/** A process as ps lists it. */
export interface ListedProcess {
  ppid: number
  pgid: number
  /** Its whole command line. */
  command: string
}

/** Every process at one moment (listProcesses). */
export interface ProcessListing {
  table: Map<number, ListedProcess>
  /** The working folder of each process lsof could read, by pid, as lsof reports it (the resolved path). */
  cwds: Map<number, string>
  /** Orbit's own process and its ancestors. */
  ours: Set<number>
}

/** Read only: every process with its parent, group and command line (one ps), and its working folder (one lsof). */
export async function listProcesses(): Promise<ProcessListing> {
  const [procs, folders] = await Promise.all([
    listing('/bin/ps', ['-A', '-ww', '-o', 'pid=,ppid=,pgid=,command=']),
    listing('/usr/sbin/lsof', ['-b', '-w', '-d', 'cwd', '-Fpn']),
  ])
  const table = new Map<number, ListedProcess>()
  for (const line of procs.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s(.*)$/.exec(line)
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), pgid: Number(m[3]), command: m[4]! })
  }
  const cwds = new Map<number, string>()
  let pid = 0
  for (const line of folders.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n')) cwds.set(pid, line.slice(1))
  }
  const ours = new Set<number>()
  for (let p = process.pid; p > 1 && !ours.has(p); p = table.get(p)?.ppid ?? 0) ours.add(p)
  return { table, cwds, ours }
}

/**
 * How many processes outside Orbit's own ancestry have their working folder in `path` (a real path, as lsof reports
 * them) or below it, counted from `listing` (a new one by default).
 */
export async function processesIn(path: string, listing: Promise<ProcessListing> = listProcesses()): Promise<number> {
  const { cwds, ours } = await listing.catch((err: unknown) => {
    throw new Error(`Could not list processes to check that nothing runs in the worktree: ${errorMessage(err)}`)
  })
  return [...cwds].filter(([pid, cwd]) => !ours.has(pid) && isInside(path, cwd)).length
}

/** One spelling of a start time: ps pads a one-digit day with a space, the record may not. */
const normalizeStart = (s: string): string => s.trim().replace(/\s+/g, ' ')

/** `ps` lines of a pid and the rest of the line: `[pid, rest]` for each. */
const pidLines = (out: string): [number, string][] =>
  out.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line)
    return m ? [[Number(m[1]), m[2]!] as [number, string]] : []
  })

/** Read only: each pid's start time as `ps -o lstart` prints it in UTC (how the CLI records procStart); null when ps fails. */
export async function readProcStarts(pids: number[]): Promise<Map<number, string> | null> {
  if (!pids.length) return new Map()
  const out = await ps(['-o', 'pid=,lstart=', '-p', pids.join(',')], { ...process.env, TZ: 'UTC' })
  return out === null ? null : new Map(pidLines(out).map(([pid, start]) => [pid, normalizeStart(start)]))
}

/** How the Claude desktop app marks the CLI process it runs for a session: its own session id, in the environment. */
const HOST_SESSION_RE = /\bCLAUDE_CODE_HOST_SESSION_ID=(local_[\w-]+)/g

/**
 * The desktop session ids (local_…) a Claude CLI runs for: CLAUDE_CODE_HOST_SESSION_ID in a process's environment
 * (`envs`, `ps -E` lines of pid and args), counted only where that process's executable (`exes`, `ps` lines of pid and
 * comm, its path) is a `claude` CLI. Everything a session starts inherits the variable, and a child left running (a
 * dev server, a shell) outlives the CLI: read as a holder, it would keep a closed session looking open.
 */
export function hostSessionIds(envs: string, exes: string): Set<string> {
  const claude = new Set(pidLines(exes).filter(([, exe]) => basename(exe) === 'claude').map(([pid]) => pid))
  const ids = new Set<string>()
  for (const [pid, rest] of pidLines(envs)) {
    // ps -E prints the environment after the args, so the last mention is the process's own (an arg can name one too).
    const id = claude.has(pid) ? Array.from(rest.matchAll(HOST_SESSION_RE)).at(-1)?.[1] : undefined
    if (id) ids.add(id)
  }
  return ids
}

/**
 * Read only: the desktop sessions a Claude CLI runs for now, from the environment `ps -E` shows for the user's own
 * processes (the desktop app starts each session's CLI with CLAUDE_CODE_HOST_SESSION_ID) and each process's executable.
 * Null when unreadable.
 */
export async function runningHostSessions(): Promise<Set<string> | null> {
  const [envs, exes] = await Promise.all([ps(['-E', '-ww', '-axo', 'pid=,args=']), ps(['-axo', 'pid=,comm='])])
  return envs === null || exes === null ? null : hostSessionIds(envs, exes)
}

/**
 * Whether a process with this pid exists now, without signalling it: kill(pid, 0) only checks. ESRCH means it is gone;
 * EPERM means it exists but belongs to someone else, so it is alive.
 */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** What the live sessions read at one moment. */
export class LiveSnapshot {
  constructor(
    /** Holders by the session id they hold. */
    readonly holders: ReadonlyMap<string, SessionHolder>,
    /** Desktop sessions (local_…) a process runs for, found only by the `ps -E` fallback: a CLI too old to register. */
    readonly unregisteredDesktop: ReadonlySet<string> = new Set(),
  ) {}

  /** Whether a live process holds the session: its registry record, or for a desktop session with none, the fallback. */
  isRunning(nativeRef: string, desktopSessionId: string | null): boolean {
    return this.holders.has(nativeRef) || (desktopSessionId !== null && this.unregisteredDesktop.has(desktopSessionId))
  }
}

export interface LivenessDeps {
  /** The live CLIs' registry folder, read when used (the launch builds this before the terminal's environment is in). */
  registryDir: () => string
  readRegistry?: (dir: string) => Promise<HolderRecord[]>
  procStarts?: (pids: number[]) => Promise<Map<number, string> | null>
  alive?: (pid: number) => boolean
  /** The `ps -E` fallback (runningHostSessions); null when unreadable. Absent: none. */
  hostSessions?: () => Promise<Set<string> | null>
  /**
   * Pids of Orbit's own CLI children (live, or ended a moment ago): their registry records are Orbit's, never another
   * process holding a session. Default: none.
   */
  ownPids?: () => ReadonlySet<number>
  /** The first registry read: the sessions it shows held (every other one is not). */
  onFirstRead?: (held: ReadonlySet<string>) => void
  /** Sessions a live process now holds (`started`) or no longer does (`gone`), by native ref. */
  onChange: (started: string[], gone: string[], attachmentChanged: string[]) => void
  /**
   * The holders of the sessions a read found newly held, after onChange; the first read reports every session held
   * then. Optional.
   */
  onStarted?: (started: SessionHolder[]) => void
  /** Default: fs.watch on the registry folder. */
  watch?: (dir: string, onChange: () => void) => { close(): void }
  now?: () => number
  intervalMs?: number
  debounceMs?: number
}

/**
 * Which Claude sessions a live CLI holds now, desktop and terminal alike, without a minute's wait. The primary source
 * is the registry each CLI keeps while it runs (`~/.claude/sessions/<pid>.json`): the folder is watched, so a session
 * opening or closing reaches the board within moments, and a record counts only while its pid runs and started when the
 * record says (a crash leaves a record behind; a reused pid starts later). Orbit's own CLI children are never holders. A pid's start is asked of ps once while it
 * runs. While any holder is known, every holder's pid is checked with kill(pid, 0) every LIVENESS_CHECK_MS, so an exit
 * that leaves its record behind shows within seconds. `ps -E` is only a fallback for desktop sessions no record
 * accounts for, read at most once per HOST_PS_TTL_MS. Read only: it never signals a process and never opens a `.key`.
 */
export class ClaudeLiveness {
  private holders = new Map<string, SessionHolder>()
  private known = false
  /** Start times ps confirmed, as `pid:procStart`: asked about once while the pid runs. */
  private verifiedStarts = new Set<string>()
  private hosts: { at: number; ids: Set<string> | null } | null = null
  private reading: Promise<Map<string, SessionHolder> | null> | null = null
  private readAgain: Promise<Map<string, SessionHolder> | null> | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private debounce: ReturnType<typeof setTimeout> | null = null
  private watcher: { close(): void } | null = null
  private started = false
  private readonly alive: (pid: number) => boolean
  private readonly now: () => number

  constructor(private readonly deps: LivenessDeps) {
    this.alive = deps.alive ?? pidAlive
    this.now = deps.now ?? Date.now
  }

  /**
   * Reads the registry now and reports what changed since the last read; with `desktopSessionIds`, those no record
   * accounts for are looked for with the `ps -E` fallback. Null when the registry cannot be read (the holders known
   * before stay).
   */
  async refresh(desktopSessionIds: Iterable<string> = []): Promise<LiveSnapshot | null> {
    const holders = await this.readHolders()
    if (!holders) return null
    const registered = new Set([...holders.values()].flatMap((h) => (h.hostSessionId ? [h.hostSessionId] : [])))
    const unaccounted = [...desktopSessionIds].filter((id) => !registered.has(id))
    const host = unaccounted.length ? await this.hostSessions() : null
    return new LiveSnapshot(holders, new Set(unaccounted.filter((id) => host?.has(id))))
  }

  /**
   * One registry read at a time: a call while one runs gets that read, and one more read follows it (a write may have
   * landed after it began). Publishes what changed; null when the registry cannot be read.
   */
  private readHolders(): Promise<Map<string, SessionHolder> | null> {
    if (this.reading) {
      this.readAgain ??= this.reading.then(() => {
        this.readAgain = null
        return this.readHolders()
      })
      return this.readAgain
    }
    this.reading = this.readOnce().finally(() => (this.reading = null))
    return this.reading
  }

  private async readOnce(): Promise<Map<string, SessionHolder> | null> {
    let records: HolderRecord[]
    try {
      records = await (this.deps.readRegistry ?? readRegistry)(this.deps.registryDir())
    } catch {
      return null
    }
    const key = (r: HolderRecord) => `${r.pid}:${r.procStart ?? ''}`
    const own = this.deps.ownPids?.() ?? new Set<number>()
    const running = records.filter((r) => !own.has(r.pid) && this.alive(r.pid))
    const unchecked = running.filter((r) => r.procStart !== null && !this.verifiedStarts.has(key(r)))
    const starts = unchecked.length ? await (this.deps.procStarts ?? readProcStarts)(unchecked.map((r) => r.pid)) : null
    const holders = new Map<string, SessionHolder>()
    for (const r of running) {
      let verified = this.verifiedStarts.has(key(r))
      if (!verified && r.procStart !== null && starts) {
        // Gone since the check, or another process on a reused pid: the record's CLI is not running.
        if (starts.get(r.pid) !== normalizeStart(r.procStart)) continue
        this.verifiedStarts.add(key(r))
        verified = true
      }
      const prev = holders.get(r.sessionId)
      // Two records for one session (a resume beside the original): a verified one wins over one that is not.
      if (!prev || (verified && !prev.verified)) holders.set(r.sessionId, { ...r, verified })
    }
    this.publish(holders)
    return holders
  }

  /** The `ps -E` fallback, read again only once its last reading is HOST_PS_TTL_MS old. */
  private async hostSessions(): Promise<Set<string> | null> {
    if (!this.deps.hostSessions) return null
    if (this.hosts && this.now() - this.hosts.at < HOST_PS_TTL_MS) return this.hosts.ids
    const ids = await this.deps.hostSessions()
    this.hosts = { at: this.now(), ids }
    return ids
  }

  private publish(next: Map<string, SessionHolder>): void {
    if (!this.known) this.deps.onFirstRead?.(new Set(next.keys()))
    const started = [...next.keys()].filter((ref) => !this.holders.has(ref))
    const gone = this.known ? [...this.holders.keys()].filter((ref) => !next.has(ref)) : []
    // The same session can move between a foreground CLI and a shared job between reads.
    const attachmentChanged = [...next].flatMap(([ref, holder]) => {
      const previous = this.holders.get(ref)
      return previous && backgroundJob(previous) !== backgroundJob(holder) ? [ref] : []
    })
    const pids = new Set([...next.values()].map((h) => String(h.pid)))
    for (const k of this.verifiedStarts) if (!pids.has(k.slice(0, k.indexOf(':')))) this.verifiedStarts.delete(k)
    this.holders = next
    this.known = true
    this.arm()
    if (started.length || gone.length || attachmentChanged.length) this.deps.onChange(started, gone, attachmentChanged)
    if (started.length) this.deps.onStarted?.(started.map((ref) => next.get(ref)!))
  }

  /** The holder of this session as last read; null when none is known. */
  holder(nativeRef: string): SessionHolder | null {
    return this.holders.get(nativeRef) ?? null
  }

  /** Checks every known holder's pid; the holders whose process is gone are published as gone. */
  check(): void {
    const next = new Map([...this.holders].filter(([, h]) => this.alive(h.pid)))
    if (next.size !== this.holders.size) this.publish(next)
  }

  /** Runs the exit check only while there are holders to check. */
  private arm(): void {
    if (this.started && this.holders.size && !this.timer) {
      this.timer = setInterval(() => this.check(), this.deps.intervalMs ?? LIVENESS_CHECK_MS)
      this.timer.unref?.()
    } else if ((!this.started || !this.holders.size) && this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** Watches the registry folder, and checks holders' pids while there are any; reads the registry once now. */
  start(): void {
    if (this.started) return
    this.started = true
    const watch = this.deps.watch ?? ((dir, cb) => fsWatch(dir, { persistent: false }, () => cb()))
    try {
      this.watcher = watch(this.deps.registryDir(), () => this.changed())
    } catch {
      // A registry folder that does not exist yet: the scans' refreshes still read it.
      this.watcher = null
    }
    this.arm()
    void this.refresh()
  }

  private changed(): void {
    if (this.debounce) clearTimeout(this.debounce)
    this.debounce = setTimeout(() => {
      this.debounce = null
      void this.refresh()
    }, this.deps.debounceMs ?? REGISTRY_DEBOUNCE_MS)
    this.debounce.unref?.()
  }

  stop(): void {
    this.started = false
    this.arm()
    if (this.debounce) clearTimeout(this.debounce)
    this.watcher?.close()
    this.debounce = this.watcher = null
  }
}
