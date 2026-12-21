// node scripts/verify-update-zip.mjs <dist> <version> <extract-dir> (--team <id> | --unsigned): checks the ZIP that
// installed copies update from, as the updater will get it, before the release workflow publishes it
// (.github/workflows/release.yml). It reads <dist>/latest-mac.yml with the YAML parser the updater uses, finds the one ZIP
// it names, and checks that the file's SHA-512 and size are what the manifest says. It then extracts the ZIP into
// <extract-dir> with ditto, as macOS unpacks an app, and checks the app inside against electron-builder.yml: its version
// is <version>, its bundle id is `appId`, it refuses downgrades, and its Electron fuses are the ones `electronFuses` sets.
// A signed release also checks that the app is signed by Apple team <id> and that the signature verifies deeply and
// strictly, passes Gatekeeper and carries its notarization ticket, and that each executable in it is signed with exactly
// its entitlements (scripts/entitlements.mjs, so none is granted unsigned executable memory). --unsigned (a dry run)
// leaves those five out. Every problem found is printed, and any problem exits 1.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { FuseV1Options, getCurrentFuseWire } from '@electron/fuses'
import yaml from 'js-yaml'
import { readPlist } from './after-pack.mjs'
import { entitlementProblems } from './entitlements.mjs'

/** @electron/fuses's FuseState (not exported from its index): the byte each fuse holds in the binary's fuse wire. */
export const FUSE_ON = 49
export const FUSE_OFF = 48

/**
 * The fuse wire index of an electron-builder.yml `electronFuses` key, or undefined for a key that names no fuse:
 * app-builder-lib maps runAsNode to FuseV1Options.RunAsNode and so on.
 */
const fuseIndex = (key) => FuseV1Options[key[0].toUpperCase() + key.slice(1)]

/**
 * The ZIP the updater downloads, from latest-mac.yml's text: { version, url, sha512, size }. electron-updater takes the
 * entry of `files` whose url ends in .zip, so there must be exactly one. The older top-level `path` and `sha512` must
 * name the same file when present. Throws when the manifest is not that shape.
 */
export function updaterZip(manifest) {
  const doc = yaml.load(manifest)
  if (!doc || typeof doc !== 'object') throw new Error('latest-mac.yml is not a YAML mapping')
  const zips = (Array.isArray(doc.files) ? doc.files : []).filter((f) => typeof f?.url === 'string' && f.url.endsWith('.zip'))
  if (zips.length !== 1) throw new Error(`latest-mac.yml names ${zips.length} ZIP files, not one`)
  const [{ url, sha512, size }] = zips
  if (typeof sha512 !== 'string' || !Number.isInteger(size)) throw new Error(`latest-mac.yml gives ${url} no sha512 or no size`)
  if (url.includes('/') || url.includes('\\')) throw new Error(`latest-mac.yml names ${url}, which is not a file name`)
  if (doc.path !== undefined && doc.path !== url) throw new Error(`latest-mac.yml's path ${doc.path} is not its ZIP ${url}`)
  if (doc.sha512 !== undefined && doc.sha512 !== sha512) throw new Error(`latest-mac.yml's top-level sha512 is not its ZIP's`)
  return { version: String(doc.version), url, sha512, size }
}

/** Problems with `file` against its manifest `entry` ({ sha512, size }): none when both match. */
export async function digestProblems(file, entry) {
  const problems = []
  const size = statSync(file).size
  if (size !== entry.size) problems.push(`${file} is ${size} bytes, latest-mac.yml says ${entry.size}`)
  const hash = createHash('sha512')
  await pipeline(createReadStream(file), hash)
  const sha512 = hash.digest('base64')
  if (sha512 !== entry.sha512) problems.push(`${file}'s SHA-512 is ${sha512}, latest-mac.yml says ${entry.sha512}`)
  return problems
}

/**
 * Problems with an app's Info.plist `info` for release `version` and bundle id `appId`: the version Squirrel compares
 * (CFBundleShortVersionString) and electron-updater reads, the bundle id, and the downgrade guard.
 */
export function infoProblems(info, version, appId) {
  const problems = []
  if (info.CFBundleShortVersionString !== version) problems.push(`the app's version is ${info.CFBundleShortVersionString}, not ${version}`)
  if (info.CFBundleIdentifier !== appId) problems.push(`the app's bundle id is ${info.CFBundleIdentifier}, not ${appId}`)
  if (info.ElectronSquirrelPreventDowngrades !== true) problems.push('the app does not set ElectronSquirrelPreventDowngrades')
  return problems
}

