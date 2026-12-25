import type { DatabaseSync } from 'node:sqlite'
import { sessionCardKey } from '../../shared/board'
import type { WorkPause } from '../providers/types'
import { ACTIVE_STATUSES, OUTSIDE_STALE_AFTER_MS } from '../../shared/status'
import type { Provider } from '../../shared/types'
import { groupBy, sqlList, stmt, transaction } from './sqlite'

interface Timing {
  worker?: string
  pauses?: WorkPause[]
  cutoff?: number
  last?: number
  partial?: boolean
}

export interface BackgroundBlock {
  timing?: Timing
  key: string
  startedAt: number
  endedAt: number
}

/** SQL for the ISO time `iso` (an expression) as epoch ms, null when it is null or no time. */
const isoMs = (iso: string) => `CAST(unixepoch(${iso}, 'subsec') * 1000 AS INTEGER)`

/** One turn of an outside session as its record shows it; endedAt null while it runs. */
export interface OutsideTurn {
  timing?: Timing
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
  const sql = `INSERT INTO agent_turns (provider, native_ref, started_at, ended_at, turn_key, timing) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (provider, native_ref, started_at, turn_key) DO UPDATE SET ended_at = excluded.ended_at, timing = excluded.timing
     WHERE agent_turns.ended_at IS NOT excluded.ended_at OR agent_turns.timing IS NOT excluded.timing`
  transaction(db, () => {
    for (const t of turns) stmt(db, sql).run(provider, nativeRef, t.startedAt, t.endedAt, t.turnKey ?? '', t.timing ? JSON.stringify(t.timing) : null)
  })
}

export function upsertBackground(db: DatabaseSync, provider: Provider, nativeRef: string, blocks: BackgroundBlock[]): void {
  const insert = stmt(db, `INSERT INTO agent_background (provider,native_ref,started_at,ended_at,block_key,timing)
    VALUES (?,?,?,?,?,?) ON CONFLICT(provider,native_ref,block_key) DO UPDATE SET
    ended_at=excluded.ended_at, timing=excluded.timing
    WHERE agent_background.ended_at IS NOT excluded.ended_at OR agent_background.timing IS NOT excluded.timing`)
  for (const b of blocks) insert.run(provider, nativeRef, b.startedAt, b.endedAt, b.key, b.timing ? JSON.stringify(b.timing) : null)
}

/** Notes that an outside session's turns were read at its `activity` (epoch ms), and how far back the read reached. */
export function markTurnsRead(db: DatabaseSync, provider: Provider, nativeRef: string, activity: number, partial = false, since = 0, recordActivity = activity): void {
  const sql = `INSERT INTO agent_turn_reads (provider, native_ref, activity, partial, read_since, record_activity_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (provider, native_ref) DO UPDATE SET activity = excluded.activity, partial = excluded.partial,
       read_since = excluded.read_since, record_activity_at = excluded.record_activity_at`
  stmt(db, sql).run(provider, nativeRef, activity, Number(partial), since, recordActivity)
}

/**
 * The newest activity (epoch ms) of the listed session `es` (an external_sessions row): its record's last write as the
 * watcher read it, or its listing's, whichever is later.
 */
const SESSION_ACTIVITY = (prefix = '') => `max(coalesce(${prefix}record_activity_at, 0), ${prefix}last_activity_at)`

/**
 * The last known activity (epoch ms) of the session of the ledger turn `t`: the newer of the activity its turns were last
 * read at (markTurnsRead) and its listing's (SESSION_ACTIVITY), else the turn's own start when neither is known (a
 * session whose listing went before it was ever read).
 */
const LAST_ACTIVITY = `max(
  coalesce((SELECT coalesce(r.record_activity_at, r.activity) FROM agent_turn_reads r WHERE r.provider = t.provider AND r.native_ref = t.native_ref), 0),
  coalesce((SELECT ${SESSION_ACTIVITY('es.')} FROM external_sessions es WHERE es.provider = t.provider AND es.native_ref = t.native_ref), 0),
  t.started_at)`

