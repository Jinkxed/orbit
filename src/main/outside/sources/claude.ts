import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { errorMessage } from '../../../shared/errors'
import { isRecord } from '../../../shared/guards'
import { startedIn } from '../../../shared/outside'
import { isPlainRef, resumeCommand } from '../../../shared/runs'
import { isMissing, isUnreadable } from '../../fsErrors'
import { claudeProjectsDir, readClaudeHead, SESSION_ID_RE } from '../../providers/claude/history'
import { describeJobs, subagentRecords } from '../../providers/claude/jobs'
import { readClaudeSubagentPage, readClaudeSubagents } from '../../providers/claude/subagents'
import type { ClaudeHead } from '../../providers/claude/history'
import type { ProviderHistory } from '../../providers/types'
import { claudeTranscriptPath, parseClaudeThread } from '../thread/claude'
import type { LiveSnapshot } from '../liveness'
import type { AppState, OutsideSession, SessionSource } from './types'
import { nonEmpty } from './util'

const TRANSCRIPT_RE = /\.jsonl$/

export { subagentRecords } from '../../providers/claude/jobs'

/** The link that opens a desktop session (`local_...`) in the Claude desktop app. */
export const claudeDesktopLink = (desktopSessionId: string): string => `claude://code/continue?session=${encodeURIComponent(desktopSessionId)}`

/**
 * The link that hands a Claude Code session to the Claude app by its own id: the app imports it, history and all, and
 * opens it (once imported, the same link just opens it). It is what Claude Code's own `/desktop` opens, and unlike the
 * app's Import Claude Code CLI Sessions it takes the `sdk-cli` sessions Orbit runs (docs/feasibility.md).
 */
export const claudeResumeLink = (nativeRef: string): string => `claude://resume?session=${encodeURIComponent(nativeRef)}`

/** Where the Claude desktop app keeps per-session metadata: $CLAUDE_DESKTOP_SESSIONS_DIR, else its Application Support folder. */
export function claudeDesktopSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env['CLAUDE_DESKTOP_SESSIONS_DIR'] || join(homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions')
}

/**
 * Transcript heads by path, kept once final (see ClaudeHead): the CLI only appends to a transcript, so a final head
 * stands while the file is at least the size it was read at (one replaced by a smaller file is read again). Spares
 * re-reading a long first line, such as a prompt carrying pasted images, on every scan.
 */
const headCache = new Map<string, { size: number; head: ClaudeHead }>()

/** Desktop metadata files by path: the mtime they were read at and what they held (null: not a usable file). */
const desktopCache = new Map<string, { mtimeMs: number; entry: DesktopEntry | null }>()

/** One desktop metadata file: the CLI session it names, its state (parent not yet resolved), and the desktop id of the session that started it. */
interface DesktopEntry {
  cliSessionId: string
  parentDesktopId: string | null
  meta: Omit<AppState, 'parentRef'>
}

/**
 * Read-only: the Claude desktop app's per-session metadata (`<account>/<org>/local_<id>.json`), keyed by the CLI
 * session id its transcript is named after. A file is read again only when its mtime changed since the last call;
 * removed files drop out. Unreadable or malformed files are skipped. A side session's parent (`spawnedFrom.sessionId`,
 * a desktop id) reads as the CLI session id its own file names; null when no file names it.
 */
