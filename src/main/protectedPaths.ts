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
  dirs: ['.git', '.githooks', '.hg', '.svn', '.vscode', '.idea', '.cursor', '.envrc', '.gemini', '.claude', '.codex', '.agents', '.husky', '.circleci', '.ssh', '.aws'],
  sequences: [['.github', 'workflows'], ['.github', 'actions'], ['library', 'launchagents'], ['.local', 'bin'], ['.config', 'git']],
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
export function isProtectedFolder(segments: string[]): boolean {
  const lower = lowered(segments)
  return (
    inProtectedFolder(lower) ||
    PROTECTED_EDIT_PATHS.sequences.some((seq) => seq.some((_, k) => k > 0 && k <= lower.length && seq.slice(0, k).every((s, j) => lower[lower.length - k + j] === s)))
  )
}
