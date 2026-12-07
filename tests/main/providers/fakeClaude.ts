import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { readLines } from '../../../src/main/lines'
import type { ChildLike } from '../../../src/main/providers/common'

type Json = Record<string, unknown>

export function loadClaudeFixture(name: string): Json[] {
  const raw = readFileSync(join(__dirname, '../../fixtures/claude', `${name}.jsonl`), 'utf8')
  return raw
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Json)
}

const isInit = (m: Json) => m['type'] === 'system' && m['subtype'] === 'init'
const isResult = (m: Json) => m['type'] === 'result'
const isCanUseTool = (m: Json) =>
  m['type'] === 'control_request' && (m['request'] as Json | undefined)?.['subtype'] === 'can_use_tool'

/**
 * A fake `claude -p --input-format stream-json` child that replays a recorded stdout fixture.
 * The initialize request gets the recorded preamble (everything before the first turn).
 * A user message written while no turn is replaying starts the next recorded turn: the
 * lines through its result, plus trailing lines up to the next turn's system init.
 * A user message written mid-turn joins the turn, as the real CLI does. Replay pauses at
 * can_use_tool requests until the client answers them, and at an optional hold point
 * until release() is called.
 */
let nextPid = 90_000

export class FakeClaude extends EventEmitter implements ChildLike {
  /** A pid of its own, as a started process has. */
  readonly pid = ++nextPid
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  /** Every message the client wrote, in order. */
  readonly received: Json[] = []
  killed = false
  /** When false the fake never acknowledges interrupt requests. */
  ackInterrupts = true
  /** How the fake answers reload_skills: success, an error, or never. */
  reloads: 'ack' | 'refuse' | 'ignore' = 'ack'
  /**
   * How the fake answers remote_control: as Claude Code 2.1.319 did when probed ('ack': success, then when turned on,
   * bridge_state ready and connected), with an error, or never.
   */
  remoteControl: 'ack' | 'refuse' | 'ignore' = 'ack'
  private cursor = 0
  private queue: Json[] = []
  /** User messages written mid-turn that start a turn each once it ends (queueMidTurn): each one's uuid, if it had one. */
  private queuedUsers: (string | undefined)[] = []
  private waitingFor: string | undefined = undefined
  private held = false
  private pumping = false

  constructor(
    private fixture: Json[],
    private opts: {
      holdAfter?: (m: Json) => boolean
      /** As the real CLI: a user message written mid-turn starts the next recorded turn once this one ends. */
      queueMidTurn?: boolean
    } = {},
  ) {
    super()
    readLines(this.stdin, (line) => this.onClientLine(JSON.parse(line) as Json))
  }

  get userMessages(): Json[] {
    return this.received.filter((m) => m['type'] === 'user')
  }

  controlResponses(requestId: string): Json[] {
    return this.received.filter(
      (m) => m['type'] === 'control_response' && (m['response'] as Json)['request_id'] === requestId,
    )
  }

  controlRequests(subtype: string): Json[] {
    return this.received.filter(
      (m) => m['type'] === 'control_request' && (m['request'] as Json)['subtype'] === subtype,
    )
  }

  get turnActive(): boolean {
    return this.queue.length > 0 || this.waitingFor !== undefined || this.held
  }

  /** Held after the line `holdAfter` chose: nothing more is written until release(). A release before this does nothing. */
  get holding(): boolean {
    return this.held
  }

  release(): void {
    this.held = false
    void this.pump()
  }

  emitLine(m: Json): void {
    this.stdout.write(`${JSON.stringify(m)}\n`)
  }

  /**
   * Simulate the process dying the way node reports it: 'exit' first, then the
   * remaining stderr drains (lastPartial has no trailing newline), then 'close'.
   */
  die(code: number, stderrLines: string[] = [], lastPartial = ''): void {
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

  /** Signals the fake survives, as a process that does not exit on them; every signal it was sent, in order. */
  readonly ignores = new Set<NodeJS.Signals>()
  readonly signals: NodeJS.Signals[] = []

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killed = true
    this.signals.push(signal)
    if (!this.ignores.has(signal)) this.die(0)
    return true
  }

