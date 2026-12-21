/**
 * What a run keeper and Orbit say to each other over the keeper's socket: newline-delimited JSON envelopes. A keeper is
 * a detached process that owns one CLI child's pipes, so the child outlives Orbit; see the detached runs spec.
 * Electron-free: the keeper process imports this.
 */
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { Socket } from 'node:net'
import type { Readable } from 'node:stream'
import { parseJsonObject } from '../jsonl'
import { orbitHome, unixSocketPath } from '../paths'

/** Bumped whenever an envelope changes shape; a client that reads another number does not reattach. */
export const KEEPER_PROTOCOL = 2

/** Run ids are UUIDs; anything else could escape the keepers folder. */
const RUN_ID_RE = /^[A-Za-z0-9-]+$/
/** A keeper generation: newKeeperGen's 12 lowercase base-36 and hex characters. */
const GEN_RE = /^[0-9a-z]{12}$/

/** The files of one keeper's folder. */
export const KEEPER_FILES = {
  /**
   * What the keeper's child was started as (KeptClaudeChild), 0600, written by the spawner for Orbit's own later reads
   * (the speed it launched at, client.ts readKeptChild). The keeper never reads it: its config comes on stdin.
   */
  child: 'child.json',
  /**
   * Why Orbit let go of this keeper for good, `{ reason, at }`. 'undelivered': the spawner let go before the keeper took
   * its first writes (the initialize request and the first message), so the child may never have received them, and a
   * reattach treats the run's delivery as uncertain. 'stopped': Orbit stopped the child itself, so the lines it writes
   * after that are dropped on purpose, and a later reattach that meets this generation behind a newer one has nothing of
   * it to handle.
   */
  released: 'released.json',
  /** KeeperMeta, written once the child started. */
  meta: 'meta.json',
  /**
   * Child stdout lines no client has acked yet, one `{ n, line }` per line, and `{ acked }` marks: lines at or below the
   * latest mark were acked since the file was last compacted (parseKeeperBuffer).
   */
  buffer: 'buffer.jsonl',
  /** The child's stderr. */
  stderr: 'stderr.log',
  /** KeeperExit, once the child exited. */
  exit: 'exit.json',
  /** The keeper process's own output: what it logged, and a crash if it had one. */
  log: 'keeper.log',
  /** The keeper's own Chromium profile (mode.ts keeperProfileDir), a folder that goes with this one. */
  chromium: 'chromium',
} as const

export interface KeeperExit {
  code: number | null
  signal: NodeJS.Signals | null
  /** ISO time the child exited. */
  at: string
}

export interface KeeperMeta {
  keeperPid: number
  /** Null when the child never started. */
  childPid: number | null
  runId: string
  sessionId: string
  startedAt: string
  protocol: number
}

/** One numbered child stdout line. `n` counts from 1 for the life of the keeper. */
export interface KeptLine {
  n: number
  line: string
  /**
   * When the keeper received the line (epoch ms), so a client that replays it after a relaunch knows when it happened.
   * Absent from a keeper an Orbit without it started; the field only adds to the envelope and the buffer line, so either
   * side still reads the other and the protocol number stays.
   */
  at?: number
}

export interface KeeperHello {
  t: 'hello'
  protocol: number
  childPid: number | null
  /** A user message was written and no `result` came since. */
  busy: boolean
  exited: KeeperExit | null
  /**
   * The can_use_tool requests the child still waits on (no control_response written to it): the only replayed requests
   * a client may show again. A replayed request not listed here was answered, and the child has the answer.
   */
  open: string[]
  /**
   * The number of the last child stdout line the keeper had when this client connected: a line it sends numbered at or
   * below it was written before this connection (replayed from the buffer), one above it comes live. Absent from a
   * keeper an Orbit without it started, whose buffered lines are then the ones that arrive with its hello; the field
   * only adds to the hello, so either side still reads the other and the protocol number stays.
   */
  keptThrough?: number
  guardedAnswers?: boolean
}

/** Keeper to client. */
export type KeeperMessage =
  | KeeperHello
  | { t: 'answered'; n: number; sent: boolean }
  | ({ t: 'out' } & KeptLine)
  | { t: 'err'; text: string }
  | { t: 'exit'; code: number | null; signal: NodeJS.Signals | null }
  /** Sent instead of hello when another client is attached; the keeper then closes the connection. */
  | { t: 'refused'; reason: string }

/** Client to keeper. */
export type ClientMessage =
  | { t: 'in'; line: string }
  | { t: 'answer'; n: number; line: string }
  | { t: 'end' }
  | { t: 'kill'; signal: NodeJS.Signals }
  /** Every line up to `n` is handled and may leave the buffer. */
  | { t: 'ack'; n: number }

/** Where every keeper's folder lives. */
export function keepersRoot(): string {
  return join(orbitHome(), 'keepers')
}

