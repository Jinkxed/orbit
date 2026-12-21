// @vitest-environment node
import { type ChildProcess, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { commandLineMatches, isProcess, processesMatching, processInfo, spawnDetached, stopPid, userProcesses } from '../../src/main/detached'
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

    it('lists a process mid-exec among this user\'s with its start and command line once it reads', async () => {
      const tag = `tag-starts-exec-${randomUUID()}`
      const pid = sleeper(tag).pid!
      const info = (await processInfo(pid))!
      // The listing has it as its name only, started then; asked about by pid, the real ps answers.
      vi.stubEnv('FAKE_PS_PID', String(pid))
      stubPs('case " $* " in *" -U "*) echo "  $FAKE_PS_PID Tue Dec  8 08:57:30 2026     (bash)"; /bin/ps "$@" | grep -v "^ *$FAKE_PS_PID "; exit 0 ;; esac\nexec /bin/ps "$@"')
      expect((await userProcesses()).filter((p) => p.command.includes(tag))).toEqual([info])
    })

    it('reads every start as UTC, and fails a listing it cannot read whole rather than read it as fewer processes', async () => {
      vi.stubEnv('TZ', 'America/New_York')
      vi.stubEnv('FAKE_PS_SELF', String(process.pid))
      stubPs('echo "  $FAKE_PS_SELF Sun Nov  1 06:20:00 2026     /usr/bin/node orbit"; [ -n "$FAKE_PS_MORE" ] && echo "$FAKE_PS_MORE"; exit 0')
      // 06:20Z, inside the hour New York's clocks repeat that night.
      expect(await userProcesses()).toEqual([{ startedAt: Date.UTC(2026, 10, 1, 6, 20), command: '/usr/bin/node orbit' }])
      vi.stubEnv('FAKE_PS_MORE', '  4242 yesterday morning claude')
      await expect(userProcesses()).rejects.toThrow('cannot read')
      // A listing without this process is not this user's whole listing.
      vi.stubEnv('FAKE_PS_SELF', '1')
      vi.stubEnv('FAKE_PS_MORE', '')
      await expect(userProcesses()).rejects.toThrow('cannot read')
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

describe('userProcesses', () => {
  it('lists this user\'s processes with the start time and command line ps gives each by pid', async () => {
    // A tag made now, so no other process (a shell running this test) can carry it.
    const tag = `tag-starts-${randomUUID()}`
    const info = (await processInfo(sleeper(tag).pid!))!
    expect(info.command).toContain(tag)
    const listed = await userProcesses()
    expect(listed.filter((p) => p.command.includes(tag))).toEqual([info])
    // Every line read: a start time to the second, and a command line.
    expect(listed.length).toBeGreaterThan(1)
    for (const p of listed) {
      expect(p.startedAt % 1000).toBe(0)
      expect(p.command).not.toBe('')
    }
  })
})
