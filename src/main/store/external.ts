import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { startedIn } from '../../shared/outside'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { PROVIDERS, type BackgroundJob, type NeedsYouReason, type Provider, type RunStatus, type SessionStep, type SessionSync, type StartedIn } from '../../shared/types'
import type { AppState, OutsideSession } from '../outside/sources/types'
import { ACTIVE_STATUSES, isActive, liveBackgroundJobs, needsYouReason } from '../../shared/status'
import { parseJsonObject } from '../jsonl'
import { SUBAGENT_QUIET_MS } from '../providers/codex/subagents'
import { OBSERVE_ORDER } from './observeOrder'
import { afterCommit, iso, sqlList, stmt, transaction } from './sqlite'
import type { SyncState } from './sessionTitles'

export type ExternalState = 'new' | 'filed' | 'dismissed'

export interface ExternalSession extends Omit<OutsideSession, 'startedIn'> {
  id: string
  state: ExternalState
  /** Desktop may retain the spawn marker without the parent's record. */
  reportsToAgent?: true
  runId: string | null
  createdAt: number
  /** The record's last turn status and newest write (epoch ms), as the watcher last read it; null until read. */
  lastTurn: string | null
  recordActivityAt: number | null
  /** Codex can finish different turns in the same recorded second. */
  waitingTurnId?: string
  /** Claude desktop's own id for the session (local_…); null when it is not a desktop session. */
  desktopSessionId: string | null
  startedIn: string | null
  /** Its record's last turn waits on a question the agent asked Chad. */
  awaitingUser: boolean
  /** Claude desktop says it waits on Chad since the app quit. */
  desktopAwaiting: boolean
  /**
   * Housekeeping judged its last completed turn to end on a question or choice written as text, and the record has
   * not moved since (a newer record stops it counting at once, before it is judged again). What a tracked session shows;
   * a filed one shows as its run (Run.waitsOnYou).
   */
  waitsOnYou: boolean
  /**
   * Background jobs its record showed started and not yet ended when last read, a running agent with its latest step;
   * empty when none, or once its desktop process is gone (liveJobs).
   */
  jobs: BackgroundJob[]
  /** While its record's last turn runs: that turn's latest step, as last read; null otherwise. */
  step: SessionStep | null
  /** A live Claude process held it (desktop or terminal) when last read (true), none did (false); null when unknown. */
  processRunning: boolean | null
  /** When Chad last looked at it (epoch ms): focused in Claude desktop or opened from Orbit. */
  seenAt: number | null
  /** When Chad marked it done (epoch ms); null when he has not. */
  markedDoneAt: number | null
  /** The native ref of the session (same provider) that started it as a side session; null when none is known. */
  parentRef: string | null
  /** Its own name (session_titles), ahead of `title` wherever it shows; null when it has none. */
  sessionTitle: string | null
  /** Where Orbit's push of that name to the app stands; null when nothing is pending. */
  sessionSync: SessionSync
}

interface Row {
  id: string
  provider: OutsideSession['provider']
  native_ref: string
  folder: string | null
  title: string | null
  first_message: string
  last_activity_at: number
  state: ExternalState
  run_id: string | null
  session_started_at: number | null
  created_at: number
  last_turn: string | null
  record_activity_at: number | null
  desktop_session_id: string | null
  started_in: string | null
  awaiting_user: number | null
  desktop_awaiting: number | null
  waits_on_you: number | null
  waiting_judged_at: number | null
  waiting_turn_id: string | null
  background_job_list: string | null
  session_step: string | null
  desktop_running: number | null
  seen_at: number | null
  marked_done_at: number | null
  parent_ref: string | null
  agent_started: number
  session_title: string | null
  session_sync: SyncState | null
  session_sync_error: string | null
}

/**
 * The one "process gone means no jobs" rule: a stored job list (background_job_list, JSON) as jobs that may still run,
 * none once the session's desktop process is known gone (they died with it) or when it does not read as a list. A
 * session Orbit drives (`driven`) runs its jobs in Orbit's own process, which the registry never counts, so its
 * registry reading says nothing of them: observeOwnRuns clears them when Orbit's process is gone.
 */
export const liveJobs = (text: string | null, desktopRunning: number | null, driven = false): BackgroundJob[] =>
  !driven && desktopRunning === 0 ? [] : readJobs(text)

/** A stored job list (JSON); empty when none is stored or it does not read as one. */
export function readJobs(text: string | null): BackgroundJob[] {
  if (!text) return []
  try {
    const jobs = JSON.parse(text) as unknown
    return Array.isArray(jobs) ? (jobs as BackgroundJob[]) : []
  } catch {
    return []
  }
}

/**
 * A job list as stored, the one canonical string: null when empty. Lists are compared by this string, made once per
 * read, never by re-serialising what is stored.
 */
export const jobsText = (jobs: readonly BackgroundJob[] | undefined): string | null => (jobs?.length ? JSON.stringify(jobs) : null)

/** A record's latest step as stored (session_step, JSON), compared as is like jobsText: null when it has none. */
export const stepText = (step: SessionStep | undefined): string | null => (step ? JSON.stringify(step) : null)

/** Whether a Claude process holds the session, from its stored registry reading; null when unknown. */
export const processRunningOf = (desktopRunning: number | null): boolean | null => (desktopRunning === null ? null : desktopRunning === 1)

