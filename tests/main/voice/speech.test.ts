// @vitest-environment node
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VoiceEvent } from '../../../src/shared/voice'
import type { ChildLike } from '../../../src/main/providers/common'
import { appSpeechBinary, DeviceSpeech, NOT_BUILT, speechBinaryPath } from '../../../src/main/voice/speech'

/** A fake orbit-speech process: tests write its stdout lines and read what it got on stdin. */
class FakeHelper extends EventEmitter implements ChildLike {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly received: Buffer[] = []
  stdinEnded = false
  killedWith: NodeJS.Signals | null = null

  constructor() {
    super()
    this.stdin.on('data', (b: Buffer) => this.received.push(b))
    this.stdin.on('end', () => (this.stdinEnded = true))
  }

  line(obj: unknown): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`)
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.stdout.end()
    this.stderr.end()
    setImmediate(() => this.emit('close', code, signal))
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killedWith = signal
    // A real process dies a moment later; lines already in flight can still arrive.
    setImmediate(() => this.exit(null, signal))
    return true
  }
}

function setup(opts: { exists?: boolean; finishTimeoutMs?: number; prepareTimeoutMs?: number } = {}) {
  const events: VoiceEvent[] = []
  const helpers: FakeHelper[] = []
  const spawned: string[] = []
  const speech = new DeviceSpeech({
    binary: '/app/resources/bin/orbit-speech',
    send: (e) => events.push(e),
    exists: () => opts.exists ?? true,
    spawn: (binary) => {
      spawned.push(binary)
      const h = new FakeHelper()
      helpers.push(h)
      return h
    },
    finishTimeoutMs: opts.finishTimeoutMs,
    prepareTimeoutMs: opts.prepareTimeoutMs,
  })
  return { speech, events, helpers, spawned }
}

const tick = () => new Promise((r) => setImmediate(r))

afterEach(() => {
  vi.useRealTimers()
})

describe('speechBinaryPath', () => {
  it('is resources/bin/orbit-speech under the app root', () => {
    expect(speechBinaryPath('/Applications/Orbit')).toBe('/Applications/Orbit/resources/bin/orbit-speech')
  })
})

describe('appSpeechBinary', () => {
  it('is the one in Resources in the packaged app, never inside app.asar', () => {
    const app = { isPackaged: true, getAppPath: () => '/Applications/Orbit.app/Contents/Resources/app.asar' }
    expect(appSpeechBinary(app, '/Applications/Orbit.app/Contents/Resources')).toBe('/Applications/Orbit.app/Contents/Resources/bin/orbit-speech')
  })

  it('is the one under the app root under `electron .`', () => {
    const app = { isPackaged: false, getAppPath: () => '/Users/chad/orbit' }
    expect(appSpeechBinary(app, '/Users/chad/orbit/node_modules/electron/dist/Electron.app/Contents/Resources')).toBe(
      '/Users/chad/orbit/resources/bin/orbit-speech',
    )
  })
})

describe('DeviceSpeech', () => {
  it('spawns one helper per utterance with distinct ids', async () => {
    const { speech, helpers, spawned } = setup()
    const a = await speech.start()
    const b = await speech.start()
    expect(a).not.toBe(b)
    expect(helpers).toHaveLength(2)
    expect(spawned).toEqual(['/app/resources/bin/orbit-speech', '/app/resources/bin/orbit-speech'])
  })

  it('rejects start with the build hint when the binary is missing, and spawns nothing', async () => {
    const { speech, helpers } = setup({ exists: false })
    await expect(speech.start()).rejects.toThrow(NOT_BUILT)
    expect(NOT_BUILT).toBe('Dictation is not built: run pnpm build:speech')
    expect(helpers).toHaveLength(0)
  })

  it('pipes audio to the utterance helper stdin', async () => {
    const { speech, helpers } = setup()
    const id = await speech.start()
    speech.audio(id, Buffer.from([1, 2, 3, 4]))
    speech.audio(id, Buffer.from([5, 6]))
    await tick()
    expect(Buffer.concat(helpers[0]!.received)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]))
  })

  it('ignores audio for an unknown id', async () => {
    const { speech, helpers } = setup()
    await speech.start()
    expect(() => speech.audio('nope', Buffer.from([1, 2]))).not.toThrow()
    await tick()
    expect(helpers[0]!.received).toHaveLength(0)
  })

  it('drops audio that arrives after the helper closed its stdin, without writing to it', async () => {
    const { speech, helpers } = setup()
    const id = await speech.start()
    helpers[0]!.stdin.destroy()
    const write = vi.spyOn(helpers[0]!.stdin, 'write')
    expect(() => speech.audio(id, Buffer.from([1, 2]))).not.toThrow()
    expect(write).not.toHaveBeenCalled()
  })

  it('forwards partial lines as stt.text with the utterance id, and nothing for the ready line', async () => {
    const { speech, events, helpers } = setup()
    const id = await speech.start()
    helpers[0]!.line({ type: 'ready' })
    helpers[0]!.line({ type: 'partial', text: 'turn on' })
    helpers[0]!.line({ type: 'partial', text: 'turn on dark mode' })
    await tick()
    expect(events).toEqual([
      { kind: 'stt.text', id, text: 'turn on' },
      { kind: 'stt.text', id, text: 'turn on dark mode' },
    ])
  })

  it('forwards preparing as stt.preparing', async () => {
    const { speech, events, helpers } = setup()
    const id = await speech.start()
    helpers[0]!.line({ type: 'preparing' })
    await tick()
    expect(events).toEqual([{ kind: 'stt.preparing', id }])
  })

  it('ignores lines that are not protocol JSON', async () => {
    const { speech, events, helpers } = setup()
    const id = await speech.start()
    helpers[0]!.stdout.write('not json\n')
    helpers[0]!.line({ type: 'mystery' })
    helpers[0]!.line({ type: 'partial', text: 'ok' })
    await tick()
    expect(events).toEqual([{ kind: 'stt.text', id, text: 'ok' }])
  })

  it('finish closes stdin and resolves the final text, which is not sent as an event', async () => {
    const { speech, events, helpers } = setup()
    const id = await speech.start()
    const done = speech.finish(id)
    await tick()
    expect(helpers[0]!.stdinEnded).toBe(true)
    helpers[0]!.line({ type: 'final', text: 'Turn on dark mode.' })
    helpers[0]!.exit(0)
    await expect(done).resolves.toBe('Turn on dark mode.')
    expect(events).toEqual([])
    // The utterance is gone: later audio is ignored and a second finish rejects.
    expect(() => speech.audio(id, Buffer.from([1]))).not.toThrow()
    await expect(speech.finish(id)).rejects.toThrow('Unknown utterance')
  })

  it('resolves an empty final text when nothing was said', async () => {
    const { speech, helpers } = setup()
    const id = await speech.start()
    const done = speech.finish(id)
    helpers[0]!.line({ type: 'final', text: '' })
    helpers[0]!.exit(0)
    await expect(done).resolves.toBe('')
  })

  it('drops audio sent after finish: nothing is written once stdin ended', async () => {
    const { speech, helpers } = setup()
    const id = await speech.start()
    const write = vi.spyOn(helpers[0]!.stdin, 'write')
    speech.audio(id, Buffer.from([1, 2]))
    void speech.finish(id).catch(() => {})
    speech.audio(id, Buffer.from([3, 4]))
    await tick()
    expect(write).toHaveBeenCalledTimes(1)
    expect(Buffer.concat(helpers[0]!.received)).toEqual(Buffer.from([1, 2]))
  })

  it('an error line rejects finish with its message and emits stt.error', async () => {
    const { speech, events, helpers } = setup()
    const id = await speech.start()
    const done = speech.finish(id)
    helpers[0]!.line({ type: 'error', message: 'No audio format is available for en-US transcription' })
    helpers[0]!.exit(1)
    await expect(done).rejects.toThrow('No audio format is available for en-US transcription')
    expect(events).toEqual([{ kind: 'stt.error', id, message: 'No audio format is available for en-US transcription' }])
  })

  it('an error before finish emits stt.error at once and finish then rejects with it', async () => {
    const { speech, events, helpers } = setup()
    const id = await speech.start()
    helpers[0]!.line({ type: 'error', message: 'model failed to load' })
    helpers[0]!.exit(1)
    await tick()
    await tick()
    expect(events).toEqual([{ kind: 'stt.error', id, message: 'model failed to load' }])
    await expect(speech.finish(id)).rejects.toThrow('model failed to load')
    expect(events).toHaveLength(1)
  })

  it('a crash without a final line rejects with the exit and the stderr tail', async () => {
    const { speech, events, helpers } = setup()
    const id = await speech.start()
    const done = speech.finish(id)
    helpers[0]!.stderr.write('Fatal error: boom\n')
    helpers[0]!.exit(null, 'SIGSEGV')
    await expect(done).rejects.toThrow(/Dictation stopped unexpectedly \(SIGSEGV\)\. Last stderr:\nFatal error: boom/)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'stt.error', id })
  })

  it('a spawn error surfaces as stt.error and rejects finish', async () => {
    const { speech, events, helpers } = setup()
    const id = await speech.start()
    helpers[0]!.emit('error', new Error('spawn EACCES'))
    await expect(speech.finish(id)).rejects.toThrow('Dictation could not start: spawn EACCES')
    expect(events).toEqual([{ kind: 'stt.error', id, message: 'Dictation could not start: spawn EACCES' }])
  })

  it('finish rejects after the deadline when no final text comes, and kills the helper', async () => {
    vi.useFakeTimers()
    const { speech, events, helpers } = setup({ finishTimeoutMs: 10_000 })
    const id = await speech.start()
    helpers[0]!.line({ type: 'ready' })
    await vi.advanceTimersByTimeAsync(0)
    const done = speech.finish(id)
    const outcome = expect(done).rejects.toThrow('Dictation timed out waiting for the final text')
    await vi.advanceTimersByTimeAsync(9_999)
    expect(helpers[0]!.killedWith).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    await outcome
    expect(helpers[0]!.killedWith).toBe('SIGTERM')
    expect(events).toEqual([{ kind: 'stt.error', id, message: 'Dictation timed out waiting for the final text' }])
  })

  it('the finish deadline starts once the helper is ready: a first-use model download outlasting it still finishes', async () => {
    vi.useFakeTimers()
    const { speech, events, helpers } = setup({ finishTimeoutMs: 10_000 })
    const id = await speech.start()
    helpers[0]!.line({ type: 'preparing' })
    const done = speech.finish(id)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(helpers[0]!.killedWith).toBeNull()
    helpers[0]!.line({ type: 'ready' })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(helpers[0]!.killedWith).toBeNull()
    helpers[0]!.line({ type: 'final', text: 'Turn on dark mode.' })
    await vi.advanceTimersByTimeAsync(0)
    await expect(done).resolves.toBe('Turn on dark mode.')
    expect(events).toEqual([{ kind: 'stt.preparing', id }])
  })

  it('once ready, the finish deadline still applies in full after the wait for ready', async () => {
    vi.useFakeTimers()
    const { speech, events, helpers } = setup({ finishTimeoutMs: 10_000 })
    const id = await speech.start()
    const done = speech.finish(id)
    const outcome = expect(done).rejects.toThrow('Dictation timed out waiting for the final text')
    await vi.advanceTimersByTimeAsync(30_000)
    helpers[0]!.line({ type: 'ready' })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(helpers[0]!.killedWith).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    await outcome
    expect(helpers[0]!.killedWith).toBe('SIGTERM')
    expect(events).toEqual([{ kind: 'stt.error', id, message: 'Dictation timed out waiting for the final text' }])
  })

  it('a helper never ready within the preparation deadline fails with the download message and is killed', async () => {
    vi.useFakeTimers()
    const { speech, events, helpers } = setup({ finishTimeoutMs: 10_000 })
    const id = await speech.start()
    helpers[0]!.line({ type: 'preparing' })
    const done = speech.finish(id)
    const outcome = expect(done).rejects.toThrow('The on-device speech model did not finish downloading')
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1)
    expect(helpers[0]!.killedWith).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    await outcome
    expect(helpers[0]!.killedWith).toBe('SIGTERM')
    expect(events).toEqual([
      { kind: 'stt.preparing', id },
      { kind: 'stt.error', id, message: 'The on-device speech model did not finish downloading' },
    ])
  })

  it('a helper failing while it prepares rejects finish with its error at once', async () => {
    const { speech, helpers } = setup()
    const id = await speech.start()
    helpers[0]!.line({ type: 'preparing' })
    const done = speech.finish(id)
    helpers[0]!.line({ type: 'error', message: 'The speech model could not be downloaded' })
    helpers[0]!.exit(1)
    await expect(done).rejects.toThrow('The speech model could not be downloaded')
  })

  it('a second finish while the first waits rejects without disturbing it', async () => {
    const { speech, helpers } = setup()
    const id = await speech.start()
    const first = speech.finish(id)
    await expect(speech.finish(id)).rejects.toThrow('Utterance is already finishing')
    helpers[0]!.line({ type: 'final', text: 'hello' })
    await expect(first).resolves.toBe('hello')
  })

  it('finish of an unknown id rejects', async () => {
    const { speech } = setup()
    await expect(speech.finish('nope')).rejects.toThrow('Unknown utterance')
  })

  it('cancel kills the helper, sends no events, and forgets the id', async () => {
    const { speech, events, helpers } = setup()
    const id = await speech.start()
    speech.cancel(id)
    expect(helpers[0]!.killedWith).toBe('SIGTERM')
    helpers[0]!.line({ type: 'partial', text: 'late' })
    await tick()
    await tick()
    expect(events).toEqual([])
    await expect(speech.finish(id)).rejects.toThrow('Unknown utterance')
    expect(() => speech.cancel(id)).not.toThrow()
  })

  it('cancel during finish rejects the pending finish', async () => {
    const { speech, events, helpers } = setup()
    const id = await speech.start()
    const done = speech.finish(id)
    speech.cancel(id)
    await expect(done).rejects.toThrow('Dictation was cancelled')
    expect(helpers[0]!.killedWith).toBe('SIGTERM')
    await tick()
    expect(events).toEqual([])
  })

  it('cancelAll kills every helper and rejects a pending finish; dictation still starts afterwards', async () => {
    const { speech, events, helpers } = setup()
    const a = await speech.start()
    const b = await speech.start()
    const pending = speech.finish(a)
    speech.cancelAll()
    await expect(pending).rejects.toThrow('Dictation was cancelled')
    expect(helpers.map((h) => h.killedWith)).toEqual(['SIGTERM', 'SIGTERM'])
    await expect(speech.finish(b)).rejects.toThrow('Unknown utterance')
    const c = await speech.start()
    helpers[2]!.line({ type: 'partial', text: 'again' })
    await tick()
    expect(events).toEqual([{ kind: 'stt.text', id: c, text: 'again' }])
  })

  it('keeps utterances apart', async () => {
    const { speech, events, helpers } = setup()
    const a = await speech.start()
    const b = await speech.start()
    speech.audio(b, Buffer.from([9]))
    helpers[0]!.line({ type: 'partial', text: 'first' })
    helpers[1]!.line({ type: 'partial', text: 'second' })
    await tick()
    expect(helpers[0]!.received).toHaveLength(0)
    expect(Buffer.concat(helpers[1]!.received)).toEqual(Buffer.from([9]))
    expect(events).toEqual([
      { kind: 'stt.text', id: a, text: 'first' },
      { kind: 'stt.text', id: b, text: 'second' },
    ])
  })
})
