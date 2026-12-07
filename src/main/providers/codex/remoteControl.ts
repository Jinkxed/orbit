/**
 * Codex remote control for Orbit's own app-server (TOOL-305): while Chad's `codex.remoteControl` setting is on, the
 * server Orbit's Codex sessions run on holds this Mac's one phone connection, so they show in the ChatGPT app's Codex
 * tab. Codex allows one such connection per Mac: while another app holds it (the ChatGPT app, with Control this Mac on),
 * the server keeps asking on its own and takes it once it is free; Orbit says 'in-use' meanwhile. Electron-free.
 */
import { isoFromSeconds } from '../../../shared/dates'
import { errorMessage } from '../../../shared/errors'
import type { RemoteControlDevices, RemoteControlPairing, RemoteControlStatus } from '../../../shared/remoteControl'
import { oneLine } from '../../../shared/text'
import { stripAnsi } from '../../shell'
import { watchFiles } from '../../watchFiles'
import { isExecutable } from '../common'
import { JsonRpcError } from '../jsonrpc'
import { codexBinPath } from './binary'
import { allPages, type CodexCaller } from './pages'
import { NOT_SIGNED_IN } from './adapter'
import {
  CODEX_SERVER_LOG_MAX,
  codexServerLogBytes,
  codexServerLogLines,
  codexServerLogPath,
  codexServerLogSize,
  isRemoteControlLine,
  truncateCodexServerLog,
} from './server'
import type { RemoteControlClient } from './protocol/v2/RemoteControlClient'
import type { RemoteControlClientsListParams } from './protocol/v2/RemoteControlClientsListParams'
import type { RemoteControlClientsListResponse } from './protocol/v2/RemoteControlClientsListResponse'
import type { RemoteControlConnectionStatus } from './protocol/v2/RemoteControlConnectionStatus'
import type { RemoteControlEnableParams } from './protocol/v2/RemoteControlEnableParams'
import type { RemoteControlPairingStartParams } from './protocol/v2/RemoteControlPairingStartParams'
import type { RemoteControlPairingStartResponse } from './protocol/v2/RemoteControlPairingStartResponse'
import type { RemoteControlPairingStatusParams } from './protocol/v2/RemoteControlPairingStatusParams'
import type { RemoteControlPairingStatusResponse } from './protocol/v2/RemoteControlPairingStatusResponse'
import type { RemoteControlStatusChangedNotification } from './protocol/v2/RemoteControlStatusChangedNotification'
import type { RemoteControlStatusReadResponse } from './protocol/v2/RemoteControlStatusReadResponse'

/** What the controller needs of Orbit's Codex app-server connection (CodexAdapter). */
export interface RemoteControlHost extends CodexCaller {
  onRemoteControlStatus(cb: (n: RemoteControlStatusChangedNotification) => void): () => void
  onConnection(cb: (up: boolean) => void): () => void
}

/** The server's log, where it says why its phone connection failed (codexServerEnv). */
export interface RemoteControlLog {
  /** Where it ends now, as an offset that counts the bytes Orbit cut from it (codexServerLogSize). */
  size(): number
  /** The bytes the file holds now. */
  bytes(): number
  /** Lines written after byte `from` that hold the latest phone connection warning among them, if there is one. */
  warningsSince(from: number): string[]
  /** Empties it (the server appends, so its next line starts the file). */
  truncate(): void
  /** Calls `cb` each time it changes, until the returned stop is called. */
  watch(cb: () => void): () => void
}

export interface CodexRemoteControlOptions {
  host: RemoteControlHost
  /** Whether codex is installed; default: the codex Orbit runs is an executable file. */
  installed?: () => boolean
  /** Default: Orbit's server log (codex-server.log). */
  log?: RemoteControlLog
  /** Called each time status() says something new, and when a phone claims a pairing code. */
  onChange?: () => void
  /** The clock, which only tells whether a pairing code still works. Default: Date.now. */
  now?: () => number
  /**
   * Runs `cb` after `ms`, returning what cancels it: every wait the class makes (`what` it is for). Default: setTimeout.
   */
  schedule?: Schedule
  /** How often a pairing code is checked for a phone that claimed it. Default: PAIRING_POLL_MS. */
  pairingPollMs?: number
}

