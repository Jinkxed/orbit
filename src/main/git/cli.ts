import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** How long one git command may take before it counts as failed. */
const GIT_TIMEOUT_MS = 10_000

/**
 * Orbit runs git with no terminal: a credential prompt fails at once rather than waiting out the timeout, and a
 * partial clone never fetches a missing object on its own (a read that needs one fails instead of reaching the network,
 * through a remote and ssh command the repository's config chose).
 */
export const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' }

/** git options naming Orbit as the author of a commit it makes itself, so commit-tree never fails on a missing identity. */
export const ORBIT_IDENTITY: readonly string[] = ['-c', 'user.name=Orbit', '-c', 'user.email=orbit@localhost']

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
interface GitOptions {
  timeout?: number
  env?: Record<string, string>
}

/** git's stdout, trimmed; a failure rejects with git's own message, and git's exit code as `code`. */
export async function git(cwd: string, args: string[], { timeout = GIT_TIMEOUT_MS, env: extra }: GitOptions = {}): Promise<string> {
  try {
    const env = { ...process.env, ...extra, ...GIT_ENV }
    return (await execFileAsync('git', args, { cwd, env, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 })).stdout.trim()
  } catch (err) {
    const e = err as { stderr?: unknown; message: string }
    const detail = typeof e.stderr === 'string' && e.stderr.trim() ? e.stderr.trim() : e.message
    // Named by its subcommand, past git's own options (`-c name=value` takes the next word).
    const command = args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c') ?? args[0]
    throw Object.assign(new Error(`git ${command} failed: ${detail}`), { code: (err as { code?: unknown }).code })
  }
}

/** The best common ancestor of `a` and `b`; null when they share no history (git's exit 1). */
export async function mergeBase(cwd: string, a: string, b: string): Promise<string | null> {
  try {
    return await git(cwd, ['merge-base', a, b])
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
 * branch are gone can still be checked while git keeps its objects. `base` is the merge base when the caller has it.
 * The squash commit is written to an object dir of the check's own, made for it and removed after, the repository's
 * objects read beside it: nothing is written to the repository, and a read-only one checks the same.
 */
export async function squashMerged(cwd: string, commonDir: string, baseRef: string, commit = 'HEAD', base?: string): Promise<boolean> {
  base ??= (await mergeBase(cwd, baseRef, commit)) ?? undefined
  if (!base) return false // no history in common, so nothing of it is on the base
  const scratch = await mkdtemp(scratchPrefix())
  try {
    const env = { GIT_OBJECT_DIRECTORY: scratch, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateEntry(join(commonDir, 'objects')) }
    const squash = await git(cwd, [...ORBIT_IDENTITY, 'commit-tree', `${commit}^{tree}`, '-p', base, '-m', 'squash'], { env })
    return (await git(cwd, ['cherry', baseRef, squash], { env })).startsWith('-')
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
