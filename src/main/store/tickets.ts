import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import type { Found, LinearTicket, TicketFinds, TicketState, TicketStateType } from '../../shared/tickets'
import { liveBackgroundJobs } from '../../shared/status'
import type { Provider } from '../../shared/types'
import { groupBy, iso, stmt, transaction } from './db'
import { liveJobs } from './external'

interface TicketRow {
  id: string
  title: string
  description: string | null
  url: string | null
  status: string | null
  status_type: TicketStateType | null
  updated_at: string | null
}

const fromRow = (r: TicketRow): LinearTicket => ({
  id: r.id,
  title: r.title,
  description: r.description,
  url: r.url,
  status: r.status,
  statusType: r.status_type,
  updatedAt: r.updated_at,
})

/** A stored ticket and the time its state held (epoch ms; null until a state was taken). */
type Stored = LinearTicket & { stateAt: number | null }

const storedTicket = (db: DatabaseSync, id: string): Stored | null => {
  const row = stmt(db, 'SELECT id, title, description, url, status, status_type, updated_at, state_at FROM linear_tickets WHERE id = ?').get(id) as
    | (TicketRow & { state_at: number | null })
    | undefined
  return row ? { ...fromRow(row), stateAt: row.state_at } : null
}

/** The fields a ticket shows, for telling whether a write changed anything. */
const shown = (t: LinearTicket): string => JSON.stringify([t.title, t.description, t.url, t.status, t.statusType, t.updatedAt])

const olderThan = (a: string | null, b: string | null): boolean => a !== null && b !== null && Date.parse(a) < Date.parse(b)

/**
 * What a result said about a ticket over what is stored, under two clocks. Content (title, description, url) follows
 * Linear's updatedAt: an older result only fills what is still missing (a creation read after a newer get_issue gives
 * the url), and a field a result lacks keeps the stored one. State (status, statusType) follows its own time,
 * `stateAt`: a state is taken unless the stored one held later. A state of unknown time (`stateAt` null) only fills a
 * ticket with no state yet. A new status named without a type clears the stored type rather than pairing it with
 * another status.
 */
function merge(t: LinearTicket, stored: Stored | null, stateAt: number | null): Stored {
  const namesState = t.status !== null || t.statusType !== null
  if (!stored) return { ...t, stateAt: namesState ? stateAt : null }
  // An undated result is no newer than dated content: it only fills what is missing there too.
  const content = olderThan(t.updatedAt, stored.updatedAt) || (t.updatedAt === null && stored.updatedAt !== null)
    ? { title: stored.title, description: stored.description ?? t.description, url: stored.url ?? t.url, updatedAt: stored.updatedAt }
    : { title: t.title, description: t.description ?? stored.description, url: t.url ?? stored.url, updatedAt: t.updatedAt ?? stored.updatedAt }
  const takes =
    stateAt === null ? stored.status === null && stored.statusType === null : stored.stateAt === null || stateAt >= stored.stateAt
  const state =
    namesState && takes
      ? {
          status: t.status ?? stored.status,
          statusType: t.statusType ?? (t.status !== null && t.status !== stored.status ? null : stored.statusType),
          stateAt,
        }
      : { status: stored.status, statusType: stored.statusType, stateAt: stored.stateAt }
  return { id: t.id, ...content, ...state }
}

/**
 * Stores what a result said about a ticket (merge), its state as of Linear's updatedAt, else as of the result line's
 * time, else of unknown time. True when a shown field changed.
 */
function writeTicket(db: DatabaseSync, { ticket: t, at }: Found): boolean {
  const stored = storedTicket(db, t.id)
  const updated = t.updatedAt ? Date.parse(t.updatedAt) : NaN
  const next = merge(t, stored, Number.isNaN(updated) ? at : updated)
  const changed = !stored || shown(next) !== shown(stored)
  if (!changed && next.stateAt === stored?.stateAt) return false
  stmt(
    db,
    `INSERT INTO linear_tickets (id, title, description, url, status, status_type, updated_at, state_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET title = excluded.title, description = excluded.description, url = excluded.url,
       status = excluded.status, status_type = excluded.status_type, updated_at = excluded.updated_at, state_at = excluded.state_at`,
  ).run(next.id, next.title, next.description, next.url, next.status, next.statusType, next.updatedAt, next.stateAt)
  return changed
}

/**
 * Stores every ticket the record showed, `created` and `seen` alike (a newer state one session saw is kept even when
 * the session that created the ticket is read later), and links each `created` ticket to the session unless another
 * session holds it, as created when the find says, else at `at` (when the record was read). True when anything changed.
 */
