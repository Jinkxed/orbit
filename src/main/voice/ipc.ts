import { sendToTrustedRenderers, trustedHandle, trustedOn } from '../trustedIpc'
import type { VoiceEvent } from '../../shared/voice'
import { parseSessionRef } from '../sessions'
import { QUITTING } from '../supervisor'
import type { CodexLiveVoice } from './live'
import type { DeviceSpeech } from './speech'

const VOICE_CHANNEL = 'orbit:voice'

/** Sends a voice event to every window. */
export function sendVoice(event: VoiceEvent): void {
  sendToTrustedRenderers(VOICE_CHANNEL, event)
}

/** Registers the orbit:voice:* handlers; every invoke waits for `ready` like the rest of IPC. */
export function registerVoiceIpc(
  live: Pick<CodexLiveVoice, 'availability' | 'voices' | 'start' | 'stop'>,
  speech: Pick<DeviceSpeech, 'start' | 'audio' | 'finish' | 'cancel'>,
  ready: Promise<unknown>,
  quitting = () => false,
): void {
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) =>
    trustedHandle(channel, (_event, ...args: unknown[]) => fn(...args), ready)
  handle('orbit:voice:availability', (ref) => live.availability(parseSessionRef(ref)))
  handle('orbit:voice:liveVoices', () => live.voices())
  handle('orbit:voice:startLive', (ref, sdp) => {
    if (quitting()) throw new Error(QUITTING)
    if (typeof sdp !== 'string' || !sdp) throw new Error('Invalid offer')
    return live.start(parseSessionRef(ref), sdp)
  })
  handle('orbit:voice:stopLive', (ref) => live.stop(parseSessionRef(ref)))
  handle('orbit:voice:sttStart', () => {
    if (quitting()) throw new Error(QUITTING)
    return speech.start()
  })
  handle('orbit:voice:sttFinish', (id) => speech.finish(utteranceId(id)))
  trustedOn('orbit:voice:sttAudio', (_e, id: unknown, pcm: unknown) => {
    if (typeof id !== 'string' || !(pcm instanceof Uint8Array)) return
    speech.audio(id, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength))
  })
  trustedOn('orbit:voice:sttCancel', (_e, id: unknown) => {
    if (typeof id === 'string') speech.cancel(id)
  })
}

function utteranceId(v: unknown): string {
  if (typeof v !== 'string' || !v) throw new Error('Invalid utterance')
  return v
}
