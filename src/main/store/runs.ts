import { rekeyRecords } from '../plugins/records'
import { randomUUID } from 'node:crypto'
import { fileNames, type StoredAttachment } from '../../shared/attachments'
import { NOTICE_EVENT_TYPES, withFiles, type ThreadItem } from '../../shared/thread'
import type { DatabaseSync } from 'node:sqlite'
import { parseCardKey, sessionCardKey, sessionRefKey } from '../../shared/board'
import { sessionLink } from '../../shared/orbitLinks'
import { DOT_PARENT_REF } from '../../shared/dot'
import { folderListJson, readFolderList, RUN_FOLDERS_DAMAGED } from '../../shared/extraFolders'
import { isObserved, startedIn } from '../../shared/outside'
import { describePending } from '../../shared/pendingPrompt'
import { isFinalAnswer } from '../../shared/runs'
import { ACTIVE_STATUSES, isActive, isTerminal, runWaitingReason, TERMINAL_STATUSES } from '../../shared/status'
import { type NeedsYouReason, type PendingRequest, type RunOutside, type StartedIn, type PermissionProfile, type Provider, type RecoveryRecord, type Run, type RunStatus, type SessionStep } from '../../shared/types'
import { parseJsonObject } from '../jsonl'
import { MCP_APPROVAL_QUESTION_PREFIX, QUESTION_METHOD } from '../providers/codex/requests'
import type { NormalizedEvent, StoredTurn } from '../providers/types'
import { rekeyCard } from './board'
import { rekeySessionLinks } from './linkedWork'
import { indexMessage } from './messageIndex'
import { iso, onRollback, sqlList, stmt, transaction } from './sqlite'
import { liveJobs, processRunningOf, recordRead, RUN_SESSION_JOIN, trackOrbitSession, waitsOnYouSql } from './external'
import type { SyncState } from './sessionTitles'

interface RunRow {
  id: string
  instruction: string
  provider: string
  model: string | null
  effort: string | null
  fast: number
  fast_known: number
  permission_profile: string | null
  folder: string | null
  native_ref: string | null
  origin: string
  status: string
  error: string | null
  has_output: number
  title: string | null
  generated_title: string | null
  /** RUN_WAITS_ON_YOU_SQL: its own turn's judgment, or, observed, its session's. */
  waits_on_you: number
  managed_result: 'done' | 'failed' | null
  /** Joined from the run's session row (external_sessions); null when it has none. */
  outside_started_in: string | null
  outside_last_turn: string | null
  outside_record_activity_at: number | null
  outside_driven_at: number | null
  outside_id: string | null
  outside_session_started_at: number | null
  outside_job_list: string | null
  outside_desktop_running: number | null
  outside_step: string | null
  /** Joined from session_titles: the session's own name and where its push to the app stands; null when it has none. */
  session_title: string | null
  session_sync: SyncState | null
  session_sync_error: string | null
  started_at: number | null
  last_event_at: number | null
  ended_at: number | null
  output_seen_at: number | null
  stopping_at: number | null
  stop_shortfall: string | null
  extra_folders: string | null
}

interface PendingRow {
  id: string
  run_id: string
  provider_request_id: string
  kind: string
  prompt: string | null
  state: string
}

/**
 * A run's saved extra folders. A column that does not read is the run's error (RUN_FOLDERS_DAMAGED), so its sends are
 * refused until a new list is set, and never names a list to its provider: read short, it would take folders away.
 */
function runExtraFolders(r: RunRow): Pick<Run, 'extraFolders' | 'extraFoldersSet' | 'extraFoldersError'> {
  const extraFolders = readFolderList(r.extra_folders)
  if (extraFolders === null) return { extraFolders: [], extraFoldersSet: false, extraFoldersError: RUN_FOLDERS_DAMAGED }
  // A run Orbit started decided them from its start (one from before extra folders, stored null, decided none).
  return { extraFolders, extraFoldersSet: r.extra_folders !== null || r.origin === 'orbit' }
}

function toRun(r: RunRow): Run {
  const read = recordRead(r.outside_driven_at, r.status as RunStatus)
  const step = read ? parseJsonObject<SessionStep>(r.outside_step) : null
  return {
    id: r.id,
    provider: r.provider as Provider,
    model: r.model ?? '',
    effort: r.effort,
    fast: r.fast === 1,
    ...(r.provider === 'codex' && r.origin === 'external' ? { fastKnown: r.fast_known === 1 } : {}),
    permissionProfile: (r.permission_profile ?? 'auto') as PermissionProfile,
    folder: r.folder ?? '',
    ...runExtraFolders(r),
    nativeRef: r.native_ref,
    origin: r.origin as Run['origin'],
    status: r.status as RunStatus,
    error: r.error,
    startedAt: iso(r.started_at) ?? '',
    lastEventAt: iso(r.last_event_at),
    endedAt: iso(r.ended_at),
    hasOutput: r.has_output === 1,
    outputSeenAt: iso(r.output_seen_at),
    title: r.title ?? '',
    generatedTitle: r.generated_title,
    sessionTitle: r.session_title,
    sessionSync: r.session_sync === null ? null : { state: r.session_sync, error: r.session_sync_error },
    ...(r.stopping_at !== null ? { stopping: true as const } : {}),
    ...(r.stop_shortfall !== null ? { stopUnfinished: true as const } : {}),
    waitsOnYou: r.waits_on_you === 1,
    ...((r.managed_result === 'done' || r.managed_result === 'failed') && { managedResult: r.managed_result }),
    // The run's session row: a filed outside session, or a Claude session Orbit started (driven until continued
    // elsewhere). Its jobs and step count while its record is read (recordRead): observed, or driven with no turn in Orbit.
    outside:
      r.outside_id !== null
        ? {
            startedIn: (r.outside_started_in as StartedIn | null) ?? startedIn(r.provider as Provider),
            driven: r.outside_driven_at !== null,
            lastTurn: r.outside_last_turn as RunOutside['lastTurn'],
            recordActivityAt: iso(r.outside_record_activity_at),
            sessionStartedAt: iso(r.outside_session_started_at),
            processRunning: processRunningOf(r.outside_desktop_running),
            jobs: read ? liveJobs(r.outside_job_list, r.outside_desktop_running, r.outside_driven_at !== null) : [],
            ...(step ? { step } : {}),
          }
        : null,
  }
}

function toPending(r: PendingRow): PendingRequest {
  return {
    id: r.id,
    runId: r.run_id,
    providerRequestId: r.provider_request_id,
    kind: r.kind as PendingRequest['kind'],
    prompt: r.prompt === null ? null : JSON.parse(r.prompt),
    state: r.state as PendingRequest['state'],
  }
}

export interface NewRun {
  instruction: string
  /** What the run is called while its instruction is empty (a message of files alone): attachmentsTitle. */
  untitled?: string
  provider: Provider
  model: string
  effort: string | null
  /** Fast mode; standard speed when omitted. */
  fast?: boolean
  permissionProfile: PermissionProfile
  folder: string
  /** Extra folders beside the main one, already validated (validateExtraFolders); none when omitted. */
  extraFolders?: string[]
  /** 'external' for a session started outside Orbit and filed; 'orbit' when omitted. */
  origin?: Run['origin']
  /** The provider session, when known at creation (a filed outside session). */
  nativeRef?: string | null
  /** The session it was started under, as provider:native_ref (parentRefKey); null when none. */
  parentRef?: string | null
  /** 'starting' when omitted. */
  status?: RunStatus
}

/**
 * SQL true for a run of alias `r` that is a filed outside session Orbit only observes (not continued in Orbit): its
 * provider's record, not Orbit, says what it is doing, so restart reconcile leaves it be.
 */
const OBSERVED_RUN_SQL = `EXISTS (SELECT 1 FROM external_sessions es2 WHERE es2.run_id = r.id AND es2.state = 'filed' AND es2.driven_at IS NULL)`

/** SQL true when run `r` is one Orbit itself drives through a starting or running turn. */
const DRIVEN_ACTIVE_SQL = `r.status IN (${sqlList(ACTIVE_STATUSES)}) AND NOT ${OBSERVED_RUN_SQL}`

/** SQL true when the session row `es` joined to a run (RUN_SESSION_JOIN) is a filed outside session Orbit only observes. */
const observedSessionSql = (es: string): string => `(${es}.state = 'filed' AND ${es}.driven_at IS NULL)`

const REPORTS_TO_AGENT = '(r.agent_started = 1 OR es.agent_started IS 1)'

/**
 * SQL 1 when a run (alias `r`, its session row `es` by RUN_SESSION_JOIN) waits on Chad in text (Run.waitsOnYou), else 0,
 * by whoever owns its turns now: observed, its record judged so (waitsOnYouSql; Orbit's judgment of its own earlier
 * turn was answered or overtaken where it runs); otherwise its own latest turn was judged so as it ended.
 */
