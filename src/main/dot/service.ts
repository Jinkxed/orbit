import { isDeepStrictEqual } from 'node:util'
import { DOT_ENABLED_KEY, dotWanted, type DotStatus } from '../../shared/dot'
import { errorMessage } from '../../shared/errors'
import { type DotUpdatesClock, SYSTEM_CLOCK } from '../clock'
import { CallTimeoutError } from '../providers/codex/pages'
import { type DotAccount, sameIdentity } from '../providers/dot/auth'
import type { DotSyncEvents, DotSyncHealth } from '../providers/dot/sync'
import { type DotApi, type DotPrimary, type DotRoom, type DotStopReason, isTransientDotError } from '../providers/dot/types'
import type { DotConnection } from './connection'
import type { DotDestination } from './updates'
import type { SettingKey } from '../../shared/settingKeys'

/**
 * How a call over Orbit's Codex app-server connection fails when the connection went: "codex app-server connection
 * closed" (the Codex adapter closing or aborting it, providers/codex/adapter.ts), "codex app-server closed its output"
 * (the JSON-RPC reader at the stream's end, providers/jsonrpc.ts, under the connection's name) and "codex app-server
 * exited" (the process ending, providers/codex/adapter.ts and providers/codex/appServer.ts). A typed error raised there
 * would replace this match.
 */
const CODEX_GONE = /^codex app-server (connection closed|closed its output|exited)/

/**
 * Whether a failure may pass by itself: a dot call's (isTransientDotError), or a call to Codex that got no answer (past
 * its deadline, or the app-server connection gone, as while the ChatGPT app updates). Codex answering with an error is
 * not one.
 */
const mayPass = (err: unknown): boolean => isTransientDotError(err) || err instanceof CallTimeoutError || (err instanceof Error && CODEX_GONE.test(err.message))

/** What the service hears from the dot's sync: whether its socket is live, and what is failing (its health). */
export type DotSyncWatch = Pick<DotSyncEvents, 'live' | 'health'>

/** The dot's connection (DotConnection) as the service holds it: who and where it is, and how it ends. */
export type DotServiceConnection = Pick<DotConnection, 'identity' | 'room' | 'end' | 'ended'>

/**
 * Connects to the dot's room once it is found and starts its sync, telling `events` what it says: `started` settles once
 * its initial read is mirrored (rejecting with why it could not be), and the connection's end stops it, saying why
 * (DotStopReason): the dot turned off or gone, or Orbit quitting ('off'), a failure, its start's included ('failed'),
 * or another account or room taking its place ('replaced'); once ended, it says nothing more. `account`
 * (CodexAccount's) is the one the dot was found for: the connection's calls are made as it alone. Throws when it cannot
 * start at all.
 */
export type StartDotSync = (
  primary: DotPrimary,
  room: DotRoom,
  events: DotSyncWatch,
  account: DotAccount,
) => { connection: DotServiceConnection; started: Promise<void> }

/** Who Codex is signed in as: not installed, signed in to no ChatGPT account, or signed in (the account and the person). */
export type CodexAccount = { state: 'missing' } | { state: 'signed-out' } | { state: 'signed-in'; account: DotAccount }

/**
 * Why the dot is decided again. 'look' (launch, a setting, Try again, a retry, a room change) looks it up whatever
 * stands. 'sign-in' (Codex's sign-in may have changed) looks it up only when the account or person changed, or no sync
 * is up and healthy: the same sign-in has the same dot.
 */
export type DotRefreshReason = 'look' | 'sign-in'

export interface DotServiceDeps {
  /** A stored setting's value; null when unset. */
  getSetting(key: SettingKey): string | null
  /** Who Codex is signed in as now, read past any kept token. Rejects when it cannot tell. */
  codexAccount(): Promise<CodexAccount>
  /** The lookups, each made as `account` (CodexAccount's, read just before) alone. */
  api: { primary(account: DotAccount): ReturnType<DotApi['primary']>; room(roomId: string, account: DotAccount): ReturnType<DotApi['room']> }
  startSync: StartDotSync
  /** Tells the windows the dot's status changed (the `{kind: 'dot'}` change event). */
  broadcast(): void
  /** Each status a refresh settles on, said again even when unchanged (the adapter refuses waiting messages by it). */
  settled?(status: DotStatus): void
  /** Says a failure in the dot's thread (a notice): an error once while it lasts, a part's failure each time it changes. */
  notice?(message: string): void
  /** The retry timer's clock, for tests. */
  clock?: DotUpdatesClock
}

