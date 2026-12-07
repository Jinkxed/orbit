import type { WorktreeCleanup } from '../../shared/types'
import type { TerminalManager } from './manager'

/**
 * A worktree's cleanup with Orbit's own terminals in it: they end only once the worktree is going. Forced, all of them
 * end first. Otherwise the cleanup runs as it is, and only when processes alone kept the worktree are Orbit's idle
 * terminals there ended and the cleanup run again; a busy one (a job in its foreground) is reported like any other
 * process inside, and a worktree kept for its changes keeps every terminal.
 */
export async function cleanUpWithTerminals(
  path: string,
  force: boolean,
  cleanUp: () => Promise<WorktreeCleanup>,
  terminals: Pick<TerminalManager, 'closeInside'> | undefined,
): Promise<WorktreeCleanup> {
  if (force) await terminals?.closeInside(path, true)
  const first = await cleanUp()
  if (first.status !== 'kept' || first.uncommitted || first.unsaved || !first.running) return first
  return (await terminals?.closeInside(path, false)) ? cleanUp() : first
}
