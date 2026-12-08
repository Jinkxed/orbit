import { readdir, readFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { errorMessage } from '../../shared/errors'
import { isRecord } from '../../shared/guards'
import { exists, statOf, subdirs } from '../fsErrors'
import type { AppState } from '../outside/sources/types'
import { nonEmpty } from '../outside/sources/util'
import { joinByKey } from '../serial'
import { COWORK_AGENT_FOLDER, coworkOrgDirs, coworkSessionFolder, coworkSessionsDir, coworkVmRoot, LOCAL_SESSION_ID_RE } from './paths'

/** A Cowork session's transcript as last found: where it is, and its size and mtime then. */
export interface CoworkTranscript {
  path: string
  mtimeMs: number
  size: number
}

/** What Orbit takes from one Cowork session record (`<account>/<org>/local_<id>.json`). */
export interface CoworkRecord {
  /** The Claude app's id for the session (`local_<id>`), which coworkLink takes. */
  desktopSessionId: string
  /** The Claude Code session the VM ran, which names its transcript. */
  cliSessionId: string
  /** The session's own folder (coworkSessionFolder): its outputs, uploads and `.claude` on the host. */
  sessionDir: string
  /** The root the VM ran it in (`/sessions/<vm>`): from its VM process name, else its cwd; null when it names neither. */
  vmRoot: string | null
  title: string | null
  /** The host folders Chad selected for it, in order; never the VM's `/sessions/<vm>`. */
  folders: string[]
  /** The first of `folders`; null when he selected none. */
  folder: string | null
  archived: boolean
  /** The Cowork scheduled task this session is a run of; null when it is not one. */
  scheduledTaskId: string | null
  /** A scheduled task's run (`sessionType: 'scheduled'`, or it names a task). */
  scheduled: boolean
  /** When Cowork created it (epoch ms); null when the record has no time. */
  createdAt: number | null
  /** Its transcript (`<session folder>/.claude/projects/<vm folder>/<cliSessionId>.jsonl`); null while none exists. */
  transcript: CoworkTranscript | null
  /**
   * Its session folder could not be read before and reads now, and no listing took it since (coworkListed): its
   * transcript may be older than the watcher's cursor, which moved on while it could not be read, so a listing takes it
   * whatever its mtime.
   */
  recovered: boolean
}

/** A record file's own fields: the session's folder is found afresh each read (recordFiles), never cached with them. */
type Parsed = Omit<CoworkRecord, 'transcript' | 'recovered' | 'sessionDir'>
/** A record with the folder this read found for its session. */
type Located = Parsed & Pick<CoworkRecord, 'sessionDir'>

/**
 * Record files by path: the mtime they were read at, what they held (null: not a usable record), and the transcript
 * last found for them. Records run to megabytes (each carries its system prompt and MCP config), so one is parsed again
 * only when its mtime moves.
 */
const recordCache = new Map<string, { mtimeMs: number; record: Parsed | null; transcript: string | null }>()

/** The records each Cowork folder's last read found, by CLI session id. */
const lastRead = new Map<string, Map<string, CoworkRecord>>()

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** One record file's fields (its session id is its file name's); null when it is not JSON or names no CLI session. */
async function readRecord(path: string, desktopSessionId: string): Promise<Parsed | null> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
  if (!isRecord(raw)) return null
  const cliSessionId = nonEmpty(raw['cliSessionId'])
  if (!cliSessionId || /[/\\]/.test(cliSessionId)) return null
  const vmProcessName = nonEmpty(raw['vmProcessName'])
  const folders = Array.isArray(raw['userSelectedFolders']) ? raw['userSelectedFolders'].flatMap((f) => nonEmpty(f) ?? []) : []
  const scheduledTaskId = nonEmpty(raw['scheduledTaskId'])
  return {
    desktopSessionId,
    cliSessionId,
    vmRoot: vmProcessName ? coworkVmRoot(vmProcessName) : nonEmpty(raw['cwd']),
    title: nonEmpty(raw['title']),
    folders,
    folder: folders[0] ?? null,
    archived: raw['isArchived'] === true,
    scheduledTaskId,
    scheduled: scheduledTaskId !== null || raw['sessionType'] === 'scheduled',
    createdAt: isTime(raw['createdAt']) ? raw['createdAt'] : null,
  }
}

