// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultKeeperLaunch, setKeeperLaunch, sourceKeeperLaunch } from '../../../src/main/keeper/client'
import {
  dispatchMain,
  KEEPER_CHROMIUM_SWITCHES,
  KEEPER_FLAG,
  KEEPER_HELPER_SUFFIX,
  keeperArgs,
  keeperHelperExecutable,
  keeperInvocation,
  keeperLauncher,
  keeperProfileDir,
  orbitExecutableOfKeeper,
  orbitKeeperLaunch,
  type KeeperInvocation,
} from '../../../src/main/keeper/mode'
// @ts-expect-error: a plain .mjs packaging hook, without types.
import { keeperBundleNames, keeperInfo } from '../../../scripts/after-pack.mjs'
import { useTempOrbitHome } from '../../processes'

useTempOrbitHome()

const ROOT = resolve(__dirname, '../../..')
const ORBIT = '/Applications/Orbit.app/Contents/MacOS/Orbit'
/** The keeper bundle nested in that Orbit (scripts/after-pack.mjs makes it). */
const KEEPER = '/Applications/Orbit.app/Contents/Frameworks/Orbit Keeper Helper.app/Contents/MacOS/Orbit Keeper Helper'
const ELECTRON = '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'

/** What dispatchMain did, in order. */
function dispatch(argv: string[]): { took: 'keeper' | 'app'; calls: string[]; keeper: KeeperInvocation | null } {
  const calls: string[] = []
  let keeper: KeeperInvocation | null = null
  const took = dispatchMain(argv, {
    prepareKeeper: (profileDir, switches) => calls.push(`prepareKeeper ${profileDir} ${switches.map((s) => s.join('=')).join(' ')}`),
    runKeeper: (k) => {
      calls.push('runKeeper')
      keeper = k
    },
    startApp: () => calls.push('startApp'),
  })
  return { took, calls, keeper }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('keeper mode', () => {
  it('the flag is --orbit-keeper', () => {
    expect(KEEPER_FLAG).toBe('--orbit-keeper')
  })

  it("a packaged launch starts keepers as the keeper bundle's executable alone, an unpackaged one as Orbit's binary with the app folder first", () => {
    const packaged = orbitKeeperLaunch({ execPath: ORBIT, packaged: true, appPath: '/Applications/Orbit.app/Contents/Resources/app.asar' })
    expect(packaged).toEqual({ command: KEEPER, args: [] })
    expect(keeperHelperExecutable(ORBIT)).toBe(KEEPER)
    expect(keeperArgs(packaged, 'claude', '/h/keepers/r/g')).toEqual(['--orbit-keeper', 'claude', '/h/keepers/r/g'])
    expect(keeperArgs(packaged, 'codex-watch')).toEqual(['--orbit-keeper', 'codex-watch'])

    const dev = orbitKeeperLaunch({ execPath: ELECTRON, packaged: false, appPath: '/repo' })
    expect(dev).toEqual({ command: ELECTRON, args: ['/repo'] })
    expect(keeperArgs(dev, 'claude', '/h/c.json')).toEqual(['/repo', '--orbit-keeper', 'claude', '/h/c.json'])
    expect(keeperArgs(dev, 'codex-watch')).toEqual(['/repo', '--orbit-keeper', 'codex-watch'])
  })

  it("a keeper's parent must be the Orbit its bundle is nested in (packaged) or its own binary (unpackaged)", () => {
    expect(orbitExecutableOfKeeper(KEEPER)).toBe(ORBIT)
    expect(keeperLauncher(KEEPER, true)).toEqual({ parent: ORBIT })
    // Any copy of Orbit, wherever it is, under its own product name.
    expect(keeperLauncher('/tmp/x/Other.app/Contents/Frameworks/Other Keeper Helper.app/Contents/MacOS/Other Keeper Helper', true)).toEqual({ parent: '/tmp/x/Other.app/Contents/MacOS/Other' })
    // Packaged, Orbit's own binary (a LaunchServices instance of Orbit) or anything else is no keeper.
    for (const path of [ORBIT, '/Applications/Orbit.app/Contents/Frameworks/Orbit Helper.app/Contents/MacOS/Orbit Helper', '/Applications/Orbit.app/Contents/Frameworks/Orbit Keeper Helper.app/Contents/MacOS/Other Keeper Helper', '/usr/bin/node']) {
      expect(orbitExecutableOfKeeper(path)).toBeNull()
      expect(keeperLauncher(path, true)).toEqual({ refused: expect.stringContaining("runs only from Orbit's keeper bundle") })
    }
    expect(keeperLauncher(ELECTRON, false)).toEqual({ parent: ELECTRON })
    expect(keeperLauncher('/usr/local/bin/node', false)).toEqual({ parent: '/usr/local/bin/node' })
  })

  it("the packaging hook names the keeper bundle as keeper mode looks for it", () => {
    expect(keeperBundleNames('Orbit')).toEqual({ bundle: 'Orbit Keeper Helper.app', executable: 'Orbit Keeper Helper' })
    expect(KEEPER).toContain(`/Frameworks/${keeperBundleNames('Orbit').bundle}/Contents/MacOS/${keeperBundleNames('Orbit').executable}`)
    expect(KEEPER_HELPER_SUFFIX).toBe(' Keeper Helper')
    // Its own id, background only, no URL scheme and no asar integrity of its own (Electron reads Orbit's).
    const orbitInfo = {
      CFBundleIdentifier: 'com.jinkxed.orbit',
      CFBundleExecutable: 'Orbit',
      CFBundleShortVersionString: '1.2.3',
      CFBundleVersion: '1.2.3',
      LSMinimumSystemVersion: '26.0',
      NSPrincipalClass: 'AtomApplication',
      NSMicrophoneUsageDescription: 'mic',
      NSDocumentsFolderUsageDescription: 'docs',
      CFBundleURLTypes: [{ CFBundleURLSchemes: ['orbit'] }],
      ElectronAsarIntegrity: { 'Resources/app.asar': { algorithm: 'SHA256', hash: 'x' } },
      CFBundleIconFile: 'icon.icns',
    }
    expect(keeperInfo(orbitInfo, 'Orbit')).toEqual({
      CFBundleExecutable: 'Orbit Keeper Helper',
      CFBundleIdentifier: 'com.jinkxed.orbit.keeper',
      CFBundleName: 'Orbit Keeper',
      CFBundleDisplayName: 'Orbit Keeper',
      CFBundleInfoDictionaryVersion: '6.0',
      CFBundlePackageType: 'APPL',
      LSBackgroundOnly: true,
      CFBundleShortVersionString: '1.2.3',
      CFBundleVersion: '1.2.3',
      LSMinimumSystemVersion: '26.0',
      NSPrincipalClass: 'AtomApplication',
      NSMicrophoneUsageDescription: 'mic',
      NSDocumentsFolderUsageDescription: 'docs',
    })
  })

  it('reads the mode and folder from a keeper command line, packaged or not, and nothing from an app launch', () => {
    expect(keeperInvocation([ORBIT, '--orbit-keeper', 'claude', '/h/keepers/r/g'])).toEqual({ mode: 'claude', folder: '/h/keepers/r/g' })
    expect(keeperInvocation([ELECTRON, '/repo', '--orbit-keeper', 'codex-watch'])).toEqual({ mode: 'codex-watch', folder: undefined })
    expect(keeperInvocation([ORBIT, '--orbit-keeper'])).toEqual({ mode: '', folder: undefined })
    expect(keeperInvocation([ORBIT])).toBeNull()
    expect(keeperInvocation([ELECTRON, '/repo'])).toBeNull()
    // A deep link, or Playwright's switches, are an app launch.
    expect(keeperInvocation([ORBIT, 'orbit://session/claude/abc'])).toBeNull()
    expect(keeperInvocation([ELECTRON, '--inspect=0', '--remote-debugging-port=0', '/repo'])).toBeNull()
  })

  it('a keeper command line readies Electron for a keeper first, then runs only the keeper: the app never starts', () => {
    vi.stubEnv('ORBIT_HOME', '/h')
    const switches = 'in-process-gpu disable-gpu enable-features=NetworkServiceInProcess2 disable-software-rasterizer disable-gpu-shader-disk-cache'
    const packaged = dispatch([KEEPER, ...keeperArgs(orbitKeeperLaunch({ execPath: ORBIT, packaged: true, appPath: '' }), 'claude', '/h/keepers/r/g')])
    expect(packaged).toEqual({ took: 'keeper', calls: [`prepareKeeper /h/keepers/r/g/chromium ${switches}`, 'runKeeper'], keeper: { mode: 'claude', folder: '/h/keepers/r/g' } })
    const dev = dispatch([ELECTRON, ...keeperArgs(orbitKeeperLaunch({ execPath: ELECTRON, packaged: false, appPath: '/repo' }), 'codex-watch')])
    expect(dev.took).toBe('keeper')
    expect(dev.calls).toEqual([`prepareKeeper ${keeperProfileDir({ mode: 'codex-watch', folder: undefined })} ${switches}`, 'runKeeper'])
    expect(dev.keeper).toEqual({ mode: 'codex-watch', folder: undefined })
  })

  it("a keeper's Chromium profile is never Orbit's: a claude keeper's is in its own folder, the watcher's beside its record", () => {
    vi.stubEnv('ORBIT_HOME', '/h')
    expect(keeperProfileDir({ mode: 'claude', folder: '/h/keepers/r/g' })).toBe('/h/keepers/r/g/chromium')
    expect(keeperProfileDir({ mode: 'codex-watch', folder: undefined })).toBe('/h/codex-watcher-chromium')
    // A command line it cannot run (it logs and exits) still keeps out of Orbit's profile.
    expect(keeperProfileDir({ mode: '', folder: undefined })).toBe('/h/codex-watcher-chromium')
    expect(KEEPER_CHROMIUM_SWITCHES.map((s) => s[0])).toEqual(['in-process-gpu', 'disable-gpu', 'enable-features', 'disable-software-rasterizer', 'disable-gpu-shader-disk-cache'])
  })

  it('any other command line starts the app, with the Dock icon and no keeper', () => {
    for (const argv of [[ORBIT], [ORBIT, 'orbit://session/claude/abc'], [ELECTRON, '/repo'], [ELECTRON, '--inspect=0', '--remote-debugging-port=0', '/repo']]) {
      expect(dispatch(argv)).toEqual({ took: 'app', calls: ['startApp'], keeper: null })
    }
  })

  it('keepers start from source until Orbit sets its own binary, then as Orbit', () => {
    expect(defaultKeeperLaunch()).toEqual(sourceKeeperLaunch())
    expect(sourceKeeperLaunch().args.at(-1)).toBe(join(ROOT, 'src/main/keeper/keeper.ts'))
    const orbit = orbitKeeperLaunch({ execPath: ORBIT, packaged: true, appPath: '' })
    setKeeperLaunch(orbit)
    expect(defaultKeeperLaunch()).toBe(orbit)
    setKeeperLaunch(sourceKeeperLaunch())
  })

  it('the keeper run from source refuses a command line without the flag, and an unknown mode', () => {
    const { command, args } = sourceKeeperLaunch()
    const bare = spawnSync(command, [...args, 'claude', '/nowhere.json'], { encoding: 'utf8', cwd: '/', timeout: 15_000 })
    expect(bare.status).toBe(1)
    expect(bare.stderr).toMatch(/started without --orbit-keeper/)
    const unknown = spawnSync(command, [...args, '--orbit-keeper', 'gemini'], { encoding: 'utf8', cwd: '/', timeout: 15_000 })
    expect(unknown.status).toBe(1)
    expect(unknown.stderr).toMatch(/unknown keeper mode "gemini"/)
  })
})
