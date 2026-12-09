import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ChildProcess } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AGY_USAGE_ARGS,
  CLAUDE_USAGE_ARGS,
  USAGE_TIMEOUT_MS,
  fetchAgyUsage,
  fetchClaudeUsage,
  fetchCodexUsage,
  runCli,
  type Runner,
} from '../../../src/main/usage/fetch'
import { removeEmptyScratchProjects, removeScratchProject } from '../../../src/main/housekeeping/claude'
import { KILL_GRACE_MS, SCRATCH_PREFIX } from '../../../src/main/housekeeping/types'
import { failed } from '../../../src/main/usage/parse'
import { createUsageService } from '../../../src/main/usage/service'
import type { GetAccountRateLimitsResponse } from '../../../src/main/providers/codex/protocol/v2/GetAccountRateLimitsResponse'
import { retryingLookup } from '../../../src/main/providers/common'
import { killAll } from '../../processes'

/** Every child runCli started, so a test can look at the pipes it held. */
const spawned = vi.hoisted((): ChildProcess[] => [])
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const spawn = (...args: unknown[]): ChildProcess => {
    const child = (actual.spawn as (...a: unknown[]) => ChildProcess)(...args)
    spawned.push(child)
    return child
  }
  const mocked = { ...actual, spawn }
  return { ...mocked, default: mocked }
})

const fixture = (name: string): string => readFileSync(join(__dirname, '../../fixtures/usage', name), 'utf8')

interface Call {
  bin: string
  args: string[]
  cwd: string
  timeoutMs?: number
  env: NodeJS.ProcessEnv
  signal?: AbortSignal
  cwdExisted: boolean
}

/** A runner that records each call and answers with `answer`'s result (a string, or a thrown error). */
function fakeRunner(answer: () => string | Error): { run: Runner; calls: Call[] } {
  const calls: Call[] = []
  const run: Runner = async (bin, args, opts) => {
    calls.push({ bin, args, ...opts, cwdExisted: existsSync(opts.cwd) })
    const out = answer()
    if (out instanceof Error) throw out
    return out
  }
  return { run, calls }
}

const coded = (code: string, extra: Record<string, unknown> = {}): Error => Object.assign(new Error(`failed: ${code}`), { code, ...extra })
/** A binary lookup that finds `path`, counting its lookups. */
const found = (path: string) => {
  const lookups = { count: 0 }
  return Object.assign(
    retryingLookup(async () => {
      lookups.count++
      return path
    }),
    { lookups },
  )
}
/** A binary lookup that finds nothing. */
const notFound = (message: string) =>
  retryingLookup(async (): Promise<string> => {
    throw new Error(message)
  })
const claudeBin = found('/fake/claude')
const agyBin = found('/fake/agy')

/** Waits until `check` holds, polling, for at most 5 s. */
async function waitFor(check: () => boolean): Promise<void> {
  const until = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > until) throw new Error('waited 5 s')
    await new Promise((r) => setTimeout(r, 20))
  }
}

/** Whether a process with this pid still runs. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** The pid a script wrote to `file`, once it has. */
async function pidIn(file: string): Promise<number> {
  await waitFor(() => existsSync(file) && readFileSync(file, 'utf8').endsWith('\n'))
  return Number(readFileSync(file, 'utf8').trim())
}

/** Claude's project folder name for a scratch folder: its real path with every other character a dash. */
const projectName = (scratch: string) => realpathSync(scratch).replace(/[^A-Za-z0-9]/g, '-')

let projects: string
let projectsBefore: string | undefined
beforeEach(() => {
  projects = mkdtempSync(join(tmpdir(), 'orbit-test-projects-'))
  projectsBefore = process.env['CLAUDE_PROJECTS_DIR']
  process.env['CLAUDE_PROJECTS_DIR'] = projects
})
afterEach(() => {
  if (projectsBefore === undefined) delete process.env['CLAUDE_PROJECTS_DIR']
  else process.env['CLAUDE_PROJECTS_DIR'] = projectsBefore
  rmSync(projects, { recursive: true, force: true })
})

