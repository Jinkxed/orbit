import type { DatabaseSync } from 'node:sqlite'
import type { SearchHit } from '../../shared/types'
import { searchTerms } from '../../shared/text'
import { stmt, transaction } from './db'

const MAX_PER_GOAL = 10
/** Rows read before the per-goal cap and the limit apply; bounds the work for a very common term. */
const FETCH_CAP = 1000
/** The trigram tokenizer indexes 3-character substrings, so a shorter term can only be matched with LIKE. */
export const MIN_TRIGRAM = 3

const KIND_ORDER = "CASE s.kind WHEN 'goal' THEN 0 WHEN 'decision' THEN 1 WHEN 'file' THEN 2 ELSE 3 END"

/** Fills search_index from search_rows. Triggers keep it current afterwards; this covers databases that predate it. */
export function rebuildSearchIndex(db: DatabaseSync): void {
  transaction(db, () => {
    db.exec('DELETE FROM search_index')
    db.exec('INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows')
    // The text index is rebuilt whole from the rows, so it matches them even if it had drifted.
    db.exec("INSERT INTO search_fts (search_fts) VALUES ('rebuild')")
  })
}

/** Launch hook: rebuilds only when the index is empty. */
export function ensureSearchIndex(db: DatabaseSync): void {
  const row = stmt(db, 'SELECT 1 AS n FROM search_index LIMIT 1').get()
  if (!row) rebuildSearchIndex(db)
}

interface Row {
  goal_id: string
  kind: SearchHit['kind']
  ref_id: string
  text: string
}

/** The join only keeps out rows whose goal is gone. */
const FROM = `FROM search_index s JOIN goals g ON g.id = s.goal_id`
const COLUMNS = `s.goal_id, s.kind, s.ref_id, s.text`
/** The text index, matched first, then each hit's row by its rowid. */
const FROM_MATCH = `FROM search_fts f JOIN search_index s ON s.id = f.rowid JOIN goals g ON g.id = s.goal_id`

/** Each term as an FTS5 phrase, quotes doubled, so MATCH syntax typed by the user is only ever text. */
export const phrase = (term: string): string => `"${term.replace(/"/g, '""')}"`
export const likePattern = (term: string): string => `%${term.replace(/[\\%_]/g, '\\$&')}%`

/** Case folding differs: the trigram path folds all of Unicode, LIKE folds ASCII only (so `é` never matches `É` there). */
function query(db: DatabaseSync, terms: string[]): Row[] {
  if (terms.every((t) => [...t].length >= MIN_TRIGRAM)) {
    const match = terms.map(phrase).join(' ')
    return stmt(db, `SELECT ${COLUMNS} ${FROM_MATCH} WHERE search_fts MATCH ? ORDER BY f.rank, ${KIND_ORDER} LIMIT ${FETCH_CAP}`).all(
      match,
    ) as unknown as Row[]
  }
  const where = terms.map(() => `s.text LIKE ? ESCAPE '\\'`).join(' AND ')
  return stmt(db, `SELECT ${COLUMNS} ${FROM} WHERE ${where} ORDER BY ${KIND_ORDER}, length(s.text) LIMIT ${FETCH_CAP}`).all(
    ...terms.map(likePattern),
  ) as unknown as Row[]
}

/**
 * Goals, decisions, file names and run titles matching every word of the query as a substring, best first, at most
 * 10 per goal. Done goals and goals with closed tabs are included.
 */
export function search(db: DatabaseSync, text: string, limit = 50): SearchHit[] {
  const terms = searchTerms(text)
  if (terms.length === 0) return []
  const rows = query(db, terms)
  // A goal's own title hit always keeps a slot, so a flood of decision or file hits cannot push it out.
  const titleHit = new Set(rows.filter((r) => r.kind === 'goal').map((r) => r.goal_id))
  const perGoal = new Map<string, number>()
  const seen = new Set<string>()
  const tookTitle = new Set<string>()
  const hits: SearchHit[] = []
  for (const r of rows) {
    const key = `${r.kind}:${r.ref_id}`
    const n = perGoal.get(r.goal_id) ?? 0
    const reserved = r.kind !== 'goal' && titleHit.has(r.goal_id) && !tookTitle.has(r.goal_id)
    if (seen.has(key) || n >= (reserved ? MAX_PER_GOAL - 1 : MAX_PER_GOAL)) continue
    seen.add(key)
    if (r.kind === 'goal') tookTitle.add(r.goal_id)
    perGoal.set(r.goal_id, n + 1)
    hits.push({ goalId: r.goal_id, kind: r.kind, refId: r.ref_id, text: r.text })
    if (hits.length >= limit) break
  }
  return hits
}
