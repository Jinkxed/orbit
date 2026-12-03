import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { finalAnswer } from '../../src/renderer/voice/finalAnswer'
import { useTurnVoice } from '../../src/renderer/voice/useTurnVoice'
import type { VoiceAnswer } from '../../src/renderer/voice/useTurnVoice'
import { REST_ON_SCREEN } from '../../src/renderer/voice/spoken'
import { VAD_DEFAULTS } from '../../src/renderer/voice/vad'
import { holdReply, type SessionThread } from '../../src/shared/thread'
import { VOICE_SPEAK_KEY } from '../../src/shared/voice'
import { memorySettings } from './helpers'
import { CHUNK_BYTES, deferred, fakeDeps, fakeVoiceBridge, withDeps } from './voiceFakes'

const LOUD = 0.2
/** What Chad's reply said; an answer answers it unless it says otherwise. */
const ASKED = 'run the tests'
/** The reply went out with no answer showing. */
const SENT = { text: ASKED, showing: null }
/** The session's latest answer, as its composer passes it on. */
const of = (latest: (Omit<VoiceAnswer, 'asked'> & { asked?: string | null }) | null): VoiceAnswer | null => latest && { asked: ASKED, ...latest }

function setup(seed: Record<string, string> = {}) {
  const voice = fakeVoiceBridge()
  const mic = fakeDeps()
  const settings = memorySettings(seed)
  const onFinal = vi.fn(async (_text: string) => {})
  const hook = renderHook(({ answer }: { answer: VoiceAnswer | null }) => useTurnVoice({ bridge: { voice: voice.bridge, settings }, onFinal, answer }), {
    wrapper: withDeps(mic.deps),
    initialProps: { answer: of(null) },
  })
  return { voice, mic, settings, onFinal, hook, state: () => hook.result.current.state! }
}

