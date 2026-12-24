/**
 * The Codex watcher, the keeper's `codex-watch` mode. Orbit starts it with its first Codex turn of a launch (and again
 * after a launch takes back turns still running), so it runs whether Orbit quits or crashes. It connects to Orbit's
 * app-server and, every POLL_MS and on each status change, checks whether Orbit runs. While Orbit runs that is all it
 * does: it reads and resumes no thread, so one client at a time takes a thread's requests. Once Orbit is gone (no
 * presence file names a live Orbit) it reads which loaded threads have a turn running and resumes them, so the server
 * sends each pending request to it, can notify about requests and turn outcomes (it never answers a request: the
 * server sends it again to Orbit's next connection), and once no loaded thread has a turn running stops the server and
 * exits. A thread whose state cannot be read is kept as unknown and read again later, and the server is never stopped
 * while any thread is unknown. Orbit stops the watcher before it connects at its next launch (stopCodexWatcher). See
 * the detached runs spec. Electron-free: the keeper process runs it.
 */
import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { errorMessage } from '../../shared/errors'
import { isRecord } from '../../shared/guards'
import type { WorkNoticeKey } from '../../shared/workNotices'
import { isProcess, ownProcessInfo } from '../detached'
import { writePrivateJson } from '../fsAtomic'
import { isMissing } from '../fsErrors'
import { parseJsonObject, readJsonObjectSync } from '../jsonl'
import { pidAlive } from '../outside/liveness'
import { orbitHome } from '../paths'
import { coalesced } from '../serial'
import { retryWhile } from '../timeout'
import { ASK_METHODS, isApprovalQuestionId, MCP_ELICITATION_METHOD, QUESTION_METHOD, requestKey } from '../providers/codex/requests'
import { connectorApproval } from '../providers/codex/approvals'
import type { McpServerElicitationRequestParams } from '../providers/codex/protocol/v2/McpServerElicitationRequestParams'
import {
  CODEX_INITIALIZE,
  codexServerSocket,
  connectCodexServer,
  loadedThreadIds,
  NO_THREAD_RE,
  readCodexServerRecord,
  recordedServerRunning,
  stopCodexServer,
  timedRequest,
  UntrustedSocketError,
} from '../providers/codex/server'
import type { WsLines } from '../providers/codex/wsLines'
import { JsonRpcClient, JsonRpcError } from '../providers/jsonrpc'
import type { ThreadReadResponse } from '../providers/codex/protocol/v2/ThreadReadResponse'
import type { ThreadTurnsListResponse } from '../providers/codex/protocol/v2/ThreadTurnsListResponse'
import type { Notify } from './notify'
import { readTrustedFile } from './trust'

/** What Orbit gives the watcher on its stdin (keeper.ts runKeeper). */
export interface CodexWatchConfig {
  /** How often the threads are read again; tests shorten it. */
  pollMs?: number
  /** Each thread's run title as Orbit knew it at the start; later ones come in the titles file (readCodexWatchTitles). */
  titles?: Record<string, string>
}

/** The watcher's outside world; tests inject their own. */
export interface CodexWatchDeps {
  notify: Notify<() => string>
  exit(code: number): void
  log(message: string): void
  /** Whether Orbit runs now. Default: a presence file names a live Orbit (orbitRunning). */
  orbitRunning?: () => Promise<boolean>
}

/** The watcher, as it records itself once its launcher check passed: its pid, when it started, and its exact command line. */
export interface CodexWatcherRecord {
  pid: number
  startedAt: string
  command: string
}

/** One Orbit while it uses its app-server, as it records itself at connect: its pid and when it started. */
export interface OrbitPresence {
  pid: number
  startedAt: string
}

/** The watcher's record (CodexWatcherRecord), 0600. */
export const codexWatcherPidPath = (): string => join(orbitHome(), 'codex-watcher.json')

/** The watcher's own output, 0600. It names threads by id only. */
export const codexWatcherLogPath = (): string => join(orbitHome(), 'codex-watcher.log')

/** The watcher's own Chromium profile (mode.ts keeperProfileDir); there is one watcher at a time. */
export const codexWatcherProfileDir = (): string => join(orbitHome(), 'codex-watcher-chromium')

