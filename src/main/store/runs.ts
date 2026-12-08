import { randomUUID } from 'node:crypto'
import { splitShellBlocks } from '../../shared/shell'
import { fileNames, type StoredAttachment } from '../../shared/attachments'
import { NOTICE_EVENT_TYPES, withFiles, type ThreadItem } from '../../shared/thread'
import type { DatabaseSync } from 'node:sqlite'
import { sessionCardKey } from '../../shared/board'
import { startedIn } from '../../shared/outside'
import { DOT_NOT_IN_GOALS, PROVIDER_TRAITS } from '../../shared/providerTraits'
import { isFinalAnswer, runDisplayTitle } from '../../shared/runs'
import type { GoalRunJobs } from '../../shared/standing'
import { ACTIVE_STATUSES, isTerminal, runWaitingReason, TERMINAL_STATUSES } from '../../shared/status'
import { COMPARISON_ACTIONS, type NeedsYouReason, type PendingRequest, type RunOutside, type StartedIn, type PermissionProfile, type Provider, type RecoveryRecord, type Run, type RunEvent, type RunStatus, type SessionStep } from '../../shared/types'
import { parseJsonObject } from '../jsonl'
import type { NormalizedEvent, StoredTurn } from '../providers/types'
import { dropCard, rekeyCard } from './board'
import { iso, onRollback, sqlList, stmt, transaction } from './db'
import { liveJobs, processRunningOf, recordRead, recordReadSql, RUN_SESSION_JOIN, trackOrbitSession, waitsOnYouSql } from './external'
import type { SyncState } from './sessionTitles'

interface RunRow {
  id: string
  step_id: string
  goal_id: string | null
  provider: string
  model: string | null
  effort: string | null
  fast: number
  permission_profile: string | null
  folder: string | null
  native_ref: string | null
  origin: string
  status: string
  error: string | null
  has_output: number
  title: string | null
  generated_title: string | null
  update_line: string | null
  files_truncated: number
  /** RUN_WAITS_ON_YOU_SQL: its own turn's judgment, or, observed, its session's. */
  waits_on_you: number
  handed_off_from: string | null
  step_action: string | null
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
}

interface PendingRow {
  id: string
  run_id: string
  provider_request_id: string
  kind: string
  prompt: string | null
  state: string
}

