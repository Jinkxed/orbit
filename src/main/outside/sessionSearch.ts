import type { DatabaseSync } from 'node:sqlite'
import { activityAt, homeRelative, rowTitle, SESSION_HITS_MAX, sessionHit } from '../../shared/outside'
import type { SessionLine } from '../../shared/outside'
import { searchTerms } from '../../shared/text'
import type { SearchResults, SessionHit } from '../../shared/types'
import { iso } from '../store/db'
import { liveJobs, recordRead } from '../store/external'
import { matchSessions } from '../store/sessionIndex'
import type { SessionMatch, Word } from '../store/sessionIndex'
import { errorMessage } from '../../shared/errors'
import { search } from '../store/search'
import { FIRST_LINE_READ, firstLine, looseRunTitle, runActivity } from './file'

/**
 * A query word as matched: as typed, and, when it is a path inside the home folder, in the `~/...` form folders are
 * indexed and shown in, so a pasted absolute path finds its session. The path as typed still matches too (in a
 * message, say). The home folder alone is left as typed, with or without the slash Finder and tab completion end it
 * with: as `~` or `~/` it would match every session under home.
 */
const toWord = (typed: string, home: string): Word =>
  typed.length > home.length + 1 && typed.toLowerCase().startsWith(`${home.toLowerCase()}/`) ? [typed, `~${typed.slice(home.length)}`] : [typed]

/**
 * A match as the part of its board row a result reads, by the rules its row is built with (outsideRows,
 * looseRunRows). `firstMessage` is only filled where it names the session.
 */
function line(m: SessionMatch, home: string): SessionLine {
  const folder = m.folder ? homeRelative(m.folder, home) : null
  if (m.kind === 'outside') {
    return {
      id: m.id,
      kind: 'outside',
      provider: m.provider,
      title: m.sessionTitle ?? m.title,
      firstMessage: firstLine(m.message ?? ''),
      folder,
      lastActivityAt: new Date(m.lastActivityAt ?? 0).toISOString(),
      recordActivityAt: iso(m.recordActivityAt),
    }
  }
  const run = {
    sessionTitle: m.sessionTitle,
    generatedTitle: m.generatedTitle,
    title: m.title ?? '',
    lastEventAt: iso(m.lastEventAt),
    startedAt: iso(m.startedAt) ?? '',
    // As a Run carries them: its record's jobs count only while that record is read.
    outside: m.tracked
      ? { recordActivityAt: iso(m.recordActivityAt), jobs: recordRead(m.drivenAt, m.status!) ? liveJobs(m.jobList, m.desktopRunning, m.drivenAt !== null) : [] }
      : null,
  }
  return { id: m.id, kind: 'run', provider: m.provider, title: looseRunTitle(run, m.message ?? ''), firstMessage: '', folder, ...runActivity(run) }
}

/**
 * The tracked sessions (on the board or gone quiet off it: outside sessions awaiting filing, and goal-less runs)
 * matching every word of the query, each as a case-insensitive substring of the session's title, first message or
 * folder. Sessions whose title holds every word come first; within each, the most recently active first. Every match
 * is ranked from one small row; only the ones shown become hits, each as its board row names, places and dates it.
 */
export function searchSessions(db: DatabaseSync, home: string, query: string, limit = SESSION_HITS_MAX): SessionHit[] {
  const words = searchTerms(query).map((typed) => toWord(typed, home))
  const ranked = matchSessions(db, words, FIRST_LINE_READ).map((m) => {
    const row = line(m, home)
    const title = rowTitle(row).toLowerCase()
    return { row, titled: words.every((w) => w.some((spelling) => title.includes(spelling.toLowerCase()))), at: Date.parse(activityAt(row)) || 0 }
  })
  // The id only settles a tie, so the same query always lists the same way.
  ranked.sort((a, b) => Number(b.titled) - Number(a.titled) || b.at - a.at || a.row.id.localeCompare(b.row.id))
  return ranked.slice(0, limit).map((r) => sessionHit(r.row))
}

/**
 * A search's whole answer: the sessions and the goal index's hits, each looked up on its own. They are two indexes,
 * so when one cannot be read the other's results still come back, with which half failed and why; when neither can,
 * the search fails.
 */
export function searchAll(db: DatabaseSync, home: string, query: string): SearchResults {
  const half = <T>(read: () => T[]): { found: T[]; failed?: unknown } => {
    try {
      return { found: read() }
    } catch (err) {
      return { found: [], failed: err }
    }
  }
  const sessions = half(() => searchSessions(db, home, query))
  const hits = half(() => search(db, query))
  if (sessions.failed !== undefined && hits.failed !== undefined) throw hits.failed
  const error =
    sessions.failed !== undefined
      ? `Sessions could not be searched: ${errorMessage(sessions.failed)}`
      : hits.failed !== undefined
        ? `Goals, decisions, files and runs could not be searched: ${errorMessage(hits.failed)}`
        : undefined
  return { sessions: sessions.found, hits: hits.found, ...(error ? { error } : {}) }
}
