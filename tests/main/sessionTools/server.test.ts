// @vitest-environment node
import { spawn } from 'node:child_process'
import { connect, createServer, type Socket } from 'node:net'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readLines } from '../../../src/main/lines'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CALL_LIMIT_S, relayWaitS, sessionToolsRelayPath, sessionToolsServer, waitBudgetMs } from '../../../src/main/sessionTools/launch'
import { sessionToolsSocketPath } from '../../../src/main/paths'
import { type SessionToolHandlers, TOOL_NAMES } from '../../../src/main/sessionTools/mcp'
import { SessionToolsServer } from '../../../src/main/sessionTools/server'
import { SHIFT_TOOL_NAMES, type ShiftReporter } from '../../../src/main/shifts/tools'
import { readFirstLine } from '../../../src/main/unixSocket'
import { deferred } from '../../deferred'

const RELAY = resolve(__dirname, '../../../resources/hooks/orbit-session-tools.pl')

let root: string
let server: SessionToolsServer
const logs: string[] = []

beforeEach(() => {
  // Short: a Unix socket path is capped at 104 bytes.
  root = mkdtempSync(join('/tmp', 'ost-'))
  process.env['ORBIT_HOME'] = root
  logs.length = 0
  server = new SessionToolsServer({ version: '9.9.9', log: (m) => logs.push(m) })
})
afterEach(() => {
  server.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const handlers: SessionToolHandlers = {
  start: async (runId, args) => `started under ${runId}: ${String(args['prompt'])}`,
  send: async (runId, args) => `sent under ${runId}: ${String(args['prompt'])}`,
  wait: async (runId) => `waited under ${runId}`,
  read: async (runId) => `read under ${runId}`,
  list: async (runId) => `children of ${runId}`,
  cost: async (runId) => `cost of ${runId}`,
  notify: async (runId) => `notified for ${runId}`,
}

/**
 * Runs the relay as a CLI would for `run`, sends `lines` on its stdin, then closes it; resolves to what it printed,
 * line by line. `onLine` hears each printed message as it comes.
 */
async function relay(socket: string, run: string, lines: object[], onLine?: (m: Record<string, unknown>) => void, wait = relayWaitS('claude')): Promise<Record<string, unknown>[]> {
  const child = spawn('/usr/bin/perl', [RELAY, socket, run, String(wait)], { stdio: ['pipe', 'pipe', 'inherit'] })
  const out: Record<string, unknown>[] = []
  readLines(child.stdout, (l) => {
    const m = JSON.parse(l) as Record<string, unknown>
    out.push(m)
    onLine?.(m)
  })
  for (const l of lines) child.stdin.write(`${JSON.stringify(l)}\n`)
  child.stdin.end()
  const code = await new Promise<number | null>((done) => child.on('close', done))
  expect(code).toBe(0)
  return out
}

describe('how long one call may take (TOOL-376)', () => {
  it('each layer answers before the one around it: a wait before its relay, the relay before its CLI', () => {
    for (const provider of ['claude', 'codex', 'gemini'] as const) {
      expect(waitBudgetMs(provider)).toBeGreaterThan(0)
      expect(waitBudgetMs(provider)).toBeLessThan(relayWaitS(provider) * 1000)
      expect(relayWaitS(provider)).toBeLessThan(CALL_LIMIT_S[provider])
    }
    // agy ends every tool call at 180 s and takes no other limit for a server passed over ACP.
    expect(CALL_LIMIT_S.gemini).toBe(180)
    // The relay takes a WAIT of at most five digits.
    for (const provider of ['claude', 'codex', 'gemini'] as const) expect(String(relayWaitS(provider))).toMatch(/^[1-9][0-9]{0,4}$/)
  })
})

describe('the session tools relay and socket', () => {
  it('a call\'s signal aborts when its connection closes before the answer, so a wait it is in ends', async () => {
    const socket = join(root, 'tools.sock')
    await server.listen(socket)
    const aborted = deferred()
    const called = deferred()
    server.bind({
      ...handlers,
      wait: (_runId, _args, signal) =>
        new Promise<string>((done) => {
          called.resolve()
          signal!.addEventListener('abort', () => {
            aborted.resolve()
            done('ended')
          })
        }),
    })
    const conn = connect(socket)
    await new Promise<void>((done) => conn.once('connect', () => done()))
    conn.write(`${JSON.stringify({ orbit: 1, run: 'run-1', message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait_for_session', arguments: { session: 'x' } } } })}\n`)
    // Orbit has the call (it is waiting) before the relay goes away.
    await called.promise
    conn.destroy()
    await aborted.promise
  })

  it('the CLI cancelling a call (notifications/cancelled, on a connection of its own) ends that call\'s wait, and only that one', async () => {
    const socket = join(root, 'tools.sock')
    await server.listen(socket)
    const waiting = new Map<string, { signal: AbortSignal; finish(): void }>()
    const called = deferred()
    server.bind({
      ...handlers,
      wait: (runId, args, signal) =>
        new Promise<string>((done) => {
          const session = String(args['session'])
          waiting.set(`${runId} ${session}`, { signal: signal!, finish: () => done(`finished ${session}`) })
          if (waiting.size === 3) called.resolve()
          signal!.addEventListener('abort', () => done(`ended ${session}`))
        }),
    })
    const call = (run: string, id: number, session: string) =>
      relay(socket, run, [{ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'wait_for_session', arguments: { session } } }])
    // The same request id under another run, and another id under this one, are other calls.
    const calls = [call('run-1', 7, 'a'), call('run-1', 8, 'b'), call('run-2', 7, 'c')]
    await called.promise
    expect(await relay(socket, 'run-1', [{ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7, reason: 'user pressed Esc' } }])).toEqual([])
    expect((await calls[0])[0]).toMatchObject({ id: 7, result: { content: [{ type: 'text', text: 'ended a' }] } })
    expect(waiting.get('run-1 b')!.signal.aborted).toBe(false)
    expect(waiting.get('run-2 c')!.signal.aborted).toBe(false)
    // The others still answer when their waits end.
    waiting.get('run-1 b')!.finish()
    waiting.get('run-2 c')!.finish()
    expect((await calls[1])[0]).toMatchObject({ id: 8, result: { content: [{ type: 'text', text: 'finished b' }] } })
    expect((await calls[2])[0]).toMatchObject({ id: 7, result: { content: [{ type: 'text', text: 'finished c' }] } })
  })

  it('passes each MCP message to Orbit for its own run and prints each answer whole, none for a notification', async () => {
    const socket = join(root, 'tools.sock')
    await server.listen(socket)
    server.bind(handlers)
    // Params before the id, as Claude's client writes them, with an "id" inside the arguments.
    const out = await relay(socket, 'run-42', [
      { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { method: 'tools/call', params: { name: 'start_side_session', arguments: { prompt: 'Fix "quotes" and\nnewlines', id: 99 } }, jsonrpc: '2.0', id: 1 },
      { jsonrpc: '2.0', id: 'two', method: 'tools/call', params: { name: 'list_side_sessions', arguments: {} } },
    ])
    const byId = new Map(out.map((m) => [m['id'], m]))
    expect(out).toHaveLength(3)
    expect(byId.get(0)).toMatchObject({ result: { serverInfo: { name: 'orbit', version: '9.9.9' } } })
    expect(byId.get(1)).toEqual({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'started under run-42: Fix "quotes" and\nnewlines' }] } })
    expect(byId.get('two')).toMatchObject({ result: { content: [{ type: 'text', text: 'children of run-42' }] } })
  })

  it('a slow call never holds up the calls behind it: they go to Orbit at once and are answered as they finish', async () => {
    const socket = join(root, 'tools.sock')
    await server.listen(socket)
    const slow = deferred()
    server.bind({
      ...handlers,
      start: async () => {
        await slow.promise
        return 'started'
      },
      list: async () => 'listed',
      cost: async () => 'cost',
      notify: async () => 'notified',
    })
    // The start finishes only once the list's answer was printed: had the relay held the list behind it, neither would end.
    const out = await relay(
      socket,
      'run-1',
      [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'start_side_session', arguments: { prompt: 'x' } } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_side_sessions' } },
      ],
      (m) => m['id'] === 2 && slow.resolve(),
    )
    expect(out.map((m) => m['id'])).toEqual([2, 1])
  })

  it('a message Orbit is not reading yet (bigger than a socket buffer) never holds up the next call, and reaches Orbit whole', async () => {
    // A peer that leaves the first connection unread until the second call is answered: a relay that blocked writing
    // the first message would never send the second, and neither would end.
    const socket = join(root, 'peer.sock')
    const prompt = 'p'.repeat(300_000)
    const connections: Socket[] = []
    const answer = (s: Socket) =>
      readFirstLine(s, { maxBytes: 1_000_000, ms: 10_000 }, (line) => {
        const { message } = JSON.parse(line) as { message: { id: number; params: { arguments?: { prompt?: string } } } }
        s.end(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { got: message.params.arguments?.prompt?.length ?? 0 } })}\n`)
      })
    const peer = createServer((s) => {
      connections.push(s)
      if (connections.length === 1) s.pause()
      else answer(s)
    })
    await new Promise<void>((done) => peer.listen(socket, done))
    try {
      const out = await relay(
        socket,
        'run-1',
        [
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'start_side_session', arguments: { prompt } } },
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_side_sessions', arguments: {} } },
        ],
        (m) => {
          if (m['id'] !== 2) return
          answer(connections[0]!)
          connections[0]!.resume()
        },
      )
      expect(out).toEqual([
        { jsonrpc: '2.0', id: 2, result: { got: 0 } },
        { jsonrpc: '2.0', id: 1, result: { got: prompt.length } },
      ])
    } finally {
      peer.close()
    }
  })

  it('before the tools are bound, a call says Orbit is still starting', async () => {
    const socket = join(root, 'tools.sock')
    await server.listen(socket)
    const [res] = await relay(socket, 'run-1', [{ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_side_sessions' } }])
    expect(res).toEqual({ jsonrpc: '2.0', id: 5, result: { content: [{ type: 'text', text: 'Orbit is still starting; try again in a moment' }], isError: true } })
  })

  it('with Orbit unreachable, a request gets an error naming why under its own id, and a notification nothing', async () => {
    const out = await relay(join(root, 'nobody.sock'), 'run-1', [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { method: 'tools/call', params: { arguments: { id: 'inner' } }, jsonrpc: '2.0', id: 'outer' },
    ])
    expect(out).toEqual([{ jsonrpc: '2.0', id: 'outer', error: { code: -32000, message: 'Orbit did not answer (it is not reachable; is Orbit running?).' } }])
  })

  it.each([
    ['nothing (quitting mid-call, or a message too big)', ''],
    ['a cut answer (no newline)', '{"jsonrpc":"2.0","id":9,"result":{"content":[{"type":"text","text":"1. Fix'],
  ])('when Orbit closes the connection after %s, a request gets an error saying a start may have happened, never a broken line', async (_what, sent) => {
    const socket = join(root, 'closes.sock')
    const closer = createServer((s) => s.once('data', () => s.end(sent)))
    await new Promise<void>((done) => closer.listen(socket, done))
    try {
      const out = await relay(socket, 'run-1', [
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'start_side_session', arguments: { prompt: 'x' } } },
      ])
      expect(out).toEqual([
        {
          jsonrpc: '2.0',
          id: 9,
          error: {
            code: -32000,
            message:
              'Orbit did not answer (it closed the connection without an answer; if this was start_side_session or send_to_session, it may have gone through, so check list_side_sessions before trying again).',
          },
        },
      ])
    } finally {
      closer.close()
    }
  })

  it('closes a connection unanswered, the tools never called, for a line that is not its envelope or names no run id', async () => {
    const socket = join(root, 'tools.sock')
    await server.listen(socket)
    const called: string[] = []
    server.bind({ ...handlers, start: async (runId) => (called.push(runId), 'x'), list: async (runId) => (called.push(runId), 'x'), cost: async (runId) => (called.push(runId), 'x') })
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_side_sessions' } }
    const send = (line: string) =>
      new Promise<string>((done, fail) => {
        let got = ''
        const c = connect(socket, () => c.write(`${line}\n`))
        c.setEncoding('utf8')
        c.on('data', (d: string) => (got += d))
        c.on('close', () => done(got))
        c.on('error', fail)
      })
    for (const line of ['not json', JSON.stringify({ orbit: 2, run: 'run-1', message: call }), JSON.stringify({ orbit: 1, run: 'a_b', message: call }), JSON.stringify({ orbit: 1, run: 7, message: call })]) {
      expect(await send(line), line).toBe('')
    }
    expect(called).toEqual([])
    // A well-formed one is answered, for the run it names.
    expect(JSON.parse(await send(JSON.stringify({ orbit: 1, run: 'run-1', message: call })))).toMatchObject({ id: 1, result: { content: [{ text: 'x' }] } })
    expect(called).toEqual(['run-1'])
  })

  it('listens only on a path a Unix socket can take, and says whether it listens', async () => {
    expect(server.listening).toBe(false)
    await expect(server.listen(join(root, 'x'.repeat(120), 'tools.sock'))).rejects.toThrow(/too long for a Unix socket/)
    expect(server.listening).toBe(false)
    await server.listen(join(root, 'tools.sock'))
    expect(server.listening).toBe(true)
    server.close()
    expect(server.listening).toBe(false)
  })

  it('refuses to start for a run id that is not one, or a wait that is not a number of seconds', async () => {
    for (const args of [['a_b', '300'], ['run-1'], ['run-1', '0'], ['run-1', 'x'], ['run-1', '999999']]) {
      const child = spawn('/usr/bin/perl', [RELAY, join(root, 'tools.sock'), ...args], { stdio: 'ignore' })
      expect(await new Promise((done) => child.on('close', done)), args.join(' ')).toBe(2)
    }
  })

  it('a call Orbit takes longer than WAIT over gets an error saying a start may have happened', async () => {
    const socket = join(root, 'tools.sock')
    await server.listen(socket)
    const never = deferred<string>()
    server.bind({ ...handlers, start: () => never.promise, list: () => never.promise, cost: () => never.promise })
    try {
      const out = await relay(socket, 'run-1', [{ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'start_side_session', arguments: { prompt: 'x' } } }], undefined, 1)
      expect(out).toEqual([
        {
          jsonrpc: '2.0',
          id: 3,
          error: {
            code: -32000,
            message:
              'Orbit did not answer (it took longer than 1 s; if this was start_side_session or send_to_session, it may have gone through, so check list_side_sessions before trying again).',
          },
        },
      ])
    } finally {
      never.resolve('x')
    }
  })

  it('passes a batch (an array) through and prints its answers as one array; unreachable, one array of errors', async () => {
    const socket = join(root, 'tools.sock')
    await server.listen(socket)
    server.bind(handlers)
    const batch = [
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_side_sessions' } },
    ]
    const [answered] = await relay(socket, 'run-7', [batch])
    expect(answered).toEqual([
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'children of run-7' }] } },
    ])
    const [errors] = await relay(join(root, 'nobody.sock'), 'run-7', [batch])
    expect((errors as unknown as { id: number }[]).map((e) => e.id)).toEqual([1, 2])
  })

  it('open writes the relay (0755) where every run\'s server names it, and listens on the socket it names', async () => {
    await server.open()
    server.bind(handlers)
    expect(readFileSync(sessionToolsRelayPath(), 'utf8')).toBe(readFileSync(RELAY, 'utf8'))
    expect(statSync(sessionToolsRelayPath()).mode & 0o777).toBe(0o755)
    expect(statSync(sessionToolsSocketPath()).mode & 0o777).toBe(0o600)
    const { command, args } = sessionToolsServer('run-3', 'gemini')
    expect(command).toBe('/usr/bin/perl')
    expect(args).toEqual([sessionToolsRelayPath(), sessionToolsSocketPath(), 'run-3', String(relayWaitS('gemini'))])
    const [res] = await relay(sessionToolsSocketPath(), 'run-3', [{ jsonrpc: '2.0', id: 1, method: 'ping' }])
    expect(res).toEqual({ jsonrpc: '2.0', id: 1, result: {} })
    expect(logs).toEqual([])
  })
})

describe('shift workers on the session tools socket', () => {
  const CAP = 'Cap_-0123456789abcdefghijklmnopqrstuvwxyzAB'
  /** What the bound reporter heard, call by call. */
  const reports: { run: string; cap: string; tool: unknown; args: Record<string, unknown> }[] = []
  const sessionCalls: string[] = []
  const report: ShiftReporter = (run, cap, tool, args) => {
    if (!SHIFT_TOOL_NAMES.includes(tool as string)) return null
    reports.push({ run, cap, tool, args })
    return Promise.resolve(`reported ${String(tool)} for ${run}`)
  }

  beforeEach(async () => {
    reports.length = 0
    sessionCalls.length = 0
    await server.listen(join(root, 'tools.sock'))
    server.bind({ ...handlers, list: async (runId) => (sessionCalls.push(runId), `children of ${runId}`), start: async (runId) => (sessionCalls.push(runId), 'started') })
  })

  /** One envelope on a connection of its own: the parsed answer, or null when Orbit closed it unanswered. */
  const send = (envelope: object) =>
    new Promise<Record<string, unknown> | null>((done, fail) => {
      let got = ''
      const c = connect(join(root, 'tools.sock'), () => c.write(`${JSON.stringify(envelope)}\n`))
      c.setEncoding('utf8')
      c.on('data', (d: string) => (got += d))
      c.on('close', () => done(got === '' ? null : (JSON.parse(got) as Record<string, unknown>)))
      c.on('error', fail)
    })
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
  const callOf = (name: string, args: object = {}) => ({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
  const toolNames = (answer: Record<string, unknown> | null) => (answer as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name)

  it('an envelope with a capability reaches the shift reporter with its run and capability, and lists only the reporting tools', async () => {
    server.bindShifts({ report, isWorker: (run) => run === 'worker-1' })
    expect(toolNames(await send({ orbit: 1, run: 'worker-1', cap: CAP, message: list }))).toEqual(['checkpoint', 'ask_decision', 'submit_result'])
    expect(await send({ orbit: 1, run: 'worker-1', cap: CAP, message: callOf('checkpoint', { note: 'Halfway' }) })).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: { content: [{ type: 'text', text: 'reported checkpoint for worker-1' }] },
    })
    expect(reports).toEqual([{ run: 'worker-1', cap: CAP, tool: 'checkpoint', args: { note: 'Halfway' } }])
    // A session tool through the capability is not one of the reporting server's.
    expect(await send({ orbit: 1, run: 'worker-1', cap: CAP, message: callOf('start_side_session', { prompt: 'x' }) })).toEqual({
      jsonrpc: '2.0',
      id: 2,
      error: { code: -32602, message: 'Unknown tool "start_side_session"' },
    })
    expect(sessionCalls).toEqual([])
  })

  it('an invalid capability closes the connection unanswered, the reporter never called', async () => {
    server.bindShifts({ report, isWorker: (run) => run === 'worker-1' })
    for (const cap of ['a'.repeat(31), 'a'.repeat(129), `${'a'.repeat(40)}!`, `${'a'.repeat(40)} `, `${'a'.repeat(40)}\n`, '', 7, null, { cap: CAP }]) {
      expect(await send({ orbit: 1, run: 'worker-1', cap, message: callOf('checkpoint', { note: 'x' }) }), JSON.stringify(cap)).toBeNull()
    }
    expect(reports).toEqual([])
    expect(sessionCalls).toEqual([])
    // The shortest and longest capabilities it takes.
    for (const cap of ['a'.repeat(32), 'a'.repeat(128)]) expect(toolNames(await send({ orbit: 1, run: 'worker-1', cap, message: list }))).toHaveLength(3)
  })

  it('a worker without a capability sees no tools and every call is refused, never reaching the session tools', async () => {
    server.bindShifts({ report, isWorker: (run) => run === 'worker-1' })
    expect(toolNames(await send({ orbit: 1, run: 'worker-1', message: list }))).toEqual([])
    expect(await send({ orbit: 1, run: 'worker-1', message: callOf('list_side_sessions') })).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: { content: [{ type: 'text', text: 'A shift worker has only its reporting tools' }], isError: true },
    })
    expect(sessionCalls).toEqual([])
    expect(reports).toEqual([])
  })

  it('any other run still gets the session tools', async () => {
    server.bindShifts({ report, isWorker: (run) => run === 'worker-1' })
    expect(toolNames(await send({ orbit: 1, run: 'run-1', message: list }))).toEqual([...TOOL_NAMES])
    expect(await send({ orbit: 1, run: 'run-1', message: callOf('list_side_sessions') })).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: { content: [{ type: 'text', text: 'children of run-1' }] },
    })
    expect(sessionCalls).toEqual(['run-1'])
  })

  it('before the dispatcher binds, a reporting call says Orbit is still starting, and a run without a capability gets the session tools', async () => {
    expect(await send({ orbit: 1, run: 'worker-1', cap: CAP, message: callOf('submit_result', { summary: 'x' }) })).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: { content: [{ type: 'text', text: 'Orbit is still starting; try again in a moment' }], isError: true },
    })
    expect(toolNames(await send({ orbit: 1, run: 'worker-1', message: list }))).toEqual([...TOOL_NAMES])
    expect(reports).toEqual([])
  })
})