/**
 * Each thread's run title, for the watcher's notifications: written by Orbit (0600) as turns start, holding only the
 * threads busy or starting then (watcher.ts recordTitles), so it never grows; read when a notification is due, never
 * written or removed by the watcher. The titles a watcher starts with come on its stdin; this file carries only the ones
 * recorded after, and only changes the text of a notification, never what the watcher does, so it is read from a file
 * (trust.ts readTrustedFile).
 */
export const codexWatchTitlesPath = (): string => join(orbitHome(), 'codex-watch-titles.json')

/**
 * Where each Orbit using the app-server records its presence, one 0600 file per process (orbitPresencePath): two builds
 * on one ORBIT_HOME each keep their own, so one quitting never reads as the other gone.
 */
export const codexOrbitsDir = (): string => join(orbitHome(), 'codex-orbits')

/** One Orbit's presence file: `<pid>-<start ms>.json`, so a pid the system gave to another process gets a file of its own. */
export const orbitPresencePath = (p: OrbitPresence): string => join(codexOrbitsDir(), `${p.pid}-${Date.parse(p.startedAt)}.json`)

const readJson = (path: string): Record<string, unknown> | null => readJsonObjectSync<Record<string, unknown>>(path)

/** The recorded watcher pid, or null when none is recorded. */
export function readCodexWatcherPid(): number | null {
  const pid = readJson(codexWatcherPidPath())?.['pid']
  return Number.isInteger(pid) ? (pid as number) : null
}

/** The recorded watcher, or null when none is recorded (or the record lacks what tells it apart from another process). */
export function readCodexWatcherRecord(): CodexWatcherRecord | null {
  const r = readJson(codexWatcherPidPath())
  const valid = r && Number.isInteger(r['pid']) && typeof r['startedAt'] === 'string' && typeof r['command'] === 'string'
  return valid ? (r as unknown as CodexWatcherRecord) : null
}

/**
 * Each thread's run title, as Orbit last wrote them; none when it wrote none, or when the file is not one only this
 * user could have written (trust.ts readTrustedFile: a 0600 file of this user's, no symlink), which `untrusted` hears.
 */
export function readCodexWatchTitles(untrusted: (reason: string) => void = () => {}): Record<string, string> {
  return readThreadMap(codexWatchTitlesPath(), untrusted)
}

function readThreadMap(path: string, untrusted: (reason: string) => void): Record<string, string> {
  let text: string
  try {
    text = readTrustedFile(path)
  } catch (err) {
    if (!isMissing(err)) untrusted(errorMessage(err))
    return {}
  }
  const values = parseJsonObject<Record<string, unknown>>(text) ?? {}
  return Object.fromEntries(Object.entries(values).filter((e): e is [string, string] => typeof e[1] === 'string'))
}

/** Consume the private turn IDs left beside each departing Orbit's presence file. Never
 * use these to choose a thread to load or resume. They only identify missed notifications. */
export function takeDepartedTurns(log: (reason: string) => void): Map<string, string> {
  const turns = new Map<string, string>()
  try {
    for (const name of readdirSync(codexOrbitsDir())) {
      if (!/^\d+-\d+\.json\.turns$/.test(name)) continue
      const path = join(codexOrbitsDir(), name)
      const ids = readThreadMap(path, log)
      rmSync(path, { force: true })
      for (const [thread, turn] of Object.entries(ids)) turns.set(thread, turn)
    }
  } catch (err) {
    if (!isMissing(err)) log(errorMessage(err))
  }
  return turns
}

/**
 * Records this process as the watcher (codexWatcherPidPath, 0600), once its launcher check passed: the record is how
 * Orbit learns it did (watcher.ts startCodexWatcher waits for it), so a watcher that refused, its Orbit gone before the
 * check, is never taken for one running. Its start time and command line are `ps`'s own, as a later check reads them.
 */
export async function recordCodexWatcher(): Promise<void> {
  const info = await ownProcessInfo('this watcher')
  const record: CodexWatcherRecord = { pid: process.pid, startedAt: new Date(info.startedAt).toISOString(), command: info.command }
  writePrivateJson(codexWatcherPidPath(), record)
}