/** The folder of every keeper a run has had. Throws for a run id that is not a plain id. */
export function runKeepersDir(runId: string): string {
  if (!RUN_ID_RE.test(runId)) throw new Error(`Invalid run id for a keeper: ${JSON.stringify(runId)}`)
  return join(keepersRoot(), runId)
}

/**
 * One keeper's folder: the run's, then its generation. Each child of a run gets a keeper of its own generation, so a
 * keeper still shutting down (a stop, then a resume) never shares a folder or a socket with the next one.
 */
export function keeperDir(runId: string, gen: string): string {
  if (!GEN_RE.test(gen)) throw new Error(`Invalid keeper generation: ${JSON.stringify(gen)}`)
  return join(runKeepersDir(runId), gen)
}

/** A new keeper generation: the time in base 36 then random hex, so generations sort by when they started. */
export const newKeeperGen = (now = Date.now()): string => `${now.toString(36).padStart(8, '0').slice(-8)}${randomBytes(2).toString('hex')}`

/** True for a name runKeepersDir accepts. */
export const isRunId = (name: string): boolean => RUN_ID_RE.test(name)

/** True for a name keeperDir accepts as a generation. */
export const isKeeperGen = (name: string): boolean => GEN_RE.test(name)

/**
 * One keeper's socket, beside the approval socket. Named from a short hash of the run id and the generation: the
 * acceptance run's temp home (mkdtemp under tmpdir(), its real path /private/var/folders/<2>/<28>/T/orbit-accept-<6>)
 * leaves 22 bytes for the name under macOS's 103 (measured 2026-12-02: 81 bytes up to and including `run/`), which
 * `k-<run8>-<gen>.sock` (28) overran. 10 hex characters (40 bits) keep the few keepers that run at once apart. Throws
 * when the path is still too long for a Unix socket.
 */
export function keeperSocket(runId: string, gen: string): string {
  keeperDir(runId, gen)
  const name = createHash('sha256').update(`${runId}/${gen}`).digest('hex').slice(0, 10)
  return unixSocketPath(join(orbitHome(), 'run', `k-${name}.sock`), 'Keeper socket')
}

/** Envelopes as the lines one write sends. */
export const envelopeLines = (msgs: readonly (KeeperMessage | ClientMessage)[]): string => msgs.map((m) => `${JSON.stringify(m)}\n`).join('')

/** Write only until the socket fills. Pausing the sources leaves at most the rest of their current
 * chunks to queue behind the replay. On disconnect the child must keep running detached. */
export function keeperWriter(socket: Socket, hello: KeeperHello, replay: Iterator<KeptLine>, sources: Readable[]) {
  let queued = 0
  let blocked = false
  const pending: KeeperMessage[] = []
  const resume = () => {
    blocked = false
    for (const source of sources) source.resume()
  }
  const write = (msg: KeeperMessage) => {
    if (socket.destroyed || socket.writableEnded) return false
    if (msg.t === 'exit') {
      socket.end(envelopeLines([msg]))
      return true
    }
    if (socket.write(envelopeLines([msg]))) return true
    blocked = true
    for (const source of sources) source.pause()
    socket.once('drain', pump)
    return false
  }
  function pump() {
    for (let next = replay.next(); !next.done; next = replay.next()) {
      if (!write({ t: 'out', ...next.value })) return
    }
    while (queued < pending.length) {
      if (!write(pending[queued++]!)) return
    }
    queued = pending.length = 0
    if (blocked) resume()
  }
  socket.once('close', () => {
    socket.off('drain', pump)
    if (blocked) resume()
  })
  if (write(hello)) pump()
  return (msg: KeeperMessage) => {
    if (blocked) pending.push(msg)
    else write(msg)
  }
}

/** A buffer.jsonl line: one kept stdout line. */
export const bufferLine = (l: KeptLine): string => `${JSON.stringify(l)}\n`

/** A buffer.jsonl line marking every line up to `acked` as acked. */
export const ackMark = (acked: number): string => `${JSON.stringify({ acked })}\n`

/** A kept line, with its receipt time only when `at` is one (an integer). */
export const keptLine = (n: number, line: string, at: unknown): KeptLine => (Number.isInteger(at) ? { n, line, at: at as number } : { n, line })

/** The lines of a buffer.jsonl no client acked: each `{ n, line }` above the latest `{ acked }` mark, in order. */
export function parseKeeperBuffer(text: string): KeptLine[] {
  let acked = 0
  const lines: KeptLine[] = []
  for (const raw of text.split('\n')) {
    const entry = parseJsonObject<Partial<KeptLine> & { acked?: unknown }>(raw)
    if (!entry) continue
    if (Number.isInteger(entry.acked)) acked = Math.max(acked, entry.acked as number)
    else if (Number.isInteger(entry.n) && typeof entry.line === 'string') lines.push(keptLine(entry.n!, entry.line, entry.at))
  }
  return lines.filter((l) => l.n > acked)
}
