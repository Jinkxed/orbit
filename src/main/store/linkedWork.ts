import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { LinkedWork, LinkedWorkSource, NonSessionKind } from '../../shared/linkedWork'
import { orbitUrl, parseOrbitTarget, SESSION_ID } from '../../shared/orbitLinks'
import type { Provider } from '../../shared/types'
import { afterCommit, stmt } from './sqlite'

const OPAQUE_ID = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const INVALID_KEY = /[\u0000-\u001f\u007f\ud800-\udfff]/u

function targetOf(url: string) {
  return typeof url === 'string' ? parseOrbitTarget(url) : null
}

function canonicalUrl(url: string): string | null {
  const target = targetOf(url)
  return target && orbitUrl(target)
}

function endpoints(from: string, to: string): [string, string] {
  const first = canonicalUrl(from)
  const second = canonicalUrl(to)
  if (!first || !second) throw new Error('Invalid linked work address')
  if (first === second) throw new Error('Linked work requires two distinct addresses')
  return [first, second]
}

function orderedPair(from: string, to: string): [string, string] {
  return from < to ? [from, to] : [to, from]
}

function usesLiteralId(kind: NonSessionKind, id: string): boolean {
  return kind !== 'site' && kind !== 'project' && SESSION_ID.test(id) && !OPAQUE_ID.test(id)
}

export function existingObjectUrl(db: DatabaseSync, kind: NonSessionKind, key: string): string | null {
  if (usesLiteralId(kind, key)) return orbitUrl({ kind, id: key })
  const id = stmt(db, 'SELECT id FROM orbit_object_ids WHERE kind = ? AND object_key = ?').get(kind, key)?.id
  return typeof id === 'string' ? orbitUrl({ kind, id }) : null
}

/** Issue or reuse the address for a trusted local key. Keep provider and composite keys in the registry. */
export function objectUrl(db: DatabaseSync, kind: NonSessionKind, key: string): string {
  if (typeof key !== 'string' || !key.trim() || INVALID_KEY.test(key)) throw new Error('Invalid local object key')
  if (!orbitUrl({ kind, id: '_' })) throw new Error('Invalid local object kind')
  for (;;) {
    const saved = existingObjectUrl(db, kind, key)
    if (saved) return saved
    const id = `local_${randomUUID()}`
    // On a conflict, reuse the winner for this key or generate a new ID if it belongs to another key.
    const inserted = stmt(db, `INSERT INTO orbit_object_ids (kind, id, object_key)
      VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`).get(kind, id, key)
    if (inserted) return orbitUrl({ kind, id })!
  }
}

/** Decode an address for a local resolver. Existence and access are checked by that resolver. */
export function objectKey(db: DatabaseSync, url: string): string | null {
  const target = targetOf(url)
  if (!target || target.kind === 'session') return null
  const { kind, id } = target
  if (usesLiteralId(kind, id)) return id
  if (!OPAQUE_ID.test(id)) return null
  const row = stmt(db, 'SELECT object_key FROM orbit_object_ids WHERE kind = ? AND id = ?').get(kind, id)
  return typeof row?.object_key === 'string' ? row.object_key : null
}

const READ_LINKS = `
  SELECT second_url AS url, source FROM linked_work WHERE first_url = ? AND dismissed = 0
  UNION ALL
  SELECT first_url AS url, source FROM linked_work WHERE second_url = ? AND dismissed = 0
  ORDER BY url`

function linksAt(db: DatabaseSync, address: string): LinkedWork[] {
  return stmt(db, READ_LINKS).all(address, address) as unknown as LinkedWork[]
}

/** A trusted local lookup. Other consumers must scope both the requested address and the returned neighbors. */
export function linkedWork(db: DatabaseSync, url: string): LinkedWork[] {
  const address = canonicalUrl(url)
  return address ? linksAt(db, address) : []
}

