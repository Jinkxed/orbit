// @vitest-environment node
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SHELL_SCRIPT, type ShellChild, type SpawnShell } from '../../../src/main/shell'
import { runCheck } from '../../../src/main/shifts/check'
import { alive, waitUntil } from '../../processes'

// A shift item's check as a real process: what its exit says, what its log and detail keep, and that Stop ends it and
// everything it started. A plain /bin/sh in its own group stands in for spawnLoginShell's login shell, so nothing here
// depends on the user's shell setup.

let dir: string
let logPath: string
/** Quits every check a test started, as Orbit's quit does (killed at once), so none outlives a test that failed early. */
let ending: AbortController
/** Every check a test started (runCheck never rejects). */
let runs: Promise<unknown>[]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-shift-check-'))
  logPath = join(dir, 'logs', 'check.log')
  ending = new AbortController()
  runs = []
})

afterEach(async () => {
  ending.abort()
  await Promise.all(runs)
  rmSync(dir, { recursive: true, force: true })
})

/** A plain /bin/sh in its own group, as spawnLoginShell runs the login shell: real processes, no profile to load. */
const sh: SpawnShell = (command, cwd) => spawn('/bin/sh', ['-c', SHELL_SCRIPT, 'sh', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })

const check = (command: string, signal = new AbortController().signal, spawnShell = sh, quit?: AbortSignal, graceMs?: number) => {
  const run = runCheck({ command, cwd: dir, logPath, signal, spawnShell, quit: quit ? AbortSignal.any([quit, ending.signal]) : ending.signal, ...(graceMs !== undefined ? { graceMs } : {}) })
  runs.push(run)
  return run
}

/** Whether any process of the group `pgid` is left. */
const groupAlive = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

/** The pid a check's shell wrote to `file` (its process group's id, as its own group's leader), once it has. */
const pidIn = async (file: string, running: Promise<unknown>): Promise<number> => {
  await waitUntil(() => expect(readFileSync(file, 'utf8').trim()).toMatch(/^\d+$/), running)
  return Number(readFileSync(file, 'utf8').trim())
}