/**
 * Whether a live process holds the session of the ledger turn `t` (external_sessions.desktop_running: 1 held, 0 gone,
 * null unknown); null when the session is not listed.
 */
const PROCESS_RUNNING = `(SELECT es.desktop_running FROM external_sessions es WHERE es.provider = t.provider AND es.native_ref = t.native_ref)`

/**
 * Drops what the ledger no longer needs before `horizon` (epoch ms): turns and background blocks that ended before it,
 * open turns whose session was last active before it (LAST_ACTIVITY: however long one still runs, it no longer reaches
 * the week) unless a live process holds it (PROCESS_RUNNING), and the read marks of
 * sessions last active before it (sessionsToScan lists none of them again).
 */
export function pruneAgentTurns(db: DatabaseSync, horizon: number): void {
  stmt(db, `DELETE FROM agent_turns AS t WHERE coalesce(t.ended_at, ${LAST_ACTIVITY}) < ? AND (t.ended_at IS NOT NULL OR ${PROCESS_RUNNING} IS NOT 1)`).run(
    horizon,
  )
  // An outstanding approval or side-session wait can still cover the start of the older period.
  stmt(db, `DELETE FROM agent_waits WHERE ended_at < ?1 OR
    (ended_at IS NULL AND source LIKE 'ended:%' AND started_at < ?1)`).run(horizon)
  stmt(db, 'DELETE FROM agent_background WHERE ended_at < ?').run(horizon)
  stmt(db, 'DELETE FROM agent_turn_reads WHERE activity < ?').run(horizon)
}

const ACTIVE = sqlList(ACTIVE_STATUSES)

/**
 * The seq of the run's first event of `type` after the turn.started `st` (one seek on idx_events_run_type), or null.
 * Repeated starts with the same provider id cannot end the turn or split an open request.
 * Its boundary is the earliest different turn, completion or failure: three seeks that
 * each stop at their first row, where one query over the three types cannot (it sorts or walks the later events).
 */
const nextSeq = (type: string) =>
  `(SELECT n.seq FROM events n WHERE n.run_id = st.run_id AND n.type = '${type}' AND n.seq > st.seq
    ${type === 'turn.started' ? "AND (st.turnId IS NULL OR json_extract(n.payload,'$.turnId') IS NOT st.turnId)" : ''}
    ORDER BY n.seq LIMIT 1)`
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

interface Observation {
  worker: string
  start: number
  end: number
  key: string | null
  pauses: WorkPause[]
}

// A source can have multiple requests outstanding. Record the first open and last close.
// Accounting must never interfere with answering an approval or unblocking a caller.
export function recordWait(db: DatabaseSync, worker: string, source: 'approval' | 'side', waiting: boolean, now = Date.now()): void {
  try {
    if (waiting) {
      stmt(db, `INSERT OR IGNORE INTO agent_waits(worker,source,started_at)
        SELECT ?1,?2,?3 WHERE NOT EXISTS (SELECT 1 FROM agent_waits WHERE worker=?1 AND source=?2 AND ended_at IS NULL)`)
        .run(worker, source, now)
    } else {
      stmt(db, 'UPDATE agent_waits SET ended_at=? WHERE worker=? AND source=? AND ended_at IS NULL').run(now, worker, source)
    }
  } catch {
    console.warn('[orbit] agent hours: could not record a wait')
  }
}

// A provider can close a request itself, or Orbit can answer it without receiving a close.
const TURN_REQUESTS = `SELECT e.at AS start, coalesce(
    (SELECT c.at FROM events c WHERE c.run_id=e.run_id AND c.type='request.closed'
      AND c.seq>e.seq AND c.seq<?3 AND json_extract(c.payload,'$.providerRequestId') IS json_extract(e.payload,'$.providerRequestId')
      ORDER BY c.seq LIMIT 1), p.answered_at) AS end
  FROM events e LEFT JOIN pending_requests p ON p.run_id=e.run_id
    AND p.provider_request_id=json_extract(e.payload,'$.providerRequestId') AND p.created_at>=e.at
  WHERE e.run_id=?1 AND e.type='request.opened' AND e.seq>?2 AND e.seq<?3`