function toRun(r: RunRow): Run {
  const read = recordRead(r.outside_driven_at, r.status as RunStatus)
  const step = read ? parseJsonObject<SessionStep>(r.outside_step) : null
  return {
    id: r.id,
    stepId: r.step_id,
    goalId: r.goal_id,
    provider: r.provider as Provider,
    model: r.model ?? '',
    effort: r.effort,
    fast: r.fast === 1,
    permissionProfile: (r.permission_profile ?? 'auto') as PermissionProfile,
    folder: r.folder ?? '',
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
    updateLine: r.update_line,
    ...(r.stopping_at !== null ? { stopping: true as const } : {}),
    ...(r.stop_shortfall !== null ? { stopUnfinished: true as const } : {}),
    filesTruncated: r.files_truncated === 1,
    waitsOnYou: r.waits_on_you === 1,
    handedOffFrom: r.handed_off_from,
    stepAction: r.step_action,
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

export interface NewStepAndRun {
  /** Null for a goal-less run (a session started from the board, or an outside session replied to in Orbit). */
  goalId: string | null
  instruction: string
  /** What the run is called while its instruction is empty (a message of files alone): attachmentsTitle. */
  untitled?: string
  action: string | null
  /** The step this one continues from: a handoff's source run's step. */
  parentStepId?: string | null
  provider: Provider
  model: string
  effort: string | null
  /** Fast mode; standard speed when omitted. */
  fast?: boolean
  permissionProfile: PermissionProfile
  folder: string
  /** A run id chosen ahead (a comparison names its folder after it); a fresh one when omitted. */
  runId?: string
  /** 'external' for a session started outside Orbit and filed under the goal; 'orbit' when omitted. */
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
 * provider's record, not Orbit, says what it is doing, so restart reconcile and the changed-files scan leave it be.
 */
export const OBSERVED_RUN_SQL = `EXISTS (SELECT 1 FROM external_sessions es2 WHERE es2.run_id = r.id AND es2.state = 'filed' AND es2.driven_at IS NULL)`

/** SQL true when run `r` is one Orbit itself drives through a starting or running turn. */
const DRIVEN_ACTIVE_SQL = `r.status IN (${sqlList(ACTIVE_STATUSES)}) AND NOT ${OBSERVED_RUN_SQL}`

/** SQL true when the session row `es` joined to a run (RUN_SESSION_JOIN) is a filed outside session Orbit only observes. */
export const observedSessionSql = (es: string): string => `(${es}.state = 'filed' AND ${es}.driven_at IS NULL)`

/** SQL true for a step (alias `s`) on the goal's main line: not a second opinion or review, which weigh in on a run. */
const mainLineStepSql = (s: string): string => `(${s}.action IS NULL OR ${s}.action NOT IN (${sqlList(COMPARISON_ACTIONS)}))`

/**
 * SQL true when Chad moved on in the goal of run `r` at or after `at` (ms): he started a main-line step there (a run
 * Orbit started, a second opinion or review aside), so what `r` asked before it no longer waits on him.
 */
const movedOnSinceSql = (r: string, at: string): string => `EXISTS (SELECT 1 FROM runs later JOIN steps ls ON ls.id = later.step_id
   WHERE later.goal_id = ${r}.goal_id AND later.id != ${r}.id AND later.origin = 'orbit' AND later.started_at >= ${at} AND ${mainLineStepSql('ls')})`

/**
 * movedOnSinceSql for a turn its provider's record dates at `at`: some keep whole seconds, so only a step a full second
 * later counts as after it.
 */
const movedOnSinceRecordSql = (r: string, at: string): string => movedOnSinceSql(r, `${at} + 1000`)

/**
 * Whether Chad moved on in the goal of run `runId` since a turn its record dates at `at` (movedOnSinceRecordSql). False
 * for a run in no goal.
 */
export function goalMovedOnSince(db: DatabaseSync, runId: string, at: number): boolean {
  return stmt(db, `SELECT ${movedOnSinceRecordSql('r', '?')} AS moved FROM runs r WHERE r.id = ?`).get(at, runId)?.['moved'] === 1
}

/**
 * SQL 1 when a run (alias `r`, its session row `es` by RUN_SESSION_JOIN) waits on Chad in text (Run.waitsOnYou), else 0,
 * by whoever owns its turns now: observed, its record judged so (waitsOnYouSql; Orbit's judgment of its own earlier
 * turn was answered or overtaken where it runs); otherwise its own latest turn was judged so as it ended. Either stops
 * counting once Chad moved on in the goal since that turn ended, however late the judgment landed.
 */
export const RUN_WAITS_ON_YOU_SQL = `COALESCE(CASE WHEN ${observedSessionSql('es')}
    THEN ${waitsOnYouSql('es')} AND NOT ${movedOnSinceRecordSql('r', 'es.waiting_turn_ended_at')}
    ELSE r.waits_on_you_at IS NOT NULL AND NOT ${movedOnSinceSql('r', 'r.waits_on_you_at')} END, 0)`

/**
 * A run row plus the run it was handed off from (a step has at most one handoff), its step's action, whether it waits
 * on Chad in text (RUN_WAITS_ON_YOU_SQL), and its session's own name (session_titles, by provider and native ref), so
 * every read of a run names it the same way.
 */
const RUN_COLUMNS = `r.*, h.from_run_id AS handed_off_from, s.action AS step_action, ${RUN_WAITS_ON_YOU_SQL} AS waits_on_you,
    es.id AS outside_id, es.started_in AS outside_started_in, es.last_turn AS outside_last_turn,
    es.record_activity_at AS outside_record_activity_at, es.driven_at AS outside_driven_at,
    es.session_started_at AS outside_session_started_at, es.background_job_list AS outside_job_list, es.desktop_running AS outside_desktop_running,
    es.session_step AS outside_step, st.title AS session_title, st.sync AS session_sync, st.sync_error AS session_sync_error`
const RUN_FROM = `FROM runs r
  LEFT JOIN handoffs h ON h.step_id = r.step_id LEFT JOIN steps s ON s.id = r.step_id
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

/** Refuses a goal to a provider of one conversation (the dot): its run is a session on the board, never a goal's. */
function assertGoalTakes(provider: Provider, goalId: string | null): void {
  if (goalId !== null && PROVIDER_TRAITS[provider].oneConversation) throw new Error(DOT_NOT_IN_GOALS)
}

/** A step and its run, refused under a goal for a provider of one conversation (assertGoalTakes). */
export function createStepAndRun(db: DatabaseSync, input: NewStepAndRun): Run {
  assertGoalTakes(input.provider, input.goalId)
  const stepId = randomUUID()
  const runId = input.runId ?? randomUUID()
  const now = Date.now()
  transaction(db, () => {
    stmt(db, 'INSERT INTO steps(id, goal_id, instruction, action, parent_step_id, created_at) VALUES(?,?,?,?,?,?)').run(
      stepId, input.goalId, input.instruction, input.action, input.parentStepId ?? null, now,
    )
    stmt(
      db,
      `INSERT INTO runs(id, step_id, goal_id, provider, model, effort, fast, permission_profile, folder, native_ref, origin, status, title,
         started_at, last_event_at, parent_ref)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      runId, stepId, input.goalId, input.provider, input.model, input.effort, input.fast ? 1 : 0, input.permissionProfile,
      input.folder, input.nativeRef ?? null, input.origin ?? 'orbit', input.status ?? 'starting', runTitle(input.instruction.trim() ? input.instruction : (input.untitled ?? '')), now, now,
      input.parentRef ?? null,
    )
  })
  return getRun(db, runId)!
}

