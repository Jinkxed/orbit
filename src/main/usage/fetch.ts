import { type ChildProcess, spawn } from 'node:child_process'
import { errorMessage } from '../../shared/errors'
import { firstLine } from '../../shared/text'
import { removeScratchProject } from '../housekeeping/claude'
import { KILL_GRACE_MS, scratchFolder, stopper } from '../housekeeping/types'
import { parseJsonObject } from '../jsonl'
import { claudeChildEnv, resolveClaudeBin } from '../providers/claude/binary'
import type { RateLimitSnapshot } from '../providers/codex/protocol/v2/RateLimitSnapshot'
import { collectStderr, retryingLookup, withStderr } from '../providers/common'
import { resolveGeminiBin } from '../providers/gemini/binary'
import { waitAtMost } from '../timeout'
import { AGY_NO_LIMITS, failed, parseAgyUsage, parseClaudeUsage, parseCodexRateLimits, type ParsedUsage } from './parse'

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
 * on a non-zero exit. Ordinary calls attach captured output to errors. Framed calls omit account diagnostics from
 * errors. Without `timeoutMs` no clock runs: the call waits on the process (a start can queue behind the Mac's
 * endpoint-security agent for many seconds) until it exits or `signal` stops it.
 */
export type Runner = (
  bin: string,
  args: string[],
  opts: { cwd: string; timeoutMs?: number; env: NodeJS.ProcessEnv; signal?: AbortSignal; request?: string },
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
 * How long, once a CLI exited, its pipes may take to deliver what it printed before the call settles with what came. A
 * grandchild holding them open ends the wait here rather than holding the call in flight for as long as it runs.
 */
export const OUTPUT_DRAIN_MS = 500

const MAX_FRAMED_OUTPUT_BYTES = 256 * 1024
const MAX_FRAME_HEADER_BYTES = 64
const FRAME_SEPARATOR = '\r\n\r\n'

interface FrameCursor {
  offset: number
  invalid: boolean
}

/** The raw JSON body for RPC id 1, allowing other framed messages on the same stream. */
export function framedBody(text: string | Buffer, cursor: FrameCursor = { offset: 0, invalid: false }): string | null {
  const bytes = (typeof text === 'string' ? Buffer.from(text.slice(0, MAX_FRAMED_OUTPUT_BYTES)) : text).subarray(0, MAX_FRAMED_OUTPUT_BYTES)
  while (!cursor.invalid && cursor.offset < bytes.length) {
    const pending = bytes.subarray(cursor.offset, cursor.offset + MAX_FRAME_HEADER_BYTES)
    const separator = pending.indexOf(FRAME_SEPARATOR)
    if (separator === -1) {
      cursor.invalid = pending.length === MAX_FRAME_HEADER_BYTES
      break
    }
    const start = cursor.offset + separator + FRAME_SEPARATOR.length
    const header = /^Content-Length: (\d+)\r\n\r\n$/i.exec(bytes.toString('latin1', cursor.offset, start))
    const end = start + Number(header?.[1])
    if (!Number.isSafeInteger(end) || end > MAX_FRAMED_OUTPUT_BYTES) {
      cursor.invalid = true
      break
    }
    if (end > bytes.length) break
    const body = bytes.toString('utf8', start, end)
    cursor.offset = end
    if (parseJsonObject<{ id?: unknown }>(body)?.id === 1) return body
  }
  return null
}

/**
 * For a framed request, return only the matching JSON body. Ignore unrelated server messages.
 * The real Runner: stdin is /dev/null except for a single framed request to a CLI in server mode. It
 * settles once the process exited and its pipes delivered what it printed (at most OUTPUT_DRAIN_MS later, so a
 * grandchild left holding them never keeps the call in flight; Orbit's ends of them are then released). Past the
 * timeout, or when the signal aborts (one stop signal, AbortSignal.any), it is stopped (SIGTERM, then SIGKILL; stopper)
 * and the call rejects once it has exited (at most STOP_WAIT_MS later), its pipes released, so whatever runs after the
 * call (its scratch folder's removal) never races it. A signal already aborted starts nothing.
 */
export const runCli: Runner = (bin, args, { cwd, timeoutMs, env, signal, request }) => {
  if (signal?.aborted) return Promise.reject(new RunError(`${bin} was stopped`, 'ABORTED'))
  const child = request ? spawn(bin, args, { cwd, env }) : spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  // Exit, not close: a grandchild holding the pipes open would hold close back after the CLI itself is gone.
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
    child.once('error', () => resolve())
  })
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  const stop = stopper(child, exited)
  let stdout = ''
  let reply: string | null = null
  let framedBytes = 0
  const framedOutput = request ? Buffer.allocUnsafe(MAX_FRAMED_OUTPUT_BYTES) : null
  if (request && framedOutput) {
    // A CLI without server support may exit before reading the request. Its exit handles the error.
    child.stdin?.on('error', () => {})
    child.stdin?.write(request)
    const cursor = { offset: 0, invalid: false }
    child.stdout.on('data', (chunk: Buffer) => {
      if (reply !== null || cursor.invalid || framedBytes === framedOutput.length) return
      framedBytes += chunk.copy(framedOutput, framedBytes)
      // Keep stdin open for the asynchronous lookup, even after receiving complete notifications.
      reply = framedBody(framedOutput.subarray(0, framedBytes), cursor)
      if (reply !== null || cursor.invalid || framedBytes === framedOutput.length) child.stdin?.end()
    })
    // Account RPC diagnostics may contain private information. Drain the pipe without retaining them.
    child.stderr.resume()
  } else {
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
  }
  const stderr = framedOutput ? [] : collectStderr(child.stderr)
  const stopSignal = AbortSignal.any([...(timeoutMs === undefined ? [] : [AbortSignal.timeout(timeoutMs)]), ...(signal ? [signal] : [])])
  return new Promise<string>((resolve, reject) => {
    const onStop = () => {
      const timedOut = (stopSignal.reason as Error | undefined)?.name === 'TimeoutError'
      const error = timedOut ? new RunError(`${bin} ran past ${timeoutMs} ms`, 'ETIMEDOUT', stdout, stderr.join('\n')) : new RunError(`${bin} was stopped`, 'ABORTED')
      stop()
      void waitAtMost(exited, STOP_WAIT_MS).then(() => {
        release(child)
        reject(error)
      })
    }
    stopSignal.addEventListener('abort', onStop, { once: true })
    // Once stopped, how the process then ends is not the call's outcome: the stop's error is.
    child.on('error', (err: NodeJS.ErrnoException) => {
      stopSignal.removeEventListener('abort', onStop)
      if (!stopSignal.aborted) reject(err.code === 'ENOENT' ? new RunError(`${bin} not found`, 'ENOENT') : err)
    })
    child.once('exit', (code) => {
      stopSignal.removeEventListener('abort', onStop)
      if (stopSignal.aborted) return
      void waitAtMost(closed, OUTPUT_DRAIN_MS).then((drained) => {
        if (!drained) release(child)
        if (code === 0) resolve(reply ?? stdout)
        else reject(new RunError(withStderr(`${bin} exited with ${code ?? 'a signal'}`, stderr), 'EXIT', stdout, stderr.join('\n')))
      })
    })
  })
}