const fromRow = (r: Row): ExternalSession => ({
  id: r.id,
  provider: r.provider,
  nativeRef: r.native_ref,
  folder: r.folder,
  title: r.title,
  firstMessage: r.first_message,
  lastActivityAt: r.last_activity_at,
  state: r.state,
  runId: r.run_id,
  startedAt: r.session_started_at,
  createdAt: r.created_at,
  lastTurn: r.last_turn,
  recordActivityAt: r.record_activity_at,
  ...(r.waiting_turn_id ? { waitingTurnId: r.waiting_turn_id } : {}),
  desktopSessionId: r.desktop_session_id,
  startedIn: r.started_in,
  awaitingUser: r.awaiting_user === 1,
  desktopAwaiting: r.desktop_awaiting === 1,
  ...(r.agent_started === 1 ? { reportsToAgent: true as const } : {}),
  waitsOnYou: r.agent_started === 0 && r.waits_on_you === 1 && r.waiting_judged_at === r.record_activity_at && r.last_turn === 'completed',
  jobs: liveJobs(r.background_job_list, r.desktop_running),
  step: parseJsonObject<SessionStep>(r.session_step),
  processRunning: processRunningOf(r.desktop_running),
  seenAt: r.seen_at,
  markedDoneAt: r.marked_done_at,
  parentRef: r.parent_ref,
  sessionTitle: r.session_title,
  sessionSync: r.session_sync === null ? null : { state: r.session_sync, error: r.session_sync_error },
})

/** An outside session's row with its own name (session_titles) joined, as fromRow reads it. */
const SESSION_SELECT = `SELECT es.*, st.title AS session_title, st.sync AS session_sync, st.sync_error AS session_sync_error
  FROM external_sessions es LEFT JOIN session_titles st ON st.provider = es.provider AND st.native_ref = es.native_ref`

/**
 * Records a listed session: a new one is stored as 'new'; a known one has its folder, title, first message and last
 * activity refreshed (activity never moves back, a known title or parent is kept when the listing has none) and keeps its state, so a rescan never revives a dismissed session
 * or refiles a filed one.
 */
