import { isFinalAnswer } from '../../shared/runs'
import type { RunEvent } from '../../shared/types'

/** Each run's last final assistant message, by run id. */
export function finalAnswers(events: RunEvent[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const e of events) if (isFinalAnswer(e.event)) out.set(e.runId, e.event.text)
  return out
}

/**
 * A comparison preview loading for one run or file: key is `opinion:<runId>`, `review:<runId>` or `file:<versionId>`.
 * While busy its buttons wait; a failed load keeps its error beside that run or file until the next attempt.
 */
export interface CompareLoad {
  key: string
  busy: boolean
  error: string | null
}
