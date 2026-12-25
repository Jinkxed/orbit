import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { SCRATCH } from '../shared/thread'
import { mayTouchInBackground } from './backgroundAccess'
import { isMissing } from './fsErrors'
import { readGitPointerAsync } from './git/pointer'
import { parseJsonObject } from './jsonl'
import { isInside } from './paths'
import { composerFolders } from './recentFolders'
import { stmt } from './store/db'

/**
 * The wrong-folder check: before a new session starts, the prompt is matched against each recent folder's history
 * (its names and its past sessions' names and first messages), and a folder other than the one picked is suggested
 * only when it is a confident match. No model call: the words a folder's sessions use, weighed by how few folders use
 * them, distinguish prompts for different projects.
 */

/** Common English words, too frequent anywhere to say which folder a prompt belongs to. */
const COMMON = new Set(
  `about above after again against all also although always among and another any anything are aren around ask asked
  because been
  before being below between both but can cannot could did didn does doesn doing done down during each either else
  even ever every few for from further get gets getting give going gone got had has hasn have haven having her here
  hers herself him himself his how however into its itself just keep know let like look looks made make makes many may
  maybe might more most much must need needs never new next nor not now off once one only onto other others our ours
  ourselves out over own please put quite rather really right said same see seems seen should shouldn show since some
  something still such sure take than thank thanks that the their theirs them themselves then there these they thing
  things think this those though through thus too try under until upon use used using very want wants was wasn way ways
  well went were weren what whatever when where whether which while who whom whose why will with within without won
  would wouldn yes yet you your yours yourself`.split(/\s+/),
)

/**
 * The distinct words of `text` worth matching: lowercase, camelCase and snake_case split (SessionComposer is session
 * and composer), three letters or more, common words and numbers aside.
 */
export function words(text: string): Set<string> {
  const out = new Set<string>()
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  for (const w of spaced.toLowerCase().split(/[^a-z0-9]+/)) {
    if (w.length >= 3 && !/^\d+$/.test(w) && !COMMON.has(w)) out.add(w)
  }
  return out
}

/** What a recent folder is known by: its names and its past sessions. */
export interface FolderHistory {
  folder: string
  /** The folder's own names: its last name, its package's name, its git repository's name. */
  names: string[]
  /** Each past session started there: its name and first message, as one text. */
  sessions: string[]
}

/** A suggestion needs at least this score: a few words only this folder's sessions use, or its name and one more. */
export const MIN_SCORE = 6
/** And this many times the score of the folder picked, and of the next best folder. */
export const MARGIN = 2.5
/** A folder's own name in the prompt weighs this many times one of its sessions' words. */
const NAME_WEIGHT = 3
/** A folder with fewer past sessions is suggested only when the prompt names it (one-off scratch and project folders). */
export const MIN_SESSIONS = 3

interface Profile {
  folder: string
  sessionCount: number
  /** The words of the folder's names. */
  names: Set<string>
  /** Each word: how many of the folder's sessions use it. */
  counts: Map<string, number>
}

function profile(history: FolderHistory): Profile {
  const counts = new Map<string, number>()
  for (const s of history.sessions) for (const w of words(s)) counts.set(w, (counts.get(w) ?? 0) + 1)
  const names = new Set<string>()
  for (const n of history.names) for (const w of words(n)) names.add(w)
  return { folder: history.folder, sessionCount: history.sessions.length, names, counts }
}

/**
 * Each folder's score for `prompt`: per prompt word the folder knows, its rarity across folders (the log of how many
 * folders there are over how many use it, so a word every folder uses counts nothing), times NAME_WEIGHT when it is
 * one of the folder's names, else 1 when two or more of its sessions used it and a half when only one did.
 */
export const scores = (histories: FolderHistory[], prompt: string): Map<string, number> =>
  scoreProfiles(histories.map(profile), words(prompt))

function scoreProfiles(profiles: Profile[], said: Set<string>): Map<string, number> {
  const using = new Map([...said].map((w) => [w, profiles.filter((p) => p.names.has(w) || p.counts.has(w)).length]))
  const out = new Map<string, number>()
  for (const p of profiles) {
    let score = 0
    for (const w of said) {
      const weight = p.names.has(w) ? NAME_WEIGHT : Math.min(1, (p.counts.get(w) ?? 0) / 2)
      if (weight > 0) score += weight * Math.log(profiles.length / using.get(w)!)
    }
    out.set(p.folder, score)
  }
  return out
}

/**
 * The folder `prompt` belongs in when it is confidently not `picked`: the best-scoring other folder, when it scores
 * MIN_SCORE or more and MARGIN times both the picked folder's score and the next best's, and either has MIN_SESSIONS
 * past sessions or is named in the prompt. Never on the folder's name alone, never when the prompt names the picked
 * folder, and never a folder inside the picked one or holding it. Null otherwise, which is most of the time. `picked` may be a folder with no history
 * (Scratch), which scores nothing.
 */
export function suggestFolder(histories: FolderHistory[], picked: string, prompt: string): string | null {
  const said = words(prompt)
  if (histories.length < 2 || said.size === 0) return null
  return suggest(histories.map(profile), picked, said)
}