/** What the dot's state says while Chad turned it on and Codex is not signed in. */
export const DOT_NO_CODEX = 'Codex is not signed in. Sign in to Codex in the ChatGPT app, then try again.'
/** What it says while Codex is not found (turned on, or while a dot was syncing). */
export const DOT_CODEX_MISSING = 'Codex was not found. Install or update the ChatGPT app, then try again.'

/** The first automatic retry after an error; each one after waits twice as long, up to DOT_RETRY_MAX_MS. */
export const DOT_RETRY_MS = 30_000
export const DOT_RETRY_MAX_MS = 10 * 60_000

/**
 * The parts whose failure shows as a warning on the ready dot: the sync's reads of new messages and its backfill of
 * older ones (DotSyncHealth's `new` and `older`), and a lookup that failed in passing.
 */
const SYNC = 'sync'
const OLDER = 'sync-older'
const LOOKUP = 'lookup'

/** The dot found and synced: its connection (its room and the account it was found on), and its socket once it said. */
interface Syncing {
  connection: DotServiceConnection
  ready: Extract<DotStatus, { state: 'ready' }>
  /** The initial read: the dot shows ready only once it is done. */
  started: Promise<void>
  /** The initial read is done: the sync is healthy, and a lookup failing in passing leaves it running. */
  up: boolean
  live?: boolean
  /** What the sync last said is failing; shown once it is up. */
  health: DotSyncHealth
}

/**
 * Where the ChatGPT dot stands (Settings > Experimental, the picker, the dot's thread), decided again on launch, on a
 * Codex sign-in change, on each change of `dot.enabled`, on Try again, and on its own after an error (refresh). Turned
 * off: off, and its sync stopped. Unset with no Codex sign-in: off (most installs never use the dot). Turned on with no
 * Codex sign-in, or Codex not found while it is on or a dot syncs: an error saying so. Else it asks the account for its
 * dot: none (no dot on it), or ready with its name once its room is read and its sync's initial read is mirrored. A sync
 * found on another account or person than Codex's now is stopped first, and one on another room than the dot's now as
 * soon as the lookup says so; a sign-in change that leaves the same account and person signed in looks nothing up. Any
 * failure on the way is an error naming the cause, never a silent off, and retried on its own (DOT_RETRY_MS doubling to
 * DOT_RETRY_MAX_MS) until it works; except that a failure that may pass (a timeout, a rate limit, ChatGPT failing, a
 * Codex call that got no answer) leaves a healthy sync running, ready with a warning. What the sync says is failing (its
 * health) shows as warnings too, one per part, gone once its health no longer names that part. An error is said in the
 * dot's thread (notice) once while it lasts, and a warning each time it changes. An unset setting stays unset when a dot is found. Only the newest refresh lands, so a
 * slow lookup never overrides a later switch-off; nothing refreshes after dispose.
 */
export class DotService {
  private current: DotStatus = { state: 'off' }
  private latest = 0
  private syncing: Syncing | null = null
  /** What failed in each part that does not stop the dot (warn), by part. */
  private readonly warnings = new Map<string, string>()
  private readonly clock: DotUpdatesClock
  private retryTimer: unknown = null
  /** The last automatic retry's wait; 0 once the dot settled without an error. */
  private retryWait = 0
  /** The ChatGPT account Codex was last seen signed in as; null before it was. */
  private account: DotAccount | null = null
  private disposed = false

  constructor(private readonly deps: DotServiceDeps) {
    this.clock = deps.clock ?? SYSTEM_CLOCK
  }

  status(): DotStatus {
    return this.current
  }

  /**
   * Where Orbit's updates would go now: the account Codex was last seen signed in as, and the room of the running sync;
   * each null while unknown (no sign-in seen yet; no sync running, as while the dot is looked up or failed).
   */
  destination(): DotDestination {
    return { account: this.account, roomId: this.syncing?.connection.room.id ?? null }
  }

