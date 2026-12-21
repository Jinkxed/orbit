/**
 * A shift item's check (docs/superpowers/specs/2026-12-10-shifts-simplify-design.md, "How an item runs"): the command
 * line the user gave, run by Orbit as a plain process in the item's workspace once its session's turn ends. It waits on
 * the process, never a clock (AGENTS.md): a check runs as long as it runs, and only Stop (its signal) ends it early.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { errorMessage } from '../../shared/errors'
import type { ShiftCheckResult } from '../../shared/shifts'
import { type Ran, readToEnd, type ShellChild, signalGroup, spawnLoginShell, type SpawnShell } from '../shell'

/** How much of a failure's end its detail keeps (the brief shows it). */
const DETAIL_CHARS = 2_000
/** How long a stopped check has to end on SIGTERM before its processes are killed outright. */
const FORCE_KILL_MS = 3_000
/** How often a Stop's grace looks whether what the check ran has ended, once its output has closed. */
const GRACE_POLL_MS = 100

export interface CheckResult {
  result: ShiftCheckResult
  exitCode: number | null
  /** The tail of a failure's output (or how it ended), why it could not run, or 'Stopped'; null when it passed. */
  detail: string | null
}

const STOPPED: CheckResult = { result: 'failed', exitCode: null, detail: 'Stopped' }
const unavailable = (err: unknown): CheckResult => ({ result: 'unavailable', exitCode: null, detail: `The check could not run: ${errorMessage(err)}` })

/** The last DETAIL_CHARS of `text`, trimmed; null when there is nothing. */
const tailOf = (text: string): string | null => text.trim().slice(-DETAIL_CHARS).trim() || null

/** Whether any process of the check's group is left. */
function groupLeft(child: ShellChild): boolean {
  if (!child.pid) return false
  try {
    process.kill(-child.pid, 0)
    return true
  } catch {
    return false
  }
}

/** Resolves once nothing of the check's group is left, or `over` aborts (its grace is over, or Orbit quits). */
async function groupGone(child: ShellChild, over: AbortSignal): Promise<void> {
  while (!over.aborted && groupLeft(child)) await sleep(GRACE_POLL_MS, undefined, { signal: over }).catch(() => {})
}

/**
 * Runs `command` in `cwd` as a session's `!` command runs (spawnLoginShell: the user's login shell with the terminal's
 * environment, its own process group, no input), reading both streams in the order they came, bounded and stripped of
 * escape sequences (readToEnd), into `logPath`. Exit 0 passes, any other exit or a signal fails, and a process that
 * cannot start at all (its folder gone) is unavailable. An abort of `signal` sends its process group SIGTERM, then
 * SIGKILL `graceMs` (FORCE_KILL_MS; tests lengthen it) later if any of it still runs, its output closed or not, and
 * resolves failed with 'Stopped'. An abort of `quit` (Orbit's quit)
 * kills the group at once, also during that wait, since the timer that would end it goes with Orbit. Once its shell
 * exits, whatever it left in its group is killed, so a server it started neither runs on overnight nor holds its output
 * open and the check with it; during a Stop's wait, only once that wait is over, since the shell dies on SIGTERM at once
 * while what it ran (a test runner) may still be cleaning up. Never rejects.
 */
export async function runCheck(input: {
  command: string
  cwd: string
  logPath: string
  signal: AbortSignal
  quit?: AbortSignal
  spawnShell?: SpawnShell
  graceMs?: number
}): Promise<CheckResult> {
  const { command, cwd, logPath, signal } = input
  if (signal.aborted) return STOPPED
  let child: ShellChild
  try {
    child = await (input.spawnShell ?? spawnLoginShell)(command, cwd)
  } catch (err) {
    return unavailable(err)
  }
  // readToEnd's own Stop kills at once; a check's gives it FORCE_KILL_MS to clean up on SIGTERM first.
  const kill = new AbortController()
  let forceKill: ReturnType<typeof setTimeout> | null = null
  const quit = (): void => kill.abort()
  const stop = (): void => {
    signalGroup(child, 'SIGTERM')
    forceKill = setTimeout(() => kill.abort(), input.graceMs ?? FORCE_KILL_MS)
    forceKill.unref?.()
  }
  // Stopped while its shell started: it is killed as it starts.
  if (signal.aborted || input.quit?.aborted) kill.abort()
  else signal.addEventListener('abort', stop, { once: true })
  input.quit?.addEventListener('abort', quit, { once: true })
  let endedBy: NodeJS.Signals | null = null
  child.on('close', (_code, sig) => (endedBy = sig))
  // The read ends when the output closes, which a process left in the background would hold open: the shell's exit ends
  // the check, and its leftovers with it, unless a Stop's wait is under way (its timer ends them).
  child.on('exit', () => {
    // A child may have joined the group during the first kill. Sweep again after the shell
    // has stopped forking, including when Quit ended a Stop's grace before this exit.
    if (!forceKill || kill.signal.aborted) signalGroup(child, 'SIGKILL')
  })
  let ran: Ran
  try {
    ran = await readToEnd(child, kill.signal)
  } catch (err) {
    return unavailable(err)
  } finally {
    // A Stop's grace runs its course for what the shell ran though the output closed first (a runner writing to a log).
    if (forceKill) await groupGone(child, kill.signal)
    if (forceKill) clearTimeout(forceKill)
    signal.removeEventListener('abort', stop)
    input.quit?.removeEventListener('abort', quit)
    // Whatever it left in its group goes with it, so nothing it started runs on unseen.
    signalGroup(child, 'SIGKILL')
  }
  // A log that cannot be written leaves the result as it is: the check ran.
  await mkdir(dirname(logPath), { recursive: true })
    .then(() => writeFile(logPath, ran.output))
    .catch(() => {})
  if (signal.aborted) return { ...STOPPED, exitCode: ran.code }
  if (ran.code === 0) return { result: 'passed', exitCode: 0, detail: null }
  const how = ran.code === null ? `It was ended by ${endedBy ?? 'a signal'}` : `It exited with ${ran.code}`
  return { result: 'failed', exitCode: ran.code, detail: tailOf(ran.output) ?? how }
}
