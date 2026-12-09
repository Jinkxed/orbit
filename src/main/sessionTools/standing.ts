/**
 * How a session Orbit runs stands, as the `orbit` tools tell an agent (list_side_sessions, read_session): in words for
 * an agent, not the card's. The card's "Waiting for you" means the user's turn; to an agent reading another session it
 * would read as that session needing something, when its turn simply ended.
 */
import { runState } from '../../shared/runs'
import { isObserved } from '../../shared/outside'
import { runWaitingReason, runWorking } from '../../shared/status'
import type { NeedsYouReason, PendingRequest, Run } from '../../shared/types'

export const WAITING: Record<NeedsYouReason, string> = {
  approval: 'Waiting on the user to approve a tool call',
  question: 'Waiting on the user to answer its question',
  text: 'Waiting on the user (its reply asks something)',
}

/**
 * The kinds of request a run waits on: its `pending` open ones, and an approval when the permission hook holds `held`
 * for its session (a session Orbit does not drive), so both tools see what its thread view sees.
 */
export const openKinds = (pending: readonly PendingRequest['kind'][], held: number): readonly PendingRequest['kind'][] =>
  held > 0 ? [...pending, 'approval'] : pending

/** How run `run` stands: as its thread view says, except a turn it ended with output is said so. */
export function standing(run: Run, kinds: readonly PendingRequest['kind'][], now: number): string {
  const reason = runWaitingReason(run, kinds)
  if (reason) return WAITING[reason]
  // Idle with output and nothing else going on (no loop or background work, no Stop under way, not continued
  // elsewhere): a turn it ended. Idle with no output yet stays Idle.
  if (run.status === 'idle' && run.hasOutput && !run.stopping && !runWorking(run, now) && !isObserved(run)) return 'Finished its turn'
  const { text } = runState(run, now)
  return run.status === 'failed' && run.error ? `${text}: ${run.error}` : text
}