/** A settled managed prompt supplies the dispatch boundary. Read only that prompt's observed turn. */
export function managedTurn(db: DatabaseSync, runId: string, afterSeq: number, provider: Provider, nativeRef: string) {
  const turn = stmt(db, `WITH start AS (
      SELECT s.seq, ${startAt('s')} AS started, json_extract(s.payload,'$.turnId') AS turnId,
        json_extract(s.payload,'$.replayed') AS replayed
      FROM events s WHERE s.run_id=?1 AND s.type='turn.started' AND s.seq>?2
      ORDER BY s.seq LIMIT 1
    ), finish AS (
      SELECT e.seq, ${workAt('e')} AS ended, json_extract(e.payload,'$.turnId') AS turnId,
        json_extract(e.payload,'$.replayed') AS replayed
      FROM events e WHERE e.run_id=?1 AND e.type='turn.completed' AND e.seq>?2
      ORDER BY e.seq LIMIT 1
    )
    SELECT s.seq AS startSeq, e.seq AS endSeq, s.started AS start, e.ended AS end, s.turnId
    FROM start s JOIN finish e ON s.seq<e.seq AND s.started<=e.ended
    WHERE s.replayed IS NULL AND s.started >= (SELECT at FROM events WHERE run_id=?1 AND seq=?2)
      AND (e.turnId=s.turnId OR (e.turnId IS NULL AND e.replayed IS NULL))
      AND NOT EXISTS (SELECT 1 FROM events WHERE run_id=?1 AND type='turn.started' AND seq>s.seq AND seq<e.seq)
      AND NOT EXISTS (SELECT 1 FROM events WHERE run_id=?1 AND type='run.failed' AND seq>?2 AND seq<e.seq)
      AND NOT EXISTS (SELECT 1 FROM events WHERE run_id=?1 AND type='message' AND seq>?2 AND seq<e.seq
        AND json_extract(payload,'$.role')='user' AND json_extract(payload,'$.steer') IS NULL
        AND json_extract(payload,'$.historical') IS NULL)
      AND (SELECT json_extract(payload,'$.nativeRef') FROM events
        WHERE run_id=?1 AND type='run.started' AND seq<=e.seq ORDER BY seq DESC LIMIT 1)=?3`)
    .get(runId, afterSeq, nativeRef) as { startSeq: number; endSeq: number; start: number; end: number; turnId: string | null } | undefined
  if (!turn) return null

  const worker = sessionCardKey(provider, nativeRef)
  const waits = indexWaits(stmt(db, `SELECT started_at AS start, ended_at AS end FROM agent_waits
    WHERE worker=? AND started_at<? AND (ended_at>? OR (ended_at IS NULL AND started_at>=?))`)
    .all(worker, turn.end, turn.start, turn.start) as unknown as WorkPause[])
  const pauses = stmt(db, TURN_REQUESTS).all(runId, turn.startSeq, turn.endSeq) as unknown as WorkPause[]
  if (waits.open.length) pauses.push({ start: waits.open[0]!, end: null })
  let activeMs = 0
  active({ ...turn, key: turn.turnId, worker, pauses }, waits.closed, ({ start, end }) => { activeMs += end - start })
  return { ...turn, activeMs }
}