/** Every presence file, with what it records; one torn or malformed records nothing. */
function readOrbitPresences(): { path: string; presence: OrbitPresence | null }[] {
  let names: string[]
  try {
    names = readdirSync(codexOrbitsDir()).filter((n) => n.endsWith('.json'))
  } catch (err) {
    if (isMissing(err)) return []
    throw err
  }
  return names.map((name) => {
    const path = join(codexOrbitsDir(), name)
    const r = readJson(path)
    const valid = r && Number.isInteger(r['pid']) && typeof r['startedAt'] === 'string'
    return { path, presence: valid ? (r as unknown as OrbitPresence) : null }
  })
}

/** The presence files last found to name a live Orbit: while that pid lives, it is that Orbit (a live pid is never reused). */
const verified = new Map<string, OrbitPresence>()

/**
 * Whether an Orbit runs now: some presence file names a live process that started when the file says, so a pid the
 * system gave to another process after an Orbit crash is not taken for Orbit. A file whose process is gone (an Orbit
 * that crashed) or is another process now is removed.
 */
export async function orbitRunning(): Promise<boolean> {
  for (const { path, presence } of readOrbitPresences()) {
    // Malformed (or not filled yet): left to its writer.
    if (!presence) continue
    const known = verified.get(path)
    const is =
      known?.pid === presence.pid && known.startedAt === presence.startedAt
        ? pidAlive(presence.pid)
        : await isProcess(presence.pid, Date.parse(presence.startedAt))
    if (is) {
      verified.set(path, presence)
      return true
    }
    verified.delete(path)
    // A ps that could not say (null) is no proof the Orbit is gone: its file stays.
    if (is === false) rmSync(path, { force: true })
  }
  return false
}

/** How often the threads are read again. */
const POLL_MS = 2000
/** Even without a status notification, reconcile every loaded thread this often. */
const RECONCILE_MS = 30_000
/** The longest wait before a thread whose call failed is tried again. */
const RETRY_MAX_MS = 30_000
/** How long the server may take to answer one of the watcher's calls. */
const CALL_TIMEOUT_MS = 10_000
/** How often a connection to a server still coming up is tried again. */
const CONNECT_RETRY_MS = 100
/** How often connectWhenUp asks ps whether the recorded server still runs. */
const RUNNING_CHECK_MS = 1000
const UNTITLED = 'A Codex session'

/** Connects and starts watching; resolves after the first read of the threads (and the stop, when nothing runs). */
export async function startCodexWatch(cfg: CodexWatchConfig, deps: CodexWatchDeps): Promise<void> {
  await new CodexWatch(cfg, deps).start()
}

/** One loaded thread as the watcher last read it. */
interface Watched {
  /** Its status type; null while unknown (not read yet, or its last read failed). */
  status: string | null
  /** Resumed on this connection since Orbit was last seen gone, so its requests come here. */
  subscribed: boolean
  /** Calls for it that failed in a row, and when the next may go out. */
  failures: number
  retryAt: number
}

class CodexWatch {
  private rpc: JsonRpcClient | null = null
  private close: () => void = () => {}
  private timer: NodeJS.Timeout | null = null
  private readonly pollMs: number
  private readonly startTitles: Record<string, string>
  private readonly orbitRunning: () => Promise<boolean>
  private readonly threads = new Map<string, Watched>()
  /** The requests that need Chad, open on this connection, by JSON-RPC id. */
  private readonly open = new Map<string, { threadId: string; key: string; method: string; notice: WorkNoticeKey }>()
  /** Requests already notified, by thread and item: the server sends a pending one again after every resume. */
  private readonly notified = new Set<string>()
  private readonly ended = new Set<string>()
  private departed?: Map<string, string>
  private reconcileAt = 0
  private changes = 0
  private watching = -1
  /** Stopping the server, whose connection then closes. */
  private stopping = false
  private done = false

  constructor(
    cfg: CodexWatchConfig,
    private readonly deps: CodexWatchDeps,
  ) {
    this.pollMs = cfg.pollMs ?? POLL_MS
    this.startTitles = cfg.titles ?? {}
    this.orbitRunning = deps.orbitRunning ?? orbitRunning
  }

