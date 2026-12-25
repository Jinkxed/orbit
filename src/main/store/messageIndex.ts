import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import { searchTerms } from '../../shared/text'
import { hasTrigram, messageExcerpt, recordedMessageText } from '../../shared/search'
import type { NormalizedEvent, SessionHit } from '../../shared/types'
import { afterCommit, stmt, transaction } from './sqlite'
import { phrase } from './sessionIndex'
import { getSetting, setSetting } from './settings'
import {
  enqueueLargeMessage, fillLargeMessage, hasLargeMessages, hasLargePostings, hasPendingLarge, INLINE_MESSAGE_CHARS, pendingLargeTerms,
  readLargeCandidate, remainingLargeTerms,
} from './largeMessages'

type Message = Extract<NormalizedEvent, { type: 'message' }>
const CURSOR = 'search.messagesThrough'
const BATCH = 256
const END = Number.MAX_SAFE_INTEGER

type Excerpt = () => SessionHit['message']
const wakeIndex = new WeakMap<DatabaseSync, () => void>()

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
  const source = event.role === 'user' ? event.composerRequest ?? event.text : event.text
  // The event already holds the original text. Avoid even normalizing a large prompt on the dispatch path.
  const text = source.length > INLINE_MESSAGE_CHARS ? null : textOf(db, id, event)
  if (text === '') return
  const inline = text !== null && text.length <= INLINE_MESSAGE_CHARS
  const { key } = stmt(db, `INSERT INTO message_search_runs(run_id, folder, last_id, last_large_id)
    SELECT e.run_id, rtrim(nullif(r.folder, ''), '/'), e.rowid, iif(?2, e.rowid, NULL)
    FROM events e JOIN runs r ON r.id = e.run_id WHERE e.rowid = ?1
    ON CONFLICT(run_id) DO UPDATE SET last_id = max(last_id, excluded.last_id),
      last_large_id = coalesce(max(coalesce(last_large_id, 0), excluded.last_large_id), last_large_id)
    RETURNING key`).get(id, Number(!inline)) as { key: number }
  if (!inline) {
    enqueueLargeMessage(db, id)
    const wake = wakeIndex.get(db)
    if (wake) afterCommit(db, wake)
    return
  }
  stmt(db, 'INSERT OR REPLACE INTO message_search_fts(rowid, text, scope) VALUES (?, ?, ?)').run(id, text, scopeToken(key))
}

function storedMessage(db: DatabaseSync, id: number) {
  const row = stmt(db, 'SELECT payload FROM events WHERE rowid = ?').get(id)
  if (!row || typeof row.payload !== 'string') return
  const event = JSON.parse(row.payload) as NormalizedEvent
  if (event.type === 'message') return { role: event.role, text: textOf(db, id, event) }
}

export const indexingMessages = (db: DatabaseSync, query: string) =>
  Number(getSetting(db, CURSOR)) > 0 && searchTerms(query).some(hasTrigram)

export function prepareMessageIndex(db: DatabaseSync): void {
  if (getSetting(db, CURSOR) !== null) return
  const last = Number(stmt(db, 'SELECT max(rowid) AS last FROM events').get()?.last)
  setSetting(db, CURSOR, String(last ? last + 1 : 0))
}

/** Walk pre-upgrade events newest first, committing the next upper bound with each batch.
 * New events are already searchable at append, even while this is paused or after it finishes. */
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
const folderRuns = (largeOnly: boolean) =>
  `SELECT key, run_id AS run, last_id AS last, last_large_id AS large FROM message_search_runs
    WHERE folder = rtrim(?, '/') AND last_id < ?${largeOnly ? ' AND last_large_id IS NOT NULL' : ''}
    ORDER BY last_id DESC LIMIT ?`

/** Walk the newest postings, keeping at most one excerpt per run. SQLite does the scope intersection
 * through the same full-text index. Payloads are only needed for short terms and displayed excerpts. */
