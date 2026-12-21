// node scripts/launch-check.mjs <app>: launches the packaged app at <app> once in its smoke mode, before the release
// workflow publishes it (.github/workflows/release.yml). Smoke (src/main/app.ts) runs on a temp data folder of its own,
// opens the window, the store, IPC, the page and a shell in the terminal host, prints one `ORBIT_SMOKE <check>=ok|fail`
// line per check, and exits 0 only when every check passed. This waits for the app to exit, however long that takes,
// and passes only when it exited 0 by itself after printing its checks; it names the ones that failed. An app the kernel
// kills at launch (a signature or entitlement it is refused for) exits by a signal and prints no checks; one whose page
// process is killed, or whose page does not load, prints `page=fail` or `load=fail` and exits 1. The app's output is
// passed on.
import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readPlist } from './after-pack.mjs'

/** What is wrong with a smoke launch that ended with `code` and `signal` after printing `output`; empty when it passed. */
export function launchProblems(code, signal, output) {
  const checks = output.split('\n').filter((line) => line.startsWith('ORBIT_SMOKE '))
  const problems = []
  if (signal) problems.push(`the app was killed by ${signal}`)
  else if (code !== 0) problems.push(`the app exited ${code}`)
  // The app's exit is every check's result; a launch that quit early (exit 0) printed none.
  if (!checks.length) problems.push('the app printed none of its smoke checks')
  for (const line of checks.filter((check) => check.endsWith('=fail'))) problems.push(`smoke check ${line.slice('ORBIT_SMOKE '.length)}`)
  return problems
}

/** Launches the app at `app` in smoke mode and resolves with its problems once it exits. */
export function launch(app) {
  const executable = join(app, 'Contents', 'MacOS', readPlist(join(app, 'Contents', 'Info.plist')).CFBundleExecutable)
  // ORBIT_USAGE=0: no usage or model reads, which start the providers' CLIs (none is installed on a release runner).
  const child = spawn(executable, [], { env: { ...process.env, ORBIT_SMOKE: '1', ORBIT_USAGE: '0' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  const take = (to) => (chunk) => {
    output += chunk
    to.write(chunk)
  }
  child.stdout.on('data', take(process.stdout))
  child.stderr.on('data', take(process.stderr))
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve(launchProblems(code, signal, output)))
  })
}

export async function main(argv) {
  const [app, ...rest] = argv
  if (!app || rest.length) {
    console.error('usage: node scripts/launch-check.mjs <app>')
    return 1
  }
  const problems = await launch(resolve(app))
  for (const problem of problems) console.error(`::error::launching ${app}: ${problem}`)
  if (problems.length) return 1
  console.log(`${app} launched in smoke mode and passed every check`)
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2)).catch((err) => {
    console.error(`::error::launch-check: ${err.message}`)
    return 1
  })
}