describe('removeScratchProject', () => {
  it("removes the scratch folder's project folder when it holds only empty folders", async () => {
    const scratch = mkdtempSync(join(tmpdir(), SCRATCH_PREFIX))
    const own = join(projects, projectName(scratch))
    mkdirSync(join(own, 'memory'), { recursive: true })
    const other = join(projects, '-Users-someone-project')
    mkdirSync(join(other, 'memory'), { recursive: true })
    await removeScratchProject(scratch, projects)
    expect(existsSync(own)).toBe(false)
    expect(existsSync(other)).toBe(true)
    rmSync(scratch, { recursive: true, force: true })
  })

  it('keeps a project folder that holds any file', async () => {
    const scratch = mkdtempSync(join(tmpdir(), SCRATCH_PREFIX))
    const own = join(projects, projectName(scratch))
    mkdirSync(join(own, 'memory'), { recursive: true })
    writeFileSync(join(own, 'memory', 'note.md'), 'kept')
    await removeScratchProject(scratch, projects)
    expect(existsSync(join(own, 'memory', 'note.md'))).toBe(true)
    rmSync(scratch, { recursive: true, force: true })
  })

  it('sweeps every empty scratch project folder and keeps the rest', async () => {
    const empty = join(projects, `-private-var-folders-T-${SCRATCH_PREFIX}abc123`)
    mkdirSync(join(empty, 'memory'), { recursive: true })
    const withFile = join(projects, `-private-var-folders-T-${SCRATCH_PREFIX}def456`)
    mkdirSync(join(withFile, 'memory'), { recursive: true })
    writeFileSync(join(withFile, 'session.jsonl'), '{}')
    const real = join(projects, '-Users-someone-project')
    mkdirSync(join(real, 'memory'), { recursive: true })
    expect(await removeEmptyScratchProjects(projects)).toBe(1)
    expect(existsSync(empty)).toBe(false)
    expect(existsSync(join(withFile, 'session.jsonl'))).toBe(true)
    expect(existsSync(real)).toBe(true)
  })

  it('never follows a symlink: a matching entry that is one, or one inside a matching folder, keeps the empty folders it points at', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'orbit-test-outside-'))
    try {
      mkdirSync(join(outside, 'a', 'b'), { recursive: true })
      mkdirSync(join(outside, 'c'))
      const scratch = mkdtempSync(join(tmpdir(), SCRATCH_PREFIX))
      rmSync(scratch, { recursive: true, force: true })
      const link = join(projects, projectName(tmpdir()) + `-${basename(scratch)}`)
      symlinkSync(outside, link)
      const holder = join(projects, `-private-var-folders-T-${SCRATCH_PREFIX}abc123`)
      mkdirSync(holder)
      symlinkSync(outside, join(holder, 'memory'))
      await removeScratchProject(scratch, projects)
      expect(await removeEmptyScratchProjects(projects)).toBe(0)
      expect(existsSync(join(outside, 'a', 'b'))).toBe(true)
      expect(existsSync(join(outside, 'c'))).toBe(true)
      expect(lstatSync(link).isSymbolicLink()).toBe(true)
      expect(lstatSync(join(holder, 'memory')).isSymbolicLink()).toBe(true)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('does nothing when the projects folder does not exist', async () => {
    await expect(removeScratchProject('/tmp/orbit-housekeeping-none', join(projects, 'missing'))).resolves.toBeUndefined()
  })
})

