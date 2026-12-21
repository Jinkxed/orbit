// @vitest-environment node
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { FuseV1Options } from '@electron/fuses'
import yaml from 'js-yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readPlist } from '../../scripts/after-pack.mjs'
import { digestProblems, expectedFuses, FUSE_OFF as OFF, FUSE_ON as ON, fuseProblems, infoProblems, main, updaterZip } from '../../scripts/verify-update-zip.mjs'
import { run } from './run'

const SCRIPT = resolve(__dirname, '../../scripts/verify-update-zip.mjs')
const PLIST = resolve(__dirname, '../fixtures/update-zip/Info.plist')
const FUSES = (yaml.load(readFileSync(resolve(__dirname, '../../electron-builder.yml'), 'utf8')) as { electronFuses: object }).electronFuses
const SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'
const APP_ID = 'com.jinkxed.orbit'

const ZIP = 'Orbit-1.2.3-arm64-mac.zip'
const sha512 = (bytes: Buffer | string) => createHash('sha512').update(bytes).digest('base64')
/** latest-mac.yml as electron-builder writes it, for a ZIP of `size` bytes with digest `digest`. */
const manifest = (digest: string, size: number, version = '1.2.3') =>
  [
    `version: ${version}`,
    'files:',
    `  - url: ${ZIP}`,
    `    sha512: ${digest}`,
    `    size: ${size}`,
    `path: ${ZIP}`,
    `sha512: ${digest}`,
    "releaseDate: '2026-01-02T03:04:05.000Z'",
    '',
  ].join('\n')

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-verify-zip-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('the updater ZIP in latest-mac.yml', () => {
  it('is the one ZIP the manifest names, with its digest and size', () => {
    expect(updaterZip(manifest('abc==', 42))).toEqual({ version: '1.2.3', url: ZIP, sha512: 'abc==', size: 42 })
  })

  it('refuses a manifest with no ZIP or with two, since the updater would pick one the check did not', () => {
    expect(() => updaterZip('version: 1.2.3\nfiles: []\n')).toThrow('names 0 ZIP files, not one')
    const two = manifest('abc==', 42).replace('path:', `  - url: Other.zip\n    sha512: def==\n    size: 1\npath:`)
    expect(() => updaterZip(two)).toThrow('names 2 ZIP files, not one')
  })

  it('refuses a top-level path or digest that disagrees with the ZIP entry', () => {
    expect(() => updaterZip(manifest('abc==', 42).replace(`path: ${ZIP}`, 'path: Other.zip'))).toThrow("path Other.zip is not its ZIP")
    expect(() => updaterZip(manifest('abc==', 42).replace(/^sha512: abc==$/m, 'sha512: def=='))).toThrow('top-level sha512')
  })

  it('refuses an entry with no digest or size, or one that names a path rather than a file', () => {
    expect(() => updaterZip(manifest('abc==', 42).replace('    size: 42\n', ''))).toThrow('no sha512 or no size')
    const nested = manifest('abc==', 42).replaceAll(ZIP, `../${ZIP}`)
    expect(() => updaterZip(nested)).toThrow('is not a file name')
  })
})

describe('the ZIP against its manifest entry', () => {
  it('passes when the SHA-512 and size match', async () => {
    const file = join(root, ZIP)
    writeFileSync(file, 'zip bytes')
    expect(await digestProblems(file, { sha512: sha512('zip bytes'), size: 9 })).toEqual([])
  })

  it('reports a different size and a different digest', async () => {
    const file = join(root, ZIP)
    writeFileSync(file, 'tampered!')
    expect(await digestProblems(file, { sha512: sha512('zip bytes'), size: 8 })).toEqual([
      `${file} is 9 bytes, latest-mac.yml says 8`,
      `${file}'s SHA-512 is ${sha512('tampered!')}, latest-mac.yml says ${sha512('zip bytes')}`,
    ])
  })
})

describe("the app's Info.plist", () => {
  it('passes for the release version, Orbit bundle id and downgrade guard', () => {
    expect(infoProblems(readPlist(PLIST), '1.2.3', APP_ID)).toEqual([])
  })

  it('reports another version, another bundle id and a missing downgrade guard', () => {
    const info = { ...readPlist(PLIST), CFBundleIdentifier: 'com.example.other', ElectronSquirrelPreventDowngrades: undefined }
    expect(infoProblems(info, '1.2.4', APP_ID)).toEqual([
      "the app's version is 1.2.3, not 1.2.4",
      "the app's bundle id is com.example.other, not com.jinkxed.orbit",
      'the app does not set ElectronSquirrelPreventDowngrades',
    ])
  })
})

