import { IMAGE_PROMPT, PDF_PROMPT } from './providers/claude/history'
import { HISTORY_READ_TIMEOUT_MS } from './providers/types'
import type { ProviderAdapter, ProviderHistory, ProviderHistoryTurn, StoredTurn } from './providers/types'
import { withDeadline } from './timeout'

export type Reconciled =
  | { kind: 'recovered'; assistantFinal: string }
  | { kind: 'interrupted' }
  | { kind: 'delivery_uncertain'; text: string }

const ELLIPSIS = '…'

const normalize = (s: string): string => s.replace(/\s+/g, ' ').trim()

/**
 * The provider's prompt is Orbit's message: equal after whitespace normalization, or, for a display text cut short
 * with an ellipsis (Claude's last-prompt line), a prefix of it. A message of attachments only has no text: Codex records
 * its prompt empty (its PDF lines left out) and Claude as IMAGE_PROMPT or, when it carries a PDF, PDF_PROMPT.
 */
function sameMessage(recorded: string | null, sent: string): boolean {
  if (recorded === null) return false
  const want = normalize(sent)
  if (normalize(recorded) === want) return true
  if (want === '') return recorded === IMAGE_PROMPT || recorded === PDF_PROMPT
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
 * The provider's record, bounded as a whole by HISTORY_READ_TIMEOUT_MS (an adapter's own deadline may not cover
 * connecting). A throw or a timeout rejects; the caller leaves the run interrupted.
 */
export function readHistoryCapped(adapter: ProviderAdapter, nativeRef: string): Promise<ProviderHistory | null> {
  const read = Promise.resolve().then(() => adapter.readHistory(nativeRef))
  return withDeadline(read, HISTORY_READ_TIMEOUT_MS, `History read timed out after ${HISTORY_READ_TIMEOUT_MS} ms`)
}
