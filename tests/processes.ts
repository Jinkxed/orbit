import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { afterAll, beforeAll, expect, onTestFailed, onTestFinished } from 'vitest'
import { pidAlive } from '../src/main/outside/liveness'

/** Whether a process with this pid exists now. */
export const alive = pidAlive

/**
 * A new empty ORBIT_HOME folder under /tmp, short on purpose: the Unix sockets under it (a keeper's, the Codex
 * app-server's) must stay under macOS's 104-byte path limit, which a tmpdir() path would break.
 */
export function shortOrbitHome(): string {
  const home = `/tmp/ob-${randomBytes(4).toString('hex')}`
  mkdirSync(home, { recursive: true })
  return home
}

/**
 * Gives every test in the calling file its own ORBIT_HOME (shortOrbitHome), removed after the file: code that names a
 * path under Orbit's data root (a relay, a keeper's folder) refuses one without it (paths.ts orbitHome), and must not
 * pass only because the shell running the suite happens to export one. Restores what was set before.
 */
export function ownOrbitHome(): void {
  let home = ''
  let before: string | undefined
  beforeAll(() => {
    before = process.env['ORBIT_HOME']
    home = shortOrbitHome()
    process.env['ORBIT_HOME'] = home
  })
  afterAll(() => {
    if (before === undefined) delete process.env['ORBIT_HOME']
    else process.env['ORBIT_HOME'] = before
    rmSync(home, { recursive: true, force: true })
  })
}

/** SIGKILLs every process of `pids` still running, then waits (up to `timeoutMs`) until they are all gone. */
export async function killAll(pids: Iterable<number>, timeoutMs = 3000): Promise<void> {
  const left = [...pids].filter(alive)
  for (const pid of left) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // gone meanwhile
    }
  }
  const until = Date.now() + timeoutMs
  while (left.some(alive) && Date.now() < until) await new Promise((r) => setTimeout(r, 20))
}

/** The real clock's timer, as it was before any test faked timers. */
const realSetTimeout = globalThis.setTimeout

/**
 * Retries `check` every 20 ms on the real clock until it stops throwing. It sets no deadline of its own: a real process
 * can wait seconds in the endpoint-security agent's queue just to start, so the wait lasts as long as the test may
 * (the stage's limit in vitest.config.ts). It fails at once instead when `unless` settles, a process the wait depends
 * on having exited, with that settlement and the check's last error. Not vi.waitFor, which advances a faked clock on
 * every poll; and it stops once its test is over, so a poll left by a timed-out test never runs into the next.
 */
export async function waitUntil(check: () => unknown, unless?: Promise<unknown>): Promise<void> {
  const test = expect.getState().currentTestName
  let gone: string | null = null
  // A test that times out while this waits says only that: the check's last error says what it was waiting for. And the
  // wait stops once its test is over, rather than poll on through the test's cleanup.
  let pending: unknown = null
  let over = false
  try {
    onTestFailed(() => {
      if (pending !== null) console.error(`[waitUntil] still waiting when the test failed: ${pending instanceof Error ? pending.message : String(pending)}`)
    })
    onTestFinished(() => void (over = true))
  } catch {
    // Outside a running test (a hook vitest does not allow these in): the timeout alone is reported, and the wait stops
    // once another test runs.
  }
  void unless?.then(
    (v) => (gone = `it exited (${String(v)})`),
    (err: unknown) => (gone = `it failed (${err instanceof Error ? err.message : String(err)})`),
  )
  for (;;) {
    try {
      await check()
      pending = null
      return
    } catch (err) {
      pending = err
      if (over || expect.getState().currentTestName !== test) throw new Error('its test is over')
      if (gone !== null) {
        pending = null // said in the failure itself
        throw new Error(`waited on a process, but ${gone}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    await new Promise((r) => realSetTimeout(r, 20))
  }
}