  /**
   * Decides again where the dot stands, for `reason`; answers the status it settled on (also said to `settled`, unless
   * a newer refresh took over or the service was disposed). Never rejects: a failure is the status.
   */
  async refresh(reason: DotRefreshReason = 'look'): Promise<DotStatus> {
    if (this.disposed) return this.current
    const seq = ++this.latest
    const status = await this.decide(seq, reason)
    if (seq === this.latest && !this.disposed) this.deps.settled?.(status)
    return status
  }

  private async decide(seq: number, reason: DotRefreshReason): Promise<DotStatus> {
    this.cancelRetry()
    const stale = () => seq !== this.latest || this.disposed
    // What showed as the decision started: an error the same as it is not said again.
    const shown = this.current
    const setting = this.deps.getSetting(DOT_ENABLED_KEY)
    // Turned off, Codex is not even asked.
    if (!dotWanted(setting, true)) return this.settle({ state: 'off' })
    let step = 'check the Codex sign-in'
    try {
      const codex = await this.deps.codexAccount()
      if (stale()) return this.current
      if (codex.state === 'missing' && (setting === 'on' || this.syncing)) return this.fail(DOT_CODEX_MISSING, shown)
      if (codex.state !== 'signed-in') return setting === 'on' ? this.fail(DOT_NO_CODEX, shown) : this.settle({ state: 'off' })
      const { account } = codex
      this.account = account
      // Someone else signed in to Codex: the running sync was theirs.
      if (this.syncing && !sameIdentity(this.syncing.connection.identity, account)) this.stopSync('replaced')
      // The same sign-in, its sync up and healthy: its dot is the one found.
      if (reason === 'sign-in' && this.syncing?.up && !this.warnings.has(LOOKUP)) return this.showReady(this.syncing)
      // A running dot keeps showing while it is looked up again (looking would empty the board and the picker).
      if (!this.syncing) this.set({ state: 'looking' })
      step = 'find your dot'
      const primary = await this.deps.api.primary(account)
      if (stale()) return this.current
      if (!primary) return this.settle({ state: 'none' })
      // The account's dot is in another room now: the old one is no longer where messages go, whatever happens next.
      if (this.syncing && this.syncing.connection.room.id !== primary.roomId) {
        this.stopSync('replaced')
        this.set({ state: 'looking' })
      }
      step = `open ${primary.name}'s conversation`
      const room = await this.deps.api.room(primary.roomId, account)
      if (stale()) return this.current
      step = `start syncing ${primary.name}`
      // A sync still running is on this room (room() answers the room asked for); else one starts on it.
      if (!this.syncing) this.startSync(primary, room, account)
      const syncing = this.syncing!
      syncing.ready = { state: 'ready', name: primary.name, roomId: room.id, ...(primary.color ? { color: primary.color } : {}) }
      // Ready only once the initial read is mirrored; a refresh meanwhile waits on the same read.
      await syncing.started
      if (stale()) return this.current
      this.retryWait = 0
      this.warnings.delete(LOOKUP)
      return this.showReady(syncing)
    } catch (err) {
      if (stale()) return this.current
      const message = `Could not ${step}: ${errorMessage(err)}`
      const syncing = this.syncing
      // A healthy sync stays through a failure that may pass: ready, with the failure as a warning, and tried again.
      if (syncing?.up && mayPass(err)) {
        this.retryLater()
        this.warn(LOOKUP, message)
        return this.showReady(syncing)
      }
      return this.fail(message, shown)
    }
  }

  /**
   * A part that does not stop the dot (`part`: its tasks, Orbit's updates, the sync's reads, a lookup) failed with
   * `message`, or works again (null). A new message is said in the dot's thread, and while ready its status says so
   * (DotStatus.warning). Unchanged, nothing is said or broadcast.
   */
  warn(part: string, message: string | null): void {
    if ((this.warnings.get(part) ?? null) === message) return
    if (message === null) this.warnings.delete(part)
    else {
      this.warnings.set(part, message)
      this.deps.notice?.(message)
    }
    if (this.current.state === 'ready' && this.syncing) this.showReady(this.syncing)
  }

