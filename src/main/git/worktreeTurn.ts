import { realOrResolved } from '../paths'
import { serialByKey } from '../serial'

const turns = serialByKey<string>()

/**
 * Runs `fn`, Orbit's change to a repository's worktrees (an add, a remove, a delete of a branch one may have checked
 * out), once every change Orbit started before it on that repository is done, keyed by its common git dir's real path.
 * git writes a worktree's entry, and deletes one, in steps, and another git listing the worktrees meanwhile (an add
 * checking that its new branch is checked out nowhere else, a branch delete) dies on the half-made entry: "failed to
 * read .git/worktrees/<id>/commondir" (probed 2026-12-12: six adds at once in one repository failed 3 times in 30
 * rounds, and three shift items starting at once failed one under the test suite's load). `fn` must not wait on a turn
 * of its own on the same repository: it would wait on itself.
 */
export async function inWorktreeTurn<T>(common: string, fn: () => Promise<T>): Promise<T> {
  return turns(await realOrResolved(common), fn)
}