describe("the app's fuses", () => {
  it("are read from electron-builder.yml's electronFuses", () => {
    expect(expectedFuses(FUSES)).toEqual({
      [FuseV1Options.RunAsNode]: OFF,
      [FuseV1Options.EnableCookieEncryption]: ON,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: OFF,
      [FuseV1Options.EnableNodeCliInspectArguments]: OFF,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: ON,
      [FuseV1Options.OnlyLoadAppFromAsar]: ON,
      [FuseV1Options.GrantFileProtocolExtraPrivileges]: OFF,
    })
  })

  it('refuses a fuse it does not know, or none at all, rather than check less than is set', () => {
    expect(() => expectedFuses({ someNewFuse: true })).toThrow('someNewFuse')
    expect(() => expectedFuses(undefined)).toThrow('sets no electronFuses')
    expect(expectedFuses({ resetAdHocDarwinSignature: true, runAsNode: false })).toEqual({ [FuseV1Options.RunAsNode]: OFF })
  })

  it('reports each fuse that differs from what is set', () => {
    const expected = expectedFuses(FUSES)
    const wire = { version: '1', ...expected, [FuseV1Options.RunAsNode]: ON, [FuseV1Options.OnlyLoadAppFromAsar]: undefined }
    expect(fuseProblems(wire, expected)).toEqual([
      'fuse runAsNode is on, electron-builder.yml sets it off',
      'fuse onlyLoadAppFromAsar is missing, electron-builder.yml sets it on',
    ])
    expect(fuseProblems({ version: '2' }, expected)).toEqual(["the app's fuse wire is version 2, not 1"])
    expect(fuseProblems({ version: '1', ...expected }, expected)).toEqual([])
  })
})

describe('verify-update-zip', () => {
  /** A dist folder as electron-builder leaves it: an unsigned Orbit.app with a fuse wire, zipped by ditto, and its manifest. */
  async function dist(fuses: Record<number, number> = expectedFuses(FUSES), version = '1.2.3') {
    const app = join(root, 'build', 'Orbit.app')
    const framework = join(app, 'Contents', 'Frameworks', 'Electron Framework.framework')
    mkdirSync(framework, { recursive: true })
    cpSync(PLIST, join(app, 'Contents', 'Info.plist'))
    const wire = Array.from({ length: 8 }, (_, i) => fuses[i] ?? OFF)
    writeFileSync(join(framework, 'Electron Framework'), Buffer.concat([Buffer.from(`binary ${SENTINEL}`), Buffer.from([1, wire.length, ...wire]), Buffer.from('rest')]))
    const out = join(root, 'dist')
    mkdirSync(out)
    const ditto = await run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, join(out, ZIP)])
    expect(ditto.status).toBe(0)
    const zip = readFileSync(join(out, ZIP))
    writeFileSync(join(out, 'latest-mac.yml'), manifest(sha512(zip), zip.length, version))
    return out
  }
  /** The script in this process (one process start costs seconds here): its exit code and what it printed on stderr. */
  async function verify(out: string, ...args: string[]) {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const status = await main([out, '1.2.3', join(root, 'update'), ...args])
      return { status, stderr: errors.mock.calls.flat().join('\n') }
    } finally {
      errors.mockRestore()
      log.mockRestore()
    }
  }

  it('passes an unsigned ZIP whose manifest, version, bundle id, guard and fuses all match, run as a command', async () => {
    const result = await run(process.execPath, [SCRIPT, await dist(), '1.2.3', join(root, 'update'), '--unsigned'])
    expect(result.stderr).not.toContain('::error::')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`${ZIP} matches latest-mac.yml and holds Orbit 1.2.3 (com.jinkxed.orbit)`)
  })

  it('fails on every problem it finds, before anything could be published', async () => {
    const out = await dist({ ...expectedFuses(FUSES), [FuseV1Options.RunAsNode]: ON }, '1.2.4')
    writeFileSync(join(out, ZIP), Buffer.concat([readFileSync(join(out, ZIP)), Buffer.from('x')]))
    const result = await verify(out, '--unsigned')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("latest-mac.yml's version is 1.2.4, not 1.2.3")
    expect(result.stderr).toMatch(/is \d+ bytes, latest-mac.yml says \d+/)
    expect(result.stderr).toContain("SHA-512 is")
    expect(result.stderr).toContain('fuse runAsNode is on, electron-builder.yml sets it off')
  })

  it('fails a release whose app is not signed by the team', async () => {
    const result = await verify(await dist(), '--team', 'TEAMID1234')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('the app is signed by team (none), not TEAMID1234')
    expect(result.stderr).toContain('its signature does not verify deeply and strictly')
  })

  it('refuses to run without saying whether the app is signed', async () => {
    for (const args of [[], ['--team'], ['--unsigned', 'TEAMID1234'], ['--signed']]) {
      const result = await verify(join(root, 'none'), ...args)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('usage:')
    }
  })
})
