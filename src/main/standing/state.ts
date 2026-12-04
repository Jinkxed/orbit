import type { AgentRun, StandingState } from '../../shared/standing'

/**
 * Where a scheduled agent (a desktop task, a Codex automation) stands: a latest run that waits on Chad or still runs
 * says so, then its switch, then its latest run's result. `latestRun` is its newest run that ran (a skip is not one).
 */
export function scheduledState(enabled: boolean, latestRun: AgentRun | null | undefined): StandingState {
  const result = latestRun?.result
  if (result === 'needs-you' || result === 'running') return result
  if (!enabled) return 'paused'
  return result === 'failed' ? 'failed' : 'scheduled'
}
