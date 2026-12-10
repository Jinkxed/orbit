import { spawn } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { configEnv, filterDrivers, filtersOff, git, GIT_ENV, ORBIT_IDENTITY } from '../git/cli'
import { isInside, orbitHome } from '../paths'

/**
 * A shift worker's isolated working copy and the content checks bind to. Orbit makes and owns the workspace (a linked
 * Git worktree of the source project at the confirmed commit, on a local branch of its own), runs git here in the main
 * process, outside the worker's fence, and never touches the engineer's checkout. Git runs with no time limit: on
 * Chad's Mac every process start queues on the endpoint-security agent, so a start waits on the process, not a clock,
 * and each git start saved here is time saved.
 */

/**
 * Config every git start on a shift's project runs with (command-line scope, over the repository's own): no hooks and no
 * fsmonitor. A repository's relative core.hooksPath (husky's `.husky/_`) resolves inside the worktree git runs in, which
 * the worker writes, and status, add, update-ref and reset each run hooks from there (probed): the worker's script would
 * run as the engineer, outside the fence and with no time limit. A relative core.fsmonitor program would be the worker's
 * to write the same way.
 */
const NO_HOOKS: readonly (readonly [string, string])[] = [
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', 'false'],
]

/** NO_HOOKS as environment, after the git config Orbit's environment already carries (read when called). */
const workerGitEnv = (): Record<string, string> => configEnv(NO_HOOKS)

/** A git start on a shift's project: NO_HOOKS, no time limit. */
const noLimit = () => ({ timeout: 0, env: workerGitEnv() })

/**
 * workerGitEnv for git that reads a workspace's files (staging the result, refreshing an index, the status a cleanup or
 * a worktree removal runs): every filter driver configured where `root` reads its config is left with no command too.
 * Git runs a clean or process filter on each file it cannot tell is unchanged, and one whose command reads the worktree
 * (`sh ./tools/clean.sh`) runs what the worker wrote there, as the engineer, outside the fence (probed: add, reset and
 * status each ran it). So git stores those files as they are: a project whose own files a filter converts is refused
 * before it starts (filteredPaths), and a filter the worker's own attributes name converts nothing.
 */
export async function workspaceGitEnv(root: string): Promise<Record<string, string>> {
  return configEnv([...NO_HOOKS, ...filtersOff(await filterDrivers(root, noLimit()))])
}

const shiftsDir = (): string => join(orbitHome(), 'shifts')
export const workspacesDir = (): string => join(shiftsDir(), 'work')
export const evidenceDir = (): string => join(shiftsDir(), 'evidence')
/** An item's worktree root, under Orbit's data root. */
export const workspaceRoot = (itemId: string): string => join(workspacesDir(), itemId)

/** The project a folder belongs to: its repository root and its HEAD commit. */
export interface SourceHead {
  root: string
  head: string
}

/** A project's head and the files it has uncommitted (what the handoff sheet lists). */
export interface SourceState extends SourceHead {
  /** git status --porcelain paths: changes a workspace made from HEAD does not carry. */
  uncommitted: string[]
}

/**
 * The project's root and HEAD in one git start; null when the folder is not in a Git repository with a commit (a
 * shift's isolated workspace needs one). Without a commit rev-parse prints the root, then fails on HEAD.
 */
export async function sourceHead(folder: string): Promise<SourceHead | null> {
  let out: string
  try {
    out = await git(folder, ['rev-parse', '--show-toplevel', '--verify', 'HEAD^{commit}'], noLimit())
  } catch {
    return null
  }
  // The commit is the last line; the root is everything before it, a newline in its name included.
  const at = out.lastIndexOf('\n')
  if (at <= 0) throw new Error(`git rev-parse printed no root and commit: ${out}`)
  return { root: out.slice(0, at), head: out.slice(at + 1) }
}

