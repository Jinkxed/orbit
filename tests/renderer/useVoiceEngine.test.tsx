import { StrictMode, useEffect, useLayoutEffect } from 'react'
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useVoiceEngine } from '../../src/renderer/voice/useVoiceEngine'
import type { EngineHost, VoiceEngine } from '../../src/renderer/voice/useVoiceEngine'

/** An engine the test drives through the host it was made with. */
class FakeEngine implements VoiceEngine<string> {
  static made: FakeEngine[] = []
  state = 'starting'
  stop = vi.fn()
  start = vi.fn(async () => {})
  constructor(readonly host: EngineHost<string>) {
    FakeEngine.made.push(this)
  }
}

function setup() {
  FakeEngine.made = []
  const hook = renderHook(() => useVoiceEngine<string, FakeEngine>((host) => new FakeEngine(host)))
  return { hook, made: () => FakeEngine.made.at(-1)! }
}

describe('useVoiceEngine', () => {
  it('mirrors the engine state from its start, and only one engine runs at a time', async () => {
    const { hook, made } = setup()
    expect(hook.result.current.state).toBeNull()
    await act(() => hook.result.current.start())
    expect(hook.result.current.state).toBe('starting')
    act(() => made().host.state('listening'))
    expect(hook.result.current.state).toBe('listening')
    await act(() => hook.result.current.start())
    expect(FakeEngine.made).toHaveLength(1)
  })

  it('a stopped engine is not heard from again, and its late end is stale', async () => {
    const { hook, made } = setup()
    await act(() => hook.result.current.start())
    const first = made()
    act(() => hook.result.current.stop())
    expect(first.stop).toHaveBeenCalledTimes(1)
    expect(hook.result.current.state).toBeNull()
    await act(() => hook.result.current.start())
    act(() => first.host.state('late'))
    expect(hook.result.current.state).toBe('starting')
    let ended = true
    act(() => void (ended = first.host.ended()))
    expect(ended).toBe(false)
    expect(hook.result.current.engine.current).toBe(made())
  })

  it('an engine that ends on its own clears the state, once', async () => {
    const { hook, made } = setup()
    await act(() => hook.result.current.start())
    let ended = false
    act(() => void (ended = made().host.ended()))
    expect(ended).toBe(true)
    expect(hook.result.current.state).toBeNull()
    expect(made().host.ended()).toBe(false)
  })

  it('a start that rejects rejects with why and leaves no engine', async () => {
    const create = vi.fn((host: EngineHost<string>) => {
      const engine = new FakeEngine(host)
      engine.start.mockRejectedValueOnce(new Error('No microphone'))
      return engine
    })
    const failing = renderHook(() => useVoiceEngine<string, FakeEngine>(create))
    await act(() => expect(failing.result.current.start()).rejects.toThrow('No microphone'))
    expect(failing.result.current.state).toBeNull()
    expect(failing.result.current.engine.current).toBeNull()
  })

  it('unmounting stops the engine', async () => {
    const { hook, made } = setup()
    await act(() => hook.result.current.start())
    hook.unmount()
    expect(made().stop).toHaveBeenCalledTimes(1)
  })

  it('a start after unmounting makes no engine (nothing would own it) and says why', async () => {
    const { hook } = setup()
    hook.unmount()
    await expect(hook.result.current.start()).rejects.toThrow('Voice is not on screen')
    expect(FakeEngine.made).toHaveLength(0)
  })

  it('under StrictMode (effects run twice in development) an engine started on mount runs after the remount', async () => {
    FakeEngine.made = []
    const hook = renderHook(
      () => {
        const voice = useVoiceEngine<string, FakeEngine>((host) => new FakeEngine(host))
        useEffect(() => void voice.start(), []) // eslint-disable-line react-hooks/exhaustive-deps
        return voice
      },
      { wrapper: StrictMode },
    )
    await act(async () => {})
    // The first mount's engine stopped with it; the remount's runs.
    expect(FakeEngine.made).toHaveLength(2)
    expect(FakeEngine.made[0].stop).toHaveBeenCalledTimes(1)
    expect(hook.result.current.engine.current).toBe(FakeEngine.made[1])
    expect(hook.result.current.state).toBe('starting')
  })

  it('a start as soon as it is on screen, before passive effects run, makes an engine', async () => {
    // A click can land between the commit and the passive effects (a loaded renderer runs them late); its start once
    // found the hook "not mounted", made nothing, and left voice on Starting for good (TOOL-98). A layout effect runs
    // in that same window.
    FakeEngine.made = []
    const hook = renderHook(() => {
      const voice = useVoiceEngine<string, FakeEngine>((host) => new FakeEngine(host))
      useLayoutEffect(() => void voice.start(), []) // eslint-disable-line react-hooks/exhaustive-deps
      return voice
    })
    await act(async () => {})
    expect(FakeEngine.made).toHaveLength(1)
    expect(hook.result.current.state).toBe('starting')
  })
})
