import type { DatabaseSync } from 'node:sqlite'
import { ACTIVE_STATUSES, OUTSIDE_STALE_AFTER_MS } from '../../shared/status'
import type { Provider } from '../../shared/types'
import { sqlList, stmt, transaction } from './db'

/**
 * Agent time from the two places Orbit sees turns: its own runs' events, and the agent_turns ledger of outside
 * sessions' turns read from their records. Every time is epoch ms; a sum adds parallel turns up and counts only the
 * part of each turn inside the range asked about.
 */

/** One turn of an outside session as its record shows it; endedAt null while it runs. */
export interface OutsideTurn {
  startedAt: number
  endedAt: number | null
  /** The provider's identity for the turn (ProviderHistoryTurn.turnId), which a fork's copy of it shares; null or absent when unknown. */
  turnKey?: string | null
}

/**
 * Records an outside session's turns, each keyed by its start and its identity ('' for none): a turn read again keeps one
 * row and takes the new end (a row whose end did not change is not written).
 */
export function upsertOutsideTurns(db: DatabaseSync, provider: Provider, nativeRef: string, turns: OutsideTurn[]): void {
  const sql = `INSERT INTO agent_turns (provider, native_ref, started_at, ended_at, turn_key) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (provider, native_ref, started_at, turn_key) DO UPDATE SET ended_at = excluded.ended_at
     WHERE agent_turns.ended_at IS NOT excluded.ended_at`
  transaction(db, () => {
    for (const t of turns) stmt(db, sql).run(provider, nativeRef, t.startedAt, t.endedAt, t.turnKey ?? '')
  })
}

/** Notes that an outside session's turns were read at its `activity` (epoch ms), so sessionsToScan skips it until that moves. */
export function markTurnsRead(db: DatabaseSync, provider: Provider, nativeRef: string, activity: number): void {
  const sql = `INSERT INTO agent_turn_reads (provider, native_ref, activity) VALUES (?, ?, ?)
     ON CONFLICT (provider, native_ref) DO UPDATE SET activity = excluded.activity`
  stmt(db, sql).run(provider, nativeRef, activity)
}

/**
 * The newest activity (epoch ms) of the listed session `es` (an external_sessions row): its record's last write as the
 * watcher read it, or its listing's, whichever is later.
 */
const SESSION_ACTIVITY = (es: string) => `max(coalesce(${es}.record_activity_at, 0), ${es}.last_activity_at)`

/**
 * The last known activity (epoch ms) of the session of the ledger turn `t`: the newer of the activity its turns were last
 * read at (markTurnsRead) and its listing's (SESSION_ACTIVITY), else the turn's own start when neither is known (a
 * session whose listing went before it was ever read).
 */
const LAST_ACTIVITY = `max(
  coalesce((SELECT r.activity FROM agent_turn_reads r WHERE r.provider = t.provider AND r.native_ref = t.native_ref), 0),
  coalesce((SELECT ${SESSION_ACTIVITY('es')} FROM external_sessions es WHERE es.provider = t.provider AND es.native_ref = t.native_ref), 0),
  t.started_at)`

/**
 * Whether a live process holds the session of the ledger turn `t` (external_sessions.desktop_running: 1 held, 0 gone,
 * null unknown); null when the session is not listed.
 */
const PROCESS_RUNNING = `(SELECT es.desktop_running FROM external_sessions es WHERE es.provider = t.provider AND es.native_ref = t.native_ref)`

/**
 * Drops what the ledger no longer needs before `horizon` (epoch ms): turns that ended before it, open turns whose session
 * was last active before it (LAST_ACTIVITY: however long one still runs, it no longer reaches the week) unless a live
 * process holds it (PROCESS_RUNNING: turnEnd counts that one to now), and the read marks of sessions last active before
 * it (sessionsToScan lists none of them again).
 */
export function pruneAgentTurns(db: DatabaseSync, horizon: number): void {
  stmt(db, `DELETE FROM agent_turns AS t WHERE coalesce(t.ended_at, ${LAST_ACTIVITY}) < ? AND (t.ended_at IS NOT NULL OR ${PROCESS_RUNNING} IS NOT 1)`).run(
    horizon,
  )
  stmt(db, 'DELETE FROM agent_turn_reads WHERE activity < ?').run(horizon)
}

