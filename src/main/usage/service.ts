import { isDeepStrictEqual } from 'node:util'
import { errorMessage } from '../../shared/errors'
import { CLI_PROVIDERS, type CliProvider, isCliProvider, type Provider } from '../../shared/types'
import type { ProviderUsage, UsageSnapshot } from '../../shared/usage'
import { createProviderReader } from '../providerReader'
import { failed, type ParsedUsage } from './parse'

/** How often usage is read again while Orbit runs. */
export const USAGE_REFRESH_MS = 5 * 60_000
/**
 * How long after a turn ended usage is read again: the turns that end meanwhile join that read, so a burst makes one
 * read and a steady stream still reads every 30 seconds.
 */
export const TURN_REFRESH_DELAY_MS = 30_000

export interface UsageServiceDeps {
  /**
   * The providers to read: installed and not hidden. Asked on every refresh, so hiding one takes effect at once. Only
   * agent CLIs have usage: the dot has none.
   */
  visible(): CliProvider[]
  /**
   * Reads one provider's usage. A rejection becomes that provider's error; the others are unaffected. The signal aborts
   * when the service stops, so a CLI still running is stopped and its scratch folder removed.
   */
  fetchers: Record<CliProvider, (signal: AbortSignal) => Promise<ParsedUsage>>
  /** Called when the snapshot changes: once per refresh that changed any reading or checked time, once per push. */
  onChange(): void
  /**
   * Whether Chad can see Orbit now (a window shown and not minimized). Periodic and post-turn reads skip while he cannot, and
   * resume() catches up when he is back. Always true when not given.
   */
  active?(): boolean
  now?: () => number
}

export interface UsageService {
  /** The last usage of every visible provider read so far. */
  snapshot(): UsageSnapshot
  /**
   * Reads usage again for `providers` (default all) among the visible ones, and forgets any provider no longer visible.
   * A provider already being read is not read twice: the call waits on the read in flight. Never rejects.
   */
  refresh(providers?: Provider[]): Promise<UsageSnapshot>
  /**
   * The hidden providers changed: forgets every provider no longer visible (one change call), and reads only the ones
   * that just became visible (visible with no reading). Never rejects.
   */
  visibilityChanged(): Promise<UsageSnapshot>
  /**
   * A turn ended: usage is read again for the providers named TURN_REFRESH_DELAY_MS after the first such call not yet
   * served; later calls join that read rather than pushing it back.
   */
  turnEnded(provider: Provider): void
  /**
   * A reading pushed by the provider itself (Codex's `account/rateLimits/updated`), applied at once. Ignored for a
   * provider that is not visible, and after stop.
   */
  apply(provider: Provider, usage: ParsedUsage): void
  /** Reads every visible provider now, then every USAGE_REFRESH_MS while Orbit is in view (active). */
  start(): void
  /**
   * Orbit came back into view: reads every visible provider when the last full read is USAGE_REFRESH_MS old or older,
   * or just the providers whose turn reads were deferred. Does nothing before start or after stop.
   */
  resume(): void
  /**
   * Stops the timers and aborts the reads in flight (their CLIs are stopped); none lands or makes a change call, and
   * nothing reads again until start. Settles once those reads have settled: their CLIs have exited (SIGKILLed when
   * SIGTERM was not enough, runCli) and their scratch folders are gone. Never rejects.
   */
  stop(): Promise<void>
}

/**
 * Whether this launch reads usage from the providers' CLIs: not in smoke (which exits without teardown), nor with
 * ORBIT_USAGE=0. Asked of the environment at the start, once the terminal's is adopted, so a shell profile's
 * ORBIT_USAGE=0 counts for an app opened from Finder or the Dock.
 */
export function readsUsage(env: NodeJS.ProcessEnv, smoke: boolean): boolean {
  return !smoke && env['ORBIT_USAGE'] !== '0'
}

/**
 * Keeps each visible provider's usage current: read at start, on an interval, after turns end, and when pushed. It
 * begins stopped: until start, every refresh, push and turn is ignored (and for good when this launch reads no usage,
 * readsUsage).
 */
