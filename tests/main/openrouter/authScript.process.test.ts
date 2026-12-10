// @vitest-environment node
import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { OPENROUTER_AUTH_SCRIPT } from '../../../src/main/openrouter/route'

/** Runs the auth script as Codex does (`/bin/sh -c script $0 command...`), waiting on the process: its output and exit. */
function auth(command: string[], env: NodeJS.ProcessEnv): Promise<{ out: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', OPENROUTER_AUTH_SCRIPT, 'orbit-openrouter', ...command], { env, stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d))
    child.on('error', reject)
    child.on('close', (code) => resolve({ out, code }))
  })
}

const SHELL = { PATH: '/usr/bin:/bin', OPENROUTER_API_KEY: 'sk-or-v1-shellshellshell' }

describe("OpenRouter's auth script", () => {
  it('prints the saved key when the Keychain gives one, never the shell key', async () => {
    expect(await auth(['/bin/echo', 'sk-or-v1-savedsavedsaved'], SHELL)).toEqual({ out: 'sk-or-v1-savedsavedsaved\n', code: 0 })
  })

  it("prints the shell's key only when no key is saved (security's exit 44)", async () => {
    expect(await auth(['/bin/sh', '-c', 'exit 44'], SHELL)).toEqual({ out: 'sk-or-v1-shellshellshell', code: 0 })
  })

  it('fails with the Keychain\'s own exit on any other failure, printing no key at all', async () => {
    expect(await auth(['/bin/sh', '-c', 'exit 51'], SHELL)).toEqual({ out: '', code: 51 })
  })
})
