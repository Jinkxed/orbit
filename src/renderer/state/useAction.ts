import { useCallback, useRef, useState } from 'react'
import { errorMessage } from '../../shared/errors'

/**
 * One user action at a time: run() locks from the call until the work settles (a ref, so a second click in the same
 * frame is refused before React re-renders), clears the last error, and keeps a rejection's message to show.
 * Resolves true when the work succeeded, false when it failed or another run was in flight.
 */
export function useAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)
  const run = useCallback(async (work: () => Promise<unknown>): Promise<boolean> => {
    if (inFlight.current) return false
    inFlight.current = true
    setBusy(true)
    setError(null)
    try {
      await work()
      return true
    } catch (err) {
      setError(errorMessage(err))
      return false
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }, [])
  return { run, busy, error }
}
