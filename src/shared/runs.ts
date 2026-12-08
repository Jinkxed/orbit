import { isObserved, OUTSIDE_PLACE } from './outside'
import { isActive, liveBackgroundJobs, turnWorking, waitsOnYou } from './status'
import { COMPARISON_ACTIONS } from './types'
import type { CompareKind, NormalizedEvent, Provider, Run } from './types'

/** How a comparison kind is named in the UI. */
export const COMPARE_KIND_LABEL = { second_opinion: 'Second opinion', review: 'Review' } as const

/** Whether a step action is a second opinion or review: a comparison run, off the main line. */
export const isComparisonAction = (stepAction: string | null | undefined): stepAction is CompareKind =>
  (COMPARISON_ACTIONS as readonly unknown[]).includes(stepAction)

/** A run's final answer: an assistant message marked final. */
export const isFinalAnswer = (e: NormalizedEvent): e is Extract<NormalizedEvent, { type: 'message' }> =>
  e.type === 'message' && e.role === 'assistant' && e.final

/**
 * A run's title as shown: its session's own name when it has one, else the generated title, else `fallback` (by
 * default the instruction's title; a board card passes the line it shows for the instruction).
 */
export const runDisplayTitle = (run: Pick<Run, 'sessionTitle' | 'generatedTitle' | 'title'>, fallback: string = run.title): string =>
  run.sessionTitle ?? run.generatedTitle ?? fallback

/** The error a run gets when Orbit closed while it was active and its provider record did not show the turn finished. */
export const CLOSED_WHILE_ACTIVE = 'Orbit was closed while this run was active'

/** Why "Send again" is not offered on a message no provider session can take: the turns before it are gone. */
export const START_NEW_RUN = 'Start a new run to send it again'

/**
 * The index of the run's open uncertain delivery: its latest `delivery.uncertain` event with neither a
 * `delivery.resolved` nor a later user message after it (Chad already moved on); -1 when there is none.
 */
export function openDeliveryIndex(events: readonly NormalizedEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.type === 'delivery.resolved' || (e.type === 'message' && e.role === 'user')) return -1
    if (e.type === 'delivery.uncertain') return i
  }
  return -1
}

/** A session id safe to paste into a shell as one word. */
const PLAIN_REF = /^[A-Za-z0-9_-]+$/

/** An id safe to put in a command or link as is: letters, digits, '_' and '-' only. */
export const isPlainRef = (ref: string): boolean => PLAIN_REF.test(ref)

/** Each agent CLI's terminal command that resumes a session by its id. The dot has none: it lives in ChatGPT. */
const RESUME: Record<Provider, ((ref: string) => string) | null> = {
  claude: (ref) => `claude --resume ${ref}`,
  codex: (ref) => `codex resume ${ref}`,
  gemini: (ref) => `agy --resume ${ref}`,
  dot: null,
}

/** The terminal command that resumes the run's provider session by hand; null for an id that is not a plain token, and for the dot. */
export function resumeCommand(run: Pick<Run, 'provider'>, nativeRef: string): string | null {
  const resume = RESUME[run.provider]
  return resume && PLAIN_REF.test(nativeRef) ? resume(nativeRef) : null
}

/** What a run says while Chad's Stop is under way: its state, the composer's button, and the note under its box. */
export const STOPPING = 'Stopping'

/** A run's turn works now, as the board reads it (turnWorking): for one Orbit only observes, while its turn is live. */
export const runTurnLive = (run: Pick<Run, 'status' | 'outside'>, now: number): boolean =>
  turnWorking({ status: run.status, liveness: isObserved(run) ? run.outside : undefined }, now)

/** What a run is doing, in a few words, and whether that reads as a failure. A silent running run is never shown as finished. */
export function runState(run: Run, now: number): { text: string; tone: 'tertiary' | 'system-destructive' } {
  // Chad's Stop is under way (a Claude run cancelling its loops can take a turn).
  if (run.stopping) return { text: STOPPING, tone: 'tertiary' }
  // Its turn ended but jobs it started still run (its record as last read): working in background, like its card.
  if (!isActive(run.status) && run.outside && liveBackgroundJobs(run.outside.jobs, run.outside.recordActivityAt, now).length) {
    return { text: 'Working in background', tone: 'tertiary' }
  }
  // A question written as text, like its card in Needs you (an observed one included).
  if (waitsOnYou(run)) return { text: 'Waiting for you', tone: 'tertiary' }
  // An outside session Orbit only observes that is not working finished its turn where it runs, not in Orbit.
  if (run.status === 'idle' && isObserved(run)) return { text: `Finished in ${OUTSIDE_PLACE[run.outside.startedIn]}`, tone: 'tertiary' }
  switch (run.status) {
    case 'starting':
      return { text: 'Starting', tone: 'tertiary' }
    case 'running':
      // A session Orbit only observes works while its turn is live; once not, it stopped where it runs.
      if (isObserved(run) && !runTurnLive(run, now)) {
        return { text: `Stopped in ${OUTSIDE_PLACE[run.outside.startedIn]}`, tone: 'tertiary' }
      }
      return { text: 'Working', tone: 'tertiary' }
    case 'idle':
      return { text: run.hasOutput ? 'Waiting for you' : 'Idle', tone: 'tertiary' }
    case 'completed':
      return { text: 'Finished', tone: 'tertiary' }
    case 'interrupted':
      return { text: 'Stopped', tone: 'tertiary' }
    case 'failed':
      return { text: 'Failed', tone: 'system-destructive' }
  }
}
