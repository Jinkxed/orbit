import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sentPrompts } from '../../src/renderer/composer/promptHistory'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import type { ComposerMode, SessionComposerProps } from '../../src/renderer/composer/SessionComposer'
import { VoiceDepsProvider } from '../../src/renderer/voice/deps'
import { useComposerVoice } from '../../src/renderer/voice/useComposerVoice'
import type { SessionAnswer, VoiceAnswer } from '../../src/renderer/voice/useTurnVoice'
import { REST_ON_SCREEN } from '../../src/renderer/voice/spoken'
import type { SessionRef } from '../../src/shared/thread'
import type { VoiceAvailability } from '../../src/shared/voice'
import { memorySettings } from './helpers'
import { deferred, FakePeer, fakeDeps, fakeVoiceBridge, withDeps } from './voiceFakes'

const LOUD = 0.2
const REF: SessionRef = { type: 'run', id: 'r1' }

function replyMode(over: Partial<Extract<ComposerMode, { kind: 'reply' }>> = {}): Extract<ComposerMode, { kind: 'reply' }> {
  return { kind: 'reply', model: null, provider: 'claude', folder: null, onReply: vi.fn(async () => {}), session: REF, ...over }
}

function startMode(): Extract<ComposerMode, { kind: 'start' }> {
  return {
    kind: 'start',
    onStart: vi.fn(async () => {}),
    folders: vi.fn(async () => ['/Users/me/work/harbor']),
    chooseFolder: vi.fn(async () => null),
    settings: memorySettings(),
  }
}

function setup(mode: ComposerMode, props: Partial<SessionComposerProps> = {}) {
  const voice = fakeVoiceBridge()
  const env = fakeDeps()
  const settings = memorySettings()
  const ui = (p: Partial<SessionComposerProps>) => (
    <VoiceDepsProvider value={env.deps}>
      <SessionComposer mode={mode} voice={{ voice: voice.bridge, settings }} {...props} {...p} />
    </VoiceDepsProvider>
  )
  const view = render(ui({}))
  return { voice, env, view, rerender: (p: Partial<SessionComposerProps>) => view.rerender(ui(p)) }
}

const mic = () => screen.getByRole('button', { name: /^(Start voice|End voice)$/ })
const line = () => screen.getByRole('status')
const box = () => screen.getByRole('combobox', { name: 'Message' })

beforeEach(() => {
  FakePeer.made = []
})

const muteButton = () => screen.getByRole('button', { name: 'Mute' })

