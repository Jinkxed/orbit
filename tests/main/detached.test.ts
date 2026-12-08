// @vitest-environment node
import { type ChildProcess, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { commandLineMatches, isProcess, processesMatching, processInfo, spawnDetached, stopPid } from '../../src/main/detached'
import { executable } from '../fixtures/nodeLauncher'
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

  describe('while ps cannot read the command line, as while an exec replaces the process', () => {
    afterEach(() => vi.unstubAllEnvs())

    /** A `ps` first on PATH whose answer about a pid (its last argument) starts with `body`; see UNREADABLE_COMMAND. */
    function stubPs(body: string): void {
      const ps = executable('ps', `#!/bin/sh\nfor pid; do :; done\n${body}\necho 'Tue Dec  8 08:57:30 2026     (bash)'\n`)
      vi.stubEnv('PATH', `${dirname(ps)}:${process.env['PATH']}`)
    }

    /** Unreadable at the first read, marked in the file it returns; the real ps answers after. */
    function unreadableOnce(): string {
      const mark = join(dir, 'ps-unreadable')
      vi.stubEnv('FAKE_PS_MARK', mark)
      stubPs('[ -e "$FAKE_PS_MARK" ] && exec /bin/ps "$@"\n: > "$FAKE_PS_MARK"')
      return mark
    }

    it('reads it again until it can, so a live process mid-exec is never taken for another', async () => {
      const pid = sleeper('tag-exec').pid!
      const mark = unreadableOnce()
      expect(await commandLineMatches(pid, 'tag-exec')).toBe(true)
      expect(existsSync(mark)).toBe(true)
    })

    it('takes a recorded process mid-exec for itself, start time and exact command line alike', async () => {
      const pid = sleeper('tag-record').pid!
      const info = (await processInfo(pid))!
      const mark = unreadableOnce()
      expect(await isProcess(pid, info.startedAt, info.command)).toBe(true)
      expect(existsSync(mark)).toBe(true)
    })

    it('finds a process mid-exec among this user’s by its command line once it reads', async () => {
      const pid = sleeper('tag-list').pid!
      // The listing has it as its name only; asked about by pid, the real ps answers.
      vi.stubEnv('FAKE_PS_PID', String(pid))
      stubPs('case " $* " in *" -U "*) echo "  $FAKE_PS_PID (bash)"; exit 0 ;; esac\nexec /bin/ps "$@"')
      expect(await processesMatching((c) => c.includes('tag-list'))).toEqual([pid])
    })

    it('stops reading once the process is gone, which then matches nothing', async () => {
      const pid = sleeper('tag-exit').pid!
      // Never readable, and the process exits at the first read, as one that ends during its exec.
      stubPs('kill -9 "$pid"')
      expect(await commandLineMatches(pid, 'tag-exit')).toBe(false)
      expect(alive(pid)).toBe(false)
    })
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