describe('fetchClaudeUsage', () => {
  it('leaves no project folder behind for its scratch folder', async () => {
    const { run, calls } = fakeRunner(() => fixture('claude-credits.jsonl'))
    const made: string[] = []
    const recording: Runner = async (bin, args, opts) => {
      // What the CLI does in a folder it has not seen: a project folder with an empty memory folder.
      const dir = join(projects, projectName(opts.cwd))
      mkdirSync(join(dir, 'memory'), { recursive: true })
      made.push(dir)
      return run(bin, args, opts)
    }
    await fetchClaudeUsage(undefined, recording, claudeBin)
    expect(calls).toHaveLength(1)
    expect(made).toHaveLength(1)
    expect(existsSync(made[0]!)).toBe(false)
  })

  it('runs /usage with no session persistence, no settings sources and a 30 s timeout in a scratch folder', async () => {
    const { run, calls } = fakeRunner(() => fixture('claude-credits.jsonl'))
    await fetchClaudeUsage(undefined, run, claudeBin)
    expect(calls).toHaveLength(1)
    const [call] = calls
    expect(call!.bin).toBe('/fake/claude')
    expect(call!.args).toEqual(['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--setting-sources', ''])
    expect(call!.args).toEqual(CLAUDE_USAGE_ARGS)
    expect(call!.timeoutMs).toBe(30_000)
    expect(USAGE_TIMEOUT_MS).toBe(30_000)
    expect(basename(call!.cwd).startsWith(SCRATCH_PREFIX)).toBe(true)
    expect(realpathSync(dirname(call!.cwd))).toBe(realpathSync(tmpdir()))
    expect(call!.cwdExisted).toBe(true)
    expect(existsSync(call!.cwd)).toBe(false)
  })

  it('runs without the Claude session ties Orbit may have inherited', async () => {
    const before = process.env['CLAUDE_CODE_SESSION_ID']
    process.env['CLAUDE_CODE_SESSION_ID'] = 'parent-session'
    try {
      const { run, calls } = fakeRunner(() => fixture('claude-credits.jsonl'))
      await fetchClaudeUsage(undefined, run, claudeBin)
      expect(calls[0]!.env['CLAUDE_CODE_SESSION_ID']).toBeUndefined()
      expect(calls[0]!.env['PATH']).toBe(process.env['PATH'])
    } finally {
      if (before === undefined) delete process.env['CLAUDE_CODE_SESSION_ID']
      else process.env['CLAUDE_CODE_SESSION_ID'] = before
    }
  })

  it('parses the monthly credits report into the headline', async () => {
    const { run } = fakeRunner(() => fixture('claude-credits.jsonl'))
    const usage = await fetchClaudeUsage(undefined, run, claudeBin)
    expect(usage.state).toBe('ok')
    expect(usage.headline).toEqual({ label: 'Monthly credits', kind: 'monthly', percentUsed: 25, resetsAt: null })
  })

  it('says Claude Code is not installed when the binary is missing', async () => {
    const { run } = fakeRunner(() => coded('ENOENT'))
    expect(await fetchClaudeUsage(undefined, run, claudeBin)).toEqual({
      state: 'error',
      reason: 'Claude Code is not installed or not on PATH.',
      headline: null,
      windows: [],
    })
  })

  it('says Claude Code is not installed when the binary cannot be found, without running anything', async () => {
    const { run, calls } = fakeRunner(() => '')
    const usage = await fetchClaudeUsage(undefined, run, notFound('claude not found on PATH. Install Claude Code or set ORBIT_CLAUDE_BIN.'))
    expect(usage).toMatchObject({ state: 'error', reason: 'Claude Code is not installed or not on PATH.' })
    expect(calls).toHaveLength(0)
  })

  it('says when Claude Code did not answer in time, and still removes the scratch folder', async () => {
    const { run, calls } = fakeRunner(() => coded('ETIMEDOUT'))
    expect(await fetchClaudeUsage(undefined, run, claudeBin)).toMatchObject({ state: 'error', reason: 'Claude Code did not answer within 30 seconds.' })
    expect(existsSync(calls[0]!.cwd)).toBe(false)
  })

  it('reads the report a failing run still printed', async () => {
    const { run } = fakeRunner(() => coded('EXIT', { stdout: fixture('claude-limits.jsonl'), stderr: '' }))
    expect(await fetchClaudeUsage(undefined, run, claudeBin)).toMatchObject({ state: 'ok', headline: { kind: 'weekly', percentUsed: 42 } })
  })

  it('gives the first line of stderr when a failing run printed nothing', async () => {
    const { run } = fakeRunner(() => coded('EXIT', { stdout: '', stderr: '\nInvalid API key. Please run /login\nmore\n' }))
    expect(await fetchClaudeUsage(undefined, run, claudeBin)).toMatchObject({
      state: 'error',
      reason: 'Claude Code could not report usage: Invalid API key. Please run /login',
    })
  })

  it('gives the first line of stderr over its verdict on what a failing run printed when that is no report', async () => {
    const { run } = fakeRunner(() => coded('EXIT', { stdout: 'not json at all', stderr: 'Invalid API key. Please run /login\nmore\n' }))
    expect(await fetchClaudeUsage(undefined, run, claudeBin)).toMatchObject({
      state: 'error',
      reason: 'Claude Code could not report usage: Invalid API key. Please run /login',
    })
  })

  it('keeps its verdict on what a failing run printed when stderr is empty', async () => {
    const { run } = fakeRunner(() => coded('EXIT', { stdout: 'not json at all', stderr: '\n' }))
    expect(await fetchClaudeUsage(undefined, run, claudeBin)).toEqual({ state: 'error', reason: 'Claude did not return a usage report.', headline: null, windows: [] })
  })

  it('looks the binary up once, and again only after a failed run', async () => {
    const bin = found('/fake/claude')
    let answer: string | Error = fixture('claude-credits.jsonl')
    const { run } = fakeRunner(() => answer)
    await fetchClaudeUsage(undefined, run, bin)
    await fetchClaudeUsage(undefined, run, bin)
    expect(bin.lookups.count).toBe(1)
    answer = coded('ENOENT')
    await fetchClaudeUsage(undefined, run, bin)
    answer = fixture('claude-credits.jsonl')
    await fetchClaudeUsage(undefined, run, bin)
    expect(bin.lookups.count).toBe(2)
  })

  it('is an error, not a crash, when Claude prints something that is not a report', async () => {
    const { run } = fakeRunner(() => 'not json at all')
    expect(await fetchClaudeUsage(undefined, run, claudeBin)).toEqual({ state: 'error', reason: 'Claude did not return a usage report.', headline: null, windows: [] })
  })

  it('hands its signal to the run, and an aborted run still removes its scratch folder and project folder', async () => {
    const controller = new AbortController()
    const calls: Call[] = []
    let made = ''
    const run: Runner = async (bin, args, opts) => {
      calls.push({ bin, args, ...opts, cwdExisted: existsSync(opts.cwd) })
      made = join(projects, projectName(opts.cwd))
      mkdirSync(join(made, 'memory'), { recursive: true })
      controller.abort()
      throw coded('ABORTED')
    }
    const usage = await fetchClaudeUsage(controller.signal, run, claudeBin)
    expect(calls[0]!.signal).toBe(controller.signal)
    expect(usage).toMatchObject({ state: 'error', reason: 'Claude Code was stopped before it answered.' })
    expect(existsSync(calls[0]!.cwd)).toBe(false)
    expect(existsSync(made)).toBe(false)
  })
})

