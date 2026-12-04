import { ATTACHMENTS_ONLY_PROMPTS } from './providers/claude/history'
import { HISTORY_READ_TIMEOUT_MS } from './providers/types'
import type { ProviderAdapter, ProviderHistory, ProviderHistoryTurn, StoredTurn } from './providers/types'
import { waitAtMost, withDeadline } from './timeout'

export type Reconciled =
  | { kind: 'recovered'; assistantFinal: string }
  | { kind: 'interrupted' }
  | { kind: 'delivery_uncertain'; text: string }

const ELLIPSIS = '…'

const normalize = (s: string): string => s.replace(/\s+/g, ' ').trim()

/**
 * The provider's prompt is Orbit's message: equal after whitespace normalization, or, for a display text cut short
 * with an ellipsis (Claude's last-prompt line), a prefix of it. A message of attachments only has no text: Codex records
 * its prompt empty (its file lines left out) and Claude as one of ATTACHMENTS_ONLY_PROMPTS.
 */
function sameMessage(recorded: string | null, sent: string): boolean {
  if (recorded === null) return false
  const want = normalize(sent)
  if (normalize(recorded) === want) return true
  if (want === '') return ATTACHMENTS_ONLY_PROMPTS.has(recorded)
  if (!recorded.endsWith(ELLIPSIS)) return false
  const prefix = normalize(recorded.slice(0, -ELLIPSIS.length))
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
  const match = history?.turns.findLast((t) => sameMessage(t.userText, sent) && !endedBefore(t, at))
  if (match) {
    return match.status === 'completed' && match.assistantFinal !== null
      ? { kind: 'recovered', assistantFinal: match.assistantFinal }
      : { kind: 'interrupted' }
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
export async function readHistoryCapped(adapter: ProviderAdapter, nativeRef: string): Promise<ProviderHistory | null> {
  if (!(await connectedWithin(adapter, HISTORY_READ_TIMEOUT_MS))) throw new Error(`the provider was still starting after ${HISTORY_READ_TIMEOUT_MS} ms`)
  const read = Promise.resolve().then(() => adapter.readHistory(nativeRef))
  return withDeadline(read, HISTORY_READ_TIMEOUT_MS, `History read timed out after ${HISTORY_READ_TIMEOUT_MS} ms`)
}

/**
 * Whether the adapter's provider is connected within `ms` (an adapter with no connection always is): false while it is
 * still starting, its start going on with no time limit of its own; a start that failed rejects with its failure.
 */
export async function connectedWithin(adapter: ProviderAdapter, ms: number): Promise<boolean> {
  const up = adapter.connected?.()
  if (!up) return true
  if (!(await waitAtMost(up, ms))) return false
  await up
  return true
}
