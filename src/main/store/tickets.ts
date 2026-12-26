import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import { isTicketId, type Found, type LinearTicket, type TicketFinds, type TicketLookup, type TicketState, type TicketStateType } from '../../shared/tickets'
import { httpUrl } from '../../shared/urls'
import type { Provider } from '../../shared/types'
import { isIssueUrl, issueWorkspace } from '../tickets/parse'
import type { SessionRef } from './scans'
import { afterCommit, groupBy, stmt, transaction } from './sqlite'

// Stable across run events and thread polls. Drop only the affected session's
// key after commit, including when a move displaces the previous owner.
const ticketKeys = new WeakMap<DatabaseSync, Map<string, object>>()

export function sessionTicketKey(db: DatabaseSync, provider: Provider, nativeRef: string): object {
  let keys = ticketKeys.get(db)
  if (!keys) ticketKeys.set(db, keys = new Map())
  const ref = sessionRefKey(provider, nativeRef)
  let key = keys.get(ref)
  if (!key) keys.set(ref, key = {})
  return key
}

const revisions = new WeakMap<DatabaseSync, number>()

/** Changes after a link or one of its displayed fields commits. */
export const sessionTicketsRevision = (db: DatabaseSync) => revisions.get(db) ?? 0

function changedLinks(db: DatabaseSync, owner: SessionRef, updated?: SessionRef[]) {
  afterCommit(db, () => {
    ticketKeys.get(db)?.delete(sessionRefKey(owner.provider, owner.nativeRef))
    revisions.set(db, sessionTicketsRevision(db) + 1)
    updated?.push(owner)
  })
}

// A session can report a change to another session's ticket. Capture its owner before a move can replace it.
function noteOwner(db: DatabaseSync, id: string, updated?: SessionRef[]): void {
  if (!updated && !ticketKeys.has(db)) return
  const owner = stmt(db, 'SELECT provider, native_ref AS nativeRef FROM session_tickets WHERE ticket_id = ?').get(id) as SessionRef | undefined
  if (owner) changedLinks(db, owner, updated)
}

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

/** A link lookup can omit either field. Keep the date Linear gave each one. */
type DatedTicket = LinearTicket & { titleUpdatedAt: string | null; descriptionUpdatedAt: string | null }
/** The time its state held (epoch ms, null until a state was taken). */
type Stored = DatedTicket & { stateAt: number | null }
type TicketRecord = Stored & { uuid: string | null; keyAt: number | null; refreshedAt: number | null }

const storedTicket = (db: DatabaseSync, id: string): TicketRecord | null => {
  const row = stmt(db, 'SELECT * FROM linear_tickets WHERE id = ?').get(id) as
    | (TicketRow & { title_updated_at: string | null; description_updated_at: string | null; state_at: number | null;
        uuid: string | null; key_at: number | null; refreshed_at: number | null })
    | undefined
  return row ? {
    ...fromRow(row), titleUpdatedAt: row.title_updated_at, descriptionUpdatedAt: row.description_updated_at,
    stateAt: row.state_at, uuid: row.uuid, keyAt: row.key_at, refreshedAt: row.refreshed_at,
  } : null
}

const aliasFor = (db: DatabaseSync, id: string): string | undefined =>
  (stmt(db, 'SELECT ticket_id FROM linear_ticket_aliases WHERE prior_id = ?').get(id) as { ticket_id: string } | undefined)?.ticket_id

/** The fields a ticket shows, for telling whether a write changed anything. */
const shown = (t: LinearTicket): string => JSON.stringify([t.title, t.description, t.url, t.status, t.statusType, t.updatedAt])

// Undated content only fills gaps in a dated record.
const olderThan = (a: string | null, b: string | null): boolean => b !== null && (a === null || Date.parse(a) < Date.parse(b))
const later = (a: number | null, b: number | null): number | null => a === null ? b : b === null ? a : Math.max(a, b)

function saveTicket(db: DatabaseSync, t: TicketRecord): void {
  stmt(db, `INSERT INTO linear_tickets (id, uuid, title, description, url, status, status_type, updated_at,
      title_updated_at, description_updated_at, state_at, key_at, refreshed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET uuid = excluded.uuid,
    title = excluded.title, description = excluded.description, url = excluded.url, status = excluded.status,
    status_type = excluded.status_type, updated_at = excluded.updated_at, title_updated_at = excluded.title_updated_at,
    description_updated_at = excluded.description_updated_at, state_at = excluded.state_at,
    key_at = excluded.key_at, refreshed_at = excluded.refreshed_at`).run(
    t.id, t.uuid, t.title, t.description, t.url, t.status, t.statusType, t.updatedAt,
    t.titleUpdatedAt, t.descriptionUpdatedAt, t.stateAt, t.keyAt, t.refreshedAt,
  )
}

