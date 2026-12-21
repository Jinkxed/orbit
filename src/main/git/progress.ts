import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { errorMessage } from '../../shared/errors'
import { mayTouchEverything, mayTouchInBackground, mayTouchTree } from '../backgroundAccess'
import { isMissing } from '../fsErrors'
import { inBatches } from '../outside/observe'
import type { GitProbeFolder, StoredGit } from '../store/gitProgress'
import { alternatesOf, type GitPointer, readGitPointerAsync } from './pointer'
import { type GitReading, landedAfterRemoval, probeGit } from './probe'

/** Folders of sessions and runs active within this long are read. */
export const GIT_ACTIVE_MS = 30 * 24 * 60 * 60 * 1000
/** A folder whose sessions were active within this long counts as recent. */
export const GIT_RECENT_MS = 60 * 60 * 1000
/** A recent folder is read at most this often. */
export const GIT_PROBE_GAP_MS = 15_000
/** An older folder is read at most this often. */
export const GIT_IDLE_GAP_MS = 5 * 60 * 1000
/** A folder last found in no repository is read again only this often. */
export const GIT_NOT_REPO_GAP_MS = 10 * 60 * 1000

export interface GitProgressDeps {
  /**
   * Brings the folders sessions active since `since` work in up to date before they are listed (WorkFolderFollower);
   * true when one moved. It stops early once `stopped` (the poller was disposed). Absent: sessions are read where they
   * started.
   */
  follow?: (since: number, stopped: () => boolean) => Promise<boolean>
  /** Folders of sessions and runs active since `since` (epoch ms) with their latest activity, newest first (gitProbeFolders). */
  folders: (since: number) => GitProbeFolder[]
  /** A folder's stored row; null when none (the store's storedGit). */
  stored: (folder: string) => StoredGit | null
  /** Stores a reading; true when the row changed (the store's writeGitProgress). */
  write: (folder: string, reading: GitReading) => boolean
  /** Marks a stored folder gone, merged when its work was found on the base; true when that changed (markGitGone). */
  markGone: (folder: string, merged: boolean) => boolean
  /** Drops a folder now in no repository; true when it had a row (forgetGitProgress). */
  forget: (folder: string) => boolean
  /** Drops the rows, not gone, of folders not in `listed`; true when any went (pruneGitProgress). */
  prune: (listed: string[], removed: Set<string>) => boolean
  /** Default: probeGit. */
  probe?: (folder: string) => Promise<GitReading | null>
  /** Default: landedAfterRemoval. */
  landed?: (commonDir: string, headSha: string, base: string) => Promise<boolean>
  /** Whether the folder is there; rejects when that cannot be told (refused access). Default: folderExists. */
  exists?: (folder: string) => Promise<boolean>
  now?: () => number
  log?: (message: string) => void
}

/**
 * Keeps the git_progress table current for the folders recent sessions work in. Each pass reads every such folder that
 * is due, four at a time, from its own repository (never a fetch, never a ref written): one whose sessions were active
 * within GIT_RECENT_MS after GIT_PROBE_GAP_MS, an older one after GIT_IDLE_GAP_MS, and one last found in no repository
 * after GIT_NOT_REPO_GAP_MS. A folder found gone keeps its last state, marked gone; one not yet merged has its last
 * commit checked against the base once, in the repository's common git dir, and turns merged when its work is there.
 * A folder counts as gone when it is not there, and also mid-removal: when it reads in a worktree root above the
 * stored one, or in no repository after a reading at a commit. A folder not there is not read; a gone one that reads in
 * its own worktree root again is stored as read, no longer gone. A read that fails (refused access included) changes
 * nothing, and is logged once for as long as it keeps failing the same way. A folder background work may not touch
 * (mayTouchInBackground), or whose repository keeps its git data where it may not (a worktree of a checkout in
 * ~/Documents), is held back: not checked, not read and not pruned, and visited again after its gap, or at once after a
 * grant (accessGranted).
 */
export class GitProgressPoller {
  private inFlight: Promise<boolean> | null = null
  private disposed = false
  /** When each listed folder was last visited (epoch ms). */
  private visitedAt = new Map<string, number>()
  /** Listed folders last found in no repository (their rows already forgotten). */
  private notRepo = new Set<string>()
  /** Listed folders last held back because background work may not touch them or their git data. */
  private heldBack = new Set<string>()
  /** The last failure logged for each listed folder, so one that keeps failing the same way logs once. */
  private failed = new Map<string, string>()
  private log: (message: string) => void

  constructor(
    private onChange: (folders: Set<string>) => void,
    private deps: GitProgressDeps,
  ) {
    this.log = deps.log ?? ((m) => console.warn(m))
  }

  /** Stops reading: a pass in flight finishes its git commands but stores nothing more. For quit. */
  dispose(): void {
    this.disposed = true
  }

