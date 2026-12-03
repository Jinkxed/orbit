import { errorMessage } from '../../shared/errors'
import { sessionKey } from '../../shared/thread'
import type { SessionRef } from '../../shared/thread'
import type { VoiceBridge, VoiceEvent } from '../../shared/voice'
import { MIC_CONSTRAINTS } from './deps'
import type { VoiceDeps } from './deps'

/** The longest the offer waits for ICE gathering before it goes with the candidates it has. */
export const ICE_WAIT_MS = 2000

/** The data channel Codex realtime reads its events on. */
export const EVENTS_CHANNEL = 'oai-events'

/** What live voice is doing, for the line under the composer. */
export interface LiveState {
  connected: boolean
  /** The latest transcript line: Chad's words or the voice's. */
  caption: { role: 'user' | 'assistant'; text: string } | null
  /** A problem that does not end voice, such as the reply audio not playing. */
  error: string | null
}

export interface LiveCallbacks {
  onState(state: LiveState): void
  /** Live voice failed after it started (main reported an error, or the connection failed): fall back, with why. */
  onFail(reason: string): void
  /** Main closed it (another session went live, or the peer dropped); `reason` is null when Orbit asked. */
  onClosed(reason: string | null): void
}

/**
 * Live voice on a Codex session, without React: the mic (echo cancellation and noise suppression on) as a sendrecv
 * audio transceiver and an `oai-events` data channel on a peer connection; the offer, once ICE gathering completes
 * (or after ICE_WAIT_MS), goes to main, which starts Codex realtime and returns the answer; the voice's audio plays as
 * it arrives. Captions and state come as events for this session's key. `stop` ends it in main too.
 */
export class LiveVoice {
  private readonly key: string
  private off: (() => void) | null = null
  private stream: MediaStream | null = null
  private pc: RTCPeerConnection | null = null
  private stopAudio: (() => void) | null = null
  /** Main was asked to start, so ending must ask it to stop. */
  private requested = false
  private ended = false
  private current: LiveState = { connected: false, caption: null, error: null }
  /** The mic track is off: Codex hears nothing, and the voice still talks. */
  private muted = false

  constructor(
    private readonly voice: VoiceBridge,
    private readonly deps: VoiceDeps,
    private readonly ref: SessionRef,
    /** Whether it starts muted. */
    startMuted: () => boolean,
    private readonly cb: LiveCallbacks,
  ) {
    this.key = sessionKey(ref)
    this.muted = startMuted()
  }

  get state(): LiveState {
    return this.current
  }

  /**
   * Connects; rejects with why it could not start, after tearing down. Once it has ended (stopped, closed by main, or
   * failed with onFail told why), what it was waiting on no longer matters: it resolves instead.
   */
  async start(): Promise<void> {
    this.off = this.voice.onEvent((e) => this.onEvent(e))
    try {
      const stream = await this.deps.getUserMedia(MIC_CONSTRAINTS)
      this.stream = stream
      if (this.ended) return this.teardown()
      const track = stream.getAudioTracks()[0]
      if (!track) throw new Error('No microphone is available')
      track.enabled = !this.muted
      const pc = this.deps.createPeer()
      this.pc = pc
      pc.addTransceiver(track, { direction: 'sendrecv', streams: [stream] })
      // Closing the peer closes the channel too.
      pc.createDataChannel(EVENTS_CHANNEL)
      pc.ontrack = (e) => {
        this.stopAudio?.()
        this.stopAudio = this.deps.playStream(e.streams[0] ?? new MediaStream([e.track]), (message) => this.set({ error: message }))
      }
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') this.fail('The voice connection failed')
      }
      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      await iceGathered(pc, ICE_WAIT_MS)
      if (this.ended) return
      this.requested = true
      const { sdpAnswer } = await this.voice.startLive(this.ref, pc.localDescription?.sdp ?? offer.sdp ?? '')
      if (this.ended) return
      await pc.setRemoteDescription({ type: 'answer', sdp: sdpAnswer })
      // Started: main resolved startLive, and the answer is applied.
      this.set({ connected: true })
    } catch (err) {
      if (this.ended) return
      const reason = errorMessage(err)
      this.stop()
      throw new Error(reason)
    }
  }

  private onEvent(e: VoiceEvent): void {
    if (this.ended || !('key' in e) || e.key !== this.key) return
    if (e.kind === 'live.caption') return this.set({ caption: { role: e.role, text: e.text } })
    if (e.state === 'error') return this.fail(e.message ?? 'Live voice failed')
    // Closed in main: nothing to stop there.
    this.requested = false
    this.stop()
    this.cb.onClosed(e.message)
  }

  private fail(reason: string): void {
    if (this.ended) return
    this.stop()
    this.cb.onFail(reason)
  }

  /**
   * Mutes or unmutes the mic: its track stops or resumes sending, and the connection stays up. Muting drops Chad's last
   * caption, so it does not show again as heard after unmuting.
   */
  setMuted(muted: boolean): void {
    if (this.ended) return
    this.muted = muted
    for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = !muted
    if (muted && this.current.caption?.role === 'user') this.set({ caption: null })
  }

  /** Ends live voice, here and in main. */
  stop(): void {
    if (this.ended) return
    this.ended = true
    this.teardown()
    if (this.requested) void this.voice.stopLive(this.ref).catch(() => {})
  }

  private teardown(): void {
    this.off?.()
    this.off = null
    if (this.pc) {
      this.pc.ontrack = null
      this.pc.onconnectionstatechange = null
      this.pc.close()
    }
    this.pc = null
    for (const track of this.stream?.getTracks() ?? []) track.stop()
    this.stream = null
    this.stopAudio?.()
    this.stopAudio = null
  }

  private set(patch: Partial<LiveState>): void {
    this.current = { ...this.current, ...patch }
    if (!this.ended) this.cb.onState(this.current)
  }
}

/** Resolves once the peer's ICE gathering is complete, or after `ms`, whichever is first. */
export function iceGathered(pc: RTCPeerConnection, ms: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      pc.removeEventListener('icegatheringstatechange', check)
      resolve()
    }
    const check = () => {
      if (pc.iceGatheringState === 'complete') done()
    }
    const timer = setTimeout(done, ms)
    pc.addEventListener('icegatheringstatechange', check)
  })
}
