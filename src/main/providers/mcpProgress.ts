import { oneLine } from '../../shared/text'
import type { ThreadToolCall } from '../../shared/thread'
import { visible } from '../../shared/visibleText'

interface Call {
  turnId?: string
  name: string
  summary: string
}

/** Only outstanding calls, in order of their latest distinct update. Never part of history or a prompt. */
export class McpProgress {
  private runs = new Map<string, Map<string, Call>>()

  constructor(private changed: (runId: string) => void) {}

  start(runId: string, id: string, name: string, turnId?: string) {
    if (typeof id !== 'string' || !id || !name) return
    const calls = this.runs.get(runId) ?? new Map<string, Call>()
    if (calls.has(id)) return
    calls.set(id, { name: oneLine(visible(name.slice(0, 512)), 100), summary: '', ...(turnId && { turnId }) })
    this.runs.set(runId, calls)
  }

  update(runId: string, id: string, message: string, turnId?: string) {
    const calls = this.runs.get(runId)
    const call = calls?.get(id)
    if (!calls || !call || call.turnId !== turnId || typeof message !== 'string') return
    const summary = oneLine(visible(message.slice(0, 1024)))
    if (!summary || summary === call.summary) return
    calls.delete(id)
    calls.set(id, { ...call, summary })
    this.changed(runId)
  }

  finish(runId: string, id: string, turnId?: string) {
    const calls = this.runs.get(runId)
    const call = calls?.get(id)
    if (!calls || !call || call.turnId !== turnId) return
    const shown = call === this.latest(calls)
    calls.delete(id)
    if (!calls.size) this.runs.delete(runId)
    if (shown) this.changed(runId)
  }

  /** Resume can replay items before Codex identifies the running turn. Publish only its open calls. */
  adopt(runId: string, turnId: string, pending: McpProgress) {
    const calls = pending.runs.get(runId)
    if (!calls) return
    for (const [id, call] of calls) if (call.turnId !== turnId) calls.delete(id)
    if (calls.size) this.runs.set(runId, calls)
    if (this.latest(calls)) this.changed(runId)
  }

  clear(runId: string) {
    const calls = this.runs.get(runId)
    if (!calls) return
    this.runs.delete(runId)
    if (this.latest(calls)) this.changed(runId)
  }

  current(runId: string): ThreadToolCall | null {
    const call = this.latest(this.runs.get(runId))
    return call ? { name: call.name, summary: call.summary } : null
  }

  private latest(calls?: Map<string, Call>) {
    let latest: Call | undefined
    if (calls) for (const call of calls.values()) if (call.summary) latest = call
    return latest
  }
}
