/**
 * A network fetch run one at a time, for a reader that answers from its last fetch (Codex Cloud, ChatGPT Sites).
 * refresh() starts `fetchOnce`, or joins the one under way; a forced refresh (Chad's Refresh) stops that one through its
 * signal and starts another, so a fetch stuck on the network never holds the tab. dispose() stops whatever runs, refuses
 * new fetches (they answer `idle`), and settles once every fetch has, including one a forced refresh stopped that is
 * still exiting: `fetchOnce` settles only once what it started (a process, a scratch folder) is gone.
 */
export function latestFetch<T>(fetchOnce: (signal: AbortSignal) => Promise<T>, idle: T): { refresh(force?: boolean): Promise<T>; dispose(): Promise<void> } {
  let fetching: { done: Promise<T>; stop: AbortController } | null = null
  const unfinished = new Set<Promise<T>>()
  let disposed = false
  return {
    refresh(force = false) {
      if (disposed) return Promise.resolve(idle)
      if (fetching && !force) return fetching.done
      fetching?.stop.abort()
      const stop = new AbortController()
      const done = fetchOnce(stop.signal).finally(() => {
        if (fetching?.stop === stop) fetching = null
        unfinished.delete(done)
      })
      unfinished.add(done)
      fetching = { done, stop }
      return done
    },
    async dispose() {
      disposed = true
      fetching?.stop.abort()
      await Promise.allSettled([...unfinished])
    },
  }
}