  /**
   * A guarded folder was granted: every folder held back is due, whatever its gap, and read by a pass that starts after
   * any pass under way (that one may have held folders back before the grant, and a refreshNow now would only join it).
   * Resolves as refreshNow does.
   */
  accessGranted(): Promise<boolean> {
    for (const folder of this.heldBack) this.visitedAt.delete(folder)
    this.heldBack.clear()
    const next = () => this.refreshNow()
    return this.inFlight ? this.inFlight.then(next, next) : next()
  }

  /**
   * One pass; true when a stored row changed (onChange has then run once). Single-flight: a call while one runs gets
   * that one. Rejects only when the store throws.
   */
  refreshNow(): Promise<boolean> {
    this.inFlight ??= this.refresh().finally(() => (this.inFlight = null))
    return this.inFlight
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /** How long after its last visit a folder is read again. */
  private gapOf({ folder, activity }: GitProbeFolder, now: number): number {
    if (this.notRepo.has(folder)) return GIT_NOT_REPO_GAP_MS
    return now - activity <= GIT_RECENT_MS ? GIT_PROBE_GAP_MS : GIT_IDLE_GAP_MS
  }

  private async refresh(): Promise<boolean> {
    if (this.disposed) return false
    const now = this.now()
    // A session that moved into another folder (a worktree) is read there from this pass on.
    const moved = (await this.deps.follow?.(now - GIT_ACTIVE_MS, () => this.disposed)) ?? false
    if (this.disposed) return false
    const listed = this.deps.folders(now - GIT_ACTIVE_MS)
    const names = listed.map((f) => f.folder)
    this.forgetUnlisted(new Set(names))
    // A folder that left the window loses its row, so its card shows no state rather than one nothing refreshes.
    const folders = new Set<string>()
    let changed = this.deps.prune(names, folders) || moved
    const due = listed.filter((f) => now - (this.visitedAt.get(f.folder) ?? -Infinity) >= this.gapOf(f, now)).map((f) => f.folder)
    const readings = new Map<string, ReturnType<typeof probeGit>>()
    await inBatches(due, () => this.disposed, async (folder) => {
      this.visitedAt.set(folder, now)
      if (await this.visit(folder, readings)) {
        folders.add(folder)
        changed = true
      }
    })
    if (changed && !this.disposed) this.onChange(folders)
    return changed
  }

  /** Drops what is remembered of folders no longer listed, so memory follows the active folders. */
  private forgetUnlisted(listed: Set<string>): void {
    for (const folder of this.visitedAt.keys()) if (!listed.has(folder)) this.visitedAt.delete(folder)
    for (const folder of this.notRepo) if (!listed.has(folder)) this.notRepo.delete(folder)
    for (const folder of this.failed.keys()) if (!listed.has(folder)) this.failed.delete(folder)
    for (const folder of this.heldBack) if (!listed.has(folder)) this.heldBack.delete(folder)
  }

  /** Holds `folder` back until its gap passes or a grant comes (accessGranted); nothing changed. */
  private holdBack(folder: string): false {
    this.heldBack.add(folder)
    return false
  }

  /** Reads one folder, or marks it gone; true when its stored row changed. */
  private async visit(folder: string, readings: Map<string, ReturnType<typeof probeGit>>): Promise<boolean> {
    if (this.disposed) return false
    if (!mayTouchInBackground(folder)) return this.holdBack(folder)
    this.heldBack.delete(folder)
    const stored = this.deps.stored(folder)
    let reading: GitReading | null
    try {
      // Only a folder that is not there is gone; one macOS will not let Orbit read is a failed read.
      if (!(await (this.deps.exists ?? folderExists)(folder))) return this.gone(folder, stored)
      // A folder outside a guarded one can still keep its repository's git data in one, which git would read.
      const path = this.deps.probe ? folder : await realpath(folder)
      if (path !== folder && !mayTouchInBackground(path)) return this.holdBack(folder)
      const pointer = this.deps.probe && mayTouchEverything() ? null : await allowedPointer(path, stored?.commonDir)
      if (pointer === false) return this.holdBack(folder)
      reading = this.deps.probe ? await this.deps.probe(folder) : await probeOnce(path, pointer, readings)
    } catch (err) {
      const message = `[orbit] reading git progress in ${folder} failed: ${errorMessage(err)}`
      if (this.failed.get(folder) !== message) this.log(message)
      this.failed.set(folder, message)
      return false
    }
    this.failed.delete(folder)
    if (this.disposed) return false
    if (reading) {
      this.notRepo.delete(folder)
      // `git worktree remove` deletes a folder over seconds, its .git file first: git then reads the repository around
      // it, a reading that is not this folder's. A folder whose worktree root moved up to an outer one counts as gone;
      // any other move (a repository made inside it) is a reading like any other.
      if (stored && isOuter(reading.toplevel, stored.toplevel)) return this.gone(folder, stored)
      return this.deps.write(folder, reading)
    }
    // Its row (if any) is dealt with once; until it turns up in a repository there is nothing to do again.
    if (this.notRepo.has(folder)) return false
    // A folder read at a commit before and in no repository now is a worktree mid-removal (its .git file went first),
    // so it counts as gone; one never read at a commit has nothing to keep. Remembered only once the store took that,
    // so a store that throws leaves it to be dealt with on the next pass.
    const changed = await (stored?.headSha ? this.gone(folder, stored) : this.deps.forget(folder))
    this.notRepo.add(folder)
    return changed
  }

  /**
   * A folder no longer on disk, or mid-removal: a stored row not yet gone is marked gone, once; nothing else is done.
   * One whose merge check would read a common git dir background work may not touch, or an object store it borrows
   * (commonDirMayBeTouched), is held back, not gone yet.
   */
  private async gone(folder: string, stored: StoredGit | null): Promise<boolean> {
    if (!stored || stored.gone) return false
    let merged = false
    if (stored.state !== 'merged' && stored.headSha && stored.base) {
      try {
        if (!(await commonDirMayBeTouched(stored.commonDir))) return this.holdBack(folder)
        merged = await (this.deps.landed ?? landedAfterRemoval)(stored.commonDir, stored.headSha, stored.base)
      } catch (err) {
        this.log(`[orbit] checking whether the removed worktree ${folder} was merged failed: ${errorMessage(err)}`)
      }
    }
    return !this.disposed && this.deps.markGone(folder, merged)
  }
}

/**
 * Whether background work may touch everything git reads for `folder` (the folder itself already may):
 * - `storedCommonDir`, the common dir its last reading found;
 * - the git dir and common dir its `.git` names (readGitPointerAsync, afresh and off the main thread on every visit, so
 *   only the folder, its parents and that `.git` are read, none of them guarded when the folder is not);
 * - the working tree under the checkout's root, which status walks: a repository rooted above a guarded root not granted
 *   yet (dotfiles kept at ~) would walk into it (mayTouchTree);
 * - the object stores each common dir borrows (commonDirMayBeTouched), the stored one's too when the folder's `.git` is
 *   gone (a removed worktree's merge check reads them).
 * A `.git` that cannot be read leaves it to git, which fails on it.
 */
export async function gitDataMayBeTouched(folder: string, storedCommonDir: string | undefined): Promise<boolean> {
  return mayTouchEverything() || (await allowedPointer(folder, storedCommonDir)) !== false
}

/** Keep the freshly checked root for this pass. False holds the folder back, null leaves discovery to git. */
async function allowedPointer(folder: string, storedCommonDir?: string): Promise<GitPointer | null | false> {
  if (storedCommonDir && !mayTouchInBackground(storedCommonDir)) return false
  const read = await readGitPointerAsync(folder)
  const pointer = read.refused ? null : read.pointer
  if (mayTouchEverything()) return pointer
  if (pointer && (!mayTouchTree(pointer.root) || !mayTouchInBackground(pointer.gitDir))) return false
  for (const common of new Set([pointer?.commonDir, storedCommonDir])) if (common && !(await commonDirMayBeTouched(common))) return false
  return pointer
}

/**
 * Whether background work may touch the common git dir `commonDir` and the object stores it borrows (alternatesOf: a
 * `git clone --shared` of a repository in ~/Documents), which git reads on every command there. git follows a borrowed
 * store's own alternates too, so each one's are read, once it may be touched itself.
 */
export async function commonDirMayBeTouched(commonDir: string): Promise<boolean> {
  if (mayTouchEverything()) return true
  if (!mayTouchInBackground(commonDir)) return false
  const seen = new Set<string>()
  for (let stores = [join(commonDir, 'objects')]; stores.length > 0; ) {
    const borrowed = (await Promise.all(stores.map(alternatesOf))).flat().filter((store) => !seen.has(store))
    if (!borrowed.every(mayTouchInBackground)) return false
    for (const store of borrowed) seen.add(store)
    stores = [...new Set(borrowed)]
  }
  return true
}

/** Share in-flight and completed reads only within this pass. Resolve aliases before walking up
 * to .git, and let git handle folders inside its own data directory or without a known root. */
async function probeOnce(path: string, pointer: GitPointer | null, readings: Map<string, ReturnType<typeof probeGit>>) {
  if (!pointer || path.split(sep).includes('.git')) return probeGit(path)
  const { root } = pointer
  const reading = readings.get(root)
  if (!reading) {
    const first = probeGit(path)
    readings.set(root, first)
    return first
  }
  const shared = await reading
  return shared?.toplevel === root ? shared : probeGit(path)
}

/** Whether `outer` is a folder strictly above `inner`. */
function isOuter(outer: string, inner: string): boolean {
  const down = relative(outer, inner)
  return down !== '' && down !== '..' && !down.startsWith(`..${sep}`) && !isAbsolute(down)
}

/**
 * Whether `folder` is there: false only when it, or a folder on its path, does not exist. A stat macOS refuses (a
 * privacy prompt, a protected folder) rejects. Asynchronous, so a stalled mount never blocks the main thread.
 */
export async function folderExists(folder: string): Promise<boolean> {
  try {
    await stat(folder)
    return true
  } catch (err) {
    if (isMissing(err)) return false
    throw err
  }
}
