import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { isObserved } from '../../shared/outside'
import { sessionKey, type SessionRef } from '../../shared/thread'
import type { Run } from '../../shared/types'
import { liveVoiceStyle, VOICE_LIVE_KEY, VOICE_STYLE_KEY, type VoiceAvailability, type VoiceEvent } from '../../shared/voice'
import { NOT_SIGNED_IN, type CodexAdapter, type RealtimeEvent } from '../providers/codex/adapter'
import type { RealtimeVoice } from '../providers/codex/protocol/RealtimeVoice'
import { WriterHeldError } from '../providers/types'
import { getSetting } from '../store/settings'
import { getExternalSession } from '../store/external'
import { getRun } from '../store/runs'
import type { RunSupervisor } from '../supervisor'
import { throttleByKey } from '../throttle'
import { withDeadline } from '../timeout'
import { LIVE_VOICE_END_INSTRUCTIONS, liveVoiceInstructions } from './style'

/** How long Codex has to answer the WebRTC offer with its SDP. */
const SDP_TIMEOUT_MS = 15_000
/** A caption line goes to the renderer at most this often while it grows. */
const CAPTION_MS = 100
/**
 * How long Codex saying it is not signed in stands while no app-server is up: Settings and every session open ask for
 * the voices, and each ask would otherwise spawn an app-server only to hear it again. Signing in shows after this.
 */
const SIGNED_OUT_STANDS_MS = 30_000

export const NOT_ORBIT_RUN = 'Live voice is for Codex sessions Orbit runs'
export const NOT_CODEX = 'Live voice is for Codex sessions'
export const NOT_STARTED = 'This session has not started yet'
/** Why live voice on one session ended when another session went live. */
const MOVED_ON = 'Live voice moved to another session'
export const HELD_ELSEWHERE = 'The Codex app has this session open'
export const CODEX_SIGNED_OUT = 'Codex is not signed in'
export const NO_LIVE_VOICES = 'This Codex offers no live voices'

type Role = 'user' | 'assistant'

/**
 * How a live session ends: closed or failed tells the renderer; quiet tells it nothing, for a renderer that is gone
 * (the window reloaded or closed) or is the one starting the same session again, which would take the event as the
 * close of its new start.
 */
type Ending = { kind: 'closed'; message: string | null } | { kind: 'failed'; error: Error } | { kind: 'quiet' }

export interface CodexLiveVoiceDeps {
  db: DatabaseSync
  codex: Pick<CodexAdapter, 'onRealtime' | 'realtimeVoices' | 'startRealtime' | 'stopRealtime' | 'connectionGen'>
  runs: Pick<RunSupervisor, 'holdForVoice'>
  /** Where voice events go (sendVoice in the app). */
  send: (event: VoiceEvent) => void
  sdpTimeoutMs?: number
}

/** The one live voice session: its session key and run, its caption lines so far, and the answer it waits on. */
interface Live {
  key: string
  runId: string
  /** The answer SDP arrived; before that, start() is still waiting. */
  started: boolean
  lines: Record<Role, string>
  /** Sends a role's caption line as it is CAPTION_MS from now, once per CAPTION_MS. */
  caption: (role: Role) => void
  resolve: (sdp: string) => void
  reject: (err: Error) => void
}

/** Why live voice cannot go on, as the renderer shows it: the Codex app holds the thread, Codex is signed out, or the error. */
function whyNotLive(err: unknown): string {
  if (err instanceof WriterHeldError) return HELD_ELSEWHERE
  const message = errorMessage(err)
  return message === NOT_SIGNED_IN ? CODEX_SIGNED_OUT : message
}

const rejectWhy = (err: unknown): never => {
  throw new Error(whyNotLive(err))
}

/**
 * Live voice on Codex runs (protocol v3 over WebRTC). Main relays the renderer's offer and Codex's answer; the audio
 * flows between the renderer and OpenAI. One live voice at a time. Work the voice hands to Codex runs as an ordinary
 * turn on the run (the adapter emits it), while the voice's own transcripts only reach the renderer as captions.
 */
export class CodexLiveVoice {
  private live: Live | null = null
  /**
   * Bumped by every start, by stopAll (and so dispose), and by a stop of the session still preparing, so a start still
   * preparing knows it was superseded.
   */
  private gen = 0
  /** The session a start is preparing (before it is live), so a stop of that session supersedes it. */
  private preparing: { key: string; gen: number } | null = null
  /** Codex's v3 voices as the app-server child `gen` listed them; another child lists them again. */
  private voiceList: { gen: number; voices: RealtimeVoice[] } | null = null
  /** When Codex last said it is not signed in; cleared by a listing that worked. */
  private signedOutAt: number | null = null
  private readonly unsubscribe: () => void

