import type { DatabaseSync } from 'node:sqlite'
import { ACTIVE_STATUSES, OUTSIDE_STALE_AFTER_MS } from '../../shared/status'
import type { Provider } from '../../shared/types'
import { sqlList, stmt, transaction } from './db'

/**
 * Agent time from the two places Orbit sees turns: its own runs' events, and the agent_turns ledger of outside
 * sessions' turns read from their records. Every time is epoch ms; a sum adds parallel turns up and counts only the
 * part of each turn inside the range asked about.
 */

/** One block of an outside session's background work (hours.ts backgroundBlocks), from start to end. */
export interface BackgroundBlock {
  /** Its earliest span's identity (BackgroundSpan.id), which a fork's copy of it shares. */
  key: string
  startedAt: number
  endedAt: number
}

/** SQL for the ISO time `iso` (an expression) as epoch ms, null when it is null or no time. */
const isoMs = (iso: string) => `CAST(unixepoch(${iso}, 'subsec') * 1000 AS INTEGER)`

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

/**
 * Records an outside session's background blocks. The rows a block overlaps or touches are that work as an earlier read
 * saw it, so they give way to one row: from the earliest start and to the latest end any of them knew (a span read
 * before may have left the record's read window since), named by the block that starts there. A block read again
 * unchanged writes nothing.
 */