export function recordTickets(db: DatabaseSync, provider: Provider, nativeRef: string, finds: TicketFinds, at: number): boolean {
  if (finds.created.length === 0 && finds.seen.length === 0) return false
  return transaction(db, () => {
    let changed = false
    for (const found of finds.created) {
      if (writeTicket(db, found)) changed = true
      const linked = stmt(db, 'INSERT OR IGNORE INTO session_tickets (ticket_id, provider, native_ref, created_at) VALUES (?, ?, ?, ?)').run(
        found.ticket.id,
        provider,
        nativeRef,
        found.createdAt ?? at,
      )
      if (Number(linked.changes) > 0) changed = true
    }
    for (const found of finds.seen) if (writeTicket(db, found)) changed = true
    return changed
  })
}

/**
 * The refresh lookup's answer. Every id it `asked` about is stamped refreshed at `at` (found or not, so the next
 * lookup asks about others first); each state found for an asked id is taken as of `at`, when the lookup started,
 * unless the stored state held later. Linear's updatedAt is left alone. True when a state changed.
 */
export function applyTicketStates(db: DatabaseSync, asked: string[], states: TicketState[], at: number): boolean {
  return transaction(db, () => {
    for (const id of asked) stmt(db, 'UPDATE linear_tickets SET refreshed_at = ? WHERE id = ?').run(at, id)
    const askedIds = new Set(asked)
    let changed = false
    for (const s of states) {
      const stored = askedIds.has(s.id) ? storedTicket(db, s.id) : null
      if (!stored || (stored.stateAt !== null && stored.stateAt > at)) continue
      stmt(db, 'UPDATE linear_tickets SET status = ?, status_type = ?, state_at = ? WHERE id = ?').run(s.status, s.statusType, at, s.id)
      if (stored.status !== s.status || stored.statusType !== s.statusType) changed = true
    }
    return changed
  })
}

const SESSION_TICKETS = `SELECT s.provider, s.native_ref, t.id, t.title, t.description, t.url, t.status, t.status_type, t.updated_at
  FROM session_tickets s JOIN linear_tickets t ON t.id = s.ticket_id`

/** Creation order: when each ticket was created, then the order the links were stored. */
const CREATION_ORDER = 'ORDER BY s.created_at, s.rowid'

/** Every session's created tickets, keyed by sessionRefKey(provider, nativeRef), in creation order. */
export function ticketsBySession(db: DatabaseSync): Map<string, LinearTicket[]> {
  const rows = stmt(db, `${SESSION_TICKETS} ${CREATION_ORDER}`).all() as unknown as (TicketRow & { provider: Provider; native_ref: string })[]
  const bySession = groupBy(rows, (r) => sessionRefKey(r.provider, r.native_ref))
  return new Map([...bySession].map(([key, list]) => [key, list.map(fromRow)]))
}

/** One session's created tickets, in creation order. */
export function ticketsForSession(db: DatabaseSync, provider: Provider, nativeRef: string): LinearTicket[] {
  const rows = stmt(db, `${SESSION_TICKETS} WHERE s.provider = ? AND s.native_ref = ? ${CREATION_ORDER}`).all(provider, nativeRef)
  return (rows as unknown as TicketRow[]).map(fromRow)
}

/**
 * Ids of linked tickets not completed or canceled, at most `limit`: those the refresh lookup asked about least lately
 * first (never asked, first of all), then the newest linked, so every open ticket gets its turn.
 */
export function openTicketIds(db: DatabaseSync, limit: number): string[] {
  const rows = stmt(
    db,
    `SELECT t.id FROM linear_tickets t JOIN session_tickets s ON s.ticket_id = t.id
     WHERE t.status_type IS NULL OR t.status_type NOT IN ('completed', 'canceled')
     ORDER BY t.refreshed_at ASC NULLS FIRST, s.created_at DESC, s.rowid DESC LIMIT ?`,
  ).all(limit) as { id: string }[]
  return rows.map((r) => r.id)
}

export interface TicketScan {
  path: string
  scannedTo: number
  scannedAt: number
}

/** Where each of a session's records was last read to for tickets, and when; [] when none ever was. */
export function ticketScans(db: DatabaseSync, provider: Provider, nativeRef: string): TicketScan[] {
  return stmt(
    db,
    'SELECT path, scanned_to AS scannedTo, scanned_at AS scannedAt FROM ticket_scans WHERE provider = ? AND native_ref = ? ORDER BY rowid',
  ).all(provider, nativeRef) as unknown as TicketScan[]
}

/** Where one of a session's records was read to, and when (0: read it again next pass). */
export function setTicketScan(db: DatabaseSync, provider: Provider, nativeRef: string, path: string, scannedTo: number, at: number): void {
  stmt(
    db,
    `INSERT INTO ticket_scans (provider, native_ref, path, scanned_to, scanned_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (provider, native_ref, path) DO UPDATE SET scanned_to = excluded.scanned_to, scanned_at = excluded.scanned_at`,
  ).run(provider, nativeRef, path, scannedTo, at)
}