export function upsertExternalSession(db: DatabaseSync, s: OutsideSession): { id: string; created: boolean; parentChanged?: true } {
  const where = s.startedIn ?? startedIn(s.provider)
  const spawned = s.parentRef ? 1 : 0
  return transaction(db, () => {
    const existing = stmt(db, 'SELECT id, parent_ref FROM external_sessions WHERE provider = ? AND native_ref = ?').get(s.provider, s.nativeRef) as
      | { id: string; parent_ref: string | null }
      | undefined
    if (existing) {
      stmt(
        db,
        `UPDATE external_sessions SET folder = ?, title = coalesce(?, title), first_message = ?, last_activity_at = max(last_activity_at, ?),
           started_in = ?, session_started_at = coalesce(?, session_started_at), parent_ref = coalesce(?, parent_ref), agent_started = max(agent_started, ?)
         WHERE id = ?`,
      ).run(s.folder, s.title, s.firstMessage, s.lastActivityAt, where, s.startedAt ?? null, s.parentRef ?? null, spawned, existing.id)
      return { id: existing.id, created: false, ...(s.parentRef && s.parentRef !== existing.parent_ref && { parentChanged: true }) }
    }
    const id = randomUUID()
    stmt(
      db,
      `INSERT INTO external_sessions (id, provider, native_ref, folder, title, first_message, last_activity_at, started_in,
         session_started_at, created_at, parent_ref, agent_started)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, s.provider, s.nativeRef, s.folder, s.title, s.firstMessage, s.lastActivityAt, where, s.startedAt ?? null, Date.now(), s.parentRef ?? null, spawned)
    return { id, created: true }
  })
}

export function getExternalSession(db: DatabaseSync, id: string): ExternalSession | null {
  const row = stmt(db, `${SESSION_SELECT} WHERE es.id = ?`).get(id) as Row | undefined
  return row ? fromRow(row) : null
}

export function externalSessionsOfRuns(db: DatabaseSync, ids: string[]): Map<string, ExternalSession> {
  const rows = stmt(db, `${SESSION_SELECT} WHERE es.run_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as unknown as Row[]
  return new Map(rows.map(row => [row.run_id!, fromRow(row)]))
}

/** The outside session filed as this run, or null when the run is none. */
export function externalSessionOfRun(db: DatabaseSync, runId: string): ExternalSession | null {
  const row = stmt(db, `${SESSION_SELECT} WHERE es.run_id = ?`).get(runId) as Row | undefined
  return row ? fromRow(row) : null
}

/** Sessions in `state` (default: new, the ones awaiting Chad), newest activity first. */
export function listExternalSessions(db: DatabaseSync, state: ExternalState = 'new', ids?: string[]): ExternalSession[] {
  const filter = ids ? 'AND es.id IN (SELECT value FROM json_each(?))' : ''
  const rows = stmt(db, `${SESSION_SELECT} WHERE es.state = ? ${filter} ORDER BY es.last_activity_at DESC, es.id`)
    .all(state, ...(ids ? [JSON.stringify(ids)] : [])) as unknown as Row[]
  return rows.map(fromRow)
}

/** A tracked session the watcher reads the record of. */
export interface TrackedSession {
  id: string
  provider: OutsideSession['provider']
  nativeRef: string
  /** Its title, else its first message: what a queued turn ending names it by. */
  title: string
  folder: string | null
  sig: string | null
  waitingTurnId?: string | null
  listedActivity: number
  recordActivityAt: number | null
  lastTurn: string | null
  awaitingUser: boolean
  /** Its job list as stored (jobsText), compared as is with what a new read gives. */
  jobsText: string | null
  /** Its latest step as stored (stepText), compared the same way. */
  stepText: string | null
}

/** Tracked sessions (new), at most `limit`, in OBSERVE_ORDER. */
export function trackedSessions(db: DatabaseSync, limit: number): TrackedSession[] {
  const rows = stmt(
    db,
    `SELECT id, provider, native_ref, title, first_message, folder, record_sig, waiting_turn_id, last_activity_at, record_activity_at, last_turn, awaiting_user, background_job_list, session_step FROM external_sessions
     WHERE state = 'new'
     ORDER BY ${OBSERVE_ORDER}
     LIMIT ?`,
  ).all(limit) as {
    id: string
    provider: OutsideSession['provider']
    native_ref: string
    title: string | null
    first_message: string
    folder: string | null
    record_sig: string | null
    waiting_turn_id: string | null
    last_activity_at: number
    record_activity_at: number | null
    last_turn: string | null
    awaiting_user: number | null
    background_job_list: string | null
    session_step: string | null
  }[]
  return rows.map((r) => ({
    id: r.id,
    provider: r.provider,
    nativeRef: r.native_ref,
    title: r.title ?? r.first_message,
    folder: r.folder,
    sig: r.record_sig,
    ...(r.waiting_turn_id !== null ? { waitingTurnId: r.waiting_turn_id } : {}),
    listedActivity: r.last_activity_at,
    recordActivityAt: r.record_activity_at,
    lastTurn: r.last_turn,
    awaitingUser: r.awaiting_user === 1,
    jobsText: r.background_job_list,
    stepText: r.session_step,
  }))
}

/**
 * Keep a known Codex turn's verdict through later writes to the same turn. When a different turn is observed,
 * invalidate the judgment even if Codex reports the same activity second. Missing ids keep legacy timestamp behavior.
 */
const waitingTurnFields = (turn: string, activity: string, status: string) => `
  waiting_judged_at = CASE
    WHEN ${turn} IS NOT NULL AND waiting_turn_id IS NOT NULL AND waiting_turn_id != ${turn} THEN NULL
    WHEN ${turn} = waiting_turn_id AND last_turn = 'completed' AND ${status} = 'completed' AND waiting_judged_at = record_activity_at
      THEN ${activity}
    ELSE waiting_judged_at END,
  waiting_turn_id = coalesce(${turn}, waiting_turn_id)`

/** What a tracked session's record showed when last read, and the signature it was read at. No stepText: no step. */
export function setTrackedRecord(
  db: DatabaseSync,
  id: string,
  r: { lastTurn: string | null; recordActivityAt: number | null; awaitingUser: boolean; jobsText: string | null; stepText?: string | null; sig: string | null; waitingTurnId?: string | null },
): void {
  stmt(
    db,
    `UPDATE external_sessions SET last_turn = ?1, record_activity_at = ?2, awaiting_user = ?3, background_job_list = ?4,
      seen_at = CASE WHEN seen_at = ?2 AND ?8 IS NOT NULL AND waiting_turn_id != ?8 THEN NULL ELSE seen_at END,
      session_step = ?5, record_sig = ?6, ${waitingTurnFields('?8', '?2', '?1')} WHERE id = ?7 AND state = 'new'`,
  ).run(
    r.lastTurn,
    r.recordActivityAt,
    r.awaitingUser ? 1 : 0,
    r.jobsText,
    r.stepText ?? null,
    r.sig,
    id,
    r.waitingTurnId ?? null,
  )
}

const analyzedProviders = sqlList(PROVIDERS.filter((provider) => PROVIDER_TRAITS[provider].analyzed))

/**
 * SQL true for rows (alias `es`) from analyzed providers that the waiting check judges: tracked (new), and filed
 * ones Orbit only observes (no driver), whose record is the one place their turns land. A session Orbit drives is left out: its record shows
 * Orbit's own turns, judged as they end (runs.waits_on_you_at), and a turn written elsewhere makes it observed
 * (markContinuedElsewhere).
 */
const waitingJudgedSql = (es: string): string => `${es}.agent_started = 0
  AND ${es}.provider IN (${analyzedProviders})
  AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = ${es}.run_id AND r.agent_started = 1)
  AND (${es}.state = 'new' OR (${es}.state = 'filed' AND ${es}.driven_at IS NULL))`

// A later scan may discover the parent while the answer waits for a housekeeping slot.
export function canJudgeWaiting(db: DatabaseSync, id: string): boolean {
  return !!stmt(db, `SELECT 1 FROM external_sessions es WHERE es.id = ? AND ${waitingJudgedSql('es')}`).get(id)
}

/**
 * SQL true while a session row's judgment (alias `es`) is current and waiting: judged waiting for the record it still
 * shows, whose last turn is still completed (a record's time is whole seconds for some providers, so a turn starting in
 * the same second leaves it unchanged). ExternalSession.waitsOnYou (fromRow) is this rule for a tracked row, and
 * RUN_WAITS_ON_YOU_SQL for a filed one.
 */
export const waitsOnYouSql = (es: string): string =>
  `(${es}.waits_on_you = 1 AND ${es}.waiting_judged_at = ${es}.record_activity_at AND ${es}.last_turn = 'completed')`

/**
 * Judged sessions (waitingJudgedSql) whose record's last turn completed and was not judged for that record yet
 * (waiting_judged_at is not its record_activity_at), at most `limit`, newest record first. Only records at or after
 * `since` (a card's Recent holds no longer). One whose judgment cannot move it is skipped: marked done at or after that
 * record, or tracked and already waiting on a question card (a filed row's awaiting_user is the one it had when filed,
 * never read again).
 * Use `after` to let older records through when a full batch is still waiting for provider evidence.
 */
export function waitingDue(
  db: DatabaseSync,
  since: number,
  limit: number,
  after?: { recordActivityAt: number; id: string },
): (Pick<ExternalSession, 'id' | 'provider' | 'nativeRef' | 'runId'> & { recordActivityAt: number; turnId?: string })[] {
  const rows = stmt(
    db,
    `SELECT id, provider, native_ref, run_id, record_activity_at, waiting_turn_id FROM external_sessions es
     WHERE ${waitingJudgedSql('es')} AND last_turn = 'completed' AND record_activity_at >= ?1
       AND waiting_judged_at IS NOT record_activity_at
       AND (marked_done_at IS NULL OR marked_done_at < record_activity_at) AND (state != 'new' OR awaiting_user IS NOT 1)
       ${after ? 'AND (record_activity_at < ?3 OR (record_activity_at = ?3 AND id > ?4))' : ''}
     ORDER BY record_activity_at DESC, id LIMIT ?2`,
  ).all(since, limit, ...(after ? [after.recordActivityAt, after.id] : [])) as { id: string; provider: OutsideSession['provider']; native_ref: string; run_id: string | null; record_activity_at: number; waiting_turn_id: string | null }[]
  return rows.map((r) => ({
    id: r.id, provider: r.provider, nativeRef: r.native_ref, runId: r.run_id, recordActivityAt: r.record_activity_at,
    ...(r.waiting_turn_id !== null ? { turnId: r.waiting_turn_id } : {}),
  }))
}

/**
 * Records whether the record read at `recordActivityAt` waits on Chad, only while the session is still judged
 * (waitingJudgedSql) and shows that record with its last turn completed: a judgment landing after a newer read is
 * dropped. True when it was stored.
 */
export function setWaitingJudgment(db: DatabaseSync, id: string, recordActivityAt: number, waits: boolean, turnId?: string): boolean {
  const sql = `UPDATE external_sessions AS es SET waits_on_you = ?1, waiting_judged_at = ?2
     WHERE id = ?3 AND ${waitingJudgedSql('es')} AND record_activity_at = ?2 AND last_turn = 'completed' AND waiting_turn_id IS ?4`
  return Number(stmt(db, sql).run(waits ? 1 : 0, recordActivityAt, id, turnId ?? null).changes) === 1
}

/**
 * Why an outside session waits on Chad by its record: a question card, else a last turn judged to ask in text
 * (waitsOnYou); undefined when neither applies. Claude desktop's own waiting flag names no reason (outsideWaitsOnChad).
 */
export const outsideWaitingReason = (s: Pick<ExternalSession, 'awaitingUser' | 'waitsOnYou'>): NeedsYouReason | undefined =>
  needsYouReason(s.awaitingUser && 'question', s.waitsOnYou && 'text')

/** The one rule for an outside session waiting on Chad: it has an outsideWaitingReason, or Claude desktop says it waits. */
export const outsideWaitsOnChad = (s: Pick<ExternalSession, 'awaitingUser' | 'desktopAwaiting' | 'waitsOnYou'>): boolean =>
  s.desktopAwaiting || outsideWaitingReason(s) !== undefined

/** Marks a new session filed under the run; false when it is not new (already filed, or dismissed). */
export function markFiled(db: DatabaseSync, id: string, runId: string): boolean {
  return Number(stmt(db, "UPDATE external_sessions SET state = 'filed', run_id = ? WHERE id = ? AND state = 'new'").run(runId, id).changes) === 1
}

/** Hides a new session for good; a filed or dismissed one is left as it is. */
export function markDismissed(db: DatabaseSync, id: string): boolean {
  return Number(stmt(db, "UPDATE external_sessions SET state = 'dismissed' WHERE id = ? AND state = 'new'").run(id).changes) === 1
}

/** What the watcher keeps about a filed session's record. */
export interface ObservedRecord {
  lastTurn: string | null
  recordActivityAt: number | null
  importedThrough: number | null
  waitingTurnId?: string | null
  /** The background jobs the record showed running, as stored (jobsText); null when none. */
  jobsText: string | null
  /** The latest step of the record's running turn, as stored (stepText); null when none. */
  stepText: string | null
}

/** The signature of a record as listed: its listed activity (OBSERVE_ORDER builds the same text in SQL). */
export const listedSignature = (listedActivity: number): string => `listed:${listedActivity}`

/** A filed session's record fingerprint as last observed, and its listed activity (Codex: thread/list's updatedAt). */
export function recordSignature(db: DatabaseSync, runId: string): { sig: string | null; listedActivity: number } | null {
  const row = stmt(db, 'SELECT record_sig, last_activity_at FROM external_sessions WHERE run_id = ?').get(runId) as
    | { record_sig: string | null; last_activity_at: number }
    | undefined
  return row ? { sig: row.record_sig, listedActivity: row.last_activity_at } : null
}

export function setRecordSignature(db: DatabaseSync, runId: string, sig: string | null): void {
  stmt(db, 'UPDATE external_sessions SET record_sig = ? WHERE run_id = ?').run(sig, runId)
}

/** Refresh listed activity and report whether a filed session acquired a parent. */
export function touchFiled(db: DatabaseSync, s: OutsideSession): boolean {
  stmt(
    db,
    "UPDATE external_sessions SET last_activity_at = max(last_activity_at, ?) WHERE provider = ? AND native_ref = ? AND state = 'filed'",
  ).run(s.lastActivityAt, s.provider, s.nativeRef)
  if (!s.parentRef) return false
  return Number(stmt(db, `UPDATE external_sessions SET parent_ref = ?1, agent_started = 1
    WHERE provider = ?2 AND native_ref = ?3 AND state = 'filed' AND parent_ref IS NOT ?1`)
    .run(s.parentRef, s.provider, s.nativeRef).changes) > 0
}

/** The filed session behind runId, when Orbit only observes it (not continued in Orbit); null otherwise. */
export function observedRecord(db: DatabaseSync, runId: string): ObservedRecord | null {
  const row = stmt(
    db,
    "SELECT last_turn, record_activity_at, imported_through, background_job_list, session_step, waiting_turn_id FROM external_sessions WHERE run_id = ? AND state = 'filed' AND driven_at IS NULL",
  ).get(runId) as
    | { last_turn: string | null; record_activity_at: number | null; imported_through: number | null; background_job_list: string | null; session_step: string | null; waiting_turn_id: string | null }
    | undefined
  return row
    ? {
        lastTurn: row.last_turn,
        recordActivityAt: row.record_activity_at,
        importedThrough: row.imported_through,
        ...(row.waiting_turn_id !== null ? { waitingTurnId: row.waiting_turn_id } : {}),
        jobsText: row.background_job_list,
        stepText: row.session_step,
      }
    : null
}

/** Stores what the watcher read of a filed session's record. No stepText: no step. */
export function setObservedRecord(db: DatabaseSync, runId: string, r: Omit<ObservedRecord, 'stepText'> & { stepText?: string | null }): void {
  stmt(
    db,
    `UPDATE external_sessions SET last_turn = ?1, record_activity_at = ?2, imported_through = ?3, background_job_list = ?4,
      session_step = ?5, ${waitingTurnFields('?7', '?2', '?1')} WHERE run_id = ?6`,
  ).run(r.lastTurn, r.recordActivityAt, r.importedThrough, r.jobsText, r.stepText ?? null, runId, r.waitingTurnId ?? null)
}

/** A session whose background jobs still count: one the watcher keeps their steps fresh for. */
export interface JobsSession {
  id: string
  provider: Provider
  nativeRef: string
  /** The run it is filed as (observed, or driven with no turn running in Orbit); null for a tracked session. */
  runId: string | null
  jobs: BackgroundJob[]
  /** The list as stored (jobsText); null for a Codex session Orbit drives whose children are looked for (jobsSessions). */
  jobsText: string | null
}

/**
 * Tracked sessions, observed filed ones and sessions Orbit drives while it runs no turn on them, whose background jobs
 * still count (liveJobs, then liveBackgroundJobs: their process not known gone, they or their record written lately),
 * at most `limit`, most recently active first. A list past that is never read again until its record is.
 *
 * Also, with no jobs yet, each Codex session Orbit drives whose last turn in Orbit ended within SUBAGENT_QUIET_MS, so
 * the refresh looks for the `thread_spawn` children it left running. Its record is never read between turns, as a
 * Claude session's is (observeOwnRuns): that pass judges continued-elsewhere by Claude's session registry and by
 * answers Orbit never stored, while a Codex thread Orbit drives is loaded on Orbit's own app-server, whose live events
 * are the run's record and which a thread/read on the same server would only race. The children are another matter:
 * they write their own rollouts, which nothing of Orbit's follows, so only they are looked up, as refreshJobs does for
 * every session. Nothing of an Orbit run with no session row (a Codex run Orbit started: trackOrbitSession is Claude's).
 */
export function jobsSessions(db: DatabaseSync, limit: number, now: number): JobsSession[] {
  const rows = stmt(
    db,
    `SELECT id, provider, native_ref, run_id, background_job_list, desktop_running, record_activity_at, driven_at FROM external_sessions es
     WHERE (background_job_list IS NOT NULL
         OR (provider = 'codex' AND driven_at IS NOT NULL AND EXISTS (SELECT 1 FROM runs r WHERE r.id = es.run_id AND r.last_event_at >= ?)))
       AND (state = 'new' OR (state = 'filed' AND EXISTS (SELECT 1 FROM runs r WHERE r.id = es.run_id AND ${recordReadSql('es', 'r')})))
     ORDER BY max(coalesce(record_activity_at, 0), last_activity_at) DESC, id`,
  ).all(now - SUBAGENT_QUIET_MS) as {
    id: string
    provider: Provider
    native_ref: string
    run_id: string | null
    background_job_list: string | null
    desktop_running: number | null
    record_activity_at: number | null
    driven_at: number | null
  }[]
  const out: JobsSession[] = []
  for (const r of rows) {
    if (out.length >= limit) break
    const jobs = liveBackgroundJobs(liveJobs(r.background_job_list, r.desktop_running, r.driven_at !== null), iso(r.record_activity_at), now)
    const looking = r.provider === 'codex' && r.driven_at !== null && r.background_job_list === null
    if (jobs.length || looking) out.push({ id: r.id, provider: r.provider, nativeRef: r.native_ref, runId: r.run_id, jobs, jobsText: r.background_job_list })
  }
  return out
}

/**
 * A session's job list as just read again from `was` (the stored text it was read from; null: none was); return the current
 * filing on success. A list stored meanwhile (its record read again) stands.
 */
export function setJobs(db: DatabaseSync, id: string, was: string | null, text: string | null): { runId: string | null } | undefined {
  const sql = 'UPDATE external_sessions SET background_job_list = ?1 WHERE id = ?2 AND background_job_list IS ?3 AND background_job_list IS NOT ?1'
  return stmt(db, `${sql} RETURNING run_id AS runId`).get(text, id, was) as { runId: string | null } | undefined
}

/**
 * Observed runs (filed, not continued in Orbit), at most `limit`: first those whose listed activity differs from the
 * signature last observed (a resumed old session, or one never read), then the rest; each most recently active first
 * by the later of its record's newest write and its listed activity.
 */
export function observedRunIds(db: DatabaseSync, limit: number): string[] {
  const rows = stmt(
    db,
    `SELECT run_id FROM external_sessions WHERE state = 'filed' AND run_id IS NOT NULL AND driven_at IS NULL
     ORDER BY ${OBSERVE_ORDER}
     LIMIT ?`,
  ).all(limit) as { run_id: string }[]
  return rows.map((r) => r.run_id)
}

/** Records when the filed session behind runId started, keeping the earliest time known. */
export function setSessionStarted(db: DatabaseSync, runId: string, at: number): void {
  stmt(
    db,
    'UPDATE external_sessions SET session_started_at = ? WHERE run_id = ? AND (session_started_at IS NULL OR session_started_at > ?)',
  ).run(at, runId, at)
}

/** Undoes markDriven: Orbit wrote nothing to the session after all, so it is observed again. */
export function unmarkDriven(db: DatabaseSync, runId: string): void {
  stmt(db, 'UPDATE external_sessions SET driven_at = NULL WHERE run_id = ?').run(runId)
}

/** Records that Orbit drives the run's session from now; false when it already did (or the run is no filed session). */
export function markDriven(db: DatabaseSync, runId: string, at: number): boolean {
  // The jobs it showed while observed were checked ended (continueBlock); from here Orbit's own reads refill them. Its
  // step is Orbit's own events' from here.
  return (
    Number(
      stmt(db, "UPDATE external_sessions SET driven_at = ?, background_job_list = NULL, session_step = NULL WHERE run_id = ? AND state = 'filed' AND driven_at IS NULL").run(at, runId)
        .changes,
    ) === 1
  )
}

/** What a provider's app state says of a session that the board uses. */
export type BoardAppState = Pick<AppState, 'desktopSessionId' | 'lastFocusedAt' | 'awaitingPerson' | 'parentRef' | 'hostRunning' | 'spawned'>

/**
 * Records a provider app's view of each of that provider's sessions it has: its own id, whether it waits on Chad
 * since a quit, a focus there as a look (seen_at only moves forward), and the session that started it (a known parent is
 * kept when the app names none). True when any row changed.
 */
export function setAppStates(db: DatabaseSync, provider: Provider, states: Map<string, BoardAppState>, updated?: string[]): boolean {
  const update = stmt(
    db,
    `UPDATE external_sessions
     SET desktop_session_id = ?1, desktop_awaiting = ?2, seen_at = CASE WHEN ?3 IS NULL THEN seen_at ELSE max(coalesce(seen_at, 0), ?3) END,
       parent_ref = coalesce(?6, parent_ref), desktop_running = ?7, agent_started = max(agent_started, ?8)
     WHERE provider = ?5 AND native_ref = ?4
       AND (desktop_session_id IS NOT ?1 OR coalesce(desktop_awaiting, 0) != ?2 OR (?3 IS NOT NULL AND coalesce(seen_at, 0) < ?3)
         OR (?6 IS NOT NULL AND parent_ref IS NOT ?6) OR desktop_running IS NOT ?7 OR agent_started < ?8)`,
  )
  let changed = false
  for (const [nativeRef, s] of states) {
    const running = s.hostRunning == null ? null : s.hostRunning ? 1 : 0
    const spawned = s.spawned || s.parentRef ? 1 : 0
    if (Number(update.run(s.desktopSessionId, s.awaitingPerson ? 1 : 0, s.lastFocusedAt, nativeRef, provider, s.parentRef, running, spawned).changes) > 0) {
      changed = true
      updated?.push(nativeRef)
    }
  }
  return changed
}

/**
 * Records whether a live process holds these Claude sessions now (by native ref), as the registry, an exit check or a
 * fresh probe found it; null: unknown (Orbit's own process takes it over). Returns how many rows changed.
 */
export function setClaudeRunning(db: DatabaseSync, nativeRefs: readonly string[], running: boolean | null): number {
  const update = stmt(db, "UPDATE external_sessions SET desktop_running = ? WHERE provider = 'claude' AND native_ref = ? AND desktop_running IS NOT ?")
  const value = running === null ? null : running ? 1 : 0
  return nativeRefs.reduce((n, ref) => n + Number(update.run(value, ref, value).changes), 0)
}

/** Chad is done with a tracked session (it moves to Previous work unless pinned), or not after all; false when it is not tracked. */
export function setMarkedDone(db: DatabaseSync, id: string, done: boolean, at = Date.now()): boolean {
  return Number(stmt(db, "UPDATE external_sessions SET marked_done_at = ? WHERE id = ? AND state = 'new'").run(done ? at : null, id).changes) === 1
}

// A newer record can arrive between the thread read and its render. Never
// acknowledge that record, or wake the board twice for the same snapshot.
export function markOutsideResultSeen(db: DatabaseSync, id: string, at: number, turnId?: string): boolean {
  return stmt(db, `UPDATE external_sessions SET seen_at = ?
    WHERE id = ? AND state = 'new' AND coalesce(record_activity_at, last_activity_at) = ?
    AND waiting_turn_id IS ? AND (seen_at IS NULL OR seen_at < ?)`).run(at, id, at, turnId ?? null, at).changes === 1
}

/** Chad opened the session from Orbit: he has seen it as it is now. */
export function markSeen(db: DatabaseSync, id: string, at = Date.now()): void {
  stmt(db, 'UPDATE external_sessions SET seen_at = max(coalesce(seen_at, 0), ?) WHERE id = ?').run(at, id)
}

/** A tracked session whose record could not be read: not tried again until its listed activity moves. */
export function setTrackedSignature(db: DatabaseSync, id: string, sig: string | null): void {
  stmt(db, "UPDATE external_sessions SET record_sig = ? WHERE id = ? AND state = 'new'").run(sig, id)
}

// A watcher can list a new session before its run gets the provider id.
// After the takeover this id can no longer be resolved from the provider ref.
const coveredRows = new WeakMap<DatabaseSync, (id: string) => void>()

export function onCoveredRow(db: DatabaseSync, notify: (id: string) => void) {
  coveredRows.set(db, notify)
}

/**
 * Gives the Claude session of a run Orbit started (by its run id, once it has a native ref) its one filed row, driven
 * by Orbit, so the watcher reads its record while Orbit runs no turn on it (observeOwnRuns): its background jobs, and
 * a turn written there by another process. A run already with a row (a fresh start under a new native ref) has that
 * row follow the new session, its old reads cleared. A row still awaiting filing for that session is dropped: it is
 * Orbit's own run's. Nothing for a run of another provider or origin. True when a row was added or moved.
 */
export function trackOrbitSession(db: DatabaseSync, runId: string, now = Date.now()): boolean {
  return transaction(db, () => {
    const run = stmt(db, "SELECT provider, native_ref, folder, title FROM runs WHERE id = ? AND origin = 'orbit' AND provider = 'claude'").get(runId) as
      | { provider: Provider; native_ref: string | null; folder: string | null; title: string | null }
      | undefined
    if (!run?.native_ref) return false
    const removed = stmt(db, "DELETE FROM external_sessions WHERE provider = ? AND native_ref = ? AND state = 'new' RETURNING id")
      .get(run.provider, run.native_ref)
    if (removed) afterCommit(db, () => coveredRows.get(db)?.(String(removed.id)))
    const row = stmt(db, 'SELECT id, native_ref FROM external_sessions WHERE run_id = ? ORDER BY created_at, id LIMIT 1').get(runId) as
      | { id: string; native_ref: string }
      | undefined
    if (row) {
      if (row.native_ref === run.native_ref) return false
      const moved = stmt(
        db,
        `UPDATE OR IGNORE external_sessions SET native_ref = ?, last_turn = NULL, record_activity_at = NULL, imported_through = NULL,
           background_job_list = NULL, session_step = NULL, record_sig = NULL, waiting_turn_id = NULL, desktop_running = NULL, desktop_session_id = NULL, last_activity_at = 0,
           driven_at = coalesce(driven_at, ?)
         WHERE id = ?`,
      ).run(run.native_ref, now, row.id)
      return Number(moved.changes) === 1
    }
    const sql = `INSERT INTO external_sessions (id, provider, native_ref, folder, title, first_message, last_activity_at, state, run_id, driven_at, created_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, 'filed', ?, ?, ?) ON CONFLICT (provider, native_ref) DO NOTHING`
    // Listed activity 0 until its transcript is listed: the first listing moves it, so that read is not skipped.
    return Number(stmt(db, sql).run(randomUUID(), run.provider, run.native_ref, run.folder, run.title ?? '', 0, runId, now, now).changes) === 1
  })
}

/**
 * Joins a run (alias r) to its one session row (alias es): the oldest, should a run ever have two, so a run is never
 * listed twice.
 */
export const RUN_SESSION_JOIN = 'es.id = (SELECT es1.id FROM external_sessions es1 WHERE es1.run_id = r.id ORDER BY es1.created_at, es1.id LIMIT 1)'

/**
 * The one rule for when a run's session record is read, so what it last showed (its jobs) counts: observed (no
 * driver), or driven by Orbit with no turn running in Orbit. recordReadSql is the same rule in SQL.
 */
export const recordRead = (drivenAt: number | null, status: RunStatus): boolean => drivenAt === null || !isActive(status)
const recordReadSql = (es: string, r: string): string =>
  `(${es}.driven_at IS NULL OR ${r}.status NOT IN (${sqlList(ACTIVE_STATUSES)}))`

/** A session Orbit drives and runs no turn on now, whose record the watcher reads (observeOwnRuns). */
export interface OwnRecord {
  lastTurn: string | null
  recordActivityAt: number | null
  jobsText: string | null
  desktopSessionId: string | null
  /** A live process other than Orbit's own children holds it, as the registry was last read. */
  otherHolder: boolean
}

/**
 * Claude runs whose session Orbit drives (filed and driven) and that run no turn in Orbit now, at most `limit`, in
 * OBSERVE_ORDER: the ones observeOwnRuns reads.
 */
export function ownRunIds(db: DatabaseSync, limit: number): string[] {
  const rows = stmt(
    db,
    `SELECT run_id FROM external_sessions es WHERE state = 'filed' AND run_id IS NOT NULL AND driven_at IS NOT NULL AND provider = 'claude'
       AND EXISTS (SELECT 1 FROM runs r WHERE r.id = es.run_id AND r.native_ref IS NOT NULL AND r.status NOT IN (${sqlList(ACTIVE_STATUSES)}))
     ORDER BY ${OBSERVE_ORDER}
     LIMIT ?`,
  ).all(limit) as { run_id: string }[]
  return rows.map((r) => r.run_id)
}

/** What was last read of the record of a session Orbit drives; null when the run's session is not one (observed, or no row). */
export function ownRecord(db: DatabaseSync, runId: string): OwnRecord | null {
  const row = stmt(
    db,
    "SELECT last_turn, record_activity_at, background_job_list, desktop_session_id, desktop_running FROM external_sessions WHERE run_id = ? AND state = 'filed' AND driven_at IS NOT NULL",
  ).get(runId) as
    | { last_turn: string | null; record_activity_at: number | null; background_job_list: string | null; desktop_session_id: string | null; desktop_running: number | null }
    | undefined
  return row
    ? {
        lastTurn: row.last_turn,
        recordActivityAt: row.record_activity_at,
        jobsText: row.background_job_list,
        desktopSessionId: row.desktop_session_id,
        otherHolder: row.desktop_running === 1,
      }
    : null
}

/** Stores what the record of a session Orbit drives showed. */
export function setOwnRecord(db: DatabaseSync, runId: string, r: Omit<OwnRecord, 'desktopSessionId' | 'otherHolder'>): void {
  stmt(db, 'UPDATE external_sessions SET last_turn = ?, record_activity_at = ?, background_job_list = ? WHERE run_id = ? AND driven_at IS NOT NULL').run(
    r.lastTurn,
    r.recordActivityAt,
    r.jobsText,
    runId,
  )
}

/**
 * A session Orbit drove was continued in another process (its record moved on with no turn running in Orbit): Orbit
 * observes it from now, like an outside session, until it continues it again. Turns that ended up to `importedThrough`
 * (Orbit's own) are not imported. A run Orbit started is placed where it was continued last (`where`); a filed outside
 * session keeps where it was started. False when Orbit did not drive it.
 */
export function markContinuedElsewhere(db: DatabaseSync, runId: string, importedThrough: number | null, where: StartedIn): boolean {
  const sql = `UPDATE external_sessions SET driven_at = NULL, imported_through = ?1,
       started_in = CASE WHEN EXISTS (SELECT 1 FROM runs r WHERE r.id = ?3 AND r.origin = 'orbit') THEN ?2 ELSE coalesce(started_in, ?2) END
     WHERE run_id = ?3 AND state = 'filed' AND driven_at IS NOT NULL`
  return Number(stmt(db, sql).run(importedThrough, where, runId).changes) === 1
}

/** Orbit starts a turn on a session it drives: the jobs its record showed between turns are no longer current. */
export function clearDrivenJobs(db: DatabaseSync, runId: string): void {
  stmt(db, 'UPDATE external_sessions SET background_job_list = NULL WHERE run_id = ? AND driven_at IS NOT NULL AND background_job_list IS NOT NULL').run(runId)
}

/**
 * The first registry read of a launch: every Claude session it does not show held is known gone (its jobs died with
 * its process), whatever an earlier launch stored (one that counted Orbit's own children as holders included). A session
 * Orbit drives ignores the reading for its jobs (liveJobs). Returns how many rows changed.
 */
export function claudeHeldOnly(db: DatabaseSync, held: ReadonlySet<string>, gone?: string[]): number {
  const sql = `UPDATE external_sessions SET desktop_running = 0
     WHERE provider = 'claude' AND native_ref NOT IN (SELECT value FROM json_each(?)) AND desktop_running IS NOT 0`
  const rows = transaction(db, () => stmt(db, `${sql} RETURNING native_ref`).all(JSON.stringify([...held])))
  for (const row of rows) gone?.push(String(row.native_ref))
  return rows.length
}
