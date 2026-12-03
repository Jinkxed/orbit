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