/**
 * Use each field's latest observed value by Linear's updatedAt. An earlier result can still
 * fill a missing URL or description. State follows stateAt, so an undated state only fills a ticket
 * with no state yet. A new status named without a type clears the stored type.
 */
function merge(t: DatedTicket, stored: Stored | null, stateAt: number | null): Stored {
  const namesState = t.status !== null || t.statusType !== null
  if (!stored) return { ...t, stateAt: namesState ? stateAt : null }
  const titleSource = olderThan(t.titleUpdatedAt, stored.titleUpdatedAt) ? stored : t
  const details = t.description === null || olderThan(t.descriptionUpdatedAt, stored.descriptionUpdatedAt) ? stored : t
  const [latest, previous] = olderThan(t.updatedAt, stored.updatedAt) ? [stored, t] : [t, stored]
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
  return {
    id: t.id, title: titleSource.title, titleUpdatedAt: titleSource.titleUpdatedAt,
    description: details.description, descriptionUpdatedAt: details.descriptionUpdatedAt,
    url: latest.url ?? previous.url, updatedAt: latest.updatedAt, ...state,
  }
}

// Keys are workspace-local. Without two matching stable IDs, conflicting workspace
// paths cannot update each other, including old badges saved without a UUID.
function conflicts(stored: TicketRecord | null, uuid: string | null | undefined, url: string | null) {
  if (!stored) return false
  if (stored.uuid && uuid) return stored.uuid !== uuid
  // Until the page is known there is no workspace to compare. Only the UUID can prove a match.
  if (stored.uuid && !stored.url) return true
  // Adopting a UUID on a legacy badge needs positive workspace evidence.
  if (!url) return !!stored.uuid || !!(stored.url && uuid)
  if (!stored.url) return false
  return httpUrl(stored.url)?.pathname.split('/')[1] !== httpUrl(url)?.pathname.split('/')[1]
}

/**
 * Stores what a result said about a ticket (merge), its state as of Linear's updatedAt, else as of the result line's
 * time, else of unknown time. Returns the stored key and whether a displayed field changed.
 */
function writeTicket(db: DatabaseSync, { ticket, at, uuid, onlyIfKnown, fallbackTitle }: Found, updatedRows?: SessionRef[]): { id: string; changed: boolean } | null {
  const updated = ticket.updatedAt ? Date.parse(ticket.updatedAt) : NaN
  const observedAt = Number.isNaN(updated) ? at : updated
  const keyObservedAt = at ?? observedAt
  const alias = aliasFor(db, ticket.id)
  let stored = storedTicket(db, alias ?? ticket.id)
  if (onlyIfKnown && (!uuid || stored?.uuid !== uuid || alias)) return null
  // A URL-less legacy observation may come from any workspace. Keep it separate
  // from a verified UUID in either scan order, even when its timestamp is newer.
  if (stored && !stored.uuid && !stored.url && uuid) stored = null
  if (conflicts(stored, uuid, ticket.url)) return null
  const otherKeys = uuid && !alias && !onlyIfKnown
    ? stmt(db, 'SELECT id FROM linear_tickets WHERE uuid = ? AND id != ? LIMIT 2').all(uuid, ticket.id) as { id: string }[]
    : []
  let moved = false
  const other = otherKeys.length === 1 ? storedTicket(db, otherKeys[0].id) : null
  if (other) {
    const keyAt = other.keyAt ?? other.stateAt
    if (keyObservedAt !== null && (keyAt === null || keyObservedAt > keyAt)) {
      const canonical = moveTicket(db, other, ticket.id, uuid ?? null, ticket.url, keyObservedAt, updatedRows)
      if (!canonical) return null
      stored = canonical
      moved = true
    } else if (!stored) {
      stored = other
    }
  }
  const id = stored?.id ?? ticket.id
  const t = id === ticket.id ? ticket : { ...ticket, id, url: stored?.url ? null : movedUrl(ticket, id) }
  const content = {
    ...t,
    title: fallbackTitle && stored ? stored.title : t.title,
    titleUpdatedAt: fallbackTitle ? stored?.titleUpdatedAt ?? null : t.updatedAt,
    descriptionUpdatedAt: t.description === null ? null : t.updatedAt,
  }
  const next: TicketRecord = {
    ...merge(content, stored, observedAt),
    uuid: uuid ?? stored?.uuid ?? null,
    keyAt: later(stored?.keyAt ?? null, id === ticket.id ? keyObservedAt : null),
    refreshedAt: stored?.refreshedAt ?? null,
  }
  const changed = moved || !stored || shown(next) !== shown(stored)
  if (changed || next.titleUpdatedAt !== stored?.titleUpdatedAt || next.descriptionUpdatedAt !== stored?.descriptionUpdatedAt ||
      next.stateAt !== stored?.stateAt || next.keyAt !== stored?.keyAt || next.uuid !== stored?.uuid) saveTicket(db, next)
  if (changed) noteOwner(db, id, updatedRows)
  return { id, changed }
}

