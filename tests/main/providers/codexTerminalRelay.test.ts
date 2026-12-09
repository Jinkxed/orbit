// @vitest-environment node
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { RELAY_HIGH_WATER, RelayEndedError, startTerminalRelay, type RelayGate, type TerminalRelay } from '../../../src/main/providers/codex/terminalRelay'
import { shortOrbitHome } from '../../processes'

type Json = Record<string, unknown>

let home = ''
let upstream: { sock: string; got: Json[]; clients: Set<WebSocket>; server: Server; answer: (m: Json) => Json | null }
let relays: TerminalRelay[]
let clients: WebSocket[]

/** A stand-in app-server: records each frame it gets, and answers a request by `answer` (null: no answer). */
async function listenUpstream(): Promise<void> {
  const sock = join(home, 'up.sock')
  const server = createServer()
  const wss = new WebSocketServer({ server })
  const got: Json[] = []
  const peers = new Set<WebSocket>()
  upstream = { sock, got, clients: peers, server, answer: (m) => ({ id: m['id'], result: { echo: m['method'] } }) }
  wss.on('connection', (ws) => {
    peers.add(ws)
    ws.on('message', (data) => {
      const m = JSON.parse(String(data)) as Json
      got.push(m)
      const reply = 'id' in m && 'method' in m ? upstream.answer(m) : null
      if (reply) ws.send(JSON.stringify(reply))
    })
  })
  await new Promise<void>((r) => server.listen(sock, r))
}

async function relayWith(gate: RelayGate): Promise<TerminalRelay> {
  const relay = await startTerminalRelay(join(home, 'run', 'tui.sock'), () => upstream.sock, gate)
  if (!relay) throw new Error('no relay')
  relays.push(relay)
  return relay
}

/** A client of the relay, as the Codex TUI is, with every frame it gets. */
async function connect(relay: TerminalRelay): Promise<{ ws: WebSocket; got: Json[] }> {
  const ws = new WebSocket(`ws+unix://${relay.path}`)
  clients.push(ws)
  const got: Json[] = []
  ws.on('message', (data) => got.push(JSON.parse(String(data)) as Json))
  await new Promise((r, j) => ws.once('open', r).once('error', j))
  return { ws, got }
}

const send = (ws: WebSocket, m: Json) => ws.send(JSON.stringify(m))
const methods = () => upstream.got.map((m) => m['method'] ?? `answer ${String(m['id'])}`)

/** A gate on turn/start whose run waits for `release` before it sends, recording what it saw. */
function heldGate() {
  let release!: () => void
  const released = new Promise<void>((r) => (release = r))
  const seen: string[] = []
  const gate: RelayGate = {
    gated: (m) => m === 'turn/start',
    run: async (method, params, sendIt) => {
      seen.push(`run ${method} ${JSON.stringify(params)}`)
      await released
      seen.push(`answered ${method} ${JSON.stringify(await sendIt())}`)
    },
  }
  return { gate, release, seen }
}

beforeEach(async () => {
  home = shortOrbitHome()
  mkdirSync(join(home, 'run'), { mode: 0o700 })
  relays = []
  clients = []
  await listenUpstream()
})

afterEach(async () => {
  for (const c of clients) c.terminate()
  for (const r of relays) r.close()
  for (const p of upstream.clients) p.terminate()
  await new Promise((r) => upstream.server.close(r))
  rmSync(home, { recursive: true, force: true })
})

