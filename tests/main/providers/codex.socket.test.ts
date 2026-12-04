// @vitest-environment node
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { isMissing } from '../../../src/main/fsErrors'
import { codexServerBusyThreads, codexServerRecordPath, connectCodexServer } from '../../../src/main/providers/codex/server'
import { killAll, shortOrbitHome, waitUntil } from '../../processes'

/**
 * What realpathSync answers next, when set: the socket's folder is checked on one answer and the socket may change
 * before the connect, so a test stands in for the moment between them.
 */
const realpath = vi.hoisted(() => ({ next: null as null | ((path: string) => string) }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const realpathSync = ((path: string, ...rest: never[]) => {
    const next = realpath.next
    realpath.next = null
    return next ? next(String(path)) : actual.realpathSync(path, ...rest)
  }) as typeof actual.realpathSync
  return { ...actual, realpathSync, default: { ...actual, realpathSync } }
})

let home = ''
const servers: Server[] = []

/** Processes a test started, killed after it. */
const pids: number[] = []

beforeEach(() => {
  home = shortOrbitHome()
  process.env['ORBIT_HOME'] = home
  mkdirSync(join(home, 'run'), { mode: 0o700 })
})

afterEach(async () => {
  realpath.next = null
  for (const s of servers.splice(0)) s.close()
  await killAll(pids.splice(0))
  delete process.env['ORBIT_HOME']
  rmSync(home, { recursive: true, force: true })
})

/** The real path check fails on the next connect, other than the socket being missing (the folder unreadable). */
const realpathDenied = (sock: string) => {
  realpath.next = () => {
    throw Object.assign(new Error(`EACCES: permission denied, realpath '${sock}'`), { code: 'EACCES' })
  }
}

/** A WebSocket server at `<home>/<dir>/s.sock` (the folder made with `mode`) that greets each connection with `name`. */
async function serve(dir: string, mode: number, name: string): Promise<string> {
  const folder = join(home, dir)
  mkdirSync(folder, { mode })
  chmodSync(folder, mode)
  const sock = join(folder, 's.sock')
  const http = createServer()
  new WebSocketServer({ server: http }).on('connection', (ws) => ws.send(name))
  await new Promise<void>((r) => http.listen(sock, r))
  servers.push(http)
  return sock
}

/** The greeting of the server a connection reached. */
async function greeting(sock: string): Promise<string> {
  const lines = await connectCodexServer(sock)
  const line = await new Promise<string>((r) => lines.stdout.once('data', (c: Buffer) => r(c.toString().trim())))
  lines.close()
  return line
}

describe('connectCodexServer', () => {
  it('a socket missing when its folder is checked is a retryable missing socket, never connected to unchecked', async () => {
    const sock = join(home, 'run', 'codex.sock')
    // Another user's socket takes the path right after the check found nothing there.
    symlinkSync(await serve('open', 0o755, 'untrusted'), sock)
    realpath.next = () => {
      throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${sock}'`), { code: 'ENOENT' })
    }
    const err = await connectCodexServer(sock).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect(err).not.toBeNull()
    expect(isMissing(err)).toBe(true)
    expect(err!.message).toContain(sock)
  })

  it('a socket whose check fails rejects, never throws, so a caller waiting on it sees the failure', async () => {
    const sock = join(home, 'run', 'codex.sock')
    realpathDenied(sock)
    let connecting: Promise<unknown> | undefined
    expect(() => (connecting = connectCodexServer(sock))).not.toThrow()
    await expect(connecting).rejects.toThrow(/EACCES/)
  })

  it('a recorded server whose socket cannot be checked cannot say what it runs, so a quit never stops it', async () => {
    const sock = join(home, 'run', 'codex.sock')
    // A process whose command line is the recorded server's, as recordedServerRunning reads it.
    const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)', 'app-server', '--listen', `unix://${sock}`], { stdio: 'ignore' })
    pids.push(server.pid!)
    writeFileSync(codexServerRecordPath(), JSON.stringify({ pid: server.pid, sock, version: 'codex-cli 1.0.0', args: ['app-server'] }))
    await waitUntil(async () => {
      realpathDenied(sock)
      await expect(codexServerBusyThreads()).resolves.toBeNull()
    }, once(server, 'exit'))
  })

  it('connects to the socket whose folder it checked, not through the path, which may point elsewhere by then', async () => {
    const trusted = await serve('private', 0o700, 'trusted')
    const sock = join(home, 'run', 'codex.sock')
    // Checked while the path led to the private socket; the path leads to another user's socket by the connect.
    symlinkSync(await serve('open', 0o755, 'untrusted'), sock)
    realpath.next = () => trusted
    await expect(greeting(sock)).resolves.toBe('trusted')
  })
})