const ACTIVE = sqlList(ACTIVE_STATUSES)

/**
 * The seq of the run's first event of `type` after the turn.started `st` (one seek on idx_events_run_type), or null.
 * A turn's boundary is the earliest of its run's next turn.started, turn.completed and run.failed: three seeks that
 * each stop at their first row, where one query over the three types cannot (it sorts or walks the later events).
 */
const nextSeq = (type: string) =>
  `(SELECT n.seq FROM events n WHERE n.run_id = st.run_id AND n.type = '${type}' AND n.seq > st.seq ORDER BY n.seq LIMIT 1)`
const BOUND_SEQ = `(SELECT min(v.column1) FROM (VALUES ${['turn.started', 'turn.completed', 'run.failed'].map((t) => `(${nextSeq(t)})`).join(', ')}) v)`

/**
 * When the event `e` says its turn's work happened, as one rule: a turn's time comes only from provider output Orbit saw
 * live, at the time the provider gives. That is the provider's completion time its payload carries (`completedAt`, ISO,
 * on a turn end a reattach replayed at launch for a turn that finished while Orbit was closed); else null for an event
 * stored at launch from what happened while Orbit was closed (`replayed`: a keeper's buffered lines, an older keeper
 * generation's output, answers imported from a record), since when Orbit stored it says nothing of when it happened;
 * else when Orbit stored it.
 */
const workAt = (e: string) =>
  `coalesce(CAST(unixepoch(json_extract(${e}.payload, '$.completedAt'), 'subsec') * 1000 AS INTEGER), CASE WHEN json_extract(${e}.payload, '$.replayed') IS NULL THEN ${e}.at END)`

/**
 * When the turn.started `s` says its turn began, by the same rule as workAt: the provider's start time its payload
 * carries (`startedAt`, ISO, on a start a reattach replayed at launch for a turn that began while Orbit was closed), else
 * when Orbit stored it. A replayed start with no time of its own starts at its storing: only what Orbit saw from then on
 * counts, and the time before it, unknown, never does.
 */
const startAt = (s: string) => `coalesce(CAST(unixepoch(json_extract(${s}.payload, '$.startedAt'), 'subsec') * 1000 AS INTEGER), ${s}.at)`

/**
 * SQL true when the event `l` is a sign of its turn's own work: a tool call, a subagent's file write, an assistant
 * message, or a request opened or closed. Nothing else is (a user message, the takeover marker Orbit writes before its next turn, the notes a launch
 * writes on a run it settles from its record).
 */
const isWork = (l: string) =>
  `(${l}.type IN ('tool.started', 'files.written', 'request.opened', 'request.closed') OR (${l}.type = 'message' AND json_extract(${l}.payload, '$.role') = 'assistant'))`

/**
 * Time Orbit's runs spent in turns between `from` and `to`. A turn.started (starting at startAt) ends at its run's next
 * turn.completed or run.failed when one comes first and has a time (workAt). With no later boundary on a run still
 * active, it runs until `now`. Otherwise (the next turn.started came first, the run is no longer active, or its end has
 * no time) it ends at its last work (isWork) after it, before that boundary, that has a time, and counts nothing when it
 * has none. Only runs heard from since `from` (or still active) are read, and of each only the turn starts from its last
 * one that began before `from`: every earlier turn ended by the next start, before `from`. So the cost follows the week, not
 * the whole history.
 */
