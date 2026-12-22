import { lstatSync, realpathSync, type BigIntStats } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ATTACHMENTS_FOLDER } from '../shared/attachments'

/**
 * The default data root: a Data folder inside Orbit's Application Support folder. Electron fills that folder (its
 * userData) with its own caches; Orbit's data gets a folder Electron never writes. Not ~/Documents, so Orbit needs no
 * Documents access for its own data.
 */
export const defaultOrbitHome = (home: string = homedir()): string => join(home, 'Library', 'Application Support', 'Orbit', 'Data')

/** Where the data root was before it moved to Application Support; moved once by `pnpm move-data-root`, never read by Orbit. */
export const legacyOrbitHome = (home: string = homedir()): string => join(home, 'Documents', 'orbit')

/** The account's own home folder whatever HOME says; HOME itself when the account has no passwd entry (so refused). */
function accountHome(): string {
  try {
    return userInfo().homedir
  } catch {
    return homedir()
  }
}

/** The data root `env` names: its ORBIT_HOME, else the default. A path only: Orbit's data goes through orbitHome(). */
export const dataRootIn = (env: NodeJS.ProcessEnv): string => {
  const override = env['ORBIT_HOME']
  return override ? resolve(override) : defaultOrbitHome()
}

/**
 * Data root. ORBIT_HOME overrides the default ~/Library/Application Support/Orbit/Data. In a test run (vitest sets
 * VITEST) the default may only fall under a HOME of the test's own: one that reached the account's real home would read
 * and write the user's real data, as a timed-out test's cleanup that ran on into the next test once did, so it throws.
 */
export function orbitHome(): string {
  if (!process.env['ORBIT_HOME'] && process.env['VITEST'] && homedir() === accountHome()) {
    throw new Error("ORBIT_HOME is unset in a test run: Orbit will not use the account's real data root")
  }
  return dataRootIn(process.env)
}

/** Filesystem identity of a directory entry, with birth time to distinguish reused inode numbers. */
export function directoryIdentity(path: string): string | null {
  const info = lstatSync(path, { bigint: true })
  return info.isDirectory() ? directoryKey(info) : null
}

export const directoryKey = (info: BigIntStats): string => `${info.dev}:${info.ino}:${info.birthtimeNs}`

/** Where Scratch sessions run, a new folder each (newScratchFolder): never a recent folder. */
export function scratchRoot(): string {
  return join(orbitHome(), 'scratch')
}

/** Shifts' own folder: their items' workspaces and check logs (shifts/workspace.ts). */
export function shiftsDir(): string {
  return join(orbitHome(), 'shifts')
}

/** Where shift items' sessions work, one linked worktree each (shifts/workspace.ts workspaceRoot). */
export function shiftWorkspacesDir(): string {
  return join(shiftsDir(), 'work')
}

/** Where the Tasks session runs: one folder for every session, never a project's. */
export function forYouHome(): string {
  return join(orbitHome(), 'for-you')
}

/**
 * Where Orbit keeps its notes on the hooks it installs into other tools' settings (the hooks carry their scripts in
 * their commands; the scripts older builds wrote here go once nothing can run them, hooks/leftoverScripts.ts).
 */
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

/** The Unix socket each run's `orbit` MCP relay reaches Orbit's session tools on (sessionTools/launch.ts), beside it. */
export function sessionToolsSocketPath(): string {
  return join(orbitHome(), 'run', 'tools.sock')
}

/** Where images Chad attaches to messages are saved, one file per image, owner-only. */
export function attachmentsDir(): string {
  return join(orbitHome(), ATTACHMENTS_FOLDER)
}

/** The database's file name in the data root. */
export const DB_FILE = 'orbit.db'

export function dbPath(): string {
  return join(orbitHome(), DB_FILE)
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

/** A path's realpath, or the path resolved as written when it does not resolve (missing, or unreadable). */
export const realOrResolved = (path: string): Promise<string> => realpath(path).catch(() => resolve(path))

/**
 * realOrResolved, synchronously: every symlink resolved (realpath(3), so the on-disk letter case, as Codex keys projects),
 * or the path resolved as written when it cannot be (it is gone).
 */
export const realOrSelf = (path: string): string => {
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

let realHomeOf: { home: string; real: Promise<string> } | null = null
/** The home folder's real path (realOrResolved), resolved once for as long as HOME names the same folder. */
export function realHome(): Promise<string> {
  const home = homedir()
  if (realHomeOf?.home !== home) realHomeOf = { home, real: realOrResolved(home) }
  return realHomeOf.real
}
