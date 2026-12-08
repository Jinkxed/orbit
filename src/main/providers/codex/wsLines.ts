import { Readable, Writable } from 'node:stream'
import WebSocket from 'ws'
import { lineSplitter } from '../../lines'

/** How long connecting to the app-server socket may take, the WebSocket handshake included. */
export const CONNECT_TIMEOUT_MS = 10_000
/**
 * How long close() waits for the socket to close before dropping it. The app-server never sends a close frame back,
 * so a graceful close ends when it drops the connection.
 */
const CLOSE_GRACE_MS = 1000

/**
 * The largest message Orbit takes from the app-server. One past it closes the connection every Codex run shares, so it
 * sits above ws's 100 MiB default: a whole thread came to 215 MiB (measured 2026-12-04), which thread/resume with turns
 * still sends, and one turn, which turn/completed carries, to 49 MiB. Below V8's string limit (about 512 MiB), which a
 * message must fit to be read as text.
 */
export const MAX_MESSAGE_BYTES = 256 * 1024 * 1024
const NEWLINE = 0x0a

/** How the socket closed: the error that closed it, if one did. */
export interface WsClosed {
  error: Error | null
}

/**
 * A WebSocket to the Codex app-server as the line streams JsonRpcClient reads and writes, as if it were the
 * app-server's stdio: each line written to `stdin` goes out as one text frame, and each frame read comes out of
 * `stdout` as one line.
 */
export interface WsLines {
  stdout: Readable
  stdin: Writable
  /** Closes Orbit's side; `stdout` ends once the socket has closed. */
  close(): void
  /** Settles once the socket closed. */
  closed: Promise<WsClosed>
}

/** Connects to the app-server listening on the Unix socket `sock`. Rejects when nothing answers there. */
export function connectWsLines(sock: string, timeoutMs = CONNECT_TIMEOUT_MS): Promise<WsLines> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws+unix://${sock}`, { handshakeTimeout: timeoutMs, maxPayload: MAX_MESSAGE_BYTES })
    let opened = false
    let error: Error | null = null
    const stdout = new Readable({ read() {} })
    const split = lineSplitter((line) => ws.send(line))
    const stdin = new Writable({
      write(chunk: Buffer, _encoding, done) {
        if (ws.readyState !== WebSocket.OPEN) return done(new Error(`codex app-server connection at ${sock} is closed`))
        split(chunk)
        done()
      },
    })
    const closed = new Promise<WsClosed>((settle) =>
      ws.on('close', () => {
        stdout.push(null)
        settle({ error })
      }),
    )
    ws.on('error', (err) => {
      error = err
      if (!opened) reject(new Error(`cannot connect to the codex app-server at ${sock}: ${err.message}`))
    })
    ws.on('message', (data) => {
      // As it came, never copied into a string here: a frame may be hundreds of MiB.
      const frame = data as Buffer
      stdout.push(frame)
      if (frame.at(-1) !== NEWLINE) stdout.push('\n')
    })
    ws.on('open', () => {
      opened = true
      resolve({
        stdout,
        stdin,
        closed,
        close: () => {
          if (ws.readyState === WebSocket.CLOSED) return
          ws.close()
          setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref()
        },
      })
    })
  })
}
