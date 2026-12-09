import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, relative, sep } from 'node:path'
import { EXTRA_FOLDERS_MAX, extraFolderGone, folderList } from '../shared/extraFolders'
import { homeRelative } from '../shared/outside'
import { tooBroad } from './approvals/protocol'
import { isMissing } from './fsErrors'
import { isInside, realHome, realOrResolved } from './paths'
import { belowWorktree, isProtectedFolder } from './protectedPaths'
import { usableFolder } from './taskGroups/folders'

/** Why a list holding more than EXTRA_FOLDERS_MAX folders is refused. */
const TOO_MANY = `A session takes at most ${EXTRA_FOLDERS_MAX} extra folders`

/** Why an extra folder whose path, as given or resolved, holds a line break or null character is refused. */
const LINE_BREAK = "An extra folder's path cannot hold a line break: choose another folder"

/**
 * Whether a real path is a system folder or another user's, which no session takes as an extra folder: one directly
 * under the root (/Library, /private, /Applications, /Volumes), anything under /System (its Data volume spells every
 * folder a second way, /System/Volumes/Data/Users among them, which realpath leaves as given), one directly under
 * /private (/private/tmp, /private/var), or one beside the home folder (another user's home, /Users/Shared). Folders
 * inside the others pass: a project on another drive, or in a temp folder.
 */
export function systemFolder(path: string, home: string): boolean {
  if (path === '/System' || path.startsWith('/System/')) return true
  const parent = dirname(path)
  if (parent === '/' || parent === '/private') return true
  return parent === dirname(home) && path !== home
}

/** Whether a path holds a line break or null character, which no launch argument carries. */
const breaksLine = (path: string): boolean => /[\0\r\n]/.test(path)

/**
 * The most path spellings a list may carry. Each is read, so a longer list is refused before any is; the cap of
 * EXTRA_FOLDERS_MAX counts the folders they resolve to (two spellings of one folder are one).
 */
const SPELLINGS_MAX = 64

/** Why an extra folder macOS (or the disk) would not let Orbit read is refused: it is there, so it is not called gone. */
const unreadable = (shown: string): string => `Orbit could not read extra folder ${shown}: give Orbit access to it in System Settings, or remove it`

/**
 * What reading an extra folder found: its real path (symlinks resolved) and whether that is a folder; `real` null when
 * nothing is there (isMissing). Any other failure (macOS refused access, a disk error) is `error`: such a folder is not
 * known to be gone. Compared as they are: realpath answers each part of the path as the disk spells it, on a
 * case-insensitive volume too (probed 2026-12-09: `~/documents` reads back `~/Documents`), so two spellings of one
 * folder read the same, and two folders a case-sensitive volume tells apart stay two.
 */
type Read = { real: string | null; directory: boolean } | { error: unknown }

async function readFolder(path: string): Promise<Read> {
  let real: string
  try {
    real = await realpath(path)
  } catch (err) {
    return isMissing(err) ? { real: null, directory: false } : { error: err }
  }
  try {
    return { real, directory: (await stat(real)).isDirectory() }
  } catch (err) {
    return isMissing(err) ? { real: null, directory: false } : { error: err }
  }
}

/** Whether two real paths overlap: one is the other, or holds it. */
const overlaps = (a: string, b: string): boolean => isInside(a, b) || isInside(b, a)

/**
 * The folder's segments below the home folder when it is in it, else all of its segments, read from inside an agent's
 * worktree (belowWorktree, as a side session's folder is): what isProtectedFolder reads.
 */
function protectedSegments(folder: string, home: string): string[] {
  const rel = isInside(home, folder) ? relative(home, folder) : folder
  return belowWorktree(rel.split(sep).filter(Boolean))
}

/**
 * Why a given extra folder is refused before anything on disk is read (a dash, a relative path, a line break or null
 * character, which no launch argument carries), else null.
 */
const shapeRefusal = (given: string): string | null =>
  given.startsWith('-')
    ? `Extra folder ${given} cannot start with a dash`
    : !isAbsolute(given)
      ? `Extra folder ${given} must be an absolute path`
      : breaksLine(given)
        ? LINE_BREAK
        : null

/** Refuses a list of more spellings than SPELLINGS_MAX, before any of them is read. */
function assertSpellings(given: readonly string[]): void {
  if (given.length > SPELLINGS_MAX) throw new Error(TOO_MANY)
}

/** The main folder's real path; null for none (the Tasks list) and for a run that names none (''). */
const realMain = (main: string | null): Promise<string | null> => (main ? realOrResolved(main) : Promise.resolve(null))

/**
 * The extra folders a request may carry, cleaned: each resolved through symlinks before any other check, duplicates
 * dropped, order kept. `main` is the session's main folder (null, or '' for a run with none, for the Tasks list). Throws
 * an Error whose message is the refusal shown to Chad; main decides here, the renderer only shows it. Every folder is
 * read at once, then checked in list order, so the first refusal is the one a folder-by-folder check would meet.
 * `dropMain` (a task group's send, whose list every task shares) drops an extra that is the main folder rather than
 * refusing it; one that only overlaps it is still refused. `saved`, the list this one replaces: an entry already in it
 * is kept as it is, unread, so taking folders out never fails on the ones left (each is checked again at send), while
 * one added is checked in full, against the kept ones too.
 */
