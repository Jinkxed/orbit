import { errorMessage } from '../../shared/errors'
import { STT_SAMPLE_RATE } from '../../shared/voice'
import type { VoiceBridge, VoiceEvent } from '../../shared/voice'
import type { Mic, VoiceDeps } from './deps'
import type { PcmChunk } from './pcm'
import { createVad } from './vad'
import type { Vad } from './vad'

/** Chunks kept from before speech starts, so its first syllable (heard while the VAD was still deciding) is sent too. */
const PREROLL_CHUNKS = 3

/** What turn-by-turn voice is doing, for the line under the composer. */
export interface TurnState {
  /** The mic is opening. */
  starting: boolean
  /** An utterance is open or being transcribed. */
  hearing: boolean
  /** Its text so far. */
  partial: string
  /** The on-device speech model is downloading (first use). */
  preparing: boolean
  /** Final text is going out. */
  sending: boolean
  /** Orbit is speaking a reply. */
  speaking: boolean
  /** Why the last utterance failed; cleared by the next one. */
  error: string | null
}

export interface TurnCallbacks {
  onState(state: TurnState): void
  /** An utterance's final text (never empty); the returned promise holds "Sending" until it settles. */
  onFinal(text: string): unknown
}

interface Utterance {
  id: string | null
  /** Audio held until sttStart resolves. */
  pending: ArrayBuffer[]
  ended: boolean
  /** Its final text once transcribed ('' when it said nothing or failed); undefined until then. */
  final?: string
}

/**
 * Turn-by-turn voice on the Mac's own speech, without React: the mic streams PCM chunks, the VAD opens an utterance
 * when speech starts (sttStart, then sttAudio from a short pre-roll on) and finishes it after the pause that ends it
 * (sttFinish), and final texts go to `onFinal` in the order they were spoken. Partial text, the model download and
 * errors come in as events for the utterances it opened. `speak` says a reply, once no utterance is open or being
 * transcribed (so the reply never leaks into one). `setMuted` stops hearing: an open utterance closes (its words still go)
 * and nothing is heard until unmuted; replies are still spoken. Speech that starts while it speaks (held louder and longer, the
 * barge-in guard) only stops it: what was heard with the reply is not Chad's words, so the next utterance opens on
 * fresh speech after a short quiet gap. `silence` stops it too.
 */
export class TurnVoice {
  private readonly vad: Vad = createVad()
  private mic: Mic | null = null
  private off: (() => void) | null = null
  private preroll: ArrayBuffer[] = []
  private utterance: Utterance | null = null
  /** Ids of the utterances opened here and not yet settled: only their events count. */
  private readonly mine = new Set<string>()
  /** The id whose text shows: the newest utterance's. */
  private shown: string | null = null
  private stopped = false
  private muted = false
  private speakToken = 0
  /** A reply waiting for the open utterance (or one being transcribed) to finish. */
  private queued: { text: string; voiceURI: string | null } | null = null
  /** Final texts out to `onFinal`. */
  private sends = 0
  /** Utterances that ended, in speech order, until their text goes out: waiting on sttStart, then on sttFinish. */
  private ending: Utterance[] = []
  private current: TurnState = {
    starting: true,
    hearing: false,
    partial: '',
    preparing: false,
    sending: false,
    speaking: false,
    error: null,
  }

  constructor(
    private readonly voice: VoiceBridge,
    private readonly deps: VoiceDeps,
    private readonly cb: TurnCallbacks,
  ) {}

  get state(): TurnState {
    return this.current
  }

  /** Opens the mic; rejects with why when it cannot (permission, no device), after stopping. */
  async start(): Promise<void> {
    this.off = this.voice.onEvent((e) => this.onEvent(e))
    try {
      const mic = await this.deps.openMic((chunk) => this.onChunk(chunk))
      if (this.stopped) return mic.stop()
      this.mic = mic
    } catch (err) {
      this.stop()
      throw new Error(`The microphone did not open: ${errorMessage(err)}`)
    }
    this.set({ starting: false })
  }

  /** Ends voice: the mic closes, an open utterance is dropped, speech stops, and no final text goes out after this. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.off?.()
    this.mic?.stop()
    this.mic = null
    const id = this.utterance?.id
    if (id) this.voice.sttCancel(id)
    this.utterance = null
    this.ending = []
    this.mine.clear()
    this.silence()
  }

  /** Mutes or unmutes the mic. Muting closes an open utterance; unmuted, speech is heard afresh. */
  setMuted(muted: boolean): void {
    if (this.stopped || muted === this.muted) return
    this.muted = muted
    if (!muted) return
    if (this.utterance) this.close(this.utterance)
    this.vad.rearm()
    this.preroll = []
  }

  /** Speaks a reply in the chosen voice (null: the system default), once Chad is not mid-utterance. */
  speak(text: string, voiceURI: string | null): void {
    if (this.stopped || !text) return
    if (this.hearing) this.queued = { text, voiceURI }
    else this.say(text, voiceURI)
  }