/**
 * Stores every ticket the record showed, `created` and `seen` alike (a newer state one session saw is kept even when
 * the session that created the ticket is read later), and links each `created` ticket to the session unless another
 * session holds it, as created when the find says, else at `at` (when the record was read). True when anything changed.
 */
export function recordTickets(db: DatabaseSync, provider: Provider, nativeRef: string, finds: TicketFinds, at: number, updated?: SessionRef[]): boolean {
  if (finds.created.length === 0 && finds.seen.length === 0) return false
  return transaction(db, () => {
    let changed = false
    for (const found of finds.created) {
      const written = writeTicket(db, found, updated)
      if (!written) continue
      if (written.changed) changed = true
      const linked = stmt(db, 'INSERT OR IGNORE INTO session_tickets (ticket_id, provider, native_ref, created_at) VALUES (?, ?, ?, ?)').run(
        written.id,
        provider,
        nativeRef,
        found.createdAt ?? at,
      )
      if (Number(linked.changes) > 0) {
        changed = true
        changedLinks(db, { provider, nativeRef }, updated)
      }
    }
    for (const found of finds.seen) if (writeTicket(db, found, updated)?.changed) changed = true
    return changed
  })
}

/**
 * The refresh lookup's answer. Every id it `asked` about is stamped refreshed at `at` (found or not, so the next
 * lookup asks about others first). A verified move keeps the original session link and any newer stored state.
 * The answer's state holds as of `at`, when the lookup started. True when a displayed field changed.
 */
export function applyTicketStates(db: DatabaseSync, asked: string[], states: TicketState[], at: number, updated?: SessionRef[]): boolean {
  return transaction(db, () => {
    const byLookup = groupBy(states, (s) => s.previousId ?? s.id)
    const moves = groupBy(states.filter((s) => s.previousId && s.previousId !== s.id), (s) => s.id)
    let changed = false
    for (const id of new Set(asked)) {
      const stored = storedTicket(db, id)
      if (!stored || (stored.refreshedAt !== null && stored.refreshedAt > at)) continue
      const answers = byLookup.get(id)
      const answer = answers?.length === 1 ? answers[0] : null
      stmt(db, 'UPDATE linear_tickets SET refreshed_at = ? WHERE id = ?').run(at, id)
      if (!answer || !isTicketId(answer.id)) continue
      const url = answer.url && isIssueUrl(answer.url, answer.id) ? answer.url : null
      if (conflicts(stored, answer.uuid, url)) continue
      let current = stored
      if (id !== answer.id) {
        if (moves.get(answer.id)?.length !== 1) continue
        const moved = moveTicket(db, stored, answer.id, answer.uuid ?? null, url, at, updated)
        if (!moved) continue
        current = moved
        changed = true
      }
      const takeState = (answer.status !== null || answer.statusType !== null) && (current.stateAt === null || at >= current.stateAt)
      const next = {
        ...current,
        ...(takeState ? { status: answer.status, statusType: answer.statusType, stateAt: at } : {}),
        url: current.keyAt !== null && current.keyAt > at ? current.url ?? url : url ?? current.url,
        uuid: current.uuid ?? answer.uuid ?? null,
        keyAt: later(current.keyAt, at),
        refreshedAt: later(current.refreshedAt, at),
      }
      saveTicket(db, next)
      if (current !== stored || shown(next) !== shown(current)) {
        changed = true
        noteOwner(db, next.id, updated)
      }
    }
    return changed
  })
}

