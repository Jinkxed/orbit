import { spawn as spawnChild } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { VoiceEvent } from '../../shared/voice'
import { type ChildLike, collectStderr, withStderr } from '../providers/common'
import { withDeadline } from '../timeout'

/** How long finish() waits for the helper's final text after the audio ends, counted from when the helper is ready. */
const FINISH_TIMEOUT_MS = 10_000
const FINISH_TIMED_OUT = 'Dictation timed out waiting for the final text'
/**
 * How long finish() waits for a helper that is not ready yet: on first use it downloads the speech model before it reads
 * any audio.
 */
const PREPARE_TIMEOUT_MS = 5 * 60_000
const PREPARE_TIMED_OUT = 'The on-device speech model did not finish downloading'

export const NOT_BUILT = 'Dictation is not built: run pnpm build:speech'

/** The helper scripts/build-speech.mjs builds, under the app root (app.getAppPath() under `electron .`). */
export function speechBinaryPath(root: string): string {
  return join(root, 'resources', 'bin', 'orbit-speech')
}

/**
 * The helper the running app uses. Packaged, it sits in the app's Resources folder (electron-builder's extraResources
 * puts it there), since app.getAppPath() is then inside app.asar, where no binary can run; under `electron .`, it is the
 * one under the app root.
 */
export function appSpeechBinary(app: { isPackaged: boolean; getAppPath(): string }, resourcesPath: string): string {
  return app.isPackaged ? join(resourcesPath, 'bin', 'orbit-speech') : speechBinaryPath(app.getAppPath())
}

export interface SpeechDeps {
  /** The orbit-speech binary. */
  binary: string
  /** Where stt.* events go (sendVoice in the app). */
  send: (event: VoiceEvent) => void
  spawn?: (binary: string) => ChildLike
  exists?: (path: string) => boolean
  finishTimeoutMs?: number
  prepareTimeoutMs?: number
}

/** A line orbit-speech writes on stdout that Orbit acts on. */
type HelperLine =
  | { type: 'preparing' }
  | { type: 'ready' }
  | { type: 'partial'; text: string }
  | { type: 'final'; text: string }
  | { type: 'error'; message: string }

interface Utterance {
  child: ChildLike
  /** Set once the helper failed; finish rejects with it. */
  failure: string | null
  finalText: string | null
  waiter: { resolve: (text: string) => void; reject: (err: Error) => void } | null
  /** Resolves once the helper loaded its model and reads the audio; until then it may be downloading the model. */
  ready: Promise<void>
  markReady: () => void
}

/**
 * On-device transcription: one orbit-speech process per utterance. Audio goes to its stdin, its JSON lines come back
 * as stt.* events for that utterance's id, and closing stdin makes it finalize and print the final text.
 */
export class DeviceSpeech {
  private readonly utterances = new Map<string, Utterance>()

  constructor(private readonly deps: SpeechDeps) {}

  async start(): Promise<string> {
    if (!(this.deps.exists ?? existsSync)(this.deps.binary)) throw new Error(NOT_BUILT)
    const id = randomUUID()
    const child = (this.deps.spawn ?? defaultSpawn)(this.deps.binary)
    let markReady!: () => void
    const ready = new Promise<void>((resolve) => (markReady = resolve))
    const u: Utterance = { child, failure: null, finalText: null, waiter: null, ready, markReady }
    this.utterances.set(id, u)

    const stderr = collectStderr(child.stderr)
    // A write after the helper exited (EPIPE) is not an error worth surfacing; the exit is.
    child.stdin.on('error', () => {})
    createInterface({ input: child.stdout }).on('line', (raw) => {
      if (this.utterances.get(id) !== u) return
      const line = parseLine(raw)
      if (!line) return
      if (line.type === 'preparing') this.deps.send({ kind: 'stt.preparing', id })
      else if (line.type === 'ready') u.markReady()
      else if (line.type === 'partial') this.deps.send({ kind: 'stt.text', id, text: line.text })
      else if (line.type === 'final') this.succeed(id, u, line.text)
      else if (line.type === 'error') this.fail(id, u, line.message)
    })
    child.on('error', (err) => this.fail(id, u, `Dictation could not start: ${err.message}`))
    // After a final or error line this is a no-op; otherwise the helper died mid-utterance.
    child.on('close', (code, signal) =>
      this.fail(id, u, withStderr(`Dictation stopped unexpectedly (${signal ?? `exit ${code}`})`, stderr)),
    )
    return id
  }

