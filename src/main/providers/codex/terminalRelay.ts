import { createServer as createHttpServer } from 'node:http'
import WebSocket, { WebSocketServer, type RawData } from 'ws'
import { errorMessage } from '../../../shared/errors'
import { isRecord } from '../../../shared/guards'
import { listenUnixSocket } from '../../unixSocket'
import { isRequestId, type RequestId } from '../jsonrpc'
import { CONNECT_TIMEOUT_MS, MAX_MESSAGE_BYTES } from './wsLines'

/**
 * What the relay asks of Orbit before a request of the terminal's Codex goes on to the app-server. `gated` names the
 * requests that need it; `run` makes `send` under whatever the request needs (the folder's skill roots). `send` forwards
 * the request and resolves with the server's answer once it came; it throws RelayEndedError at once, sending nothing,
 * once the terminal's connection has ended (`ended` aborted), and rejects with one when it ends before the answer came
 * (the request may still act on the server). A `run` that throws before `send` refuses the request: the terminal's
 * Codex gets the error as its answer. One that throws after `send` leaves the server's own answer to come.
 */
export interface RelayGate {
  gated(method: string, params: unknown): boolean
  run(method: string, params: unknown, send: () => Promise<RelayAnswer>, ended: AbortSignal): Promise<void>
}

/** The server's answer to a gated request: its result, or its error. */
export type RelayAnswer = { result: unknown } | { error: unknown }

/** The terminal's connection through the relay ended: a gated request is not sent, or its answer will not be seen. */
export class RelayEndedError extends Error {
  override readonly name = 'RelayEndedError'
  constructor() {
    super("the Codex terminal's connection ended")
  }
}

export interface TerminalRelay {
  /** The socket the terminal's Codex connects to (`--remote unix://<path>`). */
  path: string
  /** Ends every connection through it, stops listening and removes its socket. */
  close(): void
}

/** JSON-RPC's code for a server error, as the refusal of a gated request goes back. */
const REFUSED = -32000

/**
 * Both sides check their frames' UTF-8 themselves, and the relay passes them on as they are: it skips that scan of
 * frames that can be hundreds of MiB, and never inflates them (Codex sends them uncompressed).
 */
const WS_OPTIONS = { maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false, skipUTF8Validation: true }

/**
 * Bytes queued for a terminal that is not reading (a stopped TUI) past which the relay stops reading the server, until
 * the terminal has taken them: the server then holds its output, and Orbit's memory holds no more than this and one
 * frame.
 */
export const RELAY_HIGH_WATER = 8 * 1024 * 1024

/**
 * A WebSocket relay on the Unix socket `path` (0600, in a 0700 folder) between the Codex TUI in Orbit's terminal and
 * Orbit's app-server, on the real socket `upstream` names when a connection comes (the server may have been started
 * again meanwhile; a throw ends that connection): each connection to it gets its own connection on to the server, and
 * frames pass both ways as they are. A request `gate` names waits for `gate.run`, and frames the terminal sends after it
 * wait behind it, so the server gets them in the order they were sent. Null when something already answers at `path`.
 */
export async function startTerminalRelay(path: string, upstream: () => string, gate: RelayGate): Promise<TerminalRelay | null> {
  const http = createHttpServer()
  const wss = new WebSocketServer({ noServer: true, ...WS_OPTIONS })
  const ends = new Set<() => void>()
  http.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (client) => relay(client, upstream, gate, ends)))
  const server = await listenUnixSocket(
    path,
    (socket) => http.emit('connection', socket),
    (err) => console.warn(`[orbit] the Codex terminal relay at ${path} failed: ${err.message}`),
  )
  if (!server) return null
  let closed = false
  return {
    path,
    close: () => {
      if (closed) return
      closed = true
      for (const end of ends) end()
      wss.close()
      // Removes the socket file too.
      server.close()
    },
  }
}

