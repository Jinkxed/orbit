import { isObserved, OUTSIDE_PLACE } from './outside'
import { isActive, liveBackgroundJobs, turnWorking, waitsOnYou, type PendingKind } from './status'
import type { NormalizedEvent, Provider, Run } from './types'

/** A run's final answer: an assistant message marked final. */
export const isFinalAnswer = (e: NormalizedEvent): e is Extract<NormalizedEvent, { type: 'message' }> =>
  e.type === 'message' && e.role === 'assistant' && e.final

/** What a session with no title yet is called wherever Orbit names it. */
export const UNTITLED_SESSION = 'Untitled session'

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

// Match the store's deliveryBoundary. Only explicit resolution clears a saved retry.
export function openDeliveryIndex(events: readonly NormalizedEvent[]): number {
  let movedOn = false
  const resolved = new Set<number>()
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.type === 'delivery.resolved') {
      if (e.savedMessageSeq !== undefined) resolved.add(e.savedMessageSeq)
      movedOn = true
    } else if (e.type === 'message' && e.role === 'user') movedOn = true
    else if (e.type === 'delivery.uncertain') {
      if (!movedOn || (e.savedForRetry && e.messageSeq !== undefined && !resolved.has(e.messageSeq))) return i
      movedOn = true
    }
  }
  return -1
}

/** A session id safe to paste into a shell as one word. */
const PLAIN_REF = /^[A-Za-z0-9_-]+$/

/** An id safe to put in a command or link as is: letters, digits, '_' and '-' only. */
export const isPlainRef = (ref: string): boolean => PLAIN_REF.test(ref)

/** Each agent CLI's terminal command that resumes a session: its program and what goes before the session id. The dot has none: it lives in ChatGPT. */
const RESUME: Record<Provider, { program: string; resume: string } | null> = {
  claude: { program: 'claude', resume: '--resume' },
  codex: { program: 'codex', resume: 'resume' },
  gemini: { program: 'agy', resume: '--resume' },
  copilot: { program: 'copilot', resume: '--resume' },
  dot: null,
}

/** A program path as one shell word: as is when it has no character a shell treats specially, else single-quoted. */
export const shellWord = (s: string): string => (/^[\w/.+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

/**
 * The terminal command that resumes the run's provider session by hand; null for an id that is not a plain token, and for
 * the dot. `program` is the CLI Orbit runs the provider with, when that is not the one on the PATH (Codex: the ChatGPT
 * app's bundled CLI), so the command resumes with the same build that wrote the session.
 */
export function resumeCommand(run: Pick<Run, 'provider'>, nativeRef: string, program?: string): string | null {
  const cli = RESUME[run.provider]
  return cli && PLAIN_REF.test(nativeRef) ? `${shellWord(program ?? cli.program)} ${cli.resume} ${nativeRef}` : null
}

/** What a run says while Chad's Stop is under way: its state, the composer's button, and the note under its box. */
export const STOPPING = 'Stopping'

/**
 * What a session says while its turn works live (a run's runState, an outside session's status). The one value, so the
 * thread can show its live block exactly while its header says this.
 */
export const WORKING: { readonly text: 'Working'; readonly tone: 'tertiary' } = { text: 'Working', tone: 'tertiary' }

/** What a session says while it waits on Chad: an approval, a question, a reply that asks him something, or its turn ended. */
export const WAITING_FOR_YOU: { readonly text: 'Waiting for you'; readonly tone: 'tertiary' } = { text: 'Waiting for you', tone: 'tertiary' }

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
  if (waitsOnYou(run)) return WAITING_FOR_YOU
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
      return WORKING
    case 'idle':
      return run.hasOutput ? WAITING_FOR_YOU : { text: 'Idle', tone: 'tertiary' }
    case 'completed':
      return { text: 'Finished', tone: 'tertiary' }
    case 'interrupted':
      return { text: 'Stopped', tone: 'tertiary' }
    case 'failed':
      return { text: 'Failed', tone: 'system-destructive' }
  }
}

/**
 * A run's thread header, by the board's rule (runWaitingReason): Waiting for you while an approval or question is open
 * (`openKinds`, its open requests' kinds with any held approval), unless Chad's Stop is under way; otherwise its
 * runState, which places a question written as text after work still going on in the background.
 */
export const runHeader = (run: Run, openKinds: readonly PendingKind[], now: number): ReturnType<typeof runState> =>
  openKinds.length > 0 && !run.stopping ? WAITING_FOR_YOU : runState(run, now)
