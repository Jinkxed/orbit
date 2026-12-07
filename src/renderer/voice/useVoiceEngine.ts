import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

/** A voice engine without React: its state, how it starts (rejecting with why) and how it ends. */
export interface VoiceEngine<S> {
  readonly state: S
  start(): Promise<void>
  stop(): void
}

/** What an engine reports back through. */
export interface EngineHost<S> {
  state(state: S): void
  /** The engine ended on its own; false when it was already replaced or stopped, so what it reports is stale. */
  ended(): boolean
}

/**
 * One engine at a time for a hook: `start` makes one with `create` (read when it starts) and starts it, `stop` ends
 * it, and unmounting ends it too; a start after unmounting makes none (nothing would own it) and rejects. Its state is mirrored
 * for rendering (null while none runs); an engine that is no longer the current one is not heard from.
 */
export function useVoiceEngine<S, E extends VoiceEngine<S>>(create: (host: EngineHost<S>) => E) {
  const [state, setState] = useState<S | null>(null)
  const engine = useRef<E | null>(null)
  const latest = useRef(create)
  latest.current = create
  const mounted = useRef(false)

  const stop = useCallback(() => {
    const current = engine.current
    engine.current = null
    current?.stop()
    setState(null)
  }, [])

  const start = useCallback(async () => {
    if (engine.current) return
    // Rejects rather than resolving with no engine, which would leave the caller showing a start that never comes.
    if (!mounted.current) throw new Error('Voice is not on screen')
    const host: EngineHost<S> = {
      state: (s) => engine.current === made && setState(s),
      ended: () => {
        if (engine.current !== made) return false
        engine.current = null
        setState(null)
        return true
      },
    }
    const made = latest.current(host)
    engine.current = made
    setState(made.state)
    try {
      await made.start()
    } catch (err) {
      host.ended()
      throw err
    }
  }, [])

  // Marked mounted in the commit itself, not after paint: a click can land before passive effects run, and its start
  // must find the hook mounted. Unmounting stays a passive effect, so a tree only hidden (Suspense) keeps its voice.
  useLayoutEffect(() => {
    mounted.current = true
  }, [])
  // React's development double run remounts with this hook's refs: the stopped engine is gone, so a start makes a new one.
  useEffect(
    () => () => {
      mounted.current = false
      stop()
    },
    [stop],
  )

  return { state, engine, start, stop }
}
