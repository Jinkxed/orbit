import { activityAt, rowTitle } from './outside'
import { searchTerms } from './text'
import type { OutsideRow } from './types'

/** Sessions the search shows at most; a longer query narrows to the rest. */
const SESSION_HITS_MAX = 20

/**
 * Folders under home reach the renderer relative to it (`~/code/app`). Orbit runs on macOS, where home is
 * `/Users/<name>`, so a pasted path inside it also matches as `~/...`; the path as typed still matches too (a folder
 * outside home, a path in a message). A bare `/users/<x>` with no slash after it (a route, say) is left alone: as `~` it
 * would match every session under home.
 */
const tildeForm = (term: string): string => term.replace(/^\/users\/[^/]+(?=\/)/, '~')

/** A query word as matched: as typed, and its `~/...` form when it is a path under home. */
type Term = { typed: string; tilde: string | null }

const toTerm = (typed: string): Term => {
  const tilde = tildeForm(typed)
  return { typed, tilde: tilde === typed ? null : tilde }
}

/** Whether `text` holds the word, as typed or as its `~/...` form. */
const holds = (text: string, { typed, tilde }: Term): boolean => text.includes(typed) || (tilde !== null && text.includes(tilde))

/** A session as search reads it: its title and all its searchable text, lowercased once, and its latest activity. */
export interface IndexedSession {
  row: OutsideRow
  title: string
  text: string
  at: number
}

/**
 * The sessions made ready to search: built once per list of sessions, so a keystroke only scans. The text is the
 * session's title, whole first message, folder and worktree folder.
 */
export function indexSessions(rows: readonly OutsideRow[]): IndexedSession[] {
  return rows.map((row) => {
    const title = rowTitle(row).toLowerCase()
    // Both first-message forms: the shown one can say what the whole one does not (a replied session's instruction).
    const rest = [row.firstMessage, row.fullFirstMessage ?? '', row.folder ?? '', row.worktree?.path ?? ''].join('\n').toLowerCase()
    return { row, title, text: `${title}\n${rest}`, at: Date.parse(activityAt(row)) || 0 }
  })
}

/**
 * The tracked sessions (on the board or gone quiet off it) matching every word of the query, each as a case-insensitive
 * substring of the session's title, first message, folder or worktree folder (an absolute path under home matches as
 * `~/...`). Sessions whose title holds every word come first; within each, the most recently active first.
 */
export function matchSessions(index: readonly IndexedSession[], query: string, limit = SESSION_HITS_MAX): OutsideRow[] {
  const terms = searchTerms(query.toLowerCase()).map(toTerm)
  if (terms.length === 0) return []
  const matched = index
    .filter((s) => terms.every((t) => holds(s.text, t)))
    .map((s) => ({ ...s, titled: terms.every((t) => holds(s.title, t)) }))
  matched.sort((a, b) => Number(b.titled) - Number(a.titled) || b.at - a.at)
  return matched.slice(0, limit).map((s) => s.row)
}
