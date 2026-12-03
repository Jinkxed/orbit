// @vitest-environment node
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnDetached } from '../../../src/main/detached'
import { alive, killAll, shortOrbitHome } from '../../processes'

/** The fake server's own lifetime rule; the header of fake-codex.mjs says why it has one. */
const FAKE = join(__dirname, '../../fixtures/codex/fake-codex.mjs')

vi.setConfig({ testTimeout: 60_000 }) // each case starts one or two Node processes, slow to start on a loaded machine

const pids = new Set<number>()
const homes: string[] = []

afterEach(async () => {
  await killAll(pids)
  pids.clear()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** A fake server owned by `ownerPid` (by no one when null), started as ensureCodexServer starts one; resolves once it listens. */
async function server(ownerPid: number | null): Promise<{ pid: number; home: string }> {
  const home = shortOrbitHome()
  homes.push(home)
  mkdirSync(join(home, 'run'))
  const sock = join(home, 'run', 'codex.sock')
  const env: NodeJS.ProcessEnv = { ...process.env, ORBIT_HOME: home, FAKE_CODEX_WATCH_MS: '50' }
  if (ownerPid === null) delete env['ORBIT_TEST_OWNER_PID']
  else env['ORBIT_TEST_OWNER_PID'] = String(ownerPid)
  const child = spawnDetached(process.execPath, [FAKE, 'app-server', '--listen', `unix://${sock}`], { logPath: join(home, 'server.log'), env })
  pids.add(child.pid!)
  await vi.waitFor(() => expect(existsSync(sock)).toBe(true), { timeout: 20_000, interval: 50 })
  return { pid: child.pid!, home }
}

const gone = (pid: number) => vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 20_000, interval: 50 })

/** Ten of the server's checks at FAKE_CODEX_WATCH_MS: long enough for it to have ended itself if it were going to. */
const watchedAWhile = () => new Promise((r) => setTimeout(r, 500))

describe('the fake codex server', () => {
  it('ends itself when the test process that owns it is gone', async () => {
    // A stand-in for the worker, since this worker cannot end itself mid-test.
    const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    pids.add(owner.pid!)
    const { pid } = await server(owner.pid!)
    await killAll([owner.pid!])
    await gone(pid)
  })

  it('ends itself when its ORBIT_HOME is removed, as a teardown that never learned its pid leaves it', async () => {
    const { pid, home } = await server(process.pid)
    rmSync(home, { recursive: true, force: true })
    await gone(pid)
  })

  it('keeps serving while its owner runs and its ORBIT_HOME is there', async () => {
    const { pid, home } = await server(process.pid)
    await watchedAWhile()
    expect(alive(pid)).toBe(true)
    expect(existsSync(join(home, 'run', 'codex.sock'))).toBe(true)
  })

  it('serves with no owner named, as the packaged keeper check starts it', async () => {
    const { pid } = await server(null)
    await watchedAWhile()
    expect(alive(pid)).toBe(true)
  })

  it('names the worker running the tests as the owner of every server a test starts', () => {
    expect(process.env['ORBIT_TEST_OWNER_PID']).toBe(String(process.pid))
  })
})