export async function validateExtraFolders(
  main: string | null,
  folders: unknown,
  opts: { home?: string; dropMain?: boolean; saved?: readonly string[] } = {},
): Promise<string[]> {
  const given = folderList(folders)
  assertSpellings(given)
  const saved = new Set(opts.saved ?? [])
  const [home, mainReal, read] = await Promise.all([
    opts.home === undefined ? realHome() : realOrResolved(opts.home),
    realMain(main),
    Promise.all(given.map((g) => (saved.has(g) || shapeRefusal(g) ? null : readFolder(g)))),
  ])
  // The saved entries this list keeps, wherever they sit in it: an added one may not overlap any of them.
  const keeps = given.filter((g) => saved.has(g))
  const kept: string[] = []
  for (const [i, g] of given.entries()) {
    if (saved.has(g)) {
      if (!kept.includes(g)) kept.push(g)
      continue
    }
    const shape = shapeRefusal(g)
    if (shape) throw new Error(shape)
    const found = read[i]!
    if ('error' in found) throw new Error(unreadable(homeRelative(g, home)))
    const path = found.real
    if (path === null) throw new Error(extraFolderGone(homeRelative(g, home)))
    if (breaksLine(path)) throw new Error(LINE_BREAK)
    const where = homeRelative(path, home)
    if (!found.directory) throw new Error(`Extra folder ${where} is not a folder`)
    if (tooBroad(path, home)) throw new Error(`Extra folder ${where} is too broad to share with a session`)
    if (systemFolder(path, home)) throw new Error(`Extra folder ${where} is a system folder or another user's, which a session cannot take`)
    if (isProtectedFolder(protectedSegments(path, home))) throw new Error(`Extra folder ${where} is a protected folder`)
    if (kept.includes(path) || keeps.includes(path)) continue
    if (opts.dropMain && path === mainReal) continue
    if (mainReal !== null && overlaps(mainReal, path)) {
      throw new Error(`Extra folder ${where} overlaps the main folder, which the session already has`)
    }
    const clash = [...kept, ...keeps].find((k) => overlaps(k, path))
    if (clash) throw new Error(`Extra folder ${where} overlaps ${homeRelative(clash, home)}, another extra folder`)
    kept.push(path)
  }
  if (kept.length > EXTRA_FOLDERS_MAX) throw new Error(TOO_MANY)
  return kept
}

/**
 * The extra folders a new session's `@` menu may list, of those its composer holds (not validated yet: Start checks
 * them): a list of too many spellings, or an entry no check would let through by its shape, is refused before anything
 * is read, and one naming more folders than a session takes once read. One that resolves to a folder a session may not
 * take (too broad, a system folder or another user's, protected, a line break in its real path, or overlapping the main
 * folder, whose files are listed already) is left out, so the menu never lists what Start would refuse. One that is
 * gone or cannot be read stays, as given, so the listing names it as such (listSessionFiles).
 */
export async function listableExtraFolders(main: string | null, folders: unknown, opts: { home?: string } = {}): Promise<string[]> {
  const given = folderList(folders)
  assertSpellings(given)
  for (const g of given) {
    const shape = shapeRefusal(g)
    if (shape) throw new Error(shape)
  }
  const [home, mainReal, read] = await Promise.all([
    opts.home === undefined ? realHome() : realOrResolved(opts.home),
    realMain(main),
    Promise.all(given.map(readFolder)),
  ])
  // Each folder once, by its real path when it has one, else as given: listed by the first spelling that names it, so
  // its files are listed once.
  const keys = read.map((found, i) => ('real' in found && found.real !== null ? found.real : given[i]!))
  if (new Set(keys).size > EXTRA_FOLDERS_MAX) throw new Error(TOO_MANY)
  return given.filter((_, i) => {
    if (keys.indexOf(keys[i]!) !== i) return false
    const found = read[i]!
    if ('error' in found || found.real === null || !found.directory) return true
    const path = found.real
    return (
      !breaksLine(path) &&
      !tooBroad(path, home) &&
      !systemFolder(path, home) &&
      !isProtectedFolder(protectedSegments(path, home)) &&
      !(mainReal !== null && overlaps(mainReal, path))
    )
  })
}

/**
 * What a live session may be given of a saved list: each entry that passes validateExtraFolders now, checked against
 * the ones kept before it, in order, as its real path; any other (gone, unreadable, protected or overlapping by now) is
 * left out. Taking a folder out keeps the others unread (validateExtraFolders' `saved`), so a session is handed this
 * narrowing of the saved list, never an entry no check passed; the next send checks the whole list and refuses it until
 * Chad removes the ones left out.
 */
export async function usableExtraFolders(main: string | null, folders: readonly string[], opts: { home?: string } = {}): Promise<string[]> {
  let usable: string[] = []
  for (const f of folders) {
    try {
      usable = await validateExtraFolders(main, [...usable, f], { ...opts, saved: usable })
    } catch {
      // Left out: the send's own check names it.
    }
  }
  return usable
}

/**
 * Which of `folders` (absolute paths) are gone: nothing there, or no longer a folder (usableFolder). One that cannot be
 * read to tell (macOS refused access) is not known to be gone, so it is not named.
 */
export async function goneFolders(folders: unknown): Promise<string[]> {
  const given = folderList(folders).filter((f) => isAbsolute(f))
  const usable = await Promise.all(given.map((f) => usableFolder(f).catch(() => true)))
  return given.filter((_, i) => !usable[i])
}