/**
 * Marks a session's records read at `at` where they were, for a session whose records could not be found (none yet,
 * or an error): it gives its place to others until it moves again. One with no scan yet gets one with an empty path.
 */
export function keepTicketScans(db: DatabaseSync, provider: Provider, nativeRef: string, at: number): void {
  const kept = stmt(db, 'UPDATE ticket_scans SET scanned_at = ? WHERE provider = ? AND native_ref = ?').run(at, provider, nativeRef)
  if (Number(kept.changes) === 0) setTicketScan(db, provider, nativeRef, '', 0, at)
}

/** Forgets a session's scans of records other than `paths`: a record replaced at another path, an empty-path mark. */
export function forgetTicketScans(db: DatabaseSync, provider: Provider, nativeRef: string, paths: string[]): void {
  stmt(db, 'DELETE FROM ticket_scans WHERE provider = ? AND native_ref = ? AND path NOT IN (SELECT value FROM json_each(?))').run(
    provider,
    nativeRef,
    JSON.stringify(paths),
  )
}

/**
 * Removes the scans of the sessions no pass reads any more, once the newest of a session's scans was made before
 * `cutoff` (epoch ms); returns how many rows. A session that is gone (no outside row and no run), or only dismissed,
 * which ticketScanCandidates below never takes. Judged by session, so its rows go together or not at all: a path marked
 * to be read again (scanned_at 0) follows its session's last read. They wait out the window because a session can come
 * back: the watcher drops a listed row that turned out excluded and lists it again later, and its record is then read
 * on from where it was instead of from the start. Kept in step with that query: a session it does take keeps its scans
 * however long idle, since one without a scan reads as never scanned, so its whole record would be read again on the
 * next pass and the rows written back.
 */
export function pruneTicketScans(db: DatabaseSync, cutoff: number): number {
  const { changes } = stmt(
    db,
    `DELETE FROM ticket_scans
     WHERE (SELECT max(s.scanned_at) FROM ticket_scans s WHERE s.provider = ticket_scans.provider AND s.native_ref = ticket_scans.native_ref) < ?
       AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.provider = ticket_scans.provider AND r.native_ref = ticket_scans.native_ref)
       AND NOT EXISTS (
         SELECT 1 FROM external_sessions es WHERE es.provider = ticket_scans.provider AND es.native_ref = ticket_scans.native_ref
           AND es.state != 'dismissed')`,
  ).run(cutoff)
  return Number(changes)
}

type SessionRef = { provider: Provider; nativeRef: string }

/**
 * Each session's newest activity (epoch ms), as the ticket scan judges it: external_sessions not dismissed (its own or
 * its record's), and runs with a native_ref, a session in both counted once at its newest.
 */
const SESSION_ACTIVITY = `
  SELECT provider, native_ref, max(activity) AS activity FROM (
    SELECT provider, native_ref, max(last_activity_at, coalesce(record_activity_at, 0)) AS activity
    FROM external_sessions WHERE state != 'dismissed'
    UNION ALL
    SELECT provider, native_ref, coalesce(last_event_at, started_at, 0) FROM runs WHERE native_ref IS NOT NULL
  ) GROUP BY provider, native_ref`

/**
 * Sets the scans of `providers`' sessions active since `since` (epoch ms) back to their records' start, to be read
 * again from there on the next passes; returns how many rows. The scans of sessions idle since then are kept.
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
 * Sessions of `providers` to read for tickets, at most `limit`. First those whose activity is newer than the oldest
 * scan of their records (or never scanned), newest first: external_sessions not dismissed, and runs with a native_ref,
 * a session in both counted once at its newest activity. Then, in the slots left, those whose record shows background
 * jobs that still count as of `now` (a background subagent writes its own record, which moves neither the session's
 * activity nor its record's), newest first, so polling jobs never starves a session not yet read. Jobs count as every
 * reader counts them (liveJobs, then liveBackgroundJobs): not once the session's process is known gone unless Orbit
 * drives it, nor once neither its record nor an agent was written within BACKGROUND_STALE_AFTER_MS; the list clears
 * when the jobs end.
 */
export function ticketScanCandidates(db: DatabaseSync, limit: number, providers: Provider[], now: number): SessionRef[] {
  const wanted = JSON.stringify(providers)
  const moved = stmt(
    db,
    `SELECT a.provider, a.native_ref AS nativeRef FROM (${SESSION_ACTIVITY}) a
     LEFT JOIN (SELECT provider, native_ref, min(scanned_at) AS scanned_at FROM ticket_scans GROUP BY provider, native_ref) s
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
