/**
 * electron-builder's afterPack hook (electron-builder.yml): makes the keeper bundle inside the packaged Orbit.app. It runs
 * before electron-builder signs the app, so the bundle is signed with Orbit's identity, hardened runtime and
 * entitlements like Electron's own helpers, and the fuses (in the shared Electron Framework) cover it as they cover
 * Orbit.
 *
 * Run keepers and the Codex watcher run as this bundle (src/main/keeper/mode.ts), never as Orbit's own executable: a
 * process of Orbit's bundle id is an instance of Orbit to LaunchServices, so a keeper running as Orbit took the Dock's
 * opens and orbit:// links meant for the app and held up Squirrel's install (docs/feasibility.md, 2026-12-03). The
 * bundle has its own id (Orbit's plus `.keeper`), is background only and claims no URL scheme.
 *
 * `Contents/Frameworks/Orbit Keeper Helper.app` holds a copy of Orbit's main executable, its rpath pointed at Orbit's
 * Frameworks folder as Electron's helpers have it. Its name ends in " Helper", which makes Electron take the app
 * five folders up for its own: Orbit.app's Electron Framework, app.asar and ElectronAsarIntegrity, so the keeper loads
 * only Orbit's signed, integrity-checked code (Electron's main_application_bundle.mm).
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** The keeper bundle's folder and executable names for an app named `productName` (mode.ts KEEPER_HELPER_SUFFIX). */
export const keeperBundleNames = (productName) => {
  const executable = `${productName} Keeper Helper`
  return { bundle: `${executable}.app`, executable }
}

/** The keeper bundle's id for an app of id `appId`: its own, so LaunchServices never counts a keeper as the app. */
export const keeperBundleId = (appId) => `${appId}.keeper`

/** Orbit's Info.plist keys the keeper's takes as they are: versions, the system floor, Electron's class and privacy strings. */
const INHERITED = ['CFBundleShortVersionString', 'CFBundleVersion', 'LSMinimumSystemVersion', 'LSEnvironment', 'NSPrincipalClass']
/** The privacy usage strings, in case macOS asks on the keeper's behalf (TCC attribution is not verified). */
const USAGE_RE = /^NS\w+UsageDescription$/

export const readPlist = (path) => JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path], { encoding: 'utf8' }))

function writePlist(path, value) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-plist-'))
  try {
    const json = join(dir, 'Info.json')
    writeFileSync(json, JSON.stringify(value))
    execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', path, json])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The keeper bundle's Info.plist, from Orbit's. */
export function keeperInfo(orbitInfo, productName) {
  const { executable } = keeperBundleNames(productName)
  const info = {
    CFBundleExecutable: executable,
    CFBundleIdentifier: keeperBundleId(orbitInfo.CFBundleIdentifier),
    CFBundleName: `${productName} Keeper`,
    CFBundleDisplayName: `${productName} Keeper`,
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundlePackageType: 'APPL',
    // Never an instance of the app to LaunchServices: no Dock icon, no menu bar, no activation, no opens or links.
    LSBackgroundOnly: true,
  }
  for (const [key, value] of Object.entries(orbitInfo)) if (INHERITED.includes(key) || USAGE_RE.test(key)) info[key] = value
  return info
}

export async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return
  const productName = context.packager.appInfo.productFilename
  const app = join(context.appOutDir, `${productName}.app`)
  const { bundle, executable } = keeperBundleNames(productName)
  const root = join(app, 'Contents', 'Frameworks', bundle)
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'Contents', 'MacOS'), { recursive: true })
  const exe = join(root, 'Contents', 'MacOS', executable)
  copyFileSync(join(app, 'Contents', 'MacOS', productName), exe)
  chmodSync(exe, 0o755)
  // The copy's signature would not survive the rpath change; electron-builder signs the whole app next.
  execFileSync('/usr/bin/codesign', ['--remove-signature', exe])
  // Orbit's executable finds Electron Framework in ../Frameworks; from Frameworks/<bundle>/Contents/MacOS that is ../../..
  execFileSync('/usr/bin/install_name_tool', ['-rpath', '@executable_path/../Frameworks', '@executable_path/../../..', exe])
  writePlist(join(root, 'Contents', 'Info.plist'), keeperInfo(readPlist(join(app, 'Contents', 'Info.plist')), productName))
  console.log(`  • keeper bundle  ${root}`)
}
