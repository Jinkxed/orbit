import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'

/** A JSON-RPC request id. Agents use either kind: the Codex app-server numbers its requests, agy's ACP server uses strings. */
export type RequestId = string | number

type NotificationCb = (method: string, params: unknown) => void
type ServerRequestCb = (id: RequestId, method: string, params: unknown) => void

const isRequestId = (v: unknown): v is RequestId => typeof v === 'string' || typeof v === 'number'

// Plain fields, not constructor parameter properties: scripts/acceptance.ts loads this file through Node's
// type stripping, which does not support them.
export class JsonRpcError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.code = code
    this.data = data
  }
}

/** Newline-delimited JSON-RPC 2.0 over a pair of streams (an agent's stdio). */
export class JsonRpcClient {
  /** The one handler for server notifications. */
  onNotification: NotificationCb = () => {}
  /** The one handler for server requests; it must answer each with respond() or respondError(). */
  onServerRequest: ServerRequestCb = () => {}
  private nextId = 1
  /** Keyed by the id as a string, so an answer that echoes a numeric id as a string still finds its request. */
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private responded = new Set<string>()
  private closedError: Error | null = null
  private output: Writable

  /** `name` says whose output closed in the error every pending call then rejects with ("codex app-server"). */
  constructor(input: Readable, output: Writable, name: string) {
    this.output = output
    const lines = createInterface({ input })
    lines.on('line', (line) => this.onLine(line))
    lines.on('close', () => this.close(new Error(`${name} closed its output`)))
    // Writes after the child died surface through close(), not as unhandled stream errors.
    output.on('error', (err) => this.close(err))
  }

  get closed(): boolean {
    return this.closedError !== null
  }

  /** Requests awaiting an answer. */
  get inFlight(): number {
    return this.pending.size
  }

  /**
   * Sends a request. Aborting `signal` rejects it with the signal's reason and drops its entry, so a call given up on
   * (a deadline passed) holds nothing and a late answer is ignored.
   */
  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.closedError) return Promise.reject(this.closedError)
    if (signal?.aborted) return Promise.reject(signal.reason)
    const id = this.nextId++
    const key = String(id)
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (this.pending.delete(key)) reject(signal!.reason)
      }
      const settle = <T>(fn: (v: T) => void) => (v: T) => {
        signal?.removeEventListener('abort', onAbort)
        fn(v)
      }
      this.pending.set(key, { resolve: settle(resolve), reject: settle(reject) })
      signal?.addEventListener('abort', onAbort, { once: true })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params })
  }

  /** Answer a server request. Sends at most one response per id; returns false for a repeat. */
  respond(id: RequestId, result: unknown): boolean {
    if (!this.claim(id)) return false
    this.write({ jsonrpc: '2.0', id, result })
    return true
  }

  respondError(id: RequestId, code: number, message: string): boolean {
    if (!this.claim(id)) return false
    this.write({ jsonrpc: '2.0', id, error: { code, message } })
    return true
  }

  /** Drops the record of a response to a server request that is now closed, so the set does not grow forever. */
  forget(id: RequestId): void {
    this.responded.delete(`${typeof id}:${id}`)
  }

  /** Reject every in-flight request; later calls reject with the same error. */
  close(err: Error): void {
    if (this.closedError) return
    this.closedError = err
    for (const p of this.pending.values()) p.reject(err)
    this.pending.clear()
  }

  private claim(id: RequestId): boolean {
    const key = `${typeof id}:${id}`
    if (this.responded.has(key)) return false
    this.responded.add(key)
    return true
  }

  private write(msg: unknown): void {
    if (this.closedError) return
    this.output.write(`${JSON.stringify(msg)}\n`)
  }

  private onLine(line: string): void {
    if (!line.trim()) return
    let msg: { id?: unknown; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } }
    try {
      msg = JSON.parse(line)
    } catch {
      return // not protocol output
    }
    if (msg.method !== undefined && isRequestId(msg.id)) {
      this.onServerRequest(msg.id, msg.method, msg.params)
    } else if (msg.method !== undefined) {
      this.onNotification(msg.method, msg.params)
    } else if (isRequestId(msg.id)) {
      const key = String(msg.id)
      const p = this.pending.get(key)
      if (!p) return
      this.pending.delete(key)
      if (msg.error) p.reject(new JsonRpcError(msg.error.code, msg.error.message, msg.error.data))
      else p.resolve(msg.result)
    }
  }
}