  async start(): Promise<void> {
    const lines = await connectWhenUp()
    const rpc = new JsonRpcClient(lines.stdout, lines.stdin, 'codex app-server')
    this.rpc = rpc
    this.close = () => {
      rpc.close(new Error('codex watcher closed'))
      lines.close()
    }
    rpc.onServerRequest = (id, method, params) => this.onRequest(id, method, params)
    rpc.onNotification = (method, params) => {
      const p = (params ?? {}) as Record<string, unknown>
      if (method === 'serverRequest/resolved') this.open.delete(String(p['requestId']))
      else if (method === 'turn/completed') this.onTurnEnd(p)
      // Status changes reach every connection: a turn may have started or ended on any thread.
      else if (method === 'thread/status/changed') {
        this.changes++
        const t = this.threads.get(String(p['threadId']))
        if (t) t.status = null
        void this.tick()
      }
    }
    // The server itself went away: nothing is left to watch or stop.
    void lines.closed.then(() => {
      if (!this.stopping) void this.finish('the codex app-server closed the connection')
    })
    await this.call('initialize', CODEX_INITIALIZE)
    rpc.notify('initialized')
    await this.tick()
    if (!this.done) this.timer = setInterval(() => void this.tick(), this.pollMs)
  }

  private call<T>(method: string, params: unknown): Promise<T> {
    return timedRequest<T>(this.rpc!, method, params, CALL_TIMEOUT_MS)
  }

  /** A request that needs Chad: notified once Orbit is gone, never answered here. */
  private onRequest(id: string | number, method: string, params: unknown): void {
    if (!ASK_METHODS.has(method)) return
    if (method === MCP_ELICITATION_METHOD &&
        (!params || !connectorApproval({ id, method, params: params as McpServerElicitationRequestParams }))) return
    const p = (params ?? {}) as Record<string, unknown>
    const questions = p['questions']
    const connector = Array.isArray(questions) && questions.some((q) =>
      isRecord(q) && isApprovalQuestionId(q['id']))
    const notice = method === QUESTION_METHOD && !connector ? 'notices.blocked' : 'notices.approval'
    this.open.set(String(id), { threadId: String(p['threadId']), key: requestKey(p, method, id), method, notice })
    void this.notifyDue()
  }

  /** One notification per open request not yet notified, once Orbit is not running to show it. */
  private async notifyDue(): Promise<void> {
    if (this.done || this.open.size === 0 || (await this.orbitRunning())) return
    let titles: Record<string, string> | null = null
    for (const r of this.open.values()) {
      if (this.notified.has(r.key)) continue
      this.notified.add(r.key)
      // The file's titles are the later ones; the ones the watcher started with stand in for any it lacks.
      this.deps.log(`notifying for thread ${r.threadId} (${r.method})`)
      this.deps.notify('Orbit', () => `${(titles ??= this.titles())[r.threadId] ?? UNTITLED} needs you`, r.notice)
    }
  }

  private titles(): Record<string, string> {
    return { ...this.startTitles, ...readCodexWatchTitles((reason) => this.deps.log(`not reading the titles: ${reason}`)) }
  }

  /** Accept notifications from a resumed thread or the exact turn handed off at quit. */
  private onTurnEnd(params: Record<string, unknown>): void {
    const threadId = params['threadId']
    const turn = params['turn']
    if (this.done || typeof threadId !== 'string' || !isRecord(turn) || typeof turn['id'] !== 'string') return
    if (this.departed?.get(threadId) === turn['id']) this.departed.delete(threadId)
    else if (!this.threads.get(threadId)?.subscribed) return
    const status = turn['status']
    if (status !== 'completed' && status !== 'failed') return
    const key = JSON.stringify([threadId, turn['id']])
    if (this.ended.has(key)) return
    this.ended.add(key)
    this.deps.notify('Orbit', () => `${this.titles()[threadId] ?? UNTITLED} ${status === 'completed' ? '· Turn finished' : 'failed'}`,
      status === 'completed' ? 'notices.finished' : 'notices.blocked')
  }

  /**
   * Once Orbit is gone: reads the threads, notifies, and stops the server when it may. While Orbit runs it reads nothing
   * (a status change or the next poll asks again). A tick asked for during one runs once more after.
   */
  private tick(): Promise<void> {
    return this.done ? Promise.resolve() : this.ticks()
  }