function suggest(profiles: Profile[], picked: string, said: Set<string>): string | null {
  const named = (p: Profile) => [...p.names].some((w) => said.has(w))
  const pickedProfile = profiles.find((p) => p.folder === picked)
  // A prompt that names the folder picked was meant for it, whatever else it says.
  if (pickedProfile && named(pickedProfile)) return null
  const all = scoreProfiles(profiles, said)
  const ranked = profiles
    // A folder inside the one picked, or holding it, is the same work: never a correction.
    .filter((p) => p.folder !== picked && !nested(p.folder, picked))
    .map((p) => ({ p, score: all.get(p.folder)! }))
    .sort((a, b) => b.score - a.score)
  const best = ranked[0]
  if (!best || best.score < MIN_SCORE) return null
  // A name alone is not enough (an ordinary word in a folder's name, check in folder-check): the prompt also uses a word
  // the folder's own sessions used.
  if (![...said].some((w) => !best.p.names.has(w) && best.p.counts.has(w))) return null
  if (best.p.sessionCount < MIN_SESSIONS && !named(best.p)) return null
  const pickedScore = all.get(picked) ?? 0
  // The runner-up is the best folder that is other work: one inside the best or holding it shares its words.
  const next = ranked.find((r) => r !== best && !nested(r.p.folder, best.p.folder))?.score ?? 0
  return best.score >= MARGIN * pickedScore && best.score >= MARGIN * next ? best.p.folder : null
}

/** Whether one folder holds the other. */
const nested = (a: string, b: string): boolean => a !== b && (isInside(a, b) || isInside(b, a))

/** How many of a folder's latest sessions its history reads, and how much of each first message. */
const SESSIONS_READ = 200
const MESSAGE_CHARS = 4000

/**
 * The folder `prompt` belongs in when it confidently is not `picked` (suggestFolder), over the composer's recent
 * folders. Null for a folder picked that is neither recent nor Scratch: one just chosen in the folder dialog was
 * chosen on purpose.
 */
export async function checkFolder(db: DatabaseSync, picked: string, prompt: string): Promise<string | null> {
  const said = words(prompt)
  if (!said.size) return null
  const rows = await composerFolders(db)
  if (rows.length < 2 || (picked !== SCRATCH && !rows.some(row => row.folder === picked))) return null
  const names = await Promise.all(rows.map(({ folder }) => folderNames(folder)))
  const cached = profilesByDb.get(db)
  const next = new Map<string, CachedProfile>()
  for (const [i, { folder, revision }] of rows.entries()) {
    const known = cached?.get(folder)
    const labels = mayTouchInBackground(folder) ? names[i]! : [basename(folder)]
    if (known && known.revision === revision && known.labels.length === labels.length && labels.every((name, index) => known.labels[index] === name)) {
      next.set(folder, known)
    } else {
      const sessions = stmt(db, HISTORY_SQL).all(folder, folder).map(row => String(row.text))
      next.set(folder, { revision, labels, value: profile({ folder, names: labels, sessions }) })
    }
  }
  // Retain only word counts for the current picker, never raw messages or the user's decision.
  profilesByDb.set(db, next)
  return suggest([...next.values()].map(p => p.value), picked, said)
}

interface CachedProfile { revision: number; labels: string[]; value: Profile }
const profilesByDb = new WeakMap<DatabaseSync, Map<string, CachedProfile>>()

// Each session once: an outside session Orbit took over is its run.
const HISTORY_SQL = `SELECT coalesce(r.title, r.generated_title, '') || char(10) || substr(r.instruction, 1, ${MESSAGE_CHARS}) AS text,
         coalesce(r.last_event_at, r.started_at, 0) AS at
    FROM runs r WHERE r.folder = ?
  UNION ALL
  SELECT coalesce(title, '') || char(10) || substr(first_message, 1, ${MESSAGE_CHARS}), last_activity_at
    FROM external_sessions WHERE folder = ? AND run_id IS NULL
  ORDER BY at DESC LIMIT ${SESSIONS_READ}`

const namesRead = new Map<string, string[]>()

async function optionalText(path: string) {
  try {
    return await readFile(path, 'utf8')
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
}

/**
 * A folder's names: its last name, and where background work may read it, its package's name (scope aside) and its
 * repository's origin name (a worktree's or a subfolder's too). Read once per folder while Orbit runs; a folder
 * background work may not read yet gets its last name alone, and one whose repository refused the read is read again.
 */
export async function folderNames(folder: string): Promise<string[]> {
  if (!mayTouchInBackground(folder)) return [basename(folder)]
  const known = namesRead.get(folder)
  if (known) return known
  const names = [basename(folder)]
  const [text, repo] = await Promise.all([optionalText(join(folder, 'package.json')), readGitPointerAsync(folder)])
  const pkg = parseJsonObject<{ name?: unknown }>(text)
  if (typeof pkg?.name === 'string') names.push(pkg.name.replace(/^@[^/]+\//, ''))
  const config = !repo.refused && repo.pointer && mayTouchInBackground(folder) ? await optionalText(join(repo.pointer.commonDir, 'config')) : null
  const origin = config?.match(/\[remote "origin"\][^[]*?url\s*=\s*\S*?([^/:\s]+?)(?:\.git)?\s*$/m)
  if (origin?.[1]) names.push(origin[1])
  // A repository refused now (EPERM) is read again next time.
  if (!repo.refused) namesRead.set(folder, names)
  return names
}
