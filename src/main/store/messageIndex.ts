import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import { searchTerms } from '../../shared/text'
import { hasTrigram, messageExcerpt, recordedMessageText } from '../../shared/search'
import type { NormalizedEvent, SessionHit } from '../../shared/types'
import { stmt, transaction } from './sqlite'
import { phrase } from './sessionIndex'
import { getSetting, setSetting } from './settings'

type Message = Extract<NormalizedEvent, { type: 'message' }>
const CURSOR = 'search.messagesThrough'
const BATCH = 256

type Excerpt = () => NonNullable<SessionHit['message']>

// For a guarded plugin draft the original instruction is stored separately, even if
// it quotes the reference banner itself. Never search the appended reference payload.
function textOf(db: DatabaseSync, id: number | bigint, event: Message): string {
  if (event.requiresFreshInputs && !event.composerRequest) {
    const row = stmt(db, 'SELECT r.instruction FROM events e JOIN runs r ON r.id = e.run_id WHERE e.rowid = ? AND e.seq = 1').get(id)
    if (typeof row?.instruction === 'string') return recordedMessageText({ ...event, composerRequest: row.instruction })
  }
  return recordedMessageText(event)
}

/** Called inside the event's transaction. Only tokens are stored, not a second copy of the conversation. */
export function indexMessage(db: DatabaseSync, id: number | bigint, event: Message): void {
  const text = textOf(db, id, event)
  if (text) stmt(db, 'INSERT OR REPLACE INTO message_search_fts(rowid, text) VALUES (?, ?)').run(id, text)
}

export const indexingMessages = (db: DatabaseSync, query: string) =>
  Number(getSetting(db, CURSOR)) > 0 && searchTerms(query).some(hasTrigram)

export function prepareMessageIndex(db: DatabaseSync): void {
  if (getSetting(db, CURSOR) !== null) return
  const last = Number(stmt(db, 'SELECT max(rowid) AS last FROM events').get()?.last)
  setSetting(db, CURSOR, String(last ? last + 1 : 0))
}

/** Walk pre-upgrade events newest first, committing the next upper bound with each batch.
 * New events are already indexed at append, even while this is paused or after it finishes. */
export function fillMessageBatch(db: DatabaseSync): boolean {
  const cursor = getSetting(db, CURSOR)
  if (!cursor || cursor === '0') return false
  return transaction(db, () => {
    const rows = stmt(db, `SELECT rowid, CASE WHEN type = 'message' THEN payload END AS message
      FROM events WHERE rowid < ? ORDER BY rowid DESC LIMIT ?`)
    let next = 0
    let count = 0
    let chars = 0
    for (const row of rows.iterate(Number(cursor), BATCH)) {
      count++
      if (typeof row.message === 'string') {
        const event = JSON.parse(row.message) as Message
        indexMessage(db, Number(row.rowid), event)
        chars += row.message.length
      }
      if (count === BATCH || chars >= 128_000) {
        next = Number(row.rowid)
        break
      }
    }
    setSetting(db, CURSOR, String(next))
    return next > 0
  })
}

/** Walk the posting list newest first. Load bodies only for candidates in scope, stopping
 * after a palette of unique sessions and any matching excerpts for higher-ranked title hits. */
export async function messageMatches(db: DatabaseSync, terms: string[], limit: number, folder?: string, signal?: AbortSignal) {
  const matches = new Map<string, Excerpt>()
  const indexed = terms.filter(hasTrigram)
  if (!indexed.length || limit <= 0) return { matches }
  const short = terms.filter(term => !hasTrigram(term)).map(term => term.toLowerCase())
  const join = folder === undefined ? '' : 'JOIN runs r ON r.id = e.run_id'
  // Count out-of-scope candidates toward the batch too. A common term may have few
  // hits in this folder or alongside a short word. Never hold a SQLite cursor across a yield.
  const scopedRun = folder === undefined ? 'e.run_id' : "CASE WHEN rtrim(nullif(r.folder, ''), '/') = rtrim(?, '/') THEN e.run_id END"
  const rows = stmt(db, `SELECT f.rowid AS id, ${scopedRun} AS run FROM message_search_fts f
    JOIN events e ON e.rowid = f.rowid ${join}
    WHERE message_search_fts MATCH ? AND f.rowid < ? ORDER BY f.rowid DESC LIMIT ?`)
  const query = indexed.map(phrase).join(' AND ')
  const args = [...(folder === undefined ? [] : [folder]), query]
  const read = stmt(db, 'SELECT payload FROM events WHERE rowid = ?')
  function consider(run: string, id: number) {
    if (matches.has(run)) return
    // Fully indexed queries need no payload until the session survives ranking.
    const load = () => {
      const event = JSON.parse(String(read.get(id)!.payload)) as Message
      return { role: event.role, text: textOf(db, id, event) }
    }
    const checked = short.length ? load() : null
    if (checked) {
      const lower = checked.text.toLowerCase()
      if (!short.every(term => lower.includes(term))) return
    }
    matches.set(run, () => {
      const { role, text } = checked ?? load()
      return messageExcerpt(role, text, terms)
    })
  }

  let before = Number.MAX_SAFE_INTEGER
  while (matches.size < limit) {
    let count = 0
    for (const row of rows.iterate(...args, before, BATCH)) {
      count++
      before = Number(row.id)
      if (typeof row.run === 'string') consider(row.run, before)
      if (matches.size >= limit) break
    }
    if (matches.size >= limit) break
    if (count < BATCH) return { matches }
    await yieldToEventLoop()
    if (signal?.aborted) return { matches }
  }

  // A title can outrank the newest message hits. Only probe the sessions that
  // actually survived ranking. Count skipped rows toward the same budget across runs.
  async function complete(ids: string[]) {
    const older = stmt(db, `SELECT e.rowid AS id, e.seq, CASE WHEN e.rowid < ? THEN EXISTS(
      SELECT 1 FROM message_search_fts f WHERE f.rowid = e.rowid AND message_search_fts MATCH ?
    ) END AS hit FROM events e WHERE run_id = ? AND type = 'message' AND seq < ?
      ORDER BY seq DESC LIMIT ?`)
    let budget = 0
    for (const run of ids) {
      let seq = Number.MAX_SAFE_INTEGER
      while (!matches.has(run)) {
        if (!budget) {
          await yieldToEventLoop()
          if (signal?.aborted) return
          budget = BATCH
        }
        for (const row of older.iterate(before, query, run, seq, budget)) {
          budget--
          seq = Number(row.seq)
          if (row.hit) consider(run, Number(row.id))
          if (matches.has(run)) break
        }
        if (budget) break
      }
    }
  }
  return { matches, complete }
}

/** A single yielding backfill. Show, restore and focus can all resume it. */
export function resumeMessageIndex(db: DatabaseSync, visible: () => boolean): () => void {
  let scheduled = false
  let done = false
  function resume() {
    if (scheduled || done || !visible()) return
    scheduled = true
    setImmediate(() => {
      scheduled = false
      if (!visible()) return
      try {
        done = !fillMessageBatch(db)
        if (!done) resume()
      } catch (error) {
        console.warn('[search] Could not index older messages', error)
      }
    })
  }
  return resume
}
