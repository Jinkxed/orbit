import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { errorMessage } from '../../../shared/errors'
import { isRecord } from '../../../shared/guards'
import { startedIn } from '../../../shared/outside'
import { isPlainRef, resumeCommand } from '../../../shared/runs'
import { coworkAppState, coworkListed, readCoworkRecords, type CoworkRecord } from '../../cowork/records'
import { coworkLink, coworkSessionsDir, isCoworkSessionWrite, LOCAL_SESSION_ID_RE } from '../../cowork/paths'
import { isMissing, isUnreadable } from '../../fsErrors'
import { claudeProjectsDir, readClaudeHead, SESSION_ID_RE } from '../../providers/claude/history'
import { AGENT_RECORD_RE, describeJobs, subagentsDir } from '../../providers/claude/jobs'
import type { ClaudeHead } from '../../providers/claude/history'
import type { ProviderHistory } from '../../providers/types'
import { claudeTranscriptPath, parseClaudeThread } from '../thread/claude'
import type { LiveSnapshot } from '../liveness'
import type { AppState, OutsideSession, SessionSource } from './types'
import { nonEmpty } from './util'

const TRANSCRIPT_RE = /\.jsonl$/

/**
 * The transcripts a session's subagents wrote, by path: its own (`<transcript without .jsonl>/subagents/agent-*.jsonl`),
 * then each dynamic workflow's agents (`subagents/workflows/<run>/agent-*.jsonl`), each folder's by name; [] when none.
 */
