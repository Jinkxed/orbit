import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { sessionKey } from '../../shared/thread'
import type { SessionRef } from '../../shared/thread'
import type { OrbitBridge } from '../../shared/types'
import type { VoiceStart } from '../views'
import { useComposerVoice } from './useComposerVoice'
import type { ComposerVoice } from './useComposerVoice'
import type { SessionAnswer, VoiceAnswer } from './useTurnVoice'

type VoiceBridge = Pick<OrbitBridge, 'voice' | 'settings'>

interface SessionVoice {
  voice: ComposerVoice
  /** The composer showing the session takes its spoken words; returns how to let go. */
  bind(onFinal: (text: string) => unknown): () => void
  /** That composer's session's latest final answer. */
  report(answer: SessionAnswer): void
}

const SessionVoiceContext = createContext<SessionVoice | null>(null)

type Follow = ComposerVoice['follow']
const noFollow: Follow = () => {}
/**
 * `follow` on its own: its function is stable, so the reply path (ThreadView) reads it without re-rendering on every
 * voice change (captions and partial text arrive many times a second).
 */
const VoiceFollowContext = createContext<Follow>(noFollow)

/**
 * Voice for the session on screen, held above the thread view so it outlives it: a reply that moves the view to the
 * run now driving an outside session remounts the thread view, and turn-by-turn voice carries on there (the reply
 * path says so with `useVoiceFollow`) and speaks that run's answer. Any other change of session (a family tab, say)
 * ends voice. The composer showing the session binds to it for the mic, the line and its spoken words; words finished
 * while none is bound (the moved-to thread view still loading) go to the next one, and are dropped when voice ends.
 * A session just started by voice (`startedBy`) starts its voice here. Leaving thread views unmounts it, which ends
 * voice.
 */
export function VoiceProvider({
  bridge,
  session,
  startedBy = null,
  onStartedBy = () => {},
  children,
}: {
  bridge: VoiceBridge
  session: SessionRef
  /** How this session was just started by voice (the navigation's intent); its voice carries on here. */
  startedBy?: VoiceStart | null
  /** The start was taken up: the intent is used. */
  onStartedBy?: () => void
  children: ReactNode
}) {
  const [answer, setAnswer] = useState<SessionAnswer | null>(null)
  const bound = useRef<{ onFinal(text: string): unknown } | null>(null)
  const held = useRef<string[]>([])
  const voice = useComposerVoice({
    bridge,
    session,
    answer,
    onFinal: (text) => (bound.current ? bound.current.onFinal(text) : void held.current.push(text)),
  })

  useEffect(() => {
    if (!voice.on) held.current = []
  }, [voice.on])

  // A session started by voice in a new-session box: its voice carries on here (live on Codex, turn by turn otherwise),
  // awaiting the answer to what was said. The navigation to it carried the words, and only while it shows (useOrbit),
  // so no other session takes them up; a move away before voice is up ends voice (useComposerVoice), and answers are
  // only this session's.
  useEffect(() => {
    // React's development double run tears the first start down before the second; starting again is harmless.
    if (startedBy === null) return
    onStartedBy()
    void voice.start().then(() => voice.expectAnswer({ text: startedBy.said, showing: null }))
  }, [startedBy]) // eslint-disable-line react-hooks/exhaustive-deps

  const bind = useCallback((onFinal: (text: string) => unknown) => {
    const mine = { onFinal }
    bound.current = mine
    const waiting = held.current.splice(0)
    if (waiting.length > 0) void onFinal(waiting.join(' '))
    return () => {
      if (bound.current === mine) bound.current = null
    }
  }, [])

  const report = useCallback((next: SessionAnswer) => {
    setAnswer((prev) => (prev?.key === next.key && prev.latest?.id === next.latest?.id && prev.latest?.text === next.latest?.text ? prev : next))
  }, [])

  const value = useMemo(() => ({ voice, bind, report }), [voice, bind, report])
  return (
    <VoiceFollowContext.Provider value={voice.follow}>
      <SessionVoiceContext.Provider value={value}>{children}</SessionVoiceContext.Provider>
    </VoiceFollowContext.Provider>
  )
}

/** How the reply path tells session voice where a reply went (and what went out); a no-op without voice above. */
export function useVoiceFollow(): Follow {
  return useContext(VoiceFollowContext)
}

interface VoiceForOptions {
  /** Null: no mic. */
  bridge: VoiceBridge | null
  /** The session the composer replies to; null for a box with no session (its own voice, sessionless). */
  session: SessionRef | null
  /** The session's latest final answer. */
  answer: VoiceAnswer | null
  onFinal(text: string): unknown
}

/**
 * A composer's voice: the session voice from the VoiceProvider above it when it replies to a session, else its own
 * (sessionless: a new-session box, or a composer with no provider). `expectAnswer` marks that a reply with this text
 * went out from this composer, with the answer that was `showing` before it went.
 */
export function useVoiceFor({ bridge, session, answer, onFinal }: VoiceForOptions) {
  const shared = useContext(SessionVoiceContext)
  const key = session ? sessionKey(session) : null
  const viaShared = shared !== null && key !== null && bridge !== null
  const latest = useRef({ answer, onFinal })
  latest.current = { answer, onFinal }
  const local = useComposerVoice({ bridge: viaShared ? null : bridge, session, answer: key ? { key, latest: answer } : null, onFinal })
  const bind = shared?.bind
  const report = shared?.report

  useEffect(() => {
    if (viaShared) return bind!((text) => latest.current.onFinal(text))
  }, [viaShared, bind])

  useEffect(() => {
    if (viaShared) report!({ key: key!, latest: answer })
  }, [viaShared, key, report, answer?.id, answer?.text]) // eslint-disable-line react-hooks/exhaustive-deps

  const voice = viaShared ? shared.voice : local
  return {
    ...voice,
    /** The answer showing now, read before a reply goes out: its own answer may be in by the time it has gone. */
    showing: (): string | null => latest.current.answer?.id ?? null,
    expectAnswer: (text: string, showing: string | null) => {
      if (key) voice.expectAnswer({ text, showing })
    },
  }
}

/** Ends the session voice when a start composer opens in a thread view: it takes the mic to start the new session. */
export function useEndSessionVoice() {
  const shared = useContext(SessionVoiceContext)
  useEffect(() => {
    if (shared?.voice.on) shared.voice.end()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
}