export async function readDesktopMetadata(env: NodeJS.ProcessEnv = process.env, changed?: ReadonlySet<string>): Promise<Map<string, AppState>> {
  const dir = claudeDesktopSessionsDir(env)
  const prefix = join(dir, sep)
  const byCliSession = new Map<string, AppState>()
  let names: string[]
  try {
    names = changed
      ? [...changed].filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length))
      : await readdir(dir, { recursive: true })
  } catch (err) {
    if (!isMissing(err)) throw err
    names = []
  }
  const seen = new Set<string>()
  const entries: DesktopEntry[] = []
  for (const name of names) {
    const file = basename(name)
    if (!file.startsWith('local_') || !file.endsWith('.json')) continue
    const path = join(dir, name)
    seen.add(path)
    let mtimeMs: number
    try {
      mtimeMs = (await stat(path)).mtimeMs
    } catch {
      desktopCache.delete(path)
      continue
    }
    const cached = desktopCache.get(path)
    const entry = !changed && cached?.mtimeMs === mtimeMs ? cached.entry : await readDesktopFile(path)
    desktopCache.set(path, { mtimeMs, entry })
  }
  // Rebuild parent links from all known entries even on a single metadata change.
  for (const [path, { entry }] of desktopCache) {
    if (!path.startsWith(prefix)) continue
    if (!changed && !seen.has(path)) desktopCache.delete(path)
    else if (entry) entries.push(entry)
  }
  const cliByDesktop = new Map(entries.flatMap((e) => (e.meta.desktopSessionId ? [[e.meta.desktopSessionId, e.cliSessionId] as const] : [])))
  for (const e of entries) {
    const parentRef = (e.parentDesktopId && cliByDesktop.get(e.parentDesktopId)) || null
    byCliSession.set(e.cliSessionId, { ...e.meta, parentRef })
  }
  return byCliSession
}

const asRecord = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null)

/** The desktop app's postTurnSummary as AppState.summary; null when absent or without a category. Empty strings are null. */
function readSummary(raw: unknown): AppState['summary'] {
  const r = asRecord(raw)
  const category = nonEmpty(r?.['status_category'])
  if (!r || !category) return null
  return { category, needsAction: nonEmpty(r['needs_action']), detail: nonEmpty(r['status_detail']), turnRef: nonEmpty(r['summarizes_uuid']) }
}

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** A turn started after the last one ended (a prompt, or a reply), and has not ended: the app records no edge after it. */
function turnOpen(meta: { lastTurnEdgeAt?: unknown; latestUserFrameAt?: unknown }): boolean {
  return isTime(meta.latestUserFrameAt) && (!isTime(meta.lastTurnEdgeAt) || meta.latestUserFrameAt > meta.lastTurnEdgeAt)
}

/**
 * The last turn ended waiting on Chad: the app's post-turn summary calls it blocked, or its wrap-up names something he
 * must do (a decision, an approval, a step only he can take), and he has typed nothing since the turn ended. A reply
 * starts a new turn, so the wait ends with it.
 */
function endedWaitingOnChad(
  meta: { lastTurnEdgeAt?: unknown; latestUserFrameAt?: unknown },
  summary: AppState['summary'],
  wrapUp: Record<string, unknown> | null,
): boolean {
  const asked = summary?.category === 'blocked' || nonEmpty(wrapUp?.['needsUser']) !== null
  const repliedSince = isTime(meta.lastTurnEdgeAt) && turnOpen(meta)
  return asked && !repliedSince
}

