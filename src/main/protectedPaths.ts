import { join, relative } from 'node:path'
import { isInside, orbitHome, realOrSelf, scratchRoot, shiftWorkspacesDir } from './paths'

/**
 * Config and hook locations an edit never gets through without asking, even inside a run's folder: a write there runs
 * code later (git, husky and pre-commit hooks, CI workflows and actions, direnv, editor tasks, package manager hooks,
 * shell rc and login files, launch agents, the CLIs in ~/.local/bin) or changes how an agent or tool behaves (agent
 * settings and MCP servers, package manager and git config, ssh, dotenv). Antigravity's auto asks for an edit there
 * (providers/gemini/autoAllow.ts), as Codex's workspace-write keeps its protected paths read-only, and a side session
 * an `auto` session starts is never placed in one (sessionTools/tools.ts). Matched case-insensitively (macOS folders
 * are), on the path relative to the run folder: `dirs` on any one segment, `sequences` on consecutive segments,
 * `files` and `filePrefixes` on the file name.
 */
export const PROTECTED_EDIT_PATHS = {
  dirs: ['.git', '.githooks', '.hg', '.svn', '.vscode', '.idea', '.cursor', '.envrc', '.gemini', '.copilot', '.claude', '.codex', '.agents', '.husky', '.circleci', '.ssh', '.aws'],
  sequences: [['.github', 'workflows'], ['.github', 'actions'], ['.github', 'copilot'], ['.github', 'hooks'], ['.github', 'skills'], ['library', 'launchagents'], ['.local', 'bin'], ['.config', 'git']],
  files: [
    '.npmrc',
    '.yarnrc',
    '.yarnrc.yml',
    '.pnpmfile.cjs',
    '.mcp.json',
    '.pre-commit-config.yaml',
    '.gitlab-ci.yml',
    '.gitconfig',
    '.zshrc',
    '.zshenv',
    '.zprofile',
    '.zlogin',
    '.bashrc',
    '.bash_profile',
    '.bash_login',
    '.profile',
    '.tool-versions',
  ],
  filePrefixes: ['.env'],
} as const

/**
 * Whether `path` (absolute, symlinks resolved) is in Orbit's data root (orbitHome): its database, settings, hook
 * scripts, sockets and keepers. Orbit never auto-allows an agent's edit there itself (Gemini's Auto: autoAllowsEdit),
 * never places a side session there, and never takes it as a session's extra folder; an agent's own Auto mode (Claude,
 * Codex) is not gated by it. Open are only the folders Orbit makes for sessions to work in: a Scratch folder and a
 * shift item's workspace, each below its root (the root itself holds every other session's).
 */
export function inDataRoot(path: string): boolean {
  const home = orbitHome()
  const root = realOrSelf(home)
  if (!isInside(root, path)) return false
  return ![scratchRoot(), shiftWorkspacesDir()].some((folder) => {
    const work = join(root, relative(home, folder))
    return path !== work && isInside(work, path)
  })
}

const lowered = (segments: string[]): string[] => segments.map((s) => s.toLowerCase())

/** Whether `lower` holds a protected folder name or a protected sequence anywhere in it. */
const inProtectedFolder = (lower: string[]): boolean =>
  lower.some((s) => (PROTECTED_EDIT_PATHS.dirs as readonly string[]).includes(s)) ||
  PROTECTED_EDIT_PATHS.sequences.some((seq) => lower.some((_, i) => seq.every((s, j) => lower[i + j] === s)))

/** Whether a file inside a run folder (its path's segments, relative to it) is in a protected location. */
export function isProtected(segments: string[]): boolean {
  const lower = lowered(segments)
  const name = lower[lower.length - 1]!
  return inProtectedFolder(lower) || (PROTECTED_EDIT_PATHS.files as readonly string[]).includes(name) || PROTECTED_EDIT_PATHS.filePrefixes.some((p) => name.startsWith(p))
}

/**
 * Whether a folder inside a run folder (its segments, relative to it) may not be another run's folder: it is in a
 * protected location, or it ends where a protected sequence starts (`.github` of `.github/workflows`), where a run
 * rooted there would see only the rest of the sequence, which matches nothing. File-name rules do not apply to it.
 */
/** Whether folder `path` (absolute, symlinks resolved) is protected: in the data root, or by `segments`, its names (isProtectedFolder). */
export const isProtectedAt = (path: string, segments: string[]): boolean => inDataRoot(path) || isProtectedFolder(segments)

export function isProtectedFolder(segments: string[]): boolean {
  const lower = lowered(segments)
  return (
    inProtectedFolder(lower) ||
    PROTECTED_EDIT_PATHS.sequences.some((seq) => seq.some((_, k) => k > 0 && k <= lower.length && seq.slice(0, k).every((s, j) => lower[lower.length - k + j] === s)))
  )
}

/** The folders agents keep their worktrees under: Claude Code's repo/.claude/worktrees, Codex's ~/.codex/worktrees. */
const AGENT_WORKTREE_HOMES = new Set(['.claude', '.codex'])

/**
 * A folder's segments as its protected locations are read for another session's folder (a side session's, an extra
 * folder): the whole path, except that a worktree an agent keeps under a protected folder
 * (repo/.claude/worktrees/<name>, ~/.codex/worktrees/<id>) counts from the checkout name, so another worktree is a
 * folder like any other while ~/.ssh, ~/.claude/skills and repo/.git are not.
 */
export function belowWorktree(segments: string[]): string[] {
  const lower = lowered(segments)
  // Only the agents' own layouts, with a worktree named, and nothing protected above them: never .git/worktrees (git's
  // own records), never a bare .claude/worktrees. Keep the name itself so a protected name stays protected.
  const at = lower.findLastIndex((s, i) => s === 'worktrees' && AGENT_WORKTREE_HOMES.has(lower[i - 1] ?? '') && i + 1 < lower.length)
  return at < 0 || isProtectedFolder(segments.slice(0, at - 1)) ? segments : segments.slice(at + 1)
}
