import { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { phrase } from './sessionIndex'
import { stmt, transaction } from './sqlite'

/** The desktop palette limits the entire query to this many UTF-16 units. */
export const MESSAGE_QUERY_MAX = 200
export const INLINE_MESSAGE_CHARS = 8 * 1024
const SEGMENT_CHARS = 16 * 1024
// A V8 string cannot fill this many segments, even after aligning surrogate pairs.
const SEGMENTS_PER_EVENT = 65536n
const SLOT_END = (1n << 63n) - 1n
const slot = (event: number) => {
  const start = BigInt(event) * SEGMENTS_PER_EVENT
  return start < SLOT_END ? start : SLOT_END
}
const scope = (key: number) => `scope : ${phrase(`r${key}r`)} AND `
const queryOf = (word: string) => `text : ${phrase(word)}`
const first = (db: DatabaseSync, sql: string, ...args: (string | number | bigint)[]) =>
  stmt(db, sql).get(...args)

function segment(text: string, from: number, overlap = MESSAGE_QUERY_MAX) {
  const lowSurrogate = (at: number) => (text.charCodeAt(at) & 0xfc00) === 0xdc00
  let next = Math.min(text.length, from + SEGMENT_CHARS)
  if (lowSurrogate(next)) next++
  let end = Math.min(text.length, next + overlap)
  if (lowSurrogate(end)) end++
  return { next, text: text.slice(from, end) }
}

export function enqueueLargeMessage(db: DatabaseSync, id: number | bigint) {
  stmt(db, `INSERT OR IGNORE INTO large_messages (id, run_id, next, pending_folder)
    SELECT e.rowid, e.run_id, 0, r.folder FROM events e JOIN message_search_runs r ON r.run_id = e.run_id
    WHERE e.rowid = ?`).run(id)
}

export const hasLargeMessages = (db: DatabaseSync) => !!first(db, 'SELECT 1 FROM large_messages LIMIT 1')

export const hasPendingLarge = (db: DatabaseSync, folder: string) => !!first(db,
  "SELECT 1 FROM large_messages WHERE pending_folder = rtrim(?, '/') AND next IS NOT NULL LIMIT 1", folder)

export const hasLargePostings = (db: DatabaseSync, terms: string[]) => terms.every(term => !!first(db,
  'SELECT 1 FROM large_message_fts WHERE large_message_fts MATCH ? LIMIT 1', queryOf(term)))

type LoadText = (id: number) => string | undefined
type Pending = { id: number; next: number; segment: number; key: number }
const work = new WeakMap<DatabaseSync, { id: number; segment: number; text: string }>()

/** One posting write per transaction. The original event is the only durable copy of the message text. */
export function fillLargeMessage(db: DatabaseSync, load: LoadText): boolean {
  return transaction(db, () => {
    const pending = first(db, `SELECT l.id, l.next, l.segment, r.key
      FROM large_messages l CROSS JOIN message_search_runs r ON r.run_id = l.run_id
      WHERE l.next IS NOT NULL ORDER BY l.id LIMIT 1`) as Pending | undefined
    if (!pending) return false
    const { id, next, segment: index, key } = pending
    const cached = work.get(db)
    const text = cached?.id === id && cached.segment === index ? cached.text : load(id) ?? ''
    const part = segment(text, next)
    stmt(db, 'INSERT INTO large_message_fts(rowid, text, scope) VALUES (?, ?, ?)').run(slot(id) + BigInt(index), part.text, `r${key}r`)
    const more = part.next < text.length
    stmt(db, 'UPDATE large_messages SET next = ?, segment = ?, pending_folder = iif(?, pending_folder, NULL) WHERE id = ?')
      .run(more ? part.next : null, index + 1, Number(more), id)
    if (more) work.set(db, { id, segment: index + 1, text })
    else work.delete(db)
    return true
  })
}

interface Range { before: number; after: number; run?: string; key?: number; includePending: boolean }

/** Pending events share the normal, exact run scope. Finished events seek on the first term's postings. */
export function readLargeCandidate(db: DatabaseSync, word: string, { before, after, run, key, includePending }: Range) {
  const pending = !includePending ? undefined : run === undefined
    ? first(db, 'SELECT id FROM large_messages WHERE next IS NOT NULL AND id < ? AND id > ? ORDER BY id DESC LIMIT 1', before, after)
    : first(db, 'SELECT id FROM large_messages WHERE run_id = ? AND next IS NOT NULL AND id < ? AND id > ? ORDER BY id DESC LIMIT 1', run, before, after)
  const floor = Math.max(Number(pending?.id ?? 0), after)
  const posting = floor + 1 < before && first(db, `SELECT rowid / 65536 AS id FROM large_message_fts
    WHERE large_message_fts MATCH ? AND rowid < ? AND rowid >= ? ORDER BY rowid DESC LIMIT 1`,
    (key === undefined ? '' : scope(key)) + queryOf(word), slot(before), slot(floor + 1))
  if (!posting) return pending && { id: Number(pending.id), pending: true }
  const id = Number(posting.id)
  const row = first(db, 'SELECT next FROM large_messages WHERE id = ?', id)
  return { id, pending: row?.next !== null }
}

export function remainingLargeTerms(db: DatabaseSync, id: number, terms: string[]): boolean {
  return terms.every(term => !!first(db, `SELECT 1 FROM large_message_fts
    WHERE large_message_fts MATCH ? AND rowid >= ? AND rowid < ? LIMIT 1`, queryOf(term), slot(id), slot(id + 1)))
}

/** Match an unindexed message with the very same tokenizer, including SQLite's Unicode case folding.
 * ASCII sections can use literal substring checks. No scratch index is held across a yield. */
export async function pendingLargeTerms(text: string, terms: string[], signal?: AbortSignal): Promise<boolean> {
  let pending = terms
  let from = 0
  let chunks = 0
  const overlap = Math.max(MESSAGE_QUERY_MAX, ...terms.map(term => term.length))
  while (from < text.length && !signal?.aborted) {
    const part = segment(text, from, overlap)
    from = part.next
    if (/^[\x01-\x7f]*$/.test(part.text) && pending.every(term => /^[\x01-\x7f]*$/.test(term))) {
      const lower = part.text.toLowerCase()
      pending = pending.filter(term => !lower.includes(term.toLowerCase()))
    } else {
      const scratch = new DatabaseSync(':memory:')
      try {
        scratch.exec("CREATE VIRTUAL TABLE terms USING fts5(text, tokenize = 'trigram')")
        scratch.prepare('INSERT INTO terms VALUES (?)').run(part.text)
        pending = pending.filter(term => !scratch.prepare('SELECT 1 FROM terms WHERE terms MATCH ?').get(queryOf(term)))
      } finally {
        scratch.close()
      }
    }
    if (!pending.length) return true
    if (++chunks % 4 === 0 && from < text.length) await yieldToEventLoop()
  }
  return false
}
