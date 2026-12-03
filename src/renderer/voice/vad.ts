/**
 * When the mic counts as speech. Levels are the RMS of samples in [-1, 1] after the browser's echo cancellation,
 * noise suppression and gain control. While Orbit speaks, the Mac's speech output is not part of that echo
 * cancellation and leaks into the mic, so speech must be louder and held longer to count (the barge-in guard).
 */
interface VadOptions {
  /** The level speech starts above, and stays above while it lasts. */
  threshold: number
  /** How long the level must stay above `threshold` to start an utterance, in ms. */
  startMs: number
  /** The start level while Orbit speaks. */
  bargeThreshold: number
  /** How long the level must stay above `bargeThreshold` while Orbit speaks, in ms. */
  bargeStartMs: number
  /**
   * How long below `threshold` ends an utterance, in ms. Its words then go out, so it is long enough that a pause
   * mid-thought (a breath, finding the next word) does not send half a message.
   */
  endMs: number
  /** After a barge-in, how long the level must stay below `threshold` before speech can start again, in ms. */
  rearmMs: number
}

export const VAD_DEFAULTS: VadOptions = {
  threshold: 0.02,
  startMs: 150,
  bargeThreshold: 0.08,
  bargeStartMs: 400,
  endMs: 3000,
  rearmMs: 300,
}

export type VadEvent = 'start' | 'end' | null

export interface Vad {
  /** One frame: its level, its length in ms, and whether Orbit is speaking. Returns 'start' or 'end' on a change. */
  push(rms: number, ms: number, orbitSpeaking: boolean): VadEvent
  /**
   * Out of speech, and no new start until the level has stayed below `threshold` for `rearmMs`. After a barge-in, what
   * follows straight on (the reply's tail, or Chad mid-word) does not start speech; his next words after a pause do.
   */
  rearm(): void
}

/** An energy voice activity detector over frames of mic audio. Pure: no clocks, the frames' lengths are the time. */
export function createVad(): Vad {
  const { threshold, startMs, bargeThreshold, bargeStartMs, endMs, rearmMs } = VAD_DEFAULTS
  let inSpeech = false
  let above = 0
  let below = 0
  /** The quiet still needed before speech can start, after `rearm`. */
  let quietNeeded = 0
  return {
    push(rms, ms, orbitSpeaking) {
      if (quietNeeded > 0) {
        quietNeeded = rms >= threshold ? rearmMs : quietNeeded - ms
        return null
      }
      if (!inSpeech) {
        const level = orbitSpeaking ? bargeThreshold : threshold
        const hold = orbitSpeaking ? bargeStartMs : startMs
        above = rms >= level ? above + ms : 0
        if (above < hold) return null
        inSpeech = true
        above = 0
        below = 0
        return 'start'
      }
      below = rms >= threshold ? 0 : below + ms
      if (below < endMs) return null
      inSpeech = false
      below = 0
      return 'end'
    },
    rearm() {
      inSpeech = false
      above = 0
      below = 0
      quietNeeded = rearmMs
    },
  }
}