describe('useTurnVoice', () => {
  it('opens an utterance when speech starts, streams the pre-roll and the speech, and shows partial text', async () => {
    const { voice, mic, hook, state } = setup()
    await act(() => hook.result.current.start())
    expect(mic.deps.openMic).toHaveBeenCalledTimes(1)
    expect(state().starting).toBe(false)
    // Quiet chunks before speech are kept as pre-roll (the last three), not sent.
    act(() => mic.talk(0, 5))
    expect(voice.bridge.sttStart).not.toHaveBeenCalled()
    act(() => mic.talk(LOUD, 2))
    expect(voice.bridge.sttStart).toHaveBeenCalledTimes(1)
    expect(state().hearing).toBe(true)
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    // Three pre-roll chunks (two quiet, one loud) and the chunk that started speech.
    expect(voice.bridge.sttAudio).toHaveBeenCalledTimes(4)
    expect(voice.bridge.sttAudio.mock.calls.every(([id, pcm]) => id === 'u1' && pcm.byteLength === CHUNK_BYTES)).toBe(true)
    act(() => mic.talk(LOUD, 1))
    expect(voice.bridge.sttAudio).toHaveBeenCalledTimes(5)
    act(() => voice.emit({ kind: 'stt.text', id: 'u1', text: 'ship the' }))
    expect(state().partial).toBe('ship the')
    // Another utterance's text is not ours.
    act(() => voice.emit({ kind: 'stt.text', id: 'other', text: 'nope' }))
    expect(state().partial).toBe('ship the')
  })

  it('after the pause the final text goes to onFinal, and the state returns to listening', async () => {
    const { voice, mic, hook, onFinal, state } = setup()
    voice.finals.set('u1', '  ship the release  ')
    await act(() => hook.result.current.start())
    act(() => mic.talk(LOUD, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => mic.pause())
    expect(voice.bridge.sttFinish).toHaveBeenCalledWith('u1')
    await waitFor(() => expect(onFinal).toHaveBeenCalledWith('ship the release'))
    await waitFor(() => expect(state()).toMatchObject({ hearing: false, sending: false, partial: '' }))
  })

  it('an empty final is not sent', async () => {
    const { voice, mic, hook, onFinal, state } = setup()
    voice.finals.set('u1', '   ')
    await act(() => hook.result.current.start())
    act(() => mic.talk(LOUD, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => mic.pause())
    await waitFor(() => expect(voice.bridge.sttFinish).toHaveBeenCalled())
    await waitFor(() => expect(state().hearing).toBe(false))
    expect(onFinal).not.toHaveBeenCalled()
  })

  it('speech that ends before sttStart answers still finishes once the id arrives', async () => {
    let open!: (id: string) => void
    const { voice, mic, hook, onFinal, state } = setup()
    voice.bridge.sttStart.mockImplementationOnce(() => new Promise<string>((resolve) => (open = resolve)))
    voice.finals.set('slow', 'hello')
    await act(() => hook.result.current.start())
    act(() => mic.talk(LOUD, 3))
    act(() => mic.pause())
    expect(voice.bridge.sttAudio).not.toHaveBeenCalled()
    // Still hearing it while it waits to open, even as other state changes (an answer arriving to be spoken).
    act(() => hook.result.current.expectAnswer(SENT))
    hook.rerender({ answer: of({ id: 'a1', text: 'Earlier.' }) })
    await act(async () => {})
    expect(state().hearing).toBe(true)
    // The answer waits for the utterance, so the speech cannot leak into it.
    expect(mic.deps.speaker.speak).not.toHaveBeenCalled()
    await act(async () => open('slow'))
    // The held audio goes out in order: the three loud chunks and the quiet ones up to the end.
    expect(voice.bridge.sttAudio.mock.calls.every(([id]) => id === 'slow')).toBe(true)
    expect(voice.bridge.sttAudio).toHaveBeenCalledTimes(3 + VAD_DEFAULTS.endMs / 100)
    await waitFor(() => expect(onFinal).toHaveBeenCalledWith('hello'))
    await waitFor(() => expect(state().hearing).toBe(false))
    expect(mic.spoken.map((s) => s.text)).toEqual(['Earlier.'])
    expect(state().speaking).toBe(true)
  })

  it('stt.preparing and stt.error show in the state', async () => {
    const { voice, mic, hook, state } = setup()
    await act(() => hook.result.current.start())
    act(() => mic.talk(LOUD, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => voice.emit({ kind: 'stt.preparing', id: 'u1' }))
    expect(state().preparing).toBe(true)
    act(() => voice.emit({ kind: 'stt.error', id: 'u1', message: 'The speech model could not load' }))
    expect(state()).toMatchObject({ preparing: false, error: 'The speech model could not load' })
  })

  it('a failed sttStart shows why', async () => {
    const { voice, mic, hook, state } = setup()
    voice.bridge.sttStart.mockRejectedValueOnce(new Error('orbit-speech is missing'))
    await act(() => hook.result.current.start())
    act(() => mic.talk(LOUD, 3))
    await waitFor(() => expect(state().error).toBe('orbit-speech is missing'))
    expect(state().hearing).toBe(false)
  })

  it('a mic that does not open rejects with why and leaves voice off', async () => {
    const { mic, hook } = setup()
    mic.deps.openMic.mockRejectedValueOnce(new Error('Permission denied'))
    await act(() => expect(hook.result.current.start()).rejects.toThrow('The microphone did not open: Permission denied'))
    expect(hook.result.current.state).toBeNull()
  })

  it('speaks the answer to the reply, once, in its short form and the chosen voice', async () => {
    const { mic, hook } = setup({ [VOICE_SPEAK_KEY]: 'com.apple.voice.Ava' })
    const old = { id: 'a1', text: 'Earlier answer.', asked: 'rename the handlers' }
    hook.rerender({ answer: of(old) })
    await act(() => hook.result.current.start())
    // A new answer with no reply sent is not spoken.
    hook.rerender({ answer: of({ id: 'a0', text: 'Not awaited.' }) })
    hook.rerender({ answer: of(old) })
    // The same words again: the answer showing when the reply went out answered the last time, not this one.
    act(() => hook.result.current.expectAnswer({ text: ' rename   the\nhandlers ', showing: 'a1' }))
    hook.rerender({ answer: of(old) })
    hook.rerender({ answer: of(null) })
    // History: an answer to something else.
    hook.rerender({ answer: of({ id: 'a9', text: 'Something older.', asked: 'tidy up' }) })
    expect(mic.deps.speaker.speak).not.toHaveBeenCalled()
    hook.rerender({
      answer: of({
        id: 'a2',
        text: '## Done\n\nRenamed **four** handlers. Tests pass. Pushed the branch.\n\n```sh\ngit push\n```',
        asked: 'rename the handlers',
      }),
    })
    await waitFor(() => expect(mic.deps.speaker.speak).toHaveBeenCalledTimes(1))
    expect(mic.spoken[0]).toMatchObject({ text: `Done. Renamed four handlers. ${REST_ON_SCREEN}`, voiceURI: 'com.apple.voice.Ava' })
    expect(hook.result.current.state!.speaking).toBe(true)
    act(() => mic.spoken[0]!.end())
    expect(hook.result.current.state!.speaking).toBe(false)
    // Once: a later answer is not spoken unless another reply goes out.
    hook.rerender({ answer: of({ id: 'a3', text: 'Something else.', asked: 'rename the handlers' }) })
    await act(async () => {})
    expect(mic.deps.speaker.speak).toHaveBeenCalledTimes(1)
  })

  it('across a move: the run’s history is never spoken, and its answer is, even when its first read holds it', async () => {
    const { mic, hook } = setup()
    hook.rerender({ answer: of({ id: 'a1', text: 'Outside answer.', asked: 'tidy up' }) })
    await act(() => hook.result.current.start())
    act(() => hook.result.current.expectAnswer({ text: 'bump the version', showing: 'a1' }))
    // The run now driving it shows the earlier answer under its own id: history.
    hook.rerender({ answer: of({ id: 'r-a1', text: 'Outside answer.', asked: 'tidy up' }) })
    await act(async () => {})
    expect(mic.deps.speaker.speak).not.toHaveBeenCalled()
    hook.rerender({ answer: of({ id: 'r-a2', text: 'Bumped the version.', asked: 'bump the version' }) })
    await waitFor(() => expect(mic.spoken.map((s) => s.text)).toEqual(['Bumped the version.']))
  })

  it('replies held for a busy session and sent as one message: once marked sent as that message, its answer is spoken', async () => {
    const { mic, hook } = setup()
    hook.rerender({ answer: of({ id: 'a0', text: 'Previous.', asked: 'start' }) })
    await act(() => hook.result.current.start())
    act(() => hook.result.current.expectAnswer({ text: 'run the tests', showing: 'a0' }))
    act(() => hook.result.current.expectAnswer({ text: 'and update the docs', showing: 'a0' }))
    const sent = holdReply(holdReply(null, { text: 'run the tests', images: [] }), { text: 'and update the docs', images: [] }).text
    // Main sent the held replies joined: that text is what is awaited now, and the answer showing then is still not it.
    act(() => hook.result.current.sentAs(sent))
    hook.rerender({ answer: of({ id: 'a0', text: 'Previous.', asked: sent }) })
    await act(async () => {})
    expect(mic.deps.speaker.speak).not.toHaveBeenCalled()
    hook.rerender({ answer: of({ id: 'a1', text: 'Tests pass and docs are updated.', asked: sent }) })
    await waitFor(() => expect(mic.spoken.map((s) => s.text)).toEqual(['Tests pass and docs are updated.']))
    // A question that only contains the awaited words somewhere else is not its answer.
    act(() => hook.result.current.expectAnswer({ text: 'the docs', showing: 'a1' }))
    hook.rerender({ answer: of({ id: 'a2', text: 'Unrelated.', asked: 'the docs folder is fine' }) })
    await act(async () => {})
    expect(mic.spoken).toHaveLength(1)
  })

  it('a held message is not the answer to its last part until marked sent as it; nothing awaited marks nothing', async () => {
    const { mic, hook } = setup()
    await act(() => hook.result.current.start())
    // Nothing awaited: marking what went out starts no wait.
    act(() => hook.result.current.sentAs('check the diff'))
    hook.rerender({ answer: of({ id: 'a0', text: 'Diff checked.', asked: 'check the diff' }) })
    await act(async () => {})
    expect(mic.deps.speaker.speak).not.toHaveBeenCalled()
    act(() => hook.result.current.expectAnswer({ text: 'go ahead', showing: 'a0' }))
    const held = holdReply(holdReply(null, { text: 'check the diff', images: [] }), { text: 'go ahead', images: [] }).text
    hook.rerender({ answer: of({ id: 'a1', text: 'Going ahead now.', asked: held }) })
    await act(async () => {})
    expect(mic.deps.speaker.speak).not.toHaveBeenCalled()
    // The answer already in when the reply is marked sent as the held message is spoken.
    act(() => hook.result.current.sentAs(held))
    await waitFor(() => expect(mic.spoken.map((s) => s.text)).toEqual(['Going ahead now.']))
  })

  it('a turn whose message only ends in the same words is not the answer', async () => {
    const { mic, hook } = setup()
    await act(() => hook.result.current.start())
    // Sent while the session worked on a message typed elsewhere: nothing was showing.
    act(() => hook.result.current.expectAnswer({ text: 'go ahead', showing: null }))
    hook.rerender({ answer: of({ id: 'a1', text: 'Diff applied.', asked: 'if the diff looks right, go ahead' }) })
    await act(async () => {})
    expect(mic.deps.speaker.speak).not.toHaveBeenCalled()
    hook.rerender({ answer: of({ id: 'a2', text: 'Going ahead now.', asked: 'go ahead' }) })
    await waitFor(() => expect(mic.spoken.map((s) => s.text)).toEqual(['Going ahead now.']))
  })

  it('a typed reply with a paragraph break: its answer is spoken', async () => {
    const { mic, hook } = setup()
    await act(() => hook.result.current.start())
    const typed = 'Rename the handlers.\n\nThen run the tests.'
    act(() => hook.result.current.expectAnswer({ text: typed, showing: null }))
    // An answer to only its last paragraph is not the answer to it.
    hook.rerender({ answer: of({ id: 'a0', text: 'Ran them.', asked: 'Then run the tests.' }) })
    await act(async () => {})
    expect(mic.deps.speaker.speak).not.toHaveBeenCalled()
    hook.rerender({ answer: of({ id: 'a1', text: 'Renamed and tested.', asked: typed }) })
    await waitFor(() => expect(mic.spoken.map((s) => s.text)).toEqual(['Renamed and tested.']))
  })

  it('an answer already in when the reply is marked is spoken', async () => {
    const { mic, hook } = setup()
    await act(() => hook.result.current.start())
    hook.rerender({ answer: of({ id: 'r-a2', text: 'Bumped the version.', asked: 'bump the version' }) })
    act(() => hook.result.current.expectAnswer({ text: 'bump the version', showing: 'a1' }))
    await waitFor(() => expect(mic.spoken.map((s) => s.text)).toEqual(['Bumped the version.']))
  })

  it('no chosen voice speaks in the system default (null)', async () => {
    const { mic, hook } = setup()
    await act(() => hook.result.current.start())
    act(() => hook.result.current.expectAnswer(SENT))
    hook.rerender({ answer: of({ id: 'a1', text: 'Done.' }) })
    await waitFor(() => expect(mic.spoken[0]).toMatchObject({ text: 'Done.', voiceURI: null }))
  })

  it('an unreadable voice choice speaks in the system default', async () => {
    const { mic, settings, hook } = setup()
    settings.get.mockRejectedValueOnce(new Error('Settings are locked'))
    await act(() => hook.result.current.start())
    act(() => hook.result.current.expectAnswer(SENT))
    hook.rerender({ answer: of({ id: 'a1', text: 'Done.' }) })
    await waitFor(() => expect(mic.spoken[0]).toMatchObject({ text: 'Done.', voiceURI: null }))
  })

  it('voice ended while the voice choice is read speaks nothing', async () => {
    const { mic, settings, hook } = setup()
    const choice = deferred<string | null>()
    settings.get.mockReturnValueOnce(choice.promise)
    await act(() => hook.result.current.start())
    act(() => hook.result.current.expectAnswer(SENT))
    hook.rerender({ answer: of({ id: 'a1', text: 'Done.' }) })
    await waitFor(() => expect(settings.get).toHaveBeenCalledWith(VOICE_SPEAK_KEY))
    act(() => hook.result.current.stop())
    await act(async () => choice.resolve('com.apple.voice.Ava'))
    expect(mic.deps.speaker.speak).not.toHaveBeenCalled()
  })

  it('an answer with nothing to say keeps waiting: a later real answer to the reply is spoken', async () => {
    const { mic, hook } = setup()
    await act(() => hook.result.current.start())
    act(() => hook.result.current.expectAnswer(SENT))
    hook.rerender({ answer: of({ id: 'a1', text: 'https://example.com/report' }) })
    await act(async () => {})
    expect(mic.deps.speaker.speak).not.toHaveBeenCalled()
    hook.rerender({ answer: of({ id: 'a2', text: 'The report is ready.' }) })
    await waitFor(() => expect(mic.spoken.map((s) => s.text)).toEqual(['The report is ready.']))
  })

  it('barge-in: sustained loud speech while speaking cancels the speech, opening no utterance; softer speech does not', async () => {
    const { voice, mic, hook } = setup()
    await act(() => hook.result.current.start())
    act(() => hook.result.current.expectAnswer(SENT))
    hook.rerender({ answer: of({ id: 'a1', text: 'A long answer.' }) })
    await waitFor(() => expect(hook.result.current.state!.speaking).toBe(true))
    // The Mac's own speech leaking into the mic: above the normal start level, below the barge-in one.
    act(() => mic.talk(0.05, 10))
    // Loud, but only 300 ms.
    act(() => mic.talk(LOUD, 3))
    expect(mic.deps.speaker.cancel).not.toHaveBeenCalled()
    expect(voice.bridge.sttStart).not.toHaveBeenCalled()
    act(() => mic.talk(LOUD, 1))
    expect(mic.deps.speaker.cancel).toHaveBeenCalledTimes(1)
    // What was heard with the reply is not Chad's: nothing opens until fresh speech after a quiet gap.
    expect(voice.bridge.sttStart).not.toHaveBeenCalled()
    expect(hook.result.current.state!.speaking).toBe(false)
    act(() => mic.talk(0, 3))
    act(() => mic.talk(LOUD, 2))
    expect(voice.bridge.sttStart).toHaveBeenCalledTimes(1)
  })

  it('silence stops speaking without ending voice', async () => {
    const { mic, hook } = setup()
    await act(() => hook.result.current.start())
    expect(hook.result.current.silence()).toBe(false)
    act(() => hook.result.current.expectAnswer(SENT))
    hook.rerender({ answer: of({ id: 'a1', text: 'Done.' }) })
    await waitFor(() => expect(hook.result.current.state!.speaking).toBe(true))
    let silenced = false
    act(() => void (silenced = hook.result.current.silence()))
    expect(silenced).toBe(true)
    expect(mic.deps.speaker.cancel).toHaveBeenCalledTimes(1)
    expect(hook.result.current.state).not.toBeNull()
    // The cancelled utterance's late end does not flip a newer state.
    act(() => mic.spoken[0]!.end())
    expect(hook.result.current.state!.speaking).toBe(false)
  })

  it('stop and unmount close the mic, drop the open utterance and send nothing more', async () => {
    const { voice, mic, hook, onFinal } = setup()
    voice.finals.set('u1', 'never sent')
    await act(() => hook.result.current.start())
    act(() => mic.talk(LOUD, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => hook.result.current.stop())
    expect(mic.micStop).toHaveBeenCalledTimes(1)
    expect(voice.bridge.sttCancel).toHaveBeenCalledWith('u1')
    expect(voice.listening()).toBe(0)
    expect(hook.result.current.state).toBeNull()
    act(() => mic.pause())
    expect(voice.bridge.sttFinish).not.toHaveBeenCalled()
    expect(onFinal).not.toHaveBeenCalled()

    await act(() => hook.result.current.start())
    hook.unmount()
    expect(mic.micStop).toHaveBeenCalledTimes(2)
  })
})

describe('finalAnswer', () => {
  const thread = (items: NonNullable<SessionThread['thread']>['items'], working = false) =>
    ({ working, thread: { items } }) as unknown as SessionThread

  it('is the last assistant message after the last user message of a finished turn', () => {
    const items = [
      { kind: 'user' as const, id: 'u1', text: 'Do it', at: null },
      { kind: 'assistant' as const, id: 'a1', text: 'Starting.', at: null },
      { kind: 'tools' as const, id: 't1', calls: [] },
      { kind: 'assistant' as const, id: 'a2', text: 'Done.', at: null },
      { kind: 'tools' as const, id: 't2', calls: [] },
    ]
    expect(finalAnswer(thread(items))).toEqual({ id: 'a2', text: 'Done.', asked: 'Do it' })
    expect(finalAnswer(thread(items, true))).toBeNull()
    expect(finalAnswer(thread([...items, { kind: 'user', id: 'u2', text: 'Next', at: null }]))).toBeNull()
    expect(finalAnswer({ working: false, thread: null } as unknown as SessionThread)).toBeNull()
  })

  it('carries the user message it answers: the last one before it, or null when none comes before', () => {
    const items = [
      { kind: 'user' as const, id: 'u1', text: 'First', at: null },
      { kind: 'assistant' as const, id: 'a1', text: 'One.', at: null },
      { kind: 'user' as const, id: 'u2', text: 'Second', at: null },
      { kind: 'tools' as const, id: 't1', calls: [] },
      { kind: 'assistant' as const, id: 'a2', text: 'Two.', at: null },
    ]
    expect(finalAnswer(thread(items))).toEqual({ id: 'a2', text: 'Two.', asked: 'Second' })
    expect(finalAnswer(thread([{ kind: 'assistant', id: 'a0', text: 'Hello.', at: null }]))).toEqual({ id: 'a0', text: 'Hello.', asked: null })
    expect(finalAnswer(thread([...items, { kind: 'assistant', id: 'a3', text: '  ', at: null }]))).toBeNull()
  })
})
