// @vitest-environment node
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { readLines } from '../../../src/main/lines'
import { endLeftovers } from '../../../src/main/shifts/sweep'
import { interpreter } from '../../fixtures/nodeLauncher'
import { alive, killAll, waitUntil } from '../../processes'

// The leftover sweep on real processes. A command a worker left running is a stand-in that leads a process group of its
// own, as every command Codex runs does, and that launchd adopted, as it adopts a command that outlived its app-server:
// perl (Apple's) forks it into its own group and exits. What a stand-in starts in turn is /bin/sleep, an Apple binary,
// so a case waits on one non-Apple start, not two in a row. The roots are tmpdir() paths left unresolved: /var is a link
// to /private/var, which is the path lsof reports for a process working there.

/** Says it is up, then stays. */
const STAY = "process.stdout.write('up\\n')\nsetInterval(() => {}, 1000)\n"
/** Starts a child in its own group and folder (a command's own child), says the child's pid, then stays. */
const LEADER = "import { spawn } from 'node:child_process'\nconst child = spawn('/bin/sleep', ['1000'], { stdio: 'ignore' })\nprocess.stdout.write(`${child.pid}\\n`)\nsetInterval(() => {}, 1000)\n"
/** The same, its child working in SWEEP_CWD: a member of this group working somewhere this process does not. */
const HOLDER =
  "import { spawn } from 'node:child_process'\nconst child = spawn('/bin/sleep', ['1000'], { cwd: process.env.SWEEP_CWD, stdio: 'ignore' })\nprocess.stdout.write(`${child.pid}\\n`)\nsetInterval(() => {}, 1000)\n"
/**
 * A Codex app-server, standing in (its command line runs `codex app-server`): starts a command in SWEEP_CWD as Codex
 * does, the leader of a group of its own, says its pid, then stays. CommonJS, so the file can be named `codex`.
 */
const APP_SERVER =
  "const { spawn } = require('node:child_process')\nconst child = spawn('/bin/sleep', ['1000'], { cwd: process.env.SWEEP_CWD, detached: true, stdio: 'ignore' })\nprocess.stdout.write(`${child.pid}\\n`)\nsetInterval(() => {}, 1000)\n"
/** Forks its arguments into a process group of their own, says the fork's pid and exits, so launchd adopts the fork. */
const ADOPT = '$| = 1; defined(my $pid = fork) or die "fork: $!"; if ($pid) { print "$pid\\n"; exit 0 } setpgrp(0, 0) or die "setpgrp: $!"; exec @ARGV or die "exec: $!"'

/** The stand-ins' scripts, in a folder of their own so their command lines never name a swept folder. */
let scripts: string
let root: string
let elsewhere: string
/** Every process a case started, ended when it ends. */
const pids: number[] = []

beforeAll(() => {
  scripts = mkdtempSync(join(tmpdir(), 'orbit-sweep-scripts-'))
  writeFileSync(join(scripts, 'stay.mjs'), STAY)
  writeFileSync(join(scripts, 'leader.mjs'), LEADER)
  writeFileSync(join(scripts, 'holder.mjs'), HOLDER)
  writeFileSync(join(scripts, 'codex'), APP_SERVER)
})
afterAll(() => rmSync(scripts, { recursive: true, force: true }))

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-sweep-root-'))
  elsewhere = mkdtempSync(join(tmpdir(), 'orbit-sweep-elsewhere-'))
})
afterEach(async () => {
  await killAll(pids.splice(0))
  rmSync(root, { recursive: true, force: true })
  rmSync(elsewhere, { recursive: true, force: true })
})

/** A process's parent, as ps lists it. */
const ppidOf = (pid: number) => Number(execFileSync('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim())

/**
 * Starts `script` in `cwd` as a command a worker left running: the leader of a group of its own, adopted by launchd.
 * Resolves once it has written its first line and its parent is launchd, with its pid and that line.
 */
async function startAdopted(script: string, cwd: string, args: string[] = [], env: Record<string, string> = {}): Promise<{ pid: number; firstLine: string }> {
  const perl = spawn('/usr/bin/perl', ['-e', ADOPT, interpreter(), join(scripts, script), ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } })
  // Shown as it comes, but for the line Electron's startup writes once its parent is launchd (task_name_for_pid on it
  // fails): noise, not the stand-in's.
  readLines(perl.stderr!, (line) => void (line.includes('codesign_util') || console.error(line)))
  // perl's line (the fork's pid), then the stand-in's own.
  const lines: string[] = []
  let closed!: (why: string) => void
  // The pipe closes once its last writer, the stand-in, has gone: a wait on it then fails at once.
  const gone = new Promise<string>((done) => (closed = done))
  readLines(
    perl.stdout!,
    (line) => {
      if (!lines.length) pids.push(Number(line))
      lines.push(line)
    },
    () => closed('its output closed'),
  )
  await waitUntil(() => expect(lines.length).toBeGreaterThan(1), gone)
  const pid = Number(lines[0])
  await waitUntil(() => expect(ppidOf(pid)).toBe(1), gone)
  return { pid, firstLine: lines[1]! }
}

/**
 * Starts `script` in `cwd` as the engineer's own process there: Orbit's terminal on a worker's thread, say (node-pty
 * starts its shell in a session and group of its own), a child of the process that started it, which still runs.
 */
function startOwned(script: string, cwd: string, args: string[] = []) {
  const child = spawn(interpreter(), [join(scripts, script), ...args], { cwd, detached: true, stdio: ['ignore', 'pipe', 'inherit'] })
  pids.push(child.pid!)
  const lines: string[] = []
  readLines(child.stdout!, (l) => lines.push(l))
  const exited = new Promise((done) => child.once('exit', (code, signal) => done(code ?? signal)))
  return {
    pid: child.pid!,
    async firstLine(): Promise<string> {
      await waitUntil(() => expect(lines).not.toEqual([]), exited)
      return lines[0]!
    },
  }
}

/** A process's command line as ps lists it, the form a sweep reports. */
const commandOf = (pid: number) => execFileSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).replace(/\n$/, '')

