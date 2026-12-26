import { CAPABILITY_NOTICE, DELEGATION_OPENER } from '../shared/orbitContext'
import { ATTACHMENTS_ONLY_PROMPTS } from './providers/claude/history'
import { HISTORY_READ_TIMEOUT_MS } from './providers/types'
import type { ProviderAdapter, ProviderHistory, ProviderHistoryTurn, StoredTurn } from './providers/types'
import { unlessAborted, waitAtMost, withDeadline } from './timeout'

export type Reconciled =
  | { kind: 'recovered'; assistantFinal: string; turnId?: string; requestId?: string }
  | { kind: 'interrupted'; failed?: true; turnId?: string; requestId?: string }
  | { kind: 'delivery_uncertain'; text: string }

const ELLIPSIS = '…'

const normalize = (s: string): string => s.replace(/\s+/g, ' ').trim()
const PREVIEW_SUFFIXES = [DELEGATION_OPENER, CAPABILITY_NOTICE + ' ' + DELEGATION_OPENER].map(normalize)

/**
 * The provider's prompt is Orbit's message: equal after whitespace normalization, or, for a display text cut short
 * with an ellipsis (Claude's last-prompt line), a prefix of it. A message of attachments only has no text: Codex records
 * its prompt empty (its file lines left out) and Claude as one of ATTACHMENTS_ONLY_PROMPTS.
 */
function sameMessage(recorded: string | null, sent: string): boolean {
  if (recorded === null) return false
  const want = normalize(sent)
  if (normalize(recorded) === want) return true
  if (want === '' && ATTACHMENTS_ONLY_PROMPTS.has(recorded)) return true
  if (!recorded.endsWith(ELLIPSIS)) return false
  const prefix = normalize(recorded.slice(0, -ELLIPSIS.length))
  // A truncated Claude preview can end even inside the opening tag. Compare to the stored words first.
  const tail = prefix.slice(want.length).trimStart()
  if (prefix.startsWith(want) && tail && PREVIEW_SUFFIXES.some((suffix) => suffix.startsWith(tail))) return true
  return prefix.length > 0 && want.startsWith(prefix)
}

/**
 * The time Orbit stored the message, as the record would show it: floored to the second for a record kept in whole
 * seconds, so a turn or activity in that same second counts as not before the send.
 */
function sentAt(lastUserAt: string | null, history: ProviderHistory | null | undefined): number | null {
  if (lastUserAt === null) return null
  const ms = Date.parse(lastUserAt)
  return history?.precision === 's' ? Math.floor(ms / 1000) * 1000 : ms
}

/** A turn that ended before Orbit stored the message answered an earlier send of the same text, not this one. */
const endedBefore = (t: ProviderHistoryTurn, at: number | null): boolean =>
  t.endedAt !== null && at !== null && Date.parse(t.endedAt) < at

/**
 * Decides, from the provider's own record, what became of a run's last turn while Orbit was closed. Only a
 * completed turn with an answer whose prompt is Orbit's last user message is recovered; a missing or unreadable
 * record never reads as finished. Delivery is uncertain only when nothing after the message exists anywhere.
 */
export function reconcileRun(stored: StoredTurn, history: ProviderHistory | null): Reconciled {
  const { lastUserText: sent } = stored
  if (sent === null) return { kind: 'interrupted' }
  const at = sentAt(stored.lastUserAt, history)
  const match = history?.turns.findLast(t => {
    if (endedBefore(t, at)) return false
    // A previous steer can finish after a second, identical message was saved but never dispatched.
    if (t.steeredAt !== undefined && t.steeredText !== undefined)
      return (at === null || (t.steeredAt !== null && Date.parse(t.steeredAt) >= at)) && sameMessage(t.steeredText, sent)
    return sameMessage(t.userText, sent)
  })
  if (match) {
    const identity = {
      ...(match.turnId && { turnId: match.turnId }), ...(match.requestId && { requestId: match.requestId }),
    }
    if (match.status === 'completed' && match.assistantFinal !== null)
      return { kind: 'recovered', assistantFinal: match.assistantFinal, ...identity }
    // The session still reopens interrupted. Its attempt can report the provider's explicit failure.
    return match.status === 'failed' ? { kind: 'interrupted', failed: true, ...identity } : { kind: 'interrupted' }
  }
  // In whole seconds, activity in the send's own second may be after it, so it counts.
  const activityAfter =
    history?.lastActivityAt != null &&
    (at === null || (history.precision === 's' ? Date.parse(history.lastActivityAt) >= at : Date.parse(history.lastActivityAt) > at))
  return stored.hasLaterEvent || activityAfter ? { kind: 'interrupted' } : { kind: 'delivery_uncertain', text: sent }
}

/**
 * The provider's record, the read bounded by HISTORY_READ_TIMEOUT_MS once the provider is connected (an adapter's own
 * deadline may not cover connecting). The provider's start has no time limit: this waits on it at most as long again,
 * then rejects saying it is still starting. A throw or a timeout rejects; the caller leaves the run interrupted.
 */
export async function readHistoryCapped(adapter: Pick<ProviderAdapter, 'connected' | 'readHistory'>, nativeRef: string, signal?: AbortSignal, through?: string | number): Promise<ProviderHistory | null> {
  signal?.throwIfAborted()
  if (!(await unlessAborted(connectedWithin(adapter, HISTORY_READ_TIMEOUT_MS), signal))) throw new Error(`the provider was still starting after ${HISTORY_READ_TIMEOUT_MS} ms`)
  const timeout = new AbortController()
  const stop = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal
  const message = `History read timed out after ${HISTORY_READ_TIMEOUT_MS} ms`
  stop.throwIfAborted()
  return withDeadline(unlessAborted(adapter.readHistory(nativeRef, stop, through), stop), HISTORY_READ_TIMEOUT_MS, message, () => timeout.abort(new Error(message)))
}

/**
 * Whether the adapter's provider is connected within `ms` (an adapter with no connection always is): false while it is
 * still starting, its start going on with no time limit of its own; a start that failed rejects with its failure.
 */
export async function connectedWithin(adapter: Pick<ProviderAdapter, 'connected'>, ms: number): Promise<boolean> {
  const up = adapter.connected?.()
  if (!up) return true
  if (!(await waitAtMost(up, ms))) return false
  await up
  return true
}
