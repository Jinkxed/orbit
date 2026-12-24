import type { DatabaseSync } from 'node:sqlite'
import { newestRuns, type Routine, type RoutineFinds, type RoutineLastRun, type RoutineRun } from '../tickets/routines'
import { stmt, transaction } from './sqlite'

interface RoutineRow {
  id: string
  name: string
  cron_expression: string | null
  enabled: number | null
  ended_reason: string | null
  suspension_reason: string | null
  next_run_at: string | null
  last_run_status: string | null
  last_run_fired_at: string | null
  last_run_finished_at: string | null
  last_run_session_id: string | null
  last_run_seen_at: number | null
  seen_at: number
}

/** A run as stored: as the newest list_runs result that showed it had it, and that result line's time (epoch ms). */
export interface StoredRoutineRun extends RoutineRun {
  seenAt: number
}

/**
 * A routine as stored: the newest result's view of it, its time, when its last run was seen (the result that showed
 * it, which a newer result without last_run keeps), and its recent runs (newest first).
 */
export interface StoredRoutine extends Required<Routine> {
  seenAt: number
  lastRunSeenAt: number | null
  runs: StoredRoutineRun[]
}

const lastRunOf = (r: RoutineRow): RoutineLastRun | null =>
  r.last_run_status === null && r.last_run_fired_at === null && r.last_run_finished_at === null && r.last_run_session_id === null
    ? null
    : { status: r.last_run_status, firedAt: r.last_run_fired_at, finishedAt: r.last_run_finished_at, sessionId: r.last_run_session_id }

const fromRow = (r: RoutineRow): Required<Routine> => ({
  id: r.id,
  name: r.name,
  cron: r.cron_expression,
  enabled: r.enabled === null ? null : r.enabled === 1,
  endedReason: r.ended_reason,
  suspensionReason: r.suspension_reason,
  nextRunAt: r.next_run_at,
  lastRun: lastRunOf(r),
})

const ROUTINE_COLUMNS = `id, name, cron_expression, enabled, ended_reason, suspension_reason, next_run_at, last_run_status,
  last_run_fired_at, last_run_finished_at, last_run_session_id, last_run_seen_at, seen_at`

const storedRow = (db: DatabaseSync, id: string): RoutineRow | undefined =>
  stmt(db, `SELECT ${ROUTINE_COLUMNS} FROM claude_routines WHERE id = ?`).get(id) as RoutineRow | undefined

