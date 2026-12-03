// @vitest-environment node
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ackMark, bufferLine, keeperSocket, newKeeperGen, parseKeeperBuffer } from '../../../src/main/keeper/protocol'
import { MAX_SOCKET_PATH } from '../../../src/main/paths'

describe('parseKeeperBuffer', () => {
  it('keeps the lines above the latest ack mark, in order, and skips a line torn by a crash', () => {
    const text = [
      bufferLine({ n: 1, line: 'a' }),
      bufferLine({ n: 2, line: 'b' }),
      ackMark(1),
      bufferLine({ n: 3, line: 'c' }),
      ackMark(2),
      bufferLine({ n: 4, line: 'd' }),
      '{"n":5,"li',
    ].join('')
    expect(parseKeeperBuffer(text)).toEqual([
      { n: 3, line: 'c' },
      { n: 4, line: 'd' },
    ])
  })

  it("keeps each line's receipt time, and reads a line an older keeper wrote without one as having none", () => {
    const text = [bufferLine({ n: 1, line: 'a', at: 1_795_716_000_123 }), bufferLine({ n: 2, line: 'b' }), '{"n":3,"line":"c","at":"soon"}\n'].join('')
    expect(parseKeeperBuffer(text)).toEqual([
      { n: 1, line: 'a', at: 1_795_716_000_123 },
      { n: 2, line: 'b' },
      { n: 3, line: 'c' },
    ])
  })

  it('reads an empty buffer as no lines', () => {
    expect(parseKeeperBuffer('')).toEqual([])
  })
})

describe('keeperSocket', () => {
  const withHome = <T>(home: string, fn: () => T): T => {
    const prior = process.env['ORBIT_HOME']
    process.env['ORBIT_HOME'] = home
    try {
      return fn()
    } finally {
      if (prior === undefined) delete process.env['ORBIT_HOME']
      else process.env['ORBIT_HOME'] = prior
    }
  }
  const runId = '2f9c1d4e-8a7b-4c3d-9e1f-0a1b2c3d4e5f'

  it('fits a Unix socket under the acceptance run’s temp home (its real path, /private/var/folders/...)', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-accept-')))
    try {
      const gen = newKeeperGen()
      const sock = withHome(home, () => keeperSocket(runId, gen))
      expect(sock.startsWith(join(home, 'run'))).toBe(true)
      expect(Buffer.byteLength(sock)).toBeLessThanOrEqual(MAX_SOCKET_PATH)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('is distinct per run and per generation, and stable for the same pair', () => {
    const gen = newKeeperGen()
    const other = newKeeperGen(Date.now() + 1000)
    withHome('/tmp/ob-x', () => {
      expect(keeperSocket(runId, gen)).toBe(keeperSocket(runId, gen))
      expect(keeperSocket(runId, gen)).not.toBe(keeperSocket(runId, other))
      expect(keeperSocket(runId, gen)).not.toBe(keeperSocket(runId.replace('2f', '3f'), gen))
    })
  })

  it('still throws, naming the path, for a home too long for any socket', () => {
    const home = `/tmp/${'x'.repeat(100)}`
    expect(() => withHome(home, () => keeperSocket(runId, newKeeperGen()))).toThrow(/Keeper socket path is too long for a Unix socket: \/tmp\/x+/)
  })
})
