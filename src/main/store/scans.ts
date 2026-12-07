import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import { liveBackgroundJobs } from '../../shared/status'
import type { Provider } from '../../shared/types'
import type { ReaderState } from '../cost/parse'
import { parseJsonObject } from '../jsonl'
import { usageChanged } from './costs'
import { iso, stmt } from './db'
import { liveJobs } from './external'

/**
 * The tables that keep how far each session's records were read by a pass that reads them forward (scanRecords: the
 * ticket scan's, the usage scan's). Each keys a row by provider, native_ref and path, with the byte offset the next read
 * starts at (scanned_to) and when it was read (scanned_at, epoch ms; 0 to read it again next pass); a session with no
 * record yet has one row with an empty path. The usage scan's rows also keep its reader's state (reader_state), and the
 * record_usage rows read beside them go when they go (ON DELETE CASCADE).
 */
export type ScanTable = 'ticket_scans' | 'usage_scans'

export interface Scan {
  path: string
  scannedTo: number
  scannedAt: number
  /** usage_scans only: the reader's state where the next read starts, kept as opaque JSON; absent for a fresh reader. */
  state?: ReaderState | undefined
}

/** Where each of a session's records was last read to by one scan, and when; [] when none ever was. */
export function scansOf(db: DatabaseSync, table: ScanTable, provider: Provider, nativeRef: string): Scan[] {
  const usage = table === 'usage_scans'
  const rows = stmt(
    db,
    `SELECT path, scanned_to AS scannedTo, scanned_at AS scannedAt${usage ? ', reader_state AS state' : ''} FROM ${table}
     WHERE provider = ? AND native_ref = ? ORDER BY rowid`,
  ).all(provider, nativeRef) as unknown as (Omit<Scan, 'state'> & { state?: string | null })[]
  return rows.map(({ state, ...scan }) => {
    const parsed = state ? parseJsonObject<ReaderState>(state) : null
    return parsed ? { ...scan, state: parsed } : scan
  })
}

/**
 * Where one of a session's records was read to, and when (0: read it again next pass); usage_scans keep `state` too. A
 * usage scan drops the priced costs (usageChanged) only when the row is new, its offset or reader's state moved, or it
 * starts or stops being read again (scanned_at to or from 0): a pass re-stamps every record it looks at, most with
 * nothing new, and a cost depends on none of that stamp (costsBySession).
 */
export function setScan(
  db: DatabaseSync,
  table: ScanTable,
  provider: Provider,
  nativeRef: string,
  path: string,
  scannedTo: number,
  at: number,
  state?: ReaderState,
): void {
  const usage = table === 'usage_scans'
  const stateJson = state ? JSON.stringify(state) : null
  const prior = usage
    ? (stmt(db, 'SELECT scanned_to, scanned_at, reader_state FROM usage_scans WHERE provider = ? AND native_ref = ? AND path = ?').get(provider, nativeRef, path) as
        | { scanned_to: number; scanned_at: number; reader_state: string | null }
        | undefined)
    : undefined
  stmt(
    db,
    `INSERT INTO ${table} (provider, native_ref, path, scanned_to, scanned_at${usage ? ', reader_state' : ''}) VALUES (?, ?, ?, ?, ?${usage ? ', ?' : ''})
     ON CONFLICT (provider, native_ref, path) DO UPDATE SET scanned_to = excluded.scanned_to, scanned_at = excluded.scanned_at${
       usage ? ', reader_state = excluded.reader_state' : ''
     }`,
  ).run(provider, nativeRef, path, scannedTo, at, ...(usage ? [stateJson] : []))
  const moved =
    !prior || prior.scanned_to !== scannedTo || prior.reader_state !== stateJson || (prior.scanned_at === 0) !== (at === 0)
  if (moved) scansChanged(db, table, 1)
}

/**
 * How many scan rows went or changed; usage scans take their usage with them, and say whether a cost is so far
 * (SessionCost.partial), so the priced costs are stale.
 */
function scansChanged(db: DatabaseSync, table: ScanTable, rows: number): number {
  if (rows > 0 && table === 'usage_scans') usageChanged(db)
  return rows
}

/**
 * Marks a session's records read at `at` where they were, for a session whose records could not be found (none yet,
 * or an error): it gives its place to others until it moves again. One with no scan yet gets one with an empty path.
 */
