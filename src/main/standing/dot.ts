import type { DotStatus } from '../../shared/dot'
import type { AgentRun, AgentRunResult, StandingAgent, StandingState } from '../../shared/standing'
import type { BackgroundJob, Run } from '../../shared/types'
import type { StandingReader } from './types'

export interface DotStandingDeps {
  status(): DotStatus
  /** The dot's run on its room, when Chad has one. */
  run(roomId: string): Run | null
  /** Whether a confirmation the dot asked for waits on Chad in that run. */
  confirming(runId: string): boolean
  /** Whether the dot is typing now. */
  typing(): boolean
  /** Its delegated tasks still running (DotTasks.jobs). */
  tasks(): BackgroundJob[]
  /** When the room's newest message was written (ISO); null when none is mirrored. */
  lastMessageAt(): Promise<string | null>
}

/** The earliest start among running tasks (ISO), or null when none says. */
const earliest = (jobs: BackgroundJob[]): string | null =>
  jobs.reduce<string | null>((a, j) => (j.startedAt && (!a || j.startedAt < a) ? j.startedAt : a), null)

/**
 * The ChatGPT dot as a standing agent (Agents tab, spec item 8): one row while it is connected, named after it, with no
 * schedule (it is always on). Needs you while a confirmation it asked for waits on Chad, running while it types or a
 * task it delegated runs (since the earliest such task started), idle otherwise, each as of the room's newest message.
 * Open goes to its session in Orbit when Chad has one. Nothing while the dot is off, looking or not on the account; a
 * failed dot reads as the source's problem, with its reason.
 */
export function dotStanding(deps: DotStandingDeps): StandingReader {
  return {
    id: 'dot',
    async read() {
      const status = deps.status()
      if (status.state === 'error') throw new Error(status.error)
      if (status.state !== 'ready') return []
      const run = deps.run(status.roomId)
      const tasks = deps.tasks()
      const state: Extract<StandingState, 'needs-you' | 'running' | 'idle'> = run && deps.confirming(run.id) ? 'needs-you' : deps.typing() || tasks.length ? 'running' : 'idle'
      const result: AgentRunResult = state === 'idle' ? 'ok' : state
      const last = await deps.lastMessageAt()
      const at = (state === 'running' ? earliest(tasks) : null) ?? last ?? run?.lastEventAt ?? null
      const lastRun: AgentRun | null = at ? { id: 'latest', at, result, opens: false } : null
      const agent: StandingAgent = {
        key: `dot:${status.roomId}`,
        provider: 'dot',
        source: 'dot',
        name: status.name,
        schedule: null,
        enabled: null,
        state,
        lastRun,
        nextRunAt: null,
        runs: lastRun ? [lastRun] : [],
        opens: run !== null,
        ...(run ? { session: { type: 'run' as const, id: run.id } } : {}),
        freshness: { kind: 'live' },
      }
      return [agent]
    },
    // It opens in Orbit (StandingAgent.session), never in an app or on the web.
    link: async () => null,
  }
}
