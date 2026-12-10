import { stat } from 'node:fs/promises'
import { errorMessage } from '../../../shared/errors'
import { OUTSIDE_STALE_AFTER_MS } from '../../../shared/status'
import type { BackgroundJob } from '../../../shared/types'
import { isMissing } from '../../fsErrors'
import { CODEX_PAGE_SIZE, codexThreadPages, type CodexCaller } from './pages'
import type { Thread } from './protocol/v2/Thread'
import { rolloutOpenTurn } from './rollout'

/**
 * A sub-agent whose rollout has not been written for this long is not running, and its rollout is not read: a child
 * Codex stopped without ending its turn (the app quit under it) would otherwise read as running for good.
 */
export const SUBAGENT_QUIET_MS = OUTSIDE_STALE_AFTER_MS

/** Failures already logged, so an app-server Orbit cannot ask, or a rollout it cannot read, logs once, not on every scan. */
const logged = new Set<string>()

function logOnce(message: string): void {
  if (logged.has(message)) return
  logged.add(message)
  console.warn(`[orbit] ${message}`)
}

/**
 * Read only: the `thread_spawn` sub-agents of a Codex thread that are running now, as `agent` jobs for its card. The
 * children are listed by the app-server (thread/list with `parentThreadId`, spawn sources only, from its index without
 * a rollout scan), whose status says nothing about a thread another process runs. A child is running when its rollout
 * was written within SUBAGENT_QUIET_MS (a stat, nothing read past it) and its last turn is still open
 * (rolloutOpenTurn), whose latest step is the job's activity. A finished child is not listed, so a refresh drops it;
 * one with no rollout on disk (ephemeral) never shows, and one whose rollout cannot be read (EACCES) is left out alone,
 * logged once. A listing that fails (no app-server, a refusal) says nothing of the children, so it gives null, never
 * none: the caller keeps the jobs it knows, which a failed lookup must never read as all finished. Each distinct
 * failure is logged once.
 */
export async function codexSubagentJobs(codex: CodexCaller, parentThreadId: string, now = Date.now()): Promise<BackgroundJob[] | null> {
  const children: Thread[] = []
  try {
    // modelProviders []: every provider's, so a session on OpenRouter (its own model provider) has its sub-agents listed too.
    const params = { parentThreadId, sourceKinds: ['subAgentThreadSpawn' as const], useStateDbOnly: true, limit: CODEX_PAGE_SIZE, modelProviders: [] }
    for await (const page of codexThreadPages(codex, params)) children.push(...page)
  } catch (err) {
    logOnce(`could not list the codex sub-agents of thread ${parentThreadId}: ${errorMessage(err)}`)
    return null
  }
  const jobs = await Promise.all(children.map((c) => runningJob(c, now)))
  return jobs.filter((j): j is BackgroundJob => j !== null)
}

/**
 * A child as a running job, or null when it has no rollout, is quiet for SUBAGENT_QUIET_MS, or its last turn ended.
 * Its activity always carries its rollout's newest write, a step or not, so the job's own sign of life keeps it
 * counting (liveBackgroundJobs) on a row with no record read, as a session Orbit drives has.
 */
async function runningJob(child: Thread, now: number): Promise<BackgroundJob | null> {
  if (!child.path) return null
  try {
    const { mtimeMs } = await stat(child.path)
    if (now - mtimeMs > SUBAGENT_QUIET_MS) return null
    const turn = await rolloutOpenTurn(child.path)
    if (!turn) return null
    return {
      id: child.id,
      kind: 'agent',
      name: child.agentNickname?.trim() || child.agentRole?.trim() || child.name?.trim() || child.preview.trim().split('\n')[0] || null,
      startedAt: new Date(child.createdAt * 1000).toISOString(),
      activity: { ...(turn.step ?? { tool: null, text: null }), at: new Date(mtimeMs).toISOString() },
    }
  } catch (err) {
    // A rollout gone since the listing is a child that ended; one Orbit cannot read is this child's problem alone.
    if (!isMissing(err)) logOnce(`could not read the rollout of codex sub-agent ${child.id}: ${errorMessage(err)}`)
    return null
  }
}
