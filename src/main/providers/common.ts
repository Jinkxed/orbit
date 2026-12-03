import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { NormalizedEvent } from './types'

/** The slice of a child process an adapter uses; tests supply a fake. */
export interface ChildLike {
  stdin: Writable
  stdout: Readable
  stderr: Readable
  /** 'close' fires after the process exited and its stdio streams closed. */
  on(event: 'close', cb: (code: number | null, signal: NodeJS.Signals | null) => void): this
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
 * line without a newline is kept once the stream ends.
 */
export function collectStderr(stream: Readable, max = STDERR_TAIL): string[] {
  const tail: string[] = []
  let partial = ''
  const push = (lines: string[]) => {
    tail.push(...lines.filter((l) => l.trim()))
    if (tail.length > max) tail.splice(0, tail.length - max)
  }
  stream.on('data', (chunk: Buffer | string) => {
    const parts = (partial + chunk.toString()).split('\n')
    partial = parts.pop() ?? ''
    push(parts)
  })
  stream.on('end', () => {
    push([partial])
    partial = ''
  })
  return tail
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
