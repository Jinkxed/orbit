import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { safeBlock, safeLine } from '../../shared/untrusted'
import type { Housekeeper } from '../housekeeping'
import { HousekeepingOffError, type SuggestGoalOutput } from '../housekeeping/types'
import { comparisonsRoot } from '../paths'
import { stmt } from '../store/db'
import type { SuggestionSource } from '../store/external'

export interface GoalSuggestion {
  goalId: string
  source: SuggestionSource
}

/** What suggesting needs from a session. */
export type SuggestFrom = { folder: string | null; firstMessage: string; title: string | null }

/** How much of a session's first message and title housekeeping sees. */
export const SUGGEST_MESSAGE_CHARS = 2000
const SUGGEST_LINE_CHARS = 200

/** True when `folder` is `parent` or inside it (path segments, not string prefixes). */
export function isInside(folder: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(folder))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * The temp roots, each as given and as resolved (macOS links /var to /private/var and /tmp to /private/tmp). macOS's
 * per-user temp folders sit under /var/folders whatever TMPDIR says, so a process with TMPDIR pointed elsewhere (an
 * agent's sandbox) still counts them.
 */
export function tempRoots(): string[] {
  const roots = new Set<string>()
  for (const tmp of [tmpdir(), '/tmp', '/var/folders']) {
    roots.add(tmp)
    try {
      roots.add(realpathSync(tmp))
    } catch {
      // A missing root only means nothing lives under it.
    }
  }
  return [...roots]
}

/**
 * A folder in a system temp directory: scratch space no person keeps work in (Orbit's housekeeping, smoke, test and
 * acceptance homes, Claude Code's per-session scratch tree, one-off probes). Claude desktop's own scratch workspaces
 * live under ~/Library, not here, so the sessions started there stay tracked.
 */
export const inTempFolder = (folder: string, roots: string[]): boolean => roots.some((root) => isInside(folder, root))

/** A folder an open goal works in (its home folder or a run's), how deep it is, and how recently the goal used it. */
export interface FolderCandidate {
  goalId: string
  folder: string
  depth: number
  at: number
}

/**
 * Every folder an open goal works in: its home folder (as recent as its latest run, else its creation) and its runs'
 * folders, comparison folders aside. Load once and match many sessions against it.
 */
export function loadFolderCandidates(db: DatabaseSync): FolderCandidate[] {
  const comparisons = comparisonsRoot()
  const rows = stmt(
    db,
    `SELECT g.id AS goal_id, g.home_folder AS folder,
            coalesce((SELECT max(coalesce(r.last_event_at, r.started_at)) FROM runs r WHERE r.goal_id = g.id), g.created_at) AS at
       FROM goals g WHERE g.done_at IS NULL AND g.home_folder IS NOT NULL
     UNION ALL
     SELECT r.goal_id, r.folder, coalesce(r.last_event_at, r.started_at, 0)
       FROM runs r JOIN goals g ON g.id = r.goal_id
      WHERE g.done_at IS NULL AND r.folder IS NOT NULL`,
  ).all() as { goal_id: string; folder: string; at: number }[]
  return rows
    .filter((r) => !isInside(r.folder, comparisons))
    .map((r) => ({ goalId: r.goal_id, folder: r.folder, depth: resolve(r.folder).split(sep).length, at: r.at }))
}

/**
 * The goal whose folder holds `folder` (equal to it or a parent of it): the deepest matching folder first, so a
 * goal's exact repo beats a broad parent folder, then the most recent use.
 */
export function suggestByFolder(candidates: FolderCandidate[], folder: string | null): GoalSuggestion | null {
  if (!folder) return null
  let best: FolderCandidate | null = null
  for (const c of candidates) {
    if (!isInside(folder, c.folder)) continue
    if (!best || c.depth > best.depth || (c.depth === best.depth && c.at > best.at)) best = c
  }
  return best ? { goalId: best.goalId, source: 'folder' } : null
}

/** The housekeeping input: the open goals by id, then the session's folder, title and first message (fenced). */
function suggestInput(goals: { id: string; title: string }[], session: SuggestFrom): string {
  return (
    `Goals:\n${goals.map((g) => `${g.id}: ${safeLine(g.title, SUGGEST_LINE_CHARS)}`).join('\n')}\n\n` +
    `Session folder: ${session.folder ? safeLine(session.folder, SUGGEST_LINE_CHARS) : 'unknown'}\n` +
    (session.title ? `Session title: ${safeLine(session.title, SUGGEST_LINE_CHARS)}\n` : '') +
    `<first_message>\n${safeBlock(session.firstMessage, SUGGEST_MESSAGE_CHARS)}\n</first_message>`
  )
}

/** What suggesting matches sessions against: open goals' folders, and the open goals housekeeping may pick from. */
export interface SuggestContext {
  candidates: FolderCandidate[]
  goals: { id: string; title: string }[]
}

/** The folders and open goals suggestions read; load once and suggest for many sessions. */
export function loadSuggestContext(db: DatabaseSync): SuggestContext {
  const goals = stmt(db, 'SELECT id, title FROM goals WHERE done_at IS NULL ORDER BY tab_position, created_at').all() as {
    id: string
    title: string
  }[]
  return { candidates: loadFolderCandidates(db), goals }
}

/**
 * The goal to suggest for an outside session, never filing it: a folder match first; else, with housekeeping on, a
 * generated pick among the open goals, kept only when it names one of them; else null. A failed housekeeping call
 * is logged and leaves no suggestion; one that found housekeeping off and sent nothing rejects (HousekeepingOffError).
 */
export async function suggestGoal(
  ctx: SuggestContext,
  session: SuggestFrom,
  housekeeper: Housekeeper | null,
  log: (message: string) => void = console.warn,
): Promise<GoalSuggestion | null> {
  const byFolder = suggestByFolder(ctx.candidates, session.folder)
  if (byFolder) return byFolder
  if (!housekeeper || !ctx.goals.length) return null
  try {
    const { value } = await housekeeper.run<SuggestGoalOutput>('suggest_goal', suggestInput(ctx.goals, session))
    const goalId = value.goalId?.trim()
    return goalId && ctx.goals.some((g) => g.id === goalId) ? { goalId, source: 'generated' } : null
  } catch (err) {
    if (err instanceof HousekeepingOffError) throw err
    log(`[orbit] outside session goal suggestion failed: ${errorMessage(err)}`)
    return null
  }
}
