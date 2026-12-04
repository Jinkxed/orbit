import { spawn } from 'node:child_process'
import { errorMessage } from '../../shared/errors'
import { removeScratchProject } from '../housekeeping/claude'
import { KILL_GRACE_MS, scratchFolder, stopper } from '../housekeeping/types'
import { claudeChildEnv, resolveClaudeBin } from '../providers/claude/binary'
import type { RateLimitSnapshot } from '../providers/codex/protocol/v2/RateLimitSnapshot'
import { collectStderr, retryingLookup, withStderr } from '../providers/common'
import { resolveGeminiBin } from '../providers/gemini/binary'
import { waitAtMost } from '../timeout'
import { failed, parseAgyUsage, parseClaudeUsage, parseCodexRateLimits, type ParsedUsage } from './parse'

/** How long a usage call may take before Orbit stops it and reports it did not answer. */
export const USAGE_TIMEOUT_MS = 30_000

/**
 * Claude's own `/usage` command, printed as a stream: it runs no model turn, writes no transcript, and loads no
 * settings file (no hooks, no project config). The last entry is an empty string, its own argv entry.
 */
export const CLAUDE_USAGE_ARGS = ['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--setting-sources', '']

/** The Antigravity CLI's usage report, as JSON. */
export const AGY_USAGE_ARGS = ['usage', '--json']

/**
 * Runs a CLI to completion and resolves with its stdout. Rejects with a RunError: `ENOENT` when the binary does not
 * exist, `ETIMEDOUT` when it ran past `timeoutMs` and `ABORTED` when `signal` aborted (either way it is stopped), `EXIT`
 * on a non-zero exit, carrying what it printed. Without `timeoutMs` no clock runs: the call waits on the process (a
 * start can queue behind the Mac's endpoint-security agent for many seconds) until it exits or `signal` stops it.
 */
export type Runner = (
  bin: string,
  args: string[],
  opts: { cwd: string; timeoutMs?: number; env: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<string>

/** Why a Runner call failed; `stdout` and `stderr` hold what the process printed before it ended (stderr's last lines). */
export class RunError extends Error {
  constructor(
    message: string,
    readonly code: 'ENOENT' | 'ETIMEDOUT' | 'ABORTED' | 'EXIT',
    readonly stdout = '',
    readonly stderr = '',
  ) {
    super(message)
  }
}

/** How long a stopped CLI may take to exit: its SIGKILL comes KILL_GRACE_MS after the SIGTERM, then a little slack. */
export const STOP_WAIT_MS = KILL_GRACE_MS + 1_000

/**
 * The real Runner: the process gets no stdin (/dev/null), so a CLI that would read a prompt from it ends at once. Past
 * the timeout, or when the signal aborts (one stop signal, AbortSignal.any), it is stopped (SIGTERM, then SIGKILL;
 * stopper) and the call rejects once it has exited (at most STOP_WAIT_MS later), so whatever runs after the call (its
 * scratch folder's removal) never races it. A signal already aborted starts nothing.
 */
export const runCli: Runner = (bin, args, { cwd, timeoutMs, env, signal }) => {
  if (signal?.aborted) return Promise.reject(new RunError(`${bin} was stopped`, 'ABORTED'))
  const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const stop = stopper(child)
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
  const stderr = collectStderr(child.stderr)
  // Exit, not close: a grandchild holding the pipes open would hold close back after the CLI itself is gone.
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
    child.once('error', () => resolve())
  })
  const stopSignal = AbortSignal.any([...(timeoutMs === undefined ? [] : [AbortSignal.timeout(timeoutMs)]), ...(signal ? [signal] : [])])
  return new Promise<string>((resolve, reject) => {
    const onStop = () => {
      const timedOut = (stopSignal.reason as Error | undefined)?.name === 'TimeoutError'
      const error = timedOut ? new RunError(`${bin} ran past ${timeoutMs} ms`, 'ETIMEDOUT', stdout, stderr.join('\n')) : new RunError(`${bin} was stopped`, 'ABORTED')
      stop()
      void waitAtMost(exited, STOP_WAIT_MS).then(() => reject(error))
    }
    stopSignal.addEventListener('abort', onStop, { once: true })
    // Once stopped, how the process then ends is not the call's outcome: the stop's error is.
    child.on('error', (err: NodeJS.ErrnoException) => {
      stopSignal.removeEventListener('abort', onStop)
      if (!stopSignal.aborted) reject(err.code === 'ENOENT' ? new RunError(`${bin} not found`, 'ENOENT') : err)
    })
    child.on('close', (code) => {
      stopSignal.removeEventListener('abort', onStop)
      if (stopSignal.aborted) return
      if (code === 0) resolve(stdout)
      else reject(new RunError(withStderr(`${bin} exited with ${code ?? 'a signal'}`, stderr), 'EXIT', stdout, stderr.join('\n')))
    })
  })
}

