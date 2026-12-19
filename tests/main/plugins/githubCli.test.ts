// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { githubCli } from '../../../src/main/plugins/githubCli'

let root: string
const signal = new AbortController().signal
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-gh-'))
  vi.stubEnv('PATH', root)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function fakeGh(script: string) {
  writeFileSync(join(root, 'gh'), '#!/bin/sh\n' + script, { mode: 0o700 })
}

it('distinguishes missing CLI, unavailable login and access without leaking child output', async () => {
  await expect(githubCli('/user', signal, 100)).rejects.toThrow('Install GitHub CLI')
  fakeGh('echo synthetic-secret >&2; exit 1')
  await expect(githubCli('/user', signal, 100)).rejects.toThrow(/^Cannot verify .*github\.com\.$/)
  await expect(githubCli('/repos/x/y', signal, 100)).rejects.toThrow(/^GitHub CLI could not read .*repository access\.$/)
})

it('uses the saved github.com login for bounded binary GET requests', async () => {
  vi.stubEnv('GH_TOKEN', 'another-login')
  vi.stubEnv('GITHUB_TOKEN', 'another-login')
  fakeGh('printf "%s" "$GH_TOKEN$GITHUB_TOKEN$*"')
  const path = '/repos/x/y/releases/assets/123'
  const request = await githubCli(path, signal, 256, true)
  expect(request.toString()).toEqual('api --hostname github.com --method GET --header Accept: application/octet-stream ' + path)
  await expect(githubCli(path, signal, 16, true)).rejects.toThrow('size limit')
})
