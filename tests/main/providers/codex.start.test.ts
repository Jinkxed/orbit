import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CodexAdapter } from '../../../src/main/providers/codex/adapter'
import * as server from '../../../src/main/providers/codex/server'
import * as watcher from '../../../src/main/providers/codex/watcher'
import type { WsLines } from '../../../src/main/providers/codex/wsLines'
import { StoppedBeforeSendError } from '../../../src/main/providers/types'
import { msg } from '../helpers'
import { deferred } from '../../deferred'
import { useTempOrbitHome } from '../../processes'
import { FakeAppServer, HOLD, loadFixture, noSkills } from './fakeAppServer'

useTempOrbitHome()

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.spyOn(watcher, 'writeOrbitPresence').mockResolvedValue()
  vi.spyOn(server, 'ensureCodexServer').mockResolvedValue({ sock: 'test.sock', pid: 1, args: [], version: 'test' })
  vi.spyOn(server, 'stopCodexServer').mockResolvedValue(true)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function socket() {
  const adapter = new CodexAdapter({ binPath: process.execPath, injectSkills: noSkills, callTimeoutMs: 30_000 })
  const peer = new FakeAppServer(loadFixture('simple'))
  const link = deferred<WsLines>()
  const closed = deferred<{ error: null }>()
  const connect = vi.spyOn(server, 'connectCodexServer').mockReturnValue(link.promise)
  const open = () => link.resolve({
    stdin: peer.stdin, stdout: peer.stdout, closed: closed.promise,
    close: () => {
      peer.stdout.end()
      closed.resolve({ error: null })
    },
  })
  return { adapter, peer, connect, open }
}

it('starts the handshake clock only once the socket connects', async () => {
  const { adapter, peer, connect, open } = socket()
  const ready = adapter.connected()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(connect).toHaveBeenCalledOnce()
  expect(peer.sent('initialize')).toHaveLength(0)
  open()
  await ready
  expect(peer.sent('initialize')).toHaveLength(1)
  await adapter.closeForSmoke()
})

it('gives an established socket exactly the handshake deadline to answer', async () => {
  const { adapter, peer, open } = socket()
  peer.handlers.set('initialize', () => HOLD)
  const failed = expect(adapter.connected()).rejects.toThrow('did not respond to initialize within 30s')
  await vi.advanceTimersByTimeAsync(15_000)
  open()
  await vi.advanceTimersByTimeAsync(29_999)
  expect(peer.sent('initialize')).toHaveLength(1)
  expect(peer.stdout.writableEnded).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  await failed
  expect(peer.stdout.writableEnded).toBe(true)
})

it('Stop ends a queued start and a late socket receives no handshake', async () => {
  const { adapter, peer, connect, open } = socket()
  const stop = new AbortController()
  const starting = adapter.start({ runId: 'run', folder: process.env['ORBIT_HOME']!, model: 'gpt-6.1-terra', permissionProfile: 'auto' }, msg('hi'), stop.signal)
  await vi.advanceTimersByTimeAsync(0)
  expect(connect).toHaveBeenCalledOnce()
  stop.abort()
  await expect(starting).rejects.toBeInstanceOf(StoppedBeforeSendError)
  open()
  await vi.advanceTimersByTimeAsync(0)
  expect(peer.stdout.writableEnded).toBe(true)
  expect(peer.sent('initialize')).toHaveLength(0)
})

it('reports an exit before connection with its output without advancing the clock', async () => {
  const { adapter, connect } = socket()
  vi.mocked(server.ensureCodexServer).mockRejectedValue(new Error('exited (code 1)\ninvalid configuration'))
  await expect(adapter.connected()).rejects.toThrow('exited (code 1)\ninvalid configuration')
  expect(connect).not.toHaveBeenCalled()
})