  audio(id: string, pcm: Buffer): void {
    const u = this.utterances.get(id)
    // After finish ends stdin it is no longer writable, so later audio is dropped.
    if (!u || u.failure !== null || !u.child.stdin.writable) return
    u.child.stdin.write(pcm)
  }

  finish(id: string): Promise<string> {
    const u = this.utterances.get(id)
    if (!u) return Promise.reject(new Error('Unknown utterance'))
    if (u.failure !== null || u.finalText !== null) {
      this.utterances.delete(id)
      return u.failure !== null ? Promise.reject(new Error(u.failure)) : Promise.resolve(u.finalText ?? '')
    }
    if (u.waiter) return Promise.reject(new Error('Utterance is already finishing'))
    const final = new Promise<string>((resolve, reject) => (u.waiter = { resolve, reject }))
    u.child.stdin.end()
    const giveUp = (message: string) => () => {
      this.fail(id, u, message)
      u.child.kill('SIGTERM')
    }
    const finishing = () => withDeadline(final, this.deps.finishTimeoutMs ?? FINISH_TIMEOUT_MS, FINISH_TIMED_OUT, giveUp(FINISH_TIMED_OUT))
    // The finish deadline starts once the helper is ready (at once when it already is); a failure (or the final text)
    // while it prepares ends the wait.
    const prepared = Promise.race([u.ready, final.then(() => {})])
    return withDeadline(prepared, this.deps.prepareTimeoutMs ?? PREPARE_TIMEOUT_MS, PREPARE_TIMED_OUT, giveUp(PREPARE_TIMED_OUT)).then(finishing)
  }

  cancel(id: string): void {
    const u = this.utterances.get(id)
    if (!u) return
    this.utterances.delete(id)
    u.child.kill('SIGTERM')
    u.waiter?.reject(new Error('Dictation was cancelled'))
  }

  /** Cancels every open utterance: the window that dictated reloaded or closed, or Orbit is quitting. */
  cancelAll(): void {
    for (const id of [...this.utterances.keys()]) this.cancel(id)
  }

  private succeed(id: string, u: Utterance, text: string): void {
    if (u.finalText !== null || u.failure !== null) return
    u.finalText = text
    if (u.waiter) {
      this.utterances.delete(id)
      u.waiter.resolve(text)
    }
  }

  /** Records the first failure and tells the renderer; a pending finish rejects now, a later one with this message. */
  private fail(id: string, u: Utterance, message: string): void {
    if (u.finalText !== null || u.failure !== null || this.utterances.get(id) !== u) return
    u.failure = message
    this.deps.send({ kind: 'stt.error', id, message })
    if (u.waiter) {
      this.utterances.delete(id)
      u.waiter.reject(new Error(message))
    }
  }
}

function parseLine(raw: string): HelperLine | null {
  try {
    const v = JSON.parse(raw) as Partial<Record<string, unknown>>
    if (v['type'] === 'preparing' || v['type'] === 'ready') return { type: v['type'] }
    if ((v['type'] === 'partial' || v['type'] === 'final') && typeof v['text'] === 'string') {
      return { type: v['type'], text: v['text'] }
    }
    if (v['type'] === 'error') {
      return { type: 'error', message: typeof v['message'] === 'string' ? v['message'] : 'Dictation failed' }
    }
  } catch {
    // Not a protocol line.
  }
  return null
}

function defaultSpawn(binary: string): ChildLike {
  return spawnChild(binary, [], { stdio: ['pipe', 'pipe', 'pipe'] })
}