/** Only fetch timings and ids. A replay's storage time is never evidence of work while Orbit was closed. */
function driven(db: DatabaseSync, from: number, to: number, now: number, gap: () => void): Observation[] {
  const sql = `WITH starts AS (
      SELECT s.run_id, s.seq, ${startAt('s')} AS start, r.status IN (${ACTIVE}) AS active,
        r.provider, coalesce(r.native_ref, (SELECT native_ref FROM external_sessions WHERE run_id=r.id)) AS ref,
        json_extract(s.payload,'$.turnId') AS turnId
      FROM runs r CROSS JOIN events s ON s.run_id = r.id AND s.type = 'turn.started' AND ${startAt('s')} < ?2
        AND ${startAt('s')} >= coalesce((SELECT ${startAt('p')} FROM events p WHERE p.run_id = r.id AND p.type = 'turn.started'
          AND ${startAt('p')} < ?1
          -- Start at the first observation of the crossing turn, including requests before a duplicate start.
          AND (json_extract(p.payload,'$.turnId') IS NULL OR json_extract(p.payload,'$.turnId') IS NOT (
            SELECT json_extract(prev.payload,'$.turnId') FROM events prev
            WHERE prev.run_id=p.run_id AND prev.type='turn.started' AND prev.seq<p.seq ORDER BY prev.seq DESC LIMIT 1))
          ORDER BY ${startAt('p')} DESC LIMIT 1), ?1)
      WHERE r.status IN (${ACTIVE}) OR r.last_event_at >= ?1 OR r.ended_at >= ?1
    ), bounded AS MATERIALIZED (
      SELECT st.*, ${BOUND_SEQ} AS bound_seq FROM starts st
    )
    SELECT b.*, bound.type AS boundary, ${workAt('bound')} AS finish,
      EXISTS (SELECT 1 FROM events e WHERE e.run_id=b.run_id AND e.type='request.opened'
        AND e.seq>b.seq AND e.seq<coalesce(b.bound_seq,9223372036854775807)) AS requested,
      CASE WHEN bound.type IS NOT 'turn.completed' OR ${workAt('bound')} IS NULL THEN
      (SELECT ${workAt('l')} AS work_at FROM events l
       WHERE l.run_id = b.run_id AND l.seq > b.seq AND l.seq < coalesce(b.bound_seq, 9223372036854775807)
       AND ${isWork('l')} AND work_at IS NOT NULL ORDER BY l.seq DESC LIMIT 1) END AS last
    FROM bounded b LEFT JOIN events bound ON bound.run_id=b.run_id AND bound.seq=b.bound_seq`
  const rows = stmt(db, sql).all(from, to) as unknown as {
    run_id: string; provider: Provider; ref: string | null; turnId: string | null; start: number
    requested: number; seq: number; bound_seq: number | null; boundary: string | null; active: number; last: number | null; finish: number | null
  }[]
  const requests = stmt(db, TURN_REQUESTS)
  return rows.map((r) => {
    const last = r.last ?? r.start
    let end = last
    if (r.boundary === 'turn.completed' && r.finish !== null) end = r.finish
    else if (r.boundary === 'run.failed' && r.finish !== null && r.finish - last < OUTSIDE_STALE_AFTER_MS) end = r.finish
    else if (!r.boundary && r.active && now - last < OUTSIDE_STALE_AFTER_MS) end = now
    else if (last >= from || r.start >= from) gap()
    return {
      worker: sessionCardKey(r.provider, r.ref, r.run_id),
      key: r.turnId ? r.provider + ':' + r.turnId : null,
      start: r.start, end,
      pauses: r.requested ? requests.all(r.run_id, r.seq, r.bound_seq ?? Number.MAX_SAFE_INTEGER) as unknown as WorkPause[] : [],
    }
  })
}

interface Span { start: number; end: number }

/** Closed waits apply across turns. Open ones may be orphaned, so keep their individual
 * starts: only the first one at or after a turn's original start can block that turn. */
function indexWaits(waits: WorkPause[]) {
  const closed: Span[] = []
  const open: number[] = []
  for (const { start, end } of waits.sort((a, b) => a.start - b.start)) {
    if (end === null) {
      open.push(start)
      continue
    }
    const last = closed.at(-1)
    if (last && last.end >= start) last.end = Math.max(last.end, end)
    else if (end > start) closed.push({ start, end })
  }
  return { closed, open }
}

function firstIndex<T>(items: T[], matches: (item: T) => boolean): number {
  let low = 0
  let high = items.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (matches(items[mid]!)) high = mid
    else low = mid + 1
  }
  return low
}

