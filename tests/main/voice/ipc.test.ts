// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { strangerEvents } from '../orbitEvent'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
const listeners = new Map<string, Handler>()

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => handlers.set(channel, fn),
    on: (channel: string, fn: Handler) => listeners.set(channel, fn),
  },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
}))

const { registerVoiceIpc } = await import('../../../src/main/voice/ipc')

const { rendererFixture } = await import('../trustedRendererFixture')
let renderer: ReturnType<typeof rendererFixture>

function setup(ready: Promise<unknown> = Promise.resolve()) {
  const live = {
    availability: vi.fn(async () => ({ engine: 'live' as const, reason: null })),
    voices: vi.fn(async () => ['juniper']),
    start: vi.fn(async () => ({ sdpAnswer: 'v=0 answer' })),
    stop: vi.fn(async () => {}),
  }
  const speech = {
    start: vi.fn(async () => 'utt-1'),
    audio: vi.fn<(id: string, pcm: Buffer) => void>(),
    finish: vi.fn(async () => 'Turn on dark mode.'),
    cancel: vi.fn(),
  }
  registerVoiceIpc(live, speech, ready)
  return { live, speech }
}

const invoke = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
const send = (channel: string, ...args: unknown[]) => listeners.get(channel)!(renderer.event, ...args)

beforeEach(() => {
  renderer?.destroy()
  renderer = rendererFixture()
  handlers.clear()
  listeners.clear()
})

describe('registerVoiceIpc', () => {
  it('holds every invoke until ready resolves', async () => {
    let release!: () => void
    const { live, speech } = setup(new Promise<void>((r) => (release = r)))
    let answered: unknown = null
    void invoke('orbit:voice:availability', { type: 'run', id: 'run-1' }).then((v) => (answered = v))
    void invoke('orbit:voice:sttStart')
    await new Promise((r) => setTimeout(r, 20))
    expect(answered).toBeNull()
    expect(live.availability).not.toHaveBeenCalled()
    expect(speech.start).not.toHaveBeenCalled()
    release()
    await vi.waitFor(() => expect(answered).toEqual({ engine: 'live', reason: null }))
    expect(live.availability).toHaveBeenCalledWith({ type: 'run', id: 'run-1' })
    expect(speech.start).toHaveBeenCalledTimes(1)
  })

  it('startLive passes the session and offer, and rejects an offer that is not a non-empty string', async () => {
    const { live } = setup()
    await expect(invoke('orbit:voice:startLive', { type: 'run', id: 'run-1' }, 'v=0 offer')).resolves.toEqual({ sdpAnswer: 'v=0 answer' })
    expect(live.start).toHaveBeenCalledWith({ type: 'run', id: 'run-1' }, 'v=0 offer')
    await expect(invoke('orbit:voice:startLive', { type: 'run', id: 'run-1' }, '')).rejects.toThrow('Invalid offer')
    await expect(invoke('orbit:voice:startLive', { type: 'run', id: 'run-1' }, 42)).rejects.toThrow('Invalid offer')
    expect(live.start).toHaveBeenCalledTimes(1)
  })

  it('sttFinish passes the utterance id, and rejects one that is not a non-empty string', async () => {
    const { speech } = setup()
    await expect(invoke('orbit:voice:sttFinish', 'utt-1')).resolves.toBe('Turn on dark mode.')
    expect(speech.finish).toHaveBeenCalledWith('utt-1')
    await expect(invoke('orbit:voice:sttFinish', '')).rejects.toThrow('Invalid utterance')
    await expect(invoke('orbit:voice:sttFinish', 7)).rejects.toThrow('Invalid utterance')
    expect(speech.finish).toHaveBeenCalledTimes(1)
  })

  it("sttAudio passes exactly the bytes of the preload's Uint8Array, even a view into a larger buffer", () => {
    const { speech } = setup()
    const backing = new Uint8Array([9, 9, 1, 2, 3, 9, 9])
    send('orbit:voice:sttAudio', 'utt-1', backing.subarray(2, 5))
    expect(speech.audio).toHaveBeenCalledTimes(1)
    const [id, pcm] = speech.audio.mock.calls[0]!
    expect(id).toBe('utt-1')
    expect(Buffer.isBuffer(pcm)).toBe(true)
    expect([...pcm]).toEqual([1, 2, 3])
  })

  it('sttAudio drops audio that is not a Uint8Array, or has no utterance id', () => {
    const { speech } = setup()
    send('orbit:voice:sttAudio', 'utt-1', [1, 2, 3])
    send('orbit:voice:sttAudio', 'utt-1', 'AQID')
    send('orbit:voice:sttAudio', 'utt-1', new Uint16Array([1, 2]))
    send('orbit:voice:sttAudio', 'utt-1', new Uint8Array([1, 2]).buffer)
    send('orbit:voice:sttAudio', 5, new Uint8Array([1, 2]))
    expect(speech.audio).not.toHaveBeenCalled()
  })

  it('sttCancel cancels a string id and drops anything else', () => {
    const { speech } = setup()
    send('orbit:voice:sttCancel', 42)
    send('orbit:voice:sttCancel', 'utt-1')
    expect(speech.cancel).toHaveBeenCalledTimes(1)
    expect(speech.cancel).toHaveBeenCalledWith('utt-1')
  })
})

describe('registerVoiceIpc senders', () => {
  it('answers and listens only to the main frame of Orbit’s page', async () => {
    const { speech } = setup()
    const start = handlers.get('orbit:voice:sttStart')!
    const audio = listeners.get('orbit:voice:sttAudio')!
    for (const e of strangerEvents()) {
      expect(await start(e)).toBeUndefined()
      audio(e, 'utt-1', new Uint8Array([1, 2]))
    }
    expect(speech.start).not.toHaveBeenCalled()
    expect(speech.audio).not.toHaveBeenCalled()
    expect(await start(renderer.event)).toBe('utt-1')
    audio(renderer.event, 'utt-1', new Uint8Array([1, 2]))
    expect(speech.audio).toHaveBeenCalledTimes(1)
  })
})
