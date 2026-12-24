/**
 * Orbit's side of the Codex watcher (keeper/codexWatch.ts): started with the first Codex turn of a launch, unless one
 * runs already, so it is there however Orbit ends; stopped at the next launch before Orbit connects. It records itself in
 * $ORBIT_HOME/codex-watcher.json once its launcher check passed. Each Orbit also records its own presence while it uses its app-server (a file of its
 * own under codex-orbits/), so the watcher acts (notifies, stops the idle server) only once no Orbit is left.
 */
import { rmSync } from 'node:fs'
import { errorMessage } from '../../../shared/errors'
import { isProcess, ownProcessInfo, type ProcessInfo, sameProcess, stopPid } from '../../detached'
import { writePrivateJson } from '../../fsAtomic'
import { defaultKeeperLaunch, spawnConfirmed } from '../../keeper/client'
import {
  codexWatcherLogPath,
  codexWatcherPidPath,
  codexWatchTitlesPath,
  type CodexWatchConfig,
  type CodexWatcherRecord,
  type OrbitPresence,
  orbitPresencePath,
  readCodexWatcherRecord,
  readCodexWatchTitles,
  takeDepartedTurns,
} from '../../keeper/codexWatch'
import { keeperArgs, type KeeperLaunch } from '../../keeper/mode'
import { clipTitle } from '../../keeper/notify'
import { keeperInput } from '../../keeper/trust'
import { pidAlive } from '../../outside/liveness'
import { codexServerBusyThreads } from './server'

export interface CodexWatcherOptions {
  /** Tests run the keeper from its source. */
  launch?: KeeperLaunch
  env?: NodeJS.ProcessEnv
}

/** Records each thread's run title for the watcher's notifications (0600: titles stay off command lines and logs). */
export function writeCodexWatchTitles(titles: Record<string, string>): void {
  writePrivateJson(codexWatchTitlesPath(), titles)
}

/**
 * This Orbit's presence, once written: its pid and its start time as `ps` has it, the time a check compares it with
 * (sameProcess). Read once, so its file keeps one name.
 */
let own: OrbitPresence | null = null
/** Counts clearOrbitPresence calls, so a write still reading ps when Orbit quit never lands after it. */
let cleared = 0

/**
 * Records this Orbit as one using its app-server, in a file of its own beside any other Orbit's. When ps cannot say
 * when this Orbit started, the record is skipped with a warning rather than fail the connection: a watcher that finds
 * no Orbit only stops the server once it is idle, and the next connection records Orbit again.
 */
export async function writeOrbitPresence(): Promise<void> {
  const at = cleared
  try {
    own ??= { pid: process.pid, startedAt: new Date((await ownProcessInfo('this Orbit')).startedAt).toISOString() }
  } catch (err) {
    console.warn(`[orbit] ${errorMessage(err)}`)
    return
  }
  if (cleared === at) writePrivateJson(orbitPresencePath(own), own)
}

/** Removes this Orbit's presence file (another Orbit's stays): once none is left, the watcher acts for them. */
export function clearOrbitPresence(activeTurns: Record<string, string> = {}): void {
  cleared++
  if (!own) return
  const path = orbitPresencePath(own)
  try {
    if (Object.keys(activeTurns).length) writePrivateJson(`${path}.turns`, activeTurns)
  } finally {
    rmSync(path, { force: true })
  }
}

/** How often a new watcher's record is looked for: one that refuses ends the wait at once, by its exit. */
const CONFIRM_POLL_MS = 200

/**
 * Starts the watcher, detached and from /, with its config (`titles`, the run titles known now) on its stdin, and
 * resolves with its pid once it recorded itself (codexWatch.ts recordCodexWatcher), which it does only after its
 * launcher check passed: from then on it runs whether Orbit quits or not (one that finished already, exiting 0, did
 * too). Rejects when it fails to start, exits otherwise first (it refused), or its record cannot be read, and at once,
 * starting nothing, when its config is over the size a keeper reads. No clock of its own ends the wait while it runs (a
 * quit bounds it: dispose). Titles recorded later reach it in their own file (writeCodexWatchTitles), read when a notification is due.
 */
export async function startCodexWatcher(opts: CodexWatcherOptions = {}, titles: Record<string, string> = {}): Promise<number> {
  const { launch = defaultKeeperLaunch(), env = process.env } = opts
  const config: CodexWatchConfig = { titles }
  const input = keeperInput(config)
  const { confirmed } = spawnConfirmed({
    launch,
    args: keeperArgs(launch, 'codex-watch'),
    logPath: codexWatcherLogPath(),
    env,
    input,
    name: 'the codex watcher',
    before: 'it confirmed',
    probe: async ({ pid, exitCode }) => {
      if (pid === undefined) return null
      // It exits 0 only once done watching, which it starts after it recorded itself (codexWatch.ts finish; a refusal
      // or failure exits 1), so one that recorded itself and finished between two looks confirmed all the same.
      return readCodexWatcherRecord()?.pid === pid || exitCode === 0 ? pid : null
    },
    everyMs: CONFIRM_POLL_MS,
  })
  return confirmed
}