function moveTicket(db: DatabaseSync, stored: TicketRecord, id: string, readUuid: string | null, readUrl: string | null, at: number, updated?: SessionRef[]): TicketRecord | null {
  const existing = storedTicket(db, id)
  const alias = aliasFor(db, id)
  const uuid = readUuid ?? stored.uuid
  if (alias && alias !== stored.id) return null
  if (conflicts(existing, uuid, readUrl ?? stored.url)) return null
  const existingIsNewer = existing?.keyAt != null && existing.keyAt > at
  const url = (existingIsNewer ? existing.url ?? readUrl : readUrl ?? existing?.url) ?? movedUrl(stored, id)
  const next: TicketRecord = {
    ...(existing ? merge(existing, stored, existing.stateAt) : stored),
    id, url, uuid: uuid ?? existing?.uuid ?? null,
    keyAt: later(existing?.keyAt ?? null, at),
    refreshedAt: later(stored.refreshedAt, existing?.refreshedAt ?? null),
  }
  saveTicket(db, next)
  stmt(db, 'DELETE FROM linear_ticket_aliases WHERE prior_id = ?').run(id)
  stmt(db, 'UPDATE linear_ticket_aliases SET ticket_id = ? WHERE ticket_id = ?').run(id, stored.id)
  stmt(db, 'INSERT INTO linear_ticket_aliases (prior_id, ticket_id) VALUES (?, ?)').run(stored.id, id)
  if (stmt(db, 'SELECT 1 FROM session_tickets WHERE ticket_id = ?').get(stored.id)) {
    noteOwner(db, id, updated)
    stmt(db, 'DELETE FROM session_tickets WHERE ticket_id = ?').run(id)
    stmt(db, 'UPDATE session_tickets SET ticket_id = ? WHERE ticket_id = ?').run(id, stored.id)
  }
  stmt(db, 'DELETE FROM linear_tickets WHERE id = ?').run(stored.id)
  return next
}

function movedUrl(ticket: LinearTicket, id: string): string | null {
  const workspace = ticket.url && issueWorkspace(ticket.url, ticket.id)
  if (!workspace) return null
  return `https://linear.app/${workspace}/issue/${id}`
}

const SESSION_TICKETS = `SELECT s.provider, s.native_ref, t.id, t.title, t.description, t.url, t.status, t.status_type, t.updated_at
  FROM session_tickets s JOIN linear_tickets t ON t.id = s.ticket_id`

/** Creation order: when each ticket was created, then the order the links were stored. */
const CREATION_ORDER = 'ORDER BY s.created_at, s.rowid'

/** Created tickets keyed by sessionRefKey, in creation order. A named patch uses the session index. */
export function ticketsBySession(db: DatabaseSync, refs?: SessionRef[]): Map<string, LinearTicket[]> {
  const filter = refs ? `WHERE (s.provider, s.native_ref) IN
    (SELECT value ->> 'provider', value ->> 'nativeRef' FROM json_each(?))` : ''
  const rows = stmt(db, `${SESSION_TICKETS} ${filter} ${CREATION_ORDER}`).all(...(refs ? [JSON.stringify(refs)] : [])) as unknown as (TicketRow & { provider: Provider; native_ref: string })[]
  const bySession = groupBy(rows, (r) => sessionRefKey(r.provider, r.native_ref))
  return new Map([...bySession].map(([key, list]) => [key, list.map(fromRow)]))
}

/** One session's created tickets, in creation order. */
export function ticketsForSession(db: DatabaseSync, provider: Provider, nativeRef: string): LinearTicket[] {
  const rows = stmt(db, `${SESSION_TICKETS} WHERE s.provider = ? AND s.native_ref = ? ${CREATION_ORDER}`).all(provider, nativeRef)
  return (rows as unknown as TicketRow[]).map(fromRow)
}

/**
 * Linked tickets not completed or canceled, at most `limit`: those the refresh lookup asked about least lately
 * first (never asked, first of all), then the newest linked, so every open ticket gets its turn.
 */
export function openTickets(db: DatabaseSync, limit: number): TicketLookup[] {
  return stmt(
    db,
    `SELECT t.id, t.uuid FROM linear_tickets t JOIN session_tickets s ON s.ticket_id = t.id
     WHERE t.status_type IS NULL OR t.status_type NOT IN ('completed', 'canceled')
     ORDER BY t.refreshed_at ASC NULLS FIRST, s.created_at DESC, s.rowid DESC LIMIT ?`,
  ).all(limit) as unknown as TicketLookup[]
}
