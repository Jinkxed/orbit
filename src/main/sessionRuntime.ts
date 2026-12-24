import { homedir } from 'node:os'
import type { DatabaseSync } from 'node:sqlite'
import type { ChangeEvent } from '../shared/types'
import type { DotStatus } from '../shared/dot'
import { macOSBlocks } from './folderGrant'
import type { SessionsDeps } from './sessions'
import type { RunSupervisor } from './supervisor'

type SessionOptions = Partial<Omit<SessionsDeps, 'db' | 'supervisor' | 'home' | 'threadChanged' | 'waitingFor' | 'dot' | 'boardChanged'>> & {
  dot?: { status(): DotStatus }
  ready: Promise<unknown>
  broadcast(event: ChangeEvent): void
}

/** One set of session operations and held replies for desktop and session tools. */
export function createSessionDeps(db: DatabaseSync, supervisor: RunSupervisor, options: SessionOptions): SessionsDeps {
  const { ready, broadcast, dot, sources = [], folderChecks = macOSBlocks(), ...deps } = options
  const sessions: SessionsDeps = {
    ...deps,
    db,
    supervisor,
    sources,
    home: homedir(),
    folderChecks,
    threadChanged: (key, filed) => broadcast({ kind: 'thread', key, ...filed }),
    waitingFor: (runId) => supervisor.heldFor(runId),
    // A session with the dot goes into its room while it is ready.
    dot: () => {
      const status = dot?.status()
      return status?.state === 'ready' && status.roomId ? { roomId: status.roomId, name: status.name ?? 'dot' } : null
    },
    // The dot's first run is pinned as it starts: an open board reads its layout again.
    boardChanged: () => broadcast({ kind: 'board' }),
  }
  sessions.held?.bind(sessions, ready)
  return sessions
}