export function drivenTurnMs(db: DatabaseSync, from: number, to: number, now: number): number {
  const sql = `WITH starts AS (
      SELECT s.run_id, s.seq, ${startAt('s')} AS started_at, r.status IN (${ACTIVE}) AS active
      -- CROSS JOIN keeps the runs outer, so only the turn starts of the runs read are sought (idx_events_turn_work_start),
      -- from the run's last one that began before ?1 (one seek on the same index).
      FROM runs r CROSS JOIN events s ON s.run_id = r.id AND s.type = 'turn.started' AND ${startAt('s')} < ?2
        AND ${startAt('s')} >= coalesce((SELECT ${startAt('p')} FROM events p WHERE p.run_id = r.id AND p.type = 'turn.started'
          AND ${startAt('p')} < ?1 ORDER BY ${startAt('p')} DESC LIMIT 1), ?1)
      WHERE r.status IN (${ACTIVE}) OR r.last_event_at >= ?1 OR r.ended_at >= ?1
    ),
    -- Materialized so each turn's boundary is looked up once, not again for every use of bound_seq below.
    bounded AS MATERIALIZED (
      SELECT st.*, ${BOUND_SEQ} AS bound_seq FROM starts st
    ),
    spans AS (
      SELECT b.started_at, coalesce(
          CASE WHEN bound.type IN ('turn.completed', 'run.failed') THEN ${workAt('bound')} END,
          CASE WHEN b.bound_seq IS NULL AND b.active THEN ?3 END,
          (SELECT ${workAt('l')} AS work_at FROM events l
           WHERE l.run_id = b.run_id AND l.seq > b.seq AND (b.bound_seq IS NULL OR l.seq < b.bound_seq) AND ${isWork('l')} AND work_at IS NOT NULL
           ORDER BY l.seq DESC LIMIT 1),
          b.started_at) AS ended_at
      FROM bounded b LEFT JOIN events bound ON bound.run_id = b.run_id AND bound.seq = b.bound_seq
    )
    SELECT coalesce(sum(max(0, min(ended_at, ?2) - max(started_at, ?1))), 0) AS ms FROM spans`
  return Number((stmt(db, sql).get(from, to, now) as { ms: number }).ms)
}

/**
 * How far before an outside turn's recorded start a turn Orbit drove may start and still be that turn: Codex records
 * whole seconds, so its turn can read as started up to a second before Orbit's turn.started.
 */
const DRIVEN_SLACK_MS = 1000

/**
 * Where the ledger turn ends, given its recorded end `ended`, its session's last known activity `activity` (LAST_ACTIVITY),
 * the process signal `running` (PROCESS_RUNNING), now as `now` and OUTSIDE_STALE_AFTER_MS as `staleMs`: its recorded end;
 * else, open, by turnLive's rule, so the hours count a turn while the board shows it live (Working, or waiting on Chad
 * mid-turn, which drivenTurnMs counts for Orbit's own runs too): now while a live
 * process holds its session, its last activity once that process is known gone, and with no signal (Codex, or a session
 * no longer listed) now while that activity is fresh and the activity once it is OUTSIDE_STALE_AFTER_MS old. The signal
 * cannot hold a turn open forever: every launch's first registry read marks each session it does not show held gone
 * (claudeHeldOnly), and while Orbit runs each holder's pid is checked (ClaudeLiveness). A row whose listing went (an
 * archive or dismissal, or the record is gone) has no signal, so an open one never counts to now past the freshness rule.
 */
const turnEnd = (ended: string, activity: string, running: string, now: string, staleMs: string) =>
  `coalesce(${ended}, CASE WHEN coalesce(${running} = 1, ${now} - ${activity} < ${staleMs}) THEN ${now} ELSE ${activity} END)`

/**
 * Time outside sessions spent in turns between `from` and `to`, from the ledger; a turn still open runs until `now` while
 * it is live by turnLive's rule, and otherwise to its last known activity (turnEnd), and never past the start of the next turn
 * of its session: a row read open whose prompt then fell out of Claude's read window is never closed by a later read,
 * which no longer lists it. A turn Orbit drove is counted from Orbit's
 * events, so a ledger turn is left out when a turn.started of its session's run (the run its listing is filed as, or a
 * run Orbit started on it) falls within it: from DRIVEN_SLACK_MS before its start to its end (now while open). Turns
 * the session ran elsewhere before Orbit took it over, or after Orbit handed it back, count. A fork copies its parent's
 * earlier turns under its own ref, each with the provider's identity for it (turn_key), so the copies of a turn are
 * counted once, and all left out when Orbit drove any of them. A turn with no identity is never merged with another:
 * unrelated sessions' turns can share their times (Codex records whole seconds).
 */
