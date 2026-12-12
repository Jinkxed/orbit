/**
 * Tidying old shift items (TOOL-472): an item whose run finished SHIFT_TIDY_AFTER_MS ago, with nothing going on in its
 * worktree for as long, gives back its worktree, its branch and its check logs, keeping any work no other branch or
 * remote holds. What was left uncommitted is committed onto its branch, the worktree goes and that branch stays, until a
 * later sweep finds its work merged and deletes it too. An item waiting on the user, or whose session runs, is left
 * alone, as is one whose repository macOS has not let Orbit into in the background. The runner sweeps on launch, wake
 * and unlock, and whenever a run finishes; nothing asks.
 */
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { mayTouchInBackground } from '../backgroundAccess'
import { forgetGitPointersIn, readGitPointerAsync } from '../git/pointer'
import { commonDirMayBeTouched, folderExists, gitDataMayBeTouched } from '../git/progress'
import { listProcesses, processesIn, type ProcessListing } from '../outside/liveness'
import { isInside, realOrResolved } from '../paths'
import { pendingItemFolders, setTidied, type TidyItem, tidyCandidate, tidyCandidates } from '../store/shifts'
import { activeSessionFolders, dropWorkFoldersIn } from '../store/workFolders'
import { removeCheckLogs, retireWorkspace, tidyBranch, workspaceRoot } from './workspace'

/** How long after its run finished, and its worktree went quiet, an item is tidied. */
export const SHIFT_TIDY_AFTER_MS = 7 * 86_400_000

export interface ShiftTidyDeps {
  db: DatabaseSync
  /** The sweep's time (epoch ms). */
  now: number
  log(m: string): void
  /** Runs an item's tidy behind the runner's own work on it. */
  perItem(itemId: string, fn: () => Promise<void>): Promise<void>
  /** Orbit is quitting: no item is tidied after. */
  stopped(): boolean
  /** A worktree went (its sessions' cards lose it): told as each goes, whatever happens to the item after. */
  removed(): void
  /** Lists every process (their working folders); listProcesses by default. */
  listProcesses?(): Promise<ProcessListing>
  /**
   * The failure last logged for each item, kept by the caller from sweep to sweep: an item failing the same way on every
   * sweep (another branch checked out in its worktree, say) is logged once. A new map, so every failure logged, when
   * omitted.
   */
  failures?: Map<string, string>
}

/**
 * Tidies every item due (tidyCandidates), one at a time, each behind its runner work and read again right before. An
 * item that cannot be tidied now (a folder Orbit may not touch yet, a session, an item or a process in its worktree, a
 * git failure, logged) stays as it is for the next sweep.
 */
export async function tidyShifts(deps: ShiftTidyDeps): Promise<void> {
  const before = deps.now - SHIFT_TIDY_AFTER_MS
  // Each worktree is checked against processes listed right before it would go: one listed at the sweep's start could
  // miss a terminal opened in it while the items before it waited on their runs and their git starts.
  const running = (path: string) => processesIn(path, (deps.listProcesses ?? listProcesses)())
  const failures = deps.failures ?? new Map<string, string>()
  const candidates = tidyCandidates(deps.db, before)
  // An item no longer due (tidied, deleted) has no failure to remember.
  for (const id of failures.keys()) if (!candidates.some((c) => c.id === id)) failures.delete(id)
  for (const { id } of candidates) {
    if (deps.stopped()) break
    await deps
      .perItem(id, async () => {
        const item = tidyCandidate(deps.db, before, id)
        if (item && !deps.stopped()) await tidyItem(item, deps, before, running)
      })
      .then(
        () => failures.delete(id),
        (err: unknown) => {
          const message = `[orbit] shift item ${id}: could not tidy it: ${errorMessage(err)}`
          if (failures.get(id) !== message) deps.log(message)
          failures.set(id, message)
        },
      )
  }
}

/** Whether background work may touch `folder` and what git reads for it. */
const reachable = async (folder: string): Promise<boolean> => mayTouchInBackground(folder) && (await gitDataMayBeTouched(folder, undefined))

/**
 * Tidies one item: its worktree goes (its leftovers committed onto its branch first), then its branch once nothing on
 * it would be lost, and its check logs; it is marked tidied once nothing is left. Leaves it when its worktree is in use
 * or Orbit may not touch its repository now.
 */
async function tidyItem(item: TidyItem, deps: ShiftTidyDeps, since: number, running: (path: string) => Promise<number>): Promise<void> {
  /** Not done with yet: its branch stays (it holds work held nowhere else, or is checked out), or is looked for again. */
  let kept = false
  if (item.branch) {
    const root = workspaceRoot(item.id)
    let common: string | null = null
    if (await folderExists(root)) {
      if (!(await reachable(root))) return
      // Stored folders are spelled as each session was given them; processes report real paths.
      const real = await realOrResolved(root)
      const claimed = () => tidyCandidate(deps.db, since, item.id) === null || claimedBy(root, real, deps.db, since, item.id)
      if (claimed()) return
      // Asked right before each step that removes or stages, the processes listed then and the store read after them (a
      // listing takes a while): a session started meanwhile, or a terminal opened in it, keeps the worktree.
      const retired = await retireWorkspace(item.id, item.task, item.branch, async () => (await running(real)) === 0 && !claimed())
      if (!retired) return
      for (const tree of new Set([root, real])) {
        dropWorkFoldersIn(deps.db, tree)
        forgetGitPointersIn(tree)
      }
      deps.removed()
      // What it just committed is held by its branch alone: a later sweep sees whether it was merged.
      kept = retired.committed
      common = retired.common
    } else if (item.commonDir) {
      // Its worktree went already (an earlier sweep, Done on its card, by hand): its branch is in the repository
      // recorded when the worktree was made, which alone is read (its source folder may be elsewhere, or gone). Gone (a
      // disk not mounted now), it is looked for again on the next sweep.
      if (!(await commonDirMayBeTouched(item.commonDir))) return
      if (await folderExists(item.commonDir)) common = item.commonDir
      else kept = true
    } else {
      // A worktree made before its repository was recorded: its branch is found from its folder, or, that gone too (a
      // worktree of the user's since removed), from the nearest folder above it in a repository.
      if (!(await reachable(item.folder))) return
      const read = await readGitPointerAsync(item.folder)
      if (read.refused) return
      common = read.pointer?.commonDir ?? null
      // Its folder gone with no repository above it (a disk not mounted now): its branch may come back with it, so it
      // is looked for again on the next sweep. A folder there but in no repository has no branch to find.
      if (!common && !(await folderExists(item.folder))) kept = true
    }
    if (!kept && common) kept = (await tidyBranch(common, item.branch, root)) === 'kept'
  }
  await removeCheckLogs(item.id)
  if (!kept) setTidied(deps.db, item.id, deps.now)
}

/**
 * Whether Orbit's store has a worktree (`root`, `real` its real path) in use: a session active since the sweep's cutoff
 * that started or works in it (the item's own, continued by the user, or another opened there, an extra folder
 * included), or another item not done with that starts in it (one added from its session's thread). A process working
 * in it (a terminal, a dev server) is counted apart, from the process list.
 */
function claimedBy(root: string, real: string, db: DatabaseSync, since: number, itemId: string): boolean {
  return [...activeSessionFolders(db, since), ...pendingItemFolders(db, since, itemId)].some((f) => isInside(root, f) || isInside(real, f))
}
