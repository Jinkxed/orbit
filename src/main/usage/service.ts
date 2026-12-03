import { isDeepStrictEqual } from 'node:util'
import { errorMessage } from '../../shared/errors'
import { PROVIDERS, type Provider } from '../../shared/types'
import type { ProviderUsage, UsageSnapshot } from '../../shared/usage'
import { failed, type ParsedUsage } from './parse'

/** How often usage is read again while Orbit runs. */
export const USAGE_REFRESH_MS = 5 * 60_000
/**
 * How long after a turn ended usage is read again: the turns that end meanwhile join that read, so a burst makes one
 * read and a steady stream still reads every 30 seconds.
 */
export const TURN_REFRESH_DELAY_MS = 30_000

export interface UsageServiceDeps {
  /** The providers to read: installed and not hidden. Asked on every refresh, so hiding one takes effect at once. */
  visible(): Provider[]
  /**
   * Reads one provider's usage. A rejection becomes that provider's error; the others are unaffected. The signal aborts
   * when the service stops, so a CLI still running is stopped and its scratch folder removed.
   */
  fetchers: Record<Provider, (signal: AbortSignal) => Promise<ParsedUsage>>
  /** Called when the snapshot changes: once per refresh that changed any reading or checked time, once per push. */
  onChange(): void
  /**
   * Whether Chad can see Orbit now (a window shown and not minimized). The periodic read skips while he cannot, and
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
   * the reads skipped while it was out of view. Does nothing before start or after stop.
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
  const readings = new Map<Provider, ProviderUsage>()
  const inFlight = new Map<Provider, Promise<boolean>>()
  let stopped = true
  /** Aborted by stop, which ends the reads in flight; start makes a fresh one. */
  let aborter = new AbortController()
  let interval: ReturnType<typeof setInterval> | undefined
  let turnTimer: ReturnType<typeof setTimeout> | undefined
  /** Providers whose turns ended since the last turn refresh. */
  const turnProviders = new Set<Provider>()
  /** When the last read of every visible provider started (epoch ms); 0 before the first. */
  let lastFullRead = 0

  const visibleSet = () => new Set(deps.visible())

  function snapshot(): UsageSnapshot {
    const visible = visibleSet()
    const out: UsageSnapshot = {}
    for (const p of PROVIDERS) {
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
    if (stopped || !visibleSet().has(provider)) return false
    const last = readings.get(provider)
    const reading: ProviderUsage =
      parsed.state === 'error' && last?.state === 'ok'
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

  /** Reads one provider and answers whether its reading changed; a read in flight is joined, not started again. */
  function read(provider: Provider): Promise<boolean> {
    if (stopped) return Promise.resolve(false)
    const pending = inFlight.get(provider)
    if (pending) return pending
    const fetcher = deps.fetchers[provider]
    const { signal } = aborter
    // Started now; a fetcher that throws instead of rejecting is caught the same way.
    const done = new Promise<ParsedUsage>((resolve) => resolve(fetcher(signal)))
      .catch((err: unknown) => failed(errorMessage(err)))
      .then((parsed) => !signal.aborted && store(provider, parsed))
      .finally(() => {
        if (inFlight.get(provider) === done) inFlight.delete(provider)
      })
    inFlight.set(provider, done)
    return done
  }

  /** Reads these providers, with one change call when any reading or checked time changed. */
  async function readAll(providers: Provider[]): Promise<void> {
    const changed = await Promise.all(providers.map(read))
    if (changed.some(Boolean) && !stopped) deps.onChange()
  }

  /** Forgets every provider no longer visible, with one change call when any went; returns the visible set. */
  function dropHidden(): Set<Provider> {
    const visible = visibleSet()
    let dropped = false
    for (const p of [...readings.keys()]) {
      if (!visible.has(p)) dropped = readings.delete(p) || dropped
    }
    if (dropped && !stopped) deps.onChange()
    return visible
  }

  async function refresh(providers?: Provider[]): Promise<UsageSnapshot> {
    if (!providers) lastFullRead = now()
    const visible = dropHidden()
    await readAll((providers ?? PROVIDERS).filter((p) => visible.has(p)))
    return snapshot()
  }

  async function visibilityChanged(): Promise<UsageSnapshot> {
    const visible = dropHidden()
    await readAll([...visible].filter((p) => !readings.has(p)))
    return snapshot()
  }

  function turnEnded(provider: Provider): void {
    if (stopped) return
    turnProviders.add(provider)
    if (turnTimer !== undefined) return
    turnTimer = setTimeout(() => {
      turnTimer = undefined
      const providers = [...turnProviders]
      turnProviders.clear()
      void refresh(providers)
    }, TURN_REFRESH_DELAY_MS)
  }

  function start(): void {
    stopped = false
    if (aborter.signal.aborted) aborter = new AbortController()
    clearInterval(interval)
    void refresh()
    interval = setInterval(() => {
      if (deps.active?.() ?? true) void refresh()
    }, USAGE_REFRESH_MS)
  }

  function resume(): void {
    if (stopped || interval === undefined) return
    if (now() - lastFullRead >= USAGE_REFRESH_MS) void refresh()
  }

  function stop(): Promise<void> {
    stopped = true
    clearInterval(interval)
    interval = undefined
    clearTimeout(turnTimer)
    turnTimer = undefined
    turnProviders.clear()
    aborter.abort()
    const aborted = [...inFlight.values()]
    // An aborted read is never joined: a start right after reads afresh.
    inFlight.clear()
    return Promise.all(aborted).then(() => {})
  }

  return { snapshot, refresh, visibilityChanged, turnEnded, apply, start, resume, stop }
}
