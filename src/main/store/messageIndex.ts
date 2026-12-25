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
const END = Number.MAX_SAFE_INTEGER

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

/** Upgrade the derived index through the usual resumable backfill. The event log is authoritative. */
export function prepareScopedMessageIndex(db: DatabaseSync): void {
  if (!stmt(db, "SELECT 1 FROM pragma_table_info('message_search_fts') WHERE name = 'text'").get() ||
      stmt(db, "SELECT 1 FROM pragma_table_info('message_search_fts') WHERE name = 'scope'").get()) return
  db.exec('DROP TABLE message_search_fts')
  const last = Number(stmt(db, 'SELECT max(rowid) AS last FROM events').get()?.last)
  setSetting(db, CURSOR, String(last ? last + 1 : 0))
}

// The delimiters make the trigram phrase exact: "r1r" cannot match "r11r".
const scopeToken = (key: number) => `r${key}r`

/** Called inside the event's transaction. Only tokens are stored, alongside its run's posting key. */
export function indexMessage(db: DatabaseSync, id: number | bigint, event: Message): void {
  const text = textOf(db, id, event)
  if (!text) return
  const { key } = stmt(db, `INSERT INTO message_search_runs(run_id, folder, last_id)
    SELECT e.run_id, rtrim(nullif(r.folder, ''), '/'), e.rowid FROM events e JOIN runs r ON r.id = e.run_id WHERE e.rowid = ?
    ON CONFLICT(run_id) DO UPDATE SET last_id = max(last_id, excluded.last_id)
    RETURNING key`).get(id) as { key: number }
  stmt(db, 'INSERT OR REPLACE INTO message_search_fts(rowid, text, scope) VALUES (?, ?, ?)').run(id, text, scopeToken(key))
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

interface MessageMatch { id: number; excerpt: Excerpt }

const GLOBAL_POSTINGS = `SELECT f.rowid AS id, e.run_id AS run FROM message_search_fts f
  CROSS JOIN events e ON e.rowid = f.rowid
  WHERE message_search_fts MATCH ? AND f.rowid < ? ORDER BY f.rowid DESC LIMIT ?`
const RUN_POSTINGS = `SELECT rowid AS id FROM message_search_fts
  WHERE message_search_fts MATCH ? AND rowid < ? AND rowid > ? ORDER BY rowid DESC LIMIT ?`
const FOLDER_RUNS = `SELECT key, run_id AS run, last_id AS last FROM message_search_runs
  WHERE folder = rtrim(?, '/') AND last_id < ? ORDER BY last_id DESC LIMIT ?`

/** Walk the newest postings, keeping at most one excerpt per run. SQLite does the scope intersection
 * through the same full-text index. Payloads are only needed for short terms and displayed excerpts. */
export async function messageMatches(db: DatabaseSync, terms: string[], limit: number, folder?: string, signal?: AbortSignal) {
  const matches = new Map<string, Excerpt>()
  const indexed = terms.filter(hasTrigram)
  if (!indexed.length || limit <= 0 || signal?.aborted) return { matches }
  const short = terms.filter(term => !hasTrigram(term)).map(term => term.toLowerCase())
  const query = `text : (${indexed.map(phrase).join(' AND ')})`
  const read = stmt(db, 'SELECT payload FROM events WHERE rowid = ?')

  function candidate(id: number): MessageMatch | undefined {
    const load = () => {
      const event = JSON.parse(String(read.get(id)!.payload)) as Message
      return { role: event.role, text: textOf(db, id, event) }
    }
    const checked = short.length ? load() : null
    if (checked) {
      const lower = checked.text.toLowerCase()
      if (!short.every(term => lower.includes(term))) return
    }
    return {
      id,
      excerpt: () => {
        const { role, text } = checked ?? load()
        return messageExcerpt(role, text, terms)
      },
    }
  }

  let budget = BATCH
  async function nextSlice() {
    await yieldToEventLoop()
    budget = BATCH
  }

  // At most one FTS intersection per run when all terms are indexed. In the mixed case, seek
  // to the next batch of postings in that run; the cursor is closed before a yield.
  async function newest(key: number, before: number, after: number): Promise<MessageMatch | undefined> {
    const rows = stmt(db, RUN_POSTINGS)
    const scoped = `scope : ${phrase(scopeToken(key))} AND ${query}`
    while (!signal?.aborted) {
      if (!budget) await nextSlice()
      if (signal?.aborted) return
      const size = short.length ? budget : 1
      let count = 0
      for (const row of rows.iterate(scoped, before, after, size)) {
        count++
        before = Number(row.id)
        const hit = candidate(before)
        if (hit) {
          budget -= count
          return hit
        }
      }
      budget -= Math.max(count, 1)
      if (count < size) return
    }
  }

  let before = END
  if (folder === undefined) {
    // Global search retains its single recent-first posting walk. Title completion only
    // needs to look below the cutoff established by that walk.
    const rows = stmt(db, GLOBAL_POSTINGS)
    while (matches.size < limit) {
      let count = 0
      for (const row of rows.iterate(query, before, BATCH)) {
        count++
        before = Number(row.id)
        const run = String(row.run)
        if (matches.has(run)) continue
        const hit = candidate(before)
        if (hit) matches.set(run, hit.excerpt)
        if (matches.size >= limit) break
      }
      if (matches.size >= limit) break
      if (count < BATCH) return { matches }
      await nextSlice()
      if (signal?.aborted) return { matches }
    }
    // Resume excerpt completion in a fresh slice after the global walk.
    budget = 0
  } else {
    const runs = stmt(db, FOLDER_RUNS)
    const newestHits: (MessageMatch & { run: string })[] = []
    let through = END
    for (;;) {
      if (!budget) await nextSlice()
      if (signal?.aborted) return { matches }
      const page = runs.all(folder, through, BATCH) as { key: number; run: string; last: number }[]
      // Avoid an FTS probe per run for a term absent from the whole catalog.
      // A single run already costs just one probe.
      if (through === END && page.length > 1 &&
          !stmt(db, 'SELECT 1 FROM message_search_fts WHERE message_search_fts MATCH ? LIMIT 1').get(query)) return { matches }
      for (const { key, run, last } of page) {
        through = last
        if (newestHits.length === limit && last <= before) break
        const hit = await newest(key, last + 1, newestHits.length === limit ? before : 0)
        if (signal?.aborted) return { matches }
        if (!hit) continue
        newestHits.push({ run, ...hit })
        newestHits.sort((a, b) => b.id - a.id)
        if (newestHits.length > limit) newestHits.pop()
        if (newestHits.length === limit) before = newestHits.at(-1)!.id
      }
      if (page.length < BATCH || (newestHits.length === limit && through <= before)) break
    }
    for (const hit of newestHits) matches.set(hit.run, hit.excerpt)
    if (matches.size < limit) return { matches }
  }

  async function complete(ids: string[]) {
    const keys = stmt(db, 'SELECT key, last_id FROM message_search_runs WHERE run_id = ?')
    for (const run of ids) {
      if (signal?.aborted) return
      const row = keys.get(run)
      if (!row) continue
      const hit = await newest(Number(row.key), Math.min(before, Number(row.last_id) + 1), 0)
      if (hit) matches.set(run, hit.excerpt)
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