  private onClientLine(m: Json): void {
    this.received.push(m)
    if (m['type'] === 'control_response') {
      const id = (m['response'] as Json)['request_id']
      if (this.waitingFor !== undefined && id === this.waitingFor) {
        this.waitingFor = undefined
        void this.pump()
      }
      return
    }
    if (m['type'] === 'control_request') {
      const request = m['request'] as Json
      if (request['subtype'] === 'initialize') {
        const first = this.fixture.findIndex(isInit)
        this.cursor = first === -1 ? this.fixture.length : first
        this.queue.push(...this.fixture.slice(0, this.cursor))
      } else if (request['subtype'] === 'reload_skills' && this.reloads !== 'ignore') {
        const id = m['request_id']
        this.emitLine({
          type: 'control_response',
          response: this.reloads === 'ack' ? { subtype: 'success', request_id: id, response: { skills: [] } } : { subtype: 'error', request_id: id, error: 'reload_skills failed' },
        })
      } else if (request['subtype'] === 'remote_control' && this.remoteControl !== 'ignore') {
        this.answerRemoteControl(String(m['request_id']), request['enabled'] === true)
      } else if (request['subtype'] === 'interrupt' && this.ackInterrupts) {
        // The CLI acknowledges at once, even while the turn's output is still streaming.
        this.emitLine({
          type: 'control_response',
          response: { subtype: 'success', request_id: m['request_id'], response: { still_queued: [] } },
        })
      }
      void this.pump()
      return
    }
    const uuid = typeof m['uuid'] === 'string' ? m['uuid'] : undefined
    if (m['type'] === 'user' && this.turnActive && this.opts.queueMidTurn) {
      this.queuedUsers.push(uuid)
      return
    }
    if (m['type'] === 'user' && !this.turnActive) this.nextTurn(uuid)
  }

  private answerRemoteControl(id: string, enabled: boolean): void {
    if (this.remoteControl === 'refuse') {
      this.emitLine({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'Remote Control initialization failed' } })
      return
    }
    // The real CLI's answer to a turn-on names the session's url, which Orbit does not read.
    this.emitLine({ type: 'control_response', response: { subtype: 'success', request_id: id } })
    if (!enabled) return
    this.emitLine({ type: 'system', subtype: 'bridge_state', state: 'ready', session_id: 'fake' })
    this.emitLine({ type: 'system', subtype: 'bridge_state', state: 'connected', bridge_epoch: 1, session_id: 'fake' })
  }

  /**
   * Queues the next recorded turn, if any is left. A message sent with a uuid starts it as the CLI does: a
   * command_lifecycle `started` naming that uuid comes first.
   */
  private nextTurn(uuid?: string): void {
    if (this.cursor < this.fixture.length) {
      if (uuid) this.queue.push({ type: 'command_lifecycle', command_uuid: uuid, state: 'started', session_id: 'fake' })
      const result = this.fixture.findIndex((l, i) => i >= this.cursor && isResult(l))
      let end = this.fixture.findIndex((l, i) => i > result && isInit(l))
      if (result === -1 || end === -1) end = this.fixture.length
      this.queue.push(...this.fixture.slice(this.cursor, end))
      this.cursor = end
      void this.pump()
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.queue.length && this.waitingFor === undefined && !this.held) {
        const next = this.queue.shift()!
        this.emitLine(next)
        if (isCanUseTool(next)) this.waitingFor = String(next['request_id'])
        if (this.opts.holdAfter?.(next)) {
          this.held = true
          // Holds once; a message written mid-turn still queues as the real CLI queues it.
          this.opts = { queueMidTurn: this.opts.queueMidTurn }
        }
        await new Promise((r) => setImmediate(r))
      }
    } finally {
      this.pumping = false
    }
    if (this.queuedUsers.length > 0 && !this.turnActive) this.nextTurn(this.queuedUsers.shift())
  }
}