export async function subagentRecords(transcriptPath: string): Promise<string[]> {
  const dir = subagentsDir(transcriptPath)
  const agents = async (folder: string): Promise<string[]> => {
    try {
      return (await readdir(folder))
        .filter((name) => AGENT_RECORD_RE.test(name))
        .sort()
        .map((name) => join(folder, name))
    } catch (err) {
      if (isMissing(err)) return []
      throw err
    }
  }
  const workflows = join(dir, 'workflows')
  let runs: string[] = []
  try {
    runs = (await readdir(workflows, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort()
  } catch (err) {
    if (!isMissing(err)) throw err
  }
  return [...(await agents(dir)), ...(await Promise.all(runs.map((run) => agents(join(workflows, run))))).flat()]
}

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
export async function readDesktopMetadata(env: NodeJS.ProcessEnv = process.env): Promise<Map<string, AppState>> {
  const dir = claudeDesktopSessionsDir(env)
  const byCliSession = new Map<string, AppState>()
  let names: string[]
  try {
    names = await readdir(dir, { recursive: true })
  } catch (err) {
    if (isMissing(err)) return byCliSession
    throw err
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
      continue
    }
    const cached = desktopCache.get(path)
    const entry = cached?.mtimeMs === mtimeMs ? cached.entry : await readDesktopFile(path)
    desktopCache.set(path, { mtimeMs, entry })
    if (entry) entries.push(entry)
  }
  const cliByDesktop = new Map(entries.flatMap((e) => (e.meta.desktopSessionId ? [[e.meta.desktopSessionId, e.cliSessionId] as const] : [])))
  for (const e of entries) {
    const parentRef = (e.parentDesktopId && cliByDesktop.get(e.parentDesktopId)) || null
    byCliSession.set(e.cliSessionId, { ...e.meta, parentRef })
  }
  for (const path of desktopCache.keys()) {
    if (path.startsWith(dir + sep) && !seen.has(path)) desktopCache.delete(path)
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
    isArchived?: unknown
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
  return {
    cliSessionId: meta.cliSessionId,
    parentDesktopId: nonEmpty(asRecord(meta.spawnedFrom)?.['sessionId']),
    meta: {
      title: nonEmpty(meta.title),
      desktopSessionId: typeof meta.sessionId === 'string' && LOCAL_SESSION_ID_RE.test(meta.sessionId) ? meta.sessionId : null,
      lastFocusedAt: typeof meta.lastFocusedAt === 'number' ? meta.lastFocusedAt : null,
      awaitingPerson: (meta.interruptedAwaitingPerson === true && typeof meta.interruptedByQuitAt === 'number') || endedWaitingOnChad(meta, summary, wrapUp),
      cwd: nonEmpty(meta.cwd),
      archived: meta.isArchived === true,
      scheduledTaskId,
      scheduled: scheduledTaskId !== null,
      startedAt: [meta.createdAt, meta.latestUserFrameAt, meta.lastTurnEdgeAt].find(isTime) ?? null,
      turnOpen: turnOpen(meta),
      summary,
      wrapUp: nonEmpty(wrapUp?.['description']),
    },
  }
}

/**
 * Read-only: Claude Code sessions whose transcript (`<projects>/<encoded cwd>/<sessionId>.jsonl`) changed at or after
 * `since`. The folder and first prompt come from the transcript's first 256 KB; a session with no prompt there is not
 * listed. The title comes from the desktop app's metadata when it has the session. Last activity is the transcript's
 * mtime, the same clock as the cursor. A session whose entry point is an SDK's (`sdk-py`, `sdk-ts`, ...) is listed
 * as excluded; one started by the `cli` entry point was started in a terminal. A scheduled task's run is listed as
 * scheduled (which the watcher excludes) only while it does not wait on Chad; one that waits is listed whatever its
 * transcript's mtime, since the app can flag it after the transcript's last write. Cowork's sessions follow
 * (listCoworkSessions). The listing yields to the event loop after each file it reads, so a first scan of hundreds of
 * transcripts never holds the main process; `onFile` is told after each one. `desktop` is the desktop metadata and
 * `cowork` Cowork's records when the caller already read them (readDesktopMetadata, readCoworkRecords); absent, they
 * are read here. A transcript that cannot be read (EACCES, EPERM, EISDIR) is skipped and logged; one removed meanwhile
 * is skipped.
 */
export async function listClaudeSessions(
  since: number,
  opts: {
    env?: NodeJS.ProcessEnv
    onFile?: (path: string) => void
    desktop?: Map<string, AppState>
    cowork?: readonly CoworkRecord[]
    log?: (message: string) => void
  } = {},
): Promise<OutsideSession[]> {
  const { env = process.env, onFile, desktop, cowork, log = console.warn } = opts
  const skip = (path: string, err: unknown): void => log(`[orbit] skipping unreadable Claude transcript ${path}: ${errorMessage(err)}`)
  /** A transcript's head, from the cache while it stands; null when it is gone or unreadable (skipped). */
  const headOf: HeadReader = async (path, size) => {
    const cached = headCache.get(path)
    try {
      const head = cached && size >= cached.size ? cached.head : await readClaudeHead(path)
      if (head.final) headCache.set(path, { size, head })
      return head
    } catch (err) {
      headCache.delete(path)
      if (isMissing(err)) return null // removed since the stat
      if (!isUnreadable(err)) throw err
      skip(path, err)
      return null
    } finally {
      onFile?.(path)
      await yieldToEventLoop()
    }
  }
  const sessions = await listCodeSessions(since, env, desktop, headOf, skip)
  const listed = new Set(sessions.map((s) => s.nativeRef))
  const records = cowork ?? (await readCoworkRecords(env))
  for (const s of await listCoworkSessions(since, coworkSessionsDir(env), records, headOf)) if (!listed.has(s.nativeRef)) sessions.push(s)
  return sessions
}

/** A transcript's head (readClaudeHead, cached); null when it is gone or unreadable. */
type HeadReader = (path: string, size: number) => Promise<ClaudeHead | null>

/** The Claude Code sessions under the projects folder (listClaudeSessions). */
async function listCodeSessions(
  since: number,
  env: NodeJS.ProcessEnv,
  desktop: Map<string, AppState> | undefined,
  headOf: HeadReader,
  skip: (path: string, err: unknown) => void,
): Promise<OutsideSession[]> {
  const projectsDir = claudeProjectsDir(env)
  let dirs: string[]
  try {
    dirs = await readdir(projectsDir)
  } catch (err) {
    if (isMissing(err)) return []
    throw err
  }
  const meta = desktop ?? (await readDesktopMetadata(env))
  const waitingRuns = new Set([...meta].flatMap(([ref, s]) => (s.scheduled && s.awaitingPerson ? [ref] : [])))
  const changed: { path: string; nativeRef: string; mtimeMs: number; size: number }[] = []
  const present = new Set<string>()
  for (const dir of dirs) {
    let files: string[]
    try {
      files = await readdir(join(projectsDir, dir))
    } catch (err) {
      if (isMissing(err)) continue
      throw err
    }
    for (const file of files) {
      if (!TRANSCRIPT_RE.test(file)) continue
      const nativeRef = file.replace(TRANSCRIPT_RE, '')
      if (!SESSION_ID_RE.test(nativeRef)) continue
      const path = join(projectsDir, dir, file)
      present.add(path)
      try {
        const s = await stat(path)
        if (s.isFile() && (s.mtimeMs >= since || waitingRuns.has(nativeRef))) changed.push({ path, nativeRef, mtimeMs: s.mtimeMs, size: s.size })
      } catch (err) {
        if (isUnreadable(err)) skip(path, err)
        else if (!isMissing(err)) throw err
      }
    }
  }
  // A transcript gone from disk drops its cached head.
  for (const path of headCache.keys()) if (path.startsWith(projectsDir + sep) && !present.has(path)) headCache.delete(path)
  const sessions: OutsideSession[] = []
  for (const { path, nativeRef, mtimeMs, size } of changed) {
    const head = await headOf(path, size)
    if (!head || head.firstMessage === null) continue
    const known = meta.get(nativeRef)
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
      archived: known?.archived ?? false,
      scheduled: isQuietRun(known),
      parentRef: known?.parentRef ?? null,
    })
  }
  return sessions
}

