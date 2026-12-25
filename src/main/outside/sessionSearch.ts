import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import { activityAt, homeRelative, rowTitle, SESSION_HITS_MAX, sessionHit } from '../../shared/outside'
import type { SessionLine } from '../../shared/outside'
import { searchTerms } from '../../shared/text'
import type { SessionHit } from '../../shared/types'
import { iso } from '../store/sqlite'
import { liveJobs, recordRead } from '../store/external'
import { messageMatches } from '../store/messageIndex'
import { MESSAGE_QUERY_MAX } from '../store/largeMessages'
import { matchSessions, createPaletteMatchReader, runsForMessages } from '../store/sessionIndex'
import type { SessionMatch, Word } from '../store/sessionIndex'
import { FIRST_LINE_READ, firstLine, boardRunTitle, routeField, runActivity } from './file'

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
 * runRows). `firstMessage` is only filled where it names the session.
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
  return { id: m.id, kind: 'run', provider: m.provider, ...routeField(m), title: boardRunTitle(run, firstLine(m.message ?? '')), firstMessage: '', folder, ...runActivity(run) }
}

/** The longest search query Orbit takes (⌘K cuts one short; read_session refuses it). */
export const MAX_QUERY = MESSAGE_QUERY_MAX

/**
 * The tracked sessions (on the board or gone quiet off it: outside sessions awaiting filing, and runs Orbit drives)
 * matching every word of the query, each as a case-insensitive substring of the session's title, first message or
 * folder. Sessions whose title holds every word come first; within each, the most recently active first. Every match
 * is ranked from one small row; only the ones shown become hits, each as its board row names, places and dates it.
 * A supplied absolute folder limits candidates to that primary folder, including for an empty query.
 */
export function searchSessions(db: DatabaseSync, home: string, query: string, limit = SESSION_HITS_MAX, folder?: string): SessionHit[] {
  const words = searchTerms(query).map(typed => toWord(typed, home))
  return rank(matchSessions(db, words, FIRST_LINE_READ, folder), home, words).sort(byRank).slice(0, limit).map(hit => sessionHit(hit.row))
}

/** Conversation content is for the desktop palette only. Agent searches keep their existing scope. */
export async function searchPaletteSessions(db: DatabaseSync, home: string, query: string, folder?: string, signal?: AbortSignal): Promise<SessionHit[]> {
  const terms = searchTerms(query)
  const words = terms.map(typed => toWord(typed, home))
  if (signal?.aborted) return []
  let top: Ranked[] = []
  const next = createPaletteMatchReader(db, words, FIRST_LINE_READ, folder)
  function rankBatch() {
    const { matches, more } = next()
    top = best([...top, ...rank(matches, home, words)])
    return more
  }
  while (rankBatch()) {
    await yieldToEventLoop()
    if (signal?.aborted) return []
  }
  const wanted = new Set(top.flatMap(({ row }) => row.kind === 'run' ? [row.id] : []))
  const { matches, complete } = await messageMatches(db, terms, SESSION_HITS_MAX, folder, signal)
  if (signal?.aborted) return []

  // Only the best metadata hits can survive the addition of message-only results.
  const extra = [...matches.keys()].filter(id => !wanted.has(id))
  if (extra.length) {
    const scoped = folder?.replace(/\/+$/, '')
    const rows = runsForMessages(db, extra, FIRST_LINE_READ)
    top.push(...rank(scoped === undefined ? rows : rows.filter(row =>
      !!row.folder && row.folder.replace(/\/+$/, '') === scoped), home, words))
  }
  const shown = best(top)
  if (complete) await complete(shown.flatMap(({ row }) => row.kind === 'run' && !matches.has(row.id) ? [row.id] : []))
  if (signal?.aborted) return []
  return shown.flatMap(({ row }) => {
    const hit = sessionHit(row)
    const excerpt = hit.kind === 'run' && matches.get(hit.id)
    const message = excerpt ? excerpt() : undefined
    if (message) hit.message = message
    if (excerpt && !message && !wanted.has(hit.id)) return []
    return [hit]
  })
}

interface Ranked { row: SessionLine; titled: boolean; at: number }
const byRank = (a: Ranked, b: Ranked) => Number(b.titled) - Number(a.titled) || b.at - a.at || a.row.id.localeCompare(b.row.id)

/** A metadata row can be reinserted at a new key between slices (for example, a rename). */
function best(ranked: Ranked[]): Ranked[] {
  const seen = new Set<string>()
  const top: Ranked[] = []
  for (const candidate of ranked.sort(byRank)) {
    const key = `${candidate.row.kind}:${candidate.row.id}`
    if (seen.has(key)) continue
    seen.add(key)
    top.push(candidate)
    if (top.length === SESSION_HITS_MAX) break
  }
  return top
}

function rank(matches: SessionMatch[], home: string, words: Word[]): Ranked[] {
  return matches.map(m => {
    const row = line(m, home)
    const title = rowTitle(row).toLowerCase()
    return { row, titled: words.every(w => w.some(spelling => title.includes(spelling.toLowerCase()))), at: Date.parse(activityAt(row)) || 0 }
  })
}