export function keepScans(db: DatabaseSync, table: ScanTable, provider: Provider, nativeRef: string, at: number): void {
  const kept = stmt(db, `UPDATE ${table} SET scanned_at = ? WHERE provider = ? AND native_ref = ?`).run(at, provider, nativeRef)
  if (Number(kept.changes) === 0) setScan(db, table, provider, nativeRef, '', 0, at)
  else scansChanged(db, table, Number(kept.changes))
}

/**
 * Forgets a session's scans of records other than `paths`, with the usage read from them: a record replaced at another
 * path, a subagent record no longer listed, an empty-path mark. Returns how many scan rows went.
 */
export function forgetScans(db: DatabaseSync, table: ScanTable, provider: Provider, nativeRef: string, paths: string[]): number {
  const { changes } = stmt(db, `DELETE FROM ${table} WHERE provider = ? AND native_ref = ? AND path NOT IN (SELECT value FROM json_each(?))`).run(
    provider,
    nativeRef,
    JSON.stringify(paths),
  )
  return scansChanged(db, table,Number(changes))
}

/**
 * Puts `provider`'s sessions whose scans in `table` found nothing back in line without their moving: the empty-path mark
 * of a session none of whose records was found goes (it then reads as never scanned), and a record read to nothing (a
 * scan at offset 0) is to be read again next pass (scanned_at 0), as is one whose record is `gone` (read part way under
 * a path its record has left: its usage stays until the read of the record where it is now replaces it). Returns how
 * many rows.
 */
export function requeueUnreadScans(db: DatabaseSync, table: ScanTable, provider: Provider, gone: readonly string[] = []): number {
  const marks = stmt(db, `DELETE FROM ${table} WHERE provider = ? AND path = ''`).run(provider)
  const unread = stmt(
    db,
    `UPDATE ${table} SET scanned_at = 0
     WHERE provider = ? AND scanned_at != 0 AND (scanned_to = 0 OR path IN (SELECT value FROM json_each(?)))`,
  ).run(provider, JSON.stringify(gone))
  return scansChanged(db, table, Number(marks.changes) + Number(unread.changes))
}

/** The record paths `provider`'s scans in `table` have, marked read and not empty-path marks. */
export function scannedPaths(db: DatabaseSync, table: ScanTable, provider: Provider): string[] {
  const rows = stmt(db, `SELECT DISTINCT path FROM ${table} WHERE provider = ? AND path != '' AND scanned_at != 0`).all(provider) as { path: string }[]
  return rows.map((r) => r.path)
}

/**
 * Removes the scans of the sessions no pass reads any more, with the usage read from them, once the newest of a
 * session's scans was made before `cutoff` (epoch ms); returns how many scan rows. A session that is gone (no outside row and no run), or only dismissed,
 * which scanCandidates below never takes. Judged by session, so its rows go together or not at all: a path marked to be
 * read again (scanned_at 0) follows its session's last read. They wait out the window because a session can come back:
 * the watcher drops a listed row that turned out excluded and lists it again later, and its record is then read on from
 * where it was instead of from the start. Kept in step with that query: a session it does take keeps its scans however
 * long idle, since one without a scan reads as never scanned, so its whole record would be read again on the next pass
 * and the rows written back.
 */
export function pruneScans(db: DatabaseSync, table: ScanTable, cutoff: number): number {
  const { changes } = stmt(
    db,
    `DELETE FROM ${table}
     WHERE (SELECT max(s.scanned_at) FROM ${table} s WHERE s.provider = ${table}.provider AND s.native_ref = ${table}.native_ref) < ?
       AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.provider = ${table}.provider AND r.native_ref = ${table}.native_ref)
       AND NOT EXISTS (
         SELECT 1 FROM external_sessions es WHERE es.provider = ${table}.provider AND es.native_ref = ${table}.native_ref
           AND es.state != 'dismissed')`,
  ).run(cutoff)
  return scansChanged(db, table,Number(changes))
}

export type SessionRef = { provider: Provider; nativeRef: string }

/**
 * Each session's newest activity (epoch ms), as a scan judges it: external_sessions not dismissed (its own or its
 * record's), and runs with a native_ref, a session in both counted once at its newest.
 */
