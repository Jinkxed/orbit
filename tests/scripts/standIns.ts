import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { executable } from '../fixtures/nodeLauncher'
import { run } from './run'

/**
 * A temp folder with stand-in CLIs on a PATH of their own, for a script that must reach neither a real repository nor
 * GitHub: each stand-in logs how it was called, and the script runs with only them, /usr/bin and /bin on its PATH.
 */
export function standIns(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const bin: string[] = []
  const log = join(root, 'calls.log')
  return {
    /** The folder the script runs in. */
    root,
    /** Puts a stand-in for the CLI `name` on the PATH: it logs its arguments, then runs the shell lines in `body`. */
    tool(name: string, body: string) {
      // The same text every run (the log comes in STANDIN_LOG), so it is written once and reused: a new executable
      // waits for macOS's first-run scan, one at a time for the whole machine (fixtures/nodeLauncher.ts executable).
      bin.push(dirname(executable(name, `#!/bin/sh\necho "${name} $*" >> "$STANDIN_LOG"\n${body}\n`)))
    },
    /** How the stand-ins were called so far, one `name args` line each, in order. */
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []),
    /** Runs a node script in the folder, with `env` on top of this process's. */
    node: (script: string, args: string[], env: Record<string, string> = {}) =>
      run(process.execPath, [script, ...args], { cwd: root, env: { ...process.env, PATH: [...bin, '/usr/bin', '/bin'].join(':'), STANDIN_LOG: log, ...env } }),
    /** Runs a workflow step's `run:` script in the folder the way GitHub's runners do (bash -eo pipefail), with `env`. */
    bash: (script: string, env: Record<string, string> = {}) =>
      run('/bin/bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
        cwd: root,
        env: { ...process.env, PATH: [...bin, '/usr/bin', '/bin'].join(':'), STANDIN_LOG: log, ...env },
      }),
    remove: () => rmSync(root, { recursive: true, force: true }),
  }
}
