import { isDeepStrictEqual } from 'node:util'
import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import { liveBackgroundJobs } from '../../shared/status'
import type { Provider } from '../../shared/types'
import type { ReaderState } from '../cost/parse'
import type { TicketReaderState } from '../tickets/parse'
import { parseJsonObject } from '../jsonl'
import { usageChanged } from './costs'
import { hasTable, iso, stmt, transaction } from './sqlite'
import { liveJobs } from './external'

/**
 * The tables that keep how far each session's records were read by a pass that reads them forward (scanRecords: the
 * ticket scan's, the usage scan's). Each keys a row by provider, native_ref and path, with the byte offset the next read
 * starts at (scanned_to) and when it was read (scanned_at, epoch ms; 0 to read it again next pass); a session with no
 * record yet has one row with an empty path. Each scan also keeps its reader's state (reader_state), and the
 * record_usage rows read beside them go when they go (ON DELETE CASCADE).
 */
export type ScanTable = 'ticket_scans' | 'usage_scans'

type ScanState = ReaderState & TicketReaderState

export interface Scan {
  path: string
  scannedTo: number
  scannedAt: number
  /** The reader's state where the next read starts, kept as opaque JSON; absent for a fresh reader. */
  state?: ScanState | undefined
}

/** Where each of a session's records was last read to by one scan, and when; [] when none ever was. */
export function scansOf(db: DatabaseSync, table: ScanTable, provider: Provider, nativeRef: string): Scan[] {
  const rows = stmt(
    db,
    `SELECT path, scanned_to AS scannedTo, scanned_at AS scannedAt, reader_state AS state FROM ${table}
     WHERE provider = ? AND native_ref = ? ORDER BY rowid`,
  ).all(provider, nativeRef) as unknown as (Omit<Scan, 'state'> & { state?: string | null })[]
  return rows.map(({ state, ...scan }) => {
    const parsed = state ? parseJsonObject<ScanState>(state) : null
    return parsed ? { ...scan, state: parsed } : scan
  })
}

/**
 * Where one of a session's records was read to, and when (0: read it again next pass); keep reader state at that offset. A
 * usage scan drops the priced costs (usageChanged) only when the row is new, its offset or reader's state moved, or it
 * starts or stops being read again (scanned_at to or from 0): a pass re-stamps every record it looks at, most with
 * nothing new, and a cost depends on none of that stamp (costsBySession). Returns whether native Copilot usage changed.
 */
export function setScan(
  db: DatabaseSync,
  table: ScanTable,
  provider: Provider,
  nativeRef: string,
  path: string,
  scannedTo: number,
  at: number,
  state?: ScanState,
): boolean {
  const usage = table === 'usage_scans'
  const stateJson = state ? JSON.stringify(state) : null
  const prior = usage
    ? (stmt(db, 'SELECT scanned_to, scanned_at, reader_state FROM usage_scans WHERE provider = ? AND native_ref = ? AND path = ?').get(provider, nativeRef, path) as
        | { scanned_to: number; scanned_at: number; reader_state: string | null }
        | undefined)
    : undefined
  stmt(
    db,
    `INSERT INTO ${table} (provider, native_ref, path, scanned_to, scanned_at, reader_state) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (provider, native_ref, path) DO UPDATE SET scanned_to = excluded.scanned_to,
       scanned_at = excluded.scanned_at, reader_state = excluded.reader_state`,
  ).run(provider, nativeRef, path, scannedTo, at, stateJson)
  // An ordinary Copilot append advances the cursor and file stamp even when the visible totals stay put.
  const nativeChanged = usage && provider === 'copilot' &&
    !isDeepStrictEqual(parseJsonObject<ScanState>(prior?.reader_state ?? null)?.copilot?.usage, state?.copilot?.usage)
  const moved = !prior || (prior.scanned_at === 0) !== (at === 0) || (provider === 'copilot'
    ? nativeChanged
    : prior.scanned_to !== scannedTo || prior.reader_state !== stateJson)
  if (moved) scansChanged(db, table, 1, { provider, nativeRef })
  return nativeChanged
}

/**
 * How many scan rows went or changed; usage scans take their usage with them, and say whether a cost is so far
 * (SessionCost.partial), so the priced costs are stale.
 */
function scansChanged(db: DatabaseSync, table: ScanTable, rows: number, session?: SessionRef): number {
  if (rows > 0 && table === 'usage_scans') usageChanged(db, session)
  return rows
}