export const RUN_WAITS_ON_YOU_SQL = `NOT ${REPORTS_TO_AGENT} AND COALESCE(CASE WHEN ${observedSessionSql('es')}
    THEN ${waitsOnYouSql('es')} ELSE r.waits_on_you_at IS NOT NULL END, 0)`

/**
 * A run row plus whether it waits on Chad in text (RUN_WAITS_ON_YOU_SQL) and its session's own name (session_titles, by
 * provider and native ref), so every read of a run names it the same way.
 */
const RUN_COLUMNS = `r.*, ${RUN_WAITS_ON_YOU_SQL} AS waits_on_you,
    es.id AS outside_id, es.started_in AS outside_started_in, es.last_turn AS outside_last_turn,
    es.record_activity_at AS outside_record_activity_at, es.driven_at AS outside_driven_at,
    es.session_started_at AS outside_session_started_at, es.background_job_list AS outside_job_list, es.desktop_running AS outside_desktop_running,
    es.session_step AS outside_step, st.title AS session_title, st.sync AS session_sync, st.sync_error AS session_sync_error`
const RUN_FROM = `FROM runs r
  LEFT JOIN external_sessions es ON ${RUN_SESSION_JOIN}
  LEFT JOIN session_titles st ON st.provider = r.provider AND st.native_ref = r.native_ref`
const RUN_SELECT = `SELECT ${RUN_COLUMNS} ${RUN_FROM}`

export const RUN_TITLE_LENGTH = 40

const oneLineChars = (instruction: string): string[] => Array.from(instruction.replace(/\s+/g, ' ').trim())

/** True when the plain run title shows the whole instruction, so nothing is cut and no generated title is needed. */
export const fitsRunTitle = (instruction: string): boolean => oneLineChars(instruction).length <= RUN_TITLE_LENGTH

/**
 * The run's title: the instruction on one line, cut at a word boundary within RUN_TITLE_LENGTH characters (code
 * points, so an emoji is never split) with an ellipsis when cut.
 */
export function runTitle(instruction: string): string {
  const chars = oneLineChars(instruction)
  if (chars.length <= RUN_TITLE_LENGTH) return chars.join('')
  const head = chars.slice(0, RUN_TITLE_LENGTH)
  const space = chars[RUN_TITLE_LENGTH] === ' ' ? RUN_TITLE_LENGTH : head.lastIndexOf(' ')
  return `${(space > 0 ? head.slice(0, space) : head).join('').trimEnd()}…`
}

