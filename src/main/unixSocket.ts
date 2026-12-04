import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'
import { ensurePrivateDir } from './fsAtomic'
import { isMissing } from './fsErrors'

/** Whether something listens at the Unix socket `path` now. */
export function answering(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

/**
 * Listens at the Unix socket `path` so that only this user reaches it: its folder 0700 (tightened when it already
 * existed looser) and the socket 0600. A socket file left by a crash is replaced. Null, listening nowhere, when
 * something already answers there. `onError` hears the server's errors once it listens.
 *
 * The socket is 0600 before this resolves, and nothing between the listen and the caller's next step yields to a
 * connection: a caller can finish setting up (spawn its child) before the first connection is accepted.
 */
export async function listenUnixSocket(
  path: string,
  onConnection: (socket: Socket) => void,
  onError: (err: Error) => void,
): Promise<Server | null> {
  ensurePrivateDir(dirname(path))
  if (await answering(path)) return null
  try {
    if (lstatSync(path).isSocket()) unlinkSync(path)
  } catch (err) {
    if (!isMissing(err)) throw err
  }
  const server = createServer(onConnection)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      server.off('error', reject)
      chmodSync(path, 0o600)
      resolve()
    })
  })
  server.on('error', onError)
  return server
}

/**
 * Reads a connection's first line (without its newline) and hands it to `onLine`; what follows it is not read. A
 * connection that sends more than `maxBytes` before its newline, or none within `ms`, is closed unread.
 */
export function readFirstLine(socket: Socket, opts: { maxBytes: number; ms: number }, onLine: (line: string) => void): void {
  let buf = ''
  let size = 0
  socket.setEncoding('utf8')
  socket.on('error', () => socket.destroy())
  socket.setTimeout(opts.ms, () => socket.destroy())
  const onData = (chunk: string) => {
    size += Buffer.byteLength(chunk)
    if (size > opts.maxBytes) return socket.destroy()
    buf += chunk
    const end = buf.indexOf('\n')
    if (end === -1) return
    socket.off('data', onData)
    socket.setTimeout(0)
    onLine(buf.slice(0, end))
  }
  socket.on('data', onData)
}