/**
 * Marks a session's records read at `at` where they were, for a session whose records could not be found (none yet,
 * or an error): it gives its place to others until it moves again. One with no scan yet gets one with an empty path.
 */
export function keepScans(db: DatabaseSync, table: ScanTable, provider: Provider, nativeRef: string, at: number): void {
  const kept = stmt(db, `UPDATE ${table} SET scanned_at = ? WHERE provider = ? AND native_ref = ?`).run(at, provider, nativeRef)
  if (Number(kept.changes) === 0) setScan(db, table, provider, nativeRef, '', 0, at)
  else scansChanged(db, table, Number(kept.changes), { provider, nativeRef })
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
  return scansChanged(db, table, Number(changes), { provider, nativeRef })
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

/** One provider on the initial pass, one changed key thereafter. Keep the filters inside both source queries. */
const activityRows = (where: string) => `
  SELECT provider, native_ref, max(last_activity_at, coalesce(record_activity_at, 0)) AS activity
    FROM external_sessions WHERE ${where} AND state!='dismissed'
  UNION ALL SELECT provider, native_ref, coalesce(last_event_at, started_at, 0)
    FROM runs WHERE ${where} AND native_ref IS NOT NULL`

// Both readers use the same per-connection activity and independent oldest scan times.
// Queue keys in SQLite so even direct writes, key changes and transaction rollbacks are covered.
function installActivity(db: DatabaseSync) {
  db.exec(`CREATE TEMP TABLE scan_sources(provider TEXT PRIMARY KEY, version INTEGER, ticket_scans INTEGER, usage_scans INTEGER);
    CREATE TEMP TABLE scan_dirty(provider TEXT, kind TEXT, native_ref TEXT, PRIMARY KEY(provider, kind, native_ref)) WITHOUT ROWID;
    CREATE TEMP TABLE scan_activity(provider TEXT, native_ref TEXT, activity INTEGER,
      ticket_scans INTEGER, usage_scans INTEGER, PRIMARY KEY(provider, native_ref)) WITHOUT ROWID;
    CREATE TEMP TRIGGER scan_first AFTER INSERT ON scan_activity
      WHEN new.provider IN (SELECT provider FROM scan_sources) BEGIN
      INSERT INTO scan_dirty VALUES (new.provider, 'ticket_scans', new.native_ref), (new.provider, 'usage_scans', new.native_ref)
        ON CONFLICT DO NOTHING;
    END;
    CREATE INDEX temp.ticket_due ON scan_activity(provider, activity DESC) WHERE (ticket_scans IS NULL OR activity > ticket_scans) = 1;
    CREATE INDEX temp.usage_due ON scan_activity(provider, activity DESC) WHERE (usage_scans IS NULL OR activity > usage_scans) = 1;`)
  for (const [table, fields] of Object.entries({
    runs: ['started_at', 'last_event_at'],
    external_sessions: ['last_activity_at', 'record_activity_at', 'state'],
    ticket_scans: ['scanned_at'],
    usage_scans: ['scanned_at'],
  })) {
    const columns = ['provider', 'native_ref', ...fields]
    const changed = columns.map((c) => `old.${c} IS NOT new.${c}`).join(' OR ')
    // A broken scanner must leave the other reader usable.
    if (!hasTable(db, table)) continue
    const kind = table === 'runs' || table === 'external_sessions' ? 'activity' : table
    const queue = (row: string) => `INSERT INTO scan_dirty SELECT ${row}.provider, '${kind}', ${row}.native_ref
      WHERE ${row}.native_ref IS NOT NULL AND ${row}.provider IN (SELECT provider FROM scan_sources)
      ON CONFLICT DO NOTHING;`
    db.exec(`CREATE TEMP TRIGGER ${table}_scan_insert AFTER INSERT ON main.${table} BEGIN ${queue('new')} END;
      CREATE TEMP TRIGGER ${table}_scan_delete AFTER DELETE ON main.${table} BEGIN ${queue('old')} END;
      CREATE TEMP TRIGGER ${table}_scan_update AFTER UPDATE OF ${columns.join(',')} ON main.${table}
        WHEN ${changed} BEGIN ${queue('old')} ${queue('new')} END;`)
  }
}

function refreshActivity(db: DatabaseSync, providers: readonly Provider[], table?: ScanTable) {
  transaction(db, () => {
    if (!stmt(db, "SELECT 1 FROM sqlite_temp_master WHERE name='scan_sources'").get()) installActivity(db)
    // Another connection's writes bypass our temporary triggers.
    const version = stmt(db, 'PRAGMA data_version').get()!['data_version']!
    for (const provider of providers) {
      // Bulk seed once, before enabling the per-key triggers for this provider.
      if (!stmt(db, 'SELECT 1 FROM scan_sources WHERE provider=? AND version=?').get(provider, version)) {
        stmt(db, 'DELETE FROM scan_sources WHERE provider=?').run(provider)
        stmt(db, 'DELETE FROM scan_dirty WHERE provider=?').run(provider)
        stmt(db, 'DELETE FROM scan_activity WHERE provider=?').run(provider)
        stmt(db, `INSERT INTO scan_activity(provider, native_ref, activity)
          SELECT provider, native_ref, max(activity) FROM (${activityRows('provider=?1')}) GROUP BY provider, native_ref`).run(provider)
        stmt(db, 'INSERT INTO scan_sources(provider, version) VALUES (?,?)').run(provider, version)
      }
      const dirty = (kind: string) => stmt(db, 'SELECT 1 FROM scan_dirty WHERE provider=? AND kind=? LIMIT 1').get(provider, kind)
      const clear = (kind: string) => stmt(db, 'DELETE FROM scan_dirty WHERE provider=? AND kind=?').run(provider, kind)
      if (dirty('activity')) {
        stmt(db, `INSERT INTO scan_activity(provider, native_ref, activity)
          SELECT d.provider, d.native_ref, (SELECT max(activity) FROM (${activityRows('provider=d.provider AND native_ref=d.native_ref')}))
          FROM scan_dirty d WHERE d.provider=? AND d.kind='activity'
          ON CONFLICT DO UPDATE SET activity=excluded.activity`).run(provider)
        stmt(db, `DELETE FROM scan_activity WHERE provider=?1 AND activity IS NULL
          AND native_ref IN (SELECT native_ref FROM scan_dirty WHERE provider=?1 AND kind='activity')`).run(provider)
        clear('activity')
      }
      if (!table) continue
      const seeded = stmt(db, `SELECT 1 FROM scan_sources WHERE provider=? AND ${table}=1`).get(provider)
      if (!seeded || dirty(table)) {
        const filter = seeded ? 'AND native_ref IN (SELECT native_ref FROM scan_dirty WHERE provider=?1 AND kind=?2)' : ''
        stmt(db, `UPDATE scan_activity AS a SET ${table} = (
            SELECT min(scanned_at) FROM ${table} s WHERE s.provider=a.provider AND s.native_ref=a.native_ref)
          WHERE provider=?1 ${filter}`).run(provider, ...(seeded ? [table] : []))
        if (!seeded) stmt(db, `UPDATE scan_sources SET ${table}=1 WHERE provider=?`).run(provider)
        clear(table)
      }
    }
  })
}

/**
 * Sets the ticket scan's reads of `providers`' sessions active since `since` (epoch ms) back to their records' start,
 * to be read again from there on the next passes (rescanForNewFinds); returns how many rows. The scans of sessions idle
 * since then are kept. Ticket scans only: a usage scan read again from the start would need its reader's state and
 * the usage read so far dropped with it.
 */
export function rewindTicketScans(db: DatabaseSync, providers: readonly Provider[], since: number): number {
  refreshActivity(db, providers)
  const { changes } = stmt(
    db,
    `UPDATE ticket_scans SET scanned_to = 0, scanned_at = 0, reader_state = NULL
     WHERE provider IN (SELECT value FROM json_each(?))
       AND EXISTS (SELECT 1 FROM scan_activity a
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
  refreshActivity(db, providers, table)
  const moved = stmt(
    db,
    `SELECT provider, native_ref AS nativeRef FROM scan_activity INDEXED BY ${table === 'ticket_scans' ? 'ticket_due' : 'usage_due'}
     WHERE provider IN (SELECT value FROM json_each(?)) AND (${table} IS NULL OR activity > ${table}) = 1
     ORDER BY activity DESC, provider, native_ref LIMIT ?`,
  ).all(wanted, limit) as SessionRef[]
  if (moved.length >= limit) return moved
  const taken = new Set(moved.map((c) => sessionRefKey(c.provider, c.nativeRef)))
  const withJobs = stmt(
    db,
    `SELECT provider, native_ref, background_job_list, desktop_running, driven_at, record_activity_at FROM external_sessions INDEXED BY idx_external_jobs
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
