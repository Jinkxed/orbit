import type { DotUpdatesClock } from '../../../src/main/clock'

/**
 * A clock moved by hand, for the dot's updates and tasks: `advance` runs each timer that comes due, in order, and awaits
 * the work it started (the promise a timer's callback returns: a post, a read of a mirror on disk) before the next.
 * `dueIn` is how far off the soonest timer is.
 */
export function handClock(start = Date.UTC(2026, 10, 1, 12)) {
  let now = start
  let nextId = 1
  const timers = new Map<number, { due: number; cb: () => unknown }>()
  const clock: DotUpdatesClock = {
    now: () => now,
    setTimeout: (cb, ms) => {
      const id = nextId++
      timers.set(id, { due: now + ms, cb })
      return id
    },
    clearTimeout: (id) => void timers.delete(id as number),
  }
  async function advance(ms: number) {
    const end = now + ms
    for (;;) {
      const next = [...timers.entries()].filter(([, t]) => t.due <= end).sort((a, b) => a[1].due - b[1].due)[0]
      if (!next) break
      timers.delete(next[0])
      now = next[1].due
      await next[1].cb()
    }
    now = end
  }
  return { clock, advance, pending: () => timers.size, dueIn: () => Math.min(...[...timers.values()].map((t) => t.due - now)) }
}
