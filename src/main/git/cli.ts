import { type ChildProcessByStdio, execFile, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import type { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { collectStderr, findOnPath, isExecutable } from '../providers/common'

const execFileAsync = promisify(execFile)

/** How long one git command may take before it counts as failed. */
const GIT_TIMEOUT_MS = 10_000

/**
 * Orbit runs git with no terminal: a credential prompt fails at once rather than waiting out the timeout, and a
 * partial clone never fetches a missing object on its own (a read that needs one fails instead of reaching the network,
 * through a remote and ssh command the repository's config chose).
 */
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' }

/**
 * Config every git start Orbit makes on its own runs with, as `-c` (command-line scope, over every config file the
 * repository or anyone else wrote, and passed down to the git processes it starts itself, a submodule's among them). Each
 * switches off a command the repository's config can name and git would run, so a folder Orbit reads (a cloned or
 * downloaded repository) never runs its code through Orbit, with no agent and no approval involved. Commands a person
 * runs (in a terminal, or an agent's shell) start no git through here and keep their own config. Not here: filter
 * drivers, named after the repository's own drivers (a read that must not run them reads with filtersOff, as
 * probeGitAt does), diff programs (NO_DIFF_DRIVERS, per command), and how a push reaches its remote (its ssh command,
 * credential helper and receive-pack), which a push needs from the person's config: Orbit pushes on its own only where
 * the repository's own config names none of those (deleteRemoteBranch, in ./push).
 */
export const OWN_CALL_CONFIG: readonly string[] = [
  // status, ls-files, diff, add, commit and the rest ask the program core.fsmonitor names which files changed, on every
  // read (and a monitor daemon may start with the first).
  'core.fsmonitor=false',
  // Hooks: worktree add runs post-checkout, commit pre-commit, commit-msg and post-commit, push pre-push, branch -D and
  // every other ref update reference-transaction, an automatic gc pre-auto-gc. /dev/null is no folder, so none is found.
  'core.hooksPath=/dev/null',
  // commit signs with the program gpg.program names when commit.gpgSign is set.
  'commit.gpgSign=false',
  // log checks each commit's signature with that program when log.showSignature is set.
  'log.showSignature=false',
  // push signs what it sends with that program (or gpg.ssh.program) when push.gpgSign is set.
  'push.gpgSign=false',
  // What a receive-pack Orbit starts in a repository on this Mac (deleteRemoteBranch) reads from that repository: the
  // command listing its alternates' refs (none run; the shell runs an empty one), and an automatic gc after the push.
  'core.alternateRefsCommand=',
  'receive.autogc=false',
  // A remote URL of the ext transport (`ext::<command>`) is a command git runs to reach the remote; git refuses it unless
  // config allows it, which the repository's own config can.
  'protocol.ext.allow=never',
].flatMap((pair) => ['-c', pair])

/** The git gitBinary last found and the PATH it was found on. */
let found: { path: string; bin: string } | null = null

/**
 * The git Orbit runs: the first executable `git` in a folder of Orbit's PATH named by an absolute path (findOnPath),
 * found once, and again only when PATH changes (the terminal's environment adopted at launch) or that git is gone. A
 * relative entry (`.`, an empty one, `node_modules/.bin`) names a folder relative to wherever git starts, a session's
 * folder among them, so it is never searched. macOS's own /usr/bin/git (which starts the developer tools' git) when
 * PATH holds none.
 */
export function gitBinary(): string {
  const path = process.env['PATH'] ?? ''
  if (found?.path !== path || !isExecutable(found.bin)) found = { path, bin: findOnPath('git', path) ?? '/usr/bin/git' }
  return found.bin
}

/**
 * How git starts for `args`, as every git start Orbit makes on its own does: gitBinary, OWN_CALL_CONFIG before the
 * caller's arguments, and GIT_ENV over `env` over Orbit's environment, its PATH kept to absolute folders: git finds the
 * programs it starts itself there (a filter's git-lfs, ssh), and a relative entry would find them in the folder git
 * runs in. startGit and git both start what this gives.
 */
function ownStart(args: readonly string[], env: Record<string, string> | undefined) {
  const full: NodeJS.ProcessEnv = { ...process.env, ...env, ...GIT_ENV }
  if (full['PATH'] !== undefined) full['PATH'] = full['PATH'].split(delimiter).filter(isAbsolute).join(delimiter)
  return [gitBinary(), [...OWN_CALL_CONFIG, ...args], full] as const
}

/**
 * Starts git in `cwd` (ownStart), its stdout and stderr piped: for a reader that streams git's output itself
 * (gitRecords, the `@` menu's file listing). git starts what it holds whole.
 */
export function startGit(cwd: string, args: readonly string[], { env, timeout }: Pick<GitOptions, 'env' | 'timeout'> = {}): ChildProcessByStdio<null, Readable, Readable> {
  const [bin, argv, fullEnv] = ownStart(args, env)
  return spawn(bin, argv, { cwd, env: fullEnv, stdio: ['ignore', 'pipe', 'pipe'], timeout })
}

/**
 * Orbit as the author and committer of a commit it makes itself, so a commit never fails on a missing identity. As
 * environment variables, which win over config, so it is Orbit's whatever the login shell exports (GIT_AUTHOR_NAME and
 * the like, which Orbit takes with the rest of that environment).
 */
export const ORBIT_IDENTITY_ENV: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: 'Orbit',
  GIT_AUTHOR_EMAIL: 'orbit@localhost',
  GIT_COMMITTER_NAME: 'Orbit',
  GIT_COMMITTER_EMAIL: 'orbit@localhost',
}

/**
 * `pairs` as GIT_CONFIG_* variables, git config of command-line scope (over every config file): they take a key and its
 * value apart, so a key with `=` in it (a filter driver's name) cannot slip past the way it could in `-c name=value`.
 * They are numbered after any the environment already sets (Orbit takes the login shell's), which stay as they are.
 */
export function configEnv(pairs: readonly (readonly [string, string])[], env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (pairs.length === 0) return {}
  const inherited = Number(env['GIT_CONFIG_COUNT'])
  const from = Number.isInteger(inherited) && inherited > 0 ? inherited : 0
  return Object.fromEntries([
    ['GIT_CONFIG_COUNT', String(from + pairs.length)],
    ...pairs.flatMap(([key, value], i) => [
      [`GIT_CONFIG_KEY_${from + i}`, key],
      [`GIT_CONFIG_VALUE_${from + i}`, value],
    ]),
  ])
}

/** The filter drivers configured where `folder` reads its config (any scope), by name; none on git's exit 1. */
export async function filterDrivers(folder: string, options: GitOptions = {}): Promise<string[]> {
  let keys: string
  try {
    keys = await git(folder, ['config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'], options)
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return []
    throw err
  }
  return [...new Set(keys.split('\n').filter(Boolean).map((key) => key.slice('filter.'.length, key.lastIndexOf('.'))))]
}

/** Config leaving each named filter driver with no command and not required (for configEnv): git stores files as they are. */
export const filtersOff = (names: readonly string[]): [string, string][] =>
  names.flatMap((n): [string, string][] => [
    [`filter.${n}.clean`, ''],
    [`filter.${n}.process`, ''],
    [`filter.${n}.required`, 'false'],
  ])

/** How a git command runs: `env` adds to the environment (GIT_ENV always applies). */
export interface GitOptions {
  timeout?: number
  env?: Record<string, string>
  /** stdout as git printed it, not trimmed (a change compared byte for byte keeps a last line's trailing spaces). */
  raw?: boolean
  /** The most stdout `git` holds before it fails (GIT_MAX_BUFFER); Infinity for an output a branch's own size bounds. */
  maxBuffer?: number
}

/**
 * git's environment with repository discovery stopped above `root` (GIT_CEILING_DIRECTORIES, the user's own kept): a
 * read in a worktree whose .git went meanwhile fails rather than reading the repository around it.
 */
export const ceilingAbove = (root: string): { GIT_CEILING_DIRECTORIES: string } => ({
  GIT_CEILING_DIRECTORIES: [dirname(root), process.env['GIT_CEILING_DIRECTORIES']].filter(Boolean).join(':'),
})

/** The most stdout a git command's output may be unless it names its own (GitOptions.maxBuffer). */
const GIT_MAX_BUFFER = 16 * 1024 * 1024

/**
 * How a read whose output a branch's own size bounds runs (a branch's patch, the files it touches): as git printed it,
 * however large, and waited on rather than ended on a clock, however long a large branch takes to print.
 */
export const WHOLE_OUTPUT = { raw: true, maxBuffer: Infinity, timeout: 0 } as const satisfies GitOptions

/** git's stdout, trimmed; a failure rejects with git's own message, and git's exit code as `code`. */
export async function git(cwd: string, args: string[], { timeout = GIT_TIMEOUT_MS, env, raw = false, maxBuffer = GIT_MAX_BUFFER }: GitOptions = {}): Promise<string> {
  try {
    const [bin, argv, fullEnv] = ownStart(args, env)
    const { stdout } = await execFileAsync(bin, argv, { cwd, env: fullEnv, encoding: 'utf8', timeout, maxBuffer })
    return raw ? stdout : stdout.trim()
  } catch (err) {
    const e = err as { stderr?: unknown; message: string }
    const detail = typeof e.stderr === 'string' && e.stderr.trim() ? e.stderr.trim() : e.message
    throw Object.assign(new Error(`git ${subcommand(args)} failed: ${detail}`), { code: (err as { code?: unknown }).code })
  }
}

/** A git command's name in a failure: its subcommand, past git's own options (`-c name=value` takes the next word). */
const subcommand = (args: readonly string[]): string | undefined => args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c') ?? args[0]

/**
 * Hands `take` each NUL-separated record of git's stdout as it streams (an empty one, as before the first NUL of a
 * `--format=%x00` log, is passed over), so output far larger than one read could hold is never kept whole. It is waited
 * on, not ended on a clock (unless `timeout` names one): what it streams is as long as what it reads. git is ended
 * once `take` returns true, or throws (which rejects). Fails as `git` does, with no cap on what it prints.
 */
export function gitRecords(cwd: string, args: string[], { timeout = 0, env }: GitOptions, take: (record: string) => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = startGit(cwd, args, { env, timeout })
    const stderr = collectStderr(child.stderr)
    /** The record read so far, up to the next NUL. */
    let record = ''
    let ended = false
    /** Ends git, its answer known (or `take` failed). */
    const end = (failure?: unknown) => {
      ended = true
      record = ''
      child.kill()
      if (failure === undefined) resolve()
      else reject(failure)
    }
    const give = (text: string) => {
      if (text === '') return
      try {
        if (take(text)) end()
      } catch (err) {
        end(err)
      }
    }
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      let start = 0
      for (let at = chunk.indexOf('\0'); at !== -1 && !ended; at = chunk.indexOf('\0', start)) {
        const text = record + chunk.slice(start, at)
        record = ''
        start = at + 1
        give(text)
      }
      if (!ended) record += chunk.slice(start)
    })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (ended) return
      if (code !== 0) {
        const detail = stderr.join('\n').trim() || (signal ? `ended by ${signal}` : `exit ${code}`)
        return reject(Object.assign(new Error(`git ${subcommand(args)} failed: ${detail}`), { code }))
      }
      give(record)
      if (!ended) resolve()
    })
  })
}

