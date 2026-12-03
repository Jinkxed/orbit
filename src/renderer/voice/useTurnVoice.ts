import { useCallback, useEffect, useRef } from 'react'
import { VOICE_SPEAK_KEY } from '../../shared/voice'
import type { OrbitBridge } from '../../shared/types'
import { useVoiceDeps } from './deps'
import { spokenSummary } from './spoken'
import { TurnVoice } from './turnVoice'
import type { TurnState } from './turnVoice'
import { useVoiceEngine } from './useVoiceEngine'

/** A session's final answer: the last assistant message of a finished turn, and the user message it answers. */
export interface VoiceAnswer {
  id: string
  text: string
  /** The text of the user message before it; null when there is none. */
  asked: string | null
}

/** A session's latest final answer (null while it works or when none), with the session's key. */
export interface SessionAnswer {
  key: string
  latest: VoiceAnswer | null
}

/** A reply that went out: its text, and the id of the answer showing then (never the one it awaits). */
export interface AnswerMark {
  text: string
  showing: string | null
}

interface TurnVoiceOptions {
  /** Null: no voice here; `start` does nothing. */
  bridge: Pick<OrbitBridge, 'voice' | 'settings'> | null
  /** An utterance's final text: the composer decides what it does (send it, start a session, or add it to the box). */
  onFinal(text: string): unknown
  /** The session's latest final answer (only its own session's): the one to the reply `expectAnswer` marked is spoken. */
  answer: VoiceAnswer | null
  /** Whether voice is muted, read as each engine is made (it starts muted then). */
  muted?: () => boolean
}

/** Text compared as words: whitespace runs as one space, trimmed. */
const words = (text: string): string => text.replace(/\s+/g, ' ').trim()

/**
 * Turn-by-turn voice: `start` opens the mic and listens until `stop` (or unmount). `expectAnswer` marks that a reply
 * went out, so the final answer to it (the one whose user message is the reply's text, compared as words, other than
 * the answer showing when it went out) is spoken once, in its short form with the Mac voice from Settings. Matching by
 * the reply holds across a reply that moved the thread to the run now driving it: that run's history is never spoken,
 * and its answer is, even when the run's first read already holds it. `sentAs` replaces the awaited text with what
 * actually went out (replies held for a busy session go out joined as one message), keeping the answer that was
 * showing. An answer with nothing to say keeps the wait. `silence` stops speaking without ending voice.
 */
export function useTurnVoice({ bridge, onFinal, answer, muted = () => false }: TurnVoiceOptions) {
  const deps = useVoiceDeps()
  const latest = useRef(onFinal)
  latest.current = onFinal
  /** The last reply's words and the answer showing when it went out; null when no answer is awaited. */
  const awaiting = useRef<{ asked: string; showing: string | null } | null>(null)
  const latestAnswer = useRef(answer)
  latestAnswer.current = answer
  const { state, engine, start: startEngine, stop: stopEngine } = useVoiceEngine<TurnState, TurnVoice>(
    (host) => {
      const made = new TurnVoice(bridge!.voice, deps, { onState: host.state, onFinal: (text) => latest.current(text) })
      made.setMuted(muted())
      return made
    },
  )

  const start = useCallback(async () => {
    if (bridge) await startEngine()
  }, [bridge, startEngine])

  const stop = useCallback(() => {
    awaiting.current = null
    stopEngine()
  }, [stopEngine])

  // The awaited answer is in: speak its short version in the chosen voice.
  const speakAnswer = useCallback(() => {
    const current = engine.current
    const wait = awaiting.current
    const latest = latestAnswer.current
    if (!current || !bridge || !wait || !latest || latest.id === wait.showing) return
    if (latest.asked === null || words(latest.asked) !== wait.asked) return
    const text = spokenSummary(latest.text)
    if (!text) return
    awaiting.current = null
    void bridge.settings
      .get(VOICE_SPEAK_KEY)
      // An unreadable choice speaks in the system default rather than not at all.
      .catch(() => null)
      .then((uri) => engine.current === current && current.speak(text, uri || null))
  }, [bridge, engine])

  const expectAnswer = useCallback(
    ({ text, showing }: AnswerMark) => {
      if (!engine.current) return
      awaiting.current = { asked: words(text), showing }
      // The answer may be in already (a moved thread's first read can hold it).
      speakAnswer()
    },
    [engine, speakAnswer],
  )

  const sentAs = useCallback(
    (text: string) => {
      const wait = awaiting.current
      if (!wait) return
      awaiting.current = { ...wait, asked: words(text) }
      speakAnswer()
    },
    [speakAnswer],
  )

  const silence = useCallback(() => engine.current?.silence() ?? false, [engine])
  const setMuted = useCallback((muted: boolean) => engine.current?.setMuted(muted), [engine])

  useEffect(speakAnswer, [answer?.id, answer?.text, speakAnswer])

  return { state, start, stop, silence, setMuted, expectAnswer, sentAs }
}