/** What a wait is for: a reconnect's delay, a connection's STABLE_MS, or a pairing code's next check. */
export type Wait = 'reconnect' | 'stable' | 'pairing'
export type Schedule = (cb: () => void, ms: number, what: Wait) => () => void

/** Codex is not installed (codexBinPath names no executable). */
export const NOT_INSTALLED = 'Codex is not installed: install the ChatGPT app, which brings it.'
/** Errored, with no warning in the log to say why: a server started before Orbit logged them. */
export const NO_REASON = 'The phone connection failed, and Codex did not say why; Orbit can tell once its Codex server next starts.'
/** Errored again after Orbit turned it back on once since the connection came up. */
const TURNED_OFF = 'Codex turned the phone connection off.'
/** How long the first reconnect after a lost connection waits; each one after it waits twice the last. */
export const RECONNECT_MIN_MS = 1000
/** The longest a reconnect waits. */
export const RECONNECT_MAX_MS = 5 * 60_000
/** A connection up this long is a healthy one: the next reconnect waits RECONNECT_MIN_MS again. */
export const STABLE_MS = 30_000
/** Connections lost in a row, each before it was up STABLE_MS (or never made), after which the status says so. */
export const QUICK_LOSSES = 3
/** The server keeps stopping soon after it starts; reconnects go on, with growing delays. */
export const KEEPS_STOPPING = "Codex's server keeps stopping; Orbit keeps trying."

/**
 * How often a pairing code is checked for a phone that claimed it: Codex says so only when asked, and a code works for
 * minutes, so a phone that pairs shows within a few seconds for a few hundred asks at most.
 */
export const PAIRING_POLL_MS = 3000

/** ChatGPT's answer while another app server holds this Mac's phone connection. */
const IN_USE_RE = /\b409\b[^\n]*already online/i
/** The `error=` field of a warning, up to the next field (`error_kind=` or another `name=`). */
const ERROR_FIELD_RE = /\berror=(.*?)(?=\s+\w+=|$)/
/** The part of the error naming the URL it failed to reach, and the ids ChatGPT adds after the status. */
const ERROR_PREFIX_RE = /^failed to connect app-server remote control websocket `[^`]*`:\s*/
const ERROR_IDS_RE = /,\s*request-id:.*$/

/** One sentence: `text` with a full stop, unless it ends with one already. */
const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`)

/**
 * What the latest phone connection warning among `lines` (the server's log) says: 'in-use' when ChatGPT answered that
 * another app server holds this Mac's connection (409 "Remote app server already online"), else 'error' with the
 * failure as Codex logged it, ids left out. Null when no line is one.
 */
export function remoteControlFailure(lines: readonly string[]): RemoteControlStatus | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = stripAnsi(lines[i]!)
    if (!isRemoteControlLine(line)) continue
    if (IN_USE_RE.test(line)) return { state: 'in-use' }
    const field = ERROR_FIELD_RE.exec(line)?.[1]
    const detail = (field ?? line.slice(line.indexOf(': ') + 2)).replace(ERROR_PREFIX_RE, '').replace(ERROR_IDS_RE, '').trim()
    return { state: 'error', reason: sentence(`Codex could not connect to ChatGPT for the phone: ${oneLine(detail)}`) }
  }
  return null
}

/** Orbit's server log: codex-server.log in ORBIT_HOME. */
export const serverLog: RemoteControlLog = {
  size: codexServerLogSize,
  bytes: codexServerLogBytes,
  // Its latest warning since `from`, scanning back no more than CODEX_SERVER_LOG_SCAN_MAX.
  warningsSince: (from) => codexServerLogLines(from, 1, isRemoteControlLine),
  truncate: truncateCodexServerLog,
  // Through its folder, so a log not written yet is seen once it is.
  watch: (cb) => watchFiles([codexServerLogPath()], cb),
}

