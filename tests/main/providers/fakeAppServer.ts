import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { readLines } from '../../../src/main/lines'
import type { ChildLike } from '../../../src/main/providers/common'

type Json = Record<string, unknown>

/** Request ids the fixture recorder used for each client method. */
const RECORDED_IDS: Record<string, number> = { initialize: 1, 'account/read': 4, 'thread/start': 2, 'turn/start': 3 }

export function loadFixture(name: string): Json[] {
  const raw = readFileSync(join(__dirname, '../../fixtures/codex', `${name}.jsonl`), 'utf8')
  return raw
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Json)
}

/**
 * An injector for an adapter's injectSkills (Codex, Claude) that injects nothing: tests never read the developer's
 * skills or write Orbit's data root. The fakes take any folder.
 */
export const noSkills = async (): Promise<{ dir: string; skills: [] }> => ({ dir: '/orbit-test/no-skills', skills: [] })

/** A handler returning HOLD never answers the request, to simulate an app-server that stops responding. */
export const HOLD = Symbol('hold')
/** A handler's reply that answers the request with a JSON-RPC error carrying this message. */
export class Reject {
  constructor(
    readonly message: string,
    readonly code = -32000,
  ) {}
}

const isResponse = (m: Json) => 'id' in m && !('method' in m)
const isServerRequest = (m: Json) => 'id' in m && 'method' in m

/**
 * A fake `codex app-server` child that replays a recorded stdout fixture.
 * Each client request for a recorded method gets the recorded response (with the
 * client's id), followed by the notifications that came after it, up to the next
 * response. Replay pauses at server requests until the client answers them, and
 * at an optional hold point until release() is called.
 */
export class FakeAppServer extends EventEmitter implements ChildLike {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  /** Every message the client wrote, in order. */
  readonly received: Json[] = []
  /** Handlers that answer client requests instead of (or after) the fixture; a HOLD handler can answer later by id. */
  readonly handlers = new Map<string, (params: Json, id: unknown) => unknown>()
  killed = false
  private dead = false
  private replayed = new Set<string>()
  private queue: Json[] = []
  private waitingFor: unknown = undefined
  private held = false
  private pumping = false
  /** The last thread each id's answers gave whole, served a page at a time (thread/turns/list, thread/items/list). */
  private threads = new Map<string, Json & { turns: Turn[] }>()

  constructor(
    private fixture: Json[],
    private opts: { holdAfter?: (m: Json) => boolean } = {},
  ) {
    super()
    readLines(this.stdin, (line) => this.onClientLine(JSON.parse(line) as Json))
    // Every normal turn sets its folder's skill roots first; a test that cares replaces these.
    this.handlers.set('skills/extraRoots/set', () => ({}))
    this.handlers.set('skills/list', () => ({ data: [] }))
    this.handlers.set('turn/settings/update', () => ({}))
    // A reattach resumes without turns and reads them a page at a time: from the thread its resume gave whole.
    const known = (p: Json) => this.threads.get(String(p['threadId'])) ?? { turns: [] }
    this.handlers.set('thread/turns/list', (p) => page(known(p).turns.map((t) => ({ ...t, items: [], itemsView: 'notLoaded' })), p))
    this.handlers.set('thread/items/list', (p) => page(itemEntries(known(p).turns), p))
  }

  sent(method: string): Json[] {
    return this.received.filter((m) => m['method'] === method)
  }

  responsesTo(id: unknown): Json[] {
    return this.received.filter((m) => isResponse(m) && m['id'] === id)
  }

  release(): void {
    this.held = false
    void this.pump()
  }

  /**
   * Simulate the process dying the way node reports it: 'exit' first, then the
   * remaining stderr drains (lastPartial has no trailing newline), then 'close'.
   */
  die(code: number, stderrLines: string[] = [], lastPartial = ''): void {
    if (this.dead) return // a process dies once; kill() after a crash is a no-op
    this.dead = true
    setImmediate(() => {
      this.emit('exit', code, null)
      setImmediate(() => {
        for (const l of stderrLines) this.stderr.write(`${l}\n`)
        if (lastPartial) this.stderr.write(lastPartial)
        this.stderr.end()
        this.stdout.end()
        setImmediate(() => this.emit('close', code, null))
      })
    })
  }

  kill(): boolean {
    this.killed = true
    this.die(0, ['killed'])
    return true
  }