export async function messageMatches(db: DatabaseSync, terms: string[], limit: number, folder?: string, signal?: AbortSignal) {
  const found = new Map<string, MessageMatch>()
  const matches = new Map<string, Excerpt>()
  const indexed = terms.filter(hasTrigram)
  if (!indexed.length || limit <= 0 || signal?.aborted) return { matches }
  const short = terms.filter(term => !hasTrigram(term)).map(term => term.toLowerCase())
  const query = `text : (${indexed.map(phrase).join(' AND ')})`
  const large = hasLargeMessages(db)
  let inlinePossible = true
  let largePossible = large
  let includePending = large
  const matchesShort = (text: string) => {
    const lower = text.toLowerCase()
    return short.every(term => lower.includes(term))
  }

  function candidate(id: number): MessageMatch | undefined {
    const checked = short.length ? storedMessage(db, id) : undefined
    if (short.length && (!checked || !matchesShort(checked.text))) return
    return {
      id,
      excerpt: () => {
        const message = checked ?? storedMessage(db, id)
        if (message) return messageExcerpt(message.role, message.text, terms)
      },
    }
  }

  let budget = BATCH
  async function nextSlice() {
    await yieldToEventLoop()
    budget = BATCH
  }

  async function newestLarge(before: number, after: number, key?: number, run?: string, seen?: ReadonlySet<string>) {
    while (!signal?.aborted) {
      if (budget <= 0) await nextSlice()
      if (signal?.aborted) return
      budget--
      const hit = readLargeCandidate(db, indexed[0]!, { before, after, key, run, includePending })
      if (!hit) return
      const { id, pending } = hit
      before = id
      const owner = stmt(db, 'SELECT run_id FROM large_messages WHERE id = ?').get(id)?.run_id
      if (typeof owner !== 'string' || seen?.has(owner)) continue
      const stillInScope = () => !!stmt(db, `SELECT 1 FROM large_messages l JOIN runs r ON r.id = l.run_id
        WHERE l.id = ? AND l.run_id = ? AND (? IS NULL OR rtrim(nullif(r.folder, ''), '/') = rtrim(?, '/'))`).get(id, owner, folder ?? null, folder ?? null)
      const load = () => storedMessage(db, id)
      const checked = pending || short.length ? load() : undefined
      if ((pending || short.length) && (!checked || (short.length && !matchesShort(checked.text)))) continue
      if (pending) {
        if (!await pendingLargeTerms(checked!.text, indexed, signal) || signal?.aborted || !stillInScope()) continue
      } else if (!remainingLargeTerms(db, id, indexed.slice(1))) continue
      return { id, run: owner, excerpt: () => {
        if (!stillInScope()) return
        const current = load()
        if (!current) return
        if (checked) {
          if (current.text !== checked.text || current.role !== checked.role) return
        } else if (!remainingLargeTerms(db, id, indexed)) return
        return messageExcerpt(current.role, current.text, terms)
      } }
    }
  }

  // At most one FTS intersection per run when all terms are indexed. In the mixed case, seek
  // to the next batch of postings in that run; the cursor is closed before a yield.
  async function newestIndexed(key: number, before: number, after: number): Promise<MessageMatch | undefined> {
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

  async function newest(key: number, before: number, after: number, run: string, lastLarge: number): Promise<MessageMatch | undefined> {
    const hit = inlinePossible ? await newestIndexed(key, before, after) : undefined
    const floor = hit?.id ?? after
    return (largePossible && lastLarge > floor && await newestLarge(Math.min(before, lastLarge + 1), floor, key, run)) || hit
  }

  let before = END
  if (folder === undefined) {
    // Global search retains its single recent-first posting walk. Title completion only
    // needs to look below the cutoff established by that walk.
    const rows = stmt(db, GLOBAL_POSTINGS)
    while (found.size < limit) {
      let count = 0
      for (const row of rows.iterate(query, before, BATCH)) {
        count++
        before = Number(row.id)
        const run = String(row.run)
        if (found.has(run)) continue
        const hit = candidate(before)
        if (hit) found.set(run, hit)
        if (found.size >= limit) break
      }
      if (found.size >= limit || count < BATCH) break
      await nextSlice()
      if (signal?.aborted) return { matches }
    }
    if (large) {
      let through = END
      const seen = new Set<string>()
      while (seen.size < limit) {
        const hit = await newestLarge(through, found.size >= limit ? before : 0, undefined, undefined, seen)
        if (!hit) break
        through = hit.id
        seen.add(hit.run)
        if ((found.get(hit.run)?.id ?? 0) < hit.id) found.set(hit.run, hit)
      }
    }
    // Resume excerpt completion in a fresh slice after the global walk.
    budget = 0
  } else {
    let runs = stmt(db, folderRuns(false))
    const newestHits: (MessageMatch & { run: string })[] = []
    let through = END
    for (;;) {
      if (!budget) await nextSlice()
      if (signal?.aborted) return { matches }
      let page = runs.all(folder, through, BATCH) as { key: number; run: string; last: number; large: number | null }[]
      // Each index can rule out its own candidates. Only this folder's unfinished work can bypass the large index.
      if (through === END && page.length > 1) {
        inlinePossible = !!stmt(db, 'SELECT 1 FROM message_search_fts WHERE message_search_fts MATCH ? LIMIT 1').get(query)
        includePending = large && hasPendingLarge(db, folder)
        const postedLarge = large && hasLargePostings(db, indexed)
        // A pending event may finish while this search yields. Keep looking for its postings too.
        largePossible = postedLarge || includePending
        if (!inlinePossible && !largePossible) return { matches }
        if (!inlinePossible) {
          runs = stmt(db, folderRuns(true))
          page = runs.all(folder, through, BATCH) as typeof page
        }
      }
      for (const { key, run, last, large: lastLarge } of page) {
        through = last
        if (newestHits.length === limit && last <= before) break
        const hit = await newest(key, last + 1, newestHits.length === limit ? before : 0, run, lastLarge ?? 0)
        if (signal?.aborted) return { matches }
        if (!hit) continue
        newestHits.push({ run, ...hit })
        newestHits.sort((a, b) => b.id - a.id)
        if (newestHits.length > limit) newestHits.pop()
        if (newestHits.length === limit) before = newestHits.at(-1)!.id
      }
      if (page.length < BATCH || (newestHits.length === limit && through <= before)) break
    }
    for (const hit of newestHits) found.set(hit.run, hit)
  }
  const top = [...found].sort(([, a], [, b]) => b.id - a.id).slice(0, limit)
  for (const [run, hit] of top) matches.set(run, hit.excerpt)
  if (top.length < limit) return { matches }
  before = top.at(-1)![1].id

  async function complete(ids: string[]) {
    const keys = stmt(db, 'SELECT key, last_id, last_large_id FROM message_search_runs WHERE run_id = ?')
    for (const run of ids) {
      if (signal?.aborted) return
      const row = keys.get(run)
      if (!row) continue
      const hit = await newest(Number(row.key), Math.min(before, Number(row.last_id) + 1), 0, run, Number(row.last_large_id))
      if (hit) matches.set(run, hit.excerpt)
    }
  }
  return { matches, complete }
}

/** A single yielding backfill. Show, restore and focus can all resume it. */
export function resumeMessageIndex(db: DatabaseSync, visible: () => boolean): () => void {
  let scheduled = false
  let legacyDone = false
  let needsWork = true
  function resume() {
    if (!needsWork || scheduled || !visible()) return
    scheduled = true
    setImmediate(() => {
      scheduled = false
      if (!visible()) return
      try {
        needsWork = false
        if (fillLargeMessage(db, id => storedMessage(db, id)?.text)) needsWork = true
        else if (!legacyDone) {
          legacyDone = !fillMessageBatch(db)
          if (!legacyDone) needsWork = true
        }
        resume()
      } catch (error) {
        needsWork = true
        console.warn('[search] Could not index older messages', error)
      }
    })
  }
  wakeIndex.set(db, () => {
    needsWork = true
    resume()
  })
  return resume
}
