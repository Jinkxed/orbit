import type { ChangeEvent } from '../../shared/types'
import type { Revision } from '../../shared/portableAgents'
import { isCliProvider } from '../../shared/types'
import type { HousekeeperJobs } from '../housekeeper-jobs'
import { ManagedRuns } from '../managedRuns'
import { onComposerRequests } from '../managedRequests'
import { slackScreen } from '../managedSlack'
import { PortableAgents } from '../portableAgents'
import { ManagedAgentConversation } from '../sessionTools/managedAgents'
import type { SessionsDeps } from '../sessions'

interface ManagedOptions {
  orbitHome(): string
  jobs: Pick<HousekeeperJobs, 'housekeeper' | 'limited'>
  providersDetected(): boolean
  quitting(): boolean
  broadcast(event: ChangeEvent): void
  requestsChanged(runId: string): void
  onResume(wake: () => void): () => void
}

/** Owns the scheduler and its wake listener for the lifetime of the launch. */
export function createManagedRuntime(sessions: SessionsDeps, options: ManagedOptions) {
  const { broadcast, quitting } = options
  const portable = new PortableAgents(options.orbitHome)
  const runs = new ManagedRuns(
    portable,
    { ...sessions, providerShown: (provider) =>
      isCliProvider(provider) && options.providersDetected() && sessions.providerShown?.(provider) === true },
    broadcast,
    quitting,
    Date.now,
    slackScreen(options.jobs),
  )
  let removeWake: (() => void) | undefined
  let disposed = false
  const composerChanged = (runId: string) => {
    if (disposed) return
    broadcast({ kind: 'managed-request', runId })
    broadcast({ kind: 'sessions', runIds: [runId] })
    options.requestsChanged(runId)
  }
  const conversation = new ManagedAgentConversation(sessions.db, portable, runs, sessions.home, composerChanged)
  onComposerRequests(sessions.db, composerChanged)

  return {
    portable,
    runs,
    conversation,
    saveAgent(raw: unknown, previous?: Revision, imported = false, sourceRunId?: string) {
      const draft = portable.save(raw, previous, imported, sourceRunId)
      if (previous) runs.draftSaved(draft.id)
      broadcast({ kind: 'portable', savedId: draft.id })
      return draft
    },
    start() {
      if (removeWake || disposed || quitting()) return
      runs.start()
      removeWake = options.onResume(() => void runs.tick())
      broadcast({ kind: 'managed' })
    },
    dispose() {
      if (disposed) return
      disposed = true
      removeWake?.()
      runs.dispose()
    },
  }
}

export type ManagedRuntime = ReturnType<typeof createManagedRuntime>