const gone = (...list: number[]) => waitUntil(() => expect(list.filter(alive)).toEqual([]))

describe('endLeftovers', () => {
  it('ends a group whose leader works in the root, its child with it, and names the leader', async () => {
    const leader = await startAdopted('leader.mjs', root, ['leader-mark'])
    const child = Number(leader.firstLine)
    pids.push(child)
    const command = commandOf(leader.pid)
    expect(command).toContain('leader-mark')
    expect(await endLeftovers(root, null)).toEqual({ ended: [command], left: [] })
    await gone(leader.pid, child)
  })

  it('leaves a process working in the root in a group it does not lead, and reports it', async () => {
    const holder = await startAdopted('holder.mjs', elsewhere, [], { SWEEP_CWD: root })
    const member = Number(holder.firstLine)
    pids.push(member)
    const command = commandOf(member)
    expect(command).toBe('/bin/sleep 1000')
    expect(await endLeftovers(root, null)).toEqual({ ended: [], left: [command] })
    expect(alive(member)).toBe(true)
    expect(alive(holder.pid)).toBe(true)
  })

  it('leaves a process whose whole command line is spared, and ends one that only holds a spared command line', async () => {
    const spared = await startAdopted('stay.mjs', root, ['orbit-spare-needle'])
    const command = commandOf(spared.pid)
    expect(await endLeftovers(root, null, [command])).toEqual({ ended: [], left: [] })
    expect(alive(spared.pid)).toBe(true)
    // A part of its command line spares nothing: a command that only names a spared program is ended.
    expect(await endLeftovers(root, null, ['orbit-spare-needle'])).toEqual({ ended: [command], left: [] })
    await gone(spared.pid)
  })

  it('leaves a process working outside the root, while ending one inside it', async () => {
    const [outside, inside] = await Promise.all([startAdopted('stay.mjs', elsewhere, ['outside-mark']), startAdopted('stay.mjs', root, ['inside-mark'])])
    const command = commandOf(inside.pid)
    expect(command).toContain('inside-mark')
    expect(await endLeftovers(root, null)).toEqual({ ended: [command], left: [] })
    await gone(inside.pid)
    expect(alive(outside.pid)).toBe(true)
  })

  it('ends a group whose leader names the root or the scratch folder on its command line, wherever it works', async () => {
    const scratch = mkdtempSync('/tmp/orbit-sweep-scratch-')
    try {
      const [namesRoot, namesScratch, unnamed] = await Promise.all([
        startAdopted('stay.mjs', elsewhere, [join(root, 'out.log')]),
        startAdopted('stay.mjs', elsewhere, [join(scratch, 'cache')]),
        startAdopted('stay.mjs', elsewhere, ['unnamed-mark']),
      ])
      const commands = [commandOf(namesRoot.pid), commandOf(namesScratch.pid)].sort()
      const swept = await endLeftovers(root, scratch)
      expect({ ended: [...swept.ended].sort(), left: swept.left }).toEqual({ ended: commands, left: [] })
      await gone(namesRoot.pid, namesScratch.pid)
      expect(alive(unnamed.pid)).toBe(true)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  it('ends a group whose leader works in the scratch folder, naming neither path on its command line', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'orbit-sweep-scratch-'))
    try {
      const leader = await startAdopted('stay.mjs', scratch, ['scratch-cwd-mark'])
      const command = commandOf(leader.pid)
      expect(command).not.toContain(scratch)
      expect(await endLeftovers(root, scratch)).toEqual({ ended: [command], left: [] })
      await gone(leader.pid)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  it('ends a group a Codex app-server started in the root while that server still runs', async () => {
    const server = spawn(interpreter(), [join(scripts, 'codex'), 'app-server'], { cwd: elsewhere, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, SWEEP_CWD: root } })
    pids.push(server.pid!)
    const lines: string[] = []
    readLines(server.stdout!, (l) => lines.push(l))
    const exited = new Promise((done) => server.once('exit', (code, signal) => done(code ?? signal)))
    await waitUntil(() => expect(lines).not.toEqual([]), exited)
    const command = Number(lines[0])
    pids.push(command)
    expect(ppidOf(command)).toBe(server.pid)
    expect(commandOf(server.pid!)).toMatch(/\/codex app-server$/)
    expect(await endLeftovers(root, null)).toEqual({ ended: ['/bin/sleep 1000'], left: [] })
    await gone(command)
    expect(alive(server.pid!)).toBe(true)
  })

  it("leaves the engineer's own process working in the root (a terminal's shell), reports it, and still ends the worker's", async () => {
    const shell = startOwned('stay.mjs', root, ['terminal-mark'])
    const [, leftover] = await Promise.all([shell.firstLine(), startAdopted('stay.mjs', root, ['worker-mark'])])
    const shellCommand = commandOf(shell.pid)
    const leftoverCommand = commandOf(leftover.pid)
    expect(shellCommand).toContain('terminal-mark')
    // It leads a group of its own, as the leftover does: only who started it tells them apart.
    expect(Number(execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(shell.pid)], { encoding: 'utf8' }).trim())).toBe(shell.pid)
    expect(ppidOf(shell.pid)).toBe(process.pid)
    expect(await endLeftovers(root, null)).toEqual({ ended: [leftoverCommand], left: [shellCommand] })
    await gone(leftover.pid)
    expect(alive(shell.pid)).toBe(true)
  })
})
