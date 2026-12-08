import type { DotAccount } from '../providers/dot/auth'
import { DotMirror } from '../providers/dot/mirror'
import { DotSync } from '../providers/dot/sync'
import type { DotApi, DotRoom, DotStopReason } from '../providers/dot/types'
import { DotTasks, type DotTasksDeps } from './tasks'

/** ChatGPT's dot endpoints, with the same client bound to one account and connection (DotClient.boundTo). */
export type DotAccountApi = DotApi & { boundTo(account: DotAccount, signal?: AbortSignal): DotApi }

export interface DotConnectionDeps {
  /** The client each connection's own is bound from. */
  client: DotAccountApi
  /** Orbit's data root, where the room's mirror is kept. */
  dataRoot: string
  /** Orbit's version, for the sync's user agent. */
  version: string
  /** The tasks' callbacks and pacing (their api and mirror are the connection's). */
  tasks: Omit<DotTasksDeps, 'api' | 'mirror'>
  /** Said once, as it ends, before its tasks and sync stop. */
  onEnd(reason: DotStopReason): void
}

/**
 * One connection to the dot: the account and person it was found for, its room, the client bound to both (every call
 * it makes is made as that account alone, and none goes once it ended), the room's mirror, the sync that keeps it
 * current and the tasks it follows. The service, the wiring and the adapter hold this same object, so "is this still
 * the connection?" has one answer: it has not ended (its signal is not aborted). Nothing starts until start().
 */
export class DotConnection {
  private readonly controller = new AbortController()
  /** Aborted once it ended (end), with the reason. */
  readonly signal = this.controller.signal
  /** Bound to `identity` and this connection: it sends nothing once the connection ended. */
  readonly api: DotApi
  readonly mirror: DotMirror
  readonly sync: DotSync
  readonly tasks: DotTasks

  constructor(
    readonly identity: DotAccount,
    readonly room: DotRoom,
    private readonly deps: DotConnectionDeps,
  ) {
    this.api = deps.client.boundTo(identity, this.signal)
    this.mirror = new DotMirror(deps.dataRoot, room.id)
    this.sync = new DotSync({ api: this.api, mirror: this.mirror, version: deps.version })
    this.tasks = new DotTasks({ ...deps.tasks, api: this.api, mirror: this.mirror })
  }

  get ended(): boolean {
    return this.signal.aborted
  }

  /** Starts its sync on the room; settles once the initial read is mirrored, rejecting with why it could not be. */
  start(): Promise<void> {
    return this.sync.start(this.room)
  }

  /**
   * Ends it, for `reason`, once: its client first (a send, upload, inspection or answer still waiting for credentials
   * or a refresh never goes), then onEnd, then its tasks and sync stop.
   */
  end(reason: DotStopReason): void {
    if (this.ended) return
    this.controller.abort(reason)
    try {
      this.deps.onEnd(reason)
    } finally {
      this.tasks.stop()
      this.sync.stop()
    }
  }
}