const SESSION_ACTIVITY = `
  SELECT provider, native_ref, max(activity) AS activity FROM (
    SELECT provider, native_ref, max(last_activity_at, coalesce(record_activity_at, 0)) AS activity
    FROM external_sessions WHERE state != 'dismissed'
    UNION ALL
    SELECT provider, native_ref, coalesce(last_event_at, started_at, 0) FROM runs WHERE native_ref IS NOT NULL
  ) GROUP BY provider, native_ref`

/**
 * Sets the ticket scan's reads of `providers`' sessions active since `since` (epoch ms) back to their records' start,
 * to be read again from there on the next passes (rescanForNewFinds); returns how many rows. The scans of sessions idle
 * since then are kept. Ticket scans only: a usage scan read again from the start would need its reader's state and
 * the usage read so far dropped with it.
 */
export function rewindTicketScans(db: DatabaseSync, providers: readonly Provider[], since: number): number {
  const { changes } = stmt(
    db,
    `UPDATE ticket_scans SET scanned_to = 0, scanned_at = 0
     WHERE provider IN (SELECT value FROM json_each(?))
       AND EXISTS (SELECT 1 FROM (${SESSION_ACTIVITY}) a
                   WHERE a.provider = ticket_scans.provider AND a.native_ref = ticket_scans.native_ref AND a.activity >= ?)`,
  ).run(JSON.stringify(providers), since)
  return Number(changes)
}

/**
 * Sessions of `providers` for one scan to read, at most `limit`. First those whose activity is newer than the oldest of
 * that scan's reads of their records (or never read by it), newest first: external_sessions not dismissed, and runs
 * with a native_ref, a session in both counted once at its newest activity. Then, in the slots left, those whose record
 * shows background jobs that still count as of `now` (a background subagent writes its own record, which moves neither
 * the session's activity nor its record's), newest first, so polling jobs never starves a session not yet read. Jobs
 * count as every reader counts them (liveJobs, then liveBackgroundJobs): not once the session's process is known gone
 * unless Orbit drives it, nor once neither its record nor an agent was written within BACKGROUND_STALE_AFTER_MS; the
 * list clears when the jobs end.
 */
export function scanCandidates(db: DatabaseSync, table: ScanTable, limit: number, providers: Provider[], now: number): SessionRef[] {
  const wanted = JSON.stringify(providers)
  const moved = stmt(
    db,
    `SELECT a.provider, a.native_ref AS nativeRef FROM (${SESSION_ACTIVITY}) a
     LEFT JOIN (SELECT provider, native_ref, min(scanned_at) AS scanned_at FROM ${table} GROUP BY provider, native_ref) s
       ON s.provider = a.provider AND s.native_ref = a.native_ref
     WHERE a.provider IN (SELECT value FROM json_each(?)) AND (s.scanned_at IS NULL OR a.activity > s.scanned_at)
     ORDER BY a.activity DESC LIMIT ?`,
  ).all(wanted, limit) as SessionRef[]
  if (moved.length >= limit) return moved
  const taken = new Set(moved.map((c) => sessionRefKey(c.provider, c.nativeRef)))
  const withJobs = stmt(
    db,
    `SELECT provider, native_ref, background_job_list, desktop_running, driven_at, record_activity_at FROM external_sessions
     WHERE state != 'dismissed' AND background_job_list IS NOT NULL AND provider IN (SELECT value FROM json_each(?))
     ORDER BY max(last_activity_at, coalesce(record_activity_at, 0)) DESC`,
  ).all(wanted) as {
    provider: Provider
    native_ref: string
    background_job_list: string
    desktop_running: number | null
    driven_at: number | null
    record_activity_at: number | null
  }[]
  const out = [...moved]
  for (const r of withJobs) {
    if (out.length >= limit) break
    const key = sessionRefKey(r.provider, r.native_ref)
    if (taken.has(key)) continue
    const jobs = liveBackgroundJobs(liveJobs(r.background_job_list, r.desktop_running, r.driven_at !== null), iso(r.record_activity_at), now)
    if (jobs.length === 0) continue
    taken.add(key)
    out.push({ provider: r.provider, nativeRef: r.native_ref })
  }
  return out
}
