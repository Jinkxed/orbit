import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EVENTS_CHANNEL, ICE_WAIT_MS, iceGathered, LiveVoice } from '../../src/renderer/voice/liveVoice'
import type { LiveState } from '../../src/renderer/voice/liveVoice'
import { MIC_CONSTRAINTS } from '../../src/renderer/voice/deps'
import type { SessionRef } from '../../src/shared/thread'
import { FakePeer, fakeDeps, fakeVoiceBridge } from './voiceFakes'

const REF: SessionRef = { type: 'run', id: 'r1' }

function setup() {
  const voice = fakeVoiceBridge()
  const env = fakeDeps()
  const onFail = vi.fn()
  const onClosed = vi.fn()
  const states: LiveState[] = []
  const live = new LiveVoice(voice.bridge, env.deps, REF, () => false, { onState: (s) => states.push(s), onFail, onClosed })
  const peer = () => FakePeer.made.at(-1)!
  return { voice, env, onFail, onClosed, live, peer, state: () => states.at(-1) ?? live.state }
}

beforeEach(() => {
  FakePeer.made = []
})

describe('LiveVoice', () => {
  it('sends the offer with the mic as a sendrecv transceiver and the oai-events channel, then applies the answer', async () => {
    const { voice, env, live, peer, state } = setup()
    expect(live.state.connected).toBe(false)
    await live.start()
    expect(env.deps.getUserMedia).toHaveBeenCalledWith(MIC_CONSTRAINTS)
    expect(MIC_CONSTRAINTS.audio).toEqual({ echoCancellation: true, noiseSuppression: true, autoGainControl: true })
    expect(peer().transceivers).toEqual([{ track: env.track, init: { direction: 'sendrecv', streams: [env.stream] } }])
    expect(peer().channels.map((c) => c.label)).toEqual([EVENTS_CHANNEL])
    expect(EVENTS_CHANNEL).toBe('oai-events')
    // The offer goes after ICE gathering, with its candidates.
    expect(voice.bridge.startLive).toHaveBeenCalledWith(REF, 'offer-sdp+candidates')
    expect(peer().remote).toEqual({ type: 'answer', sdp: 'answer-sdp' })
    // Connected once, when the answer is applied.
    expect(state()).toMatchObject({ connected: true, caption: null })
  })

  it('plays the voice when its track arrives', async () => {
    const { env, live, peer, state } = setup()
    await live.start()
    const remote = { id: 'remote' }
    peer().track(remote)
    expect(env.deps.playStream).toHaveBeenCalledWith(remote, expect.any(Function))
    // Audio that cannot play says so.
    env.deps.playStream.mock.calls[0]![1]('Could not play the voice: blocked')
    expect(state().error).toBe('Could not play the voice: blocked')
  })

  it('shows captions and state for this session only', async () => {
    const { voice, live, state } = setup()
    await live.start()
    voice.emit({ kind: 'live.caption', key: 'run:other', role: 'assistant', text: 'Not mine' })
    expect(state().caption).toBeNull()
    voice.emit({ kind: 'live.caption', key: 'run:r1', role: 'assistant', text: 'On it' })
    expect(state().caption).toEqual({ role: 'assistant', text: 'On it' })
    voice.emit({ kind: 'live.caption', key: 'run:r1', role: 'user', text: 'list the files' })
    expect(state().caption).toEqual({ role: 'user', text: 'list the files' })
  })

  it('a rejected start rejects with the reason and tears down', async () => {
    const { voice, env, live, peer } = setup()
    voice.bridge.startLive.mockRejectedValueOnce(
      new Error("Error invoking remote method 'orbit:voice:startLive': Error: The Codex app has this session open"),
    )
    await expect(live.start()).rejects.toThrow(/^The Codex app has this session open$/)
    expect(peer().closed).toBe(true)
    expect(env.track.stop).toHaveBeenCalled()
    expect(peer().channels[0]!.close).toHaveBeenCalled()
    expect(voice.listening()).toBe(0)
    // Main never started it, but it was asked to: it is told to stop.
    expect(voice.bridge.stopLive).toHaveBeenCalledWith(REF)
  })

  it('a live.state error after starting reports the reason, stops in main and tears down', async () => {
    const { voice, env, live, peer, onFail } = setup()
    await live.start()
    voice.emit({ kind: 'live.state', key: 'run:r1', state: 'error', message: 'realtime conversation ended' })
    expect(onFail).toHaveBeenCalledWith('realtime conversation ended')
    expect(voice.bridge.stopLive).toHaveBeenCalledWith(REF)
    expect(peer().closed).toBe(true)
    expect(env.track.stop).toHaveBeenCalled()
    expect(voice.listening()).toBe(0)
  })

  it('a failed connection reports the reason, stops in main and tears down', async () => {
    const { voice, env, live, peer, onFail } = setup()
    await live.start()
    peer().track({})
    peer().fail()
    expect(onFail).toHaveBeenCalledWith('The voice connection failed')
    expect(voice.bridge.stopLive).toHaveBeenCalledWith(REF)
    expect(peer().closed).toBe(true)
    expect(peer().channels[0]!.close).toHaveBeenCalled()
    expect(env.track.stop).toHaveBeenCalled()
    expect(env.audioStops[0]).toHaveBeenCalled()
    expect(voice.listening()).toBe(0)
    // Only once, however often it is told.
    peer().fail()
    expect(onFail).toHaveBeenCalledTimes(1)
  })

  it('closed by main: reported with its reason, and main is not asked to stop again', async () => {
    const { voice, live, onClosed, peer } = setup()
    await live.start()
    voice.emit({ kind: 'live.state', key: 'run:r1', state: 'closed', message: 'Live voice moved to another session' })
    expect(onClosed).toHaveBeenCalledWith('Live voice moved to another session')
    expect(voice.bridge.stopLive).not.toHaveBeenCalled()
    expect(peer().closed).toBe(true)
  })

  it('stop ends it in main, closes the peer, stops the mic and the audio', async () => {
    const { voice, env, live, peer, onClosed, onFail } = setup()
    await live.start()
    peer().track({})
    live.stop()
    expect(voice.bridge.stopLive).toHaveBeenCalledWith(REF)
    expect(peer().closed).toBe(true)
    expect(peer().channels[0]!.close).toHaveBeenCalled()
    expect(env.track.stop).toHaveBeenCalled()
    expect(env.audioStops[0]).toHaveBeenCalled()
    expect(voice.listening()).toBe(0)
    // Its own stop is not news to report.
    expect(onClosed).not.toHaveBeenCalled()
    expect(onFail).not.toHaveBeenCalled()
  })

  it('stopped while main is starting it: main is told to stop and the answer is not applied', async () => {
    let answer!: (v: { sdpAnswer: string }) => void
    const { voice, live, peer, state } = setup()
    voice.bridge.startLive.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    const started = live.start()
    await vi.waitFor(() => expect(voice.bridge.startLive).toHaveBeenCalled())
    live.stop()
    expect(voice.bridge.stopLive).toHaveBeenCalledWith(REF)
    answer({ sdpAnswer: 'late' })
    await started
    expect(peer().remote).toBeNull()
    expect(state().connected).toBe(false)
  })
})

describe('iceGathered', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('goes with the candidates it has after the cap when gathering never completes', async () => {
    vi.useFakeTimers()
    const peer = new FakePeer()
    let done = false
    void iceGathered(peer as unknown as RTCPeerConnection, ICE_WAIT_MS).then(() => (done = true))
    await vi.advanceTimersByTimeAsync(ICE_WAIT_MS - 1)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
    expect(ICE_WAIT_MS).toBe(2000)
  })

  it('resolves as soon as gathering completes', async () => {
    const peer = new FakePeer()
    const gathered = iceGathered(peer as unknown as RTCPeerConnection, 60_000)
    peer.iceGatheringState = 'complete'
    peer.dispatchEvent(new Event('icegatheringstatechange'))
    await expect(gathered).resolves.toBeUndefined()
  })
})
