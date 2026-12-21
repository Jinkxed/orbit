import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, onTestFailed, onTestFinished } from 'vitest'
import { pidAlive } from '../src/main/outside/liveness'

/** Whether a process with this pid exists now. */
export const alive = pidAlive

/**
 * A new empty ORBIT_HOME folder under /tmp, short on purpose: the Unix sockets under it (a keeper's, the Codex
 * app-server's) must stay under macOS's 104-byte path limit, which a tmpdir() path would break.
 */
export function shortOrbitHome(): string {
  return mkdtempSync('/tmp/ob-')
}

/** Gives a provider test suite its own data root for relay paths and session state. */
export function useTempOrbitHome(): void {
  let home: string
  const previous = process.env['ORBIT_HOME']
  beforeAll(() => {
    home = shortOrbitHome()
    process.env['ORBIT_HOME'] = home
  })
  afterAll(() => {
    if (previous === undefined) delete process.env['ORBIT_HOME']
    else process.env['ORBIT_HOME'] = previous
    rmSync(home, { recursive: true, force: true })
  })
}

/** SIGKILLs every process of `pids` still running, then waits (up to `timeoutMs`) until they are all gone. */
export async function killAll(pids: Iterable<number>, timeoutMs = 3000): Promise<void> {
  // Zero and negatives signal whole groups. A pid saved before a child exited may
  // now belong to another suite's worker. Check all surviving candidates in one read.
  const running = new Set([...pids].filter(pid => Number.isSafeInteger(pid) && pid > 1 && alive(pid)))
  if (!running.size) return
  const { stdout } = await promisify(execFile)('/bin/ps', ['-ww', '-o', 'pid=,ppid=,command=', '-p', [...running].join(',')]).catch(err => {
    if (err.code === 1) return { stdout: '' } // all gone
    throw err
  })
  const left = stdout.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)
    if (!match || !running.has(Number(match[1]))) return []
    // The nested runner test also cleans up its own orphan after the runner has exited.
    const command = match[3]!
    if (/vitest\/vitest\.mjs|node \(vitest\)/.test(command)) return []
    if (match[2] !== '1' && /vitestWorkerLifetime\.cjs|node \(vitest \d+\)/.test(command)) return []
    return [Number(match[1])]
  })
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

/** A file exists between its creation and the write of its pid. Never interpret that empty file as pid zero. */
export async function waitForPid(file: string, unless: Promise<unknown>): Promise<number> {
  let pid = 0
  await waitUntil(() => {
    pid = Number(readFileSync(file, 'utf8'))
    expect(pid).toBeGreaterThan(1)
  }, unless)
  return pid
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
