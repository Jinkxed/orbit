/**
 * Checks keeper mode in the packaged app `pnpm package:local` builds (dist/mac-arm64/Orbit.app, ad hoc signed), with
 * temp ORBIT_HOMEs and fake CLIs, never Chad's data, hooks or real sessions. Everything that runs is a copy of the app
 * in a temp folder with bundle ids and a URL scheme of its own (OrbitCheck.app, re-signed ad hoc, with its temp
 * ORBIT_HOME in LSEnvironment), so LaunchServices never takes it for Chad's Orbit; it is unregistered and removed at
 * the end.
 *   1. The packaged app (dist) and its keeper bundle pass `codesign --verify --deep --strict`, the keeper bundle signed
 *      under its own id, background only, with no URL scheme, and every executable signed with exactly its entitlements
 *      (scripts/entitlements.mjs: none with unsigned executable memory).
 *   2. The runAsNode fuse holds for the keeper bundle: ELECTRON_RUN_AS_NODE=1 runs no JS as Node (it runs Orbit's main
 *      entry, whose keeper refuses this parent), while the same command on the unfused dev Electron does. Orbit's own
 *      executable in keeper mode refuses too: packaged keepers run only from the keeper bundle. Orbit's asar integrity
 *      covers the keeper: with the copy's ElectronAsarIntegrity hash changed, the keeper bundle runs none of Orbit's
 *      code (the hash is put back, and the copy signed again, before anything else runs).
 *   3. A claude keeper and the Codex watcher started by a process that is not Orbit (this script) refuse to run, say
 *      why, and start nothing.
 *   4. Started from Orbit's executable path, they run. This check cannot drive Orbit's window, so a copy of Node sits at
 *      the copy's Orbit executable path while it starts them; the real executable is back before LaunchServices sees
 *      the copy. The keeper holds a fake claude mid-turn, the watcher watches a fake app-server.
 *   5. LaunchServices lists each under the keeper bundle id, background only, and never under the app's id (the list
 *      Squirrel's ShipIt waits on); opening the app, and a link of its scheme, start a new app instance while they run.
 *   6. A client that attaches afterwards gets the held turn and round-trips a new one, a kill through the keeper ends
 *      both, and stopCodexWatcher stops the watcher; the memory (ps rss) of each.
 * Run: pnpm package:local && pnpm keeper:packaged-check. Exits 1 when any check fails.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { processExecutable, processInfo } from '../src/main/detached.ts'
import { attachKept, spawnKept, type KeptChild } from '../src/main/keeper/client.ts'
import { codexWatcherLogPath, readCodexWatcherRecord } from '../src/main/keeper/codexWatch.ts'
import { keeperHelperExecutable, orbitKeeperLaunch, type KeeperLaunch } from '../src/main/keeper/mode.ts'
import { KEEPER_FILES, keeperDir } from '../src/main/keeper/protocol.ts'
import { realOrSelf } from '../src/main/paths.ts'
import { CODEX_INITIALIZE, codexServerSocket, ensureCodexServer, stopCodexServer } from '../src/main/providers/codex/server.ts'
import { startCodexWatcher, stopCodexWatcher } from '../src/main/providers/codex/watcher.ts'
import { connectWsLines } from '../src/main/providers/codex/wsLines.ts'
import { JsonRpcClient } from '../src/main/providers/jsonrpc.ts'
import { pidAlive } from '../src/main/outside/liveness.ts'
import { sleep } from '../src/main/timeout.ts'
import { killAll, shortOrbitHome } from '../tests/processes.ts'
// @ts-expect-error: a plain .mjs packaging hook, without types.
import { keeperBundleId } from './after-pack.mjs'
// @ts-expect-error: a plain .mjs packaging script, without types.
import { entitlementProblems } from './entitlements.mjs'

const REPO = resolve(import.meta.dirname, '..')
const DIST_APP = join(REPO, 'dist/mac-arm64/Orbit.app')
const DEV_ELECTRON = join(REPO, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
const FAKE_CLAUDE = join(REPO, 'tests/fixtures/keeper/claude')
const FAKE_CODEX = join(REPO, 'tests/fixtures/codex/fake-codex.mjs')
const TS_NODE = ['--experimental-transform-types', '--no-warnings', '--import', join(REPO, 'scripts/ts-resolve.mjs')]
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'

const results: { name: string; ok: boolean }[] = []
const check = (name: string, ok: boolean, detail = ''): void => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`)
}
const info = (text: string): void => console.log(`INFO ${text}`)
async function waitFor<T>(what: string, get: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const until = Date.now() + ms
  for (;;) {
    const v = await get()
    if (v) return v
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await sleep(50)
  }
}
const run = (cmd: string, args: string[]): { out: string; status: number | null } => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 30_000 })
  return { out: `${r.stdout}${r.stderr}`.trim(), status: r.status }
}
/** `codesign --verify --deep --strict` of `app`, with its last lines. */
const verify = (app: string): { ok: boolean; out: string } => {
  const r = run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app])
  return { ok: r.status === 0, out: r.out.split('\n').slice(-2).join('; ') }
}
/** A process's resident memory in KB (ps rss), or null when it is gone. */
const rssKb = (pid: number): number | null => {
  const out = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()
  return out ? Number(out) : null
}
/** The pids whose parent is `pid`. */
const childrenOf = (pid: number): number[] =>
  spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number)