/** The transcript `<session folder>/.claude/projects/*\/<cliSessionId>.jsonl`, the newest if several hold it; null when none does. */
async function findCoworkTranscript(sessionDir: string, cliSessionId: string): Promise<CoworkTranscript | null> {
  const projects = await subdirs(join(sessionDir, '.claude', 'projects'))
  const found = await Promise.all(projects.map((project) => transcriptAt(join(project, `${cliSessionId}.jsonl`))))
  return found.reduce<CoworkTranscript | null>((best, t) => (t && (!best || t.mtimeMs > best.mtimeMs) ? t : best), null)
}

/** The file at `path` as a transcript now; null when it is gone or not a file. */
async function transcriptAt(path: string): Promise<CoworkTranscript | null> {
  const s = await statOf(path)
  return s?.isFile() ? { path, mtimeMs: s.mtimeMs, size: s.size } : null
}

/**
 * The record files in one `<account>/<org>` folder and in its agent folder, each with its session's own folder
 * (coworkSessionFolder, from the same listing); none from a folder that cannot be read.
 */
async function recordFiles(org: string): Promise<{ path: string; desktopSessionId: string; sessionDir: string }[]> {
  const inParent = async (parent: string) => {
    const names = new Set(await readdir(parent).catch(() => [] as string[]))
    return [...names].flatMap((name) => {
      const desktopSessionId = name.endsWith('.json') ? name.slice(0, -'.json'.length) : ''
      return LOCAL_SESSION_ID_RE.test(desktopSessionId)
        ? [{ path: join(parent, name), desktopSessionId, sessionDir: join(parent, coworkSessionFolder(names, desktopSessionId)) }]
        : []
    })
  }
  return (await Promise.all([inParent(org), inParent(join(org, COWORK_AGENT_FOLDER))])).flat()
}

const readJoined = joinByKey<string>()

/**
 * Read-only: every Cowork session record (`<account>/<org>/[agent/]local_<id>.json` under coworkSessionsDir), with its transcript
 * when one exists. Only the org folders and their agent folders are listed, never a session's own folder beyond its transcript (its outputs and
 * uploads can be large). Records and transcripts are stat'd all at once; a record is parsed again only when its mtime
 * moved, one at a time, yielding to the event loop after each, and its transcript looked for again only when the one
 * last found is gone. A record that is not JSON, names no CLI session, or cannot be read is skipped; one whose session
 * folder cannot be read has no transcript (transcriptOf). No Cowork folder is no records. A call while a read of the same folder runs answers that read.
 */
export function readCoworkRecords(env: NodeJS.ProcessEnv = process.env): Promise<CoworkRecord[]> {
  const root = coworkSessionsDir(env)
  return readJoined(root, () => scanRecords(root))
}

