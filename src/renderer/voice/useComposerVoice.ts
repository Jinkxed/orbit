import { useCallback, useEffect, useRef, useState } from 'react'
import { errorMessage } from '../../shared/errors'
import { sessionKey } from '../../shared/thread'
import type { SessionRef } from '../../shared/thread'
import type { OrbitBridge } from '../../shared/types'
import { useVoiceDeps } from './deps'
import { LiveVoice } from './liveVoice'
import type { LiveState } from './liveVoice'
import type { TurnState } from './turnVoice'
import { useTurnVoice } from './useTurnVoice'
import type { AnswerMark, SessionAnswer } from './useTurnVoice'
import { useVoiceEngine } from './useVoiceEngine'

/**
 * Which voice runs: live (Codex), turn by turn, sessionless (a new-session box: what is said starts the session, or is
 * dictated into the box), or still deciding.
 */
type ComposerEngine = 'checking' | 'live' | 'turns' | 'sessionless'

const ENGINE_LABEL: Record<ComposerEngine, string> = {
  checking: 'Voice',
  live: 'Live voice',
  turns: 'Turn by turn',
  sessionless: 'Voice',
}

interface ComposerVoiceOptions {
  /** Null: no voice here (no mic button). */
  bridge: Pick<OrbitBridge, 'voice' | 'settings'> | null
  /** The session voice talks to; null for sessionless voice (the composer decides what its words do). */
  session: SessionRef | null
  answer: SessionAnswer | null
  /** An utterance's final text: the composer sends it, starts a session with it, or adds it to the box. */
  onFinal(text: string): unknown
}

/** What the mic button shows and does. */
export interface ComposerVoice {
  available: boolean
  on: boolean
  speaking: boolean
  /** The mic is muted while voice stays on (the session keeps working, and its answer is still spoken). */
  muted: boolean
  /** Mutes or unmutes; muting sends words still waiting for a pause. Nothing while voice is off. */
  toggleMute(): void
  /** Starts voice; nothing when it is on already. */
  start(): Promise<void>
  /** Ends voice, whatever it is doing. */
  end(): void
  /** Stops a spoken reply; voice stays on. */
  silence(): void
  /** The line under the composer while voice is on. */
  line: { text: string; tone: 'tertiary' | 'system-destructive' } | null
  /** Why voice is off, when it ended on its own or could not start. */
  problem: string | null
  /** A reply went out: speak the final answer to it (turn by turn only). */
  expectAnswer(sent: AnswerMark): void
  /**
   * A reply went out to `to`: when the session changes to `to` next (the run now driving it), turn by turn follows it;
   * any other session change ends voice. `sent`, when given, is the text that went out (replies held for a busy session
   * go out joined as one message), which the awaited answer then answers.
   */
  follow(to: SessionRef, sent?: string): void
}

/**
 * The mic button's voice. For a session it asks main which engine fits: live voice, falling back to turn by turn
 * (with why) when it does not start or fails later; otherwise turn by turn (with main's reason, if any). Without a
 * session it runs sessionless, its words going to the composer. `toggleMute` mutes the mic without ending voice; a fallback from live keeps it muted, and every
 * start begins unmuted. Voice stays with the session it started on: when a reply moves the view (`follow`), turn by
 * turn follows it and keeps listening, while live voice (held by main for its session) ends; any other session change ends voice. Unmounting ends it, and a start
 * still pending then (or after any end) starts nothing.
 */