/** What a failed call means for the phone connection, while it is on. */
function problemOf(err: unknown): RemoteControlStatus {
  const message = errorMessage(err)
  if (message === NOT_SIGNED_IN) return { state: 'unavailable', reason: 'Codex is not signed in: open the ChatGPT app and sign in.' }
  // The installed codex refused the call itself: one without remote control, or one a managed policy keeps from it.
  if (err instanceof JsonRpcError) return { state: 'unavailable', reason: sentence(`This Codex cannot connect to the phone: ${message}`) }
  return { state: 'error', reason: sentence(`Orbit could not reach its Codex server: ${message}`) }
}

/**
 * Keeps Orbit's Codex server's phone connection as the setting says, through the adapter's connection: turned on or off
 * (ephemeral, so the ChatGPT app's own setting is never changed) when the setting changes, and checked again on every
 * connection that comes up (a new or replaced server starts with it off; one Orbit took back may have it either way).
 * While on, a lost connection is made again, starting the server if it is gone, after a delay that grows while it keeps
 * being lost soon after it comes up (reconnect). Follows the server's status
 * notifications, and while the connection is errored, the server's log, which alone says why.
 */
export class CodexRemoteControl {
  /** The setting, as set last: off until then. */
  private on = false
  private readonly host: RemoteControlHost
  private readonly installed: () => boolean
  private readonly log: RemoteControlLog
  private readonly onChange: () => void
  private readonly now: () => number
  private readonly schedule: Schedule
  private readonly pairingPollMs: number
  /**
   * Whether codex is installed, as checked at construction and at each connection that comes up, and checked again by
   * an apply while it says no. Never on a status read.
   */
  private hasCodex: boolean
  /** Cancels the wait for the connection up now to be up STABLE_MS; null when none is waited for. */
  private cancelStable: (() => void) | null = null
  /** Connections lost in a row before they were up STABLE_MS, and reconnects that made none (QUICK_LOSSES). */
  private quickLosses = 0
  /** How long the next reconnect waits (reconnect). */
  private reconnectDelay = RECONNECT_MIN_MS
  /** Cancels the reconnect waiting to run; null while none is. */
  private cancelReconnect: (() => void) | null = null
  /** Ends following the latest pairing code (followPairing); null while none is followed. */
  private pairingEnd: (() => void) | null = null
  /** The server's status as last reported; null while no connection has reported one. */
  private server: RemoteControlConnectionStatus | null = null
  /** This Mac's Codex environment, as the server last named it (kept across a disable, which names none). */
  private environmentId: string | null = null
  /** Why the connection is errored, from the log; null when the log does not say. */
  private failure: RemoteControlStatus | null = null
  /** What stopped the last call while on (unavailable or error); cleared by the next that succeeds. */
  private problem: RemoteControlStatus | null = null
  /**
   * How far the log was read for the current attempt's warnings: from where the attempt began (lines before are an
   * earlier attempt's), then up to where the last read ended.
   */
  private logRead = 0
  private stopWatch: (() => void) | null = null
  /** Whether a connection is up now (between onConnection's true and false). */
  private connectionUp = false
  /**
   * How often the server turned it off under Orbit since the connection came up: the first time Orbit turns it back
   * on; after that, Orbit leaves it off and says so (until the setting changes).
   */
  private serverOffs = 0
  /** Applies run one at a time, each on the setting as it is when it starts. */
  private queue: Promise<void> = Promise.resolve()
  /** The apply queued and not started yet, if any. */
  private queued: Promise<void> | null = null
  private told = ''
  private readonly unsubscribe: Array<() => void>

