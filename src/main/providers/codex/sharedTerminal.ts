import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { fileNames, type UserMessage } from '../../../shared/attachments'
import { isPlainRef } from '../../../shared/runs'
import type { WaitingMessage } from '../../../shared/thread'
import { isMissing } from '../../fsErrors'
import { allPages } from './pages'
import type { ThreadQueueListResponse } from './protocol/v2/ThreadQueueListResponse'
import { JsonRpcError, type JsonRpcClient } from '../jsonrpc'
import { ticketContext, ticketPolicyContext, userInput, uuidV7 } from './adapter'
import { codexHome } from './lockdown'
import { checkConnection, loadedThreadIds, timedRequest, trustedCodexSocket } from './server'
import type { ThreadReadResponse } from './protocol/v2/ThreadReadResponse'
import type { ThreadTurnsListResponse } from './protocol/v2/ThreadTurnsListResponse'
import type { ThreadQueueAddResponse } from './protocol/v2/ThreadQueueAddResponse'
import type { TurnSteerResponse } from './protocol/v2/TurnSteerResponse'

const READ_MS = 5000
export const CODEX_MOVED = 'The live Codex session changed. Check the thread before sending again.'
export const CODEX_WAITING = 'Answer the pending request in Codex before sending another message.'
export class UnconfirmedTerminalSend extends Error {}

export type TerminalState = 'idle' | 'active' | 'waiting' | 'readonly'
export interface SharedCodex {
  state(threadId: string): Promise<TerminalState | null>
  send(threadId: string, message: UserMessage): Promise<boolean>
  queued?(threadId: string): WaitingMessage[]
  socket(threadId: string): Promise<string | null>
}

/**
 * A separate CLI normally has its own local daemon. Never start it, resume a stored thread on it, or change
 * its configuration. Inspect and send on the same connection. Codex consumes its own queue when idle.
 * A steer requires the current turn id, and we never retry it as a new turn.
 */
export function sharedCodex(home = () => codexHome(), trackerGuidance?: (threadId: string) => string): SharedCodex {
  // A failed probe does not release a thread. Only a confirmed unload or removal of the daemon's
  // endpoint returns it to the usual quiet-period check.
  const verified = new Map<string, string>()
  const pending = new Map<string, Map<string, WaitingMessage>>()

  async function reconcile(rpc: JsonRpcClient, threadId: string): Promise<void> {
    const queue = pending.get(threadId)
    if (!queue) return
    const checking = [...queue.keys()]
    const entries = await allPages('thread/queue/list', cursor =>
      timedRequest<ThreadQueueListResponse>(rpc, 'thread/queue/list', { threadId, cursor }, READ_MS))
    const remaining = new Set(entries.map(e => e.clientUserMessageId))
    for (const key of checking) if (!remaining.has(key)) queue.delete(key)
    if (!queue.size && pending.get(threadId) === queue) pending.delete(threadId)
  }

  async function withThread<T>(id: string, use: (rpc: JsonRpcClient, state: TerminalState, path: string) => Promise<T>): Promise<T | null> {
    if (!isPlainRef(id)) return null
    let path: string
    try {
      path = trustedCodexSocket(join(home(), 'app-server-control', 'app-server-control.sock'))
    } catch (error) {
      const previous = verified.get(id)
      if (!isMissing(error) || (previous && lstatSync(previous, { throwIfNoEntry: false })) || pending.has(id)) throw new Error(CODEX_MOVED)
      verified.delete(id)
      return null
    }
    const connection = await checkConnection(path)
    if (!connection) throw new Error(CODEX_MOVED)
    try {
      const state = await terminalState(connection.rpc, id)
      if (pending.has(id)) await reconcile(connection.rpc, id)
      if (state === null) {
        if (pending.has(id)) throw new Error(CODEX_MOVED)
        verified.delete(id)
        return null
      }
      verified.set(id, path)
      return await use(connection.rpc, state, path)
    } finally {
      connection.close()
    }
  }

  return {
    queued: (id) => [...(pending.get(id)?.values() ?? [])],
    state: (id) => withThread(id, async (_, state) => state).catch(() => 'readonly' as const),
    socket: (id) => withThread(id, async (_, state, path) => state === 'readonly' ? null : path).catch(() => null),
    send: async (id, message) => (await withThread(id, async (rpc, state) => {
      const key = await sendInput(rpc, id, state, message, trackerGuidance)
      if (key) {
        const queue = pending.get(id) ?? new Map<string, WaitingMessage>()
        queue.set(key, { id: key, text: message.text, at: new Date().toISOString(), files: fileNames(message.images) })
        pending.set(id, queue)
      }
      return true
    })) ?? false,
  }
}

async function terminalState(rpc: JsonRpcClient, threadId: string): Promise<TerminalState | null> {
  if (!(await loadedThreadIds(rpc, READ_MS)).includes(threadId)) return null
  const { thread } = await timedRequest<ThreadReadResponse>(rpc, 'thread/read', { threadId, includeTurns: false }, READ_MS)
  if (thread.id !== threadId) throw new Error(CODEX_MOVED)
  if (thread.source !== 'cli' && thread.originator !== 'codex-tui') return null
  if (thread.canAcceptDirectInput !== true) return 'readonly'
  if (thread.status.type === 'idle') return 'idle'
  if (thread.status.type !== 'active') return 'readonly'
  return thread.status.activeFlags.length ? 'waiting' : 'active'
}

async function sendInput(rpc: JsonRpcClient, threadId: string, state: TerminalState, message: UserMessage, trackerGuidance?: (threadId: string) => string): Promise<string | null> {
  if (state === 'waiting') throw new Error(CODEX_WAITING)
  if (state === 'readonly') throw new Error(CODEX_MOVED)
  if (message.command) throw new Error('Run slash commands in the shared Codex terminal.')
  const params = { threadId, clientUserMessageId: uuidV7(), input: [...userInput(message), trackerGuidance ? ticketPolicyContext(trackerGuidance(threadId)) : ticketContext] }
  let expectedTurnId: string | undefined
  if (state === 'active') {
    const { data } = await timedRequest<ThreadTurnsListResponse>(rpc, 'thread/turns/list', {
      threadId, sortDirection: 'desc', limit: 1, itemsView: 'notLoaded',
    }, READ_MS)
    if (data[0]?.status !== 'inProgress' || !data[0].id) throw new Error(CODEX_MOVED)
    expectedTurnId = data[0].id
  }
  try {
    if (expectedTurnId) {
      const result = await timedRequest<TurnSteerResponse>(rpc, 'turn/steer', { ...params, expectedTurnId }, 30_000)
      if (result.turnId === expectedTurnId) return null
    } else {
      // turn/start can silently steer a different turn that just began. Queue on the owning daemon instead.
      const result = await timedRequest<ThreadQueueAddResponse>(rpc, 'thread/queue/add', params, 30_000)
      if (result.queuedSubmission?.clientUserMessageId === params.clientUserMessageId) return params.clientUserMessageId
    }
  } catch (err) {
    if (err instanceof JsonRpcError) throw err
  }
  throw new UnconfirmedTerminalSend('Codex did not confirm delivery. Check the terminal before sending again.')
}
