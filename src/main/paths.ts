import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * The default data root: a Data folder inside Orbit's Application Support folder. Electron fills that folder (its
 * userData) with its own caches; Orbit's data gets a folder Electron never writes. Not ~/Documents, so Orbit needs no
 * Documents access for its own data.
 */
export const defaultOrbitHome = (home: string = homedir()): string => join(home, 'Library', 'Application Support', 'Orbit', 'Data')

/** Where the data root was before it moved to Application Support; moved once by `pnpm move-data-root`, never read by Orbit. */
export const legacyOrbitHome = (home: string = homedir()): string => join(home, 'Documents', 'orbit')

/** Data root. ORBIT_HOME overrides the default ~/Library/Application Support/Orbit/Data (tests always set it). */
export function orbitHome(): string {
  const override = process.env['ORBIT_HOME']
  return override ? resolve(override) : defaultOrbitHome()
}

/** Where comparison runs work, one folder per run: never a goal's folder for suggestions, never an outside session. */
export function comparisonsRoot(): string {
  return join(orbitHome(), 'comparisons')
}

/** Where the Tasks session runs: one folder for every session, never a goal's folder. */
export function forYouHome(): string {
  return join(orbitHome(), 'for-you')
}

/** Where Orbit keeps the hook scripts it installs into other tools' settings, at a path that does not move with the app. */
export function hooksDir(): string {
  return join(orbitHome(), 'hooks')
}

/** Where Orbit's Claude approval hook leaves one marker per session waiting on a tool approval. Orbit owns this folder. */
export function claudeSignalsDir(): string {
  return join(orbitHome(), 'signals', 'claude')
}

/** macOS caps a Unix socket path at 104 bytes, the terminating NUL included. */
export const MAX_SOCKET_PATH = 103

/** Whether `path` is short enough for a Unix socket. */
export const fitsUnixSocket = (path: string): boolean => Buffer.byteLength(path) <= MAX_SOCKET_PATH

/** `path`, once checked short enough for a Unix socket; throws naming `what` (e.g. "Keeper socket") when it is not. */
export function unixSocketPath(path: string, what: string): string {
  if (!fitsUnixSocket(path)) throw new Error(`${what} path is too long for a Unix socket: ${path}`)
  return path
}

/**
 * The Unix socket Orbit's approval forwarder connects to, in an owner-only folder. Short on purpose: macOS caps a
 * socket path at 104 bytes.
 */
export function approvalSocketPath(): string {
  return join(orbitHome(), 'run', 'approvals.sock')
}

/** Where images Chad attaches to messages are saved, one file per image, owner-only. */
export function attachmentsDir(): string {
  return join(orbitHome(), 'attachments')
}

/** The database's file name in the data root. */
export const DB_FILE = 'orbit.db'

export function dbPath(): string {
  return join(orbitHome(), DB_FILE)
}

/** Home folder for a goal. Throws for any slug that could escape projects/. */
export function goalHome(slug: string): string {
  if (!SLUG.test(slug)) throw new Error(`Invalid goal slug: ${JSON.stringify(slug)}`)
  const projects = join(orbitHome(), 'projects')
  const dir = resolve(projects, slug)
  if (!dir.startsWith(projects + sep)) throw new Error(`Goal home escapes projects: ${slug}`)
  return dir
}

/** Theme files: `*.json` here are read as themes alongside the built-in ones (data only, never code). */
export function themesDir(): string {
  return join(orbitHome(), 'themes')
}

/** Where Orbit keeps per-folder skill injection folders: `skills/<provider>/<key>/`. Never inside a CLI's own folders. */
export function skillsDir(): string {
  return join(orbitHome(), 'skills')
}

/**
 * Whether `path` is `root` itself or inside it, compared as written (resolve symlinks first where that matters). By the
 * relative path, so a sibling sharing a prefix (`/a/dst-other` for `/a/dst`) is outside, and `..` never climbs in.
 */
export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}