/** Subtract waits before merging intervals for this worker. Nested or simultaneous waits block only once. */
function active({ start, end, pauses }: Observation, waits: Span[], add: (span: Span) => void) {
  if (pauses.length > 1) pauses.sort((a, b) => a.start - b.start)
  let i = firstIndex(waits, (w) => w.end > start)
  let j = 0
  while (i < waits.length || j < pauses.length) {
    const pause = j === pauses.length || (i < waits.length && waits[i]!.start < pauses[j]!.start) ? waits[i++]! : pauses[j++]!
    if (pause.start >= end) break
    if (pause.start > start) add({ start, end: pause.start })
    start = Math.max(start, pause.end ?? end)
  }
  if (start < end) add({ start, end })
}

function unionMs(groups: Map<string, Span[]>) {
  let total = 0
  for (const spans of groups.values()) {
    let through = -Infinity
    for (const { start, end } of spans.sort((a, b) => a.start - b.start)) {
      total += Math.max(0, end - Math.max(start, through))
      through = Math.max(through, end)
    }
  }
  return total
}

/** Prefer Orbit's live boundaries. A matching record may add pauses but must never fill them back in.
 * Provider identities link inherited copies across forks. Without an id, match only within one worker. */
export function execution(db: DatabaseSync, from: number, to: number, now: number, waitsSince = 0) {
  // A session with missing timing can span the split even when its latest activity is recent.
  let partial = from < waitsSince || !!stmt(db, `SELECT 1 FROM agent_turn_reads r LEFT JOIN external_sessions es
    ON es.provider=r.provider AND es.native_ref=r.native_ref
    WHERE r.partial=1 AND r.activity>=? AND (es.session_started_at IS NULL OR es.session_started_at<?) LIMIT 1`)
    .get(from, to)
  const gap = () => { partial = true }
  const live = driven(db, from, to, now, gap)
  const byKey = new Map<string, Observation>()
  const observations: Observation[] = []
  for (const turn of live) {
    const same = turn.key && byKey.get(turn.key)
    if (same) {
      same.start = Math.min(same.start, turn.start)
      same.end = Math.max(same.end, turn.end)
      same.pauses.push(...turn.pauses)
      continue
    }
    if (turn.key) byKey.set(turn.key, turn)
    observations.push(turn)
  }
  const byWorker = groupBy(observations, (turn) => turn.worker)
  const rawWaits = groupBy(stmt(db, `SELECT worker, started_at AS start, ended_at AS end
    FROM agent_waits WHERE started_at < ? AND coalesce(ended_at,?) > ?`).all(to, now, from) as (WorkPause & { worker: string })[], (r) => r.worker)
  const waits = new Map([...rawWaits].map(([worker, list]) => [worker, indexWaits(list)]))
  const rows = stmt(db, `SELECT t.provider || ':' || t.native_ref AS worker, t.provider || ':' || nullif(t.turn_key,'') AS key,
      t.started_at AS start, t.ended_at AS end, t.timing,
      CASE WHEN t.ended_at IS NULL THEN ${LAST_ACTIVITY} END AS activity,
      CASE WHEN t.ended_at IS NULL THEN (SELECT es.desktop_running IS 0 OR es.desktop_awaiting IS 1 OR
        (es.awaiting_user IS 1 AND es.driven_at IS NULL) FROM external_sessions es
        WHERE es.provider=t.provider AND es.native_ref=t.native_ref) END AS stopped,
      CASE WHEN t.ended_at IS NULL THEN (SELECT min(n.started_at) FROM agent_turns n WHERE n.provider=t.provider
        AND n.native_ref=t.native_ref AND n.started_at>t.started_at) END AS next
    FROM agent_turns t WHERE t.started_at<?2 AND (t.ended_at IS NULL OR t.ended_at>?1)
    ORDER BY t.rowid`).all(from, to) as unknown as {
      worker: string; start: number; end: number | null; key: string | null; timing: string | null
      activity: number; stopped: number | null; next: number | null
    }[]
  const outside: Observation[] = []
  const copies = groupBy(rows.filter((row) => row.key), (row) => row.worker)
  for (const row of rows) {
    const timing: Timing = row.timing ? JSON.parse(row.timing) : {}
    const last = timing.last ?? row.activity
    const fresh = !row.stopped && now - last < OUTSIDE_STALE_AFTER_MS
    const end = row.end ?? Math.min(row.next ?? now, fresh ? now : last)
    if (end < from) continue
    if (timing.partial || (row.end === null && !fresh)) gap()
    const { key, worker, start } = row
    const match = (key && byKey.get(key)) || byWorker.get(worker)?.find((d) =>
      (!key || !d.key) && d.start < end && d.end > start)
    if (match) {
      if (timing.cutoff !== undefined) match.end = Math.min(match.end, timing.cutoff)
      if (key) byKey.set(key, match)
      if (timing.pauses) match.pauses.push(...timing.pauses)
    } else outside.push({ key, worker, start, end: timing.cutoff ?? end, pauses: timing.pauses ?? [] })
  }
  // A fork can be scanned before the original. Finish matching driven copies first.
  for (const turn of outside) {
    const same = turn.key && byKey.get(turn.key)
    if (same) {
      // A copied turn can omit a hook wait observed only on the original.
      same.pauses.push(...turn.pauses)
      // The canonical turn can have different bounds. Its copy supplies waits from the other worker.
      const copy = waits.get(turn.worker)
      if (copy) {
        addOpenWait(copy.open, turn.start, same.pauses)
        const { closed } = copy
        for (let i = firstIndex(closed, (w) => w.end > same.start); i < closed.length && closed[i]!.start < same.end; i++) {
          same.pauses.push(closed[i]!)
        }
      }
      continue
    }
    if (turn.key) byKey.set(turn.key, turn)
    observations.push(turn)
  }
  const groups = new Map<string, Span[]>()
  function addOpenWait(open: number[], start: number, pauses: WorkPause[]) {
    const at = open[firstIndex(open, (t) => t >= start)]
    if (at !== undefined) pauses.push({ start: at, end: null })
  }
  function count(turn: Observation, worker?: string) {
    // The old prune could remove an open wait by its start. Its turn may extend past the cutoff.
    if (turn.start < waitsSince && turn.end > from) gap()
    // A side session earns its own time even while its parent is working.
    const spans = groups.get(turn.worker) ?? []
    const shared = worker ? waits.get(worker) : undefined
    if (shared) addOpenWait(shared.open, turn.start, turn.pauses)
    active({ ...turn, start: Math.max(from, turn.start), end: Math.min(to, turn.end) }, shared?.closed ?? [], (span) => spans.push(span))
    groups.set(turn.worker, spans)
  }
  for (const turn of observations) count(turn, turn.worker)
  const jobs = stmt(db, `SELECT provider || ':' || native_ref AS worker, started_at AS start, ended_at AS end,
      provider || ':' || block_key AS key, timing FROM agent_background WHERE started_at<? AND ended_at>?
      ORDER BY ended_at DESC`).all(to, from) as unknown as (Span & { worker: string; key: string; timing: string | null })[]
  const seen = new Set<string>()
  for (const job of jobs) {
    if (seen.has(job.key)) continue
    seen.add(job.key)
    const timing: Timing = job.timing ? JSON.parse(job.timing) : {}
    if (timing.partial) gap()
    // Keep a copied job with the canonical turn that launched it, even if its fork was read first.
    const source = copies.get(job.worker)?.find((t) => t.start <= job.start && job.start < (t.end ?? now))
    const worker = source?.key ? byKey.get(source.key)?.worker ?? job.worker : job.worker
    count({ ...job, worker, pauses: timing.pauses ?? [] }, timing.worker)
  }
  return { agentMs: unionMs(groups), partial }
}