  constructor(opts: CodexRemoteControlOptions) {
    this.host = opts.host
    this.installed = opts.installed ?? (() => isExecutable(codexBinPath()))
    this.log = opts.log ?? serverLog
    this.onChange = opts.onChange ?? (() => {})
    this.now = opts.now ?? Date.now
    this.schedule =
      opts.schedule ??
      ((cb, ms) => {
        const timer = setTimeout(cb, ms)
        return () => clearTimeout(timer)
      })
    this.pairingPollMs = opts.pairingPollMs ?? PAIRING_POLL_MS
    this.hasCodex = this.installed()
    this.told = JSON.stringify(this.status())
    this.unsubscribe = [opts.host.onRemoteControlStatus((n) => this.notified(n)), opts.host.onConnection((up) => this.connection(up))]
  }

  /**
   * The setting, at launch or changed since: turns the server's phone connection on (connecting, and starting the
   * server) or off. Settles once the server answered.
   */
  set(on: boolean): Promise<void> {
    if (on === this.on) return this.queue
    this.on = on
    this.problem = null
    this.serverOffs = Math.min(this.serverOffs, 1)
    this.stopReconnect()
    this.reconnectDelay = RECONNECT_MIN_MS
    this.quickLosses = 0
    if (!on) this.endPairing()
    this.changed()
    return this.apply()
  }

  /** Where the phone connection stands now. */
  status(): RemoteControlStatus {
    if (!this.on) return { state: 'off' }
    if (!this.hasCodex) return { state: 'unavailable', reason: NOT_INSTALLED }
    if (this.quickLosses >= QUICK_LOSSES) return { state: 'error', reason: KEEPS_STOPPING }
    if (this.problem) return this.problem
    if (this.server === 'connected') return { state: 'connected' }
    if (this.server === 'errored') return this.failure ?? { state: 'error', reason: NO_REASON }
    if (this.server === 'disabled' && this.serverOffs > 1) return { state: 'error', reason: TURNED_OFF }
    // Not reported yet, connecting, or disabled while Orbit turns it back on.
    return { state: 'connecting' }
  }

  /**
   * The devices paired with this Mac's Codex environment. Null when Codex is not installed, or cannot say: its
   * environment is not known yet (the server names it once remote control was on), or the list failed.
   */
  async devices(): Promise<RemoteControlDevices | null> {
    if (!this.hasCodex) return null
    try {
      if (!this.environmentId) this.take(await this.host.call<RemoteControlStatusReadResponse>('remoteControl/status/read', {}))
      const environmentId = this.environmentId
      if (!environmentId) return null
      const clients = await allPages<RemoteControlClient>('paired devices', (cursor) =>
        this.host.call<RemoteControlClientsListResponse>('remoteControl/client/list', { environmentId, cursor } satisfies RemoteControlClientsListParams),
      )
      return { paired: clients.length }
    } catch (err) {
      console.warn(`[orbit] could not list the devices paired with Codex: ${errorMessage(err)}`)
      return null
    }
  }

  /**
   * A new code to type into the ChatGPT app to pair a phone with this Mac's Codex, followed until a phone claims it
   * (followPairing). Rejects with why when there is none.
   */
  async pair(): Promise<RemoteControlPairing> {
    if (!this.hasCodex) throw new Error(NOT_INSTALLED)
    const res = await this.host.call<RemoteControlPairingStartResponse>('remoteControl/pairing/start', { manualCode: true } satisfies RemoteControlPairingStartParams)
    this.environmentId = res.environmentId
    if (!res.manualPairingCode) throw new Error('Codex made no code to type in; update the ChatGPT app and try again.')
    // Unix seconds (a bigint in the protocol's types, a number as JSON gives it).
    const expiresAt = Number(res.expiresAt)
    if (!Number.isFinite(expiresAt)) throw new Error('Codex gave the code no time it stops working; try again.')
    this.followPairing(res.pairingCode, expiresAt * 1000)
    return { code: res.manualPairingCode, expiresAt: isoFromSeconds(expiresAt) }
  }

  /** Stops following the server and any pairing code; leaves its phone connection as it is. */
  dispose(): void {
    for (const stop of this.unsubscribe) stop()
    this.unwatch()
    this.endPairing()
    this.stopReconnect()
    this.stopStable()
  }

