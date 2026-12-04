import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { errorMessage } from '../shared/errors'
import { GUARDED_FOLDERS, guardedPath, guardedRootOf } from '../shared/folderAccess'
import { localImageType, requestedLocalImage } from '../shared/localImages'
import { resolveFileHref } from './fileLinks'
import type { FolderChecks } from './folderGrant'

/** The largest file the orbit-file: scheme serves: past this a thumbnail is not worth reading the whole file into memory. */
export const MAX_LOCAL_IMAGE_BYTES = 50 * 1024 * 1024

/** The most symlinks one path may pass through, as the kernel allows (MAXSYMLINKS); past it the path is a loop. */
const MAX_LINKS = 32

/** An entry as lstat sees it: whether it is a link, and its identity (device and inode), whatever its path's spelling. */
export interface Entry {
  isSymbolicLink(): boolean
  dev: number
  ino: number
}

export interface LocalImageDeps {
  home: string
  /**
   * Whether Orbit may touch `path` on disk without Chad having asked (thumbnailMayTouch): a thumbnail renders on its
   * own, so it must never set off a macOS privacy prompt for a guarded folder Orbit holds no grant for.
   */
  mayTouch: (path: string) => boolean | Promise<boolean>
  /** fs.promises.lstat: the entry itself, a symlink not followed. */
  lstat: (path: string) => Promise<Entry>
  /** fs.promises.readlink: where a symlink points, as written in it. */
  readlink: (path: string) => Promise<string>
  /** The bytes of the regular file at `path`, never through a symlink, or null when it is no such file or over `max` (readImageFile). */
  readImage: (path: string, max: number) => Promise<Buffer | null>
  /** Where a failure other than a missing file is reported. */
  log?: (message: string) => void
}

/**
 * Whether a thumbnail may touch `path`: anywhere Orbit's background work may (the grants), or inside a guarded folder
 * whose check the thread view already has under way (its first open), once that check opens it, so the thumbnails it
 * shows wait on that answer rather than failing. It never starts a check: only something Chad did does.
 */
export function thumbnailMayTouch(
  grants: { mayTouch(path: string): boolean },
  checks: Pick<FolderChecks, 'pending' | 'blocks' | 'opened'>,
  home: string,
): (path: string) => Promise<boolean> {
  return async (path) => {
    if (grants.mayTouch(path)) return true
    const root = guardedRootOf(path, home)
    return root !== null && checks.pending(root) && !(await checks.blocks(root)) && checks.opened(root)
  }
}

/**
 * Reads the file at `path` through one handle: opened without following a symlink and without waiting (a named pipe
 * with no writer would hold the open forever), then checked on that handle (a regular file, at most `max` bytes) and
 * read from it, so the bytes are the file that was checked even if the path is swapped for a link meanwhile. Null when
 * it is no regular file or is too big.
 */
export async function readImageFile(path: string, max: number): Promise<Buffer | null> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    return info.isFile() && info.size <= max ? await handle.readFile() : null
  } finally {
    await handle.close()
  }
}

const notFound = (): Response => new Response(null, { status: 404 })

/** The Data volume's firmlinked spelling of a path (`/System/Volumes/Data/Users/...`), which is the same file. */
const DATA_VOLUME = /^\/System\/Volumes\/Data(?=\/|$)/i
const firmlinked = (path: string): string => path.replace(DATA_VOLUME, '') || '/'

/**
 * Roots a thumbnail never touches, since touching a path there reaches past this Mac or asks Chad first: the
 * automounter's (/etc/auto_master: /net's hosts, /home, /Network/Servers), where a touch makes macOS reach the server a
 * path names, so injected text in a message could name a host and hear from Orbit; /Volumes, where macOS asks before
 * Orbit reads a removable or network volume; and ~/Library, where other apps' data, mail and iCloud Drive ask too.
 */
const offLimitsRoots = (home: string): string[] => ['/net', '/home', '/Network', '/Volumes', join(home, 'Library')]

/**
 * Whether a path is at or under a root a thumbnail never touches, as spelled (either spelling, any case). A spelling
 * the filesystem folds but this does not (`ſ` for `s`) is caught by identity instead (realPath).
 */
