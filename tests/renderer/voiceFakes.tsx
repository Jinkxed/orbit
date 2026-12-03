export { deferred } from '../deferred'
import type { ReactNode } from 'react'
import { vi } from 'vitest'
import type { SessionRef } from '../../src/shared/thread'
import type { VoiceAvailability, VoiceBridge, VoiceEvent } from '../../src/shared/voice'
import { VoiceDepsProvider } from '../../src/renderer/voice/deps'
import type { SpeechVoice, VoiceDeps } from '../../src/renderer/voice/deps'
import type { PcmChunk } from '../../src/renderer/voice/pcm'
import { VAD_DEFAULTS } from '../../src/renderer/voice/vad'

/** 100 ms of 16 kHz Int16 PCM. */
export const CHUNK_BYTES = 3200
/** 100 ms chunks of quiet that end an utterance. */
const CHUNKS_TO_END = Math.ceil(VAD_DEFAULTS.endMs / 100)

/** A voice bridge that records calls; `finals` holds each utterance's final text, `emit` sends main's events. */
export function fakeVoiceBridge() {
  const listeners = new Set<(e: VoiceEvent) => void>()
  const finals = new Map<string, string>()
  let next = 0
  const bridge = {
    availability: vi.fn(async (_ref: SessionRef): Promise<VoiceAvailability> => ({ engine: 'turns', reason: null })),
    liveVoices: vi.fn(async (): Promise<string[] | null> => null),
    startLive: vi.fn(async () => ({ sdpAnswer: 'answer-sdp' })),
    stopLive: vi.fn(async () => {}),
    sttStart: vi.fn(async () => `u${++next}`),
    sttAudio: vi.fn((_id: string, _pcm: ArrayBuffer) => {}),
    sttFinish: vi.fn(async (id: string) => finals.get(id) ?? ''),
    sttCancel: vi.fn((_id: string) => {}),
    onEvent: vi.fn((cb: (e: VoiceEvent) => void) => {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    }),
  } satisfies VoiceBridge
  return {
    bridge,
    finals,
    listening: () => listeners.size,
    emit: (e: VoiceEvent) => {
      for (const cb of [...listeners]) cb(e)
    },
  }
}

/** A fake peer connection: the offer is 'offer-sdp', ICE gathering completes as the local description is set. */
export class FakePeer extends EventTarget {
  static made: FakePeer[] = []
  iceGatheringState: RTCIceGatheringState = 'new'
  connectionState: RTCPeerConnectionState = 'new'
  localDescription: { type: string; sdp: string } | null = null
  remote: RTCSessionDescriptionInit | null = null
  ontrack: ((e: RTCTrackEvent) => void) | null = null
  onconnectionstatechange: (() => void) | null = null
  closed = false
  transceivers: { track: unknown; init: RTCRtpTransceiverInit | undefined }[] = []
  channels: { label: string; close: ReturnType<typeof vi.fn> }[] = []
  /** False keeps ICE gathering going forever (the offer waits out the cap). */
  completesIce = true

  constructor() {
    super()
    FakePeer.made.push(this)
  }
  addTransceiver(track: unknown, init?: RTCRtpTransceiverInit) {
    this.transceivers.push({ track, init })
  }
  createDataChannel(label: string) {
    const channel = { label, close: vi.fn() }
    this.channels.push(channel)
    return channel
  }
  async createOffer() {
    return { type: 'offer' as const, sdp: 'offer-sdp' }
  }
  async setLocalDescription(d: { type: string; sdp: string }) {
    this.localDescription = { type: d.type, sdp: `${d.sdp}+candidates` }
    if (!this.completesIce) return
    queueMicrotask(() => {
      this.iceGatheringState = 'complete'
      this.dispatchEvent(new Event('icegatheringstatechange'))
    })
  }
  /** A closed peer rejects the answer, as a real one does. */
  async setRemoteDescription(d: RTCSessionDescriptionInit) {
    if (this.closed) throw new DOMException('The peer connection is closed', 'InvalidStateError')
    this.remote = d
  }
  /** Closing the peer closes its data channels, as a real one does. */
  close() {
    this.closed = true
    for (const channel of this.channels) channel.close()
  }
  /** The remote side sends its audio. */
  track(stream: unknown) {
    this.ontrack?.({ streams: [stream], track: {} } as unknown as RTCTrackEvent)
  }
  fail() {
    this.connectionState = 'failed'
    this.onconnectionstatechange?.()
  }
}

export function fakeTrack() {
  return { kind: 'audio', stop: vi.fn() }
}

/** Browser fakes for voice: a mic Chad "talks" into by level, a speaker, a peer, a media stream. */
export function fakeDeps(voices: SpeechVoice[] = []) {
  let onChunk: ((c: PcmChunk) => void) | null = null
  const micStop = vi.fn()
  const track = fakeTrack()
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream
  const spoken: { text: string; voiceURI: string | null; end: () => void }[] = []
  const voicesChanged = new Set<() => void>()
  const audioStops: ReturnType<typeof vi.fn>[] = []
  /** Every chunk the mic sent, in order. */
  const chunks: PcmChunk[] = []
  const send = (rms: number) => {
    const chunk = { pcm: new ArrayBuffer(CHUNK_BYTES), rms }
    chunks.push(chunk)
    onChunk?.(chunk)
  }
  let voiceList = voices
  const deps = {
    openMic: vi.fn(async (cb: (c: PcmChunk) => void) => {
      onChunk = cb
      return { stop: micStop }
    }),
    getUserMedia: vi.fn(async () => stream),
    createPeer: vi.fn(() => new FakePeer() as unknown as RTCPeerConnection),
    playStream: vi.fn((_s: MediaStream, _onError: (m: string) => void) => {
      const stop = vi.fn()
      audioStops.push(stop)
      return stop
    }),
    speaker: {
      speak: vi.fn((text: string, voiceURI: string | null, end: () => void) => void spoken.push({ text, voiceURI, end })),
      cancel: vi.fn(),
      voices: () => voiceList,
      onVoicesChanged: (cb: () => void) => {
        voicesChanged.add(cb)
        return () => void voicesChanged.delete(cb)
      },
    },
  } satisfies VoiceDeps
  return {
    deps,
    micStop,
    track,
    stream,
    spoken,
    audioStops,
    chunks,
    /** `n` chunks of 100 ms at level `rms`. */
    talk(rms: number, n: number) {
      for (let i = 0; i < n; i++) send(rms)
    },
    /** A pause mid-thought: quiet just short of what ends an utterance. */
    breathe() {
      for (let i = 0; i < CHUNKS_TO_END - 1; i++) send(0)
    },
    /** Done talking: enough quiet to end an utterance (VAD_DEFAULTS.endMs). */
    pause() {
      for (let i = 0; i < CHUNKS_TO_END; i++) send(0)
    },
    setVoices(next: SpeechVoice[]) {
      voiceList = next
      for (const cb of voicesChanged) cb()
    },
  }
}

/** A wrapper that provides these voice deps to what it renders. */
export function withDeps(deps: VoiceDeps) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <VoiceDepsProvider value={deps}>{children}</VoiceDepsProvider>
  }
}
