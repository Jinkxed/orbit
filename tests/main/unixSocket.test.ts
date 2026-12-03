// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fitsUnixSocket, MAX_SOCKET_PATH, unixSocketPath } from '../../src/main/paths'
import { answering, listenUnixSocket } from '../../src/main/unixSocket'
import { shortOrbitHome } from '../processes'

let home: string
let servers: Server[]
beforeEach(() => {
  home = shortOrbitHome()
  servers = []
})
afterEach(async () => {
  for (const s of servers) await new Promise((r) => s.close(r))
  rmSync(home, { recursive: true, force: true })
})

const close = (s: Server | null) => {
  if (s) servers.push(s)
  return s
}

describe('listenUnixSocket', () => {
  it('listens with the socket 0600 in a 0700 folder, tightening a folder that was looser', async () => {
    const dir = join(home, 'run')
    mkdirSync(dir, { mode: 0o755 })
    chmodSync(dir, 0o755)
    const path = join(dir, 'a.sock')
    const server = close(await listenUnixSocket(path, (s) => s.end('hi\n'), () => {}))
    expect(server).not.toBeNull()
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(lstatSync(path).mode & 0o777).toBe(0o600)
    expect(await answering(path)).toBe(true)
  })

  it('replaces a socket file left by a crash', async () => {
    const path = join(home, 'run', 'b.sock')
    mkdirSync(join(home, 'run'))
    // A process killed while it listens leaves its socket file with nothing behind it.
    const script = `require('node:net').createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, 'SIGKILL'))`
    spawnSync(process.execPath, ['-e', script])
    expect(lstatSync(path).isSocket()).toBe(true)
    expect(await answering(path)).toBe(false)
    expect(close(await listenUnixSocket(path, () => {}, () => {}))).not.toBeNull()
    expect(await answering(path)).toBe(true)
  })

  it('is null, listening nowhere, when something already answers there', async () => {
    const path = join(home, 'run', 'c.sock')
    mkdirSync(join(home, 'run'))
    const other = createServer()
    await new Promise<void>((r) => other.listen(path, r))
    servers.push(other)
    expect(await listenUnixSocket(path, () => {}, () => {})).toBeNull()
  })

  it('answering is false where nothing listens', async () => {
    expect(await answering(join(home, 'nobody.sock'))).toBe(false)
  })
})

describe('Unix socket path length', () => {
  it('fits up to 103 bytes, and unixSocketPath throws naming what the socket is past that', () => {
    const fits = `/tmp/${'x'.repeat(MAX_SOCKET_PATH - 5)}`
    expect(fitsUnixSocket(fits)).toBe(true)
    expect(unixSocketPath(fits, 'Test socket')).toBe(fits)
    expect(fitsUnixSocket(`${fits}x`)).toBe(false)
    expect(() => unixSocketPath(`${fits}x`, 'Test socket')).toThrow(/^Test socket path is too long for a Unix socket/)
  })
})