export function createUsageService(deps: UsageServiceDeps): UsageService {
  const now = deps.now ?? Date.now
  const readings = new Map<CliProvider, ProviderUsage>()
  let turnTimer: ReturnType<typeof setTimeout> | undefined
  /** Providers whose turns ended since the last turn refresh. */
  const turnProviders = new Set<CliProvider>()
  const reader = createProviderReader<ParsedUsage>({
    fetchers: deps.fetchers,
    land: (provider, outcome) => store(provider, outcome.status === 'fulfilled' ? outcome.value : failed(errorMessage(outcome.reason))),
    readAll: () => {
      // A full read covers deferred providers. A visible burst keeps its original timer.
      if (turnTimer === undefined) turnProviders.clear()
      void refresh()
    },
    everyMs: USAGE_REFRESH_MS,
    active: deps.active,
    now,
  })

  const visibleSet = () => new Set(deps.visible())
  /** Whether usage is read for `provider` now: an agent CLI among the visible ones. */
  const among = (visible: ReadonlySet<CliProvider>, provider: Provider): provider is CliProvider => isCliProvider(provider) && visible.has(provider)

  function snapshot(): UsageSnapshot {
    const visible = visibleSet()
    const out: UsageSnapshot = {}
    for (const p of CLI_PROVIDERS) {
      const reading = readings.get(p)
      if (reading && visible.has(p)) out[p] = reading
    }
    return out
  }

  /**
   * Stores a reading and answers whether the snapshot changed (its checked time included). A failed call after a good
   * reading keeps that reading, its checked time too, with the failure as `error`; a good call replaces it whole.
   */
  function store(provider: Provider, parsed: ParsedUsage): boolean {
    if (reader.stopped || !among(visibleSet(), provider)) return false
    const last = readings.get(provider)
    const reading: ProviderUsage =
      // Copilot resolves the CLI's default account afresh. Never retain a different account's balance on failure.
      provider !== 'copilot' && parsed.state === 'error' && last?.state === 'ok'
        ? { ...last, error: parsed.reason ?? 'Usage could not be read.' }
        : { provider, ...parsed, checkedAt: new Date(now()).toISOString() }
    if (isDeepStrictEqual(last, reading)) return false
    readings.set(provider, reading)
    return true
  }

  /** A pushed reading, stored at once with a change call when it changed anything. */
  function apply(provider: Provider, parsed: ParsedUsage): void {
    if (store(provider, parsed)) deps.onChange()
  }

  /** Reads these providers, with one change call when any reading or checked time changed. */
  async function readAll(providers: CliProvider[], full = false): Promise<void> {
    if ((await reader.read(providers, full)).changed && !reader.stopped) deps.onChange()
  }

  /** Forgets every provider no longer visible, with one change call when any went; returns the visible set. */
  function dropHidden(): Set<CliProvider> {
    const visible = visibleSet()
    let dropped = false
    for (const p of [...readings.keys()]) {
      if (!visible.has(p)) dropped = readings.delete(p) || dropped
    }
    if (dropped && !reader.stopped) deps.onChange()
    return visible
  }

  async function refresh(providers?: Provider[]): Promise<UsageSnapshot> {
    const visible = dropHidden()
    await readAll((providers ?? CLI_PROVIDERS).filter((p) => among(visible, p)), !providers)
    return snapshot()
  }

  async function visibilityChanged(): Promise<UsageSnapshot> {
    const visible = dropHidden()
    await readAll([...visible].filter((p) => !readings.has(p)))
    return snapshot()
  }

  function readTurns(): void {
    turnTimer = undefined
    if (!turnProviders.size || deps.active?.() === false) return
    const providers = [...turnProviders]
    turnProviders.clear()
    void refresh(providers)
  }

  function resume(): void {
    if (reader.stopped || deps.active?.() === false) return
    reader.resume()
    if (turnTimer === undefined) readTurns()
  }

  function turnEnded(provider: Provider): void {
    if (reader.stopped || !isCliProvider(provider)) return
    turnProviders.add(provider)
    if (deps.active?.() === false) {
      clearTimeout(turnTimer)
      turnTimer = undefined
    } else turnTimer ??= setTimeout(readTurns, TURN_REFRESH_DELAY_MS)
  }

  function start(): void {
    reader.start()
    void refresh()
  }

  function stop(): Promise<void> {
    clearTimeout(turnTimer)
    turnTimer = undefined
    turnProviders.clear()
    return reader.stop()
  }

  return { snapshot, refresh, visibilityChanged, turnEnded, apply, start, resume, stop }
}