/** The best common ancestor of `a` and `b`; null when they share no history (git's exit 1). */
export async function mergeBase(cwd: string, a: string, b: string, options: GitOptions = {}): Promise<string | null> {
  try {
    return await git(cwd, ['merge-base', a, b], options)
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return null
    throw err
  }
}

/** Where a squash check's own object dir is made: named by the process, so a leftover can be told whose it was. */
export const scratchPrefix = (): string => join(tmpdir(), `orbit-git-objects-${process.pid}-`)

/**
 * `dir` as one GIT_ALTERNATE_OBJECT_DIRECTORIES entry. The list is colon-separated, so a path holding a colon (a name
 * Finder shows with `/`) or starting with a double quote is C-quoted, as git reads it back.
 */
function alternateEntry(dir: string): string {
  return dir.includes(':') || dir.startsWith('"') ? `"${dir.replace(/[\\"]/g, (c) => `\\${c}`)}"` : dir
}

/**
 * Whether `commit`'s whole change already landed on `baseRef` as one squash commit: the change from its merge base, as
 * a single commit, is patch-equivalent to a commit there. Any work added after the squash changes that diff, so it
 * reads false. `cwd` may be a worktree or the repository's common git dir (`commonDir`), so a commit whose worktree and
 * branch are gone can still be checked while git keeps its objects. `commit` is HEAD unless named, `base` the merge base
 * when the caller has it, and the rest how its git commands run.
 * The squash commit is written to an object dir of the check's own, made for it and removed after, the repository's
 * objects read beside it: nothing is written to the repository, and a read-only one checks the same. What git cherry
 * matches is then confirmed byte for byte (landedExactly).
 */