/**
 * Lets go of a CLI's pipes that a grandchild may still hold, once the drain wait is over or the stopped CLI exited: their
 * readers are removed and Orbit's ends destroyed, so no descriptor or reader outlives the call.
 */
function release(child: ChildProcess): void {
  for (const stream of [child.stdout, child.stderr]) {
    stream?.removeAllListeners('data').removeAllListeners('end')
    stream?.destroy()
  }
}

/** A CLI's binary, looked up once and shared, and looked up again after a failed lookup or call (retryingLookup). */
export type BinLookup = ReturnType<typeof retryingLookup<string>>

/** Shared by the usage and model reads, so a failed call by either looks the binary up again for both. */
export const claudeBin: BinLookup = retryingLookup(() => resolveClaudeBin(claudeChildEnv()))
export const agyBin: BinLookup = retryingLookup(() => resolveGeminiBin())

/** A CLI call runInScratch makes. */
export interface CliCall {
  /** The CLI as a sentence's subject: "Claude Code", "The Antigravity CLI (agy)". */
  name: string
  bin: BinLookup
  args: string[]
  env: NodeJS.ProcessEnv
  /**
   * How long the call may run before it is stopped and reported as not answering. Without it no clock runs: the call
   * waits on the process until it exits or the signal stops it (the model reads).
   */
  timeoutMs?: number
  /** Removes what the CLI left for the scratch folder `cwd` outside it, once the call ended and the folder is gone. */
  cleanup?: (cwd: string) => Promise<void>
}