/** How LaunchServices lists a process: its bundle id and application type, or null when it never heard of it. */
function lsInfo(pid: number): { bundleId: string; type: string } | null {
  const asn = spawnSync('lsappinfo', ['find', `pid=${pid}`], { encoding: 'utf8' }).stdout.trim()
  if (!asn) return null
  const out = spawnSync('lsappinfo', ['info', '-only', 'bundleID', '-only', 'ApplicationType', asn], { encoding: 'utf8' }).stdout
  return { bundleId: /"CFBundleIdentifier"="([^"]*)"/.exec(out)?.[1] ?? '?', type: /"ApplicationType"="([^"]*)"/.exec(out)?.[1] ?? '?' }
}
/** `NSRunningApplication runningApplicationsWithBundleIdentifier:` as pids: the list Squirrel's ShipIt waits on. */
function runningWithBundleId(id: string): number[] {
  const script = `ObjC.import('AppKit'); function run(argv) { const a = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(argv[0]); const out = []; for (let i = 0; i < a.count; i++) out.push(a.objectAtIndex(i).processIdentifier); return out.join(',') }`
  return spawnSync('osascript', ['-l', 'JavaScript', '-e', script, id], { encoding: 'utf8' }).stdout.trim().split(',').filter(Boolean).map(Number)
}
const userLine = (text: string) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`
const plist = (path: string, ...commands: string[]) => execFileSync('/usr/libexec/PlistBuddy', [...commands.flatMap((c) => ['-c', c]), path])

/** Every process this check started, SIGKILLed at the end if one is still alive (a failed check). */
const started = new Set<number>()

/** The temp copy of the packaged app everything runs from. */
interface Copy {
  dir: string
  app: string
  /** Its Orbit executable, and its keeper bundle's. */
  orbit: string
  keeper: string
  launch: KeeperLaunch
  appId: string
  keeperId: string
  scheme: string
  /** The ORBIT_HOME of an instance LaunchServices starts (LSEnvironment and open --env both set it). */
  lsHome: string
  /** The environment every app instance gets: a temp home and fake CLIs. */
  env: Record<string, string>
}

function makeCopy(): Copy {
  const hex = randomBytes(4).toString('hex')
  const dir = `/tmp/okc-${hex}`
  mkdirSync(dir, { mode: 0o700 })
  const app = join(dir, 'OrbitCheck.app')
  execFileSync('ditto', [DIST_APP, app])
  const orbit = join(app, 'Contents/MacOS/Orbit')
  const keeper = keeperHelperExecutable(orbit)
  const appId = `com.jinkxed.orbitcheck${hex}`
  const keeperId = keeperBundleId(appId)
  const scheme = `orbitcheck${hex}`
  const lsHome = shortOrbitHome()
  // The app instances' fake CLIs are copies in the temp folder: one run from this repo, under ~/Documents, would have
  // macOS ask Chad whether OrbitCheck may read his Documents folder (it did, 2026-12-03), and wait on the answer.
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  for (const f of [FAKE_CLAUDE, join(FAKE_CLAUDE, '../fake-claude.mjs'), FAKE_CODEX]) copyFileSync(f, join(bin, f.split('/').at(-1)!))
  for (const f of ['claude', 'fake-codex.mjs']) chmodSync(join(bin, f), 0o755)
  const env = {
    ORBIT_HOME: lsHome,
    ORBIT_CLAUDE_BIN: join(bin, 'claude'),
    ORBIT_CODEX_BIN: join(bin, 'fake-codex.mjs'),
    CLAUDE_PROJECTS_DIR: join(lsHome, 'claude-projects'),
    CODEX_HOME: join(lsHome, 'codex-home'),
  }
  plist(
    join(app, 'Contents/Info.plist'),
    `Set :CFBundleIdentifier ${appId}`,
    `Set :CFBundleURLTypes:0:CFBundleURLSchemes:0 ${scheme}`,
    ...Object.entries(env).map(([k, v]) => `Add :LSEnvironment:${k} string ${v}`),
  )
  plist(resolve(keeper, '../../Info.plist'), `Set :CFBundleIdentifier ${keeperId}`)
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'ignore' })
  return { dir, app, orbit, keeper, launch: orbitKeeperLaunch({ execPath: orbit, packaged: true, appPath: '' }), appId, keeperId, scheme, lsHome, env }
}

function signatures(copy: Copy): void {
  const dist = verify(DIST_APP)
  check('(f) the packaged app passes codesign --verify --deep --strict', dist.ok, dist.out)
  const nested = resolve(keeperHelperExecutable(join(DIST_APP, 'Contents/MacOS/Orbit')), '../../..')
  const sig = run('codesign', ['-dv', nested]).out
  const id = /Identifier=(\S+)/.exec(sig)?.[1]
  const expected = keeperBundleId(plist(join(DIST_APP, 'Contents/Info.plist'), 'Print :CFBundleIdentifier').toString().trim())
  check(`the keeper bundle is signed as ${expected}`, id === expected, `Identifier=${id}`)
  const entitlements = entitlementProblems(DIST_APP)
  check('every executable is signed with its own entitlements, none with unsigned executable memory', entitlements.length === 0, entitlements.join('\n'))
  const plistOut = run('plutil', ['-p', join(nested, 'Contents/Info.plist')]).out
  check('the keeper bundle is background only and claims no URL scheme', /"LSBackgroundOnly" => true/.test(plistOut) && !plistOut.includes('CFBundleURLTypes'))
  const copySig = verify(copy.app)
  check('the re-identified copy verifies too', copySig.ok, copySig.out)
}

function fuseCheck(copy: Copy, home: string): void {
  const marker = join(home, 'ran-as-node')
  const script = `require('fs').writeFileSync(${JSON.stringify(marker)}, '1'); console.log(1)`
  const asNode = { ELECTRON_RUN_AS_NODE: '1' }
  /** Runs `cmd` with ORBIT_HOME at `home` (and `env`): its stdout, all its output, its last line and its exit status. */
  const runIn = (cmd: string, args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync(cmd, args, { env: { ...process.env, ...env, ORBIT_HOME: home }, encoding: 'utf8', timeout: 20_000 })
    const out = `${r.stdout}${r.stderr}`
    return { stdout: r.stdout.trim(), out, detail: `exit ${r.status}: ${out.trim().split('\n').at(-1)}`, status: r.status }
  }
  // The control: the unfused dev Electron runs the script as Node.
  const dev = runIn(DEV_ELECTRON, ['-e', script], asNode)
  check('control: dev Electron with ELECTRON_RUN_AS_NODE=1 -e runs JS as Node', dev.stdout === '1' && existsSync(marker), `exit ${dev.status}`)
  rmSync(marker, { force: true })
  // The keeper bundle ignores ELECTRON_RUN_AS_NODE and runs Orbit's main entry, whose keeper refuses this parent.
  const kept = runIn(copy.keeper, ['-e', script, '--orbit-keeper', 'fuse-check'], asNode)
  check(
    'fuse: the keeper bundle with ELECTRON_RUN_AS_NODE=1 -e runs no JS as Node (Orbit main ran, and refused a parent that is not Orbit)',
    !existsSync(marker) && kept.stdout !== '1' && /refused to run: its parent \(pid \d+\) runs .*, not Orbit/.test(kept.out) && kept.status === 1,
    kept.detail,
  )
  // Orbit's own executable never runs as a keeper: as a LaunchServices instance of the app it would take its opens.
  const main = runIn(copy.orbit, ['--orbit-keeper', 'fuse-check'])
  check("Orbit's own executable in keeper mode refuses: keepers run only from the keeper bundle", /runs only from Orbit's keeper bundle/.test(main.out) && main.status === 1, main.detail)
}

/**
 * The keeper bundle loads Orbit's app.asar under Orbit's ElectronAsarIntegrity (main_application_bundle.mm): with the
 * copy's hash changed, it must stop before any of Orbit's code runs, where the untampered keeper ran Orbit's main entry
 * and refused this parent (fuseCheck). The copy gets its hash back and is signed again after.
 */
function asarIntegrityCheck(copy: Copy, home: string): void {
  const info = join(copy.app, 'Contents/Info.plist')
  const key = ':ElectronAsarIntegrity:Resources/app.asar:hash'
  const hash = plist(info, `Print ${key}`).toString().trim()
  const sign = () => execFileSync('codesign', ['--force', '--deep', '--sign', '-', copy.app], { stdio: 'ignore' })
  try {
    plist(info, `Set ${key} ${'0'.repeat(hash.length)}`)
    sign()
    const r = spawnSync(copy.keeper, ['--orbit-keeper', 'integrity-check'], { env: { ...process.env, ORBIT_HOME: home }, encoding: 'utf8', timeout: 20_000 })
    const out = `${r.stdout}${r.stderr}`
    const ranOrbit = /\[keeper |refused to run|unknown keeper mode/.test(out)
    // Positive evidence that the integrity check stopped it: Electron's own message, or its SIGTRAP. A timeout
    // (spawnSync's error) or an exit that says neither proves nothing.
    const stoppedByIntegrity = !r.error && (r.signal === 'SIGTRAP' || /Integrity check failed/.test(out))
    check(
      "(h) with the copy's app.asar integrity hash changed, the keeper bundle runs none of Orbit's code: the integrity check stops it",
      /^[0-9a-f]{64}$/.test(hash) && !ranOrbit && stoppedByIntegrity,
      `exit ${r.status} signal ${r.signal}${r.error ? ` error ${r.error.message}` : ''}: ${out.trim().split('\n').find((l) => /integrity|asar/i.test(l)) ?? out.trim().split('\n').at(-1)}`,
    )
  } finally {
    plist(info, `Set ${key} ${hash}`)
    sign()
  }
  const back = verify(copy.app)
  check("the copy's integrity hash is back and the copy verifies", back.ok && plist(info, `Print ${key}`).toString().trim() === hash, back.out)
}

const keptChild = { model: 'claude-haiku-5-5', fast: false, permissionProfile: 'auto' as const, resume: false }

/** A claude keeper and the watcher, started by this script (not Orbit): each refuses and starts nothing. */
async function refusals(copy: Copy, home: string): Promise<void> {
  const runId = randomUUID()
  const child = spawnKept({ runId, sessionId: randomUUID(), title: 'Refused', bin: FAKE_CLAUDE, child: keptChild, cwd: home, jobsCheckMs: 60_000, launch: copy.launch, env: { ...process.env, ORBIT_HOME: home } })
  const err = await child.ready.then(
    (hello) => {
      if (hello.childPid) started.add(hello.childPid)
      return null
    },
    (e: Error) => e.message,
  )
  const dir = keeperDir(runId, child.gen)
  const log = existsSync(join(dir, KEEPER_FILES.log)) ? readFileSync(join(dir, KEEPER_FILES.log), 'utf8') : ''
  const reason = /refused to run: .*/.exec(log)?.[0] ?? ''
  check(
    'a claude keeper started by a process that is not Orbit refuses, says why, and starts no child',
    err !== null && /exited \(code 1\)/.test(err) && reason.includes(`(pid ${process.pid}) runs ${realOrSelf(process.execPath)}`) && reason.includes('OrbitCheck.app/Contents/MacOS/Orbit') && !existsSync(join(dir, KEEPER_FILES.meta)),
    reason,
  )
  const werr = await startCodexWatcher({ launch: copy.launch, env: { ...process.env, ORBIT_HOME: home } }).then(
    (pid) => {
      started.add(pid)
      return null
    },
    (e: Error) => e.message,
  )
  const wlog = existsSync(codexWatcherLogPath()) ? readFileSync(codexWatcherLogPath(), 'utf8') : ''
  check(
    'the Codex watcher started by a process that is not Orbit refuses, exits and never records itself',
    werr !== null && /exited \(code 1\) before it confirmed/.test(werr) && /refused to run: its parent/.test(wlog) && readCodexWatcherRecord() === null,
    /refused to run: .*/.exec(wlog)?.[0] ?? werr ?? wlog.trim(),
  )
  rmSync(codexWatcherLogPath(), { force: true })
}

/** What the stand-in started: the keeper's run, generation and pids, and the watcher's pid. */
interface StandInRun {
  runId: string
  gen: string
  keeperPid: number
  childPid: number
  watcherPid: number
}

/**
 * Starts a keeper (its fake claude held mid-turn) and the watcher from a process running the copy's Orbit executable
 * path: a copy of Node there for as long as that takes, then the real executable back, the copy's signature checked.
 */
async function startFromOrbitPath(copy: Copy, home: string): Promise<StandInRun> {
  const aside = join(copy.dir, 'Orbit.real')
  renameSync(copy.orbit, aside)
  copyFileSync(process.execPath, copy.orbit)
  chmodSync(copy.orbit, 0o755)
  const runId = randomUUID()
  const env = { ...process.env, ORBIT_HOME: home, CLAUDE_PROJECTS_DIR: join(home, 'projects') }
  try {
    const opts = { runId, sessionId: randomUUID(), title: 'Packaged check', bin: FAKE_CLAUDE, child: keptChild, cwd: home, jobsCheckMs: 60_000, launch: copy.launch, env }
    const script = `
      const { spawnKept } = await import(${JSON.stringify(join(REPO, 'src/main/keeper/client.ts'))})
      const { startCodexWatcher } = await import(${JSON.stringify(join(REPO, 'src/main/providers/codex/watcher.ts'))})
      const child = spawnKept(${JSON.stringify(opts)})
      const hello = await child.ready
      child.stdin.write(${JSON.stringify(userLine('hold'))})
      await new Promise((r) => child.once('out', r))
      // Resolves once the watcher is past its launcher check, so this process may exit.
      const watcherPid = await startCodexWatcher({ launch: ${JSON.stringify(copy.launch)}, env: ${JSON.stringify(env)} })
      await child.detach()
      console.log(JSON.stringify({ gen: child.gen, childPid: hello.childPid, watcherPid }))
    `
    const standIn = spawn(copy.orbit, [...TS_NODE, '--input-type=module', '-e', script], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] })
    started.add(standIn.pid!)
    let stdout = ''
    let stderr = ''
    standIn.stdout.on('data', (c: Buffer) => (stdout += c.toString()))
    standIn.stderr.on('data', (c: Buffer) => (stderr += c.toString()))
    const code = await new Promise<number | null>((r) => standIn.on('close', r))
    if (code !== 0) throw new Error(`the stand-in failed (${code}): ${stderr}`)
    const { gen, childPid, watcherPid } = JSON.parse(stdout) as { gen: string; childPid: number; watcherPid: number }
    const meta = JSON.parse(readFileSync(join(keeperDir(runId, gen), KEEPER_FILES.meta), 'utf8')) as { keeperPid: number }
    for (const p of [meta.keeperPid, childPid, watcherPid]) started.add(p)
    return { runId, gen, keeperPid: meta.keeperPid, childPid, watcherPid }
  } finally {
    rmSync(copy.orbit, { force: true })
    renameSync(aside, copy.orbit)
    const again = verify(copy.app)
    check("the copy's real Orbit executable is back and the copy verifies", again.ok, again.out)
  }
}

/** A process of the copy's app id that was not running `before`, or null. */
const newAppInstance = (copy: Copy, before: readonly number[]): number | null => runningWithBundleId(copy.appId).find((p) => !before.includes(p)) ?? null

/** Stops an app instance this check had LaunchServices start (that pid only, its executable checked first), and its helpers. */
async function stopInstance(copy: Copy, pid: number): Promise<void> {
  const helpers = childrenOf(pid)
  for (const p of helpers) started.add(p)
  const running = await processExecutable(pid)
  if (running && realOrSelf(running) === realOrSelf(copy.orbit)) {
    process.kill(pid, 'SIGTERM')
    const quit = await waitFor('the app instance to quit', () => !pidAlive(pid), 10_000).catch(() => false)
    if (!quit) process.kill(pid, 'SIGKILL')
    info(`app instance ${pid} ${quit ? 'quit on SIGTERM' : 'SIGKILLed'}; helpers ${helpers.join(', ') || 'none'}`)
  }
  await waitFor('its helpers to exit', () => helpers.every((p) => !pidAlive(p)), 10_000).catch(() => false)
}

/** Whether `open --env` reaches a launched app's environment, tried on a throwaway shell-script app of its own id. */
function openEnvWorks(dir: string): boolean {
  const app = join(dir, 'EnvProbe.app')
  mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
  const out = join(dir, 'env-probe.txt')
  writeFileSync(join(app, 'Contents/MacOS/probe'), `#!/bin/sh\necho "$ORBIT_HOME" > ${JSON.stringify(out)}\n`, { mode: 0o755 })
  writeFileSync(
    join(app, 'Contents/Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleExecutable</key><string>probe</string><key>CFBundleIdentifier</key><string>com.jinkxed.envprobe${randomBytes(4).toString('hex')}</string><key>CFBundlePackageType</key><string>APPL</string><key>LSBackgroundOnly</key><true/></dict></plist>`,
  )
  const marker = join(dir, 'env-probe-home')
  spawnSync('open', ['-W', '--env', `ORBIT_HOME=${marker}`, app], { timeout: 15_000 })
  const ok = existsSync(out) && readFileSync(out, 'utf8').trim() === marker
  spawnSync(LSREGISTER, ['-u', app])
  return ok
}