function saveLink(db: DatabaseSync, from: string, to: string, source: LinkedWorkSource): boolean {
  return stmt(db, `
    INSERT INTO linked_work (first_url, second_url, source) VALUES (?, ?, ?)
    ON CONFLICT (first_url, second_url) DO UPDATE SET source = excluded.source, dismissed = 0
    WHERE linked_work.dismissed = 1 AND excluded.source = 'manual'`)
    .run(...orderedPair(from, to), source).changes !== 0
}

/** Trusted persistence. Only a manual addition can restore a dismissed link. */
export function linkWork(db: DatabaseSync, from: string, to: string, source: LinkedWorkSource): boolean {
  if (source !== 'manual' && source !== 'agent') throw new Error('Invalid linked work source')
  return saveLink(db, ...endpoints(from, to), source)
}

/** Dismiss an existing relationship in either direction, keeping both objects and the dismissal. */
export function unlinkWork(db: DatabaseSync, from: string, to: string): boolean {
  return stmt(db, 'UPDATE linked_work SET dismissed = 1 WHERE first_url = ? AND second_url = ? AND dismissed = 0')
    .run(...orderedPair(...endpoints(from, to))).changes !== 0
}

type LinkMove = { previous: string; replacement: string; neighbors: string[] }
const listeners = new WeakMap<DatabaseSync, (move: LinkMove) => void>()
export function onSessionLinksMoved(db: DatabaseSync, notify: (move: LinkMove) => void) {
  listeners.set(db, notify)
}

/** Move both live links and their dismissal records within the native ref change's transaction. */
export function rekeySessionLinks(db: DatabaseSync, provider: Provider, previousRef: string, replacementRef: string): void {
  const previous = orbitUrl({ kind: 'session', provider, ref: previousRef })
  const replacement = orbitUrl({ kind: 'session', provider, ref: replacementRef })
  if (!previous || !replacement) return

  const removed = stmt(db, `DELETE FROM linked_work WHERE first_url = ? OR second_url = ?
    RETURNING first_url, second_url, source, dismissed`).all(previous, previous) as unknown as {
    first_url: string; second_url: string; source: LinkedWorkSource; dismissed: number
  }[]
  const neighbors: string[] = []
  for (const row of removed) {
    const neighbor = row.first_url === previous ? row.second_url : row.first_url
    if (neighbor === replacement) continue
    neighbors.push(neighbor)
    // Keep the destination's provenance on a duplicate. Either dismissal suppresses it.
    stmt(db, `INSERT INTO linked_work (first_url, second_url, source, dismissed) VALUES (?, ?, ?, ?)
      ON CONFLICT (first_url, second_url) DO UPDATE SET dismissed = 1
      WHERE excluded.dismissed = 1 AND linked_work.dismissed = 0`)
      .run(...orderedPair(replacement, neighbor), row.source, row.dismissed)
  }
  afterCommit(db, () => listeners.get(db)?.({ previous, replacement, neighbors }))
}

/** Trusted host policy for one caller. Both checks use current scope and canonical URLs. */
export interface ReviewedLinkScope {
  canRead(url: string): boolean
  canLink(from: string, to: string): boolean
}

/** An agent can see a relationship only when both objects are already readable to its caller. */
export function reviewedLinkedWork(db: DatabaseSync, url: string, scope: Pick<ReviewedLinkScope, 'canRead'>): LinkedWork[] {
  const address = canonicalUrl(url)
  if (!address || scope.canRead(address) !== true) return []
  return linksAt(db, address).filter((link) => scope.canRead(link.url) === true)
}

/** Accept only a currently authorized match or an approved proposal. Never carry approval in a link row. */
export function linkReviewedWork(db: DatabaseSync, from: string, to: string, scope: ReviewedLinkScope): boolean {
  const [first, second] = endpoints(from, to)
  if (scope.canRead(first) !== true || scope.canRead(second) !== true || scope.canLink(first, second) !== true) return false
  return saveLink(db, first, second, 'agent')
}