const hoursProvider = (prefix = '') => `${prefix}provider IN ('claude', 'codex')`
const jobActivity = (prefix = '') => `CASE WHEN coalesce(${prefix}desktop_running, 1) != 0 OR ${prefix}driven_at IS NOT NULL
  THEN ${prefix}hours_job_at END`
const outsideMark = `max(${SESSION_ACTIVITY()}, coalesce(${jobActivity()}, 0))`

/** Materialize the job clock only when its source list changes. Process state and the parent's activity
 * are separate inputs to the indexed scan mark. The watcher also writes these fields independently. */
export function migrateHoursCandidates(db: DatabaseSync): void {
  const jobStamp = (list: string) => `CASE WHEN json_valid(${list}) THEN CASE WHEN json_type(${list}) = 'array'
    THEN (SELECT max(${isoMs(`json_extract(j.value, '$.activity.at')`)})
      FROM json_each(${list}) j WHERE j.type = 'object') END END`
  transaction(db, () => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('external_sessions') WHERE name = 'hours_job_at'").get()) {
      db.exec('ALTER TABLE external_sessions ADD COLUMN hours_job_at INTEGER')
      db.exec(`UPDATE external_sessions SET hours_job_at = ${jobStamp('background_job_list')}
        WHERE ${hoursProvider()} AND background_job_list IS NOT NULL`)
    }
    const update = `UPDATE external_sessions SET hours_job_at = ${jobStamp('new.background_job_list')} WHERE id = new.id`
    db.exec(`CREATE TRIGGER IF NOT EXISTS hours_jobs_insert AFTER INSERT ON external_sessions
      WHEN ${hoursProvider('new.')} AND new.background_job_list IS NOT NULL BEGIN ${update}; END;
      CREATE TRIGGER IF NOT EXISTS hours_jobs_update AFTER UPDATE OF background_job_list, provider ON external_sessions
      WHEN ${hoursProvider('new.')} AND (old.background_job_list IS NOT new.background_job_list OR old.provider IS NOT new.provider)
      BEGIN ${update}; END;
      CREATE INDEX IF NOT EXISTS idx_hours_external_mark ON external_sessions(${outsideMark})
        WHERE ${hoursProvider()};
      CREATE INDEX IF NOT EXISTS idx_hours_run_event ON runs(last_event_at, provider, native_ref)
        WHERE ${hoursProvider()} AND native_ref IS NOT NULL;`)
  })
}