async function readDesktopFile(path: string): Promise<DesktopEntry | null> {
  let meta: {
    cliSessionId?: unknown
    sessionId?: unknown
    title?: unknown
    cwd?: unknown
    scheduledTaskId?: unknown
    createdAt?: unknown
    lastFocusedAt?: unknown
    interruptedAwaitingPerson?: unknown
    interruptedByQuitAt?: unknown
    postTurnSummary?: unknown
    turnWrapUp?: unknown
    lastTurnEdgeAt?: unknown
    latestUserFrameAt?: unknown
    spawnedFrom?: unknown
  }
  try {
    meta = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
  if (typeof meta.cliSessionId !== 'string') return null
  const summary = readSummary(meta.postTurnSummary)
  const wrapUp = asRecord(meta.turnWrapUp)
  const scheduledTaskId = nonEmpty(meta.scheduledTaskId)
  const parentDesktopId = nonEmpty(asRecord(meta.spawnedFrom)?.['sessionId'])
  return {
    cliSessionId: meta.cliSessionId,
    parentDesktopId,
    meta: {
      ...(parentDesktopId && { spawned: true }),
      title: nonEmpty(meta.title),
      desktopSessionId: typeof meta.sessionId === 'string' && /^local_[\w-]+$/.test(meta.sessionId) ? meta.sessionId : null,
      lastFocusedAt: typeof meta.lastFocusedAt === 'number' ? meta.lastFocusedAt : null,
      awaitingPerson: (meta.interruptedAwaitingPerson === true && typeof meta.interruptedByQuitAt === 'number') ||
        (!parentDesktopId && endedWaitingOnChad(meta, summary, wrapUp)),
      cwd: nonEmpty(meta.cwd),
      scheduledTaskId,
      scheduled: scheduledTaskId !== null,
      startedAt: [meta.createdAt, meta.latestUserFrameAt, meta.lastTurnEdgeAt].find(isTime) ?? null,
      turnOpen: turnOpen(meta),
      summary,
      wrapUp: nonEmpty(wrapUp?.['description']),
    },
  }
}

type Transcript = { nativeRef: string; mtimeMs: number; size: number }

/** Only a full listing walks project folders. Subagent records below the session
 * directory never count as top-level transcripts. */
async function transcriptPaths(dir: string, changed?: ReadonlySet<string>) {
  if (changed) {
    const prefix = join(dir, sep)
    return [...changed].filter((path) => path.startsWith(prefix) && path.slice(prefix.length).split(sep).length === 2)
  }
  const paths: string[] = []
  try {
    for (const project of await readdir(dir)) {
      const folder = join(dir, project)
      try {
        for (const name of await readdir(folder)) if (TRANSCRIPT_RE.test(name)) paths.push(join(folder, name))
      } catch (err) {
        if (!isMissing(err)) throw err
      }
    }
  } catch (err) {
    if (!isMissing(err)) throw err
  }
  return paths
}

/**
 * Read-only: Claude Code sessions whose transcript (`<projects>/<encoded cwd>/<sessionId>.jsonl`) changed at or after
 * `since`. The folder and first prompt come from the transcript's first 256 KB; a session with no prompt there is not
 * listed. The title comes from the desktop app's metadata when it has the session. Last activity is the transcript's
 * mtime, the same clock as the cursor. A session whose entry point is an SDK's (`sdk-py`, `sdk-ts`, ...) is listed
 * as excluded; one started by the `cli` entry point was started in a terminal. A scheduled task's run is listed as
 * scheduled (which the watcher excludes) only while it does not wait on Chad; one that waits is listed whatever its
 * transcript's mtime, since the app can flag it after the transcript's last write. The listing yields to the event loop
 * after each file it reads, so a first scan of hundreds of transcripts never holds the main process; `onFile` is told
 * after each one. `desktop` is the desktop metadata when the caller already read it (readDesktopMetadata); absent, it
 * is read here. A transcript that cannot be read (EACCES, EPERM, EISDIR) is skipped and logged; one removed meanwhile
 * is skipped.
 */
export async function listClaudeSessions(
  since: number,
  opts: {
    env?: NodeJS.ProcessEnv
    onFile?: (path: string) => void
    desktop?: Map<string, AppState>
    files?: ReadonlySet<string>
    transcripts?: Map<string, Transcript>
    log?: (message: string) => void
  } = {},
): Promise<OutsideSession[]> {
  const { env = process.env, onFile, desktop, log = console.warn } = opts
  const skip = (path: string, err: unknown): void => log(`[orbit] skipping unreadable Claude transcript ${path}: ${errorMessage(err)}`)
  const projectsDir = claudeProjectsDir(env)
  const prefix = join(projectsDir, sep)
  const { files, transcripts = new Map() } = opts
  const paths = await transcriptPaths(projectsDir, files)
  const meta = desktop ?? (await readDesktopMetadata(env))
  if (!files) transcripts.clear()
  for (const path of paths) {
    const file = basename(path)
    if (!TRANSCRIPT_RE.test(file)) continue
    const nativeRef = file.replace(TRANSCRIPT_RE, '')
    if (!SESSION_ID_RE.test(nativeRef)) continue
    transcripts.delete(path)
    try {
      const s = await stat(path)
      if (s.isFile()) transcripts.set(path, { nativeRef, mtimeMs: s.mtimeMs, size: s.size })
    } catch (err) {
      if (isUnreadable(err)) skip(path, err)
      else if (!isMissing(err)) throw err
    }
    if (!transcripts.has(path)) headCache.delete(path)
  }
  if (!files) {
    for (const path of headCache.keys()) if (path.startsWith(prefix) && !transcripts.has(path)) headCache.delete(path)
  }
  // A metadata change or approval can surface a quiet scheduled run without a
  // transcript write. Otherwise only the named paths need their heads read.
  const onlyProjects = files && [...files].every((path) => path.startsWith(prefix))
  const sessions: OutsideSession[] = []
  for (const path of onlyProjects ? paths : transcripts.keys()) {
    const transcript = transcripts.get(path)
    if (!transcript) continue
    const { nativeRef, mtimeMs, size } = transcript
    const known = meta.get(nativeRef)
    if (mtimeMs < since && !(known?.scheduled && known.awaitingPerson)) continue
    let head: ClaudeHead
    const cached = headCache.get(path)
    try {
      head = cached && size >= cached.size ? cached.head : await readClaudeHead(path)
    } catch (err) {
      headCache.delete(path)
      if (isMissing(err)) continue // removed since the stat
      if (!isUnreadable(err)) throw err
      skip(path, err)
      continue
    } finally {
      onFile?.(path)
      await yieldToEventLoop()
    }
    if (head.final) headCache.set(path, { size, head })
    if (head.firstMessage === null) continue
    sessions.push({
      provider: 'claude',
      nativeRef,
      folder: head.folder ?? known?.cwd ?? null,
      title: known?.title ?? null,
      firstMessage: head.firstMessage,
      lastActivityAt: Math.floor(mtimeMs),
      startedAt: head.startedAt,
      startedIn: startedIn('claude', head.entrypoint),
      excluded: head.entrypoint?.startsWith('sdk-') ? 'sdk entry point' : null,
      scheduled: isQuietRun(known),
      parentRef: known?.parentRef ?? null,
    })
  }
  return sessions
}

/** A scheduled task's run that does not wait on Chad: the Board leaves it out (a run that waits is a card in Needs you). */
const isQuietRun = (s: AppState | undefined): boolean => !!s?.scheduled && !s.awaitingPerson

/** A marker older than this is deleted: an approval prompt is not left waiting for a day. */
const SIGNAL_MAX_AGE_MS = 24 * 3_600_000
type SignalCache = Map<string, Marker & { waiting: boolean }>

/**
 * Which sessions wait on a tool approval now, from the markers Orbit's approval hook leaves in `dir`
 * (`<session_id>.json`: session_id, transcript_path, at). A session waits while its marker is at or after its
 * transcript's mtime: approving or denying writes the tool result, which moves the mtime past it. Orbit owns `dir`, and
 * this is the only place it deletes files there: a marker over 24 h old (reported as not waiting, so a wait it set is
 * cleared), one whose transcript is gone, and one that is not a marker. A missing dir is no markers.
 */
export async function readApprovalSignals(
  dir: string, now = Date.now(), changed?: ReadonlySet<string>, cache: SignalCache = new Map(),
): Promise<Map<string, boolean>> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (err) {
    if (!isMissing(err)) throw err
    names = []
  }
  const present = new Set(names)
  for (const name of cache.keys()) if (!present.has(name)) cache.delete(name)
  const read = async (name: string): Promise<[string, boolean] | null> => {
    const path = join(dir, name)
    // A marker can change on either write: the approval file or its transcript.
    const old = cache.get(name)
    if (old && changed && !changed.has(path) && !changed.has(old.transcriptPath) && now - old.at <= SIGNAL_MAX_AGE_MS) {
      return [old.sessionId, old.waiting]
    }
    cache.delete(name)
    // A marker that cannot be removed now is tried again at the next scan; the scan goes on.
    const drop = () => rm(path, { force: true }).catch(() => {})
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch {
      return null // gone, or not readable now (tried again at the next scan); only a marker that read as bad is dropped
    }
    const marker = parseMarker(text, name)
    if (!marker) return drop().then(() => null)
    let transcriptMtime: number
    try {
      transcriptMtime = (await stat(marker.transcriptPath)).mtimeMs
    } catch (err) {
      return isMissing(err) ? drop().then(() => null) : null
    }
    if (now - marker.at > SIGNAL_MAX_AGE_MS) return drop().then(() => [marker.sessionId, false])
    const waiting = marker.at >= transcriptMtime
    cache.set(name, { ...marker, waiting })
    return [marker.sessionId, waiting]
  }
  const markers = names.filter((name) => !name.startsWith('.') && name.endsWith('.json'))
  return new Map((await Promise.all(markers.map(read))).filter((entry) => entry !== null))
}

