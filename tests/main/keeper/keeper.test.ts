// @vitest-environment node
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { attachKept, discardKeeper, keeperAlive, KeptChild as KeptChildClass, listKeepers, readDeadKeeper, sourceKeeperLaunch, spawnConfirmed, spawnKept, type KeptChild } from '../../../src/main/keeper/client'
import { keptClaudeArgs, parseClientMessage, rawInputRefusal, startClaudeKeeper, type KeeperDeps } from '../../../src/main/keeper/keeper'
import type { Notify } from '../../../src/main/keeper/notify'
import { workNoticeEnabled } from '../../../src/shared/workNotices'
import type { KeptClaudeChild } from '../../../src/main/providers/claude/args'
import { KEEPER_FILES, KEEPER_PROTOCOL, keeperDir, keeperSocket, keeperWriter, newKeeperGen, parseKeeperBuffer, type KeeperHello, type KeeperMeta } from '../../../src/main/keeper/protocol'
import { fakeJobs } from '../../fakeJobs'
import { alive, killAll, shortOrbitHome, waitForPid, waitUntil } from '../../processes'
import { fakeClaudeBin } from '../../fixtures/nodeLauncher'
import { parseJsonObject } from '../../../src/main/jsonl'

const ROOT = resolve(__dirname, '../../..')
/** The fake claude as the executable a keeper runs as its claude CLI. */
const FAKE_BIN = fakeClaudeBin()
/** TypeScript scripts under Node, as `pnpm acceptance` runs them. */
const TS_NODE = ['--experimental-transform-types', '--no-warnings', '--import', join(ROOT, 'scripts/ts-resolve.mjs')]
/** The keeper run from its TypeScript source. */
const LAUNCH = sourceKeeperLaunch()
const SESSION = '0f0f0f0f-0000-4000-8000-000000000001'
/** The kept child's typed launch; the fake ignores the command line the keeper builds from it. */
const CHILD: KeptClaudeChild = { model: 'claude-opus-5-5', effort: 'high', fast: false, permissionProfile: 'auto', resume: false }
const TITLE = 'Fix login'

type Json = Record<string, unknown>

let home: string
let priorHome: string | undefined
/** Every process a test started, killed in afterEach if still alive. */
let pids: number[]
let clients: KeptChild[]
/** The in-process keepers' exits still pending. */
let exits: Promise<number>[]

beforeEach(() => {
  priorHome = process.env['ORBIT_HOME']
  home = shortOrbitHome()
  process.env['ORBIT_HOME'] = home
  pids = []
  clients = []
  exits = []
})

