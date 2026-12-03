import { createContext, useContext } from 'react'
import { errorMessage } from '../../shared/errors'
import { STT_SAMPLE_RATE } from '../../shared/voice'
import workletUrl from './pcm.worklet.ts?worker&url'
import { PCM_PROCESSOR } from './pcm'
import type { PcmChunk, PcmOptions } from './pcm'

/** The mic as voice asks for it: the browser's echo cancellation, noise suppression and gain control on. */
export const MIC_CONSTRAINTS: MediaStreamConstraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
}

/** How much audio each chunk for transcription holds. */
const CHUNK_MS = 100

/** An open mic streaming chunks for transcription. */
export interface Mic {
  stop(): void
}

/** A Mac voice speechSynthesis offers. */
export interface SpeechVoice {
  voiceURI: string
  name: string
  lang: string
}

/** Orbit's own speech: one utterance at a time with a chosen voice (null: the system default). */
export interface Speaker {
  /** Speaks, replacing anything being spoken; `onEnd` runs once when it ends, is cancelled or fails. */
  speak(text: string, voiceURI: string | null, onEnd: () => void): void
  cancel(): void
  /** The voices available now; they load after start, so also listen for changes. */
  voices(): SpeechVoice[]
  onVoicesChanged(cb: () => void): () => void
}

/** What voice needs from the browser, so its logic runs on fakes in tests. */
export interface VoiceDeps {
  /** Opens the mic and streams it as PCM chunks for transcription. */
  openMic(onChunk: (chunk: PcmChunk) => void): Promise<Mic>
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>
  createPeer(): RTCPeerConnection
  /** Plays a remote stream; returns how to stop it. `onError` says why it could not play. */
  playStream(stream: MediaStream, onError: (message: string) => void): () => void
  speaker: Speaker
}

/**
 * The mic through the PCM worklet: the stream into an AudioWorkletNode whose chunks come back on its port. The node
 * feeds a muted gain into the destination so the graph pulls it.
 */
async function openMic(onChunk: (chunk: PcmChunk) => void): Promise<Mic> {
  const stream = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS)
  const ctx = new AudioContext()
  try {
    await ctx.audioWorklet.addModule(workletUrl)
    const source = ctx.createMediaStreamSource(stream)
    const processorOptions: PcmOptions = { outRate: STT_SAMPLE_RATE, chunkMs: CHUNK_MS }
    const node = new AudioWorkletNode(ctx, PCM_PROCESSOR, { numberOfInputs: 1, numberOfOutputs: 1, processorOptions })
    const mute = ctx.createGain()
    mute.gain.value = 0
    node.port.onmessage = (e: MessageEvent<PcmChunk>) => onChunk(e.data)
    source.connect(node)
    node.connect(mute)
    mute.connect(ctx.destination)
    if (ctx.state === 'suspended') await ctx.resume()
    return {
      stop() {
        node.port.onmessage = null
        source.disconnect()
        node.disconnect()
        for (const track of stream.getTracks()) track.stop()
        void ctx.close()
      },
    }
  } catch (err) {
    for (const track of stream.getTracks()) track.stop()
    void ctx.close()
    throw err
  }
}

const browserSpeaker: Speaker = {
  speak(text, voiceURI, onEnd) {
    const synth = window.speechSynthesis
    synth.cancel()
    const utterance = new SpeechSynthesisUtterance(text)
    const voice = voiceURI ? synth.getVoices().find((v) => v.voiceURI === voiceURI) : undefined
    if (voice) {
      utterance.voice = voice
      utterance.lang = voice.lang
    }
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      onEnd()
    }
    utterance.onend = end
    utterance.onerror = end
    synth.speak(utterance)
  },
  cancel: () => window.speechSynthesis.cancel(),
  // Electron always has speechSynthesis; a page without it (jsdom) lists no voices.
  voices: () => (window.speechSynthesis?.getVoices() ?? []).map(({ voiceURI, name, lang }) => ({ voiceURI, name, lang })),
  onVoicesChanged(cb) {
    if (!window.speechSynthesis) return () => {}
    window.speechSynthesis.addEventListener('voiceschanged', cb)
    return () => window.speechSynthesis.removeEventListener('voiceschanged', cb)
  },
}

export const browserDeps: VoiceDeps = {
  openMic,
  getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
  createPeer: () => new RTCPeerConnection(),
  playStream(stream, onError) {
    const audio = new Audio()
    audio.autoplay = true
    audio.srcObject = stream
    audio.play().catch((err: unknown) => onError(`Could not play the voice: ${errorMessage(err)}`))
    return () => {
      audio.pause()
      audio.srcObject = null
    }
  },
  speaker: browserSpeaker,
}

const VoiceDepsContext = createContext<VoiceDeps>(browserDeps)

/** Tests provide fakes; the app uses the browser's. */
export const VoiceDepsProvider = VoiceDepsContext.Provider
export const useVoiceDeps = (): VoiceDeps => useContext(VoiceDepsContext)
