import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** Only GitHub CLI reads the user's saved login. Never surface its output on failure. */
export async function githubCli(path: string, signal: AbortSignal, maxBuffer: number, binary = false): Promise<Buffer> {
  const env: NodeJS.ProcessEnv = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'GH_CONFIG_DIR', 'XDG_CONFIG_HOME', 'HTTPS_PROXY', 'NO_PROXY']) {
    env[key] = process.env[key]
  }
  const accept = binary ? 'application/octet-stream' : 'application/vnd.github+json'
  try {
    const { stdout } = await run('gh', [
      'api', '--hostname', 'github.com', '--method', 'GET', '--header', 'Accept: ' + accept, path,
    ], { env, encoding: 'buffer', signal, maxBuffer })
    return stdout
  } catch (error) {
    signal.throwIfAborted()
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new Error('Install GitHub CLI (gh) and make sure it is on your PATH.')
    if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('GitHub response exceeds its size limit')
    if (path === '/user') throw new Error('Cannot verify your GitHub CLI account. Check your connection and run gh auth login --hostname github.com.')
    throw new Error('GitHub CLI could not read this release. Check the tag URL and your active account’s repository access.')
  }
}