/** (b) to (e): LaunchServices and Squirrel's view while the keeper and the watcher run. */
async function launchServices(copy: Copy, kept: StandInRun): Promise<void> {
  for (const [name, pid] of [['keeper', kept.keeperPid], ['watcher', kept.watcherPid]] as const) {
    const ls = lsInfo(pid)
    check(`(d) LaunchServices lists the ${name} under the keeper bundle id, background only`, ls?.bundleId === copy.keeperId && ls.type === 'BackgroundOnly', JSON.stringify(ls))
  }
  const asApp = runningWithBundleId(copy.appId)
  const asKeeper = runningWithBundleId(copy.keeperId)
  check(
    "(e) NSRunningApplication lists neither under the app's bundle id (ShipIt's wait list), both under the keeper's",
    !asApp.includes(kept.keeperPid) && !asApp.includes(kept.watcherPid) && asKeeper.includes(kept.keeperPid) && asKeeper.includes(kept.watcherPid),
    `${copy.appId}: [${asApp.join(', ')}]; ${copy.keeperId}: [${asKeeper.join(', ')}]`,
  )

  if (!openEnvWorks(copy.dir)) {
    check('(b) (c) not run: open --env did not reach a launched app, so a LaunchServices launch could miss its temp ORBIT_HOME', false)
    return
  }
  const envArgs = Object.entries(copy.env).flatMap(([k, v]) => ['--env', `${k}=${v}`])
  const userData = ['--args', `--user-data-dir=${join(copy.dir, 'user-data')}`]

  // (b) Opening the app while only keepers of it run starts the app.
  let before = runningWithBundleId(copy.appId)
  const opened = run('open', [...envArgs, copy.app, ...userData])
  const instance = await waitFor('a new app instance', () => newAppInstance(copy, before), 20_000).catch(() => null)
  if (instance) started.add(instance)
  const db = instance ? await waitFor('its database in the temp home', () => existsSync(join(copy.lsHome, 'orbit.db')), 20_000).catch(() => false) : false
  const keeperAfter = lsInfo(kept.keeperPid)
  check(
    '(b) open <app> with a keeper running starts a new app instance (on its temp home), and the keeper stays in the background',
    opened.status === 0 && !opened.out.includes('already running') && instance !== null && ![kept.keeperPid, kept.watcherPid].includes(instance) && db && keeperAfter?.type === 'BackgroundOnly',
    `open: ${JSON.stringify(opened.out)}; new instance ${instance} (${instance ? await processExecutable(instance) : '-'}); ${copy.lsHome}/orbit.db ${db}; keeper ${keeperAfter?.type}`,
  )
  if (instance) await stopInstance(copy, instance)

  // (c) A link of the app's scheme, while only keepers run, goes to a new app instance, not to a keeper.
  before = runningWithBundleId(copy.appId)
  const link = `${copy.scheme}://session/claude/${randomUUID()}`
  const linked = run('open', [...envArgs, '-a', copy.app, link, ...userData])
  const linkInstance = await waitFor('an app instance for the link', () => newAppInstance(copy, before), 20_000).catch(() => null)
  if (linkInstance) started.add(linkInstance)
  check(
    `(c) open ${copy.scheme}://... with a keeper running starts a new app instance for it; the keeper is not a candidate`,
    linked.status === 0 && !linked.out.includes('already running') && linkInstance !== null && lsInfo(kept.keeperPid)?.type === 'BackgroundOnly',
    `open: ${JSON.stringify(linked.out)}; new instance ${linkInstance}`,
  )
  if (linkInstance) await stopInstance(copy, linkInstance)
  // An app-server an app instance started on its temp home stops by its record.
  const prior = process.env['ORBIT_HOME']
  process.env['ORBIT_HOME'] = copy.lsHome
  await stopCodexServer().catch(() => {})
  process.env['ORBIT_HOME'] = prior
}

