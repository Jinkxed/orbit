import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import { isTicketId, ticketDisplayType, ticketDone, type LinearTicket } from '../../shared/tickets'
import type { Run } from '../../shared/types'
import { sessionTicketKey, ticketsBySession } from '../store/tickets'
import { issueWorkspace } from '../tickets/parse'

// Send just enough to open the verified issue. Slugs can contain private titles.
function badges(tickets: LinearTicket[]) {
  const items = []
  let total = 0
  let done = 0
  let working = false
  let remaining = 8_000 // Leave room for the session in a 64 KB reply, even for bulk creations.
  for (const ticket of tickets) {
    const { id, url } = ticket
    if (!url || !isTicketId(id)) continue
    const workspace = issueWorkspace(url, id)
    if (!workspace || !/^[a-zA-Z0-9_-]+$/.test(workspace)) continue
    const state = ticketDisplayType(ticket)
    total++
    if (state === 'started') working = true
    if (ticketDone({ statusType: state })) done++
    const link = { id, workspace, state }
    const bytes = Buffer.byteLength(JSON.stringify(link)) + 1
    if (bytes <= remaining) {
      items.push(link)
      remaining -= bytes
    }
  }
  if (!items.length) return
  const wire = { items, total, done, working }
  const json = JSON.stringify(wire)
  return { wire, bytes: Buffer.byteLength(json), digest: createHash('sha256').update(json).digest('base64url') }
}

// Home and conversations share cached results, including sessions without tickets.
const cache = new WeakMap<object, ReturnType<typeof badges>>()

export function mobileTickets(db: DatabaseSync, entries: { run: Run }[]) {
  const missing = []
  const keys = []
  for (const { run } of entries) {
    const key = sessionTicketKey(db, run.provider, run.nativeRef!)
    keys.push(key)
    if (!cache.has(key)) missing.push({ provider: run.provider, nativeRef: run.nativeRef! })
  }
  if (missing.length) {
    const tickets = ticketsBySession(db, missing)
    for (const { provider, nativeRef } of missing) {
      const linked = tickets.get(sessionRefKey(provider, nativeRef))
      cache.set(sessionTicketKey(db, provider, nativeRef), linked && badges(linked))
    }
  }
  return keys.map(key => cache.get(key))
}

// Fit the menu after the transcript. A bulk creation must not shorten message history.
export function threadTickets(db: DatabaseSync, run: Run, page: object, remaining: number) {
  const [badges] = mobileTickets(db, [{ run }])
  if (!badges) return
  const { wire, bytes } = badges
  const field = ',"tickets":'.length
  if (bytes + field <= remaining) return wire
  // The transcript reserves worst-case framing per row. Reclaim that slack before trimming.
  remaining = 64_000 - Buffer.byteLength(JSON.stringify(page)) - field
  if (bytes <= remaining) return wire
  const items = []
  remaining -= Buffer.byteLength(JSON.stringify({ ...wire, items: [] }))
  for (const item of wire.items) {
    remaining -= Buffer.byteLength(JSON.stringify(item)) + (items.length ? 1 : 0)
    if (remaining < 0) break
    items.push(item)
  }
  return items.length ? { ...wire, items } : undefined
}