/**
 * Whether a process is the watcher `record` names: exactly its command line (so a run keeper whose config happens to
 * hold the mode's name is not taken for it) and its start time (so a pid the system gave to another process is not).
 */
const isWatcher =
  (record: CodexWatcherRecord) =>
  (info: ProcessInfo): boolean =>
    sameProcess(info, Date.parse(record.startedAt), record.command)

/** The check-then-start in flight, so turns that start together start one watcher. */
let ensuring: Promise<boolean> | null = null
/** The stop in flight (stopCodexWatcher), which a check-then-start waits for: a stopping watcher is not a live one. */
let stopping: Promise<void> = Promise.resolve()
/**
 * The watcher this launch last found running or started, by record file: while its pid lives it is still that watcher
 * (a live pid is never given to another process), so a turn start needs no `ps`.
 */
let knownWatcher: { path: string; pid: number } | null = null

/**
 * Makes the titles file hold exactly `titles`, each cut to clipTitle's length, writing only when that changes it, and
 * returns them. Callers pass only the threads busy or starting now, so a title whose turn ended is dropped and the file
 * never grows.
 */
function recordTitles(titles: Record<string, string>): Record<string, string> {
  const clipped = Object.fromEntries(Object.entries(titles).map(([threadId, title]) => [threadId, clipTitle(title)]))
  const known = readCodexWatchTitles((reason) => console.warn(`[orbit] rewriting the codex watcher titles: ${reason}`))
  const same = Object.keys(known).length === Object.keys(clipped).length && Object.entries(clipped).every(([threadId, title]) => known[threadId] === title)
  if (!same) writeCodexWatchTitles(clipped)
  return clipped
}

/**
 * Records `titles`, the titles of the threads busy or starting now (recordTitles), and starts the watcher unless it
 * runs already, once a stop under way is done. Resolves true once a watcher runs that passed its launcher check (one
 * found running, or one started that confirmed), false when none could start. Never rejects: a watcher that cannot
 * start costs only its notifications and the idle server's stop, and the next turn tries again.
 */
export function ensureCodexWatcher(titles: Record<string, string>, opts: CodexWatcherOptions = {}): Promise<boolean> {
  // A watcher this starts gets them on its stdin, so a title file that cannot be written costs nothing to it.
  let known = titles
  try {
    known = recordTitles(titles)
  } catch (err) {
    console.warn(`[orbit] could not record the codex watcher's titles: ${errorMessage(err)}`)
  }
  ensuring ??= (async () => {
    await stopping
    const recordPath = codexWatcherPidPath()
    if (knownWatcher?.path === recordPath && pidAlive(knownWatcher.pid)) return true
    knownWatcher = null
    const record = readCodexWatcherRecord()
    const pid = record && (await isProcess(record.pid, Date.parse(record.startedAt), record.command)) ? record.pid : await startCodexWatcher(opts, known)
    knownWatcher = { path: recordPath, pid }
    return true
  })()
    .catch((err: unknown) => {
      console.warn(`[orbit] could not start the codex watcher: ${errorMessage(err)}`)
      return false
    })
    .finally(() => (ensuring = null))
  return ensuring
}

/**
 * Stops the recorded watcher, if it runs, and removes its record unless a watcher started since recorded itself there.
 * The app-server it watches is left running: Orbit reconnects to it.
 */
export function stopCodexWatcher(): Promise<void> {
  knownWatcher = null
  const record = readCodexWatcherRecord()
  const stop = (async () => {
    if (record) await stopPid(record.pid, isWatcher(record))
    const now = readCodexWatcherRecord()
    if (!now || (record && now.pid === record.pid && now.startedAt === record.startedAt)) {
      rmSync(codexWatcherPidPath(), { force: true })
      // Orbit is taking the server back. Never replay a handoff the last watcher missed.
      takeDepartedTurns(console.warn)
    }
  })()
  stopping = stop.catch(() => {})
  return stop
}

/**
 * Starts the watcher again, best effort, for the turns Orbit's app-server still runs (or when it cannot say), with the
 * titles recorded for those turns (all of them when it cannot say): for a launch that stopped the watcher a quit left
 * and then failed, so those turns are not left unwatched.
 */
export async function rewatchCodexTurns(opts: CodexWatcherOptions = {}): Promise<void> {
  const busy = await codexServerBusyThreads().catch(() => null)
  if (busy?.length === 0) return
  const recorded = readCodexWatchTitles()
  await ensureCodexWatcher(busy ? Object.fromEntries(Object.entries(recorded).filter(([threadId]) => busy.includes(threadId))) : recorded, opts)
}