/** (a): a client attaches to the running keeper, gets the held turn, round-trips a new one, then a kill ends both. */
async function roundTrip(kept: StandInRun): Promise<number | null> {
  const helpers = childrenOf(kept.keeperPid).filter((p) => p !== kept.childPid)
  const rss = rssKb(kept.keeperPid)
  info(`keeper rss ${rss} KB; helper processes ${helpers.length}; claude child rss ${rssKb(kept.childPid)} KB`)
  check('the keeper is one process: no GPU, network or renderer helper, so no window', helpers.length === 0, `${helpers.length} helpers`)
  const child: KeptChild = await attachKept(kept.runId, kept.gen)
  const lines: Record<string, unknown>[] = []
  child.on('out', (n: number, line: string) => {
    lines.push(JSON.parse(line) as Record<string, unknown>)
    child.ack(n)
  })
  const hello = child.hello!
  child.stdin.write(`${JSON.stringify({ type: 'fake', do: 'result', text: 'held turn done' })}\n`)
  await waitFor('the held turn to end', () => lines.some((m) => m['type'] === 'result' && m['result'] === 'held turn done'))
  child.stdin.write(userLine('round trip'))
  await waitFor('the second turn', () => lines.some((m) => m['type'] === 'result' && m['result'] === 'echo: round trip'))
  check('(a) a client attached later gets the held turn, ends it, and round-trips a new one', hello.busy && hello.childPid === kept.childPid, `${lines.length} lines: ${lines.map((m) => m['type']).join(', ')}`)
  const closed = new Promise<[number | null, string | null]>((r) => child.once('close', (code, signal) => r([code, signal])))
  child.kill('SIGTERM')
  const [, signal] = await closed
  const gone = await waitFor('the keeper to exit', () => !pidAlive(kept.keeperPid), 10_000).catch(() => false)
  check('a kill through the keeper ends the child, then the keeper', signal === 'SIGTERM' && gone && !pidAlive(kept.childPid), `keeper gone ${gone}`)
  return rss
}

