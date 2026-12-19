// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { acceptancePaths, ACCEPTANCE_ROOT_PREFIX, pluginAcceptanceTransport } from '../../../src/main/plugins/acceptanceMode'
import { digestOf } from '../../../src/main/plugins/github'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(realpathSync('/private/tmp'), ACCEPTANCE_ROOT_PREFIX))
  for (const directory of ['data', 'electron']) mkdirSync(join(root, directory), { mode: 0o700 })
  writeFileSync(join(root, '.orbit-plugin-acceptance'), 'orbit\n')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('packaged acceptance boundaries', () => {
  it('requires an owned marked root and separate real profile paths', () => {
    expect(acceptancePaths(root)).toEqual({ root, data: join(root, 'data'), electron: join(root, 'electron') })
    expect(() => acceptancePaths(join(root, 'data'))).toThrow('Unsafe')
    rmSync(join(root, '.orbit-plugin-acceptance'))
    expect(() => acceptancePaths(root)).toThrow()
  })

  it('rejects a symlinked profile or data file before activation', () => {
    symlinkSync(join(root, 'electron'), join(root, 'data', 'orbit.db'))
    expect(() => acceptancePaths(root)).toThrow('Unsafe plugin acceptance data link')
    rmSync(join(root, 'data', 'orbit.db'))
    rmSync(join(root, 'electron'), { recursive: true })
    symlinkSync(join(root, 'data'), join(root, 'electron'))
    expect(() => acceptancePaths(root)).toThrow('Unsafe plugin acceptance directory')
  })

  it('provides only the selected synthetic releases, preserving byte identity at the transport boundary', async () => {
    const bytes = Buffer.from('isolated fixture')
    writeFileSync(join(root, 'v1.0.0.zip'), bytes)
    const request = pluginAcceptanceTransport(root)
    const repo = 'https://api.github.com/repos/orbit-fixture/session-shortcut'
    const release = await (await request(repo + '/releases/tags/v1.0.0')).json()
    expect(release).toMatchObject({ assets: [{ digest: 'sha256:' + digestOf(bytes) }] })
    const archive = await request(repo + '/releases/assets/301')
    expect(Buffer.from(await archive.arrayBuffer())).toEqual(bytes)
    expect((await request('https://example.test/other')).status).toBe(404)
  })
})