async function scanRecords(root: string): Promise<CoworkRecord[]> {
  const files = (await Promise.all((await coworkOrgDirs(root)).map(recordFiles))).flat()
  const mtimes = await Promise.all(files.map((f) => statOf(f.path).then((s) => s?.mtimeMs ?? null, () => null)))
  const seen = new Set<string>()
  const usable: { record: Located; cached: { transcript: string | null } }[] = []
  for (const [i, { path, desktopSessionId, sessionDir }] of files.entries()) {
    const mtimeMs = mtimes[i]
    if (mtimeMs == null) continue
    seen.add(path)
    let cached = recordCache.get(path)
    if (cached?.mtimeMs !== mtimeMs) {
      cached = { mtimeMs, record: await readRecord(path, desktopSessionId), transcript: null }
      recordCache.set(path, cached)
      await yieldToEventLoop()
    }
    // The session's folder is resolved afresh each read, never cached with the record: a new session's record is written
    // before the app makes its folder, and the record need not change again once the folder appears.
    if (cached.record) usable.push({ record: { ...cached.record, sessionDir }, cached })
  }
  for (const path of recordCache.keys()) if (path.startsWith(root + sep) && !seen.has(path)) recordCache.delete(path)
  const dirs = new Set(usable.map(({ record }) => record.sessionDir))
  for (const known of [unreadable, recovered]) for (const dir of known.keys()) if (dir.startsWith(root + sep) && !dirs.has(dir)) known.delete(dir)
  const records = await Promise.all(
    usable.map(async ({ record, cached }): Promise<CoworkRecord> => {
      const transcript = await transcriptOf(record, cached.transcript)
      cached.transcript = transcript?.path ?? null
      return { ...record, transcript, recovered: recovered.has(record.sessionDir) }
    }),
  )
  // One record per Claude Code session: two records naming the same one (a record the app moved between an org and its
  // agent folder, say) list once, by the newest transcript.
  const byRef = new Map<string, CoworkRecord>()
  for (const r of records) {
    const kept = byRef.get(r.cliSessionId)
    if (!kept || (r.transcript?.mtimeMs ?? -1) > (kept.transcript?.mtimeMs ?? -1)) byRef.set(r.cliSessionId, r)
  }
  lastRead.set(root, byRef)
  return [...byRef.values()]
}

/** Each session folder whose transcript could not be looked for, with why: logged once while it fails the same way. */
const unreadable = new Map<string, string>()
/** Session folders that could not be read and read again since, until a listing takes them (CoworkRecord.recovered). */
const recovered = new Set<string>()

/** A listing took the session in `sessionDir`: from now it is listed by its transcript's mtime, like any other. */
export function coworkListed(sessionDir: string): void {
  recovered.delete(sessionDir)
}

/**
 * A record's transcript: the one last found while it is there, else looked for again. A session folder that cannot be
 * read (EACCES, say) is a session with no transcript, logged once, so one such folder never fails the whole read; once it
 * reads again it is recovered.
 */
async function transcriptOf(record: Located, known: string | null): Promise<CoworkTranscript | null> {
  try {
    const transcript = (known ? await transcriptAt(known) : null) ?? (await findCoworkTranscript(record.sessionDir, record.cliSessionId))
    if (unreadable.delete(record.sessionDir)) recovered.add(record.sessionDir)
    return transcript
  } catch (err) {
    const why = errorMessage(err)
    if (unreadable.get(record.sessionDir) !== why) console.warn(`[orbit] reading Cowork session ${record.desktopSessionId} failed: ${why}`)
    unreadable.set(record.sessionDir, why)
    return null
  }
}

/** The Cowork records as app state, by CLI session id. Cowork records no turn state, focus or wait, and no process check applies. */
export function coworkAppState(records: readonly CoworkRecord[]): Map<string, AppState> {
  const state = new Map<string, AppState>()
  for (const r of records) {
    state.set(r.cliSessionId, {
      title: r.title,
      desktopSessionId: r.desktopSessionId,
      lastFocusedAt: null,
      awaitingPerson: false,
      cwd: r.folder,
      archived: r.archived,
      scheduledTaskId: r.scheduledTaskId,
      scheduled: r.scheduled,
      startedAt: r.createdAt,
      turnOpen: false,
      summary: null,
      wrapUp: null,
      parentRef: null,
    })
  }
  return state
}

/** Whether the last read of Cowork's records found CLI session `cliSessionId` among them. */
export function isKnownCoworkSession(cliSessionId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return lastRead.get(coworkSessionsDir(env))?.has(cliSessionId) ?? false
}

/**
 * Read only: the transcript of the Cowork session that ran CLI session `cliSessionId`, as the last read of Cowork's
 * records found it (each watcher scan reads them again), while it is still there; null otherwise. The records are read
 * here only when this process has not read them yet, so a session Cowork does not have never costs a pass over them.
 */
export async function coworkTranscriptPath(cliSessionId: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const root = coworkSessionsDir(env)
  if (!lastRead.has(root)) await readCoworkRecords(env)
  const known = lastRead.get(root)?.get(cliSessionId)?.transcript?.path
  return known && (await exists(known)) ? known : null
}