/** Stores a routine as a result at `at` showed it, unless a newer result's view is stored. True when it was written. */
function writeRoutine(db: DatabaseSync, routine: Routine, at: number): boolean {
  const stored = storedRow(db, routine.id)
  if (stored && stored.seen_at >= at) return false
  const kept = stored ? fromRow(stored) : null
  const nextRunAt = routine.nextRunAt !== undefined ? routine.nextRunAt : (kept?.nextRunAt ?? null)
  const lastRun = routine.lastRun !== undefined ? routine.lastRun : (kept?.lastRun ?? null)
  const lastRunSeenAt = routine.lastRun !== undefined ? at : (stored?.last_run_seen_at ?? null)
  stmt(
    db,
    `INSERT OR REPLACE INTO claude_routines (${ROUTINE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    routine.id,
    routine.name,
    routine.cron,
    routine.enabled === null ? null : Number(routine.enabled),
    routine.endedReason,
    routine.suspensionReason,
    nextRunAt,
    lastRun?.status ?? null,
    lastRun?.firedAt ?? null,
    lastRun?.finishedAt ?? null,
    lastRun?.sessionId ?? null,
    lastRun ? lastRunSeenAt : null,
    at,
  )
  return true
}

const parseRuns = (json: string | null): StoredRoutineRun[] => {
  try {
    const runs = json ? (JSON.parse(json) as unknown) : null
    return Array.isArray(runs) ? (runs as StoredRoutineRun[]) : []
  } catch {
    return []
  }
}

const hasStatus = (run: RoutineRun): boolean => run.status !== null || run.workerStatus !== null

/**
 * A run as stored after a sighting at `at`: as the newer sighting had it, except that a sighting with no status (no
 * status and no workerStatus: a listing that gave only its link) never replaces one that had a status, whatever order
 * they are read in. The status-bearing sighting's values and time stand, with the newer sighting's url when it has one,
 * so a URL-only listing never reverses a known completion.
 */
function mergeRun(had: StoredRoutineRun | undefined, run: RoutineRun, at: number): StoredRoutineRun {
  if (!had) return { ...run, seenAt: at }
  const newer = had.seenAt < at
  if (hasStatus(run) === hasStatus(had)) return newer ? { ...run, seenAt: at } : had
  const kept = hasStatus(run) ? { ...run, seenAt: at } : had
  const [newerUrl, olderUrl] = newer ? [run.url, had.url] : [had.url, run.url]
  return { ...kept, url: newerUrl ?? olderUrl }
}

/**
 * Adds one list_runs result's runs, seen at `at`, to the routine's stored ones: merged by run id, each run as its newest
 * sighting had it (mergeRun), then the newest STANDING_RUNS_MAX by time. A page of older runs (asked with a cursor) adds
 * below the newest and never replaces them, whatever order the results are read in. True when what is stored changed.
 */
function writeRuns(db: DatabaseSync, routineId: string, runs: RoutineRun[], at: number): boolean {
  const row = stmt(db, 'SELECT runs FROM claude_routine_runs WHERE routine_id = ?').get(routineId) as { runs: string } | undefined
  const byId = new Map(parseRuns(row?.runs ?? null).map((run) => [run.id, run]))
  for (const run of runs) byId.set(run.id, mergeRun(byId.get(run.id), run, at))
  const json = JSON.stringify(newestRuns([...byId.values()]))
  if (json === row?.runs) return false
  stmt(db, 'INSERT INTO claude_routine_runs (routine_id, runs) VALUES (?, ?) ON CONFLICT (routine_id) DO UPDATE SET runs = excluded.runs').run(
    routineId,
    json,
  )
  return true
}

/**
 * Stores what one record's RemoteTrigger results showed: each routine and the complete list kept only when newer than
 * what is stored (by its result line's time), and each run as its newest sighting had it (writeRuns), so records read in
 * any order leave the newest. True when anything was written.
 */
export function recordRoutines(db: DatabaseSync, finds: RoutineFinds): boolean {
  if (finds.routines.length === 0 && finds.runs.length === 0 && finds.lists.length === 0) return false
  return transaction(db, () => {
    let changed = false
    for (const { routine, at } of finds.routines) if (writeRoutine(db, routine, at)) changed = true
    for (const { routineId, runs, at } of finds.runs) if (writeRuns(db, routineId, runs, at)) changed = true
    for (const { ids, at } of finds.lists) {
      const written = stmt(
        db,
        `INSERT INTO claude_routine_list (one, ids, seen_at) VALUES (1, ?, ?)
         ON CONFLICT (one) DO UPDATE SET ids = excluded.ids, seen_at = excluded.seen_at WHERE excluded.seen_at > seen_at`,
      ).run(JSON.stringify(ids), at)
      if (Number(written.changes) > 0) changed = true
    }
    return changed
  })
}

/**
 * Every stored routine with its runs, most recently seen first, less those the newest complete list left out when no
 * result showed them since (deleted on the web).
 */
export function storedRoutines(db: DatabaseSync): StoredRoutine[] {
  const rows = stmt(
    db,
    `SELECT r.*, rr.runs AS runs_json FROM claude_routines r
     LEFT JOIN claude_routine_runs rr ON rr.routine_id = r.id
     LEFT JOIN claude_routine_list l ON l.one = 1
     WHERE l.one IS NULL OR r.seen_at >= l.seen_at OR r.id IN (SELECT value FROM json_each(l.ids))
     ORDER BY r.seen_at DESC, r.id`,
  ).all() as unknown as (RoutineRow & { runs_json: string | null })[]
  return rows.map((r) => ({ ...fromRow(r), seenAt: r.seen_at, lastRunSeenAt: r.last_run_seen_at, runs: parseRuns(r.runs_json) }))
}
