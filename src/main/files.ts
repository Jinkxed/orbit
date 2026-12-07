import { spawn } from 'node:child_process'
import type { Dirent } from 'node:fs'
import { lstat, readdir, readlink, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { FILE_LIST_MAX, type FileListing } from '../shared/files'
import { GUARDED_FOLDERS, guardedPath } from '../shared/folderAccess'
import { isMissing, isUnreadable } from './fsErrors'
import { GIT_ENV } from './git/cli'
import { collectStderr, withStderr } from './providers/common'

/**
 * What git says when it will not list the folder but a walk can: it is in no work tree (outside any repository, or
 * inside a `.git` or bare one), or in a repository another user owns that git refuses to read (safe.directory).
 */
const WALK_INSTEAD = /not a git repository|must be run in a work tree|dubious ownership/i

/**
 * The home folder's folders a listing never reaches into, from wherever it starts: the ones macOS guards with a privacy
 * prompt (GUARDED_FOLDERS), so typing `@` in a folder outside them never asks for folder access, and Library and the
 * media folders, which hold app data and media, not work. A walk never enters them, and a link pointing into one is
 * never followed (nor listed). A folder inside one is listed as asked: typing `@` there is Chad reading that folder.
 */
const homeSkips = (home: string): Set<string> =>
  new Set([...GUARDED_FOLDERS.map((name) => guardedPath(name, home)), ...['Library', 'Movies', 'Music', 'Pictures'].map((name) => join(home, name))])

/**
 * A folder's files for the composer's `@` menu: paths relative to it, with `/` separators, sorted. In a git work tree
 * they are what git lists there (tracked files still on disk, and untracked files not ignored); elsewhere, with no git,
 * in a folder the repository ignores (git lists nothing there), where git refuses (WALK_INSTEAD), and for the home
 * folder or one holding it (a dotfiles repository would have git read every guarded folder), a walk of the folder that
 * skips dot-folders, node_modules, symlinked folders, Finder's .DS_Store and the home folder's skipped ones
 * (homeSkips). The folder and home are compared as their real paths, so a link to either is no way around that. Stops
 * at `max` files, `truncated` then true. A folder that is not there throws. `bin` is git's, `home` the home folder
 * (tests pass a temp one).
 */
export async function listFolderFiles(folder: string, max = FILE_LIST_MAX, { bin = 'git', home = homedir() }: { bin?: string; home?: string } = {}): Promise<FileListing> {
  let root: string
  try {
    root = await realpath(folder)
  } catch (err) {
    if (isMissing(err)) throw new Error(`The folder ${folder} is not there`)
    throw err
  }
  if (!(await stat(root)).isDirectory()) throw new Error(`${folder} is not a folder`)
  const realHome = await realpath(home).catch(() => home)
  const holdsHome = realHome === root || realHome.startsWith(root === '/' ? '/' : `${root}/`)
  const at: Listing = { root, skipped: homeSkips(realHome), folders: new Map() }
  const accept = async (paths: string[]) => {
    const kept = await Promise.all(paths.map((path) => isFileAt(at, path)))
    return paths.filter((_, i) => kept[i])
  }
  const listed = holdsHome ? null : await gitFiles(root, max, bin, accept)
  const found = listed && (listed.files.length > 0 || !(await gitIgnores(root, bin))) ? listed : await walk(at, max)
  return { files: found.files.sort(), truncated: found.truncated }
}

/** git's environment for these reads: never prompting, and in the C locale, so WALK_INSTEAD reads its messages in any language. */
const gitEnv = (): NodeJS.ProcessEnv => ({ ...process.env, ...GIT_ENV, LC_ALL: 'C' })
/**
 * No command the repository's config names runs (a cloned repository's core.fsmonitor would, on every `@`), and no lock
 * is taken: as probeGitAt reads status. ls-files and check-ignore run no clean or process filter, reading no file's
 * contents.
 */
const SAFE = ['--no-optional-locks', '-c', 'core.fsmonitor=false']

/** Whether the repository ignores the folder itself (an ignored build or temp folder): git lists nothing in it. */
function gitIgnores(root: string, bin: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(bin, [...SAFE, 'check-ignore', '-q', '.'], { cwd: root, env: gitEnv(), stdio: 'ignore' })
    child.on('error', () => resolve(false))
    child.on('close', (code) => resolve(code === 0))
  })
}

/**
 * Whether `path` is `folder` or inside it, as macOS's default volumes compare paths: without case. For the guarded
 * folders only, where matching more is the safe side.
 */
const withinAnyCase = (path: string, folder: string): boolean => within(path.toLowerCase(), folder.toLowerCase())
/** Whether `path` is `folder` or inside it, exactly (a case-sensitive volume can hold siblings that differ in case). */
const within = (path: string, folder: string): boolean => path === folder || path.startsWith(folder === '/' ? '/' : `${folder}/`)
/** The folder `rel` is in, '' for the root's own. */
const parentOf = (rel: string): string => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '')

/** One listing's folder, the home folders it never reaches into (homeSkips), and its folders' verdicts (plainFolder). */
interface Listing {
  root: string
  skipped: ReadonlySet<string>
  folders: Map<string, Promise<boolean>>
}

/** Whether `rel` lies in a guarded home folder the listing's folder is not itself in: never touched, not even by lstat. */
const guarded = (at: Listing, rel: string): boolean => {
  const path = join(at.root, rel)
  return [...at.skipped].some((s) => withinAnyCase(path, s) && !withinAnyCase(at.root, s))
}

/**
 * Whether `rel` (a folder under the root, '' the root) and every folder above it are plain folders, none a link and none
 * guarded: an lstat of each, once per listing.
 */
