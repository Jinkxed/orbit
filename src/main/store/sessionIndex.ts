import type { DatabaseSync } from 'node:sqlite'
import { hasTrigram } from '../../shared/search'
import type { Provider, RunStatus } from '../../shared/types'
import { stmt, transaction } from './sqlite'
import { RUN_SESSION_JOIN } from './external'
import { getSetting, setSetting } from './settings'

/** Each term as an FTS5 phrase, quotes doubled, so MATCH syntax typed by the user is only ever text. */
export const phrase = (term: string): string => `"${term.replace(/"/g, '""')}"`
const likePattern = (term: string): string => `%${term.replace(/[\\%_]/g, '\\$&')}%`

/** The home folder the index's folders read from (~): session_search_rows reads this setting. */
const HOME_KEY = 'search.home'
/** session_search_rows as it was defined when the index was last filled from it. */
const FILLED_FROM_KEY = 'search.sessionRows'

/**
 * Launch hook: refills the session index when it was last filled from another definition of session_search_rows than
 * the schema's (a database from before sessions were indexed has none stored, and so no session rows), or under
 * another home folder (folders are indexed as shown, from ~). Any other launch reads the two settings and the view's
 * definition, and writes nothing.
 */
export function ensureSessionIndex(db: DatabaseSync, home: string): void {
  const { sql } = stmt(db, "SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'session_search_rows'").get() as { sql: string }
  if (getSetting(db, FILLED_FROM_KEY) === sql && getSetting(db, HOME_KEY) === home) return
  transaction(db, () => {
    // Before the refill: the rows read it.
    setSetting(db, HOME_KEY, home)
    // Suspend the two incremental writes for this transaction. A rollback restores the triggers too.
    const triggers = stmt(db, `SELECT name, sql FROM sqlite_master WHERE type = 'trigger'
      AND name IN ('session_search_fts_ins', 'session_search_fts_del')`).all() as { name: string; sql: string }[]
    for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`)
    db.exec('DELETE FROM session_search_index')
    db.exec('INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows')
    // The text index is rebuilt whole from the rows, so it matches them even if it had drifted.
    db.exec("INSERT INTO session_search_fts (session_search_fts) VALUES ('rebuild')")
    for (const { sql } of triggers) db.exec(sql)
    setSetting(db, FILLED_FROM_KEY, sql)
  })
}

/**
 * How much of a first message session_search_rows indexes, in characters. The view cannot take it as a parameter, so
 * it says the number itself; a test holds the two together.
 */
export const INDEXED_MESSAGE_CHARS = 16_000

/** One word of a query as its spellings: the word is found where any one of them is. */
export type Word = readonly string[]

/**
 * A tracked session a search matched, as stored: only what names, places and dates its result, so a word that matches
 * every session costs one small row each. An outside session has `lastActivityAt`; a run on the board has the rest.
 */
export interface SessionMatch {
  kind: 'outside' | 'run'
  id: string
  provider: Provider
  /** Its own name (session_titles); null when it has none. */
  sessionTitle: string | null
  /** The title its listing gave an outside session, or a run's own short title. */
  title: string | null
  generatedTitle: string | null
  /** A run's model (its route marks the hit, routeField); null for an outside session. */
  model: string | null
  /** The start of its first message (a run's instruction), read only when nothing above names it. */
  message: string | null
  folder: string | null
  /** An outside session's listed activity (epoch ms). */
  lastActivityAt: number | null
  /** The newest write of its record, a run's being its tracked session's (epoch ms); null until read. */
  recordActivityAt: number | null
  lastEventAt: number | null
  startedAt: number | null
  status: RunStatus | null
  /** 1 when a run has a session row (RUN_SESSION_JOIN), whose driver, jobs and process state follow. */
  tracked: number
  drivenAt: number | null
  jobList: string | null
  desktopRunning: number | null
}

/**
 * The tracked sessions whose index row holds every word, each as a substring: through the text index when every
 * spelling has the three characters a trigram needs, else by LIKE over the rows (the trigram path folds letter case in
 * every script, LIKE in ASCII only). An outside session whose provider session a run on the board already has is left
 * out: the board shows that card once, as the run, until the watcher's next scan drops the session's row. In no order
 * and uncut: the caller ranks them all, then keeps the best, so a match stays small: `messageChars` is how much of a
 * naming first message is read (what its line can show, never the whole message).
 */
export function matchSessions(db: DatabaseSync, words: readonly Word[], messageChars: number, folder?: string): SessionMatch[] {
  if (words.length === 0 && folder === undefined) return []
  const { query, filters, args } = matchPlan(words, folder)
  const from = query
    ? 'FROM session_search_fts f JOIN session_search_index s ON s.id = f.rowid'
    : 'FROM session_search_index s'
  return sessionMatches(db, messageChars, from, query ? ['session_search_fts MATCH ?', ...filters] : filters,
    query ? [query, ...args] : args)
}

function matchPlan(words: readonly Word[], folder?: string) {
  const indexed = words.every(w => w.every(hasTrigram))
  // With a short word, LIKE still decides every match (including case and path aliases). A required ASCII
  // term can narrow the candidates first without relying on FTS and LIKE folding non-ASCII text alike.
  const terms = indexed ? words : words.filter(w => w.length === 1 && hasTrigram(w[0]!) && /^[a-zA-Z0-9]+$/.test(w[0]!))
  const query = terms.map(w => w.length === 1 ? phrase(w[0]!) : `(${w.map(phrase).join(' OR ')})`).join(' AND ')
  const filters: string[] = []
  const args: string[] = []
  if (!indexed) {
    for (const w of words) {
      const like = w.map(() => `s.text LIKE ? ESCAPE '\\'`)
      filters.push(`(${like.join(' OR ')})`)
      args.push(...w.map(likePattern))
    }
  }
  if (folder !== undefined) {
    filters.push("rtrim(nullif(coalesce(os.folder, r.folder), ''), '/') = rtrim(?, '/')")
    args.push(folder)
  }
  return { query, filters, args }
}

const PALETTE_BATCH = 128

/** Page raw index candidates before filtering or joining their metadata. Even when a short word
 * or a folder excludes every candidate, the main process gets a turn after one bounded slice. */
export function createPaletteMatchReader(db: DatabaseSync, words: readonly Word[], messageChars: number, folder?: string) {
  const empty = { matches: [], more: false }
  if (words.length === 0 && folder === undefined) return () => empty
  const { query, filters, args } = matchPlan(words, folder)
  const rows = query
    ? stmt(db, `SELECT rowid AS id FROM session_search_fts WHERE session_search_fts MATCH ?
      AND rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?`)
    : stmt(db, 'SELECT id FROM session_search_index WHERE id > ? AND id <= ? ORDER BY id LIMIT ?')
  const through = Number(stmt(db, 'SELECT max(id) AS id FROM session_search_index').get()?.id)
  let after = 0
  return () => {
    if (after >= through) return empty
    const keys = rows.all(...(query ? [query] : []), after, through, PALETTE_BATCH)
    if (!keys.length) return empty
    after = Number(keys.at(-1)!.id)
    const more = keys.length === PALETTE_BATCH && after < through
    const matches = sessionMatches(db, messageChars, 'FROM session_search_index s',
      ['s.id IN (SELECT value FROM json_each(?))', ...filters], [JSON.stringify(keys.map(row => row.id)), ...args])
    return { matches, more }
  }
}

export function runsForMessages(db: DatabaseSync, ids: string[], messageChars: number): SessionMatch[] {
  return sessionMatches(db, messageChars, 'FROM session_search_index s',
    ["s.kind = 'run' AND s.ref_id IN (SELECT value FROM json_each(?))"], [JSON.stringify(ids)])
}

function sessionMatches(db: DatabaseSync, messageChars: number, from: string, filters: string[], params: string[]): SessionMatch[] {
  return stmt(
    db,
    `SELECT s.kind, s.ref_id AS id, coalesce(os.provider, r.provider) AS provider, st.title AS sessionTitle,
       coalesce(os.title, r.title) AS title, r.generated_title AS generatedTitle, r.model,
       CASE WHEN st.title IS NULL AND os.title IS NULL AND r.generated_title IS NULL
         THEN substr(coalesce(os.first_message, r.instruction), 1, ${Math.trunc(messageChars)}) END AS message,
       coalesce(os.folder, r.folder) AS folder, os.last_activity_at AS lastActivityAt,
       coalesce(os.record_activity_at, es.record_activity_at) AS recordActivityAt,
       r.last_event_at AS lastEventAt, r.started_at AS startedAt, r.status, es.id IS NOT NULL AS tracked,
       es.driven_at AS drivenAt, es.background_job_list AS jobList, es.desktop_running AS desktopRunning
     ${from}
     LEFT JOIN external_sessions os ON s.kind = 'outside' AND os.id = s.ref_id
     LEFT JOIN runs r ON s.kind = 'run' AND r.id = s.ref_id
     LEFT JOIN external_sessions es ON ${RUN_SESSION_JOIN}
     LEFT JOIN session_titles st ON st.provider = coalesce(os.provider, r.provider) AND st.native_ref = coalesce(os.native_ref, r.native_ref)
     WHERE ${filters.length ? filters.join(' AND ') + ' AND ' : ''}(r.id IS NOT NULL
         OR os.state = 'new' AND NOT EXISTS (SELECT 1 FROM runs held WHERE held.provider = os.provider AND held.native_ref = os.native_ref))`,
  ).all(...params) as unknown as SessionMatch[]
}

/** Stream just the exact title matches. The fallback title of a long first message
 * is stored abbreviated, so include its short form and check the display title too. */
export function titleCandidates(db: DatabaseSync, title: string, short: string) {
  return stmt(db, `SELECT kind, ref_id AS id FROM session_search_index
    WHERE substr(text, 1, instr(text, char(10)) - 1) IN (?, ?)`)
    .iterate(title, short) as unknown as Iterable<Pick<SessionMatch, 'kind' | 'id'>>
}
