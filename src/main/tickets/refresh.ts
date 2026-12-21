import { errorMessage } from '../../shared/errors'
import type { Housekeeper } from '../housekeeping'
import { ConnectorsUnavailableError, type TicketsOutput } from '../housekeeping/types'
import type { TicketLookup, TicketState } from '../../shared/tickets'

/** How often open tickets' states are looked up again. */
export const TICKET_REFRESH_MS = 600_000
/** The most tickets one lookup asks about. */
export const TICKETS_PER_REFRESH = 50

export interface TicketRefresherDeps {
  /** Linked tickets not yet completed or canceled, at most `limit` (the store's openTickets). */
  openTickets: (limit: number) => TicketLookup[]
  /**
   * Stores a lookup's answer: the ids it asked about (each stamped as refreshed) and the states found, of which only
   * those for ids asked about are taken, as of `at`, when the lookup started; true when any state changed (the store's
   * applyTicketStates).
   */
  apply: (asked: string[], states: TicketState[], at: number) => boolean
  /** Runs the model call in a shared housekeeping slot. Default: at once. */
  limit?: <T>(fn: () => Promise<T>) => Promise<T>
  active?: () => boolean
  now?: () => number
  log?: (message: string) => void
  setInterval?: (fn: () => void, ms: number) => NodeJS.Timeout
  clearInterval?: (timer: NodeJS.Timeout) => void
}

/**
 * Every TICKET_REFRESH_MS, re-reads the states of open tickets in one read-only housekeeping lookup (Claude, with
 * only Linear's get_issue and list_issues), those asked about least lately first. Housekeeping off (also when turned
 * off while the lookup waited for its slot), Claude not installed, or no open tickets means no lookup. Every lookup
 * that ran stamps each id it asked about, found or not, so the next one asks about others first; a failed one is
 * logged and applies no state, an answered one applies the states it found for ids it asked about.
 */
export class TicketRefresher {
  private timer: NodeJS.Timeout | null = null
  private inFlight: Promise<boolean> | null = null
  private used = new Set<Housekeeper>()
  private due = false
  private disposed = false
  private log: (message: string) => void

  constructor(
    private housekeeper: () => Housekeeper | null,
    private onChange: () => void,
    private deps: TicketRefresherDeps,
  ) {
    this.log = deps.log ?? ((m) => console.warn(m))
  }

  /** The first refresh comes one interval after start, then every interval. */
  start(): void {
    if (this.timer || this.disposed) return
    const tick = () => {
      this.due = true
      this.resume()
    }
    this.timer = (this.deps.setInterval ?? setInterval)(tick, TICKET_REFRESH_MS)
    this.timer.unref?.()
  }

  /** Many missed intervals still cost just one lookup when the window returns. */
  resume(): void {
    if (!this.due || this.deps.active?.() === false) return
    this.due = false
    this.refreshNow().catch((err: unknown) => this.log(`[orbit] ticket state refresh failed: ${errorMessage(err)}`))
  }

  stop(): void {
    this.due = false
    if (this.timer) (this.deps.clearInterval ?? clearInterval)(this.timer)
    this.timer = null
  }

  /** Stops refreshing and every lookup in flight; a lookup that lands later applies nothing. For quit. */
  dispose(): void {
    this.disposed = true
    this.stop()
    for (const hk of this.used) hk.dispose?.()
    this.used.clear()
  }

  /**
   * One refresh; true when a stored state changed (onChange has then run). Single-flight: a call while one runs
   * gets that one. Rejects only when the store throws.
   */
  refreshNow(): Promise<boolean> {
    this.inFlight ??= this.refresh().finally(() => (this.inFlight = null))
    return this.inFlight
  }

  private async refresh(): Promise<boolean> {
    if (this.disposed || !this.housekeeper()) return false
    const tickets = this.deps.openTickets(TICKETS_PER_REFRESH)
    if (tickets.length === 0) return false
    const limit = this.deps.limit ?? ((fn) => fn())
    // When the lookup started, before it ran (a state a record shows from while it ran is newer than the lookup's);
    // null when it never did (housekeeping turned off while it waited for its slot).
    const lookup: { at: number | null } = { at: null }
    let found: TicketState[] = []
    try {
      found = await limit(async () => {
        // Resolved once the slot is ours: housekeeping turned off while this waited runs nothing.
        const hk = this.disposed ? null : this.housekeeper()
        if (!hk) return []
        // The window may have closed while waiting for a housekeeping slot.
        if (this.deps.active?.() === false) {
          this.due = !!this.timer
          return []
        }
        this.used.add(hk)
        lookup.at = (this.deps.now ?? Date.now)()
        const input = tickets.map(({ id, uuid }) => uuid ? `${id} ${uuid}` : id).join('\n')
        return (await hk.run<TicketsOutput>('tickets', input)).value.tickets
      })
    } catch (err) {
      // Claude is not installed, so there is no Linear connector: nothing was looked up, nothing is stamped or logged.
      if (err instanceof ConnectorsUnavailableError) return false
      // No Linear read, none found, a timeout: no states, but the ids are still stamped below so the rotation moves on.
      this.log(`[orbit] ticket state refresh failed: ${errorMessage(err)}`)
    }
    if (lookup.at === null || this.disposed) return false
    const changed = this.deps.apply(tickets.map(({ id }) => id), found, lookup.at)
    if (changed) this.onChange()
    return changed
  }
}
