import { useState } from 'react'

/** What one answer did: a line saying so (the box locks), or an error (it unlocks to try again). */
export type AnswerOutcome = { settled: string } | { error: string }

/**
 * An approval box's answer-once state: `send` runs one answer at a time; while it is in flight, and once it settled,
 * the box is locked. `describe` reads the result into a settled line or an error; a rejected send unlocks the box with
 * "Could not send. Try again." The status line shows whichever is set.
 */
export function useAnswerOnce<R>(describe: (result: R) => AnswerOutcome) {
  const [inflight, setInflight] = useState(false)
  const [settled, setSettled] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const send = (answer: () => Promise<R>) => {
    if (inflight || settled !== null) return
    setInflight(true)
    setError(null)
    answer().then(
      (result) => {
        setInflight(false)
        const outcome = describe(result)
        if ('settled' in outcome) setSettled(outcome.settled)
        else setError(outcome.error)
      },
      () => {
        setInflight(false)
        setError('Could not send. Try again.')
      },
    )
  }
  return { locked: inflight || settled !== null, status: settled ?? error, isError: settled === null && error !== null, send }
}
