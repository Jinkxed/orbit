import { plural } from './text'

/**
 * Where a session's code stands in git, read by Orbit from the session folder's local repository only (never a fetch,
 * never a write). Shown on the session card and in the thread header on the line after the folder.
 */

/**
 * First match wins: 'uncommitted' while the working tree has changes; 'merged' once the branch's work is on the base
 * branch (a merge or a squash); 'committed' while the branch has commits the base lacks; 'clean' otherwise (the base
 * branch itself, a fresh branch, nothing pending).
 */
export type GitState = 'uncommitted' | 'committed' | 'merged' | 'clean'

export interface GitProgress {
  /** The checked-out branch; null on a detached HEAD. */
  branch: string | null
  /** HEAD's short sha. */
  head: string
  state: GitState
  /** Files the working tree changed (staged, unstaged or untracked). */
  changed: number
  /** Commits on HEAD the base branch lacks; 0 when there is no base or HEAD is the base. */
  ahead: number
  /** The base branch's name (main); null when the repository has none Orbit could tell. */
  base: string | null
  /** The folder no longer exists (its worktree was removed): this is the last state read, or merged once confirmed. */
  gone: boolean
}

/** The chip's state words: the label for every state but clean, which shows the branch alone. */
export function gitStateLabel(p: Pick<GitProgress, 'state' | 'changed'>): string | null {
  switch (p.state) {
    case 'uncommitted':
      return `${p.changed} uncommitted`
    case 'committed':
      return 'committed'
    case 'merged':
      return 'merged'
    case 'clean':
      return null
  }
}

/** The tooltip's sentence for a state. */
export function gitStateSentence(p: Pick<GitProgress, 'state' | 'changed' | 'ahead' | 'base'>): string {
  const base = p.base ?? 'the base branch'
  switch (p.state) {
    case 'uncommitted':
      return `${plural(p.changed, 'file', 'files')} changed, not committed`
    case 'committed':
      return `${plural(p.ahead, 'commit', 'commits')} not on ${base}`
    case 'merged':
      return `Merged into ${base}`
    case 'clean':
      return 'Nothing to commit'
  }
}