/**
 * Cowork's sessions whose transcript changed at or after `since`, or that could not be read before and read now
 * (CoworkRecord.recovered): one per Cowork record (readCoworkRecords) whose transcript exists, read in place, never copied. The first prompt comes from the transcript's head; the folder is the
 * first one Chad selected for it (never the VM's `/sessions/<vm>`, which is no host path), and the title, archive and
 * scheduled run come from the record. Its `local-agent` entry point excludes nothing. Cowork records no wait on Chad, so
 * a scheduled task's run is always quiet, as a desktop one that does not wait is. `root` is the Cowork folder the
 * records were read from.
 */
async function listCoworkSessions(since: number, root: string, records: readonly CoworkRecord[], headOf: HeadReader): Promise<OutsideSession[]> {
  const present = new Set(records.flatMap((r) => (r.transcript ? [r.transcript.path] : [])))
  for (const path of headCache.keys()) if (path.startsWith(root + sep) && !present.has(path)) headCache.delete(path)
  const sessions: OutsideSession[] = []
  for (const r of records) {
    if (!r.transcript || (r.transcript.mtimeMs < since && !r.recovered) || !SESSION_ID_RE.test(r.cliSessionId)) continue
    const head = await headOf(r.transcript.path, r.transcript.size)
    if (!head) continue
    coworkListed(r.sessionDir)
    if (head.firstMessage) sessions.push(coworkSession(r, r.transcript.mtimeMs, head.firstMessage, head.startedAt))
  }
  return sessions
}

const coworkSession = (r: CoworkRecord, mtimeMs: number, firstMessage: string, startedAt: number | null): OutsideSession => ({
  provider: 'claude',
  nativeRef: r.cliSessionId,
  folder: r.folder,
  title: r.title,
  firstMessage,
  lastActivityAt: Math.floor(mtimeMs),
  startedAt: startedAt ?? r.createdAt,
  startedIn: 'cowork',
  excluded: null,
  archived: r.archived,
  scheduled: r.scheduled,
  parentRef: null,
})

/** A scheduled task's run that does not wait on Chad: the Board leaves it out (a run that waits is a card in Needs you). */
const isQuietRun = (s: AppState | undefined): boolean => !!s?.scheduled && !s.awaitingPerson

/** A marker older than this is deleted: an approval prompt is not left waiting for a day. */
const SIGNAL_MAX_AGE_MS = 24 * 3_600_000

/**
 * Which sessions wait on a tool approval now, from the markers Orbit's approval hook leaves in `dir`
 * (`<session_id>.json`: session_id, transcript_path, at). A session waits while its marker is at or after its
 * transcript's mtime: approving or denying writes the tool result, which moves the mtime past it. Orbit owns `dir`, and
 * this is the only place it deletes files there: a marker over 24 h old (reported as not waiting, so a wait it set is
 * cleared), one whose transcript is gone, and one that is not a marker. A missing dir is no markers.
 */