export async function squashMerged(
  cwd: string,
  commonDir: string,
  baseRef: string,
  { commit = 'HEAD', base, ...options }: GitOptions & { commit?: string; base?: string } = {},
): Promise<boolean> {
  const from = base ?? (await mergeBase(cwd, baseRef, commit, options))
  if (!from) return false // no history in common, so nothing of it is on the base
  const scratch = await mkdtemp(scratchPrefix())
  try {
    const env = { ...options.env, ...ORBIT_IDENTITY_ENV, GIT_OBJECT_DIRECTORY: scratch, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateEntry(join(commonDir, 'objects')) }
    const squash = await git(cwd, ['commit-tree', `${commit}^{tree}`, '-p', from, '-m', 'squash'], { ...options, env })
    // Patch equivalence walks the history and diffs the changed files. Like the exact check below, it waits for git.
    if (!(await git(cwd, ['cherry', baseRef, squash], { timeout: 0, ...options, env })).startsWith('-')) return false
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
  // The branch's own change, however large: its size bounds these.
  const [change, names] = await Promise.all([
    git(cwd, ['diff-tree', '-r', ...PATCH, from, commit], { ...options, ...WHOLE_OUTPUT }),
    git(cwd, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', from, commit], { ...options, ...WHOLE_OUTPUT }),
  ])
  return landedExactly(cwd, baseRef, from, [changeText(change)], names.split('\0').filter(Boolean), options)
}

/**
 * No diff program the repository's config names (diff.external, a driver's command or textconv): per command, as a
 * driver's settings are named after it and diff.external has no value meaning none, so OWN_CALL_CONFIG cannot hold them.
 */
export const NO_DIFF_DRIVERS: readonly string[] = ['--no-ext-diff', '--no-textconv']

/**
 * How a change is printed to be compared byte for byte: binary files whole, never an external or text-converting diff
 * the repository's config names, no colour, and the same path prefixes whatever diff.noprefix says. git log honours the
 * diff config a person sets for reading (diff.context, diff.algorithm, diff.orderFile and the rest) where diff-tree does
 * not, so each of those is set here and both print a change the same way.
 */
export const PATCH: readonly string[] = [
  '-p',
  '--binary',
  '--no-color',
  ...NO_DIFF_DRIVERS,
  '--no-renames',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--unified=3',
  '--inter-hunk-context=0',
  '--diff-algorithm=myers',
  '--indent-heuristic',
  '-O/dev/null',
  '--no-relative',
  '--submodule=short',
  '--ignore-submodules=none',
]

/**
 * A printed change (PATCH) as landedExactly compares it: without what prints differently for the same change made on
 * another commit (each file's index line of blob ids, each hunk's line numbers), with every whitespace kept. The function
 * named after a hunk's line numbers stays: the same edit, amid the same lines, in another function of the file (code
 * copied there) is not this change.
 */
export function changeText(patch: string): string {
  return patch
    .replace(/^\n+|\n+$/g, '')
    .split('\n')
    .filter((line) => !line.startsWith('index '))
    .map((line) => line.replace(/^@@ -\S+ \+\S+ @@/, '@@'))
    .join('\n')
}

/**
 * Whether each of `changes` (changeText) is, byte for byte, the change of a commit on `ref` past `since`. git cherry's
 * patch ids, which find landed work, leave every whitespace out, so a change differing from the landed one only there
 * (a line indented again, which Python reads as other code) would read as landed and its branch be deleted. Only the
 * commits touching `paths`, the files the changes touch, are read, each whole (every commit past `since` when the paths
 * are too long to pass, PATHSPEC_BYTES): one git start, read a commit at a time as it prints (a busy base prints far more
 * than one read could hold) and ended once every change is found.
 */
export async function landedExactly(cwd: string, ref: string, since: string, changes: readonly string[], paths: readonly string[], options: GitOptions = {}): Promise<boolean> {
  if (paths.length === 0) return false
  const left = new Set(changes)
  const pathspec = paths.reduce((bytes, path) => bytes + Buffer.byteLength(path) + 1, 0) <= PATHSPEC_BYTES ? ['--', ...paths] : []
  await gitRecords(
    cwd,
    // --no-follow: log.follow follows one path's renames, and with --full-diff refuses to run at all.
    ['--literal-pathspecs', 'log', ...PATCH, '--full-diff', '--no-follow', '--no-merges', '--format=%x00', `${since}..${ref}`, ...pathspec],
    options,
    (record) => left.delete(changeText(record)) && left.size === 0,
  )
  return left.size === 0
}

/**
 * The most bytes of paths landedExactly limits its log to: arguments past the system's limit (ARG_MAX, 1 MiB on macOS,
 * the environment included) fail to start, and a log of every commit finds the same changes.
 */
const PATHSPEC_BYTES = 128 * 1024