export function upsertBackground(db: DatabaseSync, provider: Provider, nativeRef: string, blocks: BackgroundBlock[]): void {
  const overlap = 'provider = ? AND native_ref = ? AND started_at <= ? AND ended_at >= ?'
  transaction(db, () => {
    for (const b of blocks) {
      const rows = stmt(db, `SELECT started_at, ended_at, block_key FROM agent_background WHERE ${overlap} ORDER BY started_at`)
        .all(provider, nativeRef, b.endedAt, b.startedAt) as { started_at: number; ended_at: number; block_key: string }[]
      const first = rows[0]
      const [startedAt, key] = first && first.started_at < b.startedAt ? [first.started_at, first.block_key] : [b.startedAt, b.key]
      const endedAt = Math.max(b.endedAt, ...rows.map((r) => r.ended_at))
      if (rows.length === 1 && first!.started_at === startedAt && first!.ended_at === endedAt && first!.block_key === key) continue
      stmt(db, `DELETE FROM agent_background WHERE ${overlap}`).run(provider, nativeRef, b.endedAt, b.startedAt)
      stmt(db, 'INSERT INTO agent_background (provider, native_ref, started_at, ended_at, block_key) VALUES (?, ?, ?, ?, ?)').run(
        provider, nativeRef, startedAt, endedAt, key,
      )
    }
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
 * Drops what the ledger no longer needs before `horizon` (epoch ms): turns and background blocks that ended before it,
 * open turns whose session was last active before it (LAST_ACTIVITY: however long one still runs, it no longer reaches
 * the week) unless a live process holds it (PROCESS_RUNNING: turnEnd counts that one to now), and the read marks of
 * sessions last active before it (sessionsToScan lists none of them again).
 */
export function pruneAgentTurns(db: DatabaseSync, horizon: number): void {
  stmt(db, `DELETE FROM agent_turns AS t WHERE coalesce(t.ended_at, ${LAST_ACTIVITY}) < ? AND (t.ended_at IS NOT NULL OR ${PROCESS_RUNNING} IS NOT 1)`).run(
    horizon,
  )
  stmt(db, 'DELETE FROM agent_background WHERE ended_at < ?').run(horizon)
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
  `coalesce(${isoMs(`json_extract(${e}.payload, '$.completedAt')`)}, CASE WHEN json_extract(${e}.payload, '$.replayed') IS NULL THEN ${e}.at END)`

/**
 * When the turn.started `s` says its turn began, by the same rule as workAt: the provider's start time its payload
 * carries (`startedAt`, ISO, on a start a reattach replayed at launch for a turn that began while Orbit was closed), else
 * when Orbit stored it. A replayed start with no time of its own starts at its storing: only what Orbit saw from then on
 * counts, and the time before it, unknown, never does.
 */
const startAt = (s: string) => `coalesce(${isoMs(`json_extract(${s}.payload, '$.startedAt')`)}, ${s}.at)`

/**
 * SQL true when the event `l` is a sign of its turn's own work: a tool call, a subagent's file write, a thought, an assistant
 * message, or a request opened or closed. Nothing else is (a user message, the takeover marker Orbit writes before its next turn, the notes a launch
 * writes on a run it settles from its record).
 */
const isWork = (l: string) =>
  `(${l}.type IN ('tool.started', 'files.written', 'thought', 'request.opened', 'request.closed') OR (${l}.type = 'message' AND json_extract(${l}.payload, '$.role') = 'assistant'))`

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
 * Time outside sessions spent working between `from` and `to`, from the ledger: in turns, and in background work outside
 * them. A turn still open runs until `now` while it is live by turnLive's rule, and otherwise to its last known activity
 * (turnEnd), and never past the start of the next turn of its session: a row read open whose prompt then fell out of Claude's read window is never closed by a later read,
 * which no longer lists it. A turn Orbit drove is counted from Orbit's
 * events, so a ledger turn is left out when a turn.started of its session's run (the run its listing is filed as, or a
 * run Orbit started on it) falls within it: from DRIVEN_SLACK_MS before its start to its end (now while open). Turns
 * the session ran elsewhere before Orbit took it over, or after Orbit handed it back, count. A fork copies its parent's
 * earlier turns under its own ref, each with the provider's identity for it (turn_key), so the copies of a turn are
 * counted once, and all left out when Orbit drove any of them. A turn with no identity is never merged with another:
 * unrelated sessions' turns can share their times (Codex records whole seconds).
 *
 * A background block (agent_background) counts where it falls outside its own session's turns, Orbit's included (their
 * ledger rows, each to where it ends as above), so a session counts once while it works, however many jobs run in it,
 * and sessions working side by side add up. Orbit's events never count background work, so a block is never left out
 * as driven. The copies of a block in a fork (one block_key) count once, as the least of any of them: a fork copies a job
 * its parent started but never sees it end, so its copy can only run on past the parent's.
 */
export function outsideTurnMs(db: DatabaseSync, from: number, to: number, now: number): number {
  // Materialized so each open turn's LAST_ACTIVITY is worked out once, not again for each use in turnEnd.
  const sql = `WITH copies AS MATERIALIZED (
      SELECT t.provider, t.native_ref, CASE WHEN t.turn_key = '' THEN 'r:' || t.rowid ELSE 'k:' || t.turn_key END AS ident, t.started_at, t.ended_at,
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
      SELECT provider, native_ref, ident, started_at, driven, next_start, ${turnEnd('ended_at', 'activity', 'running', '?3', '?5')} AS ended_at FROM copies
    ),
    -- Materialized: each background block below reads its session's rows of it.
    clipped AS MATERIALIZED (
      SELECT provider, native_ref, ident, started_at, driven, CASE WHEN next_start < ended_at THEN next_start ELSE ended_at END AS ended_at FROM ends
    ),
    turns AS (
      SELECT min(started_at) AS started_at, max(ended_at) AS ended_at FROM clipped
      GROUP BY provider, ident
      HAVING max(driven) = 0
    ),
    background AS (
      SELECT min(max(0, min(b.ended_at, ?2) - max(b.started_at, ?1) - coalesce((
          SELECT sum(max(0, min(b.ended_at, c.ended_at, ?2) - max(b.started_at, c.started_at, ?1))) FROM clipped c
          WHERE c.provider = b.provider AND c.native_ref = b.native_ref), 0))) AS ms
      FROM agent_background b
      WHERE b.started_at < ?2 AND b.ended_at > ?1
      GROUP BY b.provider, b.block_key
    )
    SELECT coalesce((SELECT sum(max(0, min(ended_at, ?2) - max(started_at, ?1))) FROM turns), 0)
      + coalesce((SELECT sum(ms) FROM background), 0) AS ms`
  return Number((stmt(db, sql).get(from, to, now, DRIVEN_SLACK_MS, OUTSIDE_STALE_AFTER_MS) as { ms: number }).ms)
}

/**
 * The newest step (epoch ms) of the background jobs the listed session `es` was last seen running (background_job_list),
 * which the watcher reads again while they run; null when none shows one, when the list does not read as one, or once
 * its process is gone (PROCESS_GONE: liveJobs' rule, the jobs died with it). A session whose record stays quiet while its
 * jobs work (a Codex sub-agent writes its own rollout) is read again as they move, so its background blocks keep up.
 */
const JOBS_ACTIVITY = (es: string) =>
  `CASE WHEN ${PROCESS_GONE(es)} OR NOT json_valid(${es}.background_job_list) THEN NULL
    WHEN json_type(${es}.background_job_list) = 'array'
    THEN (SELECT max(${isoMs(`json_extract(j.value, '$.activity.at')`)}) FROM json_each(${es}.background_job_list) j) END`

/**
 * Whether the listed session `es`'s desktop process is known gone (liveJobs' "process gone means no jobs" rule): never
 * for a session Orbit drives, whose jobs run in Orbit's own process.
 */
const PROCESS_GONE = (es: string) => `(coalesce(${es}.desktop_running, 1) = 0 AND ${es}.driven_at IS NULL)`

/** An outside session whose record the hours scan reads. */
export interface SessionToScan {
  provider: Provider
  nativeRef: string
  /** Its newest known activity (epoch ms): its listing's and its runs', which the ledger's turns are read against. */
  activity: number
  /** What its read is marked at (markTurnsRead): that activity, or its running jobs' newest step when later. */
  mark: number
  /** Its desktop process is known gone (PROCESS_GONE): the background jobs its record shows still running died with it. */
  processGone: boolean
}

/**
 * The Claude and Codex sessions whose turns may have changed: their newest activity is at or after `horizon` and past the
 * activity their turns were last read at (markTurnsRead), or they were never read. A session's activity is the newest of
 * its listing's (SESSION_ACTIVITY) and the last event of each run Orbit has on it, and it is due again, and marked read
 * (`mark`), by that or its running jobs' newest step (JOBS_ACTIVITY) when later: the record is read against its own
 * activity, never stretched to a job's. (A mark past it feeds LAST_ACTIVITY too, which an open turn alone uses: that
 * session's jobs are working while it runs.) The watcher lists no session Orbit runs, so one Orbit started and Chad continued in a terminal (`claude --resume`) is known to have moved only by the
 * answers imported into its run as events. Activity recorded late is still past the mark, so it is read whenever it
 * lands. An open turn alone is no reason to read again: whether it counts to now follows its process, else its session's
 * activity (turnEnd). outsideTurnMs leaves out the turns Orbit drove. A session with an active run (the one its listing is filed
 * as, or one Orbit has on it) is skipped: Orbit's events count that turn, and its read mark is left as it is, so it is
 * read once the run goes idle.
 */
export function sessionsToScan(db: DatabaseSync, horizon: number): SessionToScan[] {
  const sql = `WITH s AS (
      SELECT provider, native_ref, max(activity) AS activity, max(max(activity), max(jobs)) AS mark, max(gone) AS gone FROM (
        SELECT es.provider, es.native_ref, ${SESSION_ACTIVITY('es')} AS activity, coalesce(${JOBS_ACTIVITY('es')}, 0) AS jobs,
          ${PROCESS_GONE('es')} AS gone
        FROM external_sessions es WHERE es.provider IN ('claude', 'codex')
        UNION ALL
        SELECT o.provider, o.native_ref, o.last_event_at, 0, 0 FROM runs o
        WHERE o.provider IN ('claude', 'codex') AND o.native_ref IS NOT NULL AND o.last_event_at >= ?1
      ) GROUP BY provider, native_ref
    )
    SELECT s.provider, s.native_ref AS nativeRef, s.activity, s.mark, s.gone
    FROM s LEFT JOIN agent_turn_reads r ON r.provider = s.provider AND r.native_ref = s.native_ref
    WHERE s.mark >= ?1 AND (r.activity IS NULL OR s.mark > r.activity)
      AND NOT EXISTS (SELECT 1 FROM external_sessions es JOIN runs o ON o.id = es.run_id
        WHERE es.provider = s.provider AND es.native_ref = s.native_ref AND o.status IN (${ACTIVE}))
      AND NOT EXISTS (SELECT 1 FROM runs o WHERE o.provider = s.provider AND o.native_ref = s.native_ref AND o.status IN (${ACTIVE}))`
  const rows = stmt(db, sql).all(horizon) as unknown as (Omit<SessionToScan, 'processGone'> & { gone: number })[]
  return rows.map(({ gone, ...s }) => ({ ...s, processGone: gone === 1 }))
}