/** A CLI call that ran and failed (a non-zero exit, say): what it printed, and stderr's first line as why. */
export class CliCallFailed extends Error {
  constructor(
    message: string,
    readonly stdout: string,
    readonly why: string | null,
    readonly stderr = '',
  ) {
    super(message)
  }
}

/**
 * Runs `cli` once in a fresh scratch folder, removed afterwards whatever happens (with what the CLI left for it, its
 * cleanup), and resolves with its stdout. Rejects with the sentence to show: not installed, did not answer within its
 * timeoutMs, stopped before it answered (`signal`), or, as a CliCallFailed, `<name> could not <doing>: <why>`
 * (stderr's first line, else the error's own message). A failed run looks the binary up again next time.
 */
export async function runInScratch(cli: CliCall, doing: string, run: Runner, signal?: AbortSignal): Promise<string> {
  const notInstalled = `${cli.name} is not installed or not on PATH.`
  let bin: string
  try {
    bin = await cli.bin.get()
  } catch {
    throw new Error(notInstalled)
  }
  const folder = scratchFolder()
  try {
    return await run(bin, cli.args, { cwd: folder.path, timeoutMs: cli.timeoutMs, env: cli.env, signal })
  } catch (err) {
    cli.bin.reset()
    const { code, stdout, stderr } = err as Partial<RunError>
    if (code === 'ENOENT') throw new Error(notInstalled)
    if (code === 'ETIMEDOUT') throw new Error(`${cli.name} did not answer within ${(cli.timeoutMs ?? 0) / 1000} seconds.`)
    if (code === 'ABORTED') throw new Error(`${cli.name} was stopped before it answered.`)
    const why = stderr ? firstLine(stderr) : null
    throw new CliCallFailed(`${cli.name} could not ${doing}: ${why ?? errorMessage(err)}`, stdout ?? '', why, stderr)
  } finally {
    folder.remove()
    await cli.cleanup?.(folder.path)
  }
}

/**
 * One usage call (runInScratch, bounded by USAGE_TIMEOUT_MS), its stdout parsed; a failure is a reading of the error
 * saying why. A failing run that
 * still printed is read for what it printed: a report there is kept, and so is the verdict on what is not one when
 * stderr is empty (agy reports its own failure in its JSON). A failure whose stderr (any line of it) matches
 * `noLimits` is no failure: the sign-in is unavailable for its reason.
 */
async function fetchCliUsage(
  cli: Omit<CliCall, 'timeoutMs'> & { parse: (stdout: string) => ParsedUsage; noLimits?: { match: RegExp; reason: string } },
  run: Runner,
  signal?: AbortSignal,
): Promise<ParsedUsage> {
  try {
    return cli.parse(await runInScratch({ ...cli, timeoutMs: USAGE_TIMEOUT_MS }, 'report usage', run, signal))
  } catch (err) {
    if (err instanceof CliCallFailed && cli.noLimits?.match.test(err.stderr)) return failed(cli.noLimits.reason, 'unavailable')
    if (err instanceof CliCallFailed && err.stdout.trim()) {
      const parsed = cli.parse(err.stdout)
      if (parsed.state === 'ok' || err.why === null) return parsed
    }
    return failed(errorMessage(err))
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
  return fetchCliUsage(
    { name: 'The Antigravity CLI (agy)', bin, args: AGY_USAGE_ARGS, env: process.env, parse: parseAgyUsage, noLimits: AGY_NO_LIMITS },
    run,
    signal,
  )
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