  private readonly ticks = coalesced(
    async () => {
      try {
        if (await this.orbitRunning()) return
        this.departed ??= takeDepartedTurns(this.deps.log)
        const changes = this.changes
        const listed = await this.readThreads()
        await this.notifyDue()
        // A change during a read can race its answer. Reconcile again before trusting idle states.
        if (changes !== this.changes) this.reconcileAt = 0
        else if (listed) await this.settle(changes)
      } catch (err) {
        this.deps.log(`watching failed: ${errorMessage(err)}`)
      }
    },
    { stopped: () => this.done },
  )

  /**
   * Lists loaded threads and reads new, changed and non-idle ones, resuming active turns. False when the listing
   * failed, so the threads known may not be every loaded one.
   */
  private async readThreads(): Promise<boolean> {
    let ids: Set<string>
    try {
      ids = new Set(await loadedThreadIds(this.rpc!, CALL_TIMEOUT_MS))
    } catch (err) {
      this.deps.log(`listing the loaded threads failed: ${errorMessage(err)}`)
      return false
    }
    // A thread no longer loaded has no turn running.
    for (const id of this.threads.keys()) if (!ids.has(id)) this.threads.delete(id)
    for (const id of ids) if (!this.threads.has(id)) this.threads.set(id, { status: null, subscribed: false, failures: 0, retryAt: 0 })
    const now = Date.now()
    const full = now >= this.reconcileAt
    if (full) this.reconcileAt = now + RECONCILE_MS
    const skipped: [string, Watched][] = []
    const reads: Promise<void>[] = []
    for (const [id, t] of this.threads) {
      if (!full && t.status === 'idle') skipped.push([id, t])
      else reads.push(this.readThread(id, t))
    }
    await Promise.all(reads)
    // Never stop the server based on a cached idle answer, even if a notification went missing.
    if (skipped.length && this.canStop()) {
      await Promise.all(skipped.map(([id, t]) => this.readThread(id, t)))
    }
    const watching = [...this.threads.values()].filter((t) => t.status === 'active').length
    if (watching !== this.watching) this.deps.log(`watching ${watching} thread${watching === 1 ? '' : 's'}`)
    this.watching = watching
    return true
  }

  /**
   * Reads one thread's status (the server's own answer, so a change that raced a resume cannot leave a stale one), and
   * resumes it when it has a turn running and this connection does not get its requests yet. Only a
   * refusal that the server has no such thread forgets it; any other failure leaves it unknown, tried again after a
   * backoff.
   */
  private async readThread(threadId: string, t: Watched): Promise<void> {
    if (Date.now() < t.retryAt) return
    let step = 'reading'
    try {
      const res = await this.call<ThreadReadResponse>('thread/read', { threadId, includeTurns: false })
      t.status = res.thread.status.type
      if (t.status === 'active' && !t.subscribed) {
        step = 'resuming'
        t.subscribed = true
        await this.call('thread/resume', { threadId, excludeTurns: true })
      }
      if ((t.status === 'idle' || t.status === 'systemError') && this.departed?.has(threadId)) await this.checkDepartedTurn(threadId)
      t.failures = 0
    } catch (err) {
      if (err instanceof JsonRpcError && NO_THREAD_RE.test(err.message)) {
        this.threads.delete(threadId)
        return
      }
      if (step === 'reading') t.status = null
      else t.subscribed = false
      t.failures++
      t.retryAt = Date.now() + Math.min(this.pollMs * 2 ** (t.failures - 1), RETRY_MAX_MS)
      this.deps.log(`${step} thread ${threadId} failed (${t.failures} in a row): ${errorMessage(err)}`)
    }
  }

  /** A turn can finish between Orbit disconnecting and our resume. Check just the newest
   * turn header once after it stops running, only if its completion didn't already arrive on this connection. */
  private async checkDepartedTurn(threadId: string): Promise<void> {
    try {
      const { data } = await this.call<ThreadTurnsListResponse>('thread/turns/list', {
        threadId, sortDirection: 'desc', limit: 1, itemsView: 'notLoaded',
      })
      const turn = data[0]
      if (turn && turn.id === this.departed?.get(threadId)) this.onTurnEnd({ threadId, turn })
    } catch (err) {
      this.deps.log('could not check the last Codex turn: ' + errorMessage(err))
    } finally {
      this.departed?.delete(threadId)
    }
  }