export function isOffLimits(path: string, home: string): boolean {
  const lower = firmlinked(path).toLowerCase()
  return offLimitsRoots(home).some((root) => {
    const r = root.toLowerCase()
    return lower === r || lower.startsWith(`${r}/`)
  })
}

/** Whether a thumbnail may touch `path` as spelled (off-limits roots, then mayTouch on its plain spelling). */
const mayTouch = async (path: string, deps: LocalImageDeps): Promise<boolean> =>
  !isOffLimits(path, deps.home) && (await deps.mayTouch(firmlinked(path)))

const idOf = (e: Entry): string => `${e.dev}:${e.ino}`

/** Each guarded or off-limits root by identity: its plain path, and whether it is off limits. Roots not there are left out. */
async function protectedRoots(deps: LocalImageDeps): Promise<Map<string, { path: string; offLimits: boolean }>> {
  const roots = [
    ...GUARDED_FOLDERS.map((name) => ({ path: guardedPath(name, deps.home), offLimits: false })),
    ...offLimitsRoots(deps.home).map((path) => ({ path, offLimits: true })),
  ]
  const found = await Promise.all(roots.map(async (root) => [await deps.lstat(root.path).then(idOf, () => null), root] as const))
  return new Map(found.filter((f): f is readonly [string, (typeof roots)[number]] => f[0] !== null))
}

/**
 * The real path an absolute path names, resolved one entry at a time, each checked (mayTouch) before it is touched: a
 * symlink's target is checked before it is followed, so no link leads a thumbnail into a guarded folder or an off-limits
 * root. An entry that is such a root by identity, however its name is spelled (case, `ſ`, Unicode form), stands for
 * that root's plain path from there on, so its checks hold for every spelling the filesystem accepts. Null when any
 * step may not be touched or the links loop; rejects when an entry is missing.
 */
async function realPath(path: string, deps: LocalImageDeps): Promise<string | null> {
  const roots = await protectedRoots(deps)
  let done = '/'
  let rest = path.split('/')
  for (let links = 0; rest.length > 0; ) {
    const name = rest.shift()!
    if (name === '' || name === '.') continue
    if (name === '..') {
      done = dirname(done)
      continue
    }
    const next = join(done, name)
    if (!(await mayTouch(next, deps))) return null
    const entry = await deps.lstat(next)
    // A protected root by identity is checked before anything else, a root that is itself a link included.
    const root = roots.get(idOf(entry))
    if (root && (root.offLimits || !(await deps.mayTouch(root.path)))) return null
    if (entry.isSymbolicLink()) {
      if (++links > MAX_LINKS) return null
      const target = await deps.readlink(next)
      rest = [...target.split('/'), ...rest]
      if (target.startsWith('/')) done = '/'
      continue
    }
    done = root ? root.path : next
  }
  return done
}

/** A failure worth a log line: anything but a file that is not there (a link to a render not written yet). */
const missing = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException | null)?.code ?? '')

/**
 * Serves the orbit-file: scheme: the local image a link in an agent's message names (requestedLocalImage), resolved as
 * a click on the link resolves it (resolveFileHref), as its bytes with its type. The real file decides (realPath, then
 * readImage on it): it must be a regular file with an image extension, at most MAX_LOCAL_IMAGE_BYTES, reached through
 * nothing Orbit may not touch. Anything else is a 404 with no body, so the scheme reads no other kind of file; a
 * failure other than a missing file is logged.
 */
export async function serveLocalImage(request: Request, deps: LocalImageDeps): Promise<Response> {
  const asked = requestedLocalImage(request.url)
  const path = asked && resolveFileHref(asked.href, asked.folder, deps.home)
  if (!path) return notFound()
  try {
    const real = await realPath(path, deps)
    const type = real && localImageType(real)
    const bytes = real && type && (await deps.readImage(real, MAX_LOCAL_IMAGE_BYTES))
    // no-store: agents write a new render over the old one under the same name, and the thumbnail must show the file
    // as it is now.
    return bytes ? new Response(bytes, { headers: { 'Content-Type': type!, 'Cache-Control': 'no-store' } }) : notFound()
  } catch (err) {
    if (!missing(err)) (deps.log ?? console.warn)(`[orbit] could not show the image at ${path}: ${errorMessage(err)}`)
    return notFound()
  }
}