export function getRun(db: DatabaseSync, id: string): Run | null {
  const row = stmt(db, `${RUN_SELECT} WHERE r.id = ?`).get(id) as unknown as RunRow | undefined
  return row ? toRun(row) : null
}

export function listForGoal(db: DatabaseSync, goalId: string): Run[] {
  return listRunsByGoals(db, [goalId]).get(goalId) ?? []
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
export function setRunFast(db: DatabaseSync, runId: string, fast: boolean): void {
  stmt(db, 'UPDATE runs SET fast = ? WHERE id = ?').run(fast ? 1 : 0, runId)
}

/** The effort the run's next messages run at (Chad changed it mid-session); null: the model's own default. */
export function setRunEffort(db: DatabaseSync, runId: string, effort: string | null): void {
  stmt(db, 'UPDATE runs SET effort = ? WHERE id = ?').run(effort, runId)
}

/** Housekeeping writes: a generated title, a generated update line, or a truncated file scan. */
export function setGeneratedTitle(db: DatabaseSync, runId: string, title: string): void {
  stmt(db, 'UPDATE runs SET generated_title = ? WHERE id = ?').run(title, runId)
}

export function setUpdateLine(db: DatabaseSync, runId: string, line: string): void {
  stmt(db, 'UPDATE runs SET update_line = ? WHERE id = ?').run(line, runId)
}

export function setFilesTruncated(db: DatabaseSync, runId: string): void {
  stmt(db, 'UPDATE runs SET files_truncated = 1 WHERE id = ?').run(runId)
}

/**
 * Records that the run's latest turn, ended at `endedAt` (ms), waits on Chad in text (see Run.waitsOnYou); null: it
 * does not. Returns true when it changed.
 */
export function setWaitsOnYou(db: DatabaseSync, runId: string, endedAt: number | null): boolean {
  return Number(stmt(db, 'UPDATE runs SET waits_on_you_at = ?1 WHERE id = ?2 AND waits_on_you_at IS NOT ?1').run(endedAt, runId).changes) === 1
}

/**
 * Records that the run's files were scanned for everything up to `at` (when its turn ended) and its events up to
 * sequence `seq`. Neither mark ever moves back.
 */
export function setArtifactsScanned(db: DatabaseSync, runId: string, at: number, seq: number): void {
  stmt(
    db,
    `UPDATE runs SET artifacts_scanned_at = MAX(COALESCE(artifacts_scanned_at, 0), ?),
       artifacts_scanned_seq = MAX(artifacts_scanned_seq, ?) WHERE id = ?`,
  ).run(at, seq, runId)
}

/** Where the run's last file scan reached: its turn-end time (null before any scan) and event sequence. */
export function artifactsScanMark(db: DatabaseSync, runId: string): { at: number | null; seq: number } {
  const row = stmt(db, 'SELECT artifacts_scanned_at AS at, artifacts_scanned_seq AS seq FROM runs WHERE id = ?').get(runId) as
    | { at: number | null; seq: number }
    | undefined
  return row ?? { at: null, seq: 0 }
}

/**
 * Runs not active now whose last turn ended at or after `sinceMs` with no file scan recorded since: the scan job
 * was lost (a quit before it ran). An observed outside run is never scanned: Orbit did not do that work. Nor is a
 * goal-less run: its files belong to no goal.
 */
export function runsNeedingScan(db: DatabaseSync, sinceMs: number): Run[] {
  const ids = stmt(
    db,
    `SELECT r.id FROM runs r
     WHERE r.status NOT IN (${sqlList(ACTIVE_STATUSES)})
       AND COALESCE(r.ended_at, r.last_event_at) >= ?
       AND (r.artifacts_scanned_at IS NULL OR r.artifacts_scanned_at < r.last_event_at)
       AND r.goal_id IS NOT NULL
       AND NOT ${OBSERVED_RUN_SQL}
     ORDER BY r.started_at, r.rowid`,
  ).all(sinceMs) as { id: string }[]
  return ids.map((r) => getRun(db, r.id)!)
}

/** The step instruction a run was started with. */
export function runInstruction(db: DatabaseSync, runId: string): string | null {
  const row = stmt(db, 'SELECT s.instruction FROM steps s JOIN runs r ON r.step_id = s.id WHERE r.id = ?').get(runId) as
    | { instruction: string }
    | undefined
  return row?.instruction ?? null
}

/** The run's highest stored event sequence (0 when it has none): a bound that later reads stop at. */
export function lastEventSeq(db: DatabaseSync, runId: string): number {
  return (stmt(db, 'SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE run_id = ?').get(runId) as { n: number }).n
}

/** The event types housekeeping reads; the others never reach it. */
export type HousekeepingEventType = 'message' | 'tool.started' | 'files.written'

/** The events that can name files a run wrote: its own tool calls, and its subagents' writes. */
export const WRITE_EVENTS = ['tool.started', 'files.written'] as const satisfies readonly HousekeepingEventType[]

/** Whether an event is one of WRITE_EVENTS, the ones whose `paths` the artifact scan reads. */
export const isWriteEvent = (e: NormalizedEvent): e is Extract<NormalizedEvent, { type: (typeof WRITE_EVENTS)[number] }> =>
  (WRITE_EVENTS as readonly string[]).includes(e.type)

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
 * A run's stored events in order, after sequence `afterSeq` and up to and including `uptoSeq`, optionally only
 * those of the types given.
 */
export function listEventsForRun(
  db: DatabaseSync,
  runId: string,
  opts: { afterSeq?: number; uptoSeq?: number; type?: HousekeepingEventType | readonly HousekeepingEventType[] } = {},
): NormalizedEvent[] {
  const bounds = [runId, opts.afterSeq ?? 0, opts.uptoSeq ?? Number.MAX_SAFE_INTEGER] as const
  const types = opts.type === undefined ? null : typeof opts.type === 'string' ? [opts.type] : opts.type
  const rows = (
    types
      ? stmt(db, `SELECT payload FROM events WHERE run_id = ? AND seq > ? AND seq <= ? AND type IN (${sqlList(types)}) ORDER BY seq`).all(...bounds)
      : stmt(db, 'SELECT payload FROM events WHERE run_id = ? AND seq > ? AND seq <= ? ORDER BY seq').all(...bounds)
  ) as { payload: string }[]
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

/** The run's latest user messages (what Orbit sent into it), newest first, at most `limit`. */
export function recentUserMessages(db: DatabaseSync, runId: string, limit = 20): SentMessage[] {
  const rows = stmt(
    db,
    "SELECT json_extract(payload, '$.text') AS text, json_extract(payload, '$.images') AS images, at FROM events WHERE run_id = ? AND type = 'message' AND json_extract(payload, '$.role') = 'user' ORDER BY seq DESC LIMIT ?",
  ).all(runId, limit) as { text: unknown; images: string | null; at: number }[]
  return rows.flatMap((r) =>
    typeof r.text === 'string' ? [{ text: r.text, at: r.at, ...withFiles(r.images ? fileNames(JSON.parse(r.images) as StoredAttachment[]) : []) }] : [],
  )
}

/** The run's last user message at or before sequence `uptoSeq` and time `uptoAt` (epoch ms); null when there is none. */
export function lastUserEvent(
  db: DatabaseSync,
  runId: string,
  bound: { uptoSeq?: number; uptoAt?: number } = {},
): Extract<NormalizedEvent, { type: 'message' }> | null {
  const row = stmt(
    db,
    `SELECT payload FROM events WHERE run_id = ? AND type = 'message' AND json_extract(payload, '$.role') = 'user'
       AND seq <= ? AND at <= ? ORDER BY seq DESC LIMIT 1`,
  ).get(runId, bound.uptoSeq ?? Number.MAX_SAFE_INTEGER, bound.uptoAt ?? Number.MAX_SAFE_INTEGER) as { payload: string } | undefined
  if (!row) return null
  const e = JSON.parse(row.payload) as NormalizedEvent
  return e.type === 'message' ? e : null
}

/**
 * The text of the run's last user message within `bound` (as lastUserEvent); for a handoff message only its
 * instruction part, never the packet. Null when there is none.
 */
export function lastUserMessage(db: DatabaseSync, runId: string, bound: { uptoSeq?: number; uptoAt?: number }): string | null {
  const e = lastUserEvent(db, runId, bound)
  // Chad's words only: shell commands he ran and their output (withShellContext) are not what he asked.
  return e ? (e.handoff?.instruction ?? splitShellBlocks(e.text).text) : null
}

/** What Orbit stored about a run's last turn (StoredTurn), with that last user message's sequence number (null: none). */
export interface StoredUserTurn extends StoredTurn {
  lastUserSeq: number | null
}

/**
 * What Orbit stored about the run's last turn, for reconciling after a restart: the full text the agent received
 * with the last user message, when it was stored, and whether any event other than run.started or a heartbeat was
 * stored after it.
 */
export function lastUserTurn(db: DatabaseSync, runId: string): StoredUserTurn {
  const row = stmt(
    db,
    `SELECT seq, at, payload FROM events WHERE run_id = ? AND type = 'message' AND json_extract(payload, '$.role') = 'user'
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
    "SELECT 1 FROM events WHERE run_id = ? AND seq < ? AND type = 'message' AND json_extract(payload, '$.role') = 'user' LIMIT 1",
  ).get(runId, row.seq)
  return {
    lastUserText: e.type === 'message' ? e.text : null,
    lastUserAt: iso(row.at),
    hasLaterEvent: later !== undefined,
    isFirst: earlier === undefined,
    lastUserSeq: Number(row.seq),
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

/**
 * The run's open uncertain delivery, or null: its newest `delivery.uncertain` event, unless a `delivery.resolved`
 * or a user message came after it (the rule of openDeliveryIndex in shared/runs).
 */
export function openDelivery(db: DatabaseSync, runId: string): OpenDelivery | null {
  const row = stmt(
    db,
    `SELECT seq, payload FROM events WHERE run_id = ?
       AND (type IN ('delivery.uncertain', 'delivery.resolved') OR (type = 'message' AND json_extract(payload, '$.role') = 'user'))
     ORDER BY seq DESC LIMIT 1`,
  ).get(runId) as { seq: number; payload: string } | undefined
  if (!row) return null
  const event = JSON.parse(row.payload) as NormalizedEvent
  return event.type === 'delivery.uncertain' ? { seq: Number(row.seq), event } : null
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
  return open && { ...open, message: lastUserEvent(db, runId, { uptoSeq: open.event.messageSeq ?? open.seq }) }
}

/** The run's last stored final assistant message, with its sequence number; null when it has none. */
export function finalAnswer(db: DatabaseSync, runId: string): { text: string; seq: number } | null {
  const row = stmt(
    db,
    `SELECT seq, payload FROM events WHERE run_id = ? AND type = 'message'
       AND json_extract(payload, '$.role') = 'assistant' AND json_extract(payload, '$.final') = 1
     ORDER BY seq DESC LIMIT 1`,
  ).get(runId) as { seq: number; payload: string } | undefined
  if (!row) return null
  const e = JSON.parse(row.payload) as NormalizedEvent
  return isFinalAnswer(e) ? { text: e.text, seq: row.seq } : null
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
    // The same ref gives the same key, which rekeyCard leaves alone.
    return rekeyCard(db, sessionCardKey(run.provider, run.native_ref, runId), sessionCardKey(run.provider, nativeRef))
  })
}

/** Per database: each run's next event sequence, seeded once from MAX(seq), and when it was last heard from. */
const runClocks = new WeakMap<DatabaseSync, { nextSeq: Map<string, number>; touchedAt: Map<string, number> }>()

function clocks(db: DatabaseSync) {
  let c = runClocks.get(db)
  if (!c) runClocks.set(db, (c = { nextSeq: new Map(), touchedAt: new Map() }))
  return c
}

/** A heartbeat within this long of the run's last write does not touch the database again. */
export const TOUCH_EVERY_MS = 5000

/** Appends an event and bumps last_event_at, in one transaction. Returns the event's sequence number (1-based). */
export function appendEvent(db: DatabaseSync, runId: string, e: NormalizedEvent): number {
  const now = Date.now()
  const { nextSeq, touchedAt } = clocks(db)
  return transaction(db, () => {
    const seq =
      nextSeq.get(runId) ??
      (stmt(db, 'SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM events WHERE run_id = ?').get(runId) as { n: number }).n
    stmt(db, 'INSERT INTO events(run_id, seq, type, payload, at) VALUES(?,?,?,?,?)').run(runId, seq, e.type, JSON.stringify(e), now)
    stmt(db, 'UPDATE runs SET last_event_at = ? WHERE id = ?').run(now, runId)
    nextSeq.set(runId, seq + 1)
    touchedAt.set(runId, now)
    // A caller's transaction can still roll this write back: forget the clocks so they re-seed from the database.
    onRollback(db, () => {
      nextSeq.delete(runId)
      touchedAt.delete(runId)
    })
    return seq
  })
}

/** Records that the run was heard from, without storing an event; skipped when it was within TOUCH_EVERY_MS. */
export function touch(db: DatabaseSync, runId: string): void {
  const now = Date.now()
  const { touchedAt } = clocks(db)
  if (now - (touchedAt.get(runId) ?? 0) < TOUCH_EVERY_MS) return
  // An observed run's last activity is its record's, never a heartbeat from a child of Orbit's still holding it.
  stmt(
    db,
    "UPDATE runs SET last_event_at = ?1 WHERE id = ?2 AND NOT EXISTS (SELECT 1 FROM external_sessions WHERE run_id = ?2 AND state = 'filed' AND driven_at IS NULL)",
  ).run(now, runId)
  touchedAt.set(runId, now)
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
        `UPDATE runs SET status = ?,
           error = CASE WHEN ? THEN ? ELSE error END,
           has_output = CASE WHEN ? THEN 1 ELSE has_output END,
           output_seen_at = CASE WHEN ? THEN NULL ELSE output_seen_at END,
           ended_at = ?
         WHERE id = ? AND (? OR status NOT IN (${sqlList(TERMINAL_STATUSES)}))`,
      )
      .run(
        status,
        opts.error !== undefined ? 1 : 0,
        opts.error ?? null,
        opts.hasOutput ? 1 : 0,
        opts.hasOutput ? 1 : 0,
        ended,
        runId,
        opts.allowTerminal ? 1 : 0,
      )
    const moved = Number(res.changes) === 1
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
  if (unmovedSince === undefined) return Number(stmt(db, sql).run(was.status, was.error, ended, runId).changes) === 1
  const res = stmt(
    db,
    `${sql} AND status = 'running'
       AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = ? AND seq > ?
         AND (type IN (${sqlList(MOVING_EVENTS)}) OR (type = 'message' AND json_extract(payload, '$.role') IS NOT 'user')))`,
  ).run(was.status, was.error, ended, runId, runId, unmovedSince)
  return Number(res.changes) === 1
}

/** Sets only the run's error: its status, end time and open requests stay as they are. */
export function setRunError(db: DatabaseSync, runId: string, error: string | null): void {
  stmt(db, 'UPDATE runs SET error = ? WHERE id = ?').run(error, runId)
}

/**
 * Records a request the provider opened. A delivery of a request already open is a no-op: it keeps its row, state and
 * time. One the provider asks again after its row was answered or expired opens that row again, as new: the provider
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
       state = 'open', answer = NULL, answered_at = NULL, kind = excluded.kind, prompt = excluded.prompt, created_at = excluded.created_at
     WHERE pending_requests.state != 'open'`,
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

export function listPendingForGoal(db: DatabaseSync, goalId: string): PendingRequest[] {
  return listPendingByGoals(db, [goalId]).get(goalId) ?? []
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

const marks = (n: number): string => Array(n).fill('?').join(',')

/** One query for the runs of many goals, grouped by goal id. */
export function listRunsByGoals(db: DatabaseSync, goalIds: string[]): Map<string, Run[]> {
  const out = new Map<string, Run[]>()
  if (goalIds.length === 0) return out
  const rows = stmt(db, `${RUN_SELECT} WHERE r.goal_id IN (${marks(goalIds.length)}) ORDER BY r.started_at, r.rowid`)
    .all(...goalIds) as unknown as RunRow[]
  for (const r of rows) {
    // Only goal runs match the IN list; a goal-less run never reaches here.
    const goalId = r.goal_id!
    const list = out.get(goalId) ?? []
    list.push(toRun(r))
    out.set(goalId, list)
  }
  return out
}

/**
 * Every run filed under a goal whose session's record, while it is read (recordReadSql), last showed background jobs
 * not known dead (liveJobs), whatever its goal's status: a goal marked done keeps its sessions' jobs running. One query
 * from the session rows that hold a job list, with only what Running now shows of each, oldest run first.
 */
export function goalRunJobs(db: DatabaseSync): GoalRunJobs[] {
  const rows = stmt(
    db,
    `SELECT r.id, r.goal_id, r.provider, r.native_ref, r.title, r.generated_title, st.title AS session_title,
       es.background_job_list, es.desktop_running, es.driven_at, es.record_activity_at
     FROM external_sessions es JOIN runs r ON r.id = es.run_id
     LEFT JOIN session_titles st ON st.provider = r.provider AND st.native_ref = r.native_ref
     WHERE es.background_job_list IS NOT NULL AND r.goal_id IS NOT NULL AND ${RUN_SESSION_JOIN} AND ${recordReadSql('es', 'r')}
     ORDER BY r.started_at, r.rowid`,
  ).all() as {
    id: string
    goal_id: string
    provider: Provider
    native_ref: string | null
    title: string | null
    generated_title: string | null
    session_title: string | null
    background_job_list: string
    desktop_running: number | null
    driven_at: number | null
    record_activity_at: number | null
  }[]
  return rows.flatMap((r) => {
    const jobs = liveJobs(r.background_job_list, r.desktop_running, r.driven_at !== null)
    if (jobs.length === 0) return []
    const title = runDisplayTitle({ title: r.title ?? '', generatedTitle: r.generated_title, sessionTitle: r.session_title })
    return [{ runId: r.id, goalId: r.goal_id, provider: r.provider, nativeRef: r.native_ref, title, jobs, recordActivityAt: iso(r.record_activity_at) }]
  })
}

/** One query for the last stored final assistant message of each of `runIds` (finalAnswer's), by run id; none when it has none. */
export function finalAnswers(db: DatabaseSync, runIds: string[]): Map<string, string> {
  const out = new Map<string, string>()
  if (runIds.length === 0) return out
  const FINAL = `type = 'message' AND json_extract(payload, '$.role') = 'assistant' AND json_extract(payload, '$.final') = 1`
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

/** The runs started under the session `parentRef` (`provider:nativeRef`, sessionRefKey), oldest first. */
export function listChildRuns(db: DatabaseSync, parentRef: string): Run[] {
  return (stmt(db, `${RUN_SELECT} WHERE r.parent_ref = ? ORDER BY r.started_at, r.rowid`).all(parentRef) as unknown as RunRow[]).map(toRun)
}

/** One query for the pending requests of many goals, grouped by goal id. */
export function listPendingByGoals(db: DatabaseSync, goalIds: string[]): Map<string, PendingRequest[]> {
  const out = new Map<string, PendingRequest[]>()
  if (goalIds.length === 0) return out
  const rows = stmt(
      db,
      `SELECT p.*, r.goal_id AS goal_id FROM pending_requests p JOIN runs r ON r.id = p.run_id
       WHERE r.goal_id IN (${marks(goalIds.length)}) ORDER BY p.created_at, p.rowid`,
    )
    .all(...goalIds) as unknown as (PendingRow & { goal_id: string })[]
  for (const r of rows) {
    const list = out.get(r.goal_id) ?? []
    list.push(toPending(r))
    out.set(r.goal_id, list)
  }
  return out
}

/**
 * The folder of the goal's most recent run that is not a second opinion or review (those run in comparison folders
 * outside the work), or null when it has none.
 */
export function latestRunFolder(db: DatabaseSync, goalId: string): string | null {
  const row = stmt(
    db,
    `SELECT r.folder FROM runs r JOIN steps s ON s.id = r.step_id
     WHERE r.goal_id = ? AND r.folder IS NOT NULL AND r.folder != '' AND ${mainLineStepSql('s')}
     ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`,
  ).get(goalId) as { folder: string } | undefined
  return row?.folder ?? null
}

/**
 * A goal's stored events with cursor (the events rowid, insertion order across runs) above `after`, in run start
 * order then sequence. Events are append-only, so a client holding the highest cursor it has seen pages forward.
 */
export function listEventsForGoal(db: DatabaseSync, goalId: string, after = 0): RunEvent[] {
  const rows = stmt(
      db,
      `SELECT e.rowid AS cursor, e.run_id, e.seq, e.payload, e.at FROM events e JOIN runs r ON r.id = e.run_id
       WHERE r.goal_id = ? AND e.rowid > ? ORDER BY r.started_at, r.rowid, e.seq`,
    )
    .all(goalId, after) as { cursor: number; run_id: string; seq: number; payload: string; at: number }[]
  return rows.map((r) => ({
    runId: r.run_id,
    seq: r.seq,
    cursor: Number(r.cursor),
    at: new Date(r.at).toISOString(),
    event: JSON.parse(r.payload),
  }))
}

/** Records that a run's final output was seen. Returns false when there was no unseen output. */
export function markOutputSeen(db: DatabaseSync, runId: string): boolean {
  const res = stmt(db, 'UPDATE runs SET output_seen_at = ? WHERE id = ? AND has_output = 1 AND output_seen_at IS NULL')
    .run(Date.now(), runId)
  return Number(res.changes) === 1
}

/** A goal-less run as the board lists it: the run, what it was asked, and what the card needs beyond the Run. */
export interface LooseRun {
  run: Run
  instruction: string
  /** When Chad marked it done (ISO); null when he has not. */
  doneAt: string | null
  /** Why it needs Chad (runWaitingReason): an open approval or question, or a question written as text; absent when it does not. */
  waitingReason?: NeedsYouReason
  /** The session it was started under, as provider:native_ref; null when none. */
  parentRef: string | null
  /**
   * While Orbit drives a turn on it: that turn's newest tool call or assistant message (EVENT_STEP_SQL), as JSON of its
   * type, name, summary and the start of its text; null when it has none yet, or no turn of Orbit's is running.
   */
  eventStep: string | null
  /** While Orbit drives a turn on it: when that turn began (ISO, TURN_BEGAN_SQL), from Chad's send when one began it; null otherwise. */
  turnStartedAt: string | null
}

/** How much of a step's text or summary is read for its one short line: room for whitespace it collapses. */
const STEP_READ_CHARS = 1024

/** SQL for the seq of run `r`'s newest event matching `where` (on events `t`), 0 when none; walked back on the key. */
const latestSeq = (where: string): string =>
  `coalesce((SELECT t.seq FROM events t WHERE t.run_id = r.id AND ${where} ORDER BY t.seq DESC LIMIT 1), 0)`

/** A message Chad sent as a turn of its own (on events `t`): neither replayed history nor steered into a running turn. */
const SENT_WHERE = `t.type = 'message' AND json_extract(t.payload, '$.role') = 'user' AND json_extract(t.payload, '$.historical') IS NULL AND json_extract(t.payload, '$.steer') IS NULL`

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

/** SQL true while Orbit drives a turn on run `r`: it is active and no outside session's record is read for it. */
const DRIVEN_TURN_SQL = `r.status IN (${sqlList(ACTIVE_STATUSES)}) AND NOT coalesce(${observedSessionSql('es')}, 0)`

/** Every goal-less run, newest activity first. */
export function listLooseRuns(db: DatabaseSync): LooseRun[] {
  const rows = stmt(
    db,
    `SELECT ${RUN_COLUMNS}, s.instruction AS step_instruction,
       EXISTS (SELECT 1 FROM pending_requests p WHERE p.run_id = r.id AND p.state = 'open' AND p.kind = 'approval') AS open_approval,
       EXISTS (SELECT 1 FROM pending_requests p WHERE p.run_id = r.id AND p.state = 'open' AND p.kind = 'question') AS open_question,
       -- An observed run's step is its record's (Run.outside.step); one Orbit drives has its own events' while a turn runs.
       CASE WHEN ${DRIVEN_TURN_SQL} THEN ${EVENT_STEP_SQL} END AS event_step,
       CASE WHEN ${DRIVEN_TURN_SQL} THEN ${TURN_BEGAN_SQL} END AS turn_started_at
     ${RUN_FROM} WHERE r.goal_id IS NULL ORDER BY COALESCE(r.last_event_at, r.started_at) DESC, r.id`,
  ).all() as unknown as (RunRow & {
    step_instruction: string
    done_at: number | null
    open_approval: number
    open_question: number
    parent_ref: string | null
    event_step: string | null
    turn_started_at: number | null
  })[]
  return rows.map((r) => {
    const run = toRun(r)
    const open: PendingRequest['kind'][] = []
    if (r.open_approval) open.push('approval')
    if (r.open_question) open.push('question')
    const waitingReason = runWaitingReason(run, open)
    return {
      run,
      instruction: r.step_instruction,
      doneAt: iso(r.done_at),
      ...(waitingReason ? { waitingReason } : {}),
      parentRef: r.parent_ref,
      eventStep: r.event_step,
      turnStartedAt: iso(r.turn_started_at),
    }
  })
}


/** Chad is done with a goal-less run (it moves to Previous work), or not after all; false when it is no goal-less run. */
export function setRunDone(db: DatabaseSync, runId: string, done: boolean, at = Date.now()): boolean {
  return Number(stmt(db, 'UPDATE runs SET done_at = ? WHERE id = ? AND goal_id IS NULL').run(done ? at : null, runId).changes) === 1
}

/**
 * Moves a goal-less run and its step into a goal; from then it is that goal's run like any other. Its search rows
 * follow it (search_run_upd fires on goal_id). Its card leaves the board, so it leaves its group and pins (dropCard).
 * Refuses an unknown run or goal, a run already in a goal, and the dot's run (assertGoalTakes).
 */
export function fileLooseRun(db: DatabaseSync, runId: string, goalId: string): void {
  transaction(db, () => {
    const run = getRun(db, runId)
    if (!run) throw new Error(`Unknown run ${runId}`)
    if (run.goalId !== null) throw new Error('That run is already in a goal')
    assertGoalTakes(run.provider, goalId)
    if (!stmt(db, 'SELECT 1 FROM goals WHERE id = ?').get(goalId)) throw new Error(`Unknown goal ${goalId}`)
    stmt(db, 'UPDATE runs SET goal_id = ?, done_at = NULL WHERE id = ?').run(goalId, runId)
    stmt(db, 'UPDATE steps SET goal_id = ? WHERE id = ?').run(goalId, run.stepId)
    dropCard(db, sessionCardKey(run.provider, run.nativeRef, run.id))
  })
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

/** The dot's one run on room `roomId` (its newest, should there be more), or null when none was started on it. */
export function dotRunOf(db: DatabaseSync, roomId: string): Run | null {
  const row = stmt(db, `${RUN_SELECT} WHERE r.provider = 'dot' AND r.native_ref = ? AND r.goal_id IS NULL ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`).get(roomId) as unknown as
    | RunRow
    | undefined
  return row ? toRun(row) : null
}

/**
 * Where Orbit shows a provider session: its outside rows still awaiting filing, and the runs under its native ref
 * (with their goal, null for a goal-less run). Both empty when Orbit has not listed it yet.
 */
export function refsOfSession(db: DatabaseSync, provider: Provider, nativeRef: string): { outside: string[]; runs: { id: string; goalId: string | null }[] } {
  const outside = (stmt(db, "SELECT id FROM external_sessions WHERE provider = ? AND native_ref = ? AND state = 'new'").all(provider, nativeRef) as { id: string }[]).map((r) => r.id)
  const runs = (stmt(db, 'SELECT id, goal_id FROM runs WHERE provider = ? AND native_ref = ?').all(provider, nativeRef) as { id: string; goal_id: string | null }[]).map((r) => ({
    id: r.id,
    goalId: r.goal_id,
  }))
  return { outside, runs }
}