interface Marker {
  sessionId: string
  transcriptPath: string
  at: number
}

/** A marker file's contents, or null when it is not one: bad JSON, a missing field, or a name that is not its session. */
function parseMarker(text: string, name: string): Marker | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(raw)) return null
  const { session_id: sessionId, transcript_path: transcriptPath, at } = raw
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId) || `${sessionId}.json` !== name) return null
  if (typeof transcriptPath !== 'string' || typeof at !== 'number') return null
  return { sessionId, transcriptPath, at }
}

/**
 * The app state with whether a live process holds each session now (`live`, null when unknown; LiveSnapshot.isRunning).
 * Entries are copied, never changed, since the desktop cache holds them.
 */
function withHostRunning(state: Map<string, AppState>, live: LiveSnapshot | null): Map<string, AppState> {
  // The registry can see a terminal before its first transcript is listed. Carry its liveness into the newly
  // created row too: the watcher's earlier change notification had no row to update.
  if (live) {
    for (const [ref, holder] of live.holders) {
      if (!holder.hostSessionId && !state.has(ref) && (holder.kind === 'interactive' || holder.kind === 'bg')) state.set(ref, TERMINAL_STATE)
    }
  }
  for (const [ref, s] of state) state.set(ref, { ...s, hostRunning: live ? live.isRunning(ref, s.desktopSessionId) : null })
  return state
}