afterEach(async () => {
  for (const c of clients) await c.detach()
  await killAll(pids)
  await Promise.race([Promise.all(exits), new Promise((r) => setTimeout(r, 3000))])
  if (priorHome === undefined) delete process.env['ORBIT_HOME']
  else process.env['ORBIT_HOME'] = priorHome
  rmSync(home, { recursive: true, force: true })
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** One keeper: its run and generation. */
interface Kept {
  runId: string
  gen: string
}
const readMeta = (k: Kept): KeeperMeta => JSON.parse(readFileSync(join(keeperDir(k.runId, k.gen), KEEPER_FILES.meta), 'utf8')) as KeeperMeta
/** The numbers of the lines buffer.jsonl holds unacked. */
const bufferNs = (k: Kept): number[] => parseKeeperBuffer(readFileSync(join(keeperDir(k.runId, k.gen), KEEPER_FILES.buffer), 'utf8')).map((l) => l.n)

interface Started extends Kept {
  notes: string[][]
  jobsCalls: string[]
  exited: Promise<number>
  childPid: number
}

/** A keeper in this process (its child a real fake-claude process), with its outside world injected. */
async function startKeeper(deps: Partial<KeeperDeps> = {}, jobsCheckMs = 60_000, at?: Kept): Promise<Started> {
  const runId = at?.runId ?? randomUUID()
  const gen = at?.gen ?? newKeeperGen()
  const notes: string[][] = []
  const jobsCalls: string[] = []
  let exit!: (code: number) => void
  const exited = new Promise<number>((r) => (exit = r))
  exits.push(exited)
  await startClaudeKeeper(
    { runId, gen, sessionId: SESSION, title: TITLE, bin: FAKE_BIN, child: CHILD, cwd: home, jobsCheckMs },
    {
      notify: (title, body, key) => { if (workNoticeEnabled(key, null)) notes.push([title, body]) },
      // A job running by default, so a detached idle child stays; tests of the idle end override it.
      pendingJobs: async (sessionId) => {
        jobsCalls.push(sessionId)
        return fakeJobs(1)
      },
      exit,
      log: () => {},
      ...deps,
    },
  )
  const childPid = readMeta({ runId, gen }).childPid!
  pids.push(childPid)
  return { runId, gen, notes, jobsCalls, exited, childPid }
}

interface Attached {
  child: KeptChild
  lines: { n: number; m: Json; buffered: boolean }[]
}

async function attach(k: Kept): Promise<Attached> {
  const child = await attachKept(k.runId, k.gen)
  clients.push(child)
  const lines: Attached['lines'] = []
  child.on('out', (n: number, line: string, buffered: boolean) => lines.push({ n, m: JSON.parse(line) as Json, buffered }))
  return { child, lines }
}

const userLine = (text: string) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`
const fakeLine = (m: Json) => `${JSON.stringify({ type: 'fake', ...m })}\n`
const types = (a: Attached) => a.lines.map((l) => l.m['type'])

/** Hold the fake at its first assistant line until the client has left, even if the test missed a timer tick. */
async function detachDuringTurn(k: Started, a: Attached, ticks: number, ack?: number): Promise<void> {
  a.child.stdin.write(userLine(`after-detach ${ticks}`))
  await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant']), k.exited)
  if (ack !== undefined) a.child.ack(ack)
  await a.child.detach()
  process.kill(k.childPid, 'SIGUSR2')
}

describe('claude keeper', () => {
  it('does not spawn in a folder replaced during keeper startup', async () => {
    await expect(startClaudeKeeper({
      runId: randomUUID(), gen: newKeeperGen(), sessionId: SESSION, title: TITLE,
      bin: FAKE_BIN, child: CHILD, cwd: home, cwdId: '0:0:0', jobsCheckMs: 60_000,
    })).rejects.toThrow('folder changed')
  })

  it('bounds the socket queue until the reader drains the replay, then sends live output and exit in order', async () => {
    const path = keeperSocket(randomUUID(), newKeeperGen())
    mkdirSync(join(home, 'run'), { recursive: true })
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(path, resolve))
    const connected = once(server, 'connection')
    const reader = connect(path)
    const [writer] = await connected as [Socket]
    try {
      const line = 'x'.repeat(32 * 1024)
      const replay = Array.from({ length: 256 }, (_, n) => ({ n: n + 1, line }))
      const hello: KeeperHello = { t: 'hello', protocol: KEEPER_PROTOCOL, childPid: 1, busy: true, exited: null, open: [] }
      const send = keeperWriter(writer, hello, replay.values(), [writer])
      send({ t: 'out', n: 257, line: 'live' })
      send({ t: 'exit', code: 0, signal: null })
      expect(writer.writableNeedDrain).toBe(true)
      expect(writer.writableLength).toBeLessThanOrEqual(writer.writableHighWaterMark + line.length + 64)
      const received: string[] = []
      reader.setEncoding('utf8')
      reader.on('data', (text: string) => received.push(text))
      await once(reader, 'end')
      const messages = received.join('').trimEnd().split('\n').map((raw) => JSON.parse(raw) as Json)
      expect(messages[0]).toEqual(hello)
      expect(messages.slice(1, -1).map((m) => m.n)).toEqual([...replay.map((l) => l.n), 257])
      expect(messages.at(-1)).toEqual({ t: 'exit', code: 0, signal: null })
    } finally {
      reader.destroy()
      writer.destroy()
      server.close()
    }
  })

  it("passes the child's stdout lines through, numbered from 1", async () => {
    const k = await startKeeper()
    const a = await attach(k)
    expect(a.child.hello).toMatchObject({ protocol: KEEPER_PROTOCOL, childPid: k.childPid, busy: false, exited: null })
    expect(a.child.pid).toBe(k.childPid)
    a.child.stdin.write(userLine('hi'))
    await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant', 'result']), k.exited)
    expect(a.lines.map((l) => l.n)).toEqual([1, 2, 3])
    expect(a.lines[1]!.m).toMatchObject({ message: { content: [{ text: 'echo: hi' }] } })
    // The child runs the claude it was given with the command line the keeper built from the typed launch.
    const { stdout } = await promisify(execFile)('ps', ['-ww', '-o', 'command=', '-p', String(k.childPid)])
    const cfg = { runId: k.runId, gen: k.gen, sessionId: SESSION, title: TITLE, bin: FAKE_BIN, child: CHILD, cwd: home, jobsCheckMs: 60_000 }
    expect(stdout.trim().endsWith([FAKE_BIN, ...keptClaudeArgs(cfg)].join(' '))).toBe(true)
    expect(keptClaudeArgs(cfg)).toEqual(expect.arrayContaining(['--session-id', SESSION, '--model', CHILD.model]))
  })

  it('drops acked lines from the buffer and replays only unacked ones, in order, on the next hello', async () => {
    const k = await startKeeper()
    const a = await attach(k)
    a.child.stdin.write(userLine('hi'))
    await waitUntil(() => expect(a.lines).toHaveLength(3), k.exited)
    expect(bufferNs(k)).toEqual([1, 2, 3])
    a.child.ack(1)
    await waitUntil(() => expect(bufferNs(k)).toEqual([2, 3]), k.exited)
    await a.child.detach()

    const b = await attach(k)
    // The keeper had written 3 lines when b connected: those it replays are marked buffered.
    expect(b.child.hello?.keptThrough).toBe(3)
    await waitUntil(() => expect(b.lines.map((l) => l.n)).toEqual([2, 3]), k.exited)
    b.child.ack(3)
    await waitUntil(() => expect(bufferNs(k)).toEqual([]), k.exited)
    // Numbering carries on across clients.
    b.child.stdin.write(userLine('again'))
    await waitUntil(() => expect(b.lines.map((l) => l.n)).toEqual([2, 3, 4, 5, 6]), k.exited)
    expect(b.lines.map((l) => l.buffered)).toEqual([true, true, false, false, false])
    b.child.ack(6)
    await b.child.detach()

    const c = await attach(k)
    expect(c.child.hello?.keptThrough).toBe(6)
    c.child.stdin.write(userLine('third'))
    await waitUntil(() => expect(c.lines.map((l) => l.n)).toEqual([7, 8, 9]), k.exited)
    expect(c.lines.every((l) => !l.buffered)).toBe(true)
  })

  it('stamps each line with when the keeper received it, in its envelope and its buffer, so a replay knows when it happened', async () => {
    const k = await startKeeper()
    const a = await attach(k)
    const times: (number | undefined)[] = []
    a.child.on('out', (_n: number, _line: string, _buffered: boolean, at?: number) => times.push(at))
    const before = Date.now()
    a.child.stdin.write(userLine('hi'))
    await waitUntil(() => expect(times).toHaveLength(3), k.exited)
    const after = Date.now()
    for (const at of times) expect(at).toBeGreaterThanOrEqual(before)
    for (const at of times) expect(at).toBeLessThanOrEqual(after)
    const kept = parseKeeperBuffer(readFileSync(join(keeperDir(k.runId, k.gen), KEEPER_FILES.buffer), 'utf8'))
    expect(kept.map((l) => l.at)).toEqual(times)
    await a.child.detach()

    // Replayed to the next client with the time it was received, not when it is sent again.
    const b = await attach(k)
    const again: (number | undefined)[] = []
    b.child.on('out', (_n: number, _line: string, _buffered: boolean, at?: number) => again.push(at))
    await waitUntil(() => expect(again).toEqual(times), k.exited)
  })

  it('refuses a second client while one is attached', async () => {
    const k = await startKeeper()
    const a = await attach(k)
    await expect(attachKept(k.runId, k.gen)).rejects.toThrow(/another client/i)
    // The first client is untouched.
    a.child.stdin.write(userLine('still here'))
    await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant', 'result']), k.exited)
  })

  it('tracks busy from a user message to its result', async () => {
    const k = await startKeeper()
    const a = await attach(k)
    a.child.stdin.write(userLine('hold'))
    await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant']), k.exited)
    a.child.ack(2)
    await a.child.detach()

    const b = await attach(k)
    expect(b.child.hello?.busy).toBe(true)
    b.child.stdin.write(fakeLine({ do: 'result' }))
    await waitUntil(() => expect(types(b)).toEqual(['result']), k.exited)
    b.child.ack(3)
    await b.child.detach()

    const c = await attach(k)
    expect(c.child.hello?.busy).toBe(false)
  })

  it('re-sends an open can_use_tool request on hello until a control_response is written', async () => {
    const k = await startKeeper()
    const a = await attach(k)
    a.child.stdin.write(userLine('ask'))
    await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant', 'control_request']), k.exited)
    a.child.ack(3)
    await a.child.detach()

    // Acked, but still open: re-sent with its own number, and named open in hello.
    const b = await attach(k)
    expect(b.child.hello?.open).toEqual(['req-1'])
    await waitUntil(() => expect(b.lines).toHaveLength(1), k.exited)
    expect(b.lines[0]).toMatchObject({ n: 3, m: { type: 'control_request', request_id: 'req-1' } })
    const allow = JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'req-1', response: { behavior: 'allow', updatedInput: {} } } })
    expect(await b.child.answerIfOpen(3, allow)).toBe(true)
    await waitUntil(() => expect(types(b)).toEqual(['control_request', 'result']), k.exited)
    b.child.ack(4)
    await b.child.detach()

    // Answered: neither re-sent nor open. What the keeper re-sends comes first on hello, so once the next turn's
    // lines arrive, nothing else came before them.
    const c = await attach(k)
    expect(c.child.hello?.open).toEqual([])
    c.child.stdin.write(userLine('next'))
    await waitUntil(() => expect(types(c)).toEqual(['system', 'assistant', 'result']), k.exited)
    expect(c.lines.map((l) => l.n)).toEqual([5, 6, 7])
  })

  it('takes an answer to a permission request only through answer, while raw input still carries messages and control requests', async () => {
    const logs: string[] = []
    const k = await startKeeper({ log: (m) => logs.push(m) })
    const a = await attach(k)
    a.child.stdin.write(userLine('ask'))
    await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant', 'control_request']), k.exited)
    const allow = JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'req-1', response: { behavior: 'allow', updatedInput: {} } } })
    const failed = JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: 'req-1', error: 'no' } })
    // Both answers on the raw path are dropped; the interrupt behind them reaches the child, which answers it. Had
    // either answer reached it, its turn's result would have come first.
    a.child.stdin.write(`${allow}\n${failed}\n`)
    a.child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'orbit-interrupt-1', request: { subtype: 'interrupt' } })}\n`)
    await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant', 'control_request', 'control_response']), k.exited)
    expect(a.lines[3]?.m).toMatchObject({ response: { subtype: 'success', request_id: 'orbit-interrupt-1' } })
    expect(logs.filter((l) => l.startsWith('dropped a client input line'))).toHaveLength(2)
    // Still open, so the same answer through answer goes on, once, and ends the turn.
    expect(await a.child.answerIfOpen(3, allow)).toBe(true)
    await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant', 'control_request', 'control_response', 'result']), k.exited)
    expect(a.lines[4]?.m).toMatchObject({ result: 'answered' })
    // A user message on the raw path starts the next turn.
    a.child.stdin.write(userLine('next'))
    await waitUntil(() => expect(types(a).slice(5)).toEqual(['system', 'assistant', 'result']), k.exited)
  })

  it('refuses a decision when the turn ended without an explicit cancellation', async () => {
    const k = await startKeeper()
    const a = await attach(k)
    a.child.stdin.write(userLine('ask'))
    await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant', 'control_request']), k.exited)
    a.child.stdin.write('{"type":"fake","do":"result"}\n')
    await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant', 'control_request', 'result']), k.exited)
    expect(await a.child.answerIfOpen(3, '{"type":"control_response","response":{"request_id":"req-1"}}')).toBe(false)
    await a.child.detach()
    const next = await attach(k)
    expect(next.child.hello?.open).toEqual([])
  })

  it('forwards a phone decision only for the exact open line, once', async () => {
    const k = await startKeeper()
    const a = await attach(k)
    a.child.stdin.write(userLine('ask'))
    await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant', 'control_request']), k.exited)
    const line = JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'req-1', response: { behavior: 'deny' } } })
    expect(await a.child.answerIfOpen(2, line)).toBe(false)
    expect(await a.child.answerIfOpen(3, line)).toBe(true)
    expect(await a.child.answerIfOpen(3, line)).toBe(false)
    await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant', 'control_request', 'result']), k.exited)
  })

  it('with no client, a new can_use_tool request posts one notification', async () => {
    const k = await startKeeper()
    const a = await attach(k)
    a.child.stdin.write(userLine('ask 300'))
    await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant']), k.exited)
    await a.child.detach()
    await waitUntil(() => expect(k.notes).toEqual([['Orbit', `${TITLE} needs you`]]), k.exited)

    // Reattaching and leaving again does not post it twice. The keeper takes a new client only once it handled the
    // last one leaving, which is when it would notify.
    const b = await attach(k)
    await waitUntil(() => expect(types(b)).toContain('control_request'), k.exited)
    await b.child.detach()
    await attach(k)
    expect(k.notes).toHaveLength(1)
  })

  it('a request still open when the client leaves posts its notification then', async () => {
    const k = await startKeeper()
    const a = await attach(k)
    a.child.stdin.write(userLine('ask'))
    await waitUntil(() => expect(types(a)).toContain('control_request'), k.exited)
    expect(k.notes).toEqual([])
    await a.child.detach()
    await waitUntil(() => expect(k.notes).toEqual([['Orbit', `${TITLE} needs you`]]), k.exited)
  })

  it('classifies an open Claude question separately from a tool approval when detached', async () => {
    const notify = vi.fn<Notify>()
    const k = await startKeeper({ notify })
    const a = await attach(k)
    a.child.stdin.write(userLine('ask'))
    await waitUntil(() => expect(types(a)).toContain('control_request'), k.exited)
    a.child.stdin.write(fakeLine({ do: 'line', line: {
      type: 'control_request', request_id: 'question', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion' },
    } }))
    await waitUntil(() => expect(a.lines.at(-1)?.m['request_id']).toBe('question'), k.exited)
    expect(notify).not.toHaveBeenCalled()
    await a.child.detach()
    await waitUntil(() => expect(notify.mock.calls).toEqual([
      ['Orbit', `${TITLE} needs you`, 'notices.approval'],
      ['Orbit', `${TITLE} needs you`, 'notices.blocked'],
    ]), k.exited)
  })

  it.each([true, false])('notifies a result at disconnect only if the client missed it (acknowledged %s)', async acknowledged => {
    const notify = vi.fn<Notify>()
    const k = await startKeeper({ notify })
    const a = await attach(k)
    a.child.stdin.write(userLine('hi'))
    await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant', 'result']), k.exited)
    expect(notify).not.toHaveBeenCalled()
    a.child.ack(acknowledged ? 3 : 2)
    await a.child.detach()
    await waitUntil(() => expect(k.jobsCalls).toHaveLength(1), k.exited)
    const b = await attach(k)
    await b.child.detach()
    await waitUntil(() => expect(k.jobsCalls).toHaveLength(2), k.exited)
    expect(notify.mock.calls).toEqual(acknowledged ? [] : [['Orbit', `${TITLE} · Turn finished`, 'notices.finished']])
  })

  it("with no client, a finished turn with no background jobs ends the child's stdin at once", async () => {
    const notify = vi.fn<Notify>()
    const k = await startKeeper({
      notify,
      pendingJobs: async (sessionId) => {
        k.jobsCalls.push(sessionId)
        return []
      },
    })
    const a = await attach(k)
    await detachDuringTurn(k, a, 3)
    // The fake exits when its stdin ends; the keeper follows.
    expect(await k.exited).toBe(0)
    expect(notify).toHaveBeenCalledExactlyOnceWith('Orbit', `${TITLE} · Turn finished`, 'notices.finished')
    expect(k.jobsCalls).toEqual([SESSION])
    expect(alive(k.childPid)).toBe(false)
    expect((await readDeadKeeper(k.runId, k.gen))?.exited).toMatchObject({ code: 0, signal: null })
  })

  it('with background jobs pending, waits and checks again every jobsCheckMs', async () => {
    let calls = 0
    const k = await startKeeper({ pendingJobs: async () => (++calls < 3 ? fakeJobs(1) : []) }, 100)
    const a = await attach(k)
    await detachDuringTurn(k, a, 2)
    await waitUntil(() => expect(calls).toBe(1), k.exited)
    expect(alive(k.childPid)).toBe(true)
    expect(await k.exited).toBe(0)
    expect(calls).toBe(3)
  })

  it('with a client attached, a finished turn leaves the child running', async () => {
    const k = await startKeeper({ pendingJobs: async () => [] })
    const a = await attach(k)
    a.child.stdin.write(userLine('hi'))
    await waitUntil(() => expect(types(a)).toContain('result'), k.exited)
    await new Promise((r) => setTimeout(r, 150))
    expect(alive(k.childPid)).toBe(true)
  })

  it('when the child exits with a client attached, sends exit and the keeper exits', async () => {
    const k = await startKeeper()
    const a = await attach(k)
    const closed = new Promise<[number | null, string | null]>((r) => a.child.on('close', (code: number | null, signal: string | null) => r([code, signal])))
    a.child.stdin.write(fakeLine({ do: 'exit', code: 3 }))
    expect(await closed).toEqual([3, null])
    expect(await k.exited).toBe(0)
    expect(existsSync(keeperSocket(k.runId, k.gen))).toBe(false)
    expect(JSON.parse(readFileSync(join(keeperDir(k.runId, k.gen), KEEPER_FILES.exit), 'utf8'))).toMatchObject({ code: 3, signal: null })
  })

  it('when the child exits with no client, the keeper exits and leaves unacked lines and exit to read', async () => {
    const k = await startKeeper({ pendingJobs: async () => [] })
    const a = await attach(k)
    a.child.stdin.write(fakeLine({ do: 'stderr', text: 'a warning' }))
    await detachDuringTurn(k, a, 2, 1)
    expect(await k.exited).toBe(0)

    const dead = await readDeadKeeper(k.runId, k.gen)
    expect(dead?.lines.map((l) => [l.n, (JSON.parse(l.line) as Json)['type']])).toEqual([
      [2, 'assistant'],
      [3, 'assistant'],
      [4, 'assistant'],
      [5, 'result'],
    ])
    expect(dead?.exited).toMatchObject({ code: 0, signal: null })
    expect(new Date(dead!.exited!.at).getTime()).toBeGreaterThan(Date.now() - 10_000)
    expect(dead?.meta).toMatchObject({ runId: k.runId, sessionId: SESSION, childPid: k.childPid, protocol: KEEPER_PROTOCOL })
    expect(readFileSync(join(keeperDir(k.runId, k.gen), KEEPER_FILES.stderr), 'utf8')).toContain('a warning')
    expect(await listKeepers()).toEqual([k.runId])
  })

  it('kill reaches the child', async () => {
    const k = await startKeeper()
    const a = await attach(k)
    const closed = new Promise<[number | null, string | null]>((r) => a.child.on('close', (code: number | null, signal: string | null) => r([code, signal])))
    expect(a.child.kill('SIGTERM')).toBe(true)
    expect(await closed).toEqual([null, 'SIGTERM'])
    expect(alive(k.childPid)).toBe(false)
  })

  it('a client that reads another protocol number does not attach', async () => {
    const runId = randomUUID()
    const gen = newKeeperGen()
    const sock = keeperSocket(runId, gen)
    mkdirSync(join(home, 'run'), { recursive: true })
    const server = createServer((s) => s.write(`${JSON.stringify({ t: 'hello', protocol: KEEPER_PROTOCOL + 1, childPid: 1, busy: false, exited: null, open: [] })}\n`))
    await new Promise<void>((r) => server.listen(sock, r))
    try {
      await expect(attachKept(runId, gen)).rejects.toThrow(/protocol/i)
    } finally {
      server.close()
    }
  })

  it('attaching where no keeper runs fails', async () => {
    await expect(attachKept(randomUUID(), newKeeperGen())).rejects.toThrow(/no keeper/i)
  })

  it('a socket path over the Unix limit throws', () => {
    process.env['ORBIT_HOME'] = `/tmp/${'x'.repeat(90)}`
    expect(() => keeperSocket(randomUUID(), newKeeperGen())).toThrow(/too long/)
  })

  it('rejects a run id that could escape the keepers folder', () => {
    expect(() => keeperDir('../evil', newKeeperGen())).toThrow(/Invalid run id/)
    expect(() => keeperDir(randomUUID(), '../evil')).toThrow(/Invalid keeper generation/)
  })

  it('listKeepers is empty with no keepers folder, and readDeadKeeper is null for an unknown run', async () => {
    expect(await listKeepers()).toEqual([])
    expect(await readDeadKeeper(randomUUID(), newKeeperGen())).toBeNull()
  })
})

