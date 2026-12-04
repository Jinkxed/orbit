import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from './run'

/**
 * A temp folder with stand-in CLIs on a PATH of their own, for a script that must reach neither a real repository nor
 * GitHub: each stand-in logs how it was called, and the script runs with only them, /usr/bin and /bin on its PATH.
 */
export function standIns(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const bin = join(root, 'bin')
  const log = join(root, 'calls.log')
  mkdirSync(bin)
  return {
    /** The folder the script runs in. */
    root,
    /** Puts a stand-in for the CLI `name` on the PATH: it logs its arguments, then runs the shell lines in `body`. */
    tool(name: string, body: string) {
      writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\n${body}\n`)
      chmodSync(join(bin, name), 0o755)
    },
    /** How the stand-ins were called so far, one `name args` line each, in order. */
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []),
    /** Runs a node script in the folder, with `env` on top of this process's. */
    node: (script: string, args: string[], env: Record<string, string> = {}) =>
      run(process.execPath, [script, ...args], { cwd: root, env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, ...env } }),
    remove: () => rmSync(root, { recursive: true, force: true }),
  }
}
