import { execFile } from 'node:child_process'
import { accessSync, closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { lineSplitter } from '../lines'
import { isMissing } from '../fsErrors'
import type { Readable, Writable } from 'node:stream'
import type { ReportedCommand } from '../../shared/commands'
import { isRecord } from '../../shared/guards'
import type { NormalizedEvent } from './types'

/** The slice of a child process an adapter uses; tests supply a fake. */
export interface ChildLike {
  stdin: Writable
  stdout: Readable
  stderr: Readable
  on(event: 'spawn', cb: () => void): this
  /** 'close' fires after the process exited and its stdio streams closed. */
  on(event: 'close', cb: (code: number | null, signal: NodeJS.Signals | null) => void): this
  /** 'exit' fires when the process ended, before 'close'; a grandchild holding its stdio can hold 'close' back. */
  on(event: 'exit', cb: (code: number | null, signal: NodeJS.Signals | null) => void): this
  on(event: 'error', cb: (err: Error) => void): this
  kill(signal?: NodeJS.Signals): boolean
  /** The process id, when it started. */
  readonly pid?: number | undefined
}

/** How many stderr lines a failure message carries. */
export const STDERR_TAIL = 20
/** At most one heartbeat per run in this window. */
export const HEARTBEAT_MS = 1000

/**
 * Keeps the last `max` non-blank lines of a stream, live: the returned array fills as the stream writes. A final
 * line without a newline is kept once the stream ends. The tail, including separators, fits in TAIL_MAX_BYTES.
 */
export function collectStderr(stream: Readable, max = STDERR_TAIL): string[] {
  const tail: string[] = []
  let bytes = 0
  const split = lineSplitter((line) => {
    bytes += Buffer.byteLength(line) + (tail.length ? 1 : 0)
    tail.push(line)
    while (tail.length && (tail.length > max || bytes > TAIL_MAX_BYTES)) {
      bytes -= Buffer.byteLength(tail.shift()!) + (tail.length ? 1 : 0)
    }
  }, TAIL_MAX_BYTES)
  stream.on('data', split)
  stream.once('end', split.flush)
  return tail
}

/** The most of a file readLastLines reads, from its end: a tail is for a failure message, however big the log grew. */
export const TAIL_MAX_BYTES = 64 * 1024
const TAIL_CHUNK_BYTES = 8 * 1024

/**
 * The last `max` non-blank lines of the file at `path` that `keep` accepts (every one, without it), of what it holds
 * from byte `from` on (a process's log, for a failure message): none when the file is now shorter than `from` (cut
 * since), as what it holds now is not what came after `from`. Read backward in chunks until it has them, holding no
 * more than a chunk and the lines kept, and never more than `maxBytes` from the end: a line cut at that bound is left
 * out. None when the file is missing.
 */
export function readLastLines(path: string, max = STDERR_TAIL, from = 0, maxBytes = TAIL_MAX_BYTES, keep?: (line: string) => boolean): string[] {
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch (err) {
    if (isMissing(err)) return []
    throw err
  }
  try {
    const end = fstatSync(fd).size
    const floor = Math.max(from, end - maxBytes)
    // Newest first.
    const lines: string[] = []
    let start = end
    // The bytes from `start` to the first newline after it: a line that may begin before `start`.
    let head = Buffer.alloc(0)
    while (start > floor && lines.length < max) {
      const next = Math.max(floor, start - TAIL_CHUNK_BYTES)
      const chunk = Buffer.alloc(start - next)
      readSync(fd, chunk, 0, chunk.length, next)
      start = next
      const buf = Buffer.concat([chunk, head])
      // The first line is whole once the read began at `from` or at a newline; at the byte bound, a cut one is dropped.
      const whole = start === from || (start === floor && isLineStart(fd, start))
      const cut = whole ? -1 : buf.indexOf(0x0a)
      if (!whole && cut === -1) {
        head = buf
        continue
      }
      if (!whole) head = buf.subarray(0, cut)
      const parts = buf.subarray(cut + 1).toString('utf8').split('\n')
      for (let i = parts.length - 1; i >= 0 && lines.length < max; i--) {
        const line = parts[i]!
        if (line.trim() && (!keep || keep(line))) lines.push(line)
      }
    }
    return lines.reverse()
  } finally {
    closeSync(fd)
  }
}

/** Whether byte `at` of the file begins a line (the byte before it is a newline). */
function isLineStart(fd: number, at: number): boolean {
  const before = Buffer.alloc(1)
  readSync(fd, before, 0, 1, at - 1)
  return before[0] === 0x0a
}

/** A failure reason with the stderr tail appended, when there is one. */
export function withStderr(reason: string, lines: string[]): string {
  return lines.length ? `${reason}. Last stderr:\n${lines.join('\n')}` : reason
}

type Listener = (runId: string, e: NormalizedEvent) => void

/** An adapter's event listeners, plus a heartbeat throttled per run. */
export class EventHub {
  private listeners = new Set<Listener>()
  private lastHeartbeat = new Map<string, number>()

  onEvent(cb: Listener): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  emit(runId: string, e: NormalizedEvent): void {
    for (const cb of [...this.listeners]) cb(runId, e)
  }

  /** Emits a heartbeat for the run unless one went out within HEARTBEAT_MS. */
  heartbeat(runId: string): void {
    const now = Date.now()
    if (now - (this.lastHeartbeat.get(runId) ?? 0) < HEARTBEAT_MS) return
    this.lastHeartbeat.set(runId, now)
    this.emit(runId, { type: 'heartbeat' })
  }

  /** Drops the heartbeat clock of one run, or of every run. */
  forget(runId?: string): void {
    if (runId === undefined) this.lastHeartbeat.clear()
    else this.lastHeartbeat.delete(runId)
  }
}

/** Whether `path` is a regular file (after symlinks) this process can execute; a folder is not, whatever its mode. */
export function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Where `command` is on `path` (Orbit's own PATH by default, which the launch made the terminal's: adoptTerminalEnv
 * in ../shell): the first absolute folder holding an executable regular file of that name. Aliases and shell
 * functions are not on any PATH, so they never match. Null when none does.
 */
export function findOnPath(command: string, path = process.env['PATH'] ?? ''): string | null {
  for (const dir of path.split(delimiter)) {
    if (!isAbsolute(dir)) continue
    const candidate = join(dir, command)
    if (isExecutable(candidate)) return candidate
  }
  return null
}

/** The PATH a CLI started with `env` over Orbit's own environment runs with: `env`'s, else Orbit's. */
export const childPath = (env: NodeJS.ProcessEnv): string => env['PATH'] ?? process.env['PATH'] ?? ''

/** Checks explicitly required executables without starting them or invoking a shell. */
export function assertCommandsOnPath(commands: readonly string[], env: NodeJS.ProcessEnv): void {
  const missing = commands.filter((command) => !findOnPath(command, childPath(env)))
  if (missing.length) throw new Error(`Required commands missing from the provider's PATH: ${missing.join(', ')}. Install them or correct the provider's PATH before starting this task.`)
}

/**
 * A lookup run once and shared (a CLI's binary). A failed lookup runs again on the next get(), so a CLI installed
 * after launch is found; reset() drops a found one too, as after a failed call (a reinstalled CLI may have moved).
 */
export function retryingLookup<T>(resolve: () => Promise<T>): { get(): Promise<T>; reset(): void } {
  let found: Promise<T> | null = null
  return {
    get() {
      if (!found) {
        const lookup = resolve()
        found = lookup
        lookup.catch(() => {
          if (found === lookup) found = null
        })
      }
      return found
    },
    reset: () => (found = null),
  }
}

/** A command list as a CLI reports it: its named entries, a missing description empty. Null when it is not a list. */
export function reportedCommands(list: unknown): ReportedCommand[] | null {
  if (!Array.isArray(list)) return null
  return list.flatMap((c) =>
    isRecord(c) && typeof c['name'] === 'string' ? [{ name: c['name'], description: typeof c['description'] === 'string' ? c['description'] : '' }] : [],
  )
}
