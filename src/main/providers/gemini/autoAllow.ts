import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isRecord } from '../../../shared/guards'

/**
 * The edit tools agy offers over ACP that `auto` may allow in-band, with every raw-input key each one sends and what
 * it holds (as recorded in tests/fixtures/gemini): `path` names the file and is checked; `text` is file content and
 * `flag` a boolean, neither of which names a file. Any other tool, a key not listed, or a value of another type asks.
 */
const AUTO_EDIT_TOOLS: Record<string, Record<string, 'path' | 'text' | 'flag'>> = {
  write_file: { Path: 'path', Content: 'text', Overwrite: 'flag' },
  edit_file: { Path: 'path', Target: 'text', Replacement: 'text' },
}

/**
 * Config and hook locations an edit never gets through in-band, even inside the run folder: a write there runs code
 * later (git, husky and pre-commit hooks, CI workflows and actions, direnv, editor tasks, package manager hooks, shell rc
 * and login files, launch agents, the CLIs in ~/.local/bin) or changes how an agent or tool behaves (agent settings and MCP servers, package manager and git config, ssh,
 * dotenv). They ask, as Codex's workspace-write keeps its protected paths read-only. Matched case-insensitively (macOS
 * folders are), on the path relative to the run folder: `dirs` on any one segment, `sequences` on consecutive segments,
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

type Json = Record<string, unknown>
const asJson = (v: unknown): Json | null => (isRecord(v) ? v : null)

/**
 * Every file a permission request's tool call names, when it is a known edit tool sending only its known keys: the raw
 * input's path, each diff's path and each location's path. Null when any of that does not hold, so the request asks.
 */
function editPaths(call: unknown): string[] | null {
  const c = asJson(call)
  const schema = c && typeof c['name'] === 'string' ? AUTO_EDIT_TOOLS[c['name']] : undefined
  const input = asJson(c?.['rawInput'])
  if (!c || !schema || !input) return null
  // agy sends the input twice; which one it runs is its business, so they must agree.
  if ('args' in c && !isDeepStrictEqual(c['args'], input)) return null
  const paths: unknown[] = []
  for (const [key, value] of Object.entries(input)) {
    const holds = schema[key]
    if (holds === 'path') paths.push(value)
    else if (holds === 'text' ? typeof value !== 'string' : holds !== 'flag' || typeof value !== 'boolean') return null
  }
  if (!paths.length) return null
  const content = c['content'] ?? []
  const locations = c['locations'] ?? []
  if (!Array.isArray(content) || !Array.isArray(locations)) return null
  for (const item of content) if (asJson(item)?.['type'] === 'diff') paths.push(asJson(item)!['path'])
  for (const item of locations) paths.push(asJson(item)?.['path'])
  return paths.every((p): p is string => typeof p === 'string') ? paths : null
}

/**
 * Where a path really is, every symlink resolved: the path itself when it exists, else its nearest existing ancestor's
 * real path with the rest appended (a new file, perhaps in folders not made yet). Null when that cannot be known: a
 * relative path, or an entry that exists but does not resolve (a dangling link could point anywhere).
 */
async function realLocation(path: string): Promise<string | null> {
  if (!isAbsolute(path)) return null
  let at = resolve(path)
  const rest: string[] = []
  for (;;) {
    try {
      return join(await realpath(at), ...rest)
    } catch {
      // Only a missing entry is looked past.
      const missing = await lstat(at).then(
        () => false,
        (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
      )
      if (!missing) return null
    }
    const parent = dirname(at)
    if (parent === at) return null
    rest.unshift(basename(at))
    at = parent
  }
}

/** A path relative to the run folder, split into segments; null when it is not inside it. */
function inside(root: string, path: string): string[] | null {
  const rel = relative(root, path)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
  return rel.split(sep)
}

function isProtected(segments: string[]): boolean {
  const lower = segments.map((s) => s.toLowerCase())
  const { dirs, sequences, files, filePrefixes } = PROTECTED_EDIT_PATHS
  const name = lower[lower.length - 1]!
  return (
    lower.some((s) => (dirs as readonly string[]).includes(s)) ||
    sequences.some((seq) => lower.some((_, i) => seq.every((s, j) => lower[i + j] === s))) ||
    (files as readonly string[]).includes(name) ||
    filePrefixes.some((p) => name.startsWith(p))
  )
}

/**
 * Whether `auto` may allow a permission request in-band: a known edit tool whose every named file is inside the run
 * folder once symlinks are resolved on both sides (agy reports one file as /tmp/... and /private/tmp/... in one request
 * on macOS) and is not a protected config or hook location, by its real path or as written (a link named .git counts).
 */
export async function autoAllowsEdit(folder: string, call: unknown): Promise<boolean> {
  const paths = editPaths(call)
  // A `..` is taken out by text before symlinks are resolved, but the file system follows a link before its `..`: such
  // a path can name a file other than the one checked, so it asks.
  if (!paths || paths.some((p) => p.split(sep).includes('..'))) return false
  const root = await realpath(folder).catch(() => null)
  if (!root) return false
  // One file usually comes three times (raw input, diff, location): each distinct path is resolved once, all at once.
  const unique = [...new Set(paths)]
  const reals = await Promise.all(unique.map(realLocation))
  return unique.every((path, i) => {
    const real = reals[i] ?? null
    const segments = real === null ? null : inside(root, real)
    if (!segments || isProtected(segments)) return false
    const written = inside(resolve(folder), resolve(path)) ?? inside(root, resolve(path))
    return !written || !isProtected(written)
  })
}