export function useComposerVoice({ bridge, session, answer, onFinal }: ComposerVoiceOptions): ComposerVoice {
  const deps = useVoiceDeps()
  const [engine, setEngineState] = useState<ComposerEngine | null>(null)
  // The engine as last set, current before the next render: a start right after an end (a spoken start that failed)
  // sees voice off.
  const engineNow = useRef(engine)
  const setEngine = (next: ComposerEngine | null) => {
    engineNow.current = next
    setEngineState(next)
  }
  const [note, setNote] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  // Each start or end bumps this; work from an earlier one finds it changed and stops.
  const generation = useRef(0)
  const key = session ? sessionKey(session) : null
  // Only this session's answers: one still reported from the session before a move is not its answer.
  // Mute belongs to voice, not to an engine: every engine is made with it (a fallback, or a start pending when Mute
  // was pressed, comes up muted), and toggling it reaches the one running.
  const [muted, setMutedState] = useState(false)
  const mutedNow = useRef(muted)
  const setMuted = (next: boolean) => {
    mutedNow.current = next
    setMutedState(next)
  }
  const turn = useTurnVoice({ bridge, onFinal, answer: answer?.key === key ? answer.latest : null, muted: () => mutedNow.current })
  const live = useVoiceEngine<LiveState, LiveVoice>(
    (host) =>
      new LiveVoice(bridge!.voice, deps, session!, () => mutedNow.current, {
        onState: host.state,
        onFail: (reason) => {
          if (!host.ended()) return
          setNote(`Live voice stopped: ${reason}`)
          void startTurns(generation.current, 'turns')
        },
        onClosed: (reason) => {
          if (!host.ended()) return
          generation.current++
          setEngine(null)
          setNote(null)
          setProblem(reason ? `Live voice ended: ${reason}` : 'Live voice ended')
        },
      }),
  )

  async function startTurns(g: number, kind: 'turns' | 'sessionless') {
    setEngine(kind)
    try {
      await turn.start()
    } catch (err) {
      if (g !== generation.current) return
      setEngine(null)
      setNote(null)
      setProblem(errorMessage(err))
    }
  }

  const end = () => {
    generation.current++
    live.stop()
    turn.stop()
    setEngine(null)
    setNote(null)
  }

  // Unmounting ends voice (its engines stop with their hooks), and a start still pending finds the generation changed
  // and starts nothing. React's development double run remounts with this state, so it says voice is off.
  useEffect(
    () => () => {
      generation.current++
      setEngine(null)
    },
    [],
  )

  // A new session: turn by turn follows a reply that moved the view there (the reason it was not live was about the
  // last session); anything else ends voice, with its held words and any open utterance.
  const shownKey = useRef(key)
  const moving = useRef<string | null>(null)
  useEffect(() => {
    if (shownKey.current === key) return
    shownKey.current = key
    const followed = moving.current === key
    moving.current = null
    if (engineNow.current === 'turns' && followed) setNote(null)
    else if (engineNow.current) end()
  }, [key]) // eslint-disable-line react-hooks/exhaustive-deps

  const { sentAs } = turn
  const follow = useCallback(
    (to: SessionRef, sent?: string) => {
      moving.current = sessionKey(to)
      if (sent !== undefined) sentAs(sent)
    },
    [sentAs],
  )

  const toggleMute = () => {
    if (!engineNow.current) return
    const next = !mutedNow.current
    setMuted(next)
    live.engine.current?.setMuted(next)
    turn.setMuted(next)
  }

  async function start() {
    if (!bridge || engineNow.current) return
    const g = ++generation.current
    setProblem(null)
    setNote(null)
    setMuted(false)
    if (!session) return startTurns(g, 'sessionless')
    setEngine('checking')
    const availability = await bridge.voice.availability(session).catch((err: unknown) => ({
      engine: 'turns' as const,
      reason: `Live voice could not be checked: ${errorMessage(err)}`,
    }))
    if (g !== generation.current) return
    if (availability.engine === 'live') {
      setEngine('live')
      try {
        await live.start()
        return
      } catch (err) {
        if (g !== generation.current) return
        setNote(`Live voice did not start: ${errorMessage(err)}`)
      }
    } else {
      setNote(availability.reason)
    }
    await startTurns(g, 'turns')
  }

  return {
    available: bridge !== null,
    on: engine !== null,
    speaking: turn.state?.speaking ?? false,
    muted: engine !== null && muted,
    toggleMute,
    silence: () => void turn.silence(),
    start,
    end,
    line: engine ? voiceLine(engine, note, muted, turn.state, live.state) : null,
    problem: engine ? null : problem,
    expectAnswer: turn.expectAnswer,
    follow,
  }
}

/**
 * The line under the composer while voice is on: the engine, any reason it is not live, and what it is doing. Muted, it
 * says so where it would say what it hears, and that the session keeps working.
 */
function voiceLine(
  engine: ComposerEngine,
  note: string | null,
  muted: boolean,
  turn: TurnState | null,
  live: LiveState | null,
): ComposerVoice['line'] {
  const { activity, error } = engine === 'live' ? liveActivity(live, muted) : turnActivity(engine, turn, muted)
  return {
    text: [ENGINE_LABEL[engine], note, activity].filter(Boolean).join(' · '),
    tone: error ? 'system-destructive' : 'tertiary',
  }
}

const idle = (muted: boolean) => ({ activity: muted ? 'Muted, the session keeps working' : 'Listening', error: false })

function liveActivity(live: LiveState | null, muted: boolean): { activity: string; error: boolean } {
  if (live?.error) return { activity: live.error, error: true }
  if (!live?.connected) return { activity: 'Connecting', error: false }
  const caption = live.caption
  if (!caption?.text || (muted && caption.role === 'user')) return idle(muted)
  return { activity: caption.role === 'user' ? `Hearing you: ${caption.text}` : `Codex said: ${caption.text}`, error: false }
}

function turnActivity(engine: ComposerEngine, turn: TurnState | null, muted: boolean): { activity: string; error: boolean } {
  if (engine === 'checking' || !turn || turn.starting) return { activity: 'Starting', error: false }
  if (turn.error) return { activity: turn.error, error: true }
  if (turn.hearing) {
    if (turn.partial) return { activity: `Hearing you: ${turn.partial}`, error: false }
    return { activity: turn.preparing ? 'Getting on-device speech ready' : 'Hearing you', error: false }
  }
  if (turn.sending) return { activity: 'Sending', error: false }
  if (turn.speaking) return { activity: 'Speaking', error: false }
  return idle(muted)
}
