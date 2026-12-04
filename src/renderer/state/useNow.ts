import { useEffect, useState, useSyncExternalStore } from 'react'

/** Now, moving on every `ms` while mounted, so a relative time ("2m ago", an elapsed time) stays true on screen. */
export function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(timer)
  }, [ms])
  return now
}

/** Everything that shows the current second, told by one interval while any is mounted. */
const secondListeners = new Set<() => void>()
let secondTimer: ReturnType<typeof setInterval> | undefined

function onSecond(listener: () => void): () => void {
  secondListeners.add(listener)
  secondTimer ??= setInterval(() => secondListeners.forEach((l) => l()), 1000)
  return () => {
    secondListeners.delete(listener)
    if (secondListeners.size === 0) {
      clearInterval(secondTimer)
      secondTimer = undefined
    }
  }
}

const currentSecond = (): number => Math.floor(Date.now() / 1000) * 1000

/**
 * Now, to the second, moving on every second while mounted. Every caller reads one clock from one interval, so two
 * times of the same thing (a card's line and its row) never show different seconds.
 */
export const useSecond = (): number => useSyncExternalStore(onSecond, currentSecond)
