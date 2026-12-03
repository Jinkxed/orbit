// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { commandLineMatches, spawnDetached, stopPid } from '../../src/main/detached'
import { alive, killAll } from '../processes'

/** Each test starts Node processes, which take seconds to start while the whole suite loads the machine. */
const PROCESS_MS = 20_000
const waitFor = (fn: () => void) => vi.waitFor(fn, { timeout: 10_000, interval: 20 })

let dir: string
const pids: number[] = []
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-detached-')))
})
afterEach(async () => {
  await killAll(pids.splice(0))
  rmSync(dir, { recursive: true, force: true })
})

/** A detached node process that prints its cwd, then waits, tagged so its command line can be matched. */
function sleeper(tag: string, logPath = join(dir, 'log'), truncateLog = false): number {
  const script = `console.log('cwd ' + process.cwd()); setInterval(() => {}, 1000) // ${tag}`
  const child = spawnDetached(process.execPath, ['-e', script], { logPath, env: process.env, truncateLog })
  pids.push(child.pid!)
  return child.pid!
}

describe('spawnDetached', () => {
  it('starts the process from / in its own process group, its output in the log, appended or afresh', async () => {
    const log = join(dir, 'log')
    const pid = sleeper('tag-a', log)
    await waitFor(() => expect(readFileSync(log, 'utf8')).toBe('cwd /\n'))
    expect(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim()).toBe(String(pid))
    sleeper('tag-b', log)
    await waitFor(() => expect(readFileSync(log, 'utf8')).toBe('cwd /\ncwd /\n'))
    sleeper('tag-c', log, true)
    await waitFor(() => expect(readFileSync(log, 'utf8')).toBe('cwd /\n'))
  }, PROCESS_MS)
})

describe('commandLineMatches and stopPid', () => {
  it('matches a running process by every needle of its command line, and a gone pid by none', async () => {
    const pid = sleeper('tag-match')
    expect(await commandLineMatches(pid, 'tag-match')).toBe(true)
    expect(await commandLineMatches(pid, ['tag-match', 'setInterval'])).toBe(true)
    expect(await commandLineMatches(pid, ['tag-match', 'not-there'])).toBe(false)
    expect(await commandLineMatches(99_999_999, 'tag-match')).toBe(false)
  }, PROCESS_MS)

  it('stops a process whose command line matches, and leaves one that does not', async () => {
    const other = sleeper('tag-keep')
    await stopPid(other, 'tag-stop')
    expect(alive(other)).toBe(true)
    const pid = sleeper('tag-stop')
    await stopPid(pid, 'tag-stop')
    expect(alive(pid)).toBe(false)
  }, PROCESS_MS)
})