  private say(text: string, voiceURI: string | null): void {
    const token = ++this.speakToken
    this.set({ speaking: true })
    this.deps.speaker.speak(text, voiceURI, () => {
      if (token === this.speakToken) this.set({ speaking: false })
    })
  }

  /** Stops speaking, and drops a reply waiting to be spoken; false when it was not speaking. */
  silence(): boolean {
    this.queued = null
    if (!this.current.speaking) return false
    this.speakToken++
    this.deps.speaker.cancel()
    this.set({ speaking: false })
    return true
  }

  private onChunk({ pcm, rms }: PcmChunk): void {
    if (this.stopped || this.muted) return
    const ms = (pcm.byteLength / 2 / STT_SAMPLE_RATE) * 1000
    const event = this.vad.push(rms, ms, this.current.speaking)
    if (event === 'start' && this.current.speaking) {
      // Barge-in: Chad talks over the reply. It stops; what was heard with it (the reply leaking into the mic) is not
      // his, so no utterance opens and nothing from before the stop is kept as pre-roll.
      this.silence()
      this.vad.rearm()
      this.preroll = []
      return
    }
    if (event === 'start') this.open()
    const open = this.utterance
    if (open) this.feed(open, pcm)
    else if (this.preroll.push(pcm) > PREROLL_CHUNKS) this.preroll.shift()
    if (event === 'end' && open) this.close(open)
  }

  private open(): void {
    const utterance: Utterance = { id: null, pending: this.preroll, ended: false }
    this.preroll = []
    this.utterance = utterance
    this.set({ partial: '', preparing: false, error: null })
    this.voice.sttStart().then(
      (id) => {
        // Voice stopped while it was opening: main drops it too.
        if (this.stopped) return this.voice.sttCancel(id)
        utterance.id = id
        this.mine.add(id)
        this.shown = id
        for (const pcm of utterance.pending) this.voice.sttAudio(id, pcm)
        utterance.pending = []
        if (utterance.ended) this.finish(utterance)
      },
      (err: unknown) => {
        if (this.stopped) return
        if (this.utterance === utterance) this.utterance = null
        const patch = { error: errorMessage(err) }
        if (utterance.ended) this.settle(utterance, '', patch)
        else this.set(patch)
      },
    )
  }

  private feed(utterance: Utterance, pcm: ArrayBuffer): void {
    if (utterance.id) this.voice.sttAudio(utterance.id, pcm)
    else utterance.pending.push(pcm)
  }

  private close(utterance: Utterance): void {
    this.utterance = null
    utterance.ended = true
    this.ending.push(utterance)
    if (utterance.id) this.finish(utterance)
  }

  private finish(utterance: Utterance): void {
    const id = utterance.id!
    this.voice.sttFinish(id).then(
      (text) => {
        if (this.stopped) return
        this.settle(utterance, text.trim(), this.shown === id ? { partial: '', preparing: false } : {})
      },
      (err: unknown) => {
        if (this.stopped) return
        this.settle(utterance, '', { partial: '', preparing: false, error: errorMessage(err) })
      },
    )
  }

  /** An ended utterance's text is in: texts go out in speech order, each once every earlier one is in ('' says nothing). */
  private settle(utterance: Utterance, text: string, patch: Partial<TurnState>): void {
    utterance.final = text
    if (utterance.id) this.mine.delete(utterance.id)
    while (this.ending[0]?.final !== undefined) {
      const { final } = this.ending.shift()!
      if (final) this.deliver(final)
    }
    this.set(patch)
  }

  private deliver(text: string): void {
    this.sends++
    void Promise.resolve()
      .then(() => this.cb.onFinal(text))
      // The composer shows a failed send itself and keeps the text in the box.
      .catch(() => {})
      .finally(() => {
        this.sends--
        this.set({})
      })
  }

  private onEvent(e: VoiceEvent): void {
    if (this.stopped || !('id' in e) || !this.mine.has(e.id)) return
    if (e.kind === 'stt.error') return this.set({ error: e.message, preparing: false })
    if (e.id !== this.shown) return
    if (e.kind === 'stt.preparing') this.set({ preparing: true })
    else this.set({ partial: e.text, preparing: false })
  }

  /** An utterance is open, or one that ended is still being transcribed. */
  private get hearing(): boolean {
    return this.utterance !== null || this.ending.length > 0
  }

  /**
   * `hearing` and `sending` follow from what is open and out; the rest is patched. A reply waiting on an utterance is
   * spoken once none is open or being transcribed.
   */
  private set(patch: Partial<Omit<TurnState, 'hearing' | 'sending'>>): void {
    this.current = { ...this.current, ...patch, hearing: this.hearing, sending: this.sends > 0 }
    if (this.stopped) return
    this.cb.onState(this.current)
    const queued = this.queued
    if (queued && !this.hearing) {
      this.queued = null
      this.say(queued.text, queued.voiceURI)
    }
  }
}