/** No desktop metadata: a session the approval hook saw in a terminal. */
const TERMINAL_STATE: AppState = {
  title: null,
  desktopSessionId: null,
  lastFocusedAt: null,
  awaitingPerson: false,
  cwd: null,
  scheduledTaskId: null,
  scheduled: false,
  startedAt: null,
  turnOpen: false,
  summary: null,
  wrapUp: null,
  parentRef: null,
}

/**
 * The desktop metadata with the approval waits folded in: a desktop session waits when either says so (its other
 * fields kept); a session the desktop app does not have gets a terminal entry. Entries are copied, never changed, since
 * the desktop cache holds them.
 */
function withApprovalWaits(state: Map<string, AppState>, waits: Map<string, boolean>): Map<string, AppState> {
  for (const [sessionId, waiting] of waits) {
    const known = state.get(sessionId) ?? TERMINAL_STATE
    state.set(sessionId, { ...known, awaitingPerson: known.awaitingPerson || waiting })
  }
  return state
}

/**
 * The Claude source: Claude Code sessions from the CLI transcripts, with the desktop app's per-session state. A
 * scheduled task's run that does not wait on Chad (approval waits included) counts as archived, so a run that waited
 * leaves the Board once it stops. The desktop app's own archive does not: it archives every session 48 hours after its
 * last turn, so it says nothing about whether Chad is done with it.
 */
