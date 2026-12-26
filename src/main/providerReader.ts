import type { CliProvider } from '../shared/types'

export interface ProviderReaderDeps<T> {
  /**
   * Reads one provider. The signal aborts when the reader stops, so a CLI still running is stopped. A fetcher that
   * throws instead of rejecting is read as a rejection.
   */
  fetchers: Record<Exclude<CliProvider, 'copilot'>, (signal: AbortSignal) => Promise<T>>
  /**
   * What a read that settled does with its outcome, and whether that changed anything. Never called for a read the
   * reader's stop aborted: that read never lands.
   */
  land(provider: CliProvider, outcome: PromiseSettledResult<T>): boolean
  /** A read of every visible provider, run by the interval while Orbit is in view and by resume when one is due. */
  readAll(): void
  /** How often readAll runs while Orbit is in view (active). */
  everyMs: number
  /** Whether Chad can see Orbit now; the interval skips while he cannot. Always true when not given. */
  active?(): boolean
  now?: () => number
}

/** What a read found: whether any provider's read changed anything, and how each read that landed settled. */
export interface ReadResult<T> {
  changed: boolean
  /** Each provider whose read landed, with how it settled; a read stop aborted has none. */
  outcomes: Partial<Record<CliProvider, PromiseSettledResult<T>>>
}

/**
 * The read lifecycle the per-provider services (usage, models) share, over the agent CLIs (the dot has neither): one
 * read in flight per provider (a second ask joins it), reads aborted by stop, and a full read on an interval while Orbit
 * is in view, caught up on resume.
 */
export interface ProviderReader<T> {
  /** True before start and after stop: nothing is read then. */
  readonly stopped: boolean
  /**
   * When the last read of every visible provider started (epoch ms); 0 before the first. Set by read with `full` as the
   * read starts (usage), or by the service itself when it counts a full read only once one answered (the models).
   */
  lastFullRead: number
  /**
   * Reads these providers and answers whether any read changed anything, with how each of its reads settled. A provider
   * already being read is not read twice: the call waits on the read in flight, and that read's outcome is this call's
   * too. With `full` (a read of every visible provider) and not stopped, it marks lastFullRead. Never rejects.
   */
  read(providers: CliProvider[], full?: boolean): Promise<ReadResult<T>>
  /** Arms the interval (it reads nothing itself; the service decides what start reads). */
  start(): void
  /** Orbit came back into view: runs readAll when the last full read is everyMs old or older. Nothing before start or after stop. */
  resume(): void
  /** Stops the interval and aborts the reads in flight; settles once they have. Never rejects. */
  stop(): Promise<void>
}

/** A ProviderReader over `deps`. It begins stopped. */
export function createProviderReader<T>(deps: ProviderReaderDeps<T>): ProviderReader<T> {
  const now = deps.now ?? Date.now
  /** Each read in flight: whether it changed anything, and its outcome (null when stop aborted it). */
  const inFlight = new Map<CliProvider, Promise<{ changed: boolean; outcome: PromiseSettledResult<T> | null }>>()
  let stopped = true
  /** Aborted by stop, which ends the reads in flight; start makes a fresh one. */
  let aborter = new AbortController()
  let interval: ReturnType<typeof setInterval> | undefined

  function readOne(provider: CliProvider): Promise<{ changed: boolean; outcome: PromiseSettledResult<T> | null }> {
    if (stopped || provider === 'copilot') return Promise.resolve({ changed: false, outcome: null })
    const pending = inFlight.get(provider)
    if (pending) return pending
    const fetcher = deps.fetchers[provider]
    const { signal } = aborter
    // Started now; a fetcher that throws instead of rejecting is caught the same way.
    const done = new Promise<T>((resolve) => resolve(fetcher(signal)))
      .then(
        (value): PromiseSettledResult<T> => ({ status: 'fulfilled', value }),
        (reason: unknown): PromiseSettledResult<T> => ({ status: 'rejected', reason }),
      )
      .then((outcome) => (signal.aborted ? { changed: false, outcome: null } : { changed: deps.land(provider, outcome), outcome }))
      .finally(() => {
        if (inFlight.get(provider) === done) inFlight.delete(provider)
      })
    inFlight.set(provider, done)
    return done
  }

  const reader: ProviderReader<T> = {
    get stopped() {
      return stopped
    },
    lastFullRead: 0,
    async read(providers, full = false) {
      if (full && !stopped) reader.lastFullRead = now()
      const reads = await Promise.all(providers.map(readOne))
      const outcomes: ReadResult<T>['outcomes'] = {}
      providers.forEach((p, i) => {
        const outcome = reads[i]!.outcome
        if (outcome) outcomes[p] = outcome
      })
      return { changed: reads.some((r) => r.changed), outcomes }
    },
    start() {
      stopped = false
      if (aborter.signal.aborted) aborter = new AbortController()
      clearInterval(interval)
      interval = setInterval(() => {
        if (deps.active?.() ?? true) deps.readAll()
      }, deps.everyMs)
    },
    resume() {
      if (stopped || interval === undefined) return
      if (now() - reader.lastFullRead >= deps.everyMs) deps.readAll()
    },
    stop() {
      stopped = true
      clearInterval(interval)
      interval = undefined
      aborter.abort()
      const aborted = [...inFlight.values()]
      // An aborted read is never joined: a start right after reads afresh.
      inFlight.clear()
      return Promise.all(aborted).then(() => {})
    },
  }
  return reader
}
