// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { executable } from '../fixtures/nodeLauncher'
import { run } from './run'

const SCRIPT = resolve(__dirname, '../../scripts/release-secrets.mjs')

let root: string
let home: string
let bin: string[]
let log: string

/** A stand-in for a CLI on PATH: logs how it was called (and, for openssl, whether the password came in its env). */
const tool = (name: string, body: string) => {
  // The same text every run (the log comes in STANDIN_LOG), so it is written once and reused: a new executable waits
  // for macOS's first-run scan, one at a time for the whole machine (fixtures/nodeLauncher.ts executable).
  bin.push(dirname(executable(name, `#!/bin/sh\necho "${name} $*" >> "$STANDIN_LOG"\n${body}\n`)))
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-release-secrets-'))
  home = join(root, 'home')
  bin = []
  log = join(root, 'calls.log')
  mkdirSync(join(home, '.orbit-signing'), { recursive: true })
  writeFileSync(join(home, '.orbit-signing', 'developer-id.key'), 'PRIVATE KEY')
  writeFileSync(join(home, '.orbit-signing', 'developer-id.p12'), 'old p12')
  writeFileSync(join(root, 'cert.cer'), 'DER')
  writeFileSync(join(root, 'AuthKey.p8'), 'P8 SECRET')
  tool(
    'openssl',
    [
      'case "$*" in',
      '  *-subject*) echo "subject=CN=Developer ID Application: Chad Upton (TEAM)" ;;',
      '  pkcs12*) echo "password in env: ${ORBIT_P12_PASSWORD:+yes}" >> "$STANDIN_LOG"; for a in "$@"; do [ "$prev" = "-out" ] && echo P12 > "$a"; prev="$a"; done ;;',
      '  *) for a in "$@"; do [ "$prev" = "-out" ] && echo PEM > "$a"; prev="$a"; done ;;',
      'esac',
    ].join('\n'),
  )
  // gh fails setting the secret named in $FAIL_SECRET, printing what was piped in to its stdout as a careless CLI might.
  tool('gh', 'input=$(cat 2>/dev/null); if [ "$3" = "$FAIL_SECRET" ]; then echo "$input"; exit 3; fi')
  tool('security', '')
  // git answers only `remote get-url origin`, with ORIGIN_URL: no real repository is read.
  tool('git', 'echo "${ORIGIN_URL:-https://github.com/Jinkxed/orbit.git}"')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const runScript = (env: Record<string, string> = {}, extra: string[] = []) =>
  run(process.execPath, [SCRIPT, '--cer', join(root, 'cert.cer'), '--p8', join(root, 'AuthKey.p8'), '--key-id', 'KEYID', '--issuer', 'ISSUER', ...extra], {
    env: { ...process.env, HOME: home, PATH: [...bin, '/usr/bin', '/bin'].join(':'), STANDIN_LOG: log, ...env },
  })
const secretCalls = () => readFileSync(log, 'utf8').split('\n').filter((c) => c.startsWith('gh secret set '))

describe('release-secrets', () => {
  it("sets the secrets on origin's GitHub repo (a fork's own repo in a fork)", async () => {
    const result = await runScript({ ORIGIN_URL: 'git@github.com:someone/orbit-fork.git' })
    expect(result.status).toBe(0)
    expect(secretCalls()).toHaveLength(5)
    for (const call of secretCalls()) expect(call).toMatch(/ -R someone\/orbit-fork$/)
    expect(result.stdout).toContain("only in someone/orbit-fork's secrets")
  })

  it('--repo names the repo instead of origin', async () => {
    const result = await runScript({}, ['--repo', 'other/orbit'])
    expect(result.status).toBe(0)
    for (const call of secretCalls()) expect(call).toMatch(/ -R other\/orbit$/)
  })

  it('refuses, setting nothing and keeping the key, when origin is not on GitHub and no --repo is given, or --repo is malformed', async () => {
    const fromOrigin = await runScript({ ORIGIN_URL: '/srv/git/orbit.git' })
    expect(fromOrigin.status).toBe(1)
    expect(fromOrigin.stderr).toContain('origin (/srv/git/orbit.git) is not a GitHub repository; name the repo with --repo owner/name')
    const malformed = await runScript({}, ['--repo', 'orbit'])
    expect(malformed.status).toBe(1)
    expect(malformed.stderr).toContain('--repo must look like owner/name, got orbit')
    expect(secretCalls()).toHaveLength(0)
    expect(existsSync(join(home, '.orbit-signing', 'developer-id.key'))).toBe(true)
  })

  it('passes the .p12 password to openssl in its environment, never imports into a keychain, and deletes the key once set', async () => {
    const result = await runScript()
    expect(result.status).toBe(0)
    const calls = readFileSync(log, 'utf8')
    expect(calls).toContain('-passout env:ORBIT_P12_PASSWORD')
    expect(calls).toContain('password in env: yes')
    expect(calls).not.toMatch(/pass:/)
    expect(calls).not.toMatch(/^security /m)
    for (const name of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_API_KEY_P8', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']) expect(calls).toContain(`gh secret set ${name}`)
    expect(existsSync(join(home, '.orbit-signing', 'developer-id.key'))).toBe(false)
    expect(existsSync(join(home, '.orbit-signing', 'developer-id.p12'))).toBe(false)
    expect(result.stdout).toContain('Deleted')
  })

  it('says only which step failed, with no secret in its output, and keeps the key for another try', async () => {
    const result = await runScript({ FAIL_SECRET: 'APPLE_API_KEY_P8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('release-secrets: setting APPLE_API_KEY_P8 failed (exit 3)')
    expect(`${result.stdout}${result.stderr}`).not.toContain('P8 SECRET')
    expect(existsSync(join(home, '.orbit-signing', 'developer-id.key'))).toBe(true)
  })
})