async function main(): Promise<void> {
  if (!existsSync(DIST_APP)) throw new Error(`no packaged Orbit at ${DIST_APP}: run pnpm package:local first`)
  const home = shortOrbitHome()
  process.env['ORBIT_HOME'] = home
  const copy = makeCopy()
  console.log(`copy ${copy.app} (${copy.appId}, keeper ${copy.keeperId}); ORBIT_HOME ${home}; app instances' ORBIT_HOME ${copy.lsHome}`)
  let server: { pid: number } | null = null
  try {
    signatures(copy)
    fuseCheck(copy, home)
    asarIntegrityCheck(copy, home)
    await refusals(copy, home)

    chmodSync(FAKE_CODEX, 0o755)
    server = await ensureCodexServer({ bin: FAKE_CODEX, args: ['app-server', '--enable', 'default_mode_request_user_input'], env: { FAKE_CODEX_VERSION: '1.0.0' } })
    started.add(server.pid)
    const lines = await connectWsLines(codexServerSocket())
    const rpc = new JsonRpcClient(lines.stdout, lines.stdin, 'fake codex')
    try {
      await rpc.request('initialize', CODEX_INITIALIZE)
      // A turn running and nothing pending, so the watcher watches it and posts no notification.
      await rpc.request('fake/thread', { thread: { id: 't-check', status: { type: 'active', activeFlags: [] }, turns: [] } })

      const kept = await startFromOrbitPath(copy, home)
      const klog = readFileSync(join(keeperDir(kept.runId, kept.gen), KEEPER_FILES.log), 'utf8')
      const keeperExe = await processExecutable(kept.keeperPid)
      check('a claude keeper started from the Orbit executable path runs (no refusal), as the keeper bundle', !klog.includes('refused') && keeperExe !== null && realOrSelf(keeperExe) === realOrSelf(copy.keeper), `${keeperExe}`)
      const record = readCodexWatcherRecord()
      const wlog = readFileSync(codexWatcherLogPath(), 'utf8')
      check('the Codex watcher started from it runs and watches the fake app-server', record?.pid === kept.watcherPid && /watching 1 thread/.test(wlog) && !wlog.includes('refused'), wlog.trim().split('\n').at(-1))
      const watcherRss = rssKb(kept.watcherPid)
      info(`codex watcher rss ${watcherRss} KB; helper processes ${childrenOf(kept.watcherPid).length}`)

      await launchServices(copy, kept)
      const keeperRss = await roundTrip(kept)

      await stopCodexWatcher()
      check('stopCodexWatcher stops the watcher, and the server runs on', !pidAlive(kept.watcherPid) && pidAlive(server.pid))
      console.log(`MEMORY (g) claude keeper rss ${keeperRss ?? 'n/a'} KB; codex watcher rss ${watcherRss ?? 'n/a'} KB`)
    } finally {
      rpc.close(new Error('check over'))
      lines.close()
    }
  } finally {
    if (server) await stopCodexServer().catch(() => {})
    // Only a pid still running something of this check (the copy, or this repo's fixtures): never one reused since.
    const left: number[] = []
    // Anything else still running from the copy's folder (an app instance's own children: its fake CLIs live there).
    const fromCopy = spawnSync('pgrep', ['-f', copy.dir], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number)
    for (const pid of fromCopy) if (pid !== process.pid) started.add(pid)
    for (const pid of started) {
      const command = (await processInfo(pid))?.command ?? ''
      if (!command.includes(copy.dir) && !command.includes(REPO)) continue
      left.push(pid)
      console.log(`FAIL leftover SIGKILLed: ${pid} ${command.slice(0, 240)}`)
    }
    await killAll(left)
    // The keeper bundle nested in the copy is registered on its own: unregistered too, or it outlives the copy.
    for (const bundle of [resolve(copy.keeper, '../../..'), copy.app]) spawnSync(LSREGISTER, ['-u', bundle])
    for (const dir of [home, copy.lsHome, copy.dir]) rmSync(dir, { recursive: true, force: true })
  }
  const failed = results.filter((r) => !r.ok)
  console.log(failed.length ? `${failed.length} of ${results.length} checks FAILED` : `all ${results.length} checks passed`)
  if (failed.length) process.exitCode = 1
}

await main()
