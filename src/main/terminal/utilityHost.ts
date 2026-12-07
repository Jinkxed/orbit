import { join } from 'node:path'
import { utilityProcess } from 'electron'
import type { HostChannel } from './manager'
import type { FromHost, ToHost } from './protocol'

/**
 * Starts the terminal host (host.ts, built as out/main/terminalHost.js) as a utility process. It is not `disclaim`ed,
 * so its shells share Orbit's macOS privacy grants (folders, microphone), as sessions do. Its output is not piped: the
 * host writes nothing a terminal shows.
 */
export function forkTerminalHost(): HostChannel {
  const child = utilityProcess.fork(join(__dirname, 'terminalHost.js'), [], { serviceName: 'Orbit Terminals' })
  return {
    post: (msg: ToHost) => child.postMessage(msg),
    onMessage: (cb: (msg: FromHost) => void) => void child.on('message', cb),
    onExit: (cb) => void child.on('exit', () => cb()),
    kill: () => void child.kill(),
  }
}
