import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import type { ChildLike } from '../../../src/main/providers/common'
import { TOOLLESS_AGENT_COMMANDS } from '../../../src/main/providers/gemini/agentDef'

type Json = Record<string, unknown>

/**
 * A fake `claude -p --output-format json` child. It records the prompt written to stdin and, once stdin ends,
 * prints `stdout` and exits with `code`. With `hang`, it never answers.
 */
export class FakeClaudeOneShot extends EventEmitter implements ChildLike {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  prompt = ''
  killed = false
  /** Signals the client sent, in order. */
  readonly signals: string[] = []

  constructor(private opts: { stdout?: string; stderr?: string; code?: number; hang?: boolean; ignoreSigterm?: boolean }) {
    super()
    this.stdin.on('data', (c: Buffer) => (this.prompt += c.toString()))
    this.stdin.on('end', () => {
      if (opts.hang) return
      setImmediate(() => this.exit(opts.code ?? 0, opts.stdout ?? '', opts.stderr ?? ''))
    })
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal)
    if (signal === 'SIGTERM' && this.opts.ignoreSigterm) return true
    this.killed = true
    setImmediate(() => this.exit(null, '', ''))
    return true
  }

  private exit(code: number | null, out: string, err: string): void {
    if (out) this.stdout.write(out)
    if (err) this.stderr.write(err)
    this.stdout.end()
    this.stderr.end()
    setImmediate(() => this.emit('close', code, code === null ? (this.signals.at(-1) ?? 'SIGTERM') : null))
  }
}

/** The JSON `claude -p --output-format json` prints for a successful structured-output turn. */
export function claudeResult(structured: unknown, extra: Json = {}): string {
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: JSON.stringify(structured),
    structured_output: structured,
    permission_denials: [],
    ...extra,
  })
}

export interface FakeMcpServer {
  name: string
  pluginId: string | null
}

/**
 * A scripted fake `codex app-server`. It answers initialize, mcpServerStatus/list, thread/start and turn/start, then
 * completes the turn with `finalText` as the final agent message. With `hang`, turn/start is never completed.
 */
export class FakeCodexServer extends EventEmitter implements ChildLike {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly received: Json[] = []
  killed = false
  readonly signals: string[] = []
  private closed = false

  constructor(
    private opts: {
      ignoreSigterm?: boolean
      finalText?: string
      servers?: FakeMcpServer[]
      /** mcpServerStatus/list answers with a JSON-RPC error. */
      failServerList?: boolean
      hang?: boolean
      turnStatus?: 'completed' | 'failed'
      /** A server request sent before the turn completes, to check the client declines it. */
      serverRequest?: { method: string; params: Json }
    },
  ) {
    super()
    createInterface({ input: this.stdin }).on('line', (line) => this.onLine(JSON.parse(line) as Json))
  }

  sent(method: string): Json[] {
    return this.received.filter((m) => m['method'] === method)
  }

