import { spawn } from 'node:child_process'

export interface Ran {
  status: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

/**
 * Runs a command to its end without blocking, with spawnSync's result. A test file of synchronous subprocesses never
 * yields its worker, and under load one such file runs past Vitest's 60 s RPC deadline ("Timeout calling
 * onTaskUpdate") though every case passes. `input` is written to its stdin, which is then closed (closed at once without).
 */
export function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}): Promise<Ran> {
  const { input, ...spawnOptions } = options
  return new Promise((done, fail) => {
    const child = spawn(command, args, { ...spawnOptions, stdio: 'pipe' })
    // A command that ends without reading its input closes the pipe under it: that is not this run's failure.
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d))
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d))
    child.on('error', fail)
    child.on('close', (status, signal) => done({ status, signal, stdout, stderr }))
  })
}

/** git in `cwd` without blocking (run): its trimmed output, or a throw with git's stderr when it fails. */
export async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await run('git', args, { cwd })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed (${r.signal ?? `exit ${r.status}`}): ${r.stderr}`)
  return r.stdout.trim()
}
