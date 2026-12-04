import { stat } from 'node:fs/promises'
import type { TaskFolderState } from '../../shared/types'
import { isMissing } from '../fsErrors'
import { worktreeByConvention } from '../outside/worktree'

/**
 * Whether `p` is a folder a session can work in now: false when nothing is there, or something that is not a folder (a
 * file left where a folder was). Rejects when that cannot be told (macOS refused access): such a folder is not known
 * to be gone.
 */
export async function usableFolder(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory()
  } catch (err) {
    if (isMissing(err)) return false
    throw err
  }
}

/**
 * The repo a folder inside one of its Claude Code worktrees belongs to: `<repo>` for `<repo>/.claude/worktrees/<slug>`
 * and anything under it (worktreeByConvention), else null. A worktree is removed when its change ships, and its work is
 * then in the repo.
 */
export function worktreeRoot(folder: string): string | null {
  const tree = worktreeByConvention(folder)
  const layout = `/.claude/worktrees/${tree?.name}`
  return tree?.path.endsWith(layout) ? tree.path.slice(0, -layout.length) : null
}

/** Where a task runs, and why there; or why it has nowhere ('gone': the folder it needs no longer exists). */
export type TaskFolder =
  | { folder: string; from: Exclude<TaskFolderState, 'gone' | 'none'> }
  | { folder: null; reason: Extract<TaskFolderState, 'gone' | 'none'> }

/**
 * Where a sent task runs: its source session's folder while it exists; for a gone worktree folder, the repo it was
 * made from while that exists; else the group's folder while it exists. Null when none of those is left: 'gone' when
 * a folder it had no longer exists, 'none' when it never had one. Rejects when `exists` does (a folder macOS refuses
 * to read is not known to be gone).
 */
export async function resolveTaskFolder(source: string | null, groupFolder: string | null, exists: (p: string) => Promise<boolean>): Promise<TaskFolder> {
  if (source !== null) {
    if (await exists(source)) return { folder: source, from: 'source' }
    const root = worktreeRoot(source)
    if (root !== null && (await exists(root))) return { folder: root, from: 'worktree-root' }
  }
  if (groupFolder !== null && (await exists(groupFolder))) return { folder: groupFolder, from: 'group' }
  return { folder: null, reason: source !== null || groupFolder !== null ? 'gone' : 'none' }
}