  responsesTo(id: unknown): Json[] {
    return this.received.filter((m) => m['id'] === id && !('method' in m))
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal)
    if (this.closed || (signal === 'SIGTERM' && this.opts.ignoreSigterm)) return true
    this.closed = true
    this.killed = true
    setImmediate(() => {
      this.stdout.end()
      this.stderr.end()
      setImmediate(() => this.emit('close', null, signal))
    })
    return true
  }

  private write(m: Json): void {
    this.stdout.write(`${JSON.stringify(m)}\n`)
  }

  private onLine(m: Json): void {
    this.received.push(m)
    const id = m['id']
    if (id === undefined || !('method' in m)) return
    switch (m['method']) {
      case 'initialize':
        return this.write({ jsonrpc: '2.0', id, result: { userAgent: 'fake' } })
      case 'mcpServerStatus/list': {
        if (this.opts.failServerList) return this.write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'status list failed' } })
        const data = (this.opts.servers ?? []).map((s) => ({ name: s.name, pluginId: s.pluginId, tools: {} }))
        return this.write({ jsonrpc: '2.0', id, result: { data, nextCursor: null } })
      }
      case 'thread/start':
        return this.write({ jsonrpc: '2.0', id, result: { thread: { id: 'thread-hk', ephemeral: true } } })
      case 'turn/start': {
        this.write({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-hk', items: [], status: 'inProgress', error: null } } })
        if (this.opts.hang) return
        setImmediate(() => this.finishTurn())
        return
      }
      default:
        return this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `unexpected ${String(m['method'])}` } })
    }
  }

  private finishTurn(): void {
    if (this.opts.serverRequest) {
      this.write({ jsonrpc: '2.0', id: 900, method: this.opts.serverRequest.method, params: this.opts.serverRequest.params })
    }
    const status = this.opts.turnStatus ?? 'completed'
    const item = { type: 'agentMessage', id: 'msg-1', text: this.opts.finalText ?? '', phase: 'final_answer' }
    if (status === 'completed') {
      this.write({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thread-hk', turnId: 'turn-hk', item, completedAtMs: 1 } })
    }
    const error = status === 'failed' ? { message: 'model overloaded', codexErrorInfo: null, additionalDetails: null } : null
    this.write({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thread-hk', turn: { id: 'turn-hk', items: [], status, error } },
    })
  }
}

/** The session id the fake `agy acp` opens. */
export const ACP_SESSION = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0'

/**
 * A scripted fake `agy acp` serving one housekeeping session, shaped like agy 1.5.22's ACP output (2026-12-02): it
 * answers initialize, session/new (then reports the session's commands), session/set_config_option and session/prompt,
 * streaming `reply` as agent message chunks before the prompt resolves.
 */
export class FakeAgyAcp extends EventEmitter implements ChildLike {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly received: Json[] = []
  killed = false
  readonly signals: string[] = []
  private closed = false

  constructor(
    private opts: {
      reply?: string
      /** The session's reported commands (by default the tool-less agent's); null reports none. */
      commands?: string[] | null
      /** Commands it reports again later, while Orbit sets the session's options (a second update). */
      laterCommands?: string[]
      /** A tool call the turn makes before replying. */
      toolCall?: string
      /** A permission request the turn sends before replying. */
      permission?: boolean
      stopReason?: string
      promptError?: { code: number; message: string }
      /** The prompt is never answered. */
      hang?: boolean
      /** The model session/new reports as current (agy 1.5.22 reports one, and the thinking level as high). */
      currentModel?: string
      /** Exits with this code right after opening the session. */
      exitAfterSession?: number
      /** Exits with this code on initialize, before answering it. */
      exitOnInitialize?: number
      stderr?: string
      ignoreSigterm?: boolean
    } = {},
  ) {
    super()
    createInterface({ input: this.stdin }).on('line', (line) => this.onLine(JSON.parse(line) as Json))
  }

  sent(method: string): Json[] {
    return this.received.filter((m) => m['method'] === method)
  }

  responsesTo(id: unknown): Json[] {
    return this.received.filter((m) => m['id'] === id && !('method' in m))
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal)
    if (this.closed || (signal === 'SIGTERM' && this.opts.ignoreSigterm)) return true
    this.killed = true
    this.exit(null, signal)
    return true
  }

  exit(code: number | null, signal: string | null = null): void {
    if (this.closed) return
    this.closed = true
    if (this.opts.stderr) this.stderr.write(this.opts.stderr)
    setImmediate(() => {
      this.stdout.end()
      this.stderr.end()
      setImmediate(() => this.emit('close', code, signal))
    })
  }

  private write(m: Json): void {
    if (!this.closed) this.stdout.write(`${JSON.stringify(m)}\n`)
  }

  private update(update: Json): void {
    this.write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: ACP_SESSION, update } })
  }

  private onLine(m: Json): void {
    this.received.push(m)
    const id = m['id']
    if (id === undefined || !('method' in m)) return
    switch (m['method']) {
      case 'initialize':
        if (this.opts.exitOnInitialize !== undefined) return this.exit(this.opts.exitOnInitialize)
        return this.write({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' } } })
      case 'session/new': {
        const configOptions = [
          { id: 'model', currentValue: this.opts.currentModel ?? 'gemini-4-hydrogen', options: [{ value: 'gemini-4-hydrogen' }] },
          { id: 'thought_level', currentValue: 'high', options: ['low', 'medium', 'high', 'xhigh'].map((value) => ({ value })) },
        ]
        this.write({ jsonrpc: '2.0', id, result: { sessionId: ACP_SESSION, configOptions } })
        if (this.opts.exitAfterSession !== undefined) return this.exit(this.opts.exitAfterSession)
        const commands = this.opts.commands === undefined ? TOOLLESS_AGENT_COMMANDS : this.opts.commands
        if (commands) this.update({ sessionUpdate: 'available_commands_update', availableCommands: commands.map((name) => ({ name })) })
        return
      }
      case 'session/set_config_option':
        if (this.opts.laterCommands) this.update({ sessionUpdate: 'available_commands_update', availableCommands: this.opts.laterCommands.map((name) => ({ name })) })
        return this.write({ jsonrpc: '2.0', id, result: { configOptions: [] } })
      case 'session/prompt':
        return this.prompt(id)
      default:
        return this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `unexpected ${String(m['method'])}` } })
    }
  }

  private prompt(id: unknown): void {
    if (this.opts.hang) return
    if (this.opts.promptError) return this.write({ jsonrpc: '2.0', id, error: this.opts.promptError })
    if (this.opts.toolCall) this.update({ sessionUpdate: 'tool_call', toolCallId: 't1', name: this.opts.toolCall, kind: 'read', title: this.opts.toolCall })
    if (this.opts.permission) {
      this.write({
        jsonrpc: '2.0',
        id: 'p1',
        method: 'session/request_permission',
        params: {
          sessionId: ACP_SESSION,
          options: [
            { optionId: 'allow', kind: 'allow_once' },
            { optionId: 'deny', kind: 'reject_once' },
          ],
          toolCall: { kind: 'read' },
        },
      })
    }
    const reply = this.opts.reply ?? ''
    // In two chunks, as agy streams a longer answer.
    const half = Math.ceil(reply.length / 2)
    for (const text of [reply.slice(0, half), reply.slice(half)]) if (text) this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    this.write({ jsonrpc: '2.0', id, result: { stopReason: this.opts.stopReason ?? 'end_turn' } })
  }
}
