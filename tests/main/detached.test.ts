// @vitest-environment node
import { type ChildProcess, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { commandLineMatches, spawnDetached, stopPid } from '../../src/main/detached'
import { alive, killAll, waitUntil } from '../processes'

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
function sleeper(tag: string, logPath = join(dir, 'log'), truncateLog = false): ChildProcess {
  const script = `console.log('cwd ' + process.cwd()); setInterval(() => {}, 1000) // ${tag}`
  const child = spawnDetached(process.execPath, ['-e', script], { logPath, env: process.env, truncateLog })
  pids.push(child.pid!)
  return child
}

describe('spawnDetached', () => {
  it('starts the process from / in its own process group, its output in the log, appended or afresh', async () => {
    const log = join(dir, 'log')
    const a = sleeper('tag-a', log)
    await waitUntil(() => expect(readFileSync(log, 'utf8')).toBe('cwd /\n'), once(a, 'exit'))
    expect(execFileSync('ps', ['-o', 'pgid=', '-p', String(a.pid)], { encoding: 'utf8' }).trim()).toBe(String(a.pid))
    const b = sleeper('tag-b', log)
    await waitUntil(() => expect(readFileSync(log, 'utf8')).toBe('cwd /\ncwd /\n'), once(b, 'exit'))
    const c = sleeper('tag-c', log, true)
    await waitUntil(() => expect(readFileSync(log, 'utf8')).toBe('cwd /\n'), once(c, 'exit'))
  })
})

describe('spawnDetached log', () => {
  it('is written at its end even when started afresh, so emptying it under the process leaves no hole', async () => {
    const log = join(dir, 'log')
    writeFileSync(log, 'an earlier run\n')
    // Writes one line, then another on SIGUSR2 (SIGUSR1 is Node's inspector).
    const script = `console.log('one'); process.on('SIGUSR2', () => console.log('two')); setInterval(() => {}, 1000) // tag-append`
    const child = spawnDetached(process.execPath, ['-e', script], { logPath: log, env: process.env, truncateLog: true })
    pids.push(child.pid!)
    await waitUntil(() => expect(readFileSync(log, 'utf8')).toBe('one\n'), once(child, 'exit'))
    truncateSync(log, 0)
    process.kill(child.pid!, 'SIGUSR2')
    // Written at its offset instead, the line would follow four zero bytes.
    await waitUntil(() => expect(readFileSync(log, 'utf8')).toBe('two\n'), once(child, 'exit'))
  })
})

describe('commandLineMatches and stopPid', () => {
  it('matches a running process by every needle of its command line, and a gone pid by none', async () => {
    const pid = sleeper('tag-match').pid!
    expect(await commandLineMatches(pid, 'tag-match')).toBe(true)
    expect(await commandLineMatches(pid, ['tag-match', 'setInterval'])).toBe(true)
    expect(await commandLineMatches(pid, ['tag-match', 'not-there'])).toBe(false)
    expect(await commandLineMatches(99_999_999, 'tag-match')).toBe(false)
  })

  it('stops a process whose command line matches, and leaves one that does not', async () => {
    const other = sleeper('tag-keep').pid!
    await stopPid(other, 'tag-stop')
    expect(alive(other)).toBe(true)
    const pid = sleeper('tag-stop').pid!
    await stopPid(pid, 'tag-stop')
    expect(alive(pid)).toBe(false)
  })
})