/** An outside session whose record the hours scan reads. */
export interface SessionToScan {
  provider: Provider
  nativeRef: string
  /** Its newest known activity (epoch ms): its listing's and its runs', which the ledger's turns are read against. */
  activity: number
  /** What its read is marked at (markTurnsRead): that activity, or its running jobs' newest step when later. */
  mark: number
}

/** Select by indexed horizon first. A job or a run can bring an older listing into scope,
 * so read that listing by key after grouping the recent references. */
export function sessionsToScan(db: DatabaseSync, horizon: number): SessionToScan[] {
  const sql = `WITH recent AS (
      SELECT provider, native_ref, max(run_at) AS run_at FROM (
        SELECT provider, native_ref, NULL AS run_at FROM external_sessions es
          WHERE ${hoursProvider()} AND ${outsideMark} >= ?1
        UNION ALL
        SELECT provider, native_ref, last_event_at FROM runs
          WHERE ${hoursProvider()} AND native_ref IS NOT NULL AND last_event_at >= ?1
      ) GROUP BY provider, native_ref
    ), activity AS (
      SELECT s.provider, s.native_ref,
        max(coalesce(s.run_at, ${SESSION_ACTIVITY('es.')}), coalesce(${SESSION_ACTIVITY('es.')}, s.run_at)) AS activity,
        coalesce(${jobActivity('es.')}, 0) AS jobs
      FROM recent s LEFT JOIN external_sessions es USING (provider, native_ref)
    )
    SELECT s.provider, s.native_ref AS nativeRef, s.activity, max(s.activity, s.jobs) AS mark
    FROM activity s LEFT JOIN agent_turn_reads r USING (provider, native_ref)
    WHERE r.read_since IS NULL OR r.read_since > ?1 OR max(s.activity, s.jobs) > r.activity
      OR s.activity > r.record_activity_at
      -- A legacy mark above the record clock may include child activity. Read once to establish both clocks.
      OR (r.record_activity_at IS NULL AND s.activity < r.activity)`
  return stmt(db, sql).all(horizon) as unknown as SessionToScan[]
}
