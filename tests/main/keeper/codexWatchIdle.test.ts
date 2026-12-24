// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { startCodexWatch } from '../../../src/main/keeper/codexWatch'
import { useTempOrbitHome } from '../../processes'

useTempOrbitHome()

const { request, stop } = vi.hoisted(() => ({ request: vi.fn(), stop: vi.fn() }))
let rpc: { onNotification(method: string, params: unknown): void }
vi.mock('../../../src/main/providers/jsonrpc', () => ({
  JsonRpcClient: class {
    constructor() { rpc = this }
    onNotification() {}
    request = request
    notify() {}
  },
  JsonRpcError: Error,
}))
vi.mock('../../../src/main/providers/codex/server', async (original) => ({
  ...await original<typeof import('../../../src/main/providers/codex/server')>(),
  codexServerSocket: () => '',
  connectCodexServer: async () => ({ closed: new Promise(() => {}) }),
  stopCodexServer: stop,
}))

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

async function watch() {
  vi.useFakeTimers()
  const active = new Set(['one'])
  request.mockImplementation(async (method, { threadId }) => {
    if (method === 'thread/loaded/list') return { data: ['one', 'two', 'three', 'four'], nextCursor: null }
    if (method === 'thread/read') return { thread: { status: { type: active.has(threadId) ? 'active' : 'idle' } } }
    return {}
  })
  await startCodexWatch({}, { orbitRunning: async () => false, log() {}, exit() {}, notify() {} })
  request.mockClear()
  return active
}

it('reads active threads every pass, reconciles missed changes and wakes an idle thread on a status event', async () => {
  const active = await watch()
  await vi.advanceTimersByTimeAsync(60_000)
  // 30 lists and 30 active reads, plus two reconciliations of three idle threads.
  expect(request).toHaveBeenCalledTimes(66)
  expect(request.mock.calls.filter(([method]) => method === 'thread/read')).toHaveLength(36)
  active.add('two')
  rpc.onNotification('thread/status/changed', { threadId: 'two' })
  await vi.advanceTimersByTimeAsync(0)
  expect(request).toHaveBeenCalledWith('thread/resume', expect.objectContaining({ threadId: 'two' }), expect.anything())
  active.add('three')
  await vi.advanceTimersByTimeAsync(30_000)
  expect(request).toHaveBeenCalledWith('thread/resume', expect.objectContaining({ threadId: 'three' }), expect.anything())
})

it('checks cached threads again before stopping, even without a change event', async () => {
  const active = await watch()
  active.delete('one')
  active.add('four')
  await vi.advanceTimersByTimeAsync(2000)
  expect(stop).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledWith('thread/resume', expect.objectContaining({ threadId: 'four' }), expect.anything())
})