/** What a workspace made from the HEAD of the repository at `root` would not carry: a full status walk, only the sheet needs it. */
export async function uncommittedPaths(root: string): Promise<string[]> {
  return changedPaths(await git(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all'], noLimit()))
}

/** sourceHead, with uncommittedPaths. */
export async function sourceState(folder: string): Promise<SourceState | null> {
  const source = await sourceHead(folder)
  return source && { ...source, uncommitted: await uncommittedPaths(source.root) }
}

/** Fields before the path in each `git status --porcelain=v2` entry kind: changed, renamed or copied, unmerged, untracked. */
const PATH_FIELD: Record<string, number> = { '1': 8, '2': 9, u: 10, '?': 1 }

/**
 * The paths in `git status --porcelain=v2 -z` output (a rename's new path). Its entries start with their kind, never a
 * space, so the trim git() applies cannot clip a path, and a path's own spaces stay (it is the entry's last field).
 */
export function changedPaths(status: string): string[] {
  const entries = status.split('\0')
  const paths: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    const fields = PATH_FIELD[entry.charAt(0)]
    if (fields === undefined) continue
    paths.push(entry.split(' ').slice(fields).join(' '))
    // A rename's or copy's original path follows as an entry of its own.
    if (entry.startsWith('2 ')) i++
  }
  return paths
}

export interface Workspace {
  /** The worktree's root. */
  root: string
  /** Where the worker works: the source folder's place inside the worktree (the root when the folder is the repo root). */
  folder: string
  branch: string
}

/** The local branch an item's worktree is on. */
const shiftBranch = (itemId: string): string => `orbit/shift-${itemId.slice(0, 8)}`

/**
 * Makes an item's workspace: a linked worktree of `source.root` at `baseCommit`, on its own new branch, under Orbit's
 * data root. A failure part way removes what it made, so nothing half-made is left for the item to find.
 */
export async function allocateWorkspace(sourceFolder: string, source: Pick<SourceHead, 'root'>, itemId: string, baseCommit: string): Promise<Workspace> {
  const root = workspaceRoot(itemId)
  // The folder's place in the repository, by real paths: git names the root by its real path, the sheet names the
  // folder as the engineer picked it (/tmp for /private/tmp, a linked parent, another case), and a relative path between
  // two spellings climbs out of the worktree, as far as the engineer's own checkout. Refused before anything is made.
  const [realRoot, realFolder] = await Promise.all([realpath(source.root), realpath(sourceFolder)])
  const folder = join(root, relative(realRoot, realFolder))
  if (!isInside(root, folder)) throw new Error(`The folder ${sourceFolder} is not inside its repository ${source.root}`)
  await mkdir(workspacesDir(), { recursive: true })
  const branch = shiftBranch(itemId)
  try {
    // With no hooks (NO_HOOKS): the source's post-checkout hook (a husky install, say) would run here, outside the
    // fence and with no time limit, holding the item at Starting while it hangs and failing its start when it fails.
    await git(source.root, ['worktree', 'add', '--quiet', '-b', branch, root, baseCommit], noLimit())
  } catch (err) {
    await removeWorkspace(source.root, root, branch).catch(() => {})
    throw err
  }
  return { root, folder, branch }
}

/**
 * Removes what a failed allocateWorkspace made: the worktree and its branch. Nothing else removes a shift workspace
 * yet; Home's worktree cleanup refuses one an item still reserves (store/shifts.ts workspaceReserved).
 */
async function removeWorkspace(sourceRoot: string, root: string, branch: string): Promise<void> {
  await git(sourceRoot, ['worktree', 'remove', '--force', root], noLimit()).catch(() => rm(root, { recursive: true, force: true }))
  await git(sourceRoot, ['worktree', 'prune'], noLimit()).catch(() => {})
  await git(sourceRoot, ['branch', '-D', branch], noLimit()).catch(() => {})
}

/** A gitlink's mode in a tree: a commit of another repository, recorded in place of its files. */
const GITLINK_MODE = '160000'

/**
 * The paths the workspace's HEAD records as submodules (gitlinks), read as git streams them so a tree of any size is
 * read whole. HEAD is the branch Orbit made and commits to; the fence keeps the worker off it.
 */
export function headSubmodules(root: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['ls-tree', '-r', '-z', 'HEAD'], { cwd: root, env: { ...process.env, ...workerGitEnv(), ...GIT_ENV }, stdio: ['ignore', 'pipe', 'pipe'] })
    const paths: string[] = []
    let rest = ''
    let stderr = ''
    // Each entry is `<mode> <type> <id>\t<path>`, ending in a NUL.
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const entries = (rest + chunk).split('\0')
      rest = entries.pop()!
      for (const entry of entries) if (entry.startsWith(`${GITLINK_MODE} `)) paths.push(entry.slice(entry.indexOf('\t') + 1))
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve(paths) : reject(new Error(`git ls-tree failed: ${stderr.trim() || `exit ${code}`}`))))
  })
}

/**
 * The paths of `commit` that a filter driver configured for `root` converts, by the attributes git reads for them (the
 * commit's own .gitattributes, the repository's info/attributes and the engineer's global attributes file). A workspace
 * made from it holds them converted (Git LFS's files as their content, not the pointers the commit records), and the
 * result, staged with every filter off (workspaceGitEnv), would store them so: changed, every one. None when no driver
 * is configured, in one git start; otherwise two more, the commit's paths streamed from one into the other.
 */