describe('runCheck', () => {
  it('passes on exit 0, in the folder it is given, and keeps its log', async () => {
    expect(await check('pwd; exit 0')).toEqual({ result: 'passed', exitCode: 0, detail: null })
    expect(readFileSync(logPath, 'utf8').trim()).toMatch(/orbit-shift-check-/)
  })

  it('fails on any other exit, its detail the end of its output, both streams in its log', async () => {
    const out = await check('echo starting; echo boom >&2; exit 3')
    expect(out).toEqual({ result: 'failed', exitCode: 3, detail: 'starting\nboom' })
    expect(readFileSync(logPath, 'utf8')).toBe('starting\nboom\n')
  })

  it('says how it ended when it printed nothing: its exit code, or the signal that ended it', async () => {
    expect(await check('exit 7')).toEqual({ result: 'failed', exitCode: 7, detail: 'It exited with 7' })
    expect(await check('kill -KILL $$')).toEqual({ result: 'failed', exitCode: null, detail: 'It was ended by SIGKILL' })
  })

  it('keeps only the end of a long failure in its detail, and a bounded log without escape sequences', async () => {
    const out = await check("i=0; while [ $i -lt 9000 ]; do printf '\\033[31mline-%s-xxxxxxxxxx\\033[0m\\n' $i; i=$((i+1)); done; exit 1")
    expect(out.result).toBe('failed')
    expect(out.detail!.length).toBeLessThanOrEqual(2000)
    expect(out.detail!.endsWith('line-8999-xxxxxxxxxx')).toBe(true)
    const log = readFileSync(logPath, 'utf8')
    // shell.ts's bound (30,000 characters) and its marker, as a session's `!` command keeps its output.
    expect(log.length).toBeLessThan(30_100)
    expect(log).toMatch(/\.\.\. \[\d+ characters truncated\] \.\.\./)
    expect(log.startsWith('line-0-xxxxxxxxxx\nline-1-')).toBe(true)
    expect(log).not.toContain('\x1b')
  })

  it('is unavailable when it cannot start (its folder is gone)', async () => {
    const out = await runCheck({ command: 'exit 0', cwd: join(dir, 'gone'), logPath, signal: new AbortController().signal, spawnShell: sh })
    expect(out.result).toBe('unavailable')
    expect(out.exitCode).toBeNull()
    expect(out.detail).toMatch(/^The check could not run: /)
  })

  it('is unavailable when its shell cannot be started (no terminal environment)', async () => {
    const out = await check('exit 0', undefined, () => Promise.reject(new Error("Orbit could not read your shell's environment: it printed none")))
    expect(out).toEqual({ result: 'unavailable', exitCode: null, detail: "The check could not run: Orbit could not read your shell's environment: it printed none" })
  })

  it('Stop ends a check that never exits, and everything it started (Review Focus 5)', async () => {
    const stop = new AbortController()
    const pidFile = join(dir, 'pid')
    // The shell records its pid (its process group's id), then loops for good. A loop, not one long child: macOS's /bin/sh
    // (bash 3.2) now and then outlives the group's SIGTERM while its child dies of it, and a shell that then ran on would
    // exit 0 (probed 2026-12-12: 8 of 150 with `sleep 1000; exit 0`); looping, it is still there for Stop's SIGKILL.
    // A child left in the background, apart from the check's output, proves Stop ends the whole group, not the shell alone.
    const running = check(`sleep 1000 >/dev/null 2>&1 & echo $$ > ${pidFile}; while :; do sleep 0.1; done`, stop.signal)
    const pgid = await pidIn(pidFile, running)
    expect(alive(pgid)).toBe(true)
    stop.abort()
    expect(await running).toEqual({ result: 'failed', exitCode: null, detail: 'Stopped' })
    // SIGKILL is sent, not yet acted on: the group goes once the OS has reaped it.
    await waitUntil(() => expect(groupAlive(pgid)).toBe(false))
  })

  it('Stop asks first: a check that cleans up on SIGTERM gets to', async () => {
    const stop = new AbortController()
    const pidFile = join(dir, 'pid')
    const cleaned = join(dir, 'cleaned')
    // A loop of short children, not `wait` on one: macOS's /bin/sh (bash 3.2) now and then skips a trap that lands in
    // `wait`, whose child the group's SIGTERM ends, and exits 0 untrapped (probed 2026-12-12: 17 of 150). In the loop the
    // trap runs once the current short child ends (300 of 300).
    const running = check(`trap 'echo cleaned > ${cleaned}; exit 0' TERM; echo $$ > ${pidFile}; while :; do sleep 0.1; done`, stop.signal)
    const pgid = await pidIn(pidFile, running)
    stop.abort()
    // It exited 0 from its trap, but a stopped check is still stopped.
    expect(await running).toEqual({ result: 'failed', exitCode: 0, detail: 'Stopped' })
    expect(readFileSync(cleaned, 'utf8')).toBe('cleaned\n')
    // SIGKILL is sent, not yet acted on: the group goes once the OS has reaped it.
    await waitUntil(() => expect(groupAlive(pgid)).toBe(false))
  })

  /** A runner the shell waits on (so it cannot exec it), which cleans up for a second on SIGTERM, writing to `marker`. */
  const cleaningRunner = (marker: string, ready: string, out = '') =>
    `/bin/sh -c 'trap "echo start >> ${marker}; sleep 1; echo done >> ${marker}; exit 0" TERM; echo > ${ready}; while :; do sleep 0.1; done' ${out}`

  it.each([
    ['holding the check’s output', ''],
    ['writing to a log of its own', '>/dev/null 2>&1'],
  ])('Stop’s grace reaches what the shell ran (%s), though the shell itself dies on SIGTERM at once', async (_, out) => {
    const stop = new AbortController()
    const pidFile = join(dir, 'pid')
    const marker = join(dir, 'marker')
    const ready = join(dir, 'ready')
    const running = check(`echo $$ > ${pidFile}; ${cleaningRunner(marker, ready, out)}; echo after`, stop.signal)
    const pgid = await pidIn(pidFile, running)
    // Its trap is set.
    await waitUntil(() => expect(existsSync(ready)).toBe(true), running)
    stop.abort()
    expect(await running).toMatchObject({ result: 'failed', detail: 'Stopped' })
    expect(readFileSync(marker, 'utf8')).toBe('start\ndone\n')
    await waitUntil(() => expect(groupAlive(pgid)).toBe(false))
  })

  it('Stop kills a check that ignores SIGTERM once its grace is over', async () => {
    const stop = new AbortController()
    const pidFile = join(dir, 'pid')
    // Ignored by the shell, SIGTERM stays ignored in what it starts.
    const running = check(`trap '' TERM; echo $$ > ${pidFile}; sleep 1000`, stop.signal)
    const pgid = await pidIn(pidFile, running)
    const stoppedAt = Date.now()
    stop.abort()
    expect(await running).toEqual({ result: 'failed', exitCode: null, detail: 'Stopped' })
    expect(Date.now() - stoppedAt).toBeGreaterThanOrEqual(3_000)
    // SIGKILL is sent, not yet acted on: the group goes once the OS has reaped it.
    await waitUntil(() => expect(groupAlive(pgid)).toBe(false))
  })

  it('kills what a check left running in its group once it ends, so nothing it started runs on', async () => {
    const pidFile = join(dir, 'pid')
    // A background child with its output elsewhere: the shell's exit ends the read, the child would run on.
    expect(await check(`sleep 1000 >/dev/null 2>&1 & echo $! > ${pidFile}; exit 0`)).toEqual({ result: 'passed', exitCode: 0, detail: null })
    const left = Number(readFileSync(pidFile, 'utf8').trim())
    await waitUntil(() => expect(alive(left)).toBe(false))
  })

  it('ends when its shell exits though a process it left holds its output open, and kills that process', async () => {
    const pidFile = join(dir, 'pid')
    // A server started in the background keeps the shell's output: the read would wait on it for good.
    const out = await check(`sleep 1000 & echo $! > ${pidFile}; echo started; exit 0`)
    expect(out).toEqual({ result: 'passed', exitCode: 0, detail: null })
    expect(readFileSync(logPath, 'utf8')).toBe('started\n')
    const left = Number(readFileSync(pidFile, 'utf8').trim())
    await waitUntil(() => expect(alive(left)).toBe(false))
  })

  it('Orbit’s quit kills a check at once, with no SIGTERM first: nothing would be left to finish the job', async () => {
    const stop = new AbortController()
    const quit = new AbortController()
    const pidFile = join(dir, 'pid')
    const asked = join(dir, 'asked')
    const running = check(`trap 'echo asked > ${asked}; exit 0' TERM; echo $$ > ${pidFile}; sleep 1000`, stop.signal, sh, quit.signal)
    const pgid = await pidIn(pidFile, running)
    // As the runner quits: quit, then each check's own Stop.
    quit.abort()
    stop.abort()
    expect(await running).toEqual({ result: 'failed', exitCode: null, detail: 'Stopped' })
    // SIGKILL is sent, not yet acted on: the group goes once the OS has reaped it.
    await waitUntil(() => expect(groupAlive(pgid)).toBe(false))
    // Its SIGTERM trap never ran.
    expect(existsSync(asked)).toBe(false)
  })

  it('Orbit’s quit during a Stop’s grace kills a check that ignores SIGTERM at once', async () => {
    const stop = new AbortController()
    const quit = new AbortController()
    const pidFile = join(dir, 'pid')
    // A grace no test outlasts: only the quit can end it.
    const running = check(`trap '' TERM; echo $$ > ${pidFile}; sleep 1000`, stop.signal, sh, quit.signal, 3_600_000)
    const pgid = await pidIn(pidFile, running)
    stop.abort()
    quit.abort()
    expect(await running).toEqual({ result: 'failed', exitCode: null, detail: 'Stopped' })
    await waitUntil(() => expect(groupAlive(pgid)).toBe(false))
  })

  it('a check stopped before it starts never runs', async () => {
    const stop = new AbortController()
    stop.abort()
    expect(await check(`touch ${join(dir, 'ran')}`, stop.signal)).toEqual({ result: 'failed', exitCode: null, detail: 'Stopped' })
    expect(existsSync(join(dir, 'ran'))).toBe(false)
  })

  it('a check stopped while its shell starts is killed as it starts', async () => {
    const stop = new AbortController()
    const started: { child?: ShellChild } = {}
    // The Stop lands while the terminal's environment is read, before the shell is there.
    const starting: SpawnShell = (command, cwd) => {
      stop.abort()
      return (started.child = sh(command, cwd) as ShellChild)
    }
    expect(await check('sleep 1000', stop.signal, starting)).toEqual({ result: 'failed', exitCode: null, detail: 'Stopped' })
    await waitUntil(() => expect(groupAlive(started.child!.pid!)).toBe(false))
  })
})
