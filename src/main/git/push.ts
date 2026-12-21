import { git, gitBinary, OWN_CALL_CONFIG } from './cli'

/**
 * The one place Orbit reaches a remote on its own: deleting a merged branch there. Every other git start of Orbit's
 * stays on this Mac. A push needs how the person reaches the remote (an ssh command, a credential helper), so the config
 * OWN_CALL_CONFIG cannot switch those off: a push is skipped instead when the repository's own config names one.
 */

/** How long a remote branch delete may take before it counts as failed. */
const PUSH_TIMEOUT_MS = 20_000

/**
 * The config keys (as git lists them: section and name in lower case) that name a command a push runs to reach a remote:
 * the ssh command, the git:// proxy, the program asking for a password, and a credential helper for any URL. A remote's
 * receive-pack and its helper program (vcs) are the remote's own keys (REMOTE_KEYS). Push signing, which would run a signing program, is off
 * for every git start of Orbit's (OWN_CALL_CONFIG).
 */
const CONNECTION_KEYS = /^core\.(?:sshcommand|gitproxy|askpass)$|^credential\.(?:.+\.)?helper$/
const REMOTE_KEYS = ['receivepack', 'vcs']

/**
 * The settings of the repository's own config (its config file and the worktree's, with what they include) that name a
 * command a push to `remote` runs. The person's own config (global and system, and the shell's) counts for nothing here.
 */
async function connectionCommands(cwd: string, remote: string): Promise<string[]> {
  const listed = await git(cwd, ['config', '--show-scope', '--includes', '--name-only', '--list'])
  const keys = listed.split('\n').flatMap((line) => {
    const [scope, key = ''] = line.split('\t')
    const own = scope === 'local' || scope === 'worktree'
    return own && (CONNECTION_KEYS.test(key) || REMOTE_KEYS.some((name) => key === `remote.${remote}.${name}`)) ? [key] : []
  })
  // A credential helper can be listed more than once, and in both files.
  return [...new Set(keys)]
}

/**
 * Whether a push URL reaches a repository on this Mac, as git tells URLs apart: a file:// URL, or a path (no `://`
 * anywhere, as git's connection code reads one anywhere as a protocol and refuses a path holding it, and no colon before
 * its first slash, which would make it ssh's `host:path` or a `<helper>::` address).
 */
const onThisMac = (url: string): boolean => url.startsWith('file://') || (!url.includes('://') && !/^[^/]*:/.test(url))

/** `word` quoted for sh. */
const shellWord = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`

/**
 * Deletes `branch` on `remote` as long as it is still at `expected` there (a lease: someone else's push since the last
 * fetch makes the remote refuse, rather than drop commits this clone never saw). Left there, and why returned in plain
 * words, when reaching the remote would run a command the repository's own config names (connectionCommands), or when
 * its pushes go both to this Mac and elsewhere. A remote on this Mac gets a receive-pack Orbit starts itself with its own
 * config: the one git would start runs in that repository with none of it, so that repository's hooks would run. Rejects
 * with git's error when the push fails. `cwd` is the repository's common git dir.
 */
export async function deleteRemoteBranch(cwd: string, remote: string, branch: string, expected: string): Promise<string | undefined> {
  const [named, urls] = await Promise.all([
    connectionCommands(cwd, remote),
    // The name comes from the repository's config: past --end-of-options, one starting with a dash is never an option.
    git(cwd, ['remote', 'get-url', '--push', '--all', '--end-of-options', remote]),
  ])
  // Said to someone who may never have met the setting: where the branch is, why Orbit left it, and that it is theirs to delete.
  const left = (why: string) =>
    `The merged branch ${branch} is still on ${remote}. Orbit left it there because ${why}. You can delete the branch on ${remote} yourself.`
  if (named.length > 0) {
    return left(`this project's own git settings run a program to connect to ${remote} (${named.join(', ')}), and Orbit does not run those by itself`)
  }
  const local = urls.split('\n').filter(Boolean).map(onThisMac)
  if (local.includes(true) && local.includes(false)) {
    return left("this project's git settings send its pushes to both a folder on this Mac and a server, and Orbit only deletes a branch it reaches one way")
  }
  const receivePack = local.includes(true) ? [`--receive-pack=${[gitBinary(), ...OWN_CALL_CONFIG, 'receive-pack'].map(shellWord).join(' ')}`] : []
  const ref = `refs/heads/${branch}`
  await git(cwd, ['push', `--force-with-lease=${ref}:${expected}`, ...receivePack, '--delete', '--end-of-options', remote, ref], { timeout: PUSH_TIMEOUT_MS })
  return undefined
}
