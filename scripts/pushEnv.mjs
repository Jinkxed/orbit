// The environment worktree.mjs's ship pushes main to origin with, apart from the script so tests can reach it.

/**
 * Whether git may reach `url` over ssh: every origin but http(s):// and file:// ones (scp-style `host:org/repo`, an ssh
 * config alias, ssh://, git+ssh://). A local path counts too, which costs nothing: git starts no ssh for it.
 */
export const mayUseSsh = (url) => !/^(https?|file):\/\//i.test(url)

/**
 * The push's environment: it never asks for anything, so a credential it lacks fails it at once instead of waiting on
 * a prompt nobody sees (GIT_TERMINAL_PROMPT=0; for an origin reached over ssh, ssh in batch mode unless GIT_SSH_COMMAND
 * is already set).
 */
export function pushEnv(originUrl, env = process.env) {
  const out = { ...env, GIT_TERMINAL_PROMPT: '0' }
  if (mayUseSsh(originUrl) && !out.GIT_SSH_COMMAND) out.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes'
  return out
}
