import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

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

/** Writes `file` in `cwd` and commits it; returns the new HEAD. */
export async function commitIn(cwd: string, file: string): Promise<string> {
  writeFileSync(join(cwd, file), file)
  await git(cwd, 'add', file)
  await git(cwd, 'commit', '-q', '-m', file)
  return git(cwd, 'rev-parse', 'HEAD')
}

/** A temp folder (resolved, as git reports paths) holding `repo`: a main branch with one commit. */
export async function tempRepo(prefix: string): Promise<{ root: string; repo: string }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  await git(repo, 'init', '-q', '-b', 'main')
  await commitIn(repo, 'README')
  return { root, repo }
}