/** A run, on the board. */
export function createRun(db: DatabaseSync, input: NewRun): Run {
  const runId = randomUUID()
  const now = Date.now()
  stmt(
    db,
    `INSERT INTO runs(id, instruction, provider, model, effort, fast, permission_profile, folder, native_ref, origin, status, title,
       started_at, last_event_at, parent_ref, extra_folders)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    runId, input.instruction, input.provider, input.model, input.effort, input.fast ? 1 : 0, input.permissionProfile,
    input.folder, input.nativeRef ?? null, input.origin ?? 'orbit', input.status ?? 'starting', runTitle(input.instruction.trim() ? input.instruction : (input.untitled ?? '')), now, now,
    // Orbit's own run has decided its folders, even as none; a filed outside session names none until Chad sets some.
    input.parentRef ?? null, input.origin === 'external' ? null : folderListJson(input.extraFolders ?? []),
  )
  return getRun(db, runId)!
}

/**
 * Replaces a run's extra folders (already validated); throws for an unknown run. Always stored as JSON, '[]' for none,
 * so the run reads as one whose folders Orbit decided (Run.extraFoldersSet), never as one that named none.
 */
export function setRunExtraFolders(db: DatabaseSync, runId: string, folders: string[]): void {
  if (stmt(db, 'UPDATE runs SET extra_folders = ? WHERE id = ?').run(folderListJson(folders), runId).changes === 0) throw new Error(`Unknown run ${runId}`)
}

export function getRun(db: DatabaseSync, id: string): Run | null {
  const row = stmt(db, `${RUN_SELECT} WHERE r.id = ?`).get(id) as unknown as RunRow | undefined
  return row ? toRun(row) : null
}

/** The model a run continues on (an outside session Orbit takes over with an unknown model gets the default). */
export function setRunModel(db: DatabaseSync, runId: string, model: string): void {
  stmt(db, 'UPDATE runs SET model = ? WHERE id = ?').run(model, runId)
}

/** Marks a run's Stop as under way (Run.stopping), or no longer. */
export function setRunStopping(db: DatabaseSync, runId: string, stopping: boolean): void {
  stmt(db, 'UPDATE runs SET stopping_at = ? WHERE id = ?').run(stopping ? Date.now() : null, runId)
}

/**
 * Everything written to the run's session until now was Orbit's (a Stop's processes, which store no events): its last
 * event time moves up to now, so a record read later never takes those writes for another process's (continuedElsewhere).
 */
export function markOrbitWrote(db: DatabaseSync, runId: string): void {
  stmt(db, 'UPDATE runs SET last_event_at = max(coalesce(last_event_at, 0), ?) WHERE id = ?').run(Date.now(), runId)
}

/**
 * Ends the run's Stop in one step (Run.stopping goes): what its processes wrote to the session until now was Orbit's
 * when `orbitWrote` (markOrbitWrote). `unfinished` records whether it left something it could not stop (Run.stopUnfinished),
 * with the `shortfall` it said (the error it set), and undefined leaves that as it was; `error` sets the run's error
 * (undefined: unchanged).
 */
export function endStop(db: DatabaseSync, runId: string, end: { orbitWrote?: boolean; unfinished?: boolean; shortfall?: string; error?: string | null }): void {
  transaction(db, () => {
    setRunStopping(db, runId, false)
    if (end.orbitWrote) markOrbitWrote(db, runId)
    if (end.unfinished !== undefined) stmt(db, 'UPDATE runs SET stop_shortfall = ? WHERE id = ?').run(end.unfinished ? (end.shortfall ?? '') : null, runId)
    if (end.error !== undefined) setRunError(db, runId, end.error)
  })
}

/** What the run's unfinished Stop said it fell short of (endStop); null when none is unfinished, or it said nothing. */
export function stopShortfall(db: DatabaseSync, runId: string): string | null {
  return (stmt(db, 'SELECT stop_shortfall FROM runs WHERE id = ?').get(runId) as { stop_shortfall: string | null } | undefined)?.stop_shortfall || null
}

/** At launch: a Stop that was under way when Orbit closed is over. */
export function clearRunsStopping(db: DatabaseSync): void {
  stmt(db, 'UPDATE runs SET stopping_at = NULL WHERE stopping_at IS NOT NULL').run()
}

/** The speed the CLI really runs the session at (a fast run it runs at standard speed is recorded standard). */
export function setRunFast(db: DatabaseSync, runId: string, fast: boolean, known?: boolean): void {
  stmt(db, 'UPDATE runs SET fast = ?, fast_known = coalesce(?, fast_known) WHERE id = ?')
    .run(fast ? 1 : 0, known === undefined ? null : Number(known), runId)
}

/** The effort the run's next messages run at (Chad changed it mid-session); null: the model's own default. */
export function setRunEffort(db: DatabaseSync, runId: string, effort: string | null): void {
  stmt(db, 'UPDATE runs SET effort = ? WHERE id = ?').run(effort, runId)
}

/** Housekeeping's write: a generated title. */
export function setGeneratedTitle(db: DatabaseSync, runId: string, title: string): void {
  stmt(db, 'UPDATE runs SET generated_title = ? WHERE id = ?').run(title, runId)
}

export function reportsToAgent(db: DatabaseSync, runId: string): boolean {
  return !!stmt(db, `SELECT 1 FROM runs r LEFT JOIN external_sessions es ON ${RUN_SESSION_JOIN}
    WHERE r.id = ? AND ${REPORTS_TO_AGENT}`).get(runId)
}

/** Records whether the run's latest turn waits on Chad in text (see Run.waitsOnYou). Returns true when it changed. */
export function setWaitsOnYou(db: DatabaseSync, runId: string, waits: boolean): boolean {
  return Number(
    stmt(db, `UPDATE runs SET waits_on_you_at = ?1,
      done_at = CASE WHEN ?3 AND managed_result = 'done' THEN NULL ELSE done_at END,
      done_revision = done_revision + (?3 AND managed_result IS 'done'),
      managed_result = CASE WHEN ?3 AND managed_result = 'done' THEN NULL ELSE managed_result END
      WHERE id = ?2 AND (waits_on_you_at IS NOT NULL) != ?3`).run(waits ? Date.now() : null, runId, waits ? 1 : 0).changes,
  ) === 1
}

/** The instruction a run was started with. */
export function runInstruction(db: DatabaseSync, runId: string): string | null {
  const row = stmt(db, 'SELECT instruction FROM runs WHERE id = ?').get(runId) as
    | { instruction: string }
    | undefined
  return row?.instruction ?? null
}

/** The run's highest stored event sequence (0 when it has none): a bound that later reads stop at. */
export function lastEventSeq(db: DatabaseSync, runId: string): number {
  return (stmt(db, 'SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE run_id = ?').get(runId) as { n: number }).n
}

/** A later prompt, answer or turn supersedes a reply hint for this turn. */
export function hasNewerTurnActivity(db: DatabaseSync, runId: string, endSeq: number): boolean {
  return stmt(db, `SELECT 1 FROM events WHERE run_id = ? AND seq > ?
    AND type IN ('message', 'turn.started', 'run.failed') LIMIT 1`).get(runId, endSeq) !== undefined
}

/**
 * The sequence of the turn.completed event before the one that ended the turn at `uptoSeq` (0 when none): where that
 * turn's own events start, as stored, for a turn whose start Orbit did not see this launch.
 */
export function previousTurnEndSeq(db: DatabaseSync, runId: string, uptoSeq: number): number {
  const row = stmt(
    db,
    `SELECT max(seq) AS seq FROM events WHERE run_id = ?1 AND type = 'turn.completed'
       AND seq < (SELECT max(seq) FROM events WHERE run_id = ?1 AND type = 'turn.completed' AND seq <= ?2)`,
  ).get(runId, uptoSeq) as { seq: number | null }
  return row.seq ?? 0
}

/** The run's notice events (NOTICE_EVENT_TYPES), oldest first, as thread notices placed by when each was recorded. */
export function runNotices(
  db: DatabaseSync,
  runId: string,
  types: readonly string[] = NOTICE_EVENT_TYPES,
): Extract<ThreadItem, { kind: 'notice' }>[] {
  const rows = stmt(db, `SELECT seq, payload, at FROM events WHERE run_id = ? AND type IN (${sqlList(types)}) ORDER BY seq`).all(runId) as {
    seq: number
    payload: string
    at: number
  }[]
  return rows.map((r) => ({ kind: 'notice', id: `ev-${r.seq}`, text: (JSON.parse(r.payload) as { message: string }).message, at: iso(r.at)! }))
}

/**
 * A run's stored events in order, after sequence `afterSeq` and up to and including `uptoSeq`, optionally only its
 * messages (what housekeeping reads).
 */
export function listEventsForRun(
  db: DatabaseSync,
  runId: string,
  opts: { afterSeq?: number; uptoSeq?: number; type?: 'message' } = {},
): NormalizedEvent[] {
  const bounds = [runId, opts.afterSeq ?? 0, opts.uptoSeq ?? Number.MAX_SAFE_INTEGER] as const
  const onlyMessages = opts.type === 'message' ? " AND type = 'message'" : ''
  const rows = stmt(db, `SELECT payload FROM events WHERE run_id = ? AND seq > ? AND seq <= ?${onlyMessages} ORDER BY seq`).all(...bounds) as {
    payload: string
  }[]
  return rows.map((r) => JSON.parse(r.payload) as NormalizedEvent)
}

/**
 * The Codex item ids among the run's stored events, and the turn ids its turn.started events carry, from its last
 * stored turn.started before the last event with an item id on (all of them when there is none): the items of the
 * provider turn that holds the last item Orbit stored, and of any turn after it, with those turns' ids, which is all a
 * reattach compares (CodexAdapter.reattach). Earlier turns are left out, so the read stays bounded by the latest turns,
 * however long the run.
 */
export function storedItemIds(db: DatabaseSync, runId: string): string[] {
  // Each item's id, and each turn.started's turn id, from the same window.
  const rows = stmt(
    db,
    `SELECT DISTINCT id FROM (
     SELECT COALESCE(json_extract(payload, '$.itemId'), CASE WHEN type = 'turn.started' THEN json_extract(payload, '$.turnId') END) AS id
     FROM events
     WHERE run_id = ?1 AND seq >= COALESCE((
       SELECT max(seq) FROM events WHERE run_id = ?1 AND type = 'turn.started' AND seq < (
         SELECT max(seq) FROM events WHERE run_id = ?1 AND json_extract(payload, '$.itemId') IS NOT NULL
       )
     ), 0)
     ) WHERE id IS NOT NULL`,
  ).all(runId) as { id: string }[]
  return rows.map((r) => r.id)
}

/** A message Orbit sent into a session: its text as the session got it, and when (epoch ms). */
export interface SentMessage {
  text: string
  at: number
  /** The names of the files it carried (all but the inline images). */
  files?: string[]
  /** Posted into a live session's inbox (inboxText), rather than sent into Orbit's own process. */
  inbox?: true
}

export const USER_MESSAGE = "type = 'message' AND json_extract(payload, '$.role') = 'user'"
export const USER_EVENTS = 'events INDEXED BY idx_events_user'

/** The run's latest user messages (what Orbit sent into it), newest first, at most `limit`. */
export function recentUserMessages(db: DatabaseSync, runId: string, limit = 20): SentMessage[] {
  const rows = stmt(
    db,
    `SELECT json_extract(payload, '$.text') AS text, json_extract(payload, '$.images') AS images, at
     FROM ${USER_EVENTS} WHERE run_id = ? AND ${USER_MESSAGE} ORDER BY seq DESC LIMIT ?`,
  ).all(runId, limit) as { text: unknown; images: string | null; at: number }[]
  return rows.flatMap((r) =>
    typeof r.text === 'string' ? [{ text: r.text, at: r.at, ...withFiles(r.images ? fileNames(JSON.parse(r.images) as StoredAttachment[]) : []) }] : [],
  )
}

/** Exactly the live reply and its originating prompt, provided no newer user message superseded it. */
export function committedExchange(db: DatabaseSync, runId: string, user: number, answer: number) {
  const row = stmt(db, `SELECT u.payload AS prompt, u.at AS sent, a.payload AS reply, a.at AS received,
      NOT EXISTS(SELECT 1 FROM ${USER_EVENTS} WHERE run_id = ?1 AND ${USER_MESSAGE} AND seq < ?2) AS first
    FROM events u JOIN events a ON a.run_id = u.run_id AND a.seq = ?3
    WHERE u.run_id = ?1 AND u.seq = ?2 AND u.seq = (
      SELECT max(seq) FROM ${USER_EVENTS} WHERE run_id = ?1 AND ${USER_MESSAGE}
    )`).get(runId, user, answer) as { prompt: string; sent: number; reply: string; received: number; first: number } | undefined
  if (!row) return
  const prompt = JSON.parse(row.prompt) as NormalizedEvent
  const reply = JSON.parse(row.reply) as NormalizedEvent
  if (prompt.type !== 'message' || prompt.role !== 'user' || reply.type !== 'message' || reply.role !== 'assistant') return
  return { prompt, reply, sent: row.sent, received: row.received, first: !!row.first }
}

/** The run's last user message at or before sequence `uptoSeq`; null when there is none. */
function lastUserEvent(db: DatabaseSync, runId: string, uptoSeq: number): Extract<NormalizedEvent, { type: 'message' }> | null {
  const row = stmt(
    db,
    `SELECT payload FROM ${USER_EVENTS} WHERE run_id = ? AND ${USER_MESSAGE}
       AND seq <= ? ORDER BY seq DESC LIMIT 1`,
  ).get(runId, uptoSeq) as { payload: string } | undefined
  if (!row) return null
  const e = JSON.parse(row.payload) as NormalizedEvent
  return e.type === 'message' ? e : null
}

/** What Orbit stored about a run's last turn (StoredTurn), with that last user message's sequence number (null: none). */
export interface StoredUserTurn extends StoredTurn {
  lastUserSeq: number | null
  requiresFreshInputs?: true
}

/**
 * What Orbit stored about the run's last turn, for reconciling after a restart: the full text the agent received
 * with the last user message, when it was stored, and whether any event other than run.started or a heartbeat was
 * stored after it.
 */
export function lastUserTurn(db: DatabaseSync, runId: string): StoredUserTurn {
  const row = stmt(
    db,
    `SELECT seq, at, payload FROM ${USER_EVENTS} WHERE run_id = ? AND ${USER_MESSAGE}
     ORDER BY seq DESC LIMIT 1`,
  ).get(runId) as { seq: number; at: number; payload: string } | undefined
  if (!row) return { lastUserText: null, lastUserAt: null, hasLaterEvent: false, isFirst: false, lastUserSeq: null }
  const e = JSON.parse(row.payload) as NormalizedEvent
  // A resume emits run.started and a live CLI heartbeats before it reads anything: neither proves the message arrived,
  // and neither does Orbit's own note on the record after a restart.
  const later = stmt(
    db,
    "SELECT 1 FROM events WHERE run_id = ? AND seq > ? AND type NOT IN ('run.started', 'heartbeat', 'recovery.record') LIMIT 1",
  ).get(runId, row.seq)
  const earlier = stmt(
    db,
    `SELECT 1 FROM ${USER_EVENTS} WHERE run_id = ? AND seq < ? AND ${USER_MESSAGE} LIMIT 1`,
  ).get(runId, row.seq)
  return {
    lastUserText: e.type === 'message' ? e.text : null,
    lastUserAt: iso(row.at),
    hasLaterEvent: later !== undefined,
    isFirst: earlier === undefined,
    lastUserSeq: Number(row.seq),
    ...(e.type === 'message' && e.requiresFreshInputs && { requiresFreshInputs: true }),
  }
}

/**
 * The runs to reconcile at launch: every starting or running run (a crash leaves them so), plus runs an earlier
 * launch interrupted with `closedError` that ended since `sinceMs` and were never checked against their record. An
 * observed outside run is left out: the outside watcher reads its record instead.
 */
export function runsToReconcile(db: DatabaseSync, closedError: string, sinceMs: number): Run[] {
  return (
    stmt(
      db,
      `${RUN_SELECT} WHERE (r.status IN (${sqlList(ACTIVE_STATUSES)})
         OR (r.status = 'interrupted' AND r.error = ? AND r.recovery_checked_at IS NULL
             AND COALESCE(r.ended_at, r.last_event_at) >= ?))
         AND NOT ${OBSERVED_RUN_SQL}
       ORDER BY r.started_at, r.rowid`,
    ).all(closedError, sinceMs) as unknown as RunRow[]
  ).map(toRun)
}

/**
 * How many runs of `providers` Orbit itself drives through a turn now; a filed outside session it only observes is
 * left out.
 */
export function drivenActiveCount(db: DatabaseSync, providers: readonly Provider[]): number {
  return (stmt(db, `SELECT count(*) AS n FROM runs r WHERE ${DRIVEN_ACTIVE_SQL} AND r.provider IN (${sqlList(providers)})`).get() as { n: number }).n
}

/** The run was checked against the provider's record after a restart; a later launch does not check it again. */
export function markRecoveryChecked(db: DatabaseSync, runId: string): void {
  stmt(db, 'UPDATE runs SET recovery_checked_at = ? WHERE id = ?').run(Date.now(), runId)
}

/** The run's latest note on its provider record after a restart; null when it has none. */
export function lastRecoveryRecord(db: DatabaseSync, runId: string): RecoveryRecord | null {
  const row = stmt(db, "SELECT payload FROM events WHERE run_id = ? AND type = 'recovery.record' ORDER BY seq DESC LIMIT 1").get(
    runId,
  ) as { payload: string } | undefined
  if (!row) return null
  const e = JSON.parse(row.payload) as NormalizedEvent
  return e.type === 'recovery.record' ? e.record : null
}

/** An open uncertain delivery: its event, and that event's sequence number, which names it. */
export interface OpenDelivery {
  seq: number
  event: Extract<NormalizedEvent, { type: 'delivery.uncertain' }>
}

// Each boundary is a separate index seek, even after a long stream of assistant messages.
export function deliveryBoundary(db: DatabaseSync, runId: string) {
  const row = stmt(db, `SELECT
    (SELECT max(seq) FROM events WHERE run_id = ?1 AND type = 'delivery.uncertain') AS offered,
    (SELECT max(seq) FROM events WHERE run_id = ?1 AND type = 'delivery.resolved') AS resolved,
    (SELECT max(seq) FROM ${USER_EVENTS} WHERE run_id = ?1 AND ${USER_MESSAGE}) AS sent,
    (SELECT max(seq) FROM saved_replies WHERE run_id = ?1) AS saved`).get(runId)!
  const offered = Number(row.offered)
  const latest = Math.max(offered, Number(row.resolved), Number(row.sent))
  const saved = Number(row.saved)
  return { latest, open: latest === offered ? offered : saved, uncertain: latest === offered && offered > saved }
}

/** A confirmed unsent draft is safe to keep while an independent phone turn is controlled. */
export function hasUncertainDelivery(db: DatabaseSync, runId: string) {
  return deliveryBoundary(db, runId).uncertain
}

/** A later user message supersedes uncertainty. Confirmed unsent drafts require an explicit choice. */
export function openDelivery(db: DatabaseSync, runId: string): OpenDelivery | null {
  const { open } = deliveryBoundary(db, runId)
  if (!open) return null
  const row = stmt(db, 'SELECT payload FROM events WHERE run_id = ? AND seq = ?').get(runId, open)!
  return { seq: open, event: JSON.parse(String(row.payload)) as OpenDelivery['event'] }
}

/**
 * The run's open uncertain delivery (openDelivery) with the recorded message it is about, which Send again sends and the
 * thread shows: the one it names, else (an event stored before deliveries named theirs) the run's last before it.
 */
export function openDeliveryMessage(
  db: DatabaseSync,
  runId: string,
): (OpenDelivery & { message: Extract<NormalizedEvent, { type: 'message' }> | null }) | null {
  const open = openDelivery(db, runId)
  return open && { ...open, message: lastUserEvent(db, runId, open.event.messageSeq ?? open.seq) }
}

/**
 * Records the run's native ref and moves its board card key with it (from `run:<id>`, or from its old ref when a fresh
 * start replaced it), so a group or pin made before the ref arrived stays with the card. Returns whether a card moved,
 * so the caller can tell the board. Orbit's own Claude runs keep their tracked session row (trackOrbitSession) on every
 * call.
 */
export function setNativeRef(db: DatabaseSync, runId: string, nativeRef: string): boolean {
  return transaction(db, () => {
    const run = stmt(db, 'SELECT provider, native_ref FROM runs WHERE id = ?').get(runId) as { provider: Provider; native_ref: string | null } | undefined
    if (!run) return false
    if (run.native_ref !== nativeRef) stmt(db, 'UPDATE runs SET native_ref = ? WHERE id = ?').run(nativeRef, runId)
    trackOrbitSession(db, runId)
    if (run.native_ref === nativeRef) return false
    const from = sessionCardKey(run.provider, run.native_ref, runId)
    const to = sessionCardKey(run.provider, nativeRef)
    // Follow a replacement only if the old conversation no longer opens.
    if (run.native_ref && stmt(db, `SELECT 1
      WHERE NOT EXISTS (SELECT 1 FROM runs WHERE provider = ?1 AND native_ref = ?2)
        AND NOT EXISTS (SELECT 1 FROM external_sessions WHERE provider = ?1 AND native_ref = ?2)`)
      .get(run.provider, run.native_ref)) {
      // Coalesce identical pending requests if the destination already has one for the same time.
      stmt(db, 'UPDATE OR REPLACE reminders SET link = ? WHERE link = ?')
        .run(sessionLink(run.provider, nativeRef), sessionLink(run.provider, run.native_ref))
      rekeySessionLinks(db, run.provider, run.native_ref, nativeRef)
    }
    rekeyRecords(db, from, to)
    return rekeyCard(db, from, to)
  })
}

/** Per database: each active run's next event sequence, seeded once from MAX(seq), and when it was last heard from. */
const runClocks = new WeakMap<DatabaseSync, { nextSeq: Map<string, number>; touchedAt: Map<string, number> }>()

function clocks(db: DatabaseSync) {
  let c = runClocks.get(db)
  if (!c) runClocks.set(db, (c = { nextSeq: new Map(), touchedAt: new Map() }))
  return c
}

function forgetClocks(db: DatabaseSync, runId: string): void {
  const c = runClocks.get(db)
  c?.nextSeq.delete(runId)
  c?.touchedAt.delete(runId)
}

export function runClockCounts(db: DatabaseSync) {
  const { nextSeq, touchedAt } = clocks(db)
  return { nextSeq: nextSeq.size, touchedAt: touchedAt.size }
}

/** A heartbeat within this long of the run's last write does not touch the database again. */
export const TOUCH_EVERY_MS = 5000

/** Appends an event and bumps last_event_at, in one transaction. Returns the event's sequence number (1-based). */
export function appendEvent(db: DatabaseSync, runId: string, e: NormalizedEvent): number {
  const now = Date.now()
  const { nextSeq, touchedAt } = clocks(db)
  return transaction(db, () => {
    // A late event still belongs in the log, but must not restart an ended run's clocks.
    const cached = nextSeq.get(runId)
    const seed = cached === undefined
      ? stmt(db, 'SELECT status, (SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE run_id = ?1) AS n FROM runs WHERE id = ?1')
          .get(runId) as { status: RunStatus; n: number } | undefined
      : undefined
    const seq = cached ?? seed?.n ?? 1
    const inserted = stmt(db, 'INSERT INTO events(run_id, seq, type, payload, at) VALUES(?,?,?,?,?)').run(runId, seq, e.type, JSON.stringify(e), now)
    if (e.type === 'message') indexMessage(db, inserted.lastInsertRowid, e)
    if (e.type === 'delivery.uncertain' && e.savedForRetry && e.messageSeq !== undefined) {
      stmt(db, 'INSERT INTO saved_replies(run_id, seq, message_seq) VALUES (?, ?, ?)').run(runId, seq, e.messageSeq)
    }
    if (e.type === 'delivery.resolved' && e.savedMessageSeq !== undefined) {
      stmt(db, 'DELETE FROM saved_replies WHERE run_id = ? AND message_seq = ?').run(runId, e.savedMessageSeq)
    }
    if (e.type === 'turn.started' || (e.type === 'message' && e.role === 'user' && !e.historical)) {
      // A scheduled check reuses the conversation. Preserve an unread personal exchange until seen or dismissed.
      const personal = e.type === 'message' && !e.requiresFreshInputs
      stmt(db, `UPDATE runs SET last_event_at = ?, managed_result = NULL,
        managed_personal = managed_personal OR (started_by_managed_agent AND ?),
        done_at = CASE WHEN managed_result = 'done' THEN NULL ELSE done_at END WHERE id = ?`).run(now, Number(personal), runId)
    } else if (e.type === 'turn.completed') {
      // A duplicate provider end carries no new work.
      stmt(db, `UPDATE runs SET last_event_at = ?1, done_at = CASE
        WHEN managed_result = 'done' AND done_at = last_event_at THEN ?1 ELSE done_at END WHERE id = ?2`).run(now, runId)
    } else stmt(db, 'UPDATE runs SET last_event_at = ? WHERE id = ?').run(now, runId)
    if (seed && !isActive(seed.status)) return seq
    nextSeq.set(runId, seq + 1)
    touchedAt.set(runId, now)
    // A caller's transaction can still roll this write back: forget the clocks so they re-seed from the database.
    onRollback(db, () => forgetClocks(db, runId))
    return seq
  })
}

// Inactive runs have no clock, so throttle their late heartbeats against the stored time.
// An observed run's last activity is its record's, never a heartbeat from a child still holding it.
const TOUCH_RUN = `UPDATE runs SET last_event_at = ?1 WHERE id = ?2
  AND (status IN (${sqlList(ACTIVE_STATUSES)}) OR coalesce(last_event_at, 0) <= ?3)
  AND NOT EXISTS (SELECT 1 FROM external_sessions es WHERE es.run_id = ?2 AND ${observedSessionSql('es')})
  RETURNING status`

/** True when this heartbeat wrote a new activity time. Skip writes within TOUCH_EVERY_MS. */
export function touch(db: DatabaseSync, runId: string): boolean {
  const now = Date.now()
  const { touchedAt } = clocks(db)
  if (now - (touchedAt.get(runId) ?? 0) < TOUCH_EVERY_MS) return false
  const row = stmt(db, TOUCH_RUN).get(now, runId, now - TOUCH_EVERY_MS) as { status: RunStatus } | undefined
  if (row && isActive(row.status)) touchedAt.set(runId, now)
  return !!row
}

/**
 * Moves a run to `status` and returns whether it moved. A run that ended (failed, completed, interrupted) never
 * moves, so late events cannot resurrect it; `allowTerminal` is for the caller that legitimately reopens one
 * (continuing a failed or interrupted run). Ending (failed, completed, interrupted) expires the run's open requests
 * in the same transaction: nothing is left to answer them. Going idle keeps them, since the session lives on.
 */
export function setRunStatus(
  db: DatabaseSync,
  runId: string,
  status: RunStatus,
  opts: { error?: string | null; hasOutput?: boolean; allowTerminal?: boolean } = {},
): boolean {
  const ended = status === 'failed' || status === 'completed' ? Date.now() : null
  return transaction(db, () => {
    const res = stmt(
        db,
        `UPDATE runs SET status = ?, done_revision = done_revision + (status IS NOT ?),
           error = CASE WHEN ? THEN ? ELSE error END,
           has_output = CASE WHEN ? THEN 1 ELSE has_output END,
           output_seen_at = CASE WHEN ? THEN NULL ELSE output_seen_at END,
           ended_at = ?
         WHERE id = ? AND (? OR status NOT IN (${sqlList(TERMINAL_STATUSES)}))`,
      )
      .run(
        status, status,
        opts.error !== undefined ? 1 : 0,
        opts.error ?? null,
        opts.hasOutput ? 1 : 0,
        opts.hasOutput ? 1 : 0,
        ended,
        runId,
        opts.allowTerminal ? 1 : 0,
      )
    const moved = Number(res.changes) === 1
    // Retain a marker so the next ordinary message can revoke the prior prompt's instructions.
    if (moved && !isActive(status)) {
      stmt(db, 'UPDATE delegation_turns SET seq = -1 WHERE run_id = ?').run(runId)
      forgetClocks(db, runId)
    }
    if (moved && isTerminal(status)) expirePending(db, runId)
    return moved
  })
}

/**
 * The events that move a run's status (Supervisor.record's switch: keep the two in step), besides an answer of the
 * agent's (a message not Chad's).
 */
const MOVING_EVENTS = ['run.started', 'turn.started', 'turn.completed', 'run.failed', 'tool.started'] as const

/**
 * Puts a run back exactly as it was before a move that reached nothing (a refused resume): status, error and end time,
 * with no other effect (no request expires, as a move to an ended status would). `unmovedSince`, the sequence of the
 * first send's own message for sends that reached nothing: only while nothing moved the run since, so it is still
 * running with no event after that message that starts, ends or fails a turn or is the agent's answer (Chad's own
 * messages since are those sends', so they move nothing). Answers whether it was put back.
 */
export function restoreRun(
  db: DatabaseSync,
  runId: string,
  was: { status: RunStatus; error: string | null; endedAt: string | null },
  { unmovedSince }: { unmovedSince?: number } = {},
): boolean {
  const ended = was.endedAt === null ? null : Date.parse(was.endedAt)
  const sql = 'UPDATE runs SET status = ?, error = ?, ended_at = ? WHERE id = ?'
  const res = unmovedSince === undefined
    ? stmt(db, sql).run(was.status, was.error, ended, runId)
    : stmt(
        db,
        `${sql} AND status = 'running'
           AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = ? AND seq > ?
             AND (type IN (${sqlList(MOVING_EVENTS)}) OR (type = 'message' AND json_extract(payload, '$.role') IS NOT 'user')))`,
      ).run(was.status, was.error, ended, runId, runId, unmovedSince)
  const restored = Number(res.changes) === 1
  if (restored && !isActive(was.status)) forgetClocks(db, runId)
  return restored
}

/** Sets only the run's error: its status, end time and open requests stay as they are. */
export function setRunError(db: DatabaseSync, runId: string, error: string | null): void {
  stmt(db, 'UPDATE runs SET error = ? WHERE id = ?').run(error, runId)
}

/**
 * Records a request the provider opened. A changed approval keeps its place, but gets a fresh card ID.
 * An in-flight answer for the previous card can neither claim nor expire its replacement. One the provider asks again after its row was answered or expired opens that row again, as new: the provider
 * asks again only when it never got an answer (an answer it did get closes the request there), so the turn waits on
 * it. Nothing is ever sent to the provider here.
 */
export function openPending(
  db: DatabaseSync,
  runId: string,
  req: { providerRequestId: string; kind: 'approval' | 'question'; prompt: unknown },
): PendingRequest {
  const id = randomUUID()
  stmt(
    db,
    `INSERT INTO pending_requests(id, run_id, provider_request_id, kind, prompt, state, created_at) VALUES(?,?,?,?,?,'open',?)
     ON CONFLICT(run_id, provider_request_id) DO UPDATE SET
       id = CASE WHEN excluded.kind = 'approval' AND pending_requests.prompt != excluded.prompt
                 THEN excluded.id ELSE pending_requests.id END,
       state = 'open', answer = NULL, answered_at = NULL, kind = excluded.kind, prompt = excluded.prompt,
       created_at = CASE WHEN pending_requests.state = 'open' THEN pending_requests.created_at ELSE excluded.created_at END
     WHERE pending_requests.state != 'open' OR (excluded.kind = 'approval' AND pending_requests.prompt != excluded.prompt)`,
  ).run(id, runId, req.providerRequestId, req.kind, JSON.stringify(req.prompt ?? null), Date.now())
  const row = stmt(db, 'SELECT * FROM pending_requests WHERE run_id = ? AND provider_request_id = ?')
    .get(runId, req.providerRequestId) as unknown as PendingRow
  return toPending(row)
}

export function getPending(db: DatabaseSync, id: string): PendingRequest | null {
  const row = stmt(db, 'SELECT * FROM pending_requests WHERE id = ?').get(id) as unknown as PendingRow | undefined
  return row ? toPending(row) : null
}

/** Atomically moves an open request to answered. Returns false when it was not open. */
export function answerPending(db: DatabaseSync, id: string): boolean {
  const res = stmt(db, "UPDATE pending_requests SET state = 'answered', answered_at = ? WHERE id = ? AND state = 'open'")
    .run(Date.now(), id)
  return Number(res.changes) === 1
}

/** Puts an answered request back to open, after the adapter failed to deliver the answer. */
export function reopenPending(db: DatabaseSync, id: string): void {
  stmt(db, "UPDATE pending_requests SET state = 'open', answered_at = NULL WHERE id = ?").run(id)
}

/** The provider closed the request itself (answered in another surface, or the turn ended). */
export function closePendingByProviderId(db: DatabaseSync, runId: string, providerRequestId: string): void {
  stmt(
    db,
    "UPDATE pending_requests SET state = 'answered', answered_at = ? WHERE run_id = ? AND provider_request_id = ? AND state = 'open'",
  ).run(Date.now(), runId, providerRequestId)
}

/** A run's open approvals and questions, oldest first. */
export function listOpenPendingForRun(db: DatabaseSync, runId: string): PendingRequest[] {
  const rows = stmt(db, "SELECT * FROM pending_requests WHERE run_id = ? AND state = 'open' ORDER BY created_at, rowid").all(runId) as unknown as PendingRow[]
  return rows.map(toPending)
}

/**
 * Where a kept Claude run's turn state is stored (the adapter's KeeperStateStore): its turn state in keeper_state, and
 * each keeper generation's last line handled in keeper_lines, written in the same transaction as the events of the line
 * they follow, so a crash keeps both or neither.
 */
export function keeperStateStore(db: DatabaseSync): {
  read(runId: string): unknown
  commit(runId: string, handle: () => { gen: string; n: number; turn?: unknown } | null): void
  forget(runId: string, gen: string): void
} {
  return {
    read: (runId) => {
      const row = stmt(db, 'SELECT keeper_state, keeper_lines FROM runs WHERE id = ?').get(runId) as
        | { keeper_state: string | null; keeper_lines: string | null }
        | undefined
      if (!row || (row.keeper_state === null && row.keeper_lines === null)) return null
      return { ...parseJsonObject<object>(row.keeper_state), handled: parseJsonObject<object>(row.keeper_lines) ?? {} }
    },
    commit: (runId, handle) =>
      transaction(db, () => {
        const w = handle()
        if (!w) return
        if (w.turn) stmt(db, 'UPDATE runs SET keeper_state = ? WHERE id = ?').run(JSON.stringify(w.turn), runId)
        stmt(db, `UPDATE runs SET keeper_lines = json_set(COALESCE(keeper_lines, '{}'), '$."' || ? || '"', ?) WHERE id = ?`).run(w.gen, w.n, runId)
      }),
    forget: (runId, gen) => {
      stmt(db, `UPDATE runs SET keeper_lines = json_remove(keeper_lines, '$."' || ? || '"') WHERE id = ? AND keeper_lines IS NOT NULL`).run(gen, runId)
    },
  }
}

/** One request the provider no longer holds, so it can never be answered. */
export function expirePendingById(db: DatabaseSync, id: string): void {
  stmt(db, "UPDATE pending_requests SET state = 'expired' WHERE id = ?").run(id)
}

/** Open requests of a run that can no longer be answered (run failed or was interrupted). */
export function expirePending(db: DatabaseSync, runId: string): void {
  stmt(db, "UPDATE pending_requests SET state = 'expired' WHERE run_id = ? AND state = 'open'").run(runId)
}

export function expireConnectorApprovals(db: DatabaseSync, runId: string): boolean {
  // Shift sessions previously stored the connector fallback as an ordinary question.
  return Number(stmt(db, `UPDATE pending_requests SET state = 'expired'
    WHERE run_id = ? AND state = 'open' AND (
      (kind = 'approval' AND json_type(prompt, '$.connector') = 'object') OR
      (kind = 'question' AND json_extract(prompt, '$.method') = ?
        AND json_extract(prompt, '$.params.questions[0].id') GLOB ?)
    )`).run(runId, QUESTION_METHOD, `${MCP_APPROVAL_QUESTION_PREFIX}*`).changes) > 0
}

const marks = (n: number): string => Array(n).fill('?').join(',')

/** An event that is a final assistant message (finalAnswer's), and one that is a message to the run (the user's). */
const FINAL = `type = 'message' AND json_extract(payload, '$.role') = 'assistant' AND json_extract(payload, '$.final') = 1`
/** Not said by a child the run has moved on from (an older keeper generation), which a turn's outcome never counts. */
const CURRENT = `json_extract(payload, '$.historical') IS NULL`
/** A current message to the run: one a turn answers. */
const CURRENT_TO_RUN = `${USER_MESSAGE} AND ${CURRENT}`

/** One query for the last stored final assistant message of each of `runIds` (finalAnswer's), by run id; none when it has none. */
export function finalAnswers(db: DatabaseSync, runIds: string[]): Map<string, string> {
  const out = new Map<string, string>()
  if (runIds.length === 0) return out
  const rows = stmt(
    db,
    `SELECT run_id, payload FROM events e WHERE run_id IN (${marks(runIds.length)}) AND ${FINAL}
       AND seq = (SELECT max(seq) FROM events WHERE run_id = e.run_id AND ${FINAL})`,
  ).all(...runIds) as { run_id: string; payload: string }[]
  for (const r of rows) {
    const e = JSON.parse(r.payload) as NormalizedEvent
    if (isFinalAnswer(e)) out.set(r.run_id, e.text)
  }
  return out
}

/** The run's last final answer after its event `afterSeq`, whole; null when it gave none since. */
export function finalAnswerSince(db: DatabaseSync, runId: string, afterSeq: number, singleTurn = false): string | null {
  const bound = singleTurn ? `AND seq < coalesce((SELECT min(seq) FROM ${USER_EVENTS} WHERE run_id = ?1 AND seq > ?2
    AND ${CURRENT_TO_RUN} AND json_extract(payload, '$.steer') IS NULL), 9223372036854775807)` : ''
  const row = stmt(db, `SELECT payload FROM events WHERE run_id = ? AND seq > ? AND ${FINAL} AND ${CURRENT} ${bound} ORDER BY seq DESC LIMIT 1`).get(runId, afterSeq) as
    | { payload: string }
    | undefined
  const e = row && (JSON.parse(row.payload) as NormalizedEvent)
  return e && isFinalAnswer(e) ? e.text : null
}

/**
 * How the latest message to the run after its event `afterSeq` went: `sent` (a current message to it is the latest),
 * `unsent` (the log says the latest was not sent: refused, or dropped by a Stop, recorded or not), or null (none since).
 */
export function deliverySince(db: DatabaseSync, runId: string, afterSeq: number): 'sent' | 'unsent' | null {
  const row = stmt(db, `SELECT type FROM events WHERE run_id = ? AND seq > ? AND ((${CURRENT_TO_RUN}) OR type = 'delivery.uncertain') ORDER BY seq DESC LIMIT 1`).get(runId, afterSeq) as
    | { type: string }
    | undefined
  return row ? (row.type === 'delivery.uncertain' ? 'unsent' : 'sent') : null
}

/** The sequence number of the run's latest current message to it, sent or not; null when it has none. */
export const lastMessageSeq = (db: DatabaseSync, runId: string): number | null =>
  (stmt(db, `SELECT max(seq) AS seq FROM ${USER_EVENTS} WHERE run_id = ? AND ${CURRENT_TO_RUN}`).get(runId) as { seq: number | null }).seq

/** One query for the kinds of the open requests of each of `runIds`, by run id; a run with none is absent. */
export function openPendingKinds(db: DatabaseSync, runIds: string[]): Map<string, PendingRequest['kind'][]> {
  const out = new Map<string, PendingRequest['kind'][]>()
  if (runIds.length === 0) return out
  const rows = stmt(db, `SELECT run_id, kind FROM pending_requests WHERE state = 'open' AND run_id IN (${marks(runIds.length)})`).all(...runIds) as {
    run_id: string
    kind: PendingRequest['kind']
  }[]
  for (const r of rows) out.set(r.run_id, [...(out.get(r.run_id) ?? []), r.kind])
  return out
}

/**
 * One query for the status and the Needs you flag of each of `runIds` (what runWaitingReason and isActive read), by run
 * id; a run that is gone is absent. For a caller that follows many runs on every run change (the shifts runner).
 */
export function runStates(db: DatabaseSync, runIds: string[]): Map<string, Pick<Run, 'status' | 'waitsOnYou'>> {
  const out = new Map<string, Pick<Run, 'status' | 'waitsOnYou'>>()
  if (runIds.length === 0) return out
  const rows = stmt(
    db,
    `SELECT r.id, r.status, ${RUN_WAITS_ON_YOU_SQL} AS waits_on_you FROM runs r LEFT JOIN external_sessions es ON ${RUN_SESSION_JOIN}
     WHERE r.id IN (${marks(runIds.length)})`,
  ).all(...runIds) as { id: string; status: string; waits_on_you: number }[]
  for (const r of rows) out.set(r.id, { status: r.status as RunStatus, waitsOnYou: r.waits_on_you === 1 })
  return out
}

/**
 * The parent of the session `key` (`provider:nativeRef`) as a key: its newest run's, else that of the outside session
 * Orbit lists on it (a bare native ref of the same provider, as the board reads it); null when neither names one.
 */
export function parentOf(db: DatabaseSync, key: string): string | null {
  const card = parseCardKey(key)
  if (card?.kind !== 'session') return null
  const { provider, nativeRef } = card
  const run = stmt(db, 'SELECT parent_ref FROM runs WHERE provider = ? AND native_ref = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(provider, nativeRef) as
    | { parent_ref: string | null }
    | undefined
  if (run?.parent_ref) return sessionParent(run.parent_ref)
  const outside = stmt(db, 'SELECT parent_ref FROM external_sessions WHERE provider = ? AND native_ref = ?').get(provider, nativeRef) as { parent_ref: string | null } | undefined
  const parent = sessionParent(outside?.parent_ref ?? null)
  return parent && sessionRefKey(provider, parent)
}

/**
 * A recorded parent ref as a session's parent: null for none, and for a dot's local task (DOT_PARENT_REF), which is its
 * own top, since the dot is not a session it is a side session of.
 */
const sessionParent = (ref: string | null): string | null => (ref && ref !== DOT_PARENT_REF ? ref : null)

/** The runs started under the session `parentRef` (`provider:nativeRef`, sessionRefKey), oldest first. */
export function listChildRuns(db: DatabaseSync, parentRef: string): Run[] {
  return (stmt(db, `${RUN_SELECT} WHERE r.parent_ref = ? ORDER BY r.started_at, r.rowid`).all(parentRef) as unknown as RunRow[]).map(toRun)
}


/** Records that a run's final output was seen. Returns false when there was no unseen output. */
export function markOutputSeen(db: DatabaseSync, runId: string): boolean {
  const res = stmt(db, `UPDATE runs SET output_seen_at = ?, managed_personal = 0
    WHERE id = ? AND has_output = 1 AND output_seen_at IS NULL`)
    .run(Date.now(), runId)
  return Number(res.changes) === 1
}

/** What a driven run's running turn shows, read from Orbit's own events (TURN_STEP_COLUMNS). */
export interface TurnStep {
  /**
   * While Orbit drives a turn on it: that turn's newest tool call or assistant message (EVENT_STEP_SQL), as JSON of its
   * type, name, summary and the start of its text; null when it has none yet, or no turn of Orbit's is running.
   */
  eventStep: string | null
  /**
   * While Orbit drives a turn on it: the headline of that turn's newest thought (EVENT_THOUGHT_SQL) when no assistant
   * message came after it; null otherwise.
   */
  eventThought: string | null
  /** While Orbit drives a turn on it: when that turn began (ISO, TURN_BEGAN_SQL), from Chad's send when one began it; null otherwise. */
  turnStartedAt: string | null
}

/** A run as the board lists it: the run, what it was asked, and what the card needs beyond the Run. */
export interface BoardRun extends TurnStep {
  run: Run
  startedByManagedAgent?: true
  reportsToAgent?: true
  instruction: string
  /** When Chad marked it done (ISO); null when he has not. */
  doneAt: string | null
  /** Invalidates a pending phone confirmation after a mark, reopen or turn transition. */
  doneRevision: number
  /** Why it needs Chad (runWaitingReason): an open approval or question, or a question written as text; absent when it does not. */
  waitingReason?: NeedsYouReason
  /** The oldest open approval's id when it accepts a one-time approval in Orbit. */
  approvalId?: string
  /** The session it was started under, as provider:native_ref; null when none. */
  parentRef: string | null
}

/** How much of a step's text or summary is read for its one short line: room for whitespace it collapses. */
const STEP_READ_CHARS = 1024

/** SQL for the seq of run `r`'s newest event matching `where` (on events `t`), 0 when none; walked back on the key. */
const latestSeq = (where: string): string =>
  `coalesce((SELECT t.seq FROM events t WHERE t.run_id = r.id AND ${where} ORDER BY t.seq DESC LIMIT 1), 0)`

/** A message Chad sent as a turn of its own (on events `t`): neither replayed history nor steered into a running turn. */
const SENT_WHERE = `${USER_MESSAGE} AND json_extract(t.payload, '$.historical') IS NULL AND json_extract(t.payload, '$.steer') IS NULL`

/**
 * SQL for where run `r`'s running turn begins: the later of its latest `turn.started` and Chad's latest message sent as
 * a turn of its own. A turn just sent has not started yet, so the turn before's last step never stands in, however
 * that turn ended (a failure, an interrupt, a restart's recovery). A message steered into a running turn (`steer`)
 * moves nothing; history replayed into the run counts for neither.
 */
const STARTED_SQL = latestSeq("t.type = 'turn.started'")
// The message walk stops at the latest turn.started: one before it could never be the later of the two.
const TURN_START_SQL = `max(${STARTED_SQL},
      ${latestSeq(`${SENT_WHERE} AND t.seq > ${STARTED_SQL}`)})`

/**
 * SQL for when run `r`'s running turn began (epoch ms), as its card times it: Chad's send that began it, or that waits
 * to begin one (any send since the turn before's `turn.started`), else its own `turn.started` (a turn no send began).
 * A send counts from when it was sent, so the time never jumps back when the CLI, slow to start, reports the turn
 * started. Null when the run has neither.
 */
const TURN_BEGAN_SQL = `(SELECT t.at FROM events t WHERE t.run_id = r.id AND t.seq = coalesce(nullif(
      ${latestSeq(`${SENT_WHERE} AND t.seq > ${latestSeq(`t.type = 'turn.started' AND t.seq < ${STARTED_SQL}`)}`)}, 0), ${STARTED_SQL}))`

/**
 * SQL for run `r`'s newest tool call or assistant message since its running turn began (TURN_START_SQL), history
 * replayed into the run aside. Walks the run's events back from its newest on their key, so only the running turn's
 * are read.
 */
const EVENT_STEP_SQL = `(SELECT json_object('type', e.type, 'name', json_extract(e.payload, '$.name'),
      'summary', substr(json_extract(e.payload, '$.summary'), 1, ${STEP_READ_CHARS}), 'text', substr(json_extract(e.payload, '$.text'), 1, ${STEP_READ_CHARS}))
    FROM events e WHERE e.run_id = r.id
      AND e.seq > ${TURN_START_SQL}
      AND (e.type = 'tool.started' OR (e.type = 'message' AND json_extract(e.payload, '$.role') = 'assistant'))
      AND json_extract(e.payload, '$.historical') IS NULL
    ORDER BY e.seq DESC LIMIT 1)`

/**
 * SQL for the headline of run `r`'s newest thought since its running turn began, only while no assistant message came
 * after it (text the agent wrote since says more than its earlier thinking); null otherwise. Tool calls after a thought
 * leave it standing, as the agent is still acting on it. History replayed into the run aside (CURRENT, on the innermost
 * events read). Two seeks on idx_events_run_type: the newest thought, then any assistant message after it.
 */
const EVENT_THOUGHT_SQL = `(SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM events m WHERE m.run_id = e.run_id AND m.type = 'message' AND m.seq > e.seq
        AND json_extract(m.payload, '$.role') = 'assistant' AND ${CURRENT})
      THEN substr(json_extract(e.payload, '$.text'), 1, ${STEP_READ_CHARS}) END
    FROM events e WHERE e.run_id = r.id AND e.type = 'thought' AND e.seq > ${TURN_START_SQL} AND ${CURRENT}
    ORDER BY e.seq DESC LIMIT 1)`

/** SQL true while Orbit drives a turn on run `r`: it is active and no outside session's record is read for it. */
const DRIVEN_TURN_SQL = `r.status IN (${sqlList(ACTIVE_STATUSES)}) AND NOT coalesce(${observedSessionSql('es')}, 0)`

/**
 * The columns a driven run's running turn is shown from (TurnStep), for a run `r` read through RUN_FROM: all null
 * while no turn of Orbit's runs on it (an observed run's step is its record's, Run.outside.step).
 */
const TURN_STEP_COLUMNS = `CASE WHEN ${DRIVEN_TURN_SQL} THEN ${EVENT_STEP_SQL} END AS event_step,
       CASE WHEN ${DRIVEN_TURN_SQL} THEN ${EVENT_THOUGHT_SQL} END AS event_thought,
       CASE WHEN ${DRIVEN_TURN_SQL} THEN ${TURN_BEGAN_SQL} END AS turn_started_at`

/** TURN_STEP_COLUMNS as read. */
interface TurnStepRow {
  event_step: string | null
  event_thought: string | null
  turn_started_at: number | null
}

const toTurnStep = (r: TurnStepRow): TurnStep => ({ eventStep: r.event_step, eventThought: r.event_thought, turnStartedAt: iso(r.turn_started_at) })

/**
 * One run's running turn as its card shows it (TURN_STEP_COLUMNS), read for that run alone: a thread view's live step
 * without reading the whole board. Null for an unknown run.
 */
export function runTurnStep(db: DatabaseSync, runId: string): TurnStep | null {
  const row = stmt(db, `SELECT ${TURN_STEP_COLUMNS} ${RUN_FROM} WHERE r.id = ?`).get(runId) as unknown as TurnStepRow | undefined
  return row ? toTurnStep(row) : null
}

/** Board runs, newest activity first. A live step reads only the runs that changed. */
export function listBoardRuns(db: DatabaseSync, runIds?: string[]): BoardRun[] {
  const rows = stmt(
    db,
    `SELECT ${RUN_COLUMNS},
       ${REPORTS_TO_AGENT} AS reports_to_agent,
       approval.id AS approval_id,
       CASE WHEN r.provider IN ('dot', 'codex') THEN approval.prompt END AS approval_prompt,
       EXISTS (SELECT 1 FROM pending_requests p WHERE p.run_id = r.id AND p.state = 'open' AND p.kind = 'question') AS open_question,
       -- An observed run's step is its record's (Run.outside.step); one Orbit drives has its own events' while a turn runs.
       ${TURN_STEP_COLUMNS}
     ${RUN_FROM}
     LEFT JOIN pending_requests approval ON approval.id = (
       SELECT p.id FROM pending_requests p WHERE p.run_id = r.id AND p.state = 'open' AND p.kind = 'approval'
       ORDER BY p.created_at, p.rowid LIMIT 1
     )
     ${runIds ? 'WHERE r.id IN (SELECT value FROM json_each(?))' : ''}
     ORDER BY COALESCE(r.last_event_at, r.started_at) DESC, r.id`,
  ).all(...(runIds ? [JSON.stringify(runIds)] : [])) as unknown as (RunRow & TurnStepRow & {
    done_at: number | null
    done_revision: number
    started_by_managed_agent: number
    reports_to_agent: number
    approval_id: string | null
    approval_prompt: string | null
    open_question: number
    parent_ref: string | null
  })[]
  return rows.map((r) => {
    const run = toRun(r)
    const open: PendingRequest['kind'][] = []
    const id = r.approval_id
    if (id) open.push('approval')
    if (r.open_question) open.push('question')
    const waitingReason = boardWaitingReason(run, open)
    const prompt = parseJsonObject<Record<string, unknown>>(r.approval_prompt)
    const view = prompt ? describePending({ kind: 'approval', prompt }) : null
    // Read connector actions in the thread before answering them.
    const canApprove = !isObserved(run) && !prompt?.connector &&
      (view?.kind === 'approval' ? !view.acceptBlocked : run.provider !== 'dot')
    return {
      run,
      instruction: r.instruction,
      ...(r.reports_to_agent === 1 ? { reportsToAgent: true as const } : {}),
      ...(r.started_by_managed_agent === 1 ? { startedByManagedAgent: true as const } : {}),
      doneAt: effectiveDoneAt(run, r.done_at),
      doneRevision: r.done_revision,
      ...(waitingReason ? { waitingReason } : {}),
      ...(id && canApprove ? { approvalId: id } : {}),
      parentRef: r.parent_ref,
      ...toTurnStep(r),
    }
  })
}


function effectiveDoneAt(run: Run, at: number | null) {
  return run.managedResult === 'done' && run.outside?.jobs.length ? null : iso(at)
}

/** Read only the completion state and revision for a single phone action. */
export function runDoneMark(db: DatabaseSync, run: Run) {
  const row = stmt(db, 'SELECT done_at, done_revision FROM runs WHERE id = ?').get(run.id)
  return row ? { doneAt: effectiveDoneAt(run, row.done_at as number | null), doneRevision: Number(row.done_revision) } : undefined
}

export function boardWaitingReason(run: Run, open: PendingRequest['kind'][]) {
  return runWaitingReason(run, open)
}

const CAN_AUTO_DONE = `managed_personal = 0 AND NOT EXISTS (
  SELECT 1 FROM pending_requests WHERE run_id = runs.id AND state = 'open')`

export function canAutoDone(db: DatabaseSync, runId: string) {
  return !!stmt(db, `SELECT 1 FROM runs WHERE id = ? AND ${CAN_AUTO_DONE}`).get(runId)
}

export function setManagedResult(db: DatabaseSync, runId: string, result: 'done' | 'failed') {
  stmt(db, `UPDATE runs SET managed_result = ?1, done_revision = done_revision + 1,
    done_at = CASE WHEN ?1 = 'done' THEN last_event_at END WHERE id = ?2 AND
    (?1 = 'failed' OR (${CAN_AUTO_DONE}))`).run(result, runId)
}

/** Chad is done with a run (it moves to Previous work unless pinned), or not after all; false when there is no such run. */
export function setRunDone(db: DatabaseSync, runId: string, done: boolean, at = Date.now()): boolean {
  return Number(stmt(db, 'UPDATE runs SET managed_result = NULL, managed_personal = 0, done_at = ?1, done_revision = done_revision + (done_at IS NOT ?1) WHERE id = ?2')
    .run(done ? at : null, runId).changes) === 1
}

/**
 * Whether Orbit itself drives this provider session right now: a run under its native ref is starting or running and
 * is not a filed outside session Orbit only observes. Its tool approvals come to Orbit through the run, not a hook.
 */
export function drivenNow(db: DatabaseSync, provider: Provider, nativeRef: string): boolean {
  return (
    stmt(
      db,
      `SELECT 1 FROM runs r WHERE r.provider = ? AND r.native_ref = ? AND ${DRIVEN_ACTIVE_SQL} LIMIT 1`,
    ).get(provider, nativeRef) !== undefined
  )
}

/** The newest run on provider session `nativeRef` (a session resumed in several runs has one each), or null when none. */
export function newestRunOf(db: DatabaseSync, provider: Provider, nativeRef: string): Run | null {
  const row = stmt(db, `${RUN_SELECT} WHERE r.provider = ? AND r.native_ref = ? ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`).get(provider, nativeRef) as unknown as
    | RunRow
    | undefined
  return row ? toRun(row) : null
}

/** The dot's one run on room `roomId` (its newest, should there be more), or null when none was started on it. */
export const dotRunOf = (db: DatabaseSync, roomId: string): Run | null => newestRunOf(db, 'dot', roomId)

/**
 * Where Orbit shows a provider session: its outside rows still awaiting filing, and the ids of the runs under its native
 * ref. Both empty when Orbit has not listed it yet.
 */
export function refsOfSession(db: DatabaseSync, provider: Provider, nativeRef: string): { outside: string[]; runs: string[] } {
  const outside = (stmt(db, "SELECT id FROM external_sessions WHERE provider = ? AND native_ref = ? AND state = 'new'").all(provider, nativeRef) as { id: string }[]).map((r) => r.id)
  return { outside, runs: runIdsOfSession(db, provider, nativeRef) }
}

/** Every board row for a set of provider sessions, including runs sharing a native ref. */
export function refsOfSessions(db: DatabaseSync, sessions: Iterable<{ provider: Provider; nativeRef: string }>) {
  const keys = Array.from(sessions, s => [s.provider, s.nativeRef])
  const runs = new Set<string>()
  const outside = new Set<string>()
  if (keys.length) {
    const refs = JSON.stringify(keys)
    // Start from the changed keys in order and use the session indexes, even for a one-row patch.
    const match = "ON s.provider = (k.value ->> 0) AND s.native_ref = (k.value ->> 1)"
    for (const { id } of stmt(db, `SELECT s.id FROM json_each(?) k CROSS JOIN runs s ${match}`).all(refs)) runs.add(String(id))
    for (const { id } of stmt(db, `SELECT s.id FROM json_each(?) k CROSS JOIN external_sessions s ${match} WHERE s.state = 'new'`).all(refs)) outside.add(String(id))
  }
  return { runs, outside }
}

/** The ids of the runs under provider session `nativeRef` (a session resumed in several runs has one each). */
export const runIdsOfSession = (db: DatabaseSync, provider: Provider, nativeRef: string): string[] =>
  (stmt(db, 'SELECT id FROM runs WHERE provider = ? AND native_ref = ?').all(provider, nativeRef) as { id: string }[]).map((r) => r.id)