/** Relays one terminal connection to the server until either side closes, in `ends` (what ends it) until then. */
function relay(client: WebSocket, upstream: () => string, gate: RelayGate, ends: Set<() => void>): void {
  let target: string
  try {
    target = upstream()
  } catch (err) {
    console.warn(`[orbit] the Codex terminal relay has no app-server to reach: ${errorMessage(err)}`)
    client.terminate()
    return
  }
  const server = new WebSocket(`ws+unix://${target}`, { handshakeTimeout: CONNECT_TIMEOUT_MS, ...WS_OPTIONS })
  /** Gated requests sent and not answered yet, by id (as JSON): each resolves with its answer when it passes, rejects when the relay ends. */
  const waiting = new Map<string, { answered(answer: RelayAnswer): void; lost(err: Error): void }>()
  const ended = new AbortController()
  const end = () => {
    ends.delete(end)
    ended.abort()
    for (const w of waiting.values()) w.lost(new RelayEndedError())
    waiting.clear()
    client.terminate()
    server.terminate()
  }
  ends.add(end)
  let open = false
  const opened = new Promise<void>((resolve) => server.once('open', resolve)).then(() => void (open = true))
  server.on('error', (err) => {
    // One that never opened, unless it was ended first (the terminal went, or a quit), could not reach the server.
    if (!open && ends.has(end)) console.warn(`[orbit] the Codex terminal relay could not reach the app-server at ${target}: ${err.message}`)
    end()
  })
  client.on('error', end)
  server.on('close', end)
  client.on('close', end)

  // Reading the server stops while the terminal has more than RELAY_HIGH_WATER queued, and goes on once it took it all.
  const drained = () => {
    if (server.isPaused && client.bufferedAmount === 0) server.resume()
  }
  server.on('message', (data, isBinary) => {
    client.send(data, { binary: isBinary }, drained)
    if (client.bufferedAmount > RELAY_HIGH_WATER) server.pause()
    if (!waiting.size || isBinary || !Buffer.isBuffer(data)) return
    const answer = answerOf(data)
    const w = answer && waiting.get(answer.key)
    if (!w) return
    const msg = answer.msg ?? parse(data)
    if (!msg || !('result' in msg || 'error' in msg)) return
    waiting.delete(answer.key)
    w.answered('result' in msg ? { result: msg.result } : { error: msg.error })
  })

  // In the order the terminal sent them: a gated request holds back what follows it until it is sent. Its answers to the
  // server's own requests (approvals, questions) go at once: nothing the terminal sent is waiting on them.
  let queue: Promise<unknown> = opened
  client.on('message', (data, isBinary) => {
    const forward = () => {
      if (server.readyState === WebSocket.OPEN) server.send(data, { binary: isBinary })
    }
    const frame = isBinary ? null : parse(data)
    if (frame && frame.method === undefined && isRequestId(frame.id)) return void opened.then(forward)
    const request = frame ? gatedRequest(frame, gate) : null
    queue = queue.then(() => (request ? gated(request, forward) : forward())).catch(() => {})
  })

  /** Sends a gated request under gate.run; resolves once it is sent or refused, so the next frame can follow. */
  const gated = (request: GatedRequest, forward: () => void): Promise<void> =>
    new Promise<void>((next) => {
      let sent = false
      const send = () => {
        if (ended.signal.aborted) throw new RelayEndedError()
        sent = true
        const answered = new Promise<RelayAnswer>((answered, lost) => waiting.set(request.key, { answered, lost }))
        // A gate that stopped waiting on it (it failed after sending) never hears it was lost.
        answered.catch(() => {})
        forward()
        next()
        return answered
      }
      // The terminal went while it waited in the queue: nothing more is done for it.
      if (ended.signal.aborted) return next()
      gate.run(request.method, request.params, send, ended.signal).then(next, (err: unknown) => {
        next()
        if (sent || client.readyState !== WebSocket.OPEN) return
        client.send(JSON.stringify({ id: request.id, error: { code: REFUSED, message: errorMessage(err) } }))
      })
    })
}

interface GatedRequest {
  id: RequestId
  /** The id as JSON, as the answer's first bytes carry it (answers). */
  key: string
  method: string
  params: unknown
}

/** A frame as JSON-RPC, or null when it is none. */
function parse(data: RawData): Record<string, unknown> | null {
  try {
    const msg: unknown = JSON.parse(data.toString())
    return isRecord(msg) ? msg : null
  } catch {
    return null
  }
}

/** The frame as a request `gate` names, or null for any other frame. */
function gatedRequest(msg: Record<string, unknown>, gate: RelayGate): GatedRequest | null {
  if (typeof msg.method !== 'string' || !isRequestId(msg.id) || !gate.gated(msg.method, msg.params)) return null
  return { id: msg.id, key: JSON.stringify(msg.id), method: msg.method, params: msg.params }
}

/** A result Codex writes id first (`{"id":3,"result":...}`), as the recorded fixtures in tests/fixtures/codex show. */
const RESULT_FIRST = /^\{"id":(-?\d+|"[^"\\]*"),"result":/

/** How many leading bytes RESULT_FIRST and a notification's `{"method":` are read from. */
const HEAD_BYTES = 256

/**
 * The id (as JSON) of the request a server frame may answer, with the frame when it was decoded for it, or null when it
 * answers none, without decoding a frame that can be hundreds of MiB when its first bytes say. A notification
 * (`{"method":...}`) answers none; a result written id first names its id there. Any other frame (an error, which Codex
 * 0.173 writes error first, `{"error":{...},"id":3}`, probed 2026-12-08; a request of the server's own,
 * `{"id":3,"method":...}`, whose id can be a gated request's; a frame in another field order) is decoded, and the caller
 * checks it is a result or an error.
 */
function answerOf(data: Buffer): { key: string; msg?: Record<string, unknown> } | null {
  const head = data.subarray(0, HEAD_BYTES).toString()
  if (head.startsWith('{"method":')) return null
  // Written as JSON.stringify writes it: RESULT_FIRST takes no escapes.
  const first = RESULT_FIRST.exec(head)
  if (first) return { key: first[1]! }
  const msg = parse(data)
  return msg && msg.method === undefined && isRequestId(msg.id) ? { key: JSON.stringify(msg.id), msg } : null
}
