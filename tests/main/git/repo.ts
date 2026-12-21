import { execFile } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll } from 'vitest'

const execFileAsync = promisify(execFile)

/**
 * git in `cwd`, with an identity and no signing so commits work on any machine. Asynchronous: a file of real-git cases
 * runs many launches, and a worker that never yields misses Vitest's 60 s RPC deadline under load.
 */
export const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (
    await execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd,
      encoding: 'utf8',
    })
  ).stdout.trim()

/**
 * Copies a fixture made in `from` (a repository `repo` with the linked worktree `wt`) to `to`, then points the paths git
 * wrote into it there: the worktree's link to the repository and back, and origin's URL.
 */
export function copyFixture(from: string, to: string): void {
  cpSync(from, to, { recursive: true })
  for (const file of [join(to, 'wt', '.git'), join(to, 'repo', '.git', 'worktrees', 'wt', 'gitdir'), join(to, 'repo', '.git', 'config')]) {
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll(from, to))
  }
}

/** Writes `file` in `cwd` and commits it; returns the new HEAD. */
export async function commitIn(cwd: string, file: string): Promise<string> {
  writeFileSync(join(cwd, file), file)
  await git(cwd, 'add', file)
  await git(cwd, 'commit', '-q', '-m', file)
  return git(cwd, 'rev-parse', 'HEAD')
}

/**
 * What a tempRepo starts as: `main`, a main branch with one commit; `feat`, that plus a branch `feat` cut from main
 * with one commit of its own (feat-0), main checked out.
 */
export type RepoShape = 'main' | 'feat'

/**
 * The repositories tempRepo copies, each made with git once per test file: a case copies one rather than launching
 * git again, and a launch can take most of a second (an endpoint-security agent on Chad's Mac taxes each one). A test
 * file awaits its templates at the top, so they are made while it loads, not inside a hook's 10 s budget.
 */
const templates = new Map<RepoShape, Promise<string>>()
const templateRoots: string[] = []
export function repoTemplate(shape: RepoShape): Promise<string> {
  let made = templates.get(shape)
  if (!made) {
    made = (async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), `orbit-git-template-${shape}-`)))
      templateRoots.push(root)
      const repo = join(root, 'repo')
      mkdirSync(repo)
      await git(repo, 'init', '-q', '-b', 'main')
      await commitIn(repo, 'README')
      if (shape === 'feat') {
        await git(repo, 'checkout', '-q', '-b', 'feat')
        await commitIn(repo, 'feat-0')
        await git(repo, 'checkout', '-q', 'main')
      }
      return repo
    })()
    templates.set(shape, made)
  }
  return made
}
afterAll(() => {
  for (const root of templateRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A temp folder (resolved, as git reports paths) holding `repo`, copied from the template of that shape. */
export async function tempRepo(prefix: string, shape: RepoShape = 'main'): Promise<{ root: string; repo: string }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const repo = join(root, 'repo')
  cpSync(await repoTemplate(shape), repo, { recursive: true })
  return { root, repo }
}
