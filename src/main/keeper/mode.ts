/**
 * Keeper mode: Orbit's own code started as a run keeper or the Codex watcher (keeper.ts) instead of the app, as
 * `<binary> [app folder] --orbit-keeper <mode> [keeper folder]`, its config on stdin. Keepers run Orbit's main entry,
 * never plain Node (ELECTRON_RUN_AS_NODE, which the packaged app's fuses turn off on purpose): the sessions they start
 * inherit Orbit's macOS privacy grants, so nothing but Orbit may run code as Orbit (electron-builder.yml).
 *
 * Packaged, the binary is the keeper bundle nested in Orbit.app (keeperHelperExecutable), never Orbit's own: a process
 * of Orbit's bundle id is an instance of Orbit to LaunchServices, so a keeper running as Orbit took the Dock's opens and
 * orbit:// links meant for the app and held up Squirrel's install (docs/feasibility.md, 2026-12-03). Unpackaged (a dev
 * launch, or the built app acceptance runs) it is the same Electron binary with the app folder, dev only.
 *
 * Electron-free: the main entry passes Electron in, and the keeper and tests import this.
 */
import { basename, dirname, join } from 'node:path'
import { codexWatcherProfileDir } from './codexWatch'
import { KEEPER_FILES } from './protocol'

/** The argument that makes Orbit's binary a keeper. */
export const KEEPER_FLAG = '--orbit-keeper'

export type KeeperMode = 'claude' | 'codex-watch'

/** The command that starts a keeper; keeperArgs appends the flag, mode and folder. */
export interface KeeperLaunch {
  command: string
  args: string[]
}

/**
 * A keeper's mode, and a claude keeper's folder (`$ORBIT_HOME/keepers/<run>/<generation>`): named on its command line so
 * ps tells keepers apart (client.ts keeperAlive) and Chromium has a profile folder before anything else runs, never a
 * place it reads orders from. Its config comes on stdin (keeper.ts), and must name this same folder.
 */
export interface KeeperInvocation {
  mode: string
  folder: string | undefined
}

/** The keeper a command line asks for, or null when it starts the app. */
export function keeperInvocation(argv: readonly string[]): KeeperInvocation | null {
  const i = argv.indexOf(KEEPER_FLAG)
  return i === -1 ? null : { mode: argv[i + 1] ?? '', folder: argv[i + 2] }
}

/**
 * The keeper bundle's executable name after Orbit's (`Orbit Keeper Helper`). It ends in " Helper" because Electron
 * takes the app of an executable named so to be the one five folders up, as for its own helpers: Orbit.app, whose
 * Electron Framework, app.asar and ElectronAsarIntegrity the keeper then uses (main_application_bundle.mm). The keeper
 * bundle is made at packaging time (scripts/after-pack.mjs, which names it the same way).
 */
export const KEEPER_HELPER_SUFFIX = ' Keeper Helper'

/** The keeper bundle's executable inside the packaged Orbit whose main executable is `orbitExecutable`. */
export function keeperHelperExecutable(orbitExecutable: string): string {
  const helper = `${basename(orbitExecutable)}${KEEPER_HELPER_SUFFIX}`
  return join(dirname(orbitExecutable), '..', 'Frameworks', `${helper}.app`, 'Contents', 'MacOS', helper)
}

/**
 * The main executable of the Orbit a keeper bundle's executable is nested in, or null when it is not one: exactly the
 * keeperHelperExecutable of an `<app>.app/Contents/MacOS/<name>`.
 */
export function orbitExecutableOfKeeper(keeperExecutable: string): string | null {
  const helper = basename(keeperExecutable)
  if (helper.length <= KEEPER_HELPER_SUFFIX.length || !helper.endsWith(KEEPER_HELPER_SUFFIX)) return null
  // The keeper bundle's Contents/MacOS is in Orbit's Contents/Frameworks: Orbit's Contents is five folders up.
  const contents = join(keeperExecutable, '..', '..', '..', '..', '..')
  const orbit = join(contents, 'MacOS', helper.slice(0, -KEEPER_HELPER_SUFFIX.length))
  const nested = basename(contents) === 'Contents' && /.\.app$/.test(dirname(contents)) && keeperHelperExecutable(orbit) === keeperExecutable
  return nested ? orbit : null
}