  /**
   * Follows a pairing code (`expiresAt`, epoch ms) until a phone claims it, then says so through onChange though the
   * status is the same, so the paired phones are read again and the code goes. Codex sends no notification for it:
   * remoteControl/pairing/status answers whether the code was claimed, so it is asked every pairingPollMs while the code
   * works and a connection is up (an ask with none would start the server, outside reconnect's delays). Ends at the
   * code's expiry, a newer pair(), the setting turning off, dispose(), or an ask that failed (logged). A code with no
   * expiry Orbit can read, or one already expired, is not followed.
   */
  private followPairing(pairingCode: string, expiresAt: number): void {
    this.endPairing()
    if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) return
    let ended = false
    let cancel = () => {}
    const next = () => {
      cancel = this.schedule(() => void ask(), Math.max(0, Math.min(this.pairingPollMs, expiresAt - this.now())), 'pairing')
    }
    const ask = async (): Promise<void> => {
      if (ended) return
      if (this.now() >= expiresAt) return this.endPairing()
      if (!this.connectionUp) return next()
      try {
        const res = await this.host.call<RemoteControlPairingStatusResponse>('remoteControl/pairing/status', { pairingCode } satisfies RemoteControlPairingStatusParams)
        if (ended) return
        if (!res.claimed) return next()
        this.endPairing()
        this.onChange()
      } catch (err) {
        if (ended) return
        console.warn(`[orbit] could not tell whether a phone paired with Codex: ${errorMessage(err)}`)
        this.endPairing()
      }
    }
    this.pairingEnd = () => {
      ended = true
      cancel()
    }
    next()
  }

  private endPairing(): void {
    this.pairingEnd?.()
    this.pairingEnd = null
  }

  /**
   * Makes the lost connection again (an apply, which starts the server if it is gone) after reconnectDelay, which then
   * doubles up to RECONNECT_MAX_MS, so a server that dies soon after each start is not started again and again at once.
   * One whose apply made no connection (the server would not start, or the call failed: no loss follows to say so)
   * counts as a quick loss and tries again after the next delay. A connection up STABLE_MS, or a setting change, starts
   * the delays over (connection, set).
   */
  private reconnect(): void {
    this.stopReconnect()
    const delay = this.reconnectDelay
    this.reconnectDelay = Math.min(delay * 2, RECONNECT_MAX_MS)
    this.cancelReconnect = this.schedule(
      () => {
        this.cancelReconnect = null
        if (!this.on) return
        void this.apply().then(() => {
          if (!this.on || this.connectionUp || this.cancelReconnect) return
          this.quickLosses++
          this.changed()
          this.reconnect()
        })
      },
      delay,
      'reconnect',
    )
  }

  private stopStable(): void {
    this.cancelStable?.()
    this.cancelStable = null
  }

  private stopReconnect(): void {
    this.cancelReconnect?.()
    this.cancelReconnect = null
  }

  /** Queues an apply, unless one is queued and not started yet: that one reads the setting when it starts. */
  private apply(): Promise<void> {
    if (this.queued) return this.queued
    const next = this.queue.then(() => {
      this.queued = null
      return this.applyNow()
    })
    this.queued = next
    this.queue = next
    return next
  }

  /**
   * Turns the server's phone connection on or off as the setting is now, once it read where it stands: one already as
   * wanted is left alone, as turning on again a connection that is up would drop and remake it.
   */
  private async applyNow(): Promise<void> {
    const on = this.on
    // Installed since it was last checked (the ChatGPT app, while the setting is on): picked up here.
    if (on && !this.hasCodex) this.hasCodex = this.installed()
    if (on && !this.hasCodex) return this.changed()
    try {
      const read = await this.host.call<RemoteControlStatusReadResponse>('remoteControl/status/read', {})
      this.take(read)
      if ((read.status !== 'disabled') === on) return this.succeeded(on)
      if (on) this.logRead = this.log.size()
      await this.host.call(on ? 'remoteControl/enable' : 'remoteControl/disable', { ephemeral: true } satisfies RemoteControlEnableParams)
      this.succeeded(on)
    } catch (err) {
      // Off, or the setting changed meanwhile (the apply queued after this one has its own say): nothing to show.
      if (!on || this.on !== on) {
        console.warn(`[orbit] could not set Codex's phone connection ${on ? 'on' : 'off'}: ${errorMessage(err)}`)
        return
      }
      this.problem = problemOf(err)
      this.changed()
    }
  }

  private succeeded(on: boolean): void {
    if (on && this.on) this.problem = null
    this.changed()
  }

  /** A status the server reported (a notification, or a read's answer). */
  private take(n: RemoteControlStatusChangedNotification | RemoteControlStatusReadResponse): void {
    this.server = n.status
    if (n.environmentId) this.environmentId = n.environmentId
    if (n.status === 'errored') {
      this.readFailure()
      this.stopWatch ??= this.log.watch(() => this.readFailure())
    } else {
      this.unwatch()
      this.failure = null
    }
    this.changed()
  }

  /**
   * A status the server sent. One turned off under Orbit while on, on a connection that is up (a new connection is told
   * it is off before it is up, and `connection` turns it on then), is turned back on once per connection, so a server
   * that keeps turning it off is not asked forever.
   */
  private notified(n: RemoteControlStatusChangedNotification): void {
    if (n.status === 'disabled' && this.on && this.connectionUp && this.serverOffs++ === 0) void this.apply()
    this.take(n)
  }

  /**
   * A connection came up or was lost. Up, however it came (a reconnect, a run, a pairing): the server may be new, or one
   * Orbit took back with its phone connection either way, so it is always brought to the setting, and a reconnect
   * waiting is dropped. Lost while on: made again after a delay (reconnect); while off, nothing is made.
   */
  private connection(up: boolean): void {
    this.connectionUp = up
    this.serverOffs = 0
    if (up) {
      this.stopReconnect()
      this.hasCodex = this.installed()
      // Up long enough to be healthy: the server is not dying at start, so the next reconnect waits the least.
      this.stopStable()
      this.cancelStable = this.schedule(
        () => {
          this.cancelStable = null
          this.quickLosses = 0
          this.reconnectDelay = RECONNECT_MIN_MS
          this.changed()
        },
        STABLE_MS,
        'stable',
      )
    } else {
      // Lost before it was healthy.
      if (this.cancelStable) this.quickLosses++
      this.stopStable()
      this.server = null
      this.unwatch()
      this.failure = null
    }
    this.changed()
    if (up) void this.apply()
    else if (this.on) this.reconnect()
  }

  /**
   * Reads why the connection is errored from what the log gained since the last read: its latest phone connection
   * warning, else the failure already read stands. A log past CODEX_SERVER_LOG_MAX is emptied once read.
   */
  private readFailure(): void {
    const size = this.log.size()
    // Emptied (by Orbit, or a new server's log): read from its start.
    if (size < this.logRead) this.logRead = 0
    this.failure = remoteControlFailure(this.log.warningsSince(this.logRead)) ?? this.failure
    this.logRead = size
    // The file's own bytes: the offset counts everything Orbit cut from it before.
    if (this.log.bytes() > CODEX_SERVER_LOG_MAX) {
      // Emptied to bound it: while another app holds the connection, the server warns every half minute or so for as long
      // as it runs (about 3 MB a day). Offsets into the log count the bytes cut (codexServerLogSize), so a run that noted
      // one before this quotes, when its connection ends, what the server wrote since the cut: its own lines from before
      // the cut are lost (and one taken during the cut itself may start mid-line: truncateCodexServerLog).
      this.log.truncate()
      this.logRead = this.log.size()
    }
    this.changed()
  }

  private unwatch(): void {
    this.stopWatch?.()
    this.stopWatch = null
  }

  /** Calls onChange when status() says something it did not last time. */
  private changed(): void {
    const now = JSON.stringify(this.status())
    if (now === this.told) return
    this.told = now
    this.onChange()
  }
}
