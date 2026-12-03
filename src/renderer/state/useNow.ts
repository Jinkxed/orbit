import { useEffect, useState } from 'react'

/** Now, moving on every `ms` while mounted, so a relative time ("2m ago", an elapsed time) stays true on screen. */
export function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(timer)
  }, [ms])
  return now
}