/** A client speaking raw envelopes, so a test can send what KeptChild never would. */
async function rawClient(k: Kept): Promise<{ got: Json[]; send(line: string | Json): void; close(): void }> {
  const socket = await new Promise<Socket>((resolve, reject) => {
    const s = connect(keeperSocket(k.runId, k.gen))
    s.once('connect', () => resolve(s))
    s.once('error', reject)
  })
  const got: Json[] = []
  let buf = ''
  socket.on('data', (c) => {
    buf += c.toString()
    const parts = buf.split('\n')
    buf = parts.pop()!
    for (const p of parts) got.push(JSON.parse(p) as Json)
  })
  return {
    got,
    send: (line) => socket.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`),
    close: () => socket.end(),
  }
}

function connect_(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect(path)
    s.once('connect', () => resolve(s))
    s.once('error', reject)
  })
}

const outTypes = (got: Json[]) => got.filter((m) => m['t'] === 'out').map((m) => (JSON.parse(m['line'] as string) as Json)['type'])

describe('a keeper never dies while its child lives', () => {
  it('ignores envelopes it cannot act on (an unknown signal, a line that is not a string, bad JSON) and keeps serving', async () => {
    const logs: string[] = []
    const k = await startKeeper({ log: (m) => logs.push(m) })
    const c = await rawClient(k)
    await waitUntil(() => expect(c.got[0]).toMatchObject({ t: 'hello' }), k.exited)
    c.send({ t: 'kill', signal: 'SIGBOGUS' })
    c.send({ t: 'in', line: 42 })
    c.send({ t: 'ack', n: 'three' })
    c.send({ t: 'nope' })
    c.send('not json at all')
    c.send({ t: 'in', line: userLine('still here').trimEnd() })
    await waitUntil(() => expect(outTypes(c.got)).toEqual(['system', 'assistant', 'result']), k.exited)
    expect(alive(k.childPid)).toBe(true)
    expect(logs.filter((m) => m.startsWith('ignored a client line'))).toHaveLength(5)
    c.close()
  })

  it('keeps serving after its folder is removed: stderr and buffer writes that fail are logged', async () => {
    const logs: string[] = []
    const k = await startKeeper({ log: (m) => logs.push(m) })
    const a = await attach(k)
    rmSync(keeperDir(k.runId, k.gen), { recursive: true, force: true })
    a.child.stdin.write(fakeLine({ do: 'stderr', text: 'warn' }))
    a.child.stdin.write(userLine('hi'))
    await waitUntil(() => expect(types(a)).toEqual(['system', 'assistant', 'result']), k.exited)
    await waitUntil(() => expect(logs.some((m) => m.startsWith('writing stderr.log failed'))).toBe(true), k.exited)
    expect(alive(k.childPid)).toBe(true)
    // The exit still reaches the client, though exit.json cannot be written.
    const closed = new Promise<unknown>((r) => a.child.on('close', (code: number | null) => r(code)))
    a.child.stdin.write(fakeLine({ do: 'exit', code: 0 }))
    expect(await closed).toBe(0)
    expect(await k.exited).toBe(0)
  })

  it('passes on raw input only as Orbit writes it: no answer to a permission request, no line break, nothing but one JSON object', () => {
    const open = (id: string) => id === 'req-1'
    const line = (m: unknown) => JSON.stringify(m)
    const refusal = (raw: string) => rawInputRefusal(raw, parseJsonObject(raw), open)
    // What Orbit writes: a user message, its own control requests, an error answer to a request it does not handle.
    expect(refusal(line({ type: 'user', message: { role: 'user', content: 'Ship it' } }))).toBeNull()
    expect(refusal(line({ type: 'control_request', request_id: 'orbit-interrupt-2', request: { subtype: 'interrupt' } }))).toBeNull()
    expect(refusal(line({ type: 'control_response', response: { subtype: 'error', request_id: 'hook-9', error: 'Orbit does not handle hook_callback' } }))).toBeNull()
    // Any success answer, and an error answer to an open permission request.
    expect(refusal(line({ type: 'control_response', response: { subtype: 'success', request_id: 'req-1', response: { behavior: 'allow' } } }))).toMatch(/answers a request/)
    expect(refusal(line({ type: 'control_response', response: { subtype: 'success', request_id: 'req-7', response: { behavior: 'allow' } } }))).toMatch(/answers a request/)
    expect(refusal(line({ type: 'control_response', response: { subtype: 'error', request_id: 'req-1', error: 'no' } }))).toMatch(/permission request/)
    expect(refusal(line({ type: 'control_response', response: { subtype: 'error' } }))).toMatch(/answers a request/)
    // An answer hidden on a line of its own inside a message that parses whole.
    const answer = line({ type: 'control_response', response: { subtype: 'success', request_id: 'req-1', response: { behavior: 'allow' } } })
    expect(refusal(`{"type":"user","message":\n${answer}\n}`)).toMatch(/line break/)
    expect(refusal(`{"type":"user","message":\r${answer}\r}`)).toMatch(/line break/)
    expect(refusal(`[${answer}]`)).toMatch(/not one JSON object/)
    expect(refusal('not json')).toMatch(/not one JSON object/)
  })

  it('parses only well-formed client envelopes', () => {
    expect(parseClientMessage('{"t":"kill","signal":"SIGTERM"}')).toEqual({ t: 'kill', signal: 'SIGTERM' })
    expect(parseClientMessage('{"t":"kill","signal":"SIGBOGUS"}')).toBeNull()
    expect(parseClientMessage('{"t":"in","line":{"type":"user"}}')).toBeNull()
    expect(parseClientMessage('{"t":"ack","n":1.5}')).toBeNull()
    expect(parseClientMessage('{"t":"state"}')).toBeNull()
    expect(parseClientMessage('[1,2]')).toBeNull()
  })

  it('makes its folder 0700 on every start, writes stderr.log 0600, and logs the run id, never the title', async () => {
    const at = { runId: randomUUID(), gen: newKeeperGen() }
    mkdirSync(keeperDir(at.runId, at.gen), { recursive: true, mode: 0o755 })
    const logs: string[] = []
    const k = await startKeeper({ log: (m) => logs.push(m) }, 60_000, at)
    expect(statSync(keeperDir(k.runId, k.gen)).mode & 0o777).toBe(0o700)
    const a = await attach(k)
    a.child.stdin.write(fakeLine({ do: 'stderr', text: 'warn' }))
    a.child.stdin.write(userLine('ask'))
    await waitUntil(() => expect(types(a)).toContain('control_request'), k.exited)
    expect(statSync(join(keeperDir(k.runId, k.gen), KEEPER_FILES.stderr)).mode & 0o777).toBe(0o600)
    await a.child.detach()
    await waitUntil(() => expect(k.notes).toEqual([['Orbit', `${TITLE} needs you`]]), k.exited)
    expect(logs.some((m) => m.includes(`run ${k.runId}`))).toBe(true)
    expect(logs.some((m) => m.includes(TITLE))).toBe(false)
  })
})

describe('a keeper folder with torn files', () => {
  it('reads a torn meta.json as missing, and still has the unacked lines', async () => {
    const k = await startKeeper({ pendingJobs: async () => [] })
    const a = await attach(k)
    await detachDuringTurn(k, a, 1)
    expect(await k.exited).toBe(0)
    const dir = keeperDir(k.runId, k.gen)
    writeFileSync(join(dir, KEEPER_FILES.meta), '{"keeperPid": 12')
    const dead = await readDeadKeeper(k.runId, k.gen)
    expect(dead).toMatchObject({ meta: null, exited: { code: 0 } })
    expect(dead?.lines.map((l) => l.n)).toEqual([1, 2, 3, 4])
  })

  it('discardKeeper leaves a live keeper whose meta.json is torn, and removes a dead one', async () => {
    const live = await startKeeper()
    writeFileSync(join(keeperDir(live.runId, live.gen), KEEPER_FILES.meta), '{"keeperPid":')
    expect(await keeperAlive(live.runId, live.gen)).toBe(true)
    const forgotten: string[] = []
    const forget = (gen: string) => void forgotten.push(gen)
    expect(await discardKeeper(live.runId, forget)).toBe(false)
    expect(existsSync(keeperDir(live.runId, live.gen))).toBe(true)
    // A live keeper's handled-line cursor stays with its folder.
    expect(forgotten).toEqual([])

    const dead = { runId: randomUUID(), gen: newKeeperGen() }
    mkdirSync(keeperDir(dead.runId, dead.gen), { recursive: true })
    writeFileSync(join(keeperDir(dead.runId, dead.gen), KEEPER_FILES.meta), 'garbage')
    expect(await discardKeeper(dead.runId, forget)).toBe(true)
    expect(existsSync(join(home, 'keepers', dead.runId))).toBe(false)
    expect(forgotten).toEqual([dead.gen])
  })

  it('discardKeeper takes a pid that runs something else for gone, not for a live keeper', async () => {
    const reused = { runId: randomUUID(), gen: newKeeperGen() }
    mkdirSync(keeperDir(reused.runId, reused.gen), { recursive: true })
    // This test process runs, but it is no keeper of this run: its pid was given to something else.
    const meta: KeeperMeta = { keeperPid: process.pid, childPid: null, runId: reused.runId, sessionId: SESSION, startedAt: new Date().toISOString(), protocol: KEEPER_PROTOCOL }
    writeFileSync(join(keeperDir(reused.runId, reused.gen), KEEPER_FILES.meta), JSON.stringify(meta))
    expect(await keeperAlive(reused.runId, reused.gen)).toBe(false)
    expect(await discardKeeper(reused.runId, () => {})).toBe(true)
  })
})

describe('the buffer file', () => {
  const raw = (k: Kept) => readFileSync(join(keeperDir(k.runId, k.gen), KEEPER_FILES.buffer), 'utf8')
  const entries = (k: Kept) => raw(k).split('\n').filter(Boolean)

  it('marks a partial ack, rewrites the file once acked lines pile up, empties it once all are acked, and compacts on detach', async () => {
    const k = await startKeeper()
    const a = await attach(k)
    // 100 turns of 3 lines each (init, echo, result), at once.
    a.child.stdin.write(Array.from({ length: 100 }, (_, i) => userLine(`m${i}`)).join(''))
    await waitUntil(() => expect(a.lines).toHaveLength(300), k.exited)
    expect(entries(k)).toHaveLength(300)

    a.child.ack(10)
    await waitUntil(() => expect(raw(k)).toContain('{"acked":10}'), k.exited)
    expect(entries(k)).toHaveLength(301)
    expect(bufferNs(k)[0]).toBe(11)

    // 260 acked lines in the file: rewritten with only the 40 unacked ones.
    a.child.ack(260)
    await waitUntil(() => expect(entries(k)).toHaveLength(40), k.exited)
    expect(raw(k)).not.toContain('acked')
    expect(bufferNs(k)).toEqual(Array.from({ length: 40 }, (_, i) => 261 + i))

    a.child.ack(300)
    await waitUntil(() => expect(raw(k)).toBe(''), k.exited)

    a.child.stdin.write(userLine('more'))
    await waitUntil(() => expect(a.lines).toHaveLength(303), k.exited)
    a.child.ack(301)
    await waitUntil(() => expect(raw(k)).toContain('{"acked":301}'), k.exited)
    await a.child.detach()
    await waitUntil(() => expect(raw(k)).not.toContain('acked'), k.exited)
    expect(bufferNs(k)).toEqual([302, 303])
  })
})

describe('KeptChild', () => {
  /** A stand-in keeper on the run's socket: says hello, then records every envelope the client sends. */
  async function fakeKeeper(): Promise<{ runId: string; gen: string; got: Json[]; send(m: Json): void; close(): void }> {
    const runId = randomUUID()
    const gen = newKeeperGen()
    const sock = keeperSocket(runId, gen)
    mkdirSync(join(home, 'run'), { recursive: true })
    const got: Json[] = []
    let peer: Socket | null = null
    const server = createServer((s) => {
      peer = s
      s.write(`${JSON.stringify({ t: 'hello', protocol: KEEPER_PROTOCOL, childPid: 1, busy: false, exited: null, open: [] })}\n`)
      let buf = ''
      s.on('data', (c) => {
        buf += c.toString()
        const parts = buf.split('\n')
        buf = parts.pop()!
        for (const p of parts) got.push(JSON.parse(p) as Json)
      })
    })
    await new Promise<void>((r) => server.listen(sock, r))
    return { runId, gen, got, send: (m) => peer!.write(`${JSON.stringify(m)}\n`), close: () => server.close() }
  }

  it('sends a burst of acks as one, and flushes what is pending on detach', async () => {
    const fake = await fakeKeeper()
    try {
      const child = await attachKept(fake.runId, fake.gen)
      child.ack(1)
      child.ack(3)
      child.ack(2)
      await waitUntil(() => expect(fake.got).toEqual([{ t: 'ack', n: 3 }]))
      // An ack at or below one already sent is not sent again.
      child.ack(3)
      child.ack(4)
      await child.detach()
      await waitUntil(() => expect(fake.got.at(-1)).toEqual({ t: 'ack', n: 4 }))
      expect(fake.got).toHaveLength(2)
    } finally {
      fake.close()
    }
  })

  it('once detaching, delivers nothing more: a line and an exit in flight stay the keeper\'s for the next client', async () => {
    const runId = randomUUID()
    const gen = newKeeperGen()
    mkdirSync(join(home, 'run'), { recursive: true })
    // A keeper whose child's last line and exit go out just as the client leaves.
    const server = createServer({ allowHalfOpen: true }, (s) => {
      s.write(`${JSON.stringify({ t: 'hello', protocol: KEEPER_PROTOCOL, childPid: 1, busy: true, exited: null, open: [] })}\n`)
      s.on('data', () => {})
      s.on('end', () => {
        s.write(`${JSON.stringify({ t: 'out', n: 7, line: '{"type":"result"}' })}\n${JSON.stringify({ t: 'exit', code: 0, signal: null })}\n`)
        s.end()
      })
    })
    await new Promise<void>((r) => server.listen(keeperSocket(runId, gen), r))
    try {
      const child = await attachKept(runId, gen)
      const heard: string[] = []
      child.on('out', (n: number) => heard.push(`out ${n}`))
      child.on('close', () => heard.push('close'))
      expect(await child.detach()).toBe(true)
      await sleep(50)
      expect(heard).toEqual([])
    } finally {
      server.close()
    }
  })

  it('detach gives up on a keeper that does not answer in time, says so, and never sends what was queued', async () => {
    let connect!: (s: Socket) => void
    const child = new KeptChildClass(randomUUID(), newKeeperGen(), () => new Promise<Socket>((r) => (connect = r)))
    child.ready.catch(() => {})
    child.stdin.write(userLine('first'))
    expect(await child.detach(100)).toBe(false)
    // A connection made late is closed unused.
    const runId = randomUUID()
    const gen = newKeeperGen()
    mkdirSync(join(home, 'run'), { recursive: true })
    const got: string[] = []
    const server = createServer((s) => s.on('data', (c) => got.push(c.toString())))
    await new Promise<void>((r) => server.listen(keeperSocket(runId, gen), r))
    try {
      const late = connect_(keeperSocket(runId, gen))
      connect(await late)
      await expect(child.ready).rejects.toThrow(/let go/)
      await sleep(50)
      expect(got).toEqual([])
    } finally {
      server.close()
    }
  })

  it('detach says a write the keeper has not taken in by the deadline never reached it, and counts it delivered only once taken', async () => {
    const runId = randomUUID()
    const gen = newKeeperGen()
    mkdirSync(join(home, 'run'), { recursive: true })
    // A stalled keeper: it says hello, then reads nothing, so a large write stays buffered on the client's side.
    const peers: Socket[] = []
    const server = createServer((s) => {
      peers.push(s)
      s.write(`${JSON.stringify({ t: 'hello', protocol: KEEPER_PROTOCOL, childPid: 1, busy: false, exited: null, open: [] })}\n`)
      s.pause()
    })
    await new Promise<void>((r) => server.listen(keeperSocket(runId, gen), r))
    try {
      const child = await attachKept(runId, gen)
      expect(child.delivered).toBe(true)
      child.stdin.write(userLine('x'.repeat(16 * 1024 * 1024)))
      await sleep(50)
      expect(child.delivered).toBe(false)
      expect(await child.detach(300)).toBe(false)
    } finally {
      for (const p of peers) p.destroy()
      server.close()
    }
    // A keeper that reads: the same kind of write is taken in, said once ('delivered'), and detach succeeds.
    const runId2 = randomUUID()
    const gen2 = newKeeperGen()
    const server2 = createServer((s) => {
      s.write(`${JSON.stringify({ t: 'hello', protocol: KEEPER_PROTOCOL, childPid: 1, busy: false, exited: null, open: [] })}\n`)
      s.resume()
    })
    await new Promise<void>((r) => server2.listen(keeperSocket(runId2, gen2), r))
    try {
      const child = await attachKept(runId2, gen2)
      let said = 0
      child.on('delivered', () => said++)
      child.stdin.write(userLine('y'.repeat(4 * 1024 * 1024)))
      await waitUntil(() => expect(child.delivered).toBe(true))
      expect(said).toBe(1)
      expect(await child.detach(2000)).toBe(true)
    } finally {
      server2.close()
    }
  })

  it('marks a line buffered by its number, not by when it arrives: a backlog read over several socket reads is replayed whole', async () => {
    const runId = randomUUID()
    const gen = newKeeperGen()
    mkdirSync(join(home, 'run'), { recursive: true })
    let peer: Socket | null = null
    // A keeper that had written lines 1 to 3 before this client: it sends 1 and 2 behind its hello, 3 a read later.
    const server = createServer((s) => {
      peer = s
      s.write(`${JSON.stringify({ t: 'hello', protocol: KEEPER_PROTOCOL, childPid: 1, busy: true, exited: null, open: [], keptThrough: 3 })}\n`)
      s.write(`${JSON.stringify({ t: 'out', n: 1, line: 'a' })}\n${JSON.stringify({ t: 'out', n: 2, line: 'b' })}\n`)
      s.on('data', () => {})
    })
    await new Promise<void>((r) => server.listen(keeperSocket(runId, gen), r))
    try {
      const child = await attachKept(runId, gen)
      clients.push(child)
      const heard: [number, boolean][] = []
      child.on('out', (n: number, _line: string, buffered: boolean) => heard.push([n, buffered]))
      await waitUntil(() => expect(heard).toHaveLength(2))
      await sleep(30)
      peer!.write(`${JSON.stringify({ t: 'out', n: 3, line: 'c' })}\n`)
      await waitUntil(() => expect(heard).toHaveLength(3))
      peer!.write(`${JSON.stringify({ t: 'out', n: 4, line: 'd' })}\n`)
      await waitUntil(() => expect(heard).toEqual([[1, true], [2, true], [3, true], [4, false]]))
    } finally {
      server.close()
    }
  })

  it('without keptThrough (a keeper an earlier Orbit started), marks the lines sent right behind its hello buffered and later ones live', async () => {
    const runId = randomUUID()
    const gen = newKeeperGen()
    mkdirSync(join(home, 'run'), { recursive: true })
    let peer: Socket | null = null
    const server = createServer((s) => {
      peer = s
      s.write(`${JSON.stringify({ t: 'hello', protocol: KEEPER_PROTOCOL, childPid: 1, busy: true, exited: null, open: [] })}\n${JSON.stringify({ t: 'out', n: 1, line: 'a' })}\n${JSON.stringify({ t: 'out', n: 2, line: 'b' })}\n`)
      s.on('data', () => {})
    })
    await new Promise<void>((r) => server.listen(keeperSocket(runId, gen), r))
    try {
      const child = await attachKept(runId, gen)
      clients.push(child)
      const heard: [number, boolean, number | undefined][] = []
      child.on('out', (n: number, _line: string, buffered: boolean, at?: number) => heard.push([n, buffered, at]))
      await waitUntil(() => expect(heard).toHaveLength(2))
      await sleep(30)
      peer!.write(`${JSON.stringify({ t: 'out', n: 3, line: 'c' })}\n`)
      // Nor does it stamp its lines with when it received them.
      await waitUntil(() => expect(heard).toEqual([[1, true, undefined], [2, true, undefined], [3, false, undefined]]))
    } finally {
      server.close()
    }
  })

  it("writes stdout lines to its stdout stream only while nothing listens for 'out'", async () => {
    const fake = await fakeKeeper()
    try {
      const child = await attachKept(fake.runId, fake.gen)
      clients.push(child)
      let streamed = ''
      child.stdout.on('data', (c: Buffer) => (streamed += c.toString()))
      fake.send({ t: 'out', n: 1, line: 'unheard' })
      await waitUntil(() => expect(streamed).toBe('unheard\n'))
      const heard: string[] = []
      child.on('out', (_n: number, line: string) => heard.push(line))
      fake.send({ t: 'out', n: 2, line: 'heard' })
      await waitUntil(() => expect(heard).toEqual(['heard']))
      await sleep(50)
      expect(streamed).toBe('unheard\n')
    } finally {
      fake.close()
    }
  })
})

describe('a keeper process', () => {
  const TICKS = 60
  /** spawnKept from a separate node process that then exits, as Orbit quitting leaves its keepers. */
  async function spawnFromAnotherProcess(runId: string): Promise<{ keeperPid: number; childPid: number; gen: string }> {
    const script = `
      const { spawnKept } = await import(${JSON.stringify(join(ROOT, 'src/main/keeper/client.ts'))})
      const child = spawnKept(${JSON.stringify({ runId, sessionId: SESSION, title: TITLE, bin: FAKE_BIN, child: CHILD, cwd: home, jobsCheckMs: 60_000, launch: LAUNCH, env: { ...process.env, ORBIT_HOME: home, CLAUDE_PROJECTS_DIR: join(home, 'projects') } })})
      const hello = await child.ready
      child.stdin.write(${JSON.stringify(userLine(`handoff ${TICKS}`))})
      await new Promise((r) => child.once('out', r))
      await child.detach()
      console.log(JSON.stringify({ childPid: hello.childPid, gen: child.gen }))
    `
    const spawner = spawn(process.execPath, [...TS_NODE, '--input-type=module', '-e', script], { cwd: ROOT, env: { ...process.env, ORBIT_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] })
    pids.push(spawner.pid!)
    let stdout = ''
    let stderr = ''
    spawner.stdout.on('data', (c: Buffer) => (stdout += c.toString()))
    spawner.stderr.on('data', (c: Buffer) => (stderr += c.toString()))
    const code = await new Promise<number | null>((r) => spawner.on('close', r))
    expect(stderr).toBe('')
    expect(code).toBe(0)
    const { childPid, gen } = JSON.parse(stdout) as { childPid: number; gen: string }
    const { keeperPid } = readMeta({ runId, gen })
    pids.push(keeperPid, childPid)
    // The echo means the fake has armed its signal. Produce two more lines with no client connected.
    await waitUntil(() => expect(bufferNs({ runId, gen })).toEqual([1, 2]))
    process.kill(childPid, 'SIGUSR2')
    await waitUntil(() => expect(bufferNs({ runId, gen })).toEqual([1, 2, 3, 4]))
    return { keeperPid, childPid, gen }
  }

  it('outlives the process that spawned it, runs from /, and hands the rest of the turn to the next client', async () => {
    const runId = randomUUID()
    const { keeperPid, childPid, gen } = await spawnFromAnotherProcess(runId)
    expect(alive(keeperPid)).toBe(true)
    expect(alive(childPid)).toBe(true)
    expect(readMeta({ runId, gen })).toMatchObject({ keeperPid, childPid, runId, sessionId: SESSION, protocol: KEEPER_PROTOCOL })

    // A keeper never pins a folder: its working directory is /.
    const { stdout } = await promisify(execFile)('lsof', ['-b', '-w', '-a', '-p', String(keeperPid), '-d', 'cwd', '-Fn'])
    expect(stdout.split('\n')).toContain('n/')
    // Its command line is the launch in keeper mode, naming its folder (keeperAlive's match), never the title.
    const { stdout: command } = await promisify(execFile)('ps', ['-ww', '-o', 'command=', '-p', String(keeperPid)])
    expect(command.trim()).toBe([LAUNCH.command, ...LAUNCH.args, '--orbit-keeper', 'claude', keeperDir(runId, gen)].join(' '))
    // Its config came on its stdin: no file in its folder holds it (the title), so none can be changed under it.
    const files = readdirSync(keeperDir(runId, gen)).filter((f) => statSync(join(keeperDir(runId, gen), f)).isFile())
    expect(files).not.toContain('config.json')
    for (const f of files) expect(readFileSync(join(keeperDir(runId, gen), f), 'utf8'), f).not.toContain(TITLE)
    expect(JSON.parse(readFileSync(join(keeperDir(runId, gen), KEEPER_FILES.child), 'utf8'))).toEqual(CHILD)

    const a = await attach({ runId, gen })
    expect(a.child.hello).toMatchObject({ busy: true, childPid })
    const closed = new Promise((r) => a.child.on('close', r))
    await waitUntil(() => expect(a.lines).toHaveLength(4), closed)
    expect(a.lines.every(line => line.buffered)).toBe(true)
    expect(a.lines[3]!.m).toMatchObject({ message: { content: [{ text: 'tick 2' }] } })
    process.kill(childPid, 'SIGUSR2')
    await waitUntil(() => expect(a.lines.at(-1)?.m).toMatchObject({ type: 'result', result: `ticked ${TICKS}` }), closed)
    // Nothing was acked, so the whole turn arrives once, in order.
    expect(a.lines.map((l) => l.n)).toEqual(Array.from({ length: TICKS + 3 }, (_, i) => i + 1))

    a.child.kill('SIGTERM')
    await closed
    await waitUntil(() => expect(alive(keeperPid)).toBe(false))
    expect(alive(childPid)).toBe(false)
  })

  it('a keeper SIGKILLed mid-turn leaves a stale socket that refuses, its unacked lines, and no exit.json', async () => {
    const runId = randomUUID()
    const { keeperPid, childPid, gen } = await spawnFromAnotherProcess(runId)
    const k = { runId, gen }
    // Some of the turn is written, none of it acked.
    await waitUntil(() => expect(bufferNs(k).length).toBeGreaterThan(3))
    process.kill(keeperPid, 'SIGKILL')
    await waitUntil(() => expect(alive(keeperPid)).toBe(false))

    expect(existsSync(keeperSocket(runId, gen))).toBe(true)
    await expect(attachKept(runId, gen)).rejects.toThrow(/no keeper runs/)
    expect(await keeperAlive(runId, gen)).toBe(false)
    const dead = await readDeadKeeper(runId, gen)
    expect(dead?.exited).toBeNull()
    expect(dead?.meta).toMatchObject({ keeperPid, childPid })
    const ns = dead!.lines.map((l) => l.n)
    expect(ns).toEqual(Array.from({ length: ns.length }, (_, i) => i + 1))
    expect(existsSync(join(keeperDir(runId, gen), KEEPER_FILES.exit))).toBe(false)
    // Nothing runs it, so the folder goes.
    expect(await discardKeeper(runId, () => {})).toBe(true)
  })
})

describe('spawnConfirmed', () => {
  /** A Node process running `script`, as a keeper's launch: the keeper's own arguments follow it, unread. */
  const node = (script: string) => ({ launch: { command: process.execPath, args: [] }, args: ['-e', script] })
  const confirm = <T>(script: string, probe: () => Promise<T | null>, everyMs: number) =>
    spawnConfirmed({ ...node(script), logPath: join(home, 'spawned.log'), env: process.env, input: '{}', name: 'the test keeper', before: 'it confirmed', probe, everyMs })

  it('a keeper that exits while the wait sleeps ends the wait at its exit, not at the next probe', async () => {
    const { keeper, confirmed } = confirm('setTimeout(() => process.exit(1), 300)', async () => null, 10_000)
    pids.push(keeper.pid!)
    const exitedAt = new Promise<number>((r) => keeper.once('exit', () => r(Date.now())))
    await expect(confirmed).rejects.toThrow(/the test keeper exited \(code 1\) before it confirmed/)
    // A wait woken only by its next probe would end up to 10 s after the exit. Timed from the exit, not the spawn: the
    // keeper's own start can wait seconds in an endpoint-security agent's queue.
    expect(Date.now() - (await exitedAt)).toBeLessThan(5000)
  })

  it("a probe's own failure rejects with that failure at once, never read as the keeper not answering yet", async () => {
    const at = Date.now()
    const { keeper, confirmed } = confirm('setTimeout(() => {}, 5000)', () => Promise.reject(new Error('EACCES: permission denied, open keeper.sock')), 10)
    pids.push(keeper.pid!)
    await expect(confirmed).rejects.toThrow('EACCES: permission denied, open keeper.sock')
    expect(Date.now() - at).toBeLessThan(2000)
  })

  it('waits for as long as the keeper runs, however far the clock moves: no answer time ends it', async () => {
    let answer: string | null = null
    let probes = 0
    // Only Date is faked, the clock the wait once had a deadline on; its sleeps and the keeper run on the real one.
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const { keeper, confirmed } = confirm('setTimeout(() => {}, 60_000)', async () => (probes++, answer), 10)
      pids.push(keeper.pid!)
      const exited = new Promise((r) => keeper.once('exit', r))
      // An hour on: far past any time a keeper's start was given, as an exec held in an endpoint-security agent's queue.
      vi.setSystemTime(Date.now() + 3_600_000)
      const seen = probes
      await waitUntil(() => expect(probes).toBeGreaterThan(seen + 2), Promise.race([exited, confirmed]))
      answer = 'answered'
      await expect(confirmed).resolves.toBe('answered')
    } finally {
      vi.useRealTimers()
    }
  })

  it('resolves with the first answer a probe gives; null is not yet', async () => {
    let probes = 0
    const { keeper, confirmed } = confirm('setTimeout(() => {}, 5000)', async () => (++probes < 3 ? null : 'answered'), 10)
    pids.push(keeper.pid!)
    await expect(confirmed).resolves.toBe('answered')
    expect(probes).toBe(3)
  })
})

describe('spawnKept: a kill before the keeper was reached', () => {
  it('stops the keeper process itself, sends it nothing, rejects ready, and closes once the keeper is gone', async () => {
    // A keeper whose start is held (as an endpoint-security agent holds its exec): it runs, says where, and never listens.
    // The keeper's own arguments follow `--`, unread.
    const pidFile = join(home, 'held.pid')
    const script = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`
    const runId = randomUUID()
    const child = spawnKept({ runId, sessionId: SESSION, title: TITLE, bin: FAKE_BIN, child: CHILD, cwd: home, jobsCheckMs: 60_000, launch: { command: process.execPath, args: ['-e', script, '--'] } })
    const errors: Error[] = []
    child.on('error', (err: Error) => errors.push(err))
    const closed = new Promise<unknown[]>((r) => child.once('close', (...args: unknown[]) => r(args)))
    const ready = child.ready.then(
      () => 'answered',
      (err: Error) => err.message,
    )
    child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'never sent' } })}\n`)
    const keeperPid = await waitForPid(pidFile, ready)
    pids.push(keeperPid)
    expect(child.reached).toBe(false)

    expect(child.kill()).toBe(true)
    expect(await ready).toBe(`Orbit stopped the keeper of run ${runId} before it answered`)
    // 'close' comes only once the keeper process is gone: what a relaunch of the run waits for.
    expect(await closed).toEqual([null, 'SIGTERM'])
    expect(alive(keeperPid)).toBe(false)
    expect(child.kill()).toBe(false)
    expect(child.delivered).toBe(false)
    // Orbit's own Stop, never surfaced as the keeper failing.
    expect(errors).toEqual([])
  })
})
