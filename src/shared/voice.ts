import type { SessionRef } from './thread'

/**
 * Which engine a session gets: a live WebRTC conversation (Codex realtime) or turn by turn on the Mac's own speech.
 * `reason` says why a session that could be live is not, for the line under the composer; null when there is nothing it
 * fell back from.
 */
export interface VoiceAvailability {
  engine: 'live' | 'turns'
  reason: string | null
}

/** How the live voice talks: short confirmations, or saying what Codex does as it goes. */
export const LIVE_VOICE_STYLES = ['brief', 'detailed'] as const
export type LiveVoiceStyle = (typeof LIVE_VOICE_STYLES)[number]
export const DEFAULT_LIVE_VOICE_STYLE: LiveVoiceStyle = 'brief'
/** A stored style, or the default when it is missing or no longer one of the styles. */
export const liveVoiceStyle = (stored: unknown): LiveVoiceStyle =>
  LIVE_VOICE_STYLES.includes(stored as LiveVoiceStyle) ? (stored as LiveVoiceStyle) : DEFAULT_LIVE_VOICE_STYLE

/** Settings keys. */
export const VOICE_LIVE_KEY = 'voice.live.voice'
export const VOICE_STYLE_KEY = 'voice.live.style'
/** A `SpeechSynthesisVoice.voiceURI`; absent means the system default voice. */
export const VOICE_SPEAK_KEY = 'voice.speak.voice'

/** The sample rate and format the renderer streams to on-device transcription: 16 kHz mono, signed 16-bit little endian. */
export const STT_SAMPLE_RATE = 16_000

/** What main tells the renderer about voice, on its own channel (not a data change). */
export type VoiceEvent =
  /**
   * Live voice on a session that had started ended: closed (message null when Orbit asked) or failed. It started when
   * startLive resolved.
   */
  | { kind: 'live.state'; key: string; state: 'closed' | 'error'; message: string | null }
  /** A live transcript line so far: `role` is 'user' or 'assistant'. Sent at most every 100 ms per line, and at its end. */
  | { kind: 'live.caption'; key: string; role: 'user' | 'assistant'; text: string }
  /** On-device transcription of one utterance: the text so far (the final text is sttFinish's result). */
  | { kind: 'stt.text'; id: string; text: string }
  /** On-device transcription stopped with an error (the helper failed, or its speech model could not load). */
  | { kind: 'stt.error'; id: string; message: string }
  /** The on-device speech model is downloading (first use only). */
  | { kind: 'stt.preparing'; id: string }

export interface VoiceBridge {
  /** Which engine voice on this session would use; a check only, nothing is resumed or held. */
  availability(ref: SessionRef): Promise<VoiceAvailability>
  /** The live voices Codex offers (protocol v3), or null when live voice is unavailable (no Codex, not signed in). */
  liveVoices(): Promise<string[] | null>
  /**
   * Starts live voice on a session with the renderer's WebRTC offer and returns Codex's answer SDP. Ends any other
   * live voice first. Rejects with the reason when the session cannot go live.
   */
  startLive(ref: SessionRef, sdpOffer: string): Promise<{ sdpAnswer: string }>
  /** Ends live voice on a session; a no-op when none runs. */
  stopLive(ref: SessionRef): Promise<void>
  /** Opens one utterance of on-device transcription; returns its id. */
  sttStart(): Promise<string>
  /** Streams audio for an utterance: PCM at STT_SAMPLE_RATE, mono, Int16 LE. Fire and forget. */
  sttAudio(id: string, pcm: ArrayBuffer): void
  /** Ends the utterance's audio and resolves with its final text ('' when nothing was said). */
  sttFinish(id: string): Promise<string>
  /** Drops an utterance without a result. */
  sttCancel(id: string): void
  onEvent(cb: (event: VoiceEvent) => void): () => void
}