  constructor(private readonly deps: CodexLiveVoiceDeps) {
    this.unsubscribe = deps.codex.onRealtime((runId, e) => this.onRealtime(runId, e))
  }

  /**
   * Live for a started Codex run Orbit runs while Codex offers live voices; otherwise turn by turn, with why for a Codex
   * session. A check only: nothing is resumed, so a thread the Codex app holds shows when start() rejects. Any other
   * session is always turn by turn and gets no reason: there is nothing it fell back from.
   */
  async availability(ref: SessionRef): Promise<VoiceAvailability> {
    const checked = this.codexRun(ref)
    if ('reason' in checked) return { engine: 'turns', reason: checked.reason }
    try {
      if ((await this.liveVoiceList()).length === 0) return { engine: 'turns', reason: NO_LIVE_VOICES }
    } catch (err) {
      return { engine: 'turns', reason: whyNotLive(err) }
    }
    return { engine: 'live', reason: null }
  }

  async voices(): Promise<string[] | null> {
    try {
      return await this.liveVoiceList()
    } catch (err) {
      if (errorMessage(err) !== NOT_SIGNED_IN) console.warn(`[orbit] codex realtime voices unavailable: ${errorMessage(err)}`)
      return null
    }
  }

  /** Rejects with why when the session cannot go live: not a started Codex run Orbit runs, held elsewhere, signed out. */
  async start(ref: SessionRef, sdpOffer: string): Promise<{ sdpAnswer: string }> {
    const key = sessionKey(ref)
    const gen = ++this.gen
    this.preparing = { key, gen }
    const superseded = () => {
      if (gen !== this.gen) throw new Error('Live voice was stopped before it started')
    }
    try {
      if (this.live) await this.end(this.live, this.live.key === key ? { kind: 'quiet' } : { kind: 'closed', message: MOVED_ON })
      superseded()
      const checked = this.codexRun(ref)
      if ('reason' in checked) throw new Error(checked.reason ?? NOT_CODEX)
      const voice = await this.chosenVoice().catch(rejectWhy)
      superseded()
      // Orbit's app-server holds the thread (resumed when not live there), so the realtime session can start on it. A
      // shift worker is taken over first, as a message of the engineer's would take it: the voice's work is its turn.
      await this.deps.runs.holdForVoice(checked.run.id, checked.nativeRef).catch(rejectWhy)
      superseded()
      return await this.goLive(key, checked.run.id, voice, sdpOffer)
    } finally {
      if (this.preparing?.gen === gen) this.preparing = null
    }
  }

  async stop(ref: SessionRef): Promise<void> {
    const key = sessionKey(ref)
    if (this.preparing?.key === key) this.gen++
    if (this.live?.key === key) await this.end(this.live, { kind: 'closed', message: null })
  }

  /**
   * Ends live voice and supersedes a start still preparing, telling no renderer: the window reloaded or closed, so the
   * page that owned it is gone. Codex is still heard for the next start.
   */
  async stopAll(): Promise<void> {
    this.gen++
    if (this.live) await this.end(this.live, { kind: 'quiet' })
  }

  async dispose(): Promise<void> {
    this.unsubscribe()
    await this.stopAll()
  }

  /**
   * The started Codex run Orbit runs behind a session; otherwise why live voice cannot run on it, null for a session
   * that is not Codex's.
   */
  private codexRun(ref: SessionRef): { run: Run; nativeRef: string } | { reason: string | null } {
    const run = ref.type === 'run' ? getRun(this.deps.db, ref.id) : null
    const provider = ref.type === 'run' ? run?.provider : getExternalSession(this.deps.db, ref.id)?.provider
    if (provider !== 'codex') return { reason: null }
    if (!run || isObserved(run)) return { reason: NOT_ORBIT_RUN }
    if (!run.nativeRef) return { reason: NOT_STARTED }
    return { run, nativeRef: run.nativeRef }
  }

  /**
   * Codex's v3 voices, listed once per app-server child. A failure is never kept, except that a recent not signed in
   * stands for SIGNED_OUT_STANDS_MS while no child is up (see there).
   */
  private async liveVoiceList(): Promise<RealtimeVoice[]> {
    const codex = this.deps.codex
    const gen = codex.connectionGen
    if (this.voiceList && this.voiceList.gen === gen) return this.voiceList.voices
    if (gen === null && this.signedOutAt !== null && Date.now() - this.signedOutAt < SIGNED_OUT_STANDS_MS) {
      throw new Error(NOT_SIGNED_IN)
    }
    try {
      const voices = (await codex.realtimeVoices()).v3 ?? []
      this.signedOutAt = null
      // The child that answered; null when it already went, so the next ask lists them again.
      const answered = codex.connectionGen
      if (answered !== null) this.voiceList = { gen: answered, voices }
      return voices
    } catch (err) {
      if (errorMessage(err) === NOT_SIGNED_IN) this.signedOutAt = Date.now()
      throw err
    }
  }

