import type { Server, Socket } from 'node:net'
import { errorMessage } from '../../shared/errors'
import { isRecord } from '../../shared/guards'
import { isRunId } from '../keeper/protocol'
import { sessionToolsSocketPath, unixSocketPath } from '../paths'
import { listenUnixSocket, readFirstLine } from '../unixSocket'
import { answerMcp, exposedToolNames, sessionToolsInstructions, type SessionToolHandlers, type ToolCalls } from './mcp'

/** The most one relayed message may be: a tool call carries a prompt, never more than this. */
const MAX_MESSAGE_BYTES = 1_000_000
/** A connection that has not sent its one line within this long is closed. */
const LINE_MS = 10_000

/**
 * The other end of every run's `orbit` MCP relay (launch.ts): each connection carries one line,
 * `{"orbit":1,"run":"<run id>","message":<one MCP message>}`, and gets back the answer (answerMcp) as one line, or
 * nothing for a notification. The tools are bound once Orbit's sessions are (ipc.ts); until then a call says Orbit is
 * still starting. A line that is not that shape closes the connection unanswered.
 */
export class SessionToolsServer {
  private server: Server | null = null
  private tools?: SessionToolHandlers
  /** Each tool call under way, so the CLI's cancelling it ends it (callKey). */
  private readonly calls = new Map<string, AbortController>()
  private readonly log: (message: string) => void

  constructor(private readonly opts: { version: string; log?(message: string): void }) {
    this.log = opts.log ?? ((m) => console.warn(m))
  }

  bind(tools: SessionToolHandlers): void {
    this.tools = tools
  }

  /** Listens on the socket every run's relay reaches (launch.ts); on failure, logs why and runs on without the tools. */
  async open(): Promise<void> {
    try {
      await this.listen(sessionToolsSocketPath())
    } catch (err) {
      this.log(`[orbit] could not open the session tools (sessions cannot start side sessions): ${errorMessage(err)}`)
    }
  }

  /** Whether it listens now: runs get the `orbit` server only then (SupervisorOptions.sessionTools). */
  get listening(): boolean {
    return this.server !== null
  }

  /** What an eligible new launch can request from this server, independent of provider approvals. */
  exposed(): readonly string[] {
    return this.listening && this.tools ? exposedToolNames(this.tools) : []
  }

  async listen(path: string): Promise<void> {
    unixSocketPath(path, 'Session tools socket')
    this.server = await listenUnixSocket(
      path,
      (socket) => this.serve(socket),
      (err) => this.log(`[orbit] session tools socket: ${errorMessage(err)}`),
    )
    const server = this.server
    if (!server) {
      this.log(`[orbit] another Orbit answers the session tools socket at ${path}; this one's runs get no session tools`)
      return
    }
  }

  /** Gemini appends server guidance itself. Include discovery only while it is bound. */
  instructions(): string {
    return sessionToolsInstructions(this.listening ? this.tools : undefined)
  }

  close(): void {
    this.server?.close()
    this.server = null
  }

  private serve(socket: Socket): void {
    // The relay closing the connection (its CLI gone, or its own wait over) ends a side session wait the call is in.
    const gone = new AbortController()
    socket.once('close', () => gone.abort())
    readFirstLine(socket, { maxBytes: MAX_MESSAGE_BYTES, ms: LINE_MS }, (line) => {
      void this.answer(line, gone.signal).then(
        (reply) => socket.end(reply === null ? '' : `${JSON.stringify(reply)}\n`),
        (err: unknown) => {
          this.log(`[orbit] session tools: ${errorMessage(err)}`)
          socket.destroy()
        },
      )
    })
  }

  private async answer(line: string, signal: AbortSignal): Promise<object | null> {
    let envelope: unknown
    try {
      envelope = JSON.parse(line)
    } catch {
      return null
    }
    if (!isRecord(envelope) || envelope['orbit'] !== 1 || typeof envelope['run'] !== 'string' || !isRunId(envelope['run'])) return null
    const run = envelope['run']
    const chrome = envelope['codexChrome']
    return answerMcp(run, envelope['message'], this.tools, this.opts.version, signal, this.callsOf(run), typeof chrome === 'boolean' ? chrome : undefined)
  }

  /** Run `run`'s calls under way (ToolCalls): the CLI's notifications/cancelled comes on a connection of its own. */
  private callsOf(run: string): ToolCalls {
    return {
      track: async (id, signal, call) => {
        const key = callKey(run, id)
        const own = new AbortController()
        this.calls.set(key, own)
        try {
          return await call(signal ? AbortSignal.any([signal, own.signal]) : own.signal)
        } finally {
          if (this.calls.get(key) === own) this.calls.delete(key)
        }
      },
      cancel: (id) => this.calls.get(callKey(run, id))?.abort(),
    }
  }
}

/** A tool call under way, by its run and its JSON-RPC id (ids are a CLI's own, so per run). */
const callKey = (run: string, id: string | number): string => `${run}\n${typeof id}:${id}`
