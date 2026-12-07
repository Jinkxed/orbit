/**
 * Orbit's terminal host: the utility process (Electron's utilityProcess, forked by TerminalManager) that owns every
 * pty. It runs PtyHost on the messages the main process posts, and hangs up every terminal before it exits, so no shell
 * is left behind (node-pty's spawn helper can hang when its parent dies right after a spawn). Should it die anyway, each
 * pty's program gets SIGHUP from the kernel as its terminal closes.
 */
import { spawn } from 'node-pty'
import type { ToHost } from './protocol'
import { PtyHost } from './ptyHost'

const port = process.parentPort
const host = new PtyHost(spawn, (msg) => port.postMessage(msg))
port.on('message', (e: { data: ToHost }) => host.handle(e.data))

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  process.on(signal, () => {
    host.killAll()
    process.exit(0)
  })
}