  /** The voice from Settings when Codex still offers it in v3, else the first v3 voice. */
  private async chosenVoice(): Promise<RealtimeVoice> {
    const offered = await this.liveVoiceList()
    if (offered.length === 0) throw new Error(NO_LIVE_VOICES)
    const stored = getSetting(this.deps.db, VOICE_LIVE_KEY)
    return offered.find((v) => v === stored) ?? offered[0]!
  }

  private async goLive(key: string, runId: string, voice: RealtimeVoice, sdpOffer: string): Promise<{ sdpAnswer: string }> {
    let settle!: Pick<Live, 'resolve' | 'reject'>
    const answer = new Promise<string>((resolve, reject) => (settle = { resolve, reject }))
    // Every way the wait ends rejects or resolves this promise; start() is its only reader.
    answer.catch(() => {})
    const lines = { user: '', assistant: '' }
    const live: Live = {
      key,
      runId,
      started: false,
      lines,
      ...settle,
      // The line as it is when the wait ends; nothing once the session ended or the line was finished meanwhile.
      caption: throttleByKey<Role>((role) => {
        const text = lines[role].trim()
        if (this.live === live && text) this.deps.send({ kind: 'live.caption', key, role, text })
      }, CAPTION_MS),
    }
    this.live = live
    try {
      await this.deps.codex.startRealtime(runId, {
        outputModality: 'audio',
        version: 'v3',
        voice,
        transport: { type: 'webrtc', sdp: sdpOffer },
        realtimeStartInstructions: liveVoiceInstructions(liveVoiceStyle(getSetting(this.deps.db, VOICE_STYLE_KEY))),
        realtimeEndInstructions: LIVE_VOICE_END_INSTRUCTIONS,
      })
    } catch (err) {
      await this.end(live, { kind: 'failed', error: err instanceof Error ? err : new Error(String(err)) })
      throw err
    }
    const ms = this.deps.sdpTimeoutMs ?? SDP_TIMEOUT_MS
    const message = `Codex did not answer the live voice offer within ${ms / 1000}s`
    const sdpAnswer = await withDeadline(answer, ms, message, () => void this.end(live, { kind: 'failed', error: new Error(message) }))
    return { sdpAnswer }
  }

  /** Codex's events for a run; the adapter already dropped the requested closes that answer Orbit's own stops. */
  private onRealtime(runId: string, e: RealtimeEvent): void {
    const live = this.live
    if (!live || live.runId !== runId) return
    const send = this.deps.send
    switch (e.type) {
      case 'sdp':
        if (live.started) return
        live.started = true
        live.resolve(e.sdp)
        return
      case 'transcript.delta':
        live.lines[e.role] += e.delta
        live.caption(e.role)
        return
      case 'transcript.done': {
        // The finished line goes at once; a caption still waiting finds the line empty, or the next one begun.
        const text = e.text.trim() || live.lines[e.role].trim()
        live.lines[e.role] = ''
        send({ kind: 'live.caption', key: live.key, role: e.role, text })
        return
      }
      case 'error':
        void this.end(live, { kind: 'failed', error: new Error(e.message) })
        return
      case 'closed': {
        // Codex closed it (the peer dropped, or the session ended on its side).
        const how = live.started
          ? ({ kind: 'closed', message: e.reason } as const)
          : ({ kind: 'failed', error: new Error(e.reason ?? 'Live voice closed before it started') } as const)
        void this.end(live, how, false)
        return
      }
    }
  }

  /**
   * Ends a live voice session once: a session still waiting for its answer rejects start() with the error, a live one
   * tells the renderer it closed (or failed) unless the ending is quiet. Codex's realtime is stopped too unless it
   * already closed itself.
   */
  private async end(live: Live, how: Ending, stopCodex = true): Promise<void> {
    if (this.live !== live) return
    this.live = null
    if (!live.started) {
      live.reject(how.kind === 'failed' ? how.error : new Error('Live voice was stopped before it started'))
    } else if (how.kind !== 'quiet') {
      const state = how.kind === 'failed' ? 'error' : 'closed'
      const message = how.kind === 'failed' ? how.error.message : how.message
      this.deps.send({ kind: 'live.state', key: live.key, state, message })
    }
    if (!stopCodex) return
    try {
      await this.deps.codex.stopRealtime(live.runId)
    } catch (err) {
      console.warn(`[orbit] codex thread/realtime/stop for run ${live.runId} failed: ${errorMessage(err)}`)
    }
  }
}