  /** A setting was written: `dot.enabled` decides the dot again; anything else changes nothing here. */
  onSettingChanged(key: string): void {
    if (key === DOT_ENABLED_KEY) void this.refresh()
  }

  /** Stops the sync and any retry (Orbit quitting); nothing refreshes or starts after. */
  dispose(): void {
    this.disposed = true
    this.latest++
    this.cancelRetry()
    this.stopSync('off')
  }

  /**
   * Connects to `room` for `account` and starts its sync, as the one running. Its connection's end ends what it says,
   * and only the running one is ever ended (stopSync), so what it says is always the running sync's.
   */
  private startSync(primary: DotPrimary, room: DotRoom, account: DotAccount): void {
    // Set once the connection is made: nothing it says before then (it says nothing until its sync reads) is heard.
    let syncing: Syncing | null = null
    const { connection, started } = this.deps.startSync(
      primary,
      room,
      {
        live: (live) => {
          if (!syncing) return
          syncing.live = live
          if (this.current.state === 'ready') this.showReady(syncing)
        },
        health: (health) => {
          if (!syncing) return
          syncing.health = health
          // Before the initial read is done the dot is not ready (that read's own failure is the start's, which refresh
          // says): what fails meanwhile shows once it is.
          if (syncing.up && !syncing.connection.ended) this.showHealth(health)
        },
      },
      account,
    )
    this.syncing = syncing = {
      connection,
      ready: { state: 'ready', name: primary.name, roomId: room.id },
      started: started.then(() => {
        const running = syncing!
        running.up = true
        if (!running.connection.ended) this.showHealth(running.health)
      }),
      up: false,
      health: {},
    }
  }

  /** The sync's health as warnings: one per part it names, none for a part it no longer names. */
  private showHealth(health: DotSyncHealth): void {
    this.warn(SYNC, health.new ? `The dot's conversation stopped updating: ${health.new}` : null)
    this.warn(OLDER, health.older ? `Older messages in the dot's conversation could not all be loaded: ${health.older.message}` : null)
  }

  /** Ready, as the running sync has it: live once it said, with what the parts that failed say. */
  private showReady(syncing: Syncing): DotStatus {
    const warning = [...this.warnings.values()].join('\n')
    return this.set({ ...syncing.ready, ...(syncing.live !== undefined ? { live: syncing.live } : {}), ...(warning ? { warning } : {}) })
  }

  /** A state with no running sync: stops it, then shows `next`. */
  private settle(next: DotStatus): DotStatus {
    this.stopSync('off')
    this.retryWait = 0
    return this.set(next)
  }

  /**
   * An error: said in the thread unless it is the error that showed when the decision started (before the sync stops,
   * while the dot's run is still attached to hear it), no sync, and tried again on its own.
   */
  private fail(error: string, shown: DotStatus): DotStatus {
    if (shown.state !== 'error' || shown.error !== error) this.deps.notice?.(error)
    this.stopSync('failed')
    this.retryLater()
    return this.set({ state: 'error', error })
  }

  /** Refreshes on its own after the next wait: DOT_RETRY_MS, doubling to DOT_RETRY_MAX_MS while it keeps failing. */
  private retryLater(): void {
    this.cancelRetry()
    if (this.disposed) return
    this.retryWait = this.retryWait ? Math.min(this.retryWait * 2, DOT_RETRY_MAX_MS) : DOT_RETRY_MS
    this.retryTimer = this.clock.setTimeout(() => {
      this.retryTimer = null
      return this.refresh()
    }, this.retryWait)
  }

  private cancelRetry(): void {
    if (this.retryTimer === null) return
    this.clock.clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private stopSync(reason: DotStopReason): void {
    const syncing = this.syncing
    if (!syncing) return
    this.syncing = null
    // Its parts stop with it; what they said no longer stands.
    this.warnings.clear()
    syncing.connection.end(reason)
  }

  /** Shows `next`; the windows are told only when it differs from what shows. */
  private set(next: DotStatus): DotStatus {
    if (isDeepStrictEqual(next, this.current)) return this.current
    this.current = next
    this.deps.broadcast()
    return next
  }
}