/** The fuse states electron-builder.yml's `electronFuses` sets, by wire index: FUSE_ON or FUSE_OFF. Throws on a key it does not know. */
export function expectedFuses(electronFuses) {
  const { resetAdHocDarwinSignature, ...fuses } = electronFuses ?? {}
  if (!Object.keys(fuses).length) throw new Error('electron-builder.yml sets no electronFuses')
  const expected = {}
  for (const [key, on] of Object.entries(fuses)) {
    const index = fuseIndex(key)
    if (index === undefined) throw new Error(`electron-builder.yml sets fuse ${key}, which this check does not know`)
    expected[index] = on ? FUSE_ON : FUSE_OFF
  }
  return expected
}

/** Problems with a fuse `wire` (getCurrentFuseWire's result) against `expected` (expectedFuses). */
export function fuseProblems(wire, expected) {
  const state = (byte) => (byte === FUSE_ON ? 'on' : byte === FUSE_OFF ? 'off' : byte === undefined ? 'missing' : `state ${byte}`)
  const name = (i) => FuseV1Options[i].replace(/^./, (c) => c.toLowerCase())
  if (wire.version !== '1') return [`the app's fuse wire is version ${wire.version}, not 1`]
  return Object.entries(expected)
    .filter(([i, byte]) => wire[i] !== byte)
    .map(([i, byte]) => `fuse ${name(i)} is ${state(wire[i])}, electron-builder.yml sets it ${state(byte)}`)
}

/** Output of a command, stdout and stderr together (codesign and spctl report on stderr), and whether it exited 0. */
function tool(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}${result.error?.message ?? ''}` }
}

/**
 * Problems with a signed `app`: team, deep and strict signature, Gatekeeper, the stapled notarization ticket, and each
 * executable's entitlements.
 */
function signatureProblems(app, team) {
  const problems = []
  const signedBy = tool('codesign', ['-d', '--verbose=2', app]).output.match(/^TeamIdentifier=(.+)$/m)?.[1]
  if (signedBy !== team) problems.push(`the app is signed by team ${signedBy ?? '(none)'}, not ${team}`)
  for (const [what, command, args] of [
    ['its signature does not verify deeply and strictly', 'codesign', ['--verify', '--deep', '--strict', '--verbose=2', app]],
    ['Gatekeeper rejects it', 'spctl', ['--assess', '--type', 'exec', '--verbose', app]],
    ['it carries no valid notarization ticket', 'xcrun', ['stapler', 'validate', app]],
  ]) {
    const result = tool(command, args)
    if (!result.ok) problems.push(`${what}: ${result.output.trim()}`)
  }
  problems.push(...entitlementProblems(app))
  return problems
}

/** The script, given its arguments: its exit code. Problems go to stderr as workflow error lines. */
export async function main(argv) {
  const [dist, version, extractTo, flag, team, ...rest] = argv
  const valid = dist && version && extractTo && !rest.length && (flag === '--team' ? Boolean(team) : flag === '--unsigned' && team === undefined)
  if (!valid) {
    console.error('usage: node scripts/verify-update-zip.mjs <dist> <version> <extract-dir> (--team <id> | --unsigned)')
    return 1
  }
  const config = yaml.load(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'electron-builder.yml'), 'utf8'))
  const entry = updaterZip(readFileSync(join(dist, 'latest-mac.yml'), 'utf8'))
  const zip = join(dist, entry.url)
  const problems = entry.version === version ? [] : [`latest-mac.yml's version is ${entry.version}, not ${version}`]
  problems.push(...(await digestProblems(zip, entry)))

  rmSync(extractTo, { recursive: true, force: true })
  execFileSync('ditto', ['-x', '-k', zip, extractTo])
  const app = join(extractTo, `${config.productName}.app`)
  problems.push(...infoProblems(readPlist(join(app, 'Contents', 'Info.plist')), version, config.appId))
  problems.push(...fuseProblems(await getCurrentFuseWire(app), expectedFuses(config.electronFuses)))
  if (team) problems.push(...signatureProblems(app, team))

  for (const problem of problems) console.error(`::error::${entry.url}: ${problem}`)
  if (problems.length) return 1
  console.log(`${entry.url} matches latest-mac.yml and holds ${config.productName} ${version} (${config.appId}) with the fuses electron-builder.yml sets${team ? `, signed by team ${team} with each executable's entitlements, notarized` : ', unsigned (dry run)'}`)
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2)).catch((err) => {
    console.error(`::error::verify-update-zip: ${err.message}`)
    return 1
  })
}