describe('fetchAgyUsage', () => {
  it('runs `agy usage --json` with a 30 s timeout in a scratch folder', async () => {
    const { run, calls } = fakeRunner(() => fixture('agy.json'))
    await fetchAgyUsage(undefined, run, agyBin)
    expect(calls[0]!.bin).toBe('/fake/agy')
    expect(calls[0]!.args).toEqual(['usage', '--json'])
    expect(AGY_USAGE_ARGS).toEqual(['usage', '--json'])
    expect(calls[0]!.timeoutMs).toBe(30_000)
    expect(basename(calls[0]!.cwd).startsWith(SCRATCH_PREFIX)).toBe(true)
    expect(calls[0]!.cwdExisted).toBe(true)
    expect(existsSync(calls[0]!.cwd)).toBe(false)
  })

  it('parses the weekly bucket as percent used', async () => {
    const { run } = fakeRunner(() => fixture('agy.json'))
    const usage = await fetchAgyUsage(undefined, run, agyBin)
    expect(usage.headline).toEqual({ label: 'Gemini Models weekly', kind: 'weekly', percentUsed: 40, resetsAt: '2026-12-09T16:00:00Z' })
  })

  it('says agy is not installed when the binary is missing or cannot be found', async () => {
    const missing = 'The Antigravity CLI (agy) is not installed or not on PATH.'
    expect(await fetchAgyUsage(undefined, fakeRunner(() => coded('ENOENT')).run, agyBin)).toMatchObject({ state: 'error', reason: missing })
    expect(await fetchAgyUsage(undefined, fakeRunner(() => '').run, notFound('Antigravity CLI not installed'))).toMatchObject({ state: 'error', reason: missing })
  })

  it('says when agy did not answer in time', async () => {
    expect(await fetchAgyUsage(undefined, fakeRunner(() => coded('ETIMEDOUT')).run, agyBin)).toMatchObject({
      state: 'error',
      reason: 'The Antigravity CLI (agy) did not answer within 30 seconds.',
    })
  })

  it("gives agy's own message when it reports a failure", async () => {
    const failure = JSON.stringify({ status: 'ERROR', response: 'You are not signed in. Run agy login.\ndetails' })
    const { run } = fakeRunner(() => coded('EXIT', { stdout: failure, stderr: '' }))
    expect(await fetchAgyUsage(undefined, run, agyBin)).toMatchObject({ state: 'error', reason: 'You are not signed in. Run agy login.' })
  })

  it('reads an account agy has no quota for (pay as you go) as one with no limits, not a failure', async () => {
    // What agy 2026-12 prints for a Cloud-project sign-in: exit 1, nothing on stdout, this on stderr.
    const { run } = fakeRunner(() => coded('EXIT', { stdout: '', stderr: 'Error: no quota summary is available for this account' }))
    expect(await fetchAgyUsage(undefined, run, agyBin)).toEqual({
      state: 'unavailable',
      reason: 'agy reports no quota for this account: it is billed as it goes, with no usage limits.',
      headline: null,
      windows: [],
    })
  })

  it('finds the no-quota answer under a line agy printed before it', async () => {
    const stderr = 'A new version of agy is available.\nError: no quota summary is available for this account'
    const { run } = fakeRunner(() => coded('EXIT', { stdout: '', stderr }))
    expect(await fetchAgyUsage(undefined, run, agyBin)).toMatchObject({ state: 'unavailable' })
  })

  it('keeps any other stderr failure an error', async () => {
    const { run } = fakeRunner(() => coded('EXIT', { stdout: '', stderr: 'Error: quota service unreachable' }))
    expect(await fetchAgyUsage(undefined, run, agyBin)).toMatchObject({
      state: 'error',
      reason: 'The Antigravity CLI (agy) could not report usage: Error: quota service unreachable',
    })
  })
})