  emitLine(m: Json): void {
    // A thread an answer gives whole (a scripted or recorded thread/resume): its pages are read from it.
    const thread = (m['result'] as { thread?: Json & { id?: unknown; turns?: unknown[] } } | undefined)?.thread
    if (thread && typeof thread.id === 'string' && thread.turns?.length) this.threads.set(thread.id, thread as Json & { turns: Turn[] })
    this.stdout.write(`${JSON.stringify(m)}\n`)
  }

  private onClientLine(m: Json): void {
    this.received.push(m)
    if (isResponse(m)) {
      if (this.waitingFor !== undefined && m['id'] === this.waitingFor) {
        this.waitingFor = undefined
        void this.pump()
      }
      return
    }
    if (!('id' in m)) return // client notification
    const method = String(m['method'])
    const handler = this.handlers.get(method)
    if (handler) {
      const result = handler((m['params'] ?? {}) as Json, m['id'])
      if (result instanceof Reject) this.emitLine({ id: m['id'], error: { code: result.code, message: result.message } })
      else if (result !== HOLD) this.emitLine({ id: m['id'], result })
      return
    }
    const recordedId = RECORDED_IDS[method]
    if (recordedId === undefined || this.replayed.has(method)) {
      this.emitLine({ id: m['id'], error: { code: -32601, message: `fake: no reply for ${method}` } })
      return
    }
    this.replayed.add(method)
    const start = this.fixture.findIndex((l) => isResponse(l) && l['id'] === recordedId)
    let end = this.fixture.findIndex((l, i) => i > start && isResponse(l))
    if (end === -1) end = this.fixture.length
    this.queue.push({ ...this.fixture[start], id: m['id'] }, ...this.fixture.slice(start + 1, end))
    void this.pump()
  }

  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.queue.length && this.waitingFor === undefined && !this.held) {
        const next = this.queue.shift()!
        this.emitLine(next)
        if (isServerRequest(next)) this.waitingFor = next['id']
        if (this.opts.holdAfter?.(next)) {
          this.held = true
          this.opts = {}
        }
        await new Promise((r) => setImmediate(r))
      }
    } finally {
      this.pumping = false
    }
  }
}

/**
 * Serves the thread `threadRead` answers (whole, as thread/read with includeTurns would) the way the adapter reads a
 * history: thread/read without turns, then thread/turns/list without items and thread/items/list, a page at a time by
 * `limit` and `cursor`. `threadRead` may return HOLD, or answer an error itself.
 */
export function serveThreadHistory(s: FakeAppServer, threadRead: (s: FakeAppServer, params: Json) => unknown): void {
  const full = (p: Json) => (threadRead(s, p) as { thread: Json & { turns: Turn[] } }).thread
  s.handlers.set('thread/read', (p) => {
    const answer = threadRead(s, p)
    if (answer === HOLD) return answer
    const { thread } = answer as { thread: Json }
    return { ...(answer as Json), thread: { ...thread, turns: [] } }
  })
  s.handlers.set('thread/turns/list', (p) => page(full(p).turns.map(t =>
    p['itemsView'] === 'full' ? { ...t, itemsView: 'full' } : { ...t, items: [], itemsView: 'notLoaded' }), p))
  s.handlers.set('thread/items/list', (p) => {
    const { turns } = full(p)
    return page(itemEntries(p['turnId'] ? turns.filter((turn) => turn['id'] === p['turnId']) : turns), p)
  })
}

/** A turn as the fake holds it. */
type Turn = Json & { items: Json[] }

/** A page of `all` by `limit`, from the offset its `cursor` names, as the app-server pages a list. */
function page<T>(all: T[], p: Json) {
  if (p['sortDirection'] === 'desc') all.reverse()
  const from = p['cursor'] ? Number(p['cursor']) : 0
  const to = from + Number(p['limit'])
  return { data: all.slice(from, to), nextCursor: to < all.length ? String(to) : null, backwardsCursor: null }
}

/** The thread's items as thread/items/list gives them: each with its turn and times. */
const itemEntries = (turns: Turn[]) =>
  turns.flatMap((t) => t.items.map((item) => ({ turnId: t['id'], item, startedAtMs: item['startedAtMs'] ?? null, completedAtMs: item['completedAtMs'] ?? null })))
