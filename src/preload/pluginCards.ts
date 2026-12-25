import { isRecord } from '../shared/guards'
import { applyCardOrder } from '../shared/plugins/cardOrder'

function roots(families: unknown) {
  return Array.isArray(families) ? families.flatMap(family => isRecord(family) && typeof family.root === 'string' ? [family.root] : []) : []
}

function identityKey(identity: unknown) {
  return isRecord(identity) && typeof identity.workspaceId === 'string' && typeof identity.userId === 'string'
    ? JSON.stringify([identity.workspaceId, identity.userId]) : undefined
}

/** Negotiate compact orders only on the trusted side of the guest bridge. */
export function pluginProjectCalls(invoke: (method: string, input?: unknown) => Promise<unknown>) {
  let sequence = 0
  let current: { revision: number; identity: string; order: string[] } | undefined
  function accept(snapshot: unknown) {
    current = undefined
    if (!isRecord(snapshot) || typeof snapshot.revision !== 'number' || !Number.isSafeInteger(snapshot.revision)) return
    const identity = identityKey(snapshot.identity)
    if (identity) current = { revision: snapshot.revision, identity, order: roots(snapshot.families) }
  }

  async function deliver(method: string, input: unknown, request: number) {
    const check = () => { if (request !== sequence) throw new Error('missing') }
    check()
    const compact = method === 'cardChanges' && isRecord(input) && Number.isSafeInteger(input.revision)
    const reply = await invoke(method, compact ? { revision: input.revision, orderEdits: true } : input)
    check()
    if (method === 'connect') {
      accept(isRecord(reply) ? reply.sessions : undefined)
      return reply
    }
    if (method === 'snapshot') {
      accept(reply)
      return reply
    }
    if (!isRecord(reply)) return reply
    if ('reset' in reply) {
      accept(reply.reset)
      return reply
    }
    const { orderEdit, ...patch } = reply
    if (orderEdit === undefined) {
      if (current && current.identity === identityKey(reply.identity) && typeof reply.revision === 'number') {
        current.revision = reply.revision
        if (Array.isArray(reply.order)) current.order = reply.order
      }
      return reply
    }
    if (current && compact && current.revision === input.revision && current.identity === identityKey(reply.identity) &&
      reply.revision === current.revision + 1) {
      const order = applyCardOrder(current.order, current.revision, orderEdit, roots(reply.changed))
      if (order) {
        current = { ...current, revision: reply.revision, order }
        return { ...patch, order }
      }
    }
    const reset = await invoke('snapshot')
    check()
    accept(reset)
    return { reset }
  }

  // The host holds shared replies briefly. Let one overlapping refresh wait
  // for that reply, keeping both the base revision and queue size bounded.
  let pending: Promise<unknown> | undefined
  let queued = false
  return async (method: string, input?: unknown) => {
    if (method !== 'connect' && method !== 'snapshot' && method !== 'cardChanges') return invoke(method, input)
    if (queued) throw new Error('conflict')
    if (method === 'connect') sequence++
    const request = sequence
    if (pending) {
      queued = true
      try { await pending } catch { /* A new snapshot can recover a failed read. */ }
      queued = false
    }
    const reply = deliver(method, input, request)
    pending = reply
    try { return await reply } finally { if (pending === reply) pending = undefined }
  }
}