describe('fetchCodexUsage', () => {
  it('answers at once when its signal aborts, which drops the read', async () => {
    const controller = new AbortController()
    const reader = {
      readRateLimits: (signal?: AbortSignal) => new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason))),
    }
    const reading = fetchCodexUsage(reader, controller.signal)
    controller.abort()
    expect(await reading).toMatchObject({ state: 'error', reason: 'Codex was stopped before it answered.' })
  })

  it('reads the rate limits from the adapter and parses them', async () => {
    const res = JSON.parse(fixture('codex.json')) as GetAccountRateLimitsResponse
    const usage = await fetchCodexUsage({ readRateLimits: async () => res.rateLimits })
    expect(usage.state).toBe('ok')
    expect(usage.headline).toMatchObject({ kind: 'weekly', percentUsed: 64 })
    expect(usage.windows.map((w) => w.kind)).toEqual(['session', 'weekly'])
  })

  it("is an error carrying the adapter's reason when the read fails", async () => {
    const usage = await fetchCodexUsage({
      readRateLimits: async () => {
        throw new Error('codex is not signed in. Open the ChatGPT app and sign in.')
      },
    })
    expect(usage).toEqual({ state: 'error', reason: 'codex is not signed in. Open the ChatGPT app and sign in.', headline: null, windows: [] })
  })
})