describe('the composer mic: Mute and End voice', () => {
  it('voice on shows Mute and an End voice icon beside Stop; each says what it does', async () => {
    const mode = replyMode()
    const onStop = vi.fn()
    setup(mode, { working: true, onStop })
    expect(screen.queryByRole('button', { name: 'Mute' })).not.toBeInTheDocument()
    await act(async () => fireEvent.click(mic()))
    expect(screen.getByRole('button', { name: 'End voice' })).toHaveAttribute('data-icon-only')
    expect(line()).toAppearBefore(box())
    expect(muteButton()).toHaveAttribute('aria-pressed', 'false')
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Stop' }).parentElement!)
    expect(await screen.findByText("Stop the session's turn")).toBeInTheDocument()
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'End voice' }))
    expect(await screen.findByText('End voice. The session keeps working')).toBeInTheDocument()
    // Ending voice never stops the session.
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'End voice' })))
    expect(onStop).not.toHaveBeenCalled()
    expect(mic()).toHaveAccessibleName('Start voice')
  })

  it("Tell Tasks' voice buttons name it, so they read apart from the new-session box's beside it", async () => {
    const tell: ComposerMode = { kind: 'tell', onTell: vi.fn(async () => ({ reply: null })), extraFolders: [], onSetExtraFolders: vi.fn(async () => {}), folders: vi.fn(async () => []), chooseFolder: vi.fn(async () => null) }
    setup(tell)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Start voice (Tell Tasks)' })))
    expect(screen.getByRole('button', { name: 'Mute (Tell Tasks)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'End voice (Tell Tasks)' })).toHaveAttribute('data-icon-only')
  })

  it('turn by turn: a pause mid-thought sends nothing; Mute sends what was said, hears nothing, and keeps voice on', async () => {
    const mode = replyMode()
    const { voice, env } = setup(mode)
    voice.finals.set('u1', 'that is everything')
    await act(async () => fireEvent.click(mic()))
    act(() => env.talk(LOUD, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => voice.emit({ kind: 'stt.text', id: 'u1', text: 'that is everything' }))
    act(() => env.breathe())
    expect(line()).toContainElement(screen.getByText('that is everything'))
    expect(voice.bridge.sttFinish).not.toHaveBeenCalled()
    expect(mode.onReply).not.toHaveBeenCalled()
    await act(async () => fireEvent.click(muteButton()))
    await waitFor(() => expect(mode.onReply).toHaveBeenCalledWith('that is everything', []))
    expect(muteButton()).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(line()).toHaveTextContent(/^Turn by turn · Muted, the session keeps working$/))
    act(() => env.talk(LOUD, 10))
    expect(voice.bridge.sttStart).toHaveBeenCalledTimes(1)
    await act(async () => fireEvent.click(muteButton()))
    expect(line()).toHaveTextContent(/^Turn by turn · Listening$/)
    expect(mic()).toHaveAccessibleName('End voice')
  })

  it('live: Mute turns the mic track off and keeps the connection; a new start is unmuted', async () => {
    const { voice, env } = setup(replyMode({ provider: 'codex' }))
    voice.bridge.availability.mockResolvedValue({ engine: 'live', reason: null })
    await act(async () => fireEvent.click(mic()))
    await waitFor(() => expect(line()).toHaveTextContent('Live voice · Listening'))
    await act(async () => fireEvent.click(muteButton()))
    expect((env.track as unknown as { enabled: boolean }).enabled).toBe(false)
    expect(line()).toHaveTextContent('Live voice · Muted, the session keeps working')
    expect(voice.bridge.stopLive).not.toHaveBeenCalled()
    expect(FakePeer.made[0]!.closed).toBe(false)
    await act(async () => fireEvent.click(mic()))
    await act(async () => fireEvent.click(mic()))
    await waitFor(() => expect(line()).toHaveTextContent('Live voice · Listening'))
    expect(muteButton()).toHaveAttribute('aria-pressed', 'false')
    expect((env.track as unknown as { enabled: boolean }).enabled).toBe(true)
  })

  it('Mute pressed while the engine check is pending: the live voice that comes up is muted', async () => {
    const { voice, env } = setup(replyMode({ provider: 'codex' }))
    const check = deferred<VoiceAvailability>()
    voice.bridge.availability.mockImplementationOnce(() => check.promise)
    await act(async () => fireEvent.click(mic()))
    await act(async () => fireEvent.click(muteButton()))
    expect(muteButton()).toHaveAttribute('aria-pressed', 'true')
    await act(async () => check.resolve({ engine: 'live', reason: null }))
    await waitFor(() => expect(line()).toHaveTextContent('Live voice · Muted, the session keeps working'))
    expect((env.track as unknown as { enabled: boolean }).enabled).toBe(false)
  })

  it('live: muting drops the last heard caption, so it does not show again after unmuting', async () => {
    const { voice } = setup(replyMode({ provider: 'codex' }))
    voice.bridge.availability.mockResolvedValueOnce({ engine: 'live', reason: null })
    await act(async () => fireEvent.click(mic()))
    await waitFor(() => expect(line()).toHaveTextContent('Live voice · Listening'))
    act(() => voice.emit({ kind: 'live.caption', key: 'run:r1', role: 'user', text: 'refactor the parser' }))
    expect(line()).toContainElement(screen.getByText('refactor the parser'))
    await act(async () => fireEvent.click(muteButton()))
    await act(async () => fireEvent.click(muteButton()))
    expect(line()).toHaveTextContent(/^Live voice · Listening$/)
  })

  it('a new-session box says the session is starting while a spoken start goes out', async () => {
    const mode = startMode()
    const start = deferred<void>()
    mode.onStart = vi.fn(() => start.promise)
    const { voice, env } = setup(mode)
    voice.finals.set('u1', 'refactor the parser')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument())
    await act(async () => fireEvent.click(mic()))
    act(() => env.talk(LOUD, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => env.pause())
    await waitFor(() => expect(line()).toHaveTextContent('Starting the session with what you said. Voice picks up there.'))
    await act(async () => start.resolve())
    expect(screen.queryByText(/Starting the session/)).not.toBeInTheDocument()
    // Up recalls typed prompts, never dictation.
    expect(sentPrompts()).toEqual([])
  })
})

describe('the composer mic', () => {
  it('there is no mic without voice', () => {
    render(<SessionComposer mode={replyMode()} />)
    expect(screen.queryByRole('button', { name: /voice/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
  })

  it('reply, turn by turn: the line names the engine; speech is sent through the reply path', async () => {
    const mode = replyMode()
    const { voice, env } = setup(mode)
    // A Claude session: turn by turn, with nothing it fell back from.
    voice.bridge.availability.mockResolvedValueOnce({ engine: 'turns', reason: null })
    voice.finals.set('u1', 'ship the release')
    expect(mic()).toHaveAccessibleName('Start voice')
    await act(async () => fireEvent.click(mic()))
    expect(voice.bridge.availability).toHaveBeenCalledWith(REF)
    expect(mic()).toHaveAccessibleName('End voice')
    expect(line()).toHaveTextContent(/^Turn by turn · Listening$/)
    act(() => env.talk(LOUD, 3))
    expect(line()).toHaveTextContent(/^Turn by turn · Hearing you$/)
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => voice.emit({ kind: 'stt.text', id: 'u1', text: 'ship the' }))
    expect(line()).toContainElement(screen.getByText('ship the'))
    act(() => env.pause())
    await waitFor(() => expect(mode.onReply).toHaveBeenCalledWith('ship the release', []))
    await waitFor(() => expect(line()).toHaveTextContent(/· Listening$/))
    expect(box()).toHaveValue('')
    expect(sentPrompts()).toEqual([])
  })

  it('a spoken reply that cannot go now waits in the box, after what was typed', async () => {
    const mode = replyMode()
    const { voice, env } = setup(mode, { blocked: 'Codex is busy in its app' })
    voice.finals.set('u1', 'and the docs')
    fireEvent.change(box(), { target: { value: 'Fix the tests' } })
    await act(async () => fireEvent.click(mic()))
    act(() => env.talk(LOUD, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => env.pause())
    await waitFor(() => expect(box()).toHaveValue('Fix the tests and the docs'))
    expect(mode.onReply).not.toHaveBeenCalled()
  })

  it('a spoken reply whose send fails waits in the box and the error shows', async () => {
    const mode = replyMode({ onReply: vi.fn(async () => Promise.reject(new Error('The session ended'))) })
    const { voice, env } = setup(mode)
    voice.finals.set('u1', 'try again')
    await act(async () => fireEvent.click(mic()))
    act(() => env.talk(LOUD, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => env.pause())
    await waitFor(() => expect(box()).toHaveValue('try again'))
    expect(screen.getByRole('alert')).toHaveTextContent('The session ended')
  })

  it('after a reply, the next answer is spoken; Stop speaking stops it and voice stays on, then End voice ends it', async () => {
    const mode = replyMode()
    const { voice, env, rerender } = setup({ ...mode, answer: { id: 'a1', text: 'Old.', asked: 'start' } })
    voice.finals.set('u1', 'run the tests')
    await act(async () => fireEvent.click(mic()))
    act(() => env.talk(LOUD, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => env.pause())
    await waitFor(() => expect(mode.onReply).toHaveBeenCalledWith('run the tests', []))
    const answer: VoiceAnswer = { id: 'a2', text: 'All 31 pass. Nothing failed. Coverage is up.', asked: 'run the tests' }
    rerender({ mode: { ...mode, answer } })
    await waitFor(() => expect(env.spoken[0]?.text).toBe(`All 31 pass. Nothing failed. ${REST_ON_SCREEN}`))
    expect(line()).toHaveTextContent('Turn by turn · Speaking')
    // Stop speaking is its own button: End voice keeps its meaning while a reply is spoken.
    expect(mic()).toHaveAccessibleName('End voice')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop speaking' })))
    expect(env.deps.speaker.cancel).toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Stop speaking' })).not.toBeInTheDocument()
    expect(line()).toHaveTextContent('Turn by turn · Listening')
    await act(async () => fireEvent.click(mic()))
    expect(mic()).toHaveAccessibleName('Start voice')
    expect(env.micStop).toHaveBeenCalled()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('a reply whose answer is in before its send returns: that answer is still spoken', async () => {
    let finish!: () => void
    const mode = replyMode({ onReply: vi.fn(() => new Promise<void>((resolve) => (finish = resolve))) })
    const { voice, env, rerender } = setup({ ...mode, answer: { id: 'a1', text: 'Old.', asked: 'start' } })
    voice.finals.set('u1', 'run the tests')
    await act(async () => fireEvent.click(mic()))
    act(() => env.talk(LOUD, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => env.pause())
    await waitFor(() => expect(mode.onReply).toHaveBeenCalledWith('run the tests', []))
    // The answer lands while the send is still out, then the send returns.
    rerender({ mode: { ...mode, answer: { id: 'a2', text: 'All 31 pass.', asked: 'run the tests' } } })
    await act(async () => finish())
    await waitFor(() => expect(env.spoken.map((s) => s.text)).toEqual(['All 31 pass.']))
  })

  it('reply, live: connects, shows captions, and ends in main when pressed again', async () => {
    const mode = replyMode({ provider: 'codex' })
    const { voice, env } = setup(mode)
    voice.bridge.availability.mockResolvedValueOnce({ engine: 'live', reason: null })
    await act(async () => fireEvent.click(mic()))
    await waitFor(() => expect(line()).toHaveTextContent('Live voice · Listening'))
    expect(voice.bridge.startLive).toHaveBeenCalledWith(REF, 'offer-sdp+candidates')
    expect(env.deps.openMic).not.toHaveBeenCalled()
    act(() => voice.emit({ kind: 'live.caption', key: 'run:r1', role: 'assistant', text: 'On it' }))
    expect(line()).toContainElement(screen.getByText('Live voice · Codex'))
    const caption = screen.getByText('On it')
    expect(line()).toContainElement(caption)
    expect(line()).toAppearBefore(box())
    fireEvent.mouseEnter(mic())
    fireEvent.scroll(caption)
    expect(screen.getByRole('tooltip')).toHaveTextContent('End voice')
    fireEvent.scroll(document)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    act(() => voice.emit({ kind: 'live.caption', key: 'run:r1', role: 'user', text: 'list the files' }))
    expect(line()).toContainElement(screen.getByText('Live voice · You'))
    expect(line()).toContainElement(screen.getByText('list the files'))
    expect(line()).not.toHaveTextContent('On it')
    await act(async () => fireEvent.click(mic()))
    expect(voice.bridge.stopLive).toHaveBeenCalledWith(REF)
    expect(FakePeer.made[0]!.closed).toBe(true)
    expect(mic()).toHaveAccessibleName('Start voice')
  })

  it('live that does not start falls back to turn by turn and says why', async () => {
    const { voice, env } = setup(replyMode({ provider: 'codex' }))
    // The check says live; starting finds the session open in the Codex app.
    voice.bridge.availability.mockResolvedValueOnce({ engine: 'live', reason: null })
    voice.bridge.startLive.mockRejectedValueOnce(new Error("Error invoking remote method 'orbit:voice:startLive': Error: The Codex app has this session open"))
    await act(async () => fireEvent.click(mic()))
    await waitFor(() =>
      expect(line()).toHaveTextContent('Turn by turn · Live voice did not start: The Codex app has this session open · Listening'),
    )
    expect(env.deps.openMic).toHaveBeenCalledTimes(1)
    expect(mic()).toHaveAccessibleName('End voice')
  })

  it('live that fails later falls back to turn by turn and says why', async () => {
    const { voice, env } = setup(replyMode({ provider: 'codex' }))
    voice.bridge.availability.mockResolvedValueOnce({ engine: 'live', reason: null })
    await act(async () => fireEvent.click(mic()))
    await waitFor(() => expect(line()).toHaveTextContent('Live voice · Listening'))
    await act(async () => voice.emit({ kind: 'live.state', key: 'run:r1', state: 'error', message: 'The realtime session dropped' }))
    await waitFor(() => expect(line()).toHaveTextContent('Turn by turn · Live voice stopped: The realtime session dropped · Listening'))
    expect(env.deps.openMic).toHaveBeenCalledTimes(1)
  })

  it('live closed by main turns voice off and says so', async () => {
    const { voice } = setup(replyMode({ provider: 'codex' }))
    voice.bridge.availability.mockResolvedValueOnce({ engine: 'live', reason: null })
    await act(async () => fireEvent.click(mic()))
    await waitFor(() => expect(line()).toHaveTextContent('Live voice · Listening'))
    act(() => voice.emit({ kind: 'live.state', key: 'run:r1', state: 'closed', message: 'Live voice moved to another session' }))
    expect(mic()).toHaveAccessibleName('Start voice')
    expect(screen.getByRole('alert')).toHaveTextContent('Live voice ended: Live voice moved to another session')
  })

  it('a mic that does not open leaves voice off with why', async () => {
    const { env } = setup(replyMode())
    env.deps.openMic.mockRejectedValueOnce(new Error('Permission denied'))
    await act(async () => fireEvent.click(mic()))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The microphone did not open: Permission denied'))
    expect(mic()).toHaveAccessibleName('Start voice')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('a composer on its own ends its voice when it unmounts', async () => {
    const { voice, view } = setup(replyMode({ provider: 'codex' }))
    voice.bridge.availability.mockResolvedValueOnce({ engine: 'live', reason: null })
    await act(async () => fireEvent.click(mic()))
    await waitFor(() => expect(line()).toHaveTextContent('Live voice · Listening'))
    view.unmount()
    expect(voice.bridge.stopLive).toHaveBeenCalledWith(REF)
  })

  it('live that fails while its answer is applied falls back once, with the failure as the reason', async () => {
    const { voice, env } = setup(replyMode({ provider: 'codex' }))
    voice.bridge.availability.mockResolvedValueOnce({ engine: 'live', reason: null })
    // Main resolves startLive, then reports the failure before the answer is applied; the closed peer rejects it.
    voice.bridge.startLive.mockImplementationOnce(async () => {
      const peer = FakePeer.made.at(-1)!
      const apply = peer.setRemoteDescription.bind(peer)
      peer.setRemoteDescription = async (d) => {
        voice.emit({ kind: 'live.state', key: 'run:r1', state: 'error', message: 'The realtime session dropped' })
        return apply(d)
      }
      return { sdpAnswer: 'answer-sdp' }
    })
    await act(async () => fireEvent.click(mic()))
    await waitFor(() => expect(line()).toHaveTextContent('Turn by turn · Live voice stopped: The realtime session dropped · Listening'))
    await act(async () => {})
    expect(line()).toHaveTextContent(/^Turn by turn · Live voice stopped: The realtime session dropped · Listening$/)
    expect(env.deps.openMic).toHaveBeenCalledTimes(1)
  })

  it('leaving while the engine check is pending starts nothing afterwards', async () => {
    const { voice, env, view } = setup(replyMode({ provider: 'codex' }))
    const check = deferred<VoiceAvailability>()
    voice.bridge.availability.mockReturnValueOnce(check.promise)
    await act(async () => fireEvent.click(mic()))
    view.unmount()
    await act(async () => check.resolve({ engine: 'turns', reason: null }))
    expect(env.deps.openMic).not.toHaveBeenCalled()
  })

  it('leaving while the engine check is pending starts no live voice afterwards', async () => {
    const { voice, env, view } = setup(replyMode({ provider: 'codex' }))
    const check = deferred<VoiceAvailability>()
    voice.bridge.availability.mockReturnValueOnce(check.promise)
    await act(async () => fireEvent.click(mic()))
    view.unmount()
    await act(async () => check.resolve({ engine: 'live', reason: null }))
    expect(env.deps.getUserMedia).not.toHaveBeenCalled()
    expect(voice.bridge.startLive).not.toHaveBeenCalled()
    expect(env.deps.openMic).not.toHaveBeenCalled()
  })

  it('leaving while live voice is starting falls back to nothing when that start then fails', async () => {
    const { voice, env, view } = setup(replyMode({ provider: 'codex' }))
    voice.bridge.availability.mockResolvedValueOnce({ engine: 'live', reason: null })
    const media = deferred<MediaStream>()
    env.deps.getUserMedia.mockReturnValueOnce(media.promise)
    await act(async () => fireEvent.click(mic()))
    expect(env.deps.getUserMedia).toHaveBeenCalledTimes(1)
    view.unmount()
    await act(async () => media.reject(new Error('Permission denied')))
    expect(env.deps.openMic).not.toHaveBeenCalled()
  })

  it('pressed again while the engine check is pending: voice stays off', async () => {
    const { voice, env } = setup(replyMode())
    const check = deferred<VoiceAvailability>()
    voice.bridge.availability.mockReturnValueOnce(check.promise)
    await act(async () => fireEvent.click(mic()))
    expect(mic()).toHaveAccessibleName('End voice')
    expect(line()).toHaveTextContent(/^Voice · Starting$/)
    await act(async () => fireEvent.click(mic()))
    expect(mic()).toHaveAccessibleName('Start voice')
    await act(async () => check.resolve({ engine: 'turns', reason: null }))
    expect(mic()).toHaveAccessibleName('Start voice')
    expect(env.deps.openMic).not.toHaveBeenCalled()
  })

  it('an engine check that fails goes turn by turn and says so', async () => {
    const { voice } = setup(replyMode({ provider: 'codex' }))
    voice.bridge.availability.mockRejectedValueOnce(new Error('Codex is not responding'))
    await act(async () => fireEvent.click(mic()))
    await waitFor(() =>
      expect(line()).toHaveTextContent(/^Turn by turn · Live voice could not be checked: Codex is not responding · Listening$/),
    )
  })

  it('main’s reason for not going live shows on the line until voice ends', async () => {
    const { voice } = setup(replyMode({ provider: 'codex' }))
    voice.bridge.availability.mockResolvedValueOnce({ engine: 'turns', reason: 'The Codex app has this session open' })
    await act(async () => fireEvent.click(mic()))
    await waitFor(() => expect(line()).toHaveTextContent(/^Turn by turn · The Codex app has this session open · Listening$/))
    await act(async () => fireEvent.click(mic()))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    // The next start (live this time, which sets no reason of its own) does not show the last one's.
    voice.bridge.availability.mockResolvedValueOnce({ engine: 'live', reason: null })
    await act(async () => fireEvent.click(mic()))
    await waitFor(() => expect(line()).toHaveTextContent(/^Live voice · Listening$/))
  })

  it('start: what is said starts the session after anything typed, opens its thread and hands voice on', async () => {
    const mode = startMode()
    const { voice, env } = setup(mode)
    voice.finals.set('u1', 'draft the release notes')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument())
    fireEvent.change(box(), { target: { value: 'In the harbor repo,' } })
    await act(async () => fireEvent.click(mic()))
    // No session yet, so nothing to check for live voice.
    expect(voice.bridge.availability).not.toHaveBeenCalled()
    expect(line()).toHaveTextContent('Voice · Listening')
    act(() => env.talk(LOUD, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => env.pause())
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledTimes(1))
    const [input, voiceStart] = vi.mocked(mode.onStart).mock.calls[0]!
    expect(input).toMatchObject({ text: 'In the harbor repo, draft the release notes', folder: '/Users/me/work/harbor' })
    // Started by voice: its thread opens and voice carries on there from the words it started with.
    expect(voiceStart).toEqual({ said: 'In the harbor repo, draft the release notes' })
    await waitFor(() => expect(box()).toHaveValue(''))
    // The box's mic closed as the start went out: the new thread's voice takes over.
    expect(env.micStop).toHaveBeenCalledTimes(1)
    expect(mic()).toHaveAccessibleName('Start voice')
  })

  it('start: a start that fails keeps the words in the box', async () => {
    const mode = { ...startMode(), onStart: vi.fn(async () => Promise.reject(new Error('Codex is not signed in'))) }
    const { voice, env } = setup(mode)
    voice.finals.set('u1', 'draft the release notes')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument())
    await act(async () => fireEvent.click(mic()))
    act(() => env.talk(LOUD, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => env.pause())
    await waitFor(() => expect(box()).toHaveValue('draft the release notes'))
    expect(screen.getByRole('alert')).toHaveTextContent('Codex is not signed in')
    // The mic closed as the start went out and listens again now that it failed.
    await waitFor(() => expect(mic()).toHaveAccessibleName('End voice'))
    expect(env.micStop).toHaveBeenCalledTimes(1)
    expect(env.deps.openMic).toHaveBeenCalledTimes(2)
  })

  it('start: with no folder to start in, the words wait in the box', async () => {
    // Only a new session under a card can lack a folder: its top session names none and nothing is recent.
    const parent: SessionRef = { type: 'run', id: 'top' }
    const defaults = { parent, provider: 'claude' as const, model: 'claude-opus-5-5', fast: false, effort: null, folder: null, extraFolders: [], forkBlocked: { claude: null, codex: null, gemini: null, copilot: 'Copilot sessions do not support forks', dot: null }, live: false }
    const mode = { ...startMode(), folders: vi.fn(async () => []), child: { defaults, onCancel: vi.fn() } }
    const { voice, env } = setup(mode)
    voice.finals.set('u1', 'draft the release notes')
    await waitFor(() => expect(screen.getByText('Choose a folder to start in')).toBeInTheDocument())
    await act(async () => fireEvent.click(mic()))
    act(() => env.talk(LOUD, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => env.pause())
    await waitFor(() => expect(box()).toHaveValue('draft the release notes'))
    expect(mode.onStart).not.toHaveBeenCalled()
  })

  it('start: a typed Send starts as before, not by voice, leaving opening to Settings', async () => {
    const mode = startMode()
    setup(mode)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument())
    fireEvent.change(box(), { target: { value: 'draft the release notes' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled())
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })))
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledTimes(1))
    expect(vi.mocked(mode.onStart).mock.calls[0]).toHaveLength(1)
  })
})

describe('session voice answers', () => {
  it('speaks only its own session’s answer: another session’s answer to the same words is not spoken', async () => {
    const voice = fakeVoiceBridge()
    const env = fakeDeps()
    const settings = memorySettings()
    const hook = renderHook(
      ({ answer }: { answer: SessionAnswer | null }) =>
        useComposerVoice({ bridge: { voice: voice.bridge, settings }, session: REF, answer, onFinal: vi.fn() }),
      { wrapper: withDeps(env.deps), initialProps: { answer: { key: 'run:r1', latest: null } as SessionAnswer | null } },
    )
    await act(() => hook.result.current.start())
    expect(env.deps.openMic).toHaveBeenCalledTimes(1)
    act(() => hook.result.current.expectAnswer({ text: 'run the tests', showing: null }))
    // Another session was asked the same words and finished first: its answer is not this session's.
    hook.rerender({ answer: { key: 'run:r2', latest: { id: 'b1', text: 'Other session: all green.', asked: 'run the tests' } } })
    await act(async () => {})
    expect(env.spoken).toEqual([])
    // This session's own answer to them is spoken.
    hook.rerender({ answer: { key: 'run:r1', latest: { id: 'a1', text: 'All 31 pass.', asked: 'run the tests' } } })
    await waitFor(() => expect(env.spoken.map((s) => s.text)).toEqual(['All 31 pass.']))
  })
})