export async function filteredPaths(root: string, commit: string): Promise<string[]> {
  const drivers = new Set(await filterDrivers(root, noLimit()))
  if (drivers.size === 0) return []
  const env = { ...process.env, ...workerGitEnv(), ...GIT_ENV }
  const run = (args: string[]) => {
    const child = spawn('git', args, { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    const done = new Promise<void>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args[0]} failed: ${stderr.trim() || `exit ${code}`}`))))
    })
    return { child, done }
  }
  const list = run(['ls-tree', '-r', '-z', '--name-only', commit])
  list.child.stdin.end()
  const attrs = run(['check-attr', '--stdin', '-z', `--source=${commit}`, 'filter'])
  // A check-attr that fails closes its input: its own exit says why, not the write that met the closed pipe.
  attrs.child.stdin.on('error', () => {})
  list.child.stdout.pipe(attrs.child.stdin)
  const paths: string[] = []
  let rest = ''
  // Each answer is `<path>\0filter\0<value>\0`: the value names the driver, or says unspecified, unset or set.
  attrs.child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    const fields = (rest + chunk).split('\0')
    const whole = fields.length - 1 - ((fields.length - 1) % 3)
    for (let i = 0; i < whole; i += 3) if (drivers.has(fields[i + 2]!)) paths.push(fields[i]!)
    rest = fields.slice(whole).join('\0')
  })
  await Promise.all([list.done, attrs.done])
  return paths
}

/**
 * The submodules (`submodules`, from headSubmodules) whose place in the workspace holds anything but an empty folder or
 * nothing: files, a checkout, a file or link in the folder's place. The result tree keeps each submodule as HEAD records
 * it and git never looks inside one (resultTree), so whatever is there is outside the tree, and a check could read it
 * unbound. Read from the file system alone: git run in a folder the worker filled would run what that folder's own
 * config names (a core.fsmonitor hook), outside the fence.
 */
export async function filledSubmodules(root: string, submodules: readonly string[]): Promise<string[]> {
  const filled = await Promise.all(
    submodules.map(async (path) => {
      const at = join(root, path)
      try {
        const stat = await lstat(at)
        return !stat.isDirectory() || (await readdir(at)).length > 0 ? path : null
      } catch (err) {
        // Nothing there holds nothing. A folder Orbit cannot read is not taken for empty.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw err
      }
    }),
  )
  return filled.filter((path): path is string => path !== null)
}

/**
 * The complete result in a workspace as one git tree: tracked files with their changes and untracked files' contents,
 * ignored files left out, staged through an index of its own (the worktree's index and files untouched). Its id is
 * the result's content identity: the same id means the same bytes, which a list of names and status flags cannot say.
 * The submodules HEAD records (`submodules`) are kept as recorded and never looked into: `git add` reads a checked-out
 * submodule with a git of its own, which runs that submodule's core.fsmonitor hook whatever Orbit passes (probed), and
 * the worker can write that submodule's config. filledSubmodules says what is there instead.
 */
export async function resultTree(root: string, submodules: readonly string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'orbit-shift-index-'))
  const own = { timeout: 0, env: { ...(await workspaceGitEnv(root)), GIT_INDEX_FILE: join(dir, 'index') } }
  try {
    await git(root, ['read-tree', 'HEAD'], own)
    await git(root, ['add', '--all', '--', '.', ...submodules.map((path) => `:(exclude,literal)${path}`)], own)
    return await git(root, ['write-tree'], own)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** The tree of a commit. */
export const commitTree = (root: string, commit: string): Promise<string> => git(root, ['rev-parse', `${commit}^{tree}`], noLimit())

/** The workspace's HEAD commit. */
export const headCommit = (root: string): Promise<string> => git(root, ['rev-parse', 'HEAD'], noLimit())

/**
 * Which of `paths` (pinned tests, fixtures, expected output) differ between `base` and `tree`. A pin is written relative
 * to the worker's folder (`folder`: a package's folder in a monorepo, the worktree root otherwise), where the worker
 * and its check work, so each is read from there; the paths that changed come back from the repository root.
 */
export async function changedPinned(root: string, folder: string, base: string, tree: string, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return []
  const prefix = relative(root, folder)
  const out = await git(root, ['diff', '--name-only', '-z', base, tree, '--', ...paths.map((p) => join(prefix, p))], noLimit())
  return out.split('\0').filter(Boolean)
}

/**
 * Where `tree` holds a nested repository `base` does not hold as it is: a folder with a `.git` of its own (a `git init`
 * or a clone inside the workspace), which `git add` records as a gitlink, a commit id in place of the folder's files.
 * Those files are outside the tree, so they can change without changing it. A submodule unchanged from `base` is not
 * listed. One git start.
 */
export async function nestedRepositories(root: string, base: string, tree: string): Promise<string[]> {
  // diff-tree hides a submodule the result's `.gitmodules` tells git to ignore; none are hidden here.
  const out = await git(root, ['diff-tree', '-r', '-z', '--no-renames', '--ignore-submodules=none', base, tree], noLimit())
  // Each change is `:<old mode> <new mode> <old id> <new id> <status>`, then its path, each ending in a NUL.
  const fields = out.split('\0')
  const paths: string[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i]!.split(' ')[1] === GITLINK_MODE) paths.push(fields[i + 1]!)
  return paths
}

/**
 * Commits `tree` on the workspace's branch, on top of `parent`, the branch's head it was checked against: a branch moved
 * meanwhile refuses (update-ref's old-value check), so a snapshot is only ever of what was verified. The worktree's
 * index is then reset to it, its files already being that content. Never pushed.
 */
export async function commitSnapshot(root: string, branch: string, tree: string, parent: string, message: string): Promise<string> {
  const own = { timeout: 0, env: await workspaceGitEnv(root) }
  const commit = await git(root, [...ORBIT_IDENTITY, 'commit-tree', tree, '-p', parent, '-m', message], own)
  await git(root, ['update-ref', `refs/heads/${branch}`, commit, parent], own)
  // The reset refreshes the index, rehashing each file whose stat changed: filters off (workspaceGitEnv).
  await git(root, ['reset', '--quiet'], own)
  return commit
}
