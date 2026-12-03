import { opendir } from 'node:fs/promises'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../shared/errors'
import { GUARDED_FOLDERS, guardedFolderOf, guardedPath, guardedRootOf } from '../shared/folderAccess'
import { mayTouchInBackground } from './backgroundAccess'
import { getSetting, setSetting } from './store/settings'

/** Opens a folder for listing; rejects with the open's error, EPERM when macOS keeps Orbit out of it. */
export type FolderProbe = (path: string) => Promise<unknown>

/** Opens the folder and closes it at once: the same EPERM answer as listing it, without reading the listing. */
const openFolder: FolderProbe = async (path) => {
  const dir = await opendir(path)
  await dir.close()
}

/** How long one check of a folder stands: the thread view asks on every refresh, and a grant changes rarely. */
export const FOLDER_CHECK_MS = 30_000

/**
 * Whether macOS keeps Orbit itself out of a guarded folder root: Orbit opens it (`probe`) and only EPERM says so. An
 * open that works means Orbit holds the grant (its CLIs share it), so an "Operation not permitted" there was
 * something else, a sandbox's refusal; any other failure is no folder Chad can allow.
 * Each root's answer stands for `ttlMs` once it is in. A check still under way stands too, however long it takes: the
 * open can wait on a macOS privacy prompt until Chad answers it, and a second open would only wait beside it.
 */
export function macOSBlocks(probe: FolderProbe = openFolder, ttlMs = FOLDER_CHECK_MS, now: () => number = Date.now): FolderChecks {
  /**
   * A root's check: `at` is when it answered, null while it is still under way; `opened` whether the open worked; `told`
   * the keys waiting on it.
   */
  type Check = { at: number | null; opened: boolean; blocked: Promise<boolean>; told: Set<string> }
  const checked = new Map<string, Check>()
  const underWay = (root: string) => {
    const check = checked.get(root)
    return check?.at === null ? check : undefined
  }
  return {
    blocks(root) {
      const last = checked.get(root)
      if (last && (last.at === null || now() - last.at < ttlMs)) return last.blocked
      const entry: Check = { at: null, opened: false, blocked: Promise.resolve(false), told: new Set() }
      entry.blocked = probe(root).then(
        () => {
          entry.opened = true
          return false
        },
        (err: unknown) => (err as NodeJS.ErrnoException | null)?.code === 'EPERM',
      )
      // First on the answer, so whoever reads it next finds the check no longer under way.
      void entry.blocked.then(() => (entry.at = now()))
      checked.set(root, entry)
      return entry.blocked
    },
    opened: (root) => checked.get(root)?.opened === true,
    pending: (root) => underWay(root) !== undefined,
    whenSettled(root, key, then) {
      const check = underWay(root)
      if (!check || check.told.has(key)) return
      check.told.add(key)
      void check.blocked.then(then)
    },
  }
}

/** The folder checks (macOSBlocks): each root's answer, and whether and when one still under way settles. */
export interface FolderChecks {
  /** Whether macOS keeps Orbit itself out of guarded folder `root`: the standing answer, or a check started for it. */
  blocks(root: string): Promise<boolean>
  /**
   * Whether `root`'s latest check opened it: Orbit holds its grant. Not blocked is not that: a root that is not there,
   * or fails some other way, is no folder Chad can allow.
   */
  opened(root: string): boolean
  /** Whether `root`'s check is still under way (it can wait on a macOS privacy prompt until Chad answers it). */
  pending(root: string): boolean
  /**
   * Once `root`'s check under way settles, `then` gets its answer: once per `key` however often asked while it is under
   * way; nothing when no check is under way.
   */
  whenSettled(root: string, key: string, then: (blocked: boolean) => void): void
}

/**
 * For `path` in a guarded folder background work may not touch yet (mayTouchInBackground), after something Chad did
 * there: checks that folder's root (`checks.blocks`, off the main thread; it can wait on a macOS privacy prompt until he
 * answers it) and records its grant (`grant`) only once the check opened the root. A stat getting in, a root not there
 * or one refused records nothing; a failed check is logged. Whether a check started: none for any other path.
 */
export function checkGuardedRoot(
  checks: FolderChecks,
  path: string,
  home: string,
  grant: (root: string) => void,
  log: (message: string) => void = console.warn,
): boolean {
  if (mayTouchInBackground(path)) return false
  const root = guardedRootOf(path, home)
  if (root === null) return false
  void checks.blocks(root).then(
    (blocked) => {
      if (!blocked && checks.opened(root)) grant(root)
    },
    (err: unknown) => log(`[orbit] could not check whether macOS keeps Orbit out of ${root}: ${errorMessage(err)}`),
  )
  return true
}

/** The settings key holding the guarded folders Orbit holds a grant for, by shown name (`["~/Documents"]`). */
export const FOLDER_GRANTS_KEY = 'orbit.folderGrants'

/**
 * The guarded folders (~/Desktop, ~/Documents, ~/Downloads) Orbit knows it holds macOS's grant for, from something
 * Chad did: a session Orbit started or resumed there got in, his thread view opened the folder, or marking a card done
 * read it. Orbit asks for no folder access up front, so nothing it does in the background (backgroundAccess) touches a
 * guarded folder until its root is here. Kept in the settings table, read once.
 */
export class FolderGrants {
  private granted: Set<string>

  /** `onGrant` runs after a root is first recorded, so what was held back from it can be read now. */
  constructor(
    private db: DatabaseSync,
    private home: string,
    private onGrant: () => void = () => {},
  ) {
    this.granted = new Set(storedGrants(getSetting(db, FOLDER_GRANTS_KEY)))
  }

  /** Whether every guarded folder is granted: background work may touch any path. */
  allGranted(): boolean {
    return GUARDED_FOLDERS.every((name) => this.granted.has(name))
  }

  /** The guarded folder roots not granted yet (`<home>/Documents`), which background work keeps out of. */
  heldBackRoots(): string[] {
    return GUARDED_FOLDERS.filter((name) => !this.granted.has(name)).map((name) => guardedPath(name, this.home))
  }

  /** Whether background work may touch `path`: any path outside a guarded folder, or one in a granted guarded folder. */
  mayTouch(path: string): boolean {
    if (this.allGranted()) return true
    const name = guardedFolderOf(path, this.home)
    return name === null || this.granted.has(name)
  }

  /** Records the guarded folder `path` is in as granted, once. A path in none records nothing. */
  grant(path: string): void {
    const name = guardedFolderOf(path, this.home)
    if (name === null || this.granted.has(name)) return
    this.granted.add(name)
    setSetting(this.db, FOLDER_GRANTS_KEY, JSON.stringify([...this.granted]))
    this.onGrant()
  }
}

/** The granted names a stored setting holds; none when it is unset or unreadable. */
function storedGrants(value: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(value ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === 'string') : []
  } catch {
    return []
  }
}
