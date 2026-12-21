/**
 * Which entitlements each executable in the packaged app is signed with, and the check that a built app has exactly
 * those. electron-builder gives every nested executable one `entitlementsInherit` file, so the custom sign hook
 * (scripts/sign.mjs, electron-builder.yml `mac.sign`) asks this module per file instead. The release (through
 * scripts/verify-update-zip.mjs) and scripts/keeper-packaged-check.ts read a built app back against the same table.
 *
 * Under the hardened runtime an executable gets only what its entitlements grant:
 *   app   Orbit's own executable and Electron's plain helper: allow-jit and audio-input. The main process runs Node's
 *         V8; the plain helper runs the utility processes, among them Orbit's terminal host (Node) and Chromium's audio
 *         service, which opens the microphone for dictation and live voice. macOS attributes that capture to Orbit, so
 *         Orbit's executable needs audio-input (Chromium's app-entitlements.plist); the helper keeps it too, as
 *         @electron/osx-sign's default for it does, because it is the process that opens the device.
 *   jit   The other Electron helpers and the keeper bundle: allow-jit. The renderer runs V8, the GPU helper SwiftShader's
 *         JIT (Chromium's helper-renderer and helper-gpu entitlements), the keeper Orbit's main entry. Electron starts
 *         the Plugin helper only for a utility process with allowLoadingUnsignedLibraries, which Orbit never sets; it
 *         gets allow-jit for the V8 it would run, not that option's extra permissions.
 *   none  Everything else: the Swift speech, Dock and pairing helpers, the Go gateway, node-pty's spawn-helper, Electron's
 *         crash handler and app shim loader, Squirrel's ShipIt, and libraries (which carry no entitlements of their own).
 * No executable gets com.apple.security.cs.allow-unsigned-executable-memory: V8 and SwiftShader write code only to
 * MAP_JIT memory, which allow-jit covers.
 */
import { spawnSync } from 'node:child_process'
import { closeSync, openSync, readdirSync, readSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { keeperBundleNames, readPlist } from './after-pack.mjs'

const BUILD = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'build')

/** A kind's plist and the entitlement keys it grants, read from the plist. */
const kind = (name) => {
  const file = join(BUILD, name)
  return { file, keys: Object.entries(readPlist(file)).flatMap(([key, value]) => (value === true ? [key] : [])) }
}

/** Each kind's plist and the keys it grants. */
export const ENTITLEMENTS = { app: kind('entitlements.mac.plist'), jit: kind('entitlements.jit.plist'), none: kind('entitlements.none.plist') }

/** The permission no executable may hold. */
export const UNSIGNED_MEMORY = 'com.apple.security.cs.allow-unsigned-executable-memory'

/** A bundle in Contents/Frameworks, or its executable: the bundle's folder name. */
const FRAMEWORKS_APP = /^Contents\/Frameworks\/([^/]+\.app)(?:\/Contents\/MacOS\/[^/]+)?$/

/**
 * The kind of `path` inside the app at `app`, which osx-sign signs one at a time (bundles and the files in them). For
 * Orbit.app: the app itself, its Contents/MacOS executable and `Orbit Helper.app` are `app`; `Orbit Helper (GPU).app`,
 * `(Renderer)`, `(Plugin)` and `Orbit Keeper Helper.app` are `jit`; anything else `none`.
 */
export function entitlementsKind(app, path) {
  const rel = relative(app, path).split(sep).join('/')
  const product = basename(app, '.app')
  const bundle = FRAMEWORKS_APP.exec(rel)?.[1]
  if (rel === '' || /^Contents\/MacOS\/[^/]+$/.test(rel) || bundle === `${product} Helper.app`) return 'app'
  return bundle === keeperBundleNames(product).bundle || /^.+ Helper \((GPU|Renderer|Plugin)\)\.app$/.test(bundle ?? '') ? 'jit' : 'none'
}

/** Whether `path` starts with a Mach-O or universal binary's magic number. */
function isMachO(path) {
  const fd = openSync(path, 'r')
  try {
    const head = Buffer.alloc(4)
    if (readSync(fd, head, 0, 4, 0) < 4) return false
    return ['cffaedfe', 'cefaedfe', 'cafebabe'].includes(head.toString('hex'))
  } finally {
    closeSync(fd)
  }
}

/**
 * Every Mach-O file under `app`, its symlinks not followed (a framework's Versions/Current links to Versions/A, which
 * readdirSync's own `recursive` descends into).
 */
export function machOFiles(app) {
  return readdirSync(app, { withFileTypes: true }).flatMap((entry) => {
    const path = join(app, entry.name)
    if (entry.isDirectory()) return machOFiles(path)
    return entry.isFile() && isMachO(path) ? [path] : []
  })
}

/** The entitlement keys granted (set to true) in the signature of `file`. */
export function signedEntitlements(file) {
  const result = spawnSync('codesign', ['-d', '--entitlements', '-', '--xml', file], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`codesign could not read ${file}: ${result.stderr.trim()}`)
  return [...result.stdout.matchAll(/<key>([^<]+)<\/key>\s*<true\/>/g)].map((m) => m[1])
}

/**
 * What is wrong with the entitlements of the built app at `app`: each Mach-O file whose signature grants other keys than
 * its kind's, and any that grants unsigned executable memory. Empty when every file is signed as the table says.
 */
export function entitlementProblems(app, read = signedEntitlements) {
  const problems = []
  for (const file of machOFiles(app)) {
    const kind = entitlementsKind(app, file)
    const keys = read(file).sort()
    const expected = [...ENTITLEMENTS[kind].keys].sort()
    const name = relative(app, file)
    if (keys.includes(UNSIGNED_MEMORY)) problems.push(`${name} is granted ${UNSIGNED_MEMORY}`)
    else if (keys.join() !== expected.join()) problems.push(`${name} is signed with [${keys.join(', ')}], not its ${kind} set [${expected.join(', ')}]`)
  }
  return problems
}