export function claudeSource(deps: {
  env?: NodeJS.ProcessEnv
  /** Where Orbit's approval hook leaves its markers (claudeSignalsDir); absent, approval waits are not read. */
  signalsDir?: string
  readHistory: (nativeRef: string) => Promise<ProviderHistory | null>
  log?: (message: string) => void
  /**
   * Which sessions a live process holds now, given the desktop sessions the app knows (ClaudeLiveness.refresh); null
   * when unknown.
   */
  live: (desktopSessionIds: string[]) => Promise<LiveSnapshot | null>
}): SessionSource {
  const env = deps.env ?? process.env
  const { signalsDir } = deps
  const transcripts = new Map<string, Transcript>()
  const signals: SignalCache = new Map()
  const desktopWaits = async (files?: ReadonlySet<string>) =>
    withApprovalWaits(...(await Promise.all([readDesktopMetadata(env, files), signalsDir ? readApprovalSignals(signalsDir, Date.now(), files, signals) : new Map<string, boolean>()])))
  return {
    provider: 'claude',
    // 2: a first prompt carrying pasted images, or of images only, is found (it was missed before). 3 and 4 also listed
    // sessions from a source Orbit no longer reads; it was held at 4 when that source went, so installs kept their
    // cursor. 5: the app's archive no longer excludes, so the first-scan window is listed again to bring back the
    // sessions it had dropped.
    listingVersion: 5,
    list: (since, ctx) => listClaudeSessions(since, { env, desktop: ctx.appState, log: deps.log, files: ctx.changed, transcripts }),
    // A transcript is stamped by mtime and listed with a 1s margin, so a cursor stays this far behind the listing start.
    cursorCap: (listStart) => listStart - 1000,
    // The signals dir is created at launch, so the folder watch can start on it.
    folders: () => [claudeProjectsDir(env), claudeDesktopSessionsDir(env), ...(signalsDir ? [signalsDir] : [])],
    appState: async (files) => {
      const state = await desktopWaits(files)
      const live = await deps.live([...state.values()].flatMap((s) => (s.desktopSessionId ? [s.desktopSessionId] : [])))
      // Liveness last, so a terminal session the approval hook saw gets it too.
      return withHostRunning(state, live)
    },
    // The scan's app state when it read one (it is read first), else the same read here.
    archived: async (refs, appState) => {
      const meta = appState ?? (await desktopWaits())
      return new Set(refs.filter((ref) => isQuietRun(meta.get(ref))))
    },
    readHistory: deps.readHistory,
    refreshJobs: async (ref, jobs) => {
      const path = await claudeTranscriptPath(ref, env)
      return path ? describeJobs(path, jobs) : [...jobs]
    },
    recordPath: (ref) => claudeTranscriptPath(ref, env),
    subRecords: subagentRecords,
    subagents: async (ref, now) => {
      const path = await claudeTranscriptPath(ref, env)
      return path ? readClaudeSubagents(path, now) : []
    },
    subagentPage: async (ref, id, cursor) => {
      const path = await claudeTranscriptPath(ref, env)
      return path ? readClaudeSubagentPage(path, id, cursor) : null
    },
    parseThread: parseClaudeThread,
    // A run's session (Orbit's, or one filed into Orbit) the app may not have yet goes by the resume link, which imports
    // it; Open in Claude first refuses while another process writes it (claudeHandoffRefusal). A listed session not
    // filed, that the app does not have (one in a terminal, say), has no link: it is that terminal's to hand over.
    open: (s) => ({
      url: s.desktopSessionId ? claudeDesktopLink(s.desktopSessionId) : s.ofRun && isPlainRef(s.nativeRef) ? claudeResumeLink(s.nativeRef) : null,
      resume: resumeCommand({ provider: 'claude' }, s.nativeRef),
    }),
  }
}