/** A CLI's binary, looked up once and shared, and looked up again after a failed lookup or call (retryingLookup). */
export type BinLookup = ReturnType<typeof retryingLookup<string>>

const claudeBin: BinLookup = retryingLookup(() => resolveClaudeBin(claudeChildEnv()))
const agyBin: BinLookup = retryingLookup(() => resolveGeminiBin())

/** The first line of `text` with anything on it, trimmed; null when none has. */
export const firstLine = (text: string): string | null => text.split('\n').map((l) => l.trim()).find(Boolean) ?? null

interface CliUsage {
  /** The CLI as a sentence's subject: "Claude Code", "The Antigravity CLI (agy)". */
  name: string
  bin: BinLookup
  args: string[]
  env: NodeJS.ProcessEnv
  parse: (stdout: string) => ParsedUsage
  /** Removes what the CLI left for the scratch folder `cwd` outside it, once the call ended and the folder is gone. */
  cleanup?: (cwd: string) => Promise<void>
}

/**
 * One usage call in a fresh scratch folder, removed afterwards whatever happens (with what the CLI left for it, its
 * cleanup). A missing binary or a run past the timeout is an error saying so. A failing run that still printed is read
 * for what it printed: a report there is kept, and so is the verdict on what is not one when stderr is empty (agy reports
 * its own failure in its JSON); otherwise stderr's first line is the reason. A failed run looks the binary up again next
 * time.
 */
async function fetchCliUsage(cli: CliUsage, run: Runner, signal?: AbortSignal): Promise<ParsedUsage> {
  const notInstalled = `${cli.name} is not installed or not on PATH.`
  let bin: string
  try {
    bin = await cli.bin.get()
  } catch {
    return failed(notInstalled)
  }
  const folder = scratchFolder()
  try {
    return cli.parse(await run(bin, cli.args, { cwd: folder.path, timeoutMs: USAGE_TIMEOUT_MS, env: cli.env, signal }))
  } catch (err) {
    cli.bin.reset()
    const { code, stdout, stderr } = err as Partial<RunError>
    if (code === 'ENOENT') return failed(notInstalled)
    if (code === 'ETIMEDOUT') return failed(`${cli.name} did not answer within ${USAGE_TIMEOUT_MS / 1000} seconds.`)
    if (code === 'ABORTED') return failed(`${cli.name} was stopped before it answered.`)
    const why = stderr ? firstLine(stderr) : null
    if (stdout?.trim()) {
      const parsed = cli.parse(stdout)
      if (parsed.state === 'ok' || why === null) return parsed
    }
    return failed(`${cli.name} could not report usage: ${why ?? errorMessage(err)}`)
  } finally {
    folder.remove()
    await cli.cleanup?.(folder.path)
  }
}

/**
 * Claude's usage from its `/usage` command, run as its own session (no ties Orbit inherited from a parent). The
 * project folder the CLI makes for the scratch folder goes with it (removeScratchProject). `signal` stops the run.
 */
export function fetchClaudeUsage(signal?: AbortSignal, run: Runner = runCli, bin: BinLookup = claudeBin): Promise<ParsedUsage> {
  return fetchCliUsage(
    { name: 'Claude Code', bin, args: CLAUDE_USAGE_ARGS, env: claudeChildEnv(), parse: parseClaudeUsage, cleanup: (cwd) => removeScratchProject(cwd) },
    run,
    signal,
  )
}

/** Gemini's usage from `agy usage --json`; `signal` stops the run. */
export function fetchAgyUsage(signal?: AbortSignal, run: Runner = runCli, bin: BinLookup = agyBin): Promise<ParsedUsage> {
  return fetchCliUsage({ name: 'The Antigravity CLI (agy)', bin, args: AGY_USAGE_ARGS, env: process.env, parse: parseAgyUsage }, run, signal)
}

/** What fetchCodexUsage needs of the Codex adapter. */
export interface CodexRateLimitReader {
  /** Rejects once `signal` aborts. */
  readRateLimits(signal?: AbortSignal): Promise<RateLimitSnapshot>
}

/**
 * Codex's usage through Orbit's app-server connection; a failed read (signed out, no codex) is an error with its reason.
 * `signal` ends the call: the read is a request on that connection, dropped when it aborts, with no process or folder of
 * its own to wait for.
 */
export async function fetchCodexUsage(codex: CodexRateLimitReader, signal?: AbortSignal): Promise<ParsedUsage> {
  try {
    return parseCodexRateLimits(await codex.readRateLimits(signal))
  } catch (err) {
    return failed(signal?.aborted ? 'Codex was stopped before it answered.' : errorMessage(err))
  }
}
