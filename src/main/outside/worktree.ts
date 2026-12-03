import { readFileSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { homeRelative } from '../../shared/outside'
import type { Worktree } from '../../shared/types'
import { isMissing } from '../fsErrors'
import { codexHome } from '../providers/codex/lockdown'

/** Claude Code's worktrees: `<repo>/.claude/worktrees/<name>`, read from the path alone. */
const CLAUDE_WORKTREE = /^(.*\/\.claude\/worktrees\/([^/]+))(?:\/|$)/

/**
 * A worktree in a layout the agents use, read from the path alone so one removed after its merge still shows: Claude
 * Code's `<repo>/.claude/worktrees/<name>` and the Codex app's `<codex home>/worktrees/<name>/<repo>`.
 */
function byConvention(folder: string): Worktree | null {
  const m = CLAUDE_WORKTREE.exec(folder)
  if (m) return { name: m[2]!, path: m[1]! }
  const codex = `${join(codexHome(), 'worktrees')}/`
  if (!folder.startsWith(codex)) return null
  const [name, repo] = folder.slice(codex.length).split('/')
  return name && repo ? { name, path: `${codex}${name}/${repo}` } : null
}

/** byGit's answers per folder: whether a folder is a worktree does not change while it exists. */
const gitCache = new Map<string, Worktree | null>()

/**
 * The linked git worktree a folder is in, or null when it is in none (a main checkout, no repo, or a folder gone that
 * no convention names). A path in a known worktree layout reads as one without touching the disk; any other folder is
 * one when the nearest `.git` above it is a file pointing into a repo's `.git/worktrees`.
 */
export function worktreeOf(folder: string): Worktree | null {
  const known = byConvention(folder)
  if (known) return known
  let found = gitCache.get(folder)
  if (found === undefined) gitCache.set(folder, (found = byGit(folder)))
  return found
}

function byGit(folder: string): Worktree | null {
  for (let dir = folder; ; dir = dirname(dir)) {
    const git = join(dir, '.git')
    try {
      if (statSync(git).isDirectory()) return null
      // A submodule's .git is a pointer too, into the parent's .git/modules.
      return /^gitdir: .*\/worktrees\/[^/]+\s*$/.test(readFileSync(git, 'utf8')) ? { name: basename(dir), path: dir } : null
    } catch (err) {
      // An unreadable .git cannot be told apart; a parent's answer would not be this folder's.
      if (!isMissing(err)) return null
    }
    if (dirname(dir) === dir) return null
  }
}

/**
 * Where a board row or thread's session works: its folder shown from ~ (null when its record names none) and the git
 * worktree that folder is in, its path shown from ~ too; no worktree key outside one.
 */
export function folderFields(folder: string | null, home: string): { folder: string | null; worktree?: Worktree } {
  if (!folder) return { folder: null }
  const tree = worktreeOf(folder)
  return { folder: homeRelative(folder, home), ...(tree ? { worktree: { ...tree, path: homeRelative(tree.path, home) } } : {}) }
}
