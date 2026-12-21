import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { readLines } from '../../../src/main/lines'
import type { ChildLike } from '../../../src/main/providers/common'
import { HOLD, Reject } from './fakeAppServer'

type Json = Record<string, unknown>

/**
 * A recorded `agy acp` conversation, one JSON object per line: what agy wrote to stdout, in order, with a
 * `{"client": method, "id": recordedId}` marker where the client sent a request the replay depends on.
 */
export function loadAcpFixture(name: string): Json[] {
  const raw = readFileSync(join(__dirname, '../../fixtures/gemini', `${name}.jsonl`), 'utf8')
  return raw
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Json)
}

/** The configOptions the recorded session/new answered with. */
export function fixtureConfigOptions(fixture: Json[]): unknown {
  const created = fixture.find((l) => !('client' in l) && !('method' in l) && ((l['result'] as Json | undefined)?.['sessionId'] !== undefined))
  return (created!['result'] as Json)['configOptions']
}

export function fixtureSessionId(fixture: Json[]): string {
  const created = fixture.find((l) => !('client' in l) && !('method' in l) && ((l['result'] as Json | undefined)?.['sessionId'] !== undefined))
  return (created!['result'] as Json)['sessionId'] as string
}

// A handler returning HOLD never answers the request; one returning a Reject answers it with a JSON-RPC error.
export { HOLD, Reject }

const isMarker = (m: Json) => 'client' in m
const isResponse = (m: Json) => 'id' in m && !('method' in m) && !isMarker(m)
const isServerRequest = (m: Json) => 'id' in m && 'method' in m

/**
 * A fake `agy acp` child that replays a recorded fixture. The replay runs in order and pauses: at a client marker until
 * the client has sent that request (the recorded id is then rewritten to the client's in later responses), at a
 * server request until the client answers it, and at an optional hold point until release(). Requests the fixture
 * does not record are answered by handlers (session/set_config_option and session/resume have defaults), else with
 * method-not-found. session/cancel answers the outstanding prompt with stopReason cancelled and ends the replay, as
 * agy does.
 */
export class FakeAcpAgent extends EventEmitter implements ChildLike {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  /** Every message the client wrote, in order. */
  readonly received: Json[] = []
  readonly handlers = new Map<string, (params: Json, id: unknown) => unknown>()
  /** When set, session/cancel ends the replay but the outstanding prompts resolve only at releaseCancel(). */
  holdCancel = false
  killed = false
  private dead = false
  private cursor = 0
  /** Client request ids not yet matched to a marker, per method. */
  private arrived = new Map<string, unknown[]>()
  /** Recorded request id to the client's id. */
  private ids = new Map<unknown, unknown>()
  /** session/prompt ids the client sent that have no answer yet. */
  private openPrompts: unknown[] = []
  private waitingFor: unknown = undefined
  private held = false
  private pumping = false
  private recordedMethods: Set<string>

  constructor(
    private fixture: Json[],
    private opts: { holdSpawn?: boolean; holdAfter?: (m: Json) => boolean } = {},
  ) {
    super()
    this.recordedMethods = new Set(fixture.filter(isMarker).map((m) => String(m['client'])))
    const options = fixtureConfigOptions(fixture)
    this.handlers.set('session/set_config_option', () => ({ configOptions: options }))
    this.handlers.set('session/resume', () => ({ configOptions: options }))
    readLines(this.stdin, (line) => this.onClientLine(JSON.parse(line) as Json))
  }

  spawn(): this {
    if (!this.opts.holdSpawn) queueMicrotask(() => this.emit('spawn'))
    return this
  }

  sent(method: string): Json[] {
    return this.received.filter((m) => m['method'] === method)
  }

  responsesTo(id: unknown): Json[] {
    return this.received.filter((m) => isResponse(m) && m['id'] === id)
  }

  /** The replay is paused at a marker for this client method. */
  awaiting(method: string): boolean {
    const next = this.fixture[this.cursor]
    return next !== undefined && isMarker(next) && next['client'] === method && !this.arrived.get(method)?.length
  }

  release(): void {
    this.held = false
    void this.pump()
  }

  /** Simulate the process dying as node reports it: 'exit', then stderr drains, then 'close'. */
  die(code: number, stderrLines: string[] = []): void {
    if (this.dead) return
    this.dead = true
    setImmediate(() => {
      this.emit('exit', code, null)
      setImmediate(() => {
        for (const l of stderrLines) this.stderr.write(`${l}\n`)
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
    if (this.dead) return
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
    const method = String(m['method'])
    if (!('id' in m)) {
      if (method === 'session/cancel') this.cancel()
      return
    }
    const handler = this.handlers.get(method)
    if (handler) {
      const result = handler((m['params'] ?? {}) as Json, m['id'])
      if (result instanceof Reject) this.emitLine({ jsonrpc: '2.0', id: m['id'], error: { code: result.code, message: result.message } })
      else if (result !== HOLD) this.emitLine({ jsonrpc: '2.0', id: m['id'], result })
      return
    }
    if (!this.recordedMethods.has(method)) {
      this.emitLine({ jsonrpc: '2.0', id: m['id'], error: { code: -32601, message: `fake: no reply for ${method}` } })
      return
    }
    if (method === 'session/prompt') this.openPrompts.push(m['id'])
    this.arrived.set(method, [...(this.arrived.get(method) ?? []), m['id']])
    void this.pump()
  }

  /** agy ends a cancelled turn at once: the outstanding prompt resolves cancelled and nothing more is replayed. */
  private cancel(): void {
    this.cursor = this.fixture.length
    this.waitingFor = undefined
    if (!this.holdCancel) this.releaseCancel()
  }

  /** Resolves the prompts outstanding at a held cancel, cancelled. */
  releaseCancel(): void {
    for (const id of this.openPrompts.splice(0)) this.emitLine({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
  }

  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.cursor < this.fixture.length && this.waitingFor === undefined && !this.held) {
        const next = this.fixture[this.cursor]!
        if (isMarker(next)) {
          const queue = this.arrived.get(String(next['client']))
          if (!queue?.length) return // waits for the client's request
          this.ids.set(next['id'], queue.shift())
          this.cursor++
          continue
        }
        this.cursor++
        // Set before writing: a client that answers synchronously must find the replay already waiting.
        if (isServerRequest(next)) this.waitingFor = next['id']
        if (isResponse(next)) {
          const id = this.ids.get(next['id'])
          this.openPrompts = this.openPrompts.filter((p) => p !== id)
          this.emitLine({ ...next, id })
        } else {
          this.emitLine(next)
        }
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
