import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import type { Found, LinearTicket, TicketFinds, TicketState, TicketStateType } from '../../shared/tickets'
import type { Provider } from '../../shared/types'
import { groupBy, stmt, transaction } from './db'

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