/** The executable a keeper's parent must run (`parent`), or why the keeper may not run at all (`refused`). */
export type KeeperLauncher = { parent: string } | { refused: string }

/**
 * How Orbit starts a keeper. Packaged, the keeper bundle's executable alone: it loads Orbit's app.asar. Unpackaged,
 * Orbit's own Electron binary, which needs the app's folder first.
 */
export function orbitKeeperLaunch(o: { execPath: string; packaged: boolean; appPath: string }): KeeperLaunch {
  return o.packaged ? { command: keeperHelperExecutable(o.execPath), args: [] } : { command: o.execPath, args: [o.appPath] }
}

/**
 * The executable a keeper's parent must run for the keeper to go on (trust.ts launcherRefusal): packaged, the Orbit the
 * keeper bundle is nested in; unpackaged, the keeper's own binary (Orbit's Electron in a dev launch, Node for tests).
 * Refused when the keeper may not run at all: a packaged keeper runs only from the keeper bundle.
 */
export function keeperLauncher(execPath: string, packaged: boolean): KeeperLauncher {
  if (!packaged) return { parent: execPath }
  const orbit = orbitExecutableOfKeeper(execPath)
  return orbit ? { parent: orbit } : { refused: `a packaged keeper runs only from Orbit's keeper bundle, not ${execPath}` }
}

/** The arguments that start a keeper of `mode` with `launch` (and a claude keeper's `folder`). */
export function keeperArgs(launch: KeeperLaunch, mode: KeeperMode, folder?: string): string[] {
  return [...launch.args, KEEPER_FLAG, mode, ...(folder === undefined ? [] : [folder])]
}

/**
 * Chromium switches for a keeper, which draws nothing and fetches nothing: the GPU and the network service run inside
 * the keeper's process rather than as helper processes of their own, with no software rasterizer and no GPU shader
 * cache. Measured 2026-12-03 on the packaged app: a keeper with its two helpers took 233 MB resident, one process with
 * the first three switches 129 MB, with all five 127.5 MB (a keeper run as Node took 71 MB). `--js-flags=--lite-mode`
 * appended here changed nothing: V8 flags reach the main process only from the command line it was started with.
 */
export const KEEPER_CHROMIUM_SWITCHES: readonly (readonly [string, string?])[] = [
  ['in-process-gpu'],
  ['disable-gpu'],
  ['enable-features', 'NetworkServiceInProcess2'],
  ['disable-software-rasterizer'],
  ['disable-gpu-shader-disk-cache'],
]

/**
 * The Chromium profile folder of a keeper. Chromium writes some files (a GPU cache) even in a process that never draws,
 * and two processes on one profile corrupt it, so a keeper never uses Orbit's: a claude keeper's goes in its own folder
 * (removed with it), the Codex watcher's (there is one at a time) beside its record.
 */
export function keeperProfileDir(keeper: KeeperInvocation): string {
  return keeper.mode === 'claude' && keeper.folder ? join(keeper.folder, KEEPER_FILES.chromium) : codexWatcherProfileDir()
}

/** What the main entry starts: Electron's side of keeper mode, or the app. */
export interface MainEntry {
  /**
   * Readies Electron for a keeper before anything shows: background only (no Dock icon, menu bar or activation), the Chromium switches,
   * and its own profile folder.
   */
  prepareKeeper(profileDir: string, switches: typeof KEEPER_CHROMIUM_SWITCHES): void
  runKeeper(keeper: KeeperInvocation): void
  startApp(): void
}

/**
 * The main entry's first decision, before anything else runs: a keeper command line runs only that keeper (no
 * single-instance lock, window, database, updater or deep links, so a running Orbit never hears of it); any other
 * starts the app.
 */
export function dispatchMain(argv: readonly string[], entry: MainEntry): 'keeper' | 'app' {
  const keeper = keeperInvocation(argv)
  if (!keeper) {
    entry.startApp()
    return 'app'
  }
  entry.prepareKeeper(keeperProfileDir(keeper), KEEPER_CHROMIUM_SWITCHES)
  entry.runKeeper(keeper)
  return 'keeper'
}