export async function readApprovalSignals(dir: string, now = Date.now()): Promise<Map<string, boolean>> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (err) {
    if (isMissing(err)) return new Map()
    throw err
  }
  const read = async (name: string): Promise<[string, boolean] | null> => {
    const path = join(dir, name)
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
    return [marker.sessionId, marker.at >= transcriptMtime]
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
  archived: false,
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
 * Claude's app state for one scan, by CLI session id: the desktop app's sessions (with the approval waits, and liveness
 * when the scan read it) and Cowork's, where the desktop's entry wins a session both name. Each surface's own map is
 * kept too (their desktop ids and task ids are apart), and `records`, the Cowork records Cowork's map came from, so
 * one scan reads them once.
 */
export class ClaudeAppState extends Map<string, AppState> {
  constructor(
    readonly desktop: Map<string, AppState>,
    readonly cowork: Map<string, AppState>,
    readonly records: readonly CoworkRecord[] = [],
  ) {
    super([...cowork, ...desktop])
  }
}

const claudeAppState = (desktop: Map<string, AppState>, records: readonly CoworkRecord[]): ClaudeAppState =>
  new ClaudeAppState(desktop, coworkAppState(records), records)

/**
 * The Claude source: Claude Code sessions from the CLI transcripts, with the desktop app's per-session state, and
 * Cowork's sessions from its own records and transcripts (read in place). A
 * session the desktop app has archived counts as archived, and so does a scheduled task's run that does not wait on
 * Chad (approval waits included), so a run that waited leaves the Board once it stops.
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
  /** The desktop metadata with the approval waits folded in: who waits on Chad, before liveness. */
  const desktopWaits = async () =>
    withApprovalWaits(...(await Promise.all([readDesktopMetadata(env), signalsDir ? readApprovalSignals(signalsDir) : new Map<string, boolean>()])))
  /** The app state without liveness: the desktop's with the approval waits, and Cowork's. */
  const appStateNow = async () => claudeAppState(...(await Promise.all([desktopWaits(), readCoworkRecords(env)])))
  return {
    provider: 'claude',
    // 2: a first prompt carrying pasted images, or of images only, is found (it was missed before). 3: Cowork's
    // sessions are listed; version 2's cursor is past every one older than it. The first scan under 3 lists the first-
    // scan window once (heads are read once, yielding per file); rows already stored keep their state, dismissed too.
    // 4: Cowork sessions in the Claude app's current layout (short folders, agent sessions) are found; version 3's cursor
    // is past every one of them, as it found none.
    listingVersion: 4,
    // The scan's app state, read first, holds what the listing needs from both surfaces.
    list: (since, { appState }) => {
      const scanned = appState instanceof ClaudeAppState ? appState : undefined
      return listClaudeSessions(since, { env, desktop: scanned?.desktop, cowork: scanned?.records, log: deps.log })
    },
    // A transcript is stamped by mtime and listed with a 1s margin, so a cursor stays this far behind the listing start.
    cursorCap: (listStart) => listStart - 1000,
    // The signals dir is created at launch, so the folder watch can start on it.
    folders: () => [
      claudeProjectsDir(env),
      claudeDesktopSessionsDir(env),
      { path: coworkSessionsDir(env), accepts: isCoworkSessionWrite },
      ...(signalsDir ? [signalsDir] : []),
    ],
    appState: async () => {
      const [desktop, records] = await Promise.all([desktopWaits(), readCoworkRecords(env)])
      const live = await deps.live([...desktop.values()].flatMap((s) => (s.desktopSessionId ? [s.desktopSessionId] : [])))
      // Liveness last, so a terminal session the approval hook saw gets it too; on the desktop's sessions only, since
      // no process check covers Cowork's (they run in Cowork's VM).
      return claudeAppState(withHostRunning(desktop, live), records)
    },
    // The scan's app state when it read one (it is read first), else the same read here.
    archived: async (refs, appState) => {
      const meta = appState ?? (await appStateNow())
      return new Set(refs.filter((ref) => meta.get(ref)?.archived || isQuietRun(meta.get(ref))))
    },
    readHistory: deps.readHistory,
    refreshJobs: async (ref, jobs) => {
      const path = await claudeTranscriptPath(ref, env)
      return path ? describeJobs(path, jobs) : [...jobs]
    },
    recordPath: (ref) => claudeTranscriptPath(ref, env),
    subRecords: subagentRecords,
    parseThread: parseClaudeThread,
    // A run's session (Orbit's, or one filed into Orbit) the app may not have yet goes by the resume link, which imports
    // it; Open in Claude first refuses while another process writes it (claudeHandoffRefusal). A listed session not
    // filed, that the app does not have (one in a terminal, say), has no link: it is that terminal's to hand over. A
    // Cowork session opens in Cowork, and resumes nowhere else in place: its transcript's folder is a path in Cowork's VM.
    open: (s) =>
      s.startedIn === 'cowork'
        ? { url: s.desktopSessionId ? coworkLink(s.desktopSessionId) : null, resume: null }
        : {
            url: s.desktopSessionId ? claudeDesktopLink(s.desktopSessionId) : s.ofRun && isPlainRef(s.nativeRef) ? claudeResumeLink(s.nativeRef) : null,
            resume: resumeCommand({ provider: 'claude' }, s.nativeRef),
          },
  }
}
