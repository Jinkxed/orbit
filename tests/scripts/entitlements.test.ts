// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import yaml from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'
import { ENTITLEMENTS, entitlementProblems, entitlementsKind, machOFiles, UNSIGNED_MEMORY } from '../../scripts/entitlements.mjs'
import { withEntitlements } from '../../scripts/sign.mjs'

const JIT = 'com.apple.security.cs.allow-jit'
const AUDIO = 'com.apple.security.device.audio-input'
const APP = '/dist/mac-arm64/Orbit.app'

/** Every executable and library in a package:local build of Electron 45, and the set each is signed with. */
const PACKAGED: [string, keyof typeof ENTITLEMENTS][] = [
  ['Contents/MacOS/Orbit', 'app'],
  ['Contents/Frameworks/Orbit Helper.app/Contents/MacOS/Orbit Helper', 'app'],
  ['Contents/Frameworks/Orbit Helper (Renderer).app/Contents/MacOS/Orbit Helper (Renderer)', 'jit'],
  ['Contents/Frameworks/Orbit Helper (GPU).app/Contents/MacOS/Orbit Helper (GPU)', 'jit'],
  ['Contents/Frameworks/Orbit Helper (Plugin).app/Contents/MacOS/Orbit Helper (Plugin)', 'jit'],
  ['Contents/Frameworks/Orbit Keeper Helper.app/Contents/MacOS/Orbit Keeper Helper', 'jit'],
  ['Contents/Resources/bin/orbit-speech', 'none'],
  ['Contents/Resources/bin/orbit-dock', 'none'],
  ['Contents/Resources/bin/orbit-pairing', 'none'],
  ['Contents/Resources/bin/orbit-mobile', 'none'],
  ['Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper', 'none'],
  ['Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64/pty.node', 'none'],
  ['Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework', 'none'],
  ['Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler', 'none'],
  ['Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/app_shim_loader', 'none'],
  ['Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libvk_swiftshader.dylib', 'none'],
  ['Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt', 'none'],
  ['Contents/Frameworks/Squirrel.framework/Versions/A/Squirrel', 'none'],
]

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A fake app whose files at `paths` start with a 64-bit Mach-O magic number, plus a text file and a symlinked folder. */
function fakeApp(paths: string[]): string {
  const app = join(mkdtempSync(join(tmpdir(), 'orbit-entitlements-')), 'Orbit.app')
  dirs.push(dirname(app))
  for (const path of paths) {
    mkdirSync(dirname(join(app, path)), { recursive: true })
    writeFileSync(join(app, path), Buffer.from('cffaedfe0c000001', 'hex'))
  }
  writeFileSync(join(app, 'Contents', 'Info.plist'), '<plist/>')
  const framework = join(app, 'Contents/Frameworks/Squirrel.framework')
  mkdirSync(join(framework, 'Versions/A'), { recursive: true })
  symlinkSync('A', join(framework, 'Versions/Current'))
  return app
}

describe('the entitlements each executable is signed with', () => {
  it('grant Orbit JIT and the microphone, the JIT set JIT alone, the rest nothing: never unsigned executable memory', () => {
    expect(ENTITLEMENTS.app.keys).toEqual([JIT, AUDIO])
    expect(ENTITLEMENTS.jit.keys).toEqual([JIT])
    expect(ENTITLEMENTS.none.keys).toEqual([])
  })

  it('give Orbit and its plain helper JIT and the microphone, the other helpers and the keeper JIT, the rest nothing', () => {
    expect(entitlementsKind(APP, APP)).toBe('app')
    expect(entitlementsKind(APP, `${APP}/Contents/Frameworks/Orbit Helper (GPU).app`)).toBe('jit')
    for (const [path, kind] of PACKAGED) expect(entitlementsKind(APP, `${APP}/${path}`), path).toBe(kind)
  })

  it("are keyed on the app's own name, so another app's helper is not taken for Orbit's", () => {
    expect(entitlementsKind(APP, `${APP}/Contents/Frameworks/Other Helper.app`)).toBe('none')
    expect(entitlementsKind('/x/Fork.app', '/x/Fork.app/Contents/Frameworks/Fork Helper.app')).toBe('app')
    expect(entitlementsKind('/x/Fork.app', '/x/Fork.app/Contents/Frameworks/Fork Keeper Helper.app')).toBe('jit')
  })
})

describe('the sign hook', () => {
  it('is the one electron-builder.yml names, with no entitlements of its own config to hand every helper', () => {
    const mac = (yaml.load(readFileSync(resolve(__dirname, '../../electron-builder.yml'), 'utf8')) as { mac: Record<string, unknown> }).mac
    expect(mac['sign']).toBe('./scripts/sign.mjs')
    expect(mac).not.toHaveProperty('entitlements')
    expect(mac).not.toHaveProperty('entitlementsInherit')
    expect(mac['hardenedRuntime']).toBe(true)
  })

  it("keeps electron-builder's options for each file and replaces only its entitlements", () => {
    const options = withEntitlements(APP, () => ({ hardenedRuntime: true, entitlements: ENTITLEMENTS.app.file, timestamp: 'http://ts' }))
    expect(options(APP)).toEqual({ hardenedRuntime: true, entitlements: ENTITLEMENTS.app.file, timestamp: 'http://ts' })
    expect(options(`${APP}/Contents/Frameworks/Orbit Helper (Renderer).app`).entitlements).toBe(ENTITLEMENTS.jit.file)
    expect(options(`${APP}/Contents/Resources/bin/orbit-speech`)).toEqual({ hardenedRuntime: true, entitlements: ENTITLEMENTS.none.file, timestamp: 'http://ts' })
  })
})

describe('the check of a built app', () => {
  it('finds every Mach-O file once, not text files or a symlinked folder twice', () => {
    const app = fakeApp(PACKAGED.map(([path]) => path))
    expect(machOFiles(app).map((file) => file.slice(app.length + 1)).sort()).toEqual(PACKAGED.map(([path]) => path).sort())
  })

  it('passes an app signed as the table says', () => {
    const app = fakeApp(PACKAGED.map(([path]) => path))
    expect(entitlementProblems(app, (file: string) => [...ENTITLEMENTS[entitlementsKind(app, file)].keys])).toEqual([])
  })

  it('names unsigned executable memory on any executable, and any set that is not its own', () => {
    const app = fakeApp(PACKAGED.map(([path]) => path))
    const granted: Record<string, string[]> = {
      'Contents/MacOS/Orbit': [JIT, UNSIGNED_MEMORY, AUDIO],
      'Contents/Resources/bin/orbit-speech': [AUDIO],
      'Contents/Frameworks/Orbit Keeper Helper.app/Contents/MacOS/Orbit Keeper Helper': [],
    }
    const read = (file: string) => granted[file.slice(app.length + 1)] ?? [...ENTITLEMENTS[entitlementsKind(app, file)].keys]
    expect(entitlementProblems(app, read).sort()).toEqual(
      [
        `Contents/MacOS/Orbit is granted ${UNSIGNED_MEMORY}`,
        `Contents/Resources/bin/orbit-speech is signed with [${AUDIO}], not its none set []`,
        `Contents/Frameworks/Orbit Keeper Helper.app/Contents/MacOS/Orbit Keeper Helper is signed with [], not its jit set [${JIT}]`,
      ].sort(),
    )
  })
})