  private canStop(): boolean {
    return ![...this.threads.values()].some((t) => t.status === null || t.status === 'active')
  }

  /**
   * Stops the server once every loaded thread was read and none has a turn running, with Orbit not running, even as
   * the stop begins (stopCodexServer's `unless`); a launch that came meanwhile keeps the server, and watching goes on.
   */
  private async settle(changes: number): Promise<void> {
    if (this.done || !this.canStop()) return
    this.stopping = true
    let stopped: boolean
    try {
      stopped = await stopCodexServer({ unless: async () => (await this.orbitRunning()) || changes !== this.changes })
    } catch (err) {
      this.deps.log(`stopping the codex app-server failed: ${errorMessage(err)}`)
      stopped = false
    }
    this.stopping = false
    if (!stopped) return
    await this.finish('no loaded thread has a turn running and Orbit is not running; stopped the codex app-server')
  }

  /** Closes the connection, removes the watcher record when it is this process's, and exits. */
  private async finish(why: string): Promise<void> {
    if (this.done) return
    this.done = true
    if (this.timer) clearInterval(this.timer)
    this.deps.log(`${why}; exiting`)
    this.close()
    if (readCodexWatcherPid() === process.pid) rmSync(codexWatcherPidPath(), { force: true })
    this.deps.exit(0)
  }
}

/**
 * Connects to Orbit's app-server. A server records itself before its socket answers, so while the recorded one still
 * runs and is not being stopped, a failed connection is tried again, with no time limit (its start can wait many seconds
 * behind an endpoint-security agent): a watcher started at a quit that came before the socket did still watches it. A
 * socket that is not this user's is never tried again.
 */
async function connectWhenUp(): Promise<WsLines> {
  // Whether the recorded server runs is asked of ps at most once a second (the record itself every try): with no time
  // limit, a held start would otherwise cost a ps run every CONNECT_RETRY_MS for as long as it is held.
  let checked: { pid: number; at: number } | null = null
  // Why the waiting ended, named in the error: a watcher that stops waiting says which check ended it.
  let gaveUp = ''
  const stop = (why: string) => ((gaveUp = why), false)
  try {
    return await retryWhile(() => connectCodexServer(codexServerSocket()), {
      retryable: async (err) => {
        if (err instanceof UntrustedSocketError) return false
        const record = readCodexServerRecord()
        if (record === null) return stop('no server is recorded')
        if (record.stopping !== undefined) return stop(`the recorded server (pid ${record.pid}) is being stopped`)
        if (checked?.pid === record.pid && Date.now() - checked.at < RUNNING_CHECK_MS) return true
        if (!(await recordedServerRunning(record))) return stop(`the recorded server (pid ${record.pid}) is not running ${pidAlive(record.pid) ? 'as an app-server' : ''}`.trim())
        checked = { pid: record.pid, at: Date.now() }
        return true
      },
      everyMs: CONNECT_RETRY_MS,
    })
  } catch (err) {
    if (gaveUp && err instanceof Error) err.message = `${err.message}; stopped waiting: ${gaveUp}`
    throw err
  }
}

/** The watcher's config, as it came on stdin: a JSON object with an optional positive pollMs and titles by thread. */
export function parseCodexWatchConfig(text: string): CodexWatchConfig {
  const c = parseJsonObject<Record<string, unknown>>(text)
  const pollMs = c?.['pollMs']
  const titles = c?.['titles']
  const valid =
    isRecord(c) &&
    Object.keys(c).every((k) => k === 'pollMs' || k === 'titles') &&
    (pollMs === undefined || (typeof pollMs === 'number' && pollMs > 0)) &&
    (titles === undefined || (isRecord(titles) && Object.values(titles).every((t) => typeof t === 'string')))
  if (!valid) throw new Error('the codex watcher config is a JSON object with an optional positive pollMs and titles by thread id, and no other field')
  return c as CodexWatchConfig
}