describe('the Codex terminal relay', () => {
  it('passes frames both ways as they are, on a socket only this user can reach', async () => {
    const relay = await relayWith({ gated: () => false, run: async () => {} })
    expect(statSync(relay.path).mode & 0o777).toBe(0o600)
    const { ws, got } = await connect(relay)
    send(ws, { id: 1, method: 'initialize', params: { clientInfo: { name: 'tui' } } })
    send(ws, { method: 'initialized' })
    await vi.waitFor(() => expect(got).toEqual([{ id: 1, result: { echo: 'initialize' } }]))
    await vi.waitFor(() => expect(upstream.got).toEqual([{ id: 1, method: 'initialize', params: { clientInfo: { name: 'tui' } } }, { method: 'initialized' }]))
    // A notification the server sends reaches the terminal too.
    for (const p of upstream.clients) p.send(JSON.stringify({ method: 'turn/started', params: { threadId: 't' } }))
    await vi.waitFor(() => expect(got.at(-1)).toEqual({ method: 'turn/started', params: { threadId: 't' } }))
  })

  it('holds a gated request until the gate sends it, and what the terminal sent after it waits behind it', async () => {
    const { gate, release, seen } = heldGate()
    const { ws, got } = await connect(await relayWith(gate))
    send(ws, { id: 1, method: 'thread/read', params: {} })
    send(ws, { id: 2, method: 'turn/start', params: { threadId: 't', input: [] } })
    send(ws, { id: 3, method: 'turn/interrupt', params: { threadId: 't' } })
    await vi.waitFor(() => expect(seen).toEqual(['run turn/start {"threadId":"t","input":[]}']))
    await vi.waitFor(() => expect(methods()).toEqual(['thread/read']))
    // Nothing more reaches the server while the gate holds: turn/interrupt never overtakes the turn it interrupts.
    await new Promise((r) => setTimeout(r, 100))
    expect(methods()).toEqual(['thread/read'])
    release()
    await vi.waitFor(() => expect(methods()).toEqual(['thread/read', 'turn/start', 'turn/interrupt']))
    await vi.waitFor(() => expect(seen).toEqual(['run turn/start {"threadId":"t","input":[]}', 'answered turn/start {"result":{"echo":"turn/start"}}']))
    await vi.waitFor(() => expect(got.map((m) => m['id'])).toEqual([1, 2, 3]))
  })

  it("settles the gate's send only once the server answered that request", async () => {
    const { gate, release, seen } = heldGate()
    let answerLater!: () => void
    upstream.answer = (m) => {
      if (m['method'] !== 'turn/start') return { id: m['id'], result: {} }
      answerLater = () => {
        for (const p of upstream.clients) p.send(JSON.stringify({ id: m['id'], result: { turn: { id: 'turn-1' } } }))
      }
      return null
    }
    const { ws, got } = await connect(await relayWith(gate))
    release()
    send(ws, { id: 'a', method: 'turn/start', params: { threadId: 't' } })
    send(ws, { id: 'b', method: 'thread/read', params: {} })
    // Sent, and what follows it goes on, but the gate still holds the turn until its answer.
    await vi.waitFor(() => expect(methods()).toEqual(['turn/start', 'thread/read']))
    await vi.waitFor(() => expect(got).toEqual([{ id: 'b', result: {} }]))
    expect(seen).toEqual(['run turn/start {"threadId":"t"}'])
    answerLater()
    await vi.waitFor(() => expect(seen.at(-1)).toBe('answered turn/start {"result":{"turn":{"id":"turn-1"}}}'))
    await vi.waitFor(() => expect(got.at(-1)).toEqual({ id: 'a', result: { turn: { id: 'turn-1' } } }))
  })

  it("settles the gate's send on an error answer, which Codex writes error first", async () => {
    const { gate, release, seen } = heldGate()
    // Exactly as codex 0.173 wrote one (probed 2026-12-08).
    upstream.answer = () => null
    const { ws, got } = await connect(await relayWith(gate))
    release()
    send(ws, { id: 2, method: 'turn/start', params: {} })
    await vi.waitFor(() => expect(methods()).toEqual(['turn/start']))
    const refusal = '{"error":{"code":-32600,"message":"Invalid request: missing field `threadId`"},"id":2}'
    for (const p of upstream.clients) p.send(refusal)
    await vi.waitFor(() => expect(seen.at(-1)).toBe(`answered turn/start {"error":${JSON.stringify(JSON.parse(refusal).error)}}`))
    await vi.waitFor(() => expect(got).toEqual([JSON.parse(refusal)]))
  })

  it('settles the gate on an answer in any field order, with any id', async () => {
    const { gate, release, seen } = heldGate()
    upstream.answer = () => null
    const { ws } = await connect(await relayWith(gate))
    release()
    const answers = [
      ['é-1', '{"jsonrpc":"2.0", "result":{"turn":{"id":"t1"}}, "id":"é-1"}'],
      [5, '{"id":5,"error":{"code":-32600,"message":"busy"}}'],
    ] as const
    for (const [id, frame] of answers) {
      send(ws, { id, method: 'turn/start', params: {} })
      await vi.waitFor(() => expect(upstream.got.at(-1)?.['id']).toBe(id))
      for (const p of upstream.clients) p.send(frame)
      await vi.waitFor(() => expect(seen.at(-1)).toMatch(/^answered turn\/start/))
    }
    expect(seen.filter((l) => l.startsWith('answered'))).toEqual([
      'answered turn/start {"result":{"turn":{"id":"t1"}}}',
      'answered turn/start {"error":{"code":-32600,"message":"busy"}}',
    ])
  })

  it("never takes a request of the server's own that shares the id for the answer", async () => {
    const { gate, release, seen } = heldGate()
    upstream.answer = () => null
    const { ws, got } = await connect(await relayWith(gate))
    release()
    send(ws, { id: 0, method: 'turn/start', params: {} })
    await vi.waitFor(() => expect(methods()).toEqual(['turn/start']))
    // Codex numbers its own requests from 0 too.
    for (const p of upstream.clients) p.send('{"id":0,"method":"item/commandExecution/requestApproval","params":{}}')
    await vi.waitFor(() => expect(got).toHaveLength(1))
    expect(seen).toEqual(['run turn/start {}'])
    for (const p of upstream.clients) p.send('{"id":0,"result":{}}')
    await vi.waitFor(() => expect(seen.at(-1)).toBe('answered turn/start {"result":{}}'))
  })

  it('answers a request the gate refuses with its error, and the server never gets it', async () => {
    const gate: RelayGate = {
      gated: (m) => m === 'turn/start',
      run: async () => {
        throw new Error('Orbit could not prepare the skills for /w/a')
      },
    }
    const { ws, got } = await connect(await relayWith(gate))
    send(ws, { id: 7, method: 'turn/start', params: { threadId: 't' } })
    send(ws, { id: 8, method: 'thread/read', params: {} })
    await vi.waitFor(() => expect(got).toHaveLength(2))
    expect(got[0]).toEqual({ id: 7, error: { code: -32000, message: 'Orbit could not prepare the skills for /w/a' } })
    expect(methods()).toEqual(['thread/read'])
  })

  it("leaves a request the gate fails after sending to the server's own answer", async () => {
    const gate: RelayGate = {
      gated: (m) => m === 'turn/start',
      run: async (_m, _p, sendIt) => {
        void sendIt()
        throw new Error('timed out')
      },
    }
    const { ws, got } = await connect(await relayWith(gate))
    send(ws, { id: 9, method: 'turn/start', params: { threadId: 't' } })
    await vi.waitFor(() => expect(got).toEqual([{ id: 9, result: { echo: 'turn/start' } }]))
    await new Promise((r) => setTimeout(r, 50))
    expect(got).toHaveLength(1)
  })

  it("rejects a gate's send when the terminal goes before the answer: the request may still act on the server", async () => {
    upstream.answer = () => null
    const outcome = vi.fn()
    const gate: RelayGate = { gated: () => true, run: async (_m, _p, sendIt) => sendIt().then(() => outcome('answered'), (err: unknown) => outcome(err)) }
    const { ws } = await connect(await relayWith(gate))
    send(ws, { id: 1, method: 'turn/start', params: {} })
    await vi.waitFor(() => expect(methods()).toEqual(['turn/start']))
    ws.terminate()
    await vi.waitFor(() => expect(outcome).toHaveBeenCalledWith(expect.any(RelayEndedError)))
  })

  it('sends nothing for a gate that gets to send after the terminal went, and tells the gate it went', async () => {
    const { gate, release } = heldGate()
    let signal: AbortSignal | undefined
    let thrown: unknown
    const watching: RelayGate = {
      gated: gate.gated,
      run: async (method, params, sendIt, ended) => {
        signal = ended
        try {
          await gate.run(method, params, sendIt, ended)
        } catch (err) {
          thrown = err
        }
      },
    }
    const { ws } = await connect(await relayWith(watching))
    send(ws, { id: 1, method: 'turn/start', params: {} })
    await vi.waitFor(() => expect(signal).toBeDefined())
    ws.terminate()
    await vi.waitFor(() => expect(signal!.aborted).toBe(true))
    release()
    await vi.waitFor(() => expect(thrown).toBeInstanceOf(RelayEndedError))
    expect(methods()).toEqual([])
  })

  it("passes the terminal's answers to the server's requests on at once, past a gated request still held", async () => {
    const { gate, release } = heldGate()
    const { ws } = await connect(await relayWith(gate))
    send(ws, { id: 1, method: 'turn/start', params: {} })
    send(ws, { id: 'approval-7', result: { decision: 'accept' } })
    send(ws, { id: 2, method: 'turn/interrupt', params: {} })
    await vi.waitFor(() => expect(upstream.got).toEqual([{ id: 'approval-7', result: { decision: 'accept' } }]))
    release()
    await vi.waitFor(() => expect(methods()).toEqual(['answer approval-7', 'turn/start', 'turn/interrupt']))
  })

  it('ends the terminal connection when the server goes, and close() removes the socket', async () => {
    const relay = await relayWith({ gated: () => false, run: async () => {} })
    const { ws } = await connect(relay)
    await vi.waitFor(() => expect(upstream.clients.size).toBe(1))
    const closed = new Promise((r) => ws.once('close', r))
    for (const p of upstream.clients) p.terminate()
    await closed
    relay.close()
    expect(existsSync(relay.path)).toBe(false)
  })

  it('closes a connection whose server cannot be named, saying why', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const relay = await startTerminalRelay(join(home, 'run', 'tui.sock'), () => {
      throw new Error('the codex app-server socket is not there')
    }, { gated: () => false, run: async () => {} })
    relays.push(relay!)
    const ws = new WebSocket(`ws+unix://${relay!.path}`)
    clients.push(ws)
    await new Promise((r) => ws.once('close', r).once('error', r))
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/socket is not there/))
    warn.mockRestore()
  })

  it('says why it closed a connection whose server refused it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // Something on the socket that is no WebSocket server: it answers the upgrade with a 400.
    const sock = join(home, 'plain.sock')
    const plain = createServer((_req, res) => {
      res.statusCode = 400
      res.end()
    })
    await new Promise<void>((r) => plain.listen(sock, r))
    try {
      const relay = await startTerminalRelay(join(home, 'run', 'tui.sock'), () => sock, { gated: () => false, run: async () => {} })
      relays.push(relay!)
      const ws = new WebSocket(`ws+unix://${relay!.path}`)
      clients.push(ws)
      await new Promise((r) => ws.once('close', r))
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not reach the app-server/))
    } finally {
      warn.mockRestore()
      plain.closeAllConnections()
      await new Promise((r) => plain.close(r))
    }
  })

  it('stops reading the server while the terminal does not read, and passes everything on once it does', async () => {
    const relay = await relayWith({ gated: () => false, run: async () => {} })
    const { ws, got } = await connect(relay)
    await vi.waitFor(() => expect(upstream.clients.size).toBe(1))
    const [peer] = upstream.clients
    ws.pause()
    // Four times what the relay queues for a terminal, a MiB a frame.
    const frames = (4 * RELAY_HIGH_WATER) / (1024 * 1024)
    const pad = 'x'.repeat(1024 * 1024)
    for (let i = 0; i < frames; i++) peer!.send(JSON.stringify({ method: 'item/delta', params: { i, pad } }))
    // What the relay did not take waits on the server's side, not in the relay.
    await vi.waitFor(() => expect(peer!.bufferedAmount).toBeGreaterThan(2 * RELAY_HIGH_WATER))
    await new Promise((r) => setTimeout(r, 100))
    expect(peer!.bufferedAmount).toBeGreaterThan(2 * RELAY_HIGH_WATER)
    ws.resume()
    await vi.waitFor(() => expect(got).toHaveLength(frames), { timeout: 10_000 })
    expect(got.map((m) => (m['params'] as Json)['i'])).toEqual([...Array(frames).keys()])
  })

  it('refuses to start where something already answers', async () => {
    const first = await relayWith({ gated: () => false, run: async () => {} })
    await expect(startTerminalRelay(first.path, () => upstream.sock, { gated: () => false, run: async () => {} })).resolves.toBeNull()
  })
})
