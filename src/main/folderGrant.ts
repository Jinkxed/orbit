import { opendir } from 'node:fs/promises'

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
  /** A root's check: `at` is when it answered, null while it is still under way; `told` the keys waiting on it. */
  type Check = { at: number | null; blocked: Promise<boolean>; told: Set<string> }
  const checked = new Map<string, Check>()
  const underWay = (root: string) => {
    const check = checked.get(root)
    return check?.at === null ? check : undefined
  }
  return {
    blocks(root) {
      const last = checked.get(root)
      if (last && (last.at === null || now() - last.at < ttlMs)) return last.blocked
      const entry: Check = {
        at: null,
        blocked: probe(root).then(
          () => false,
          (err: unknown) => (err as NodeJS.ErrnoException | null)?.code === 'EPERM',
        ),
        told: new Set(),
      }
      // First on the answer, so whoever reads it next finds the check no longer under way.
      void entry.blocked.then(() => (entry.at = now()))
      checked.set(root, entry)
      return entry.blocked
    },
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
  /** Whether `root`'s check is still under way (it can wait on a macOS privacy prompt until Chad answers it). */
  pending(root: string): boolean
  /**
   * Once `root`'s check under way settles, `then` gets its answer: once per `key` however often asked while it is under
   * way; nothing when no check is under way.
   */
  whenSettled(root: string, key: string, then: (blocked: boolean) => void): void
}