describe('runCli', () => {
  const opts = (timeoutMs = 5_000) => ({ cwd: tmpdir(), timeoutMs, env: process.env })

  it('resolves with stdout and closes stdin at once', async () => {
    // cat with an open stdin would wait forever; a closed one ends it straight away.
    expect(await runCli('/bin/cat', [], opts())).toBe('')
    expect(await runCli('/bin/sh', ['-c', 'echo hello'], opts())).toBe('hello\n')
  })

  it('passes an empty argument through as its own argv entry', async () => {
    expect(await runCli('/bin/sh', ['-c', 'printf "%s|" "$#" "$1"', 'sh', ''], opts())).toBe('1||')
  })

  it('rejects with ENOENT when the binary does not exist', async () => {
    await expect(runCli('/nonexistent/orbit-no-such-cli', [], opts())).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('stops the process and rejects with ETIMEDOUT past its timeout', async () => {
    const started = Date.now()
    await expect(runCli('/bin/sleep', ['10'], opts(150))).rejects.toMatchObject({ code: 'ETIMEDOUT' })
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('stops the process and rejects with ABORTED when its signal aborts', async () => {
    const controller = new AbortController()
    const started = Date.now()
    const running = runCli('/bin/sleep', ['10'], { ...opts(), signal: controller.signal })
    setTimeout(() => controller.abort(), 50)
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('SIGKILLs a process that ignores SIGTERM, and rejects only once it has exited', { timeout: 10_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-test-stubborn-'))
    try {
      const pidFile = join(dir, 'pid')
      const controller = new AbortController()
      const running = runCli('/bin/sh', ['-c', `trap '' TERM; echo $$ > '${pidFile}'; exec /bin/sleep 30`], { ...opts(30_000), signal: controller.signal })
      const pid = await pidIn(pidFile)
      const started = Date.now()
      controller.abort()
      await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
      expect(Date.now() - started).toBeGreaterThanOrEqual(KILL_GRACE_MS - 50)
      expect(alive(pid)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('starts nothing for a signal already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const marker = join(mkdtempSync(join(tmpdir(), 'orbit-test-abort-')), 'ran')
    await expect(runCli('/bin/sh', ['-c', `touch '${marker}'`], { ...opts(), signal: controller.signal })).rejects.toMatchObject({ code: 'ABORTED' })
    await new Promise((r) => setTimeout(r, 100))
    expect(existsSync(marker)).toBe(false)
    rmSync(dirname(marker), { recursive: true, force: true })
  })

  it('with no timeout runs no clock: it waits on the process, and its signal still stops it', async () => {
    expect(await runCli('/bin/sh', ['-c', 'echo waited'], { cwd: tmpdir(), env: process.env })).toBe('waited\n')
    const controller = new AbortController()
    const running = runCli('/bin/sleep', ['10'], { cwd: tmpdir(), env: process.env, signal: controller.signal })
    setTimeout(() => controller.abort(), 50)
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('says a process a signal ended exited with a signal', async () => {
    await expect(runCli('/bin/sh', ['-c', 'kill -9 $$'], opts())).rejects.toMatchObject({ code: 'EXIT', message: '/bin/sh exited with a signal' })
  })

  it('settles once the CLI exited, though a grandchild it left holds its pipes open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-test-grandchild-'))
    const pidFile = join(dir, 'pid')
    try {
      // The grandchild inherits stdout and stderr: 'close' would wait the full 600 s for it.
      const script = `/bin/sleep 600 & echo $! >> '${pidFile}'; echo out`
      expect(await runCli('/bin/sh', ['-c', script], { cwd: tmpdir(), env: process.env })).toBe('out\n')
      await expect(runCli('/bin/sh', ['-c', `${script}; echo err >&2; exit 3`], { cwd: tmpdir(), env: process.env })).rejects.toMatchObject({
        code: 'EXIT',
        stdout: 'out\n',
        stderr: 'err',
      })
      // Neither call left its end of the pipes open, nor a reader on them, for the grandchild still holding the other end.
      const [first, second] = spawned.slice(-2)
      for (const child of [first!, second!]) {
        expect(child.stdout!.destroyed).toBe(true)
        expect(child.stderr!.destroyed).toBe(true)
        expect(child.stdout!.listenerCount('data')).toBe(0)
        expect(child.stderr!.listenerCount('data')).toBe(0)
      }
    } finally {
      const pids = existsSync(pidFile) ? readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number) : []
      await killAll(pids)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('lets go of the pipes a grandchild holds once the CLI is stopped (a timeout stops it the same way)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-test-grandchild-'))
    const pidFile = join(dir, 'pid')
    try {
      // The grandchild inherits stdout and stderr and outlives its parent's stop.
      const controller = new AbortController()
      const running = runCli('/bin/sh', ['-c', `/bin/sleep 600 & echo $! >> '${pidFile}'; exec /bin/sleep 30`], {
        cwd: tmpdir(),
        env: process.env,
        signal: controller.signal,
      })
      const child = spawned.at(-1)!
      const grandchild = await pidIn(pidFile)
      controller.abort()
      await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
      expect(alive(grandchild)).toBe(true)
      expect(child.stdout!.destroyed).toBe(true)
      expect(child.stderr!.destroyed).toBe(true)
      expect(child.stdout!.listenerCount('data')).toBe(0)
      expect(child.stderr!.listenerCount('data')).toBe(0)
    } finally {
      const pids = existsSync(pidFile) ? readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number) : []
      await killAll(pids)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects with EXIT carrying stdout and stderr on a non-zero exit', async () => {
    await expect(runCli('/bin/sh', ['-c', 'echo out; echo err >&2; exit 3'], opts())).rejects.toMatchObject({
      code: 'EXIT',
      message: '/bin/sh exited with 3. Last stderr:\nerr',
      stdout: 'out\n',
      stderr: 'err',
    })
  })
})

describe('stopping the usage service', () => {
  it('settles only once a CLI ignoring SIGTERM was SIGKILLed and its scratch folder and project folder are gone', { timeout: 10_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-test-stubborn-'))
    try {
      const pidFile = join(dir, 'pid')
      const cwdFile = join(dir, 'cwd')
      // A Claude that makes its project folder for the scratch folder, as the real one does, then ignores SIGTERM.
      const script = join(dir, 'claude')
      writeFileSync(
        script,
        [
          '#!/bin/sh',
          "trap '' TERM",
          `mkdir -p "${projects}/$(pwd -P | sed 's/[^A-Za-z0-9]/-/g')/memory"`,
          `pwd > '${cwdFile}'`,
          `echo $$ > '${pidFile}'`,
          'exec /bin/sleep 30',
        ].join('\n') + '\n',
        { mode: 0o755 },
      )
      const service = createUsageService({
        visible: () => ['claude'],
        fetchers: {
          claude: (signal) => fetchClaudeUsage(signal, runCli, found(script)),
          codex: async () => failed('none'),
          gemini: async () => failed('none'),
        },
        onChange: () => {},
      })
      service.start()
      const pid = await pidIn(pidFile)
      const cwd = readFileSync(cwdFile, 'utf8').trim()
      expect(readdirSync(projects)).toHaveLength(1)
      const started = Date.now()
      await service.stop()
      expect(Date.now() - started).toBeGreaterThanOrEqual(KILL_GRACE_MS - 50)
      expect(alive(pid)).toBe(false)
      expect(existsSync(cwd)).toBe(false)
      expect(readdirSync(projects)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