export function outsideTurnMs(db: DatabaseSync, from: number, to: number, now: number): number {
  // Materialized so each open turn's LAST_ACTIVITY is worked out once, not again for each use in turnEnd.
  const sql = `WITH copies AS MATERIALIZED (
      SELECT t.provider, CASE WHEN t.turn_key = '' THEN 'r:' || t.rowid ELSE 'k:' || t.turn_key END AS ident, t.started_at, t.ended_at,
        CASE WHEN t.ended_at IS NULL THEN ${LAST_ACTIVITY} END AS activity,
        CASE WHEN t.ended_at IS NULL THEN ${PROCESS_RUNNING} END AS running,
        CASE WHEN t.ended_at IS NULL THEN (SELECT min(n.started_at) FROM agent_turns n
          WHERE n.provider = t.provider AND n.native_ref = t.native_ref AND n.started_at > t.started_at) END AS next_start,
        EXISTS (SELECT 1 FROM events d
          WHERE d.type = 'turn.started' AND ${startAt('d')} BETWEEN t.started_at - ?4 AND coalesce(t.ended_at, ?3)
            AND d.run_id IN (SELECT es.run_id FROM external_sessions es WHERE es.provider = t.provider AND es.native_ref = t.native_ref
              UNION ALL SELECT o.id FROM runs o WHERE o.provider = t.provider AND o.native_ref = t.native_ref)) AS driven
      FROM agent_turns t
      WHERE t.started_at < ?2 AND (t.ended_at IS NULL OR t.ended_at > ?1)
    ),
    ends AS (
      SELECT provider, ident, started_at, driven, next_start, ${turnEnd('ended_at', 'activity', 'running', '?3', '?5')} AS ended_at FROM copies
    ),
    turns AS (
      SELECT min(started_at) AS started_at, max(CASE WHEN next_start < ended_at THEN next_start ELSE ended_at END) AS ended_at FROM ends
      GROUP BY provider, ident
      HAVING max(driven) = 0
    )
    SELECT coalesce(sum(max(0, min(ended_at, ?2) - max(started_at, ?1))), 0) AS ms FROM turns`
  return Number((stmt(db, sql).get(from, to, now, DRIVEN_SLACK_MS, OUTSIDE_STALE_AFTER_MS) as { ms: number }).ms)
}

/** An outside session whose record the hours scan reads, with its newest known activity (epoch ms). */
export interface SessionToScan {
  provider: Provider
  nativeRef: string
  activity: number
}

/**
 * The Claude and Codex sessions whose turns may have changed: their newest activity is at or after `horizon` and past the
 * activity their turns were last read at (markTurnsRead), or they were never read. A session's activity is the newest of
 * its listing's (SESSION_ACTIVITY) and the last event of each run Orbit has on it: the watcher lists no session Orbit
 * runs, so one Orbit started and Chad continued in a terminal (`claude --resume`) is known to have moved only by the
 * answers imported into its run as events. Activity recorded late is still past the mark, so it is read whenever it
 * lands. An open turn alone is no reason to read again: whether it counts to now follows its process, else its session's
 * activity (turnEnd). outsideTurnMs leaves out the turns Orbit drove. A session with an active run (the one its listing is filed
 * as, or one Orbit has on it) is skipped: Orbit's events count that turn, and its read mark is left as it is, so it is
 * read once the run goes idle.
 */
export function sessionsToScan(db: DatabaseSync, horizon: number): SessionToScan[] {
  const sql = `WITH s AS (
      SELECT provider, native_ref, max(activity) AS activity FROM (
        SELECT es.provider, es.native_ref, ${SESSION_ACTIVITY('es')} AS activity
        FROM external_sessions es WHERE es.provider IN ('claude', 'codex')
        UNION ALL
        SELECT o.provider, o.native_ref, o.last_event_at FROM runs o
        WHERE o.provider IN ('claude', 'codex') AND o.native_ref IS NOT NULL AND o.last_event_at >= ?1
      ) GROUP BY provider, native_ref
    )
    SELECT s.provider, s.native_ref AS nativeRef, s.activity
    FROM s LEFT JOIN agent_turn_reads r ON r.provider = s.provider AND r.native_ref = s.native_ref
    WHERE s.activity >= ?1 AND (r.activity IS NULL OR s.activity > r.activity)
      AND NOT EXISTS (SELECT 1 FROM external_sessions es JOIN runs o ON o.id = es.run_id
        WHERE es.provider = s.provider AND es.native_ref = s.native_ref AND o.status IN (${ACTIVE}))
      AND NOT EXISTS (SELECT 1 FROM runs o WHERE o.provider = s.provider AND o.native_ref = s.native_ref AND o.status IN (${ACTIVE}))`
  return stmt(db, sql).all(horizon) as unknown as SessionToScan[]
}