function plainFolder(at: Listing, rel: string): Promise<boolean> {
  if (rel === '') return Promise.resolve(true)
  let verdict = at.folders.get(rel)
  if (!verdict) {
    verdict = plainFolder(at, parentOf(rel)).then(
      (ok) => ok && !guarded(at, rel) && lstat(join(at.root, rel)).then((s) => s.isDirectory(), () => false),
    )
    at.folders.set(rel, verdict)
  }
  return verdict
}

/**
 * Whether `rel` under the root is a file the agent can read, nothing followed on the way: a plain file in plain folders
 * (git can list a tracked path whose folder became a link since), or a link to one inside the listed folder. A link's
 * target is read part by part in the order the filesystem would take it, each part checked before the next (a `..` never
 * leaves the folder, nor skips a part unchecked), through no other link and into no guarded home folder the listed
 * folder is not itself in. A tracked file deleted since or left out by a sparse checkout, a submodule (a folder git
 * lists as one path), and a link pointing anywhere else are none. Every check is an lstat of a path inside the folder,
 * so listing never touches a folder macOS guards that Chad did not pick (following a link into ~/Documents would ask).
 */
async function isFileAt(at: Listing, rel: string): Promise<boolean> {
  try {
    if (guarded(at, rel) || !(await plainFolder(at, parentOf(rel)))) return false
    const own = await lstat(join(at.root, rel))
    if (!own.isSymbolicLink()) return own.isFile()
    const raw = await readlink(join(at.root, rel))
    let path: string
    let parts: string[]
    if (raw.startsWith('/')) {
      // An absolute target is taken as written: inside the folder, with no `..` to resolve on the way.
      const named = raw.split('/')
      if (named.includes('..') || !within(raw.replace(/\/+$/, ''), at.root)) return false
      path = ''
      parts = relative(at.root, raw).split('/')
    } else {
      path = parentOf(rel)
      parts = raw.split('/')
    }
    const steps = parts.filter((part) => part !== '' && part !== '.')
    for (const [i, part] of steps.entries()) {
      if (part === '..') {
        if (path === '') return false
        path = parentOf(path)
      } else {
        path = path === '' ? part : `${path}/${part}`
      }
      if (i < steps.length - 1 && part !== '..' && !(await plainFolder(at, path))) return false
    }
    if (path === '' || guarded(at, path) || !(await plainFolder(at, parentOf(path)))) return false
    const target = await lstat(join(at.root, path))
    return !target.isSymbolicLink() && target.isFile()
  } catch {
    return false
  }
}

/**
 * git's list of the work tree's files under `folder` (git gives them relative to its cwd) that `accept` keeps, read as
 * it streams, a batch at a time, so a huge tree stops once `max` are kept and git is ended there. An untracked repository
 * inside it (listed as `name/`) is a folder, not a file, and left out. Null when git will not list the folder
 * (WALK_INSTEAD) or is not installed. Waits on the process, with no clock: ls-files reads the index and the folder, and
 * asks nothing of a network or a terminal.
 */
function gitFiles(folder: string, max: number, bin: string, accept: (paths: string[]) => Promise<string[]>): Promise<FileListing | null> {
  return new Promise((resolve, reject) => {
    // --deduplicate: an unmerged file once, not once per stage.
    const args = [...SAFE, 'ls-files', '-co', '--exclude-standard', '--deduplicate', '-z']
    const child = spawn(bin, args, { cwd: folder, env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
    const files: string[] = []
    let truncated = false
    let rest = ''
    // Each batch is judged before git's next is read: the stream waits meanwhile.
    let judged = Promise.resolve()
    const stderr = collectStderr(child.stderr)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      const parts = (rest + chunk).split('\0')
      rest = parts.pop()!
      const batch = parts.filter((path) => !path.endsWith('/'))
      child.stdout.pause()
      judged = judged.then(async () => {
        if (truncated) return
        for (const path of await accept(batch)) {
          if (files.length === max) {
            truncated = true
            child.stdout.destroy()
            child.kill()
            return
          }
          files.push(path)
        }
        child.stdout.resume()
      })
    })
    child.on('error', (err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? resolve(null) : reject(err)))
    child.on('close', (code) =>
      void judged.then(() => {
        if (truncated || code === 0) return resolve({ files, truncated })
        if (WALK_INSTEAD.test(stderr.join('\n'))) return resolve(null)
        reject(new Error(withStderr(`git ls-files failed in ${folder} (exit ${code})`, stderr)))
      }),
    )
  })
}

/**
 * A folder's files, depth first in name order, stopping once `max` are found (truncated when one more is there). A
 * symlink counts as a file when it points to one (isFileAt); a symlinked folder is never entered, so no link loops. A subfolder
 * that cannot be read (macOS privacy, permissions) is passed over, and a `skipped` one never entered; the folder itself
 * failing throws.
 */
async function walk(at: Listing, max: number): Promise<FileListing> {
  const { root, skipped } = at
  const files: string[] = []
  /** Lists `rel`'s files into `files`; false once a file past `max` is met. */
  const visit = async (rel: string): Promise<boolean> => {
    let entries: Dirent[]
    try {
      entries = await readdir(join(root, rel), { withFileTypes: true })
    } catch (err) {
      if (rel !== '' && (isUnreadable(err) || isMissing(err))) return true
      throw err
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const path = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules' || skipped.has(join(root, path))) continue
        if (!(await visit(path))) return false
      } else if (entry.name !== '.DS_Store' && (entry.isFile() || (entry.isSymbolicLink() && (await isFileAt(at, path))))) {
        if (files.length === max) return false
        files.push(path)
      }
    }
    return true
  }
  const complete = await visit('')
  return { files, truncated: !complete }
}

