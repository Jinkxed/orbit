// @vitest-environment node
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { readLines } from '../../../src/main/lines'
import { JsonRpcClient, JsonRpcError } from '../../../src/main/providers/jsonrpc'

function pair() {
  const toClient = new PassThrough()
  const fromClient = new PassThrough()
  const written: Record<string, unknown>[] = []
  readLines(fromClient, (l) => written.push(JSON.parse(l)))
  const rpc = new JsonRpcClient(toClient, fromClient, 'test agent')
  const send = (msg: unknown) => toClient.write(`${JSON.stringify(msg)}\n`)
  const tick = () => new Promise((r) => setImmediate(r))
  return { rpc, send, written, tick }
}

describe('JsonRpcClient', () => {
  it('resolves and rejects requests by id', async () => {
    const { rpc, send, written, tick } = pair()
    const ok = rpc.request('a', { x: 1 })
    const bad = rpc.request('b', {})
    await tick()
    expect(written.map((m) => [m['id'], m['method']])).toEqual([[1, 'a'], [2, 'b']])
    send({ jsonrpc: '2.0', id: 2, error: { code: -1, message: 'nope', data: 'd' } })
    send({ jsonrpc: '2.0', id: 1, result: 'yes' })
    await expect(ok).resolves.toBe('yes')
    const err = await bad.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(JsonRpcError)
    expect(err).toMatchObject({ code: -1, message: 'nope', data: 'd' })
  })

  it('routes notifications and server requests to the one handler each', async () => {
    const { rpc, send, tick } = pair()
    const seen: unknown[] = []
    rpc.onNotification = (method, params) => seen.push(['n', method, params])
    rpc.onServerRequest = (id, method) => seen.push(['r', id, method])
    send({ jsonrpc: '2.0', method: 'turn/started', params: { a: 1 } })
    send({ jsonrpc: '2.0', id: 0, method: 'item/tool/requestUserInput', params: {} })
    await tick()
    expect(seen).toEqual([['n', 'turn/started', { a: 1 }], ['r', 0, 'item/tool/requestUserInput']])
  })

  it('responds once per server request id until the id is forgotten', async () => {
    const { rpc, written, tick } = pair()
    expect(rpc.respond(7, { ok: 1 })).toBe(true)
    expect(rpc.respond(7, { ok: 2 })).toBe(false)
    expect(rpc.respondError(7, -1, 'x')).toBe(false)
    expect(rpc.respond('7', { ok: 3 })).toBe(true) // a string id is a different id
    rpc.forget(7)
    expect(rpc.respond(7, { ok: 4 })).toBe(true)
    await tick()
    expect(written.map((m) => m['result'])).toEqual([{ ok: 1 }, { ok: 3 }, { ok: 4 }])
  })

  it('takes string ids for server requests and for answers to its own requests', async () => {
    const { rpc, send, written, tick } = pair()
    const seen: unknown[] = []
    rpc.onServerRequest = (id, method) => seen.push([id, method])
    send({ jsonrpc: '2.0', id: '2', method: 'session/request_permission', params: {} })
    await tick()
    expect(seen).toEqual([['2', 'session/request_permission']])
    expect(rpc.respond('2', { outcome: { outcome: 'selected', optionId: 'allow' } })).toBe(true)
    expect(rpc.respond('2', {})).toBe(false)
    await tick()
    expect(written.at(-1)).toEqual({ jsonrpc: '2.0', id: '2', result: { outcome: { outcome: 'selected', optionId: 'allow' } } })
    // An answer that echoes the client's numeric id as a string still settles that request.
    const call = rpc.request('session/new', {})
    send({ jsonrpc: '2.0', id: '1', result: { sessionId: 's' } })
    await expect(call).resolves.toEqual({ sessionId: 's' })
    expect(rpc.inFlight).toBe(0)
  })

  it('names the agent when its output closes', async () => {
    const toClient = new PassThrough()
    const rpc = new JsonRpcClient(toClient, new PassThrough(), 'agy acp')
    const call = rpc.request('initialize', {})
    toClient.end()
    await expect(call).rejects.toThrow('agy acp closed its output')
  })

  it('an answer holding U+2028 or U+2029 inside a string, which JSON leaves unescaped, still resolves its request', async () => {
    const { rpc, send, tick } = pair()
    const call = rpc.request('thread/items/list', {})
    await tick()
    send({ jsonrpc: '2.0', id: 1, result: { text: 'one\u2028two\u2029three' } })
    await expect(call).resolves.toEqual({ text: 'one\u2028two\u2029three' })
  })

  it('close rejects in-flight and later requests', async () => {
    const { rpc } = pair()
    const inFlight = rpc.request('a', {})
    rpc.close(new Error('gone'))
    await expect(inFlight).rejects.toThrow('gone')
    await expect(rpc.request('b', {})).rejects.toThrow('gone')
    expect(rpc.closed).toBe(true)
  })

  it('an aborted request rejects with the reason and drops its entry, so a late answer is ignored', async () => {
    const { rpc, send, tick } = pair()
    const ac = new AbortController()
    const call = rpc.request('thread/read', {}, ac.signal)
    expect(rpc.inFlight).toBe(1)
    ac.abort(new Error('too slow'))
    await expect(call).rejects.toThrow('too slow')
    expect(rpc.inFlight).toBe(0)
    send({ jsonrpc: '2.0', id: 1, result: 'late' })
    await tick()
    expect(rpc.inFlight).toBe(0)
    // Already aborted: never written, never pending.
    await expect(rpc.request('b', {}, ac.signal)).rejects.toThrow('too slow')
    expect(rpc.inFlight).toBe(0)
  })
})
