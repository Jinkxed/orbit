import { afterEach, describe, expect, it, vi } from 'vitest'
import { Chunker, Downsampler, mixDown } from '../../src/renderer/voice/pcm.worklet'
import { PCM_PROCESSOR } from '../../src/renderer/voice/pcm'
import type { PcmChunk, PcmOptions } from '../../src/renderer/voice/pcm'
import { createVad, VAD_DEFAULTS } from '../../src/renderer/voice/vad'

const LOUD = 0.2
const QUIET = 0.001
/** Above the normal start level, below the barge-in level. */
const MEDIUM = 0.05

/** Pushes `n` 50 ms frames at `rms` and returns the events that came out. */
function frames(vad: ReturnType<typeof createVad>, rms: number, n: number, speaking = false) {
  const events: string[] = []
  for (let i = 0; i < n; i++) {
    const e = vad.push(rms, 50, speaking)
    if (e) events.push(e)
  }
  return events
}

describe('energy VAD', () => {
  it('the defaults: 150 ms to start, 3 s to end (a pause mid-thought does not send), a louder and longer bar while Orbit speaks', () => {
    expect(VAD_DEFAULTS.startMs).toBe(150)
    expect(VAD_DEFAULTS.endMs).toBe(3000)
    expect(VAD_DEFAULTS.bargeStartMs).toBe(400)
    expect(VAD_DEFAULTS.bargeThreshold).toBeGreaterThan(VAD_DEFAULTS.threshold)
    expect(MEDIUM).toBeGreaterThan(VAD_DEFAULTS.threshold)
    expect(MEDIUM).toBeLessThan(VAD_DEFAULTS.bargeThreshold)
  })

  it('speech starts once the level holds above the threshold for 150 ms', () => {
    const vad = createVad()
    expect(frames(vad, LOUD, 2)).toEqual([])
    expect(frames(vad, LOUD, 1)).toEqual(['start'])
    // In speech: more of it starts nothing new.
    expect(frames(vad, LOUD, 10)).toEqual([])
  })

  it('a dip below the threshold restarts the hold: clicks and short bursts never start speech', () => {
    const vad = createVad()
    for (let i = 0; i < 10; i++) expect(frames(vad, LOUD, 2).concat(frames(vad, QUIET, 1))).toEqual([])
  })

  it('the utterance ends after 3 s below the threshold; a word in between keeps it going', () => {
    const vad = createVad()
    frames(vad, LOUD, 3)
    expect(frames(vad, QUIET, 59)).toEqual([])
    expect(frames(vad, LOUD, 1)).toEqual([])
    expect(frames(vad, QUIET, 59)).toEqual([])
    expect(frames(vad, QUIET, 1)).toEqual(['end'])
    // Out of speech: more quiet ends nothing.
    expect(frames(vad, QUIET, 30)).toEqual([])
    // And the next utterance can start.
    expect(frames(vad, LOUD, 3)).toEqual(['start'])
  })

  it('barge-in: while Orbit speaks, a medium level never starts speech', () => {
    const vad = createVad()
    expect(frames(vad, MEDIUM, 40, true)).toEqual([])
    // The same level starts speech at once when Orbit is quiet.
    expect(frames(vad, MEDIUM, 3, false)).toEqual(['start'])
  })

  it('barge-in: while Orbit speaks, a loud level must hold 400 ms', () => {
    const vad = createVad()
    expect(frames(vad, LOUD, 7, true)).toEqual([])
    expect(frames(vad, LOUD, 1, true)).toEqual(['start'])
  })

  it('once speech started, the end uses the normal threshold even while Orbit speaks', () => {
    const vad = createVad()
    frames(vad, LOUD, 8, true)
    // Medium is speech (above the normal threshold), so it does not end the utterance.
    expect(frames(vad, MEDIUM, 30, true)).toEqual([])
    expect(frames(vad, QUIET, 60, true)).toEqual(['end'])
  })
})

describe('PCM worklet parts', () => {
  /** What a push wrote, as numbers (read after the push: a larger block replaces `out`). */
  const pushed = (down: Downsampler, input: number[]) => {
    const n = down.push(Float32Array.from(input))
    return Array.from(down.out.subarray(0, n))
  }

  it('downsamples 48 kHz to 16 kHz by averaging each window of three samples, across block edges', () => {
    const down = new Downsampler(48_000, 16_000)
    expect(pushed(down, [0.3, 0.6, 0.9, 0.1, 0.2]).map((x) => +x.toFixed(4))).toEqual([0.6])
    // The two left over join the next block.
    expect(pushed(down, [0.3, 1, 1, 1, -1]).map((x) => +x.toFixed(4))).toEqual([0.2, 1])
  })

  it('keeps the rate over many blocks, including a fractional ratio (44.1 kHz)', () => {
    const down = new Downsampler(44_100, 16_000)
    let out = 0
    for (let i = 0; i < 100; i++) out += down.push(new Float32Array(441))
    // One second in, 16,000 out, give or take the one sample still waiting.
    expect(Math.abs(out - 16_000)).toBeLessThanOrEqual(1)
  })

  it('writes into the same output buffer every push, at the render quantum', () => {
    const down = new Downsampler(48_000, 16_000)
    const out = down.out
    for (let i = 0; i < 10; i++) down.push(new Float32Array(128))
    expect(down.out).toBe(out)
  })

  it('is a pass-through at the same rate, and reads only the length it is given', () => {
    const down = new Downsampler(16_000, 16_000)
    expect(pushed(down, [0.5, -0.25])).toEqual([0.5, -0.25])
    expect(Array.from(down.out.subarray(0, down.push(Float32Array.from([0.75, 9, 9]), 1)))).toEqual([0.75])
  })

  it('chunks into Int16 LE with each chunk level, clipping past full scale', () => {
    const chunks: PcmChunk[] = []
    const chunker = new Chunker(4, (c) => chunks.push(c))
    chunker.push(Float32Array.from([1, -1, 0]))
    expect(chunks).toEqual([])
    chunker.push(Float32Array.from([2, 0.5, 0.5, 0.5]))
    expect(chunks).toHaveLength(1)
    const [chunk] = chunks
    const view = new DataView(chunk!.pcm)
    expect(chunk!.pcm.byteLength).toBe(8)
    expect([0, 1, 2, 3].map((i) => view.getInt16(i * 2, true))).toEqual([32767, -32768, 0, 32767])
    // RMS of 1, -1, 0, 1 (the 2 clipped to 1).
    expect(chunk!.rms).toBeCloseTo(Math.sqrt(3 / 4), 6)
    // 0.5 x3 wait for the next chunk; only the length given is read.
    chunker.push(Float32Array.from([0.5, 9]), 1)
    expect(chunks).toHaveLength(2)
    expect(chunks[1]!.rms).toBeCloseTo(0.5, 6)
    // Each chunk has its own buffer, to transfer.
    expect(chunks[1]!.pcm).not.toBe(chunks[0]!.pcm)
  })

  it('keeps the carried samples when a block larger than it was made for arrives', () => {
    const down = new Downsampler(48_000, 16_000, 4)
    expect(pushed(down, [0.3, 0.6, 0.9, 0.1, 0.2]).map((x) => +x.toFixed(4))).toEqual([0.6])
    // 0.1 and 0.2 are carried into the larger buffer and open the first window.
    const out = pushed(down, [0.3, 1, 1, 1, -1, -1, -1, 0.5, 0.5, 0.5])
    expect(out.map((x) => +x.toFixed(4))).toEqual([0.2, 1, -1, 0.5])
  })

  it('mixes stereo down to mono into the scratch buffer', () => {
    const into = new Float32Array(4)
    const mixed = mixDown([Float32Array.from([1, 0]), Float32Array.from([0, -1])], into)
    expect(mixed).toBe(into)
    expect(Array.from(into.subarray(0, 2))).toEqual([0.5, -0.5])
    const mono = Float32Array.from([0.1])
    expect(mixDown([mono], into)).toBe(mono)
  })
})

describe('the registered PCM processor', () => {
  type Processor = { process(inputs: Float32Array[][]): boolean }

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  /** Loads the worklet in a fake worklet scope at `rate`; one output sample per chunk, so every sample is posted. */
  async function load(rate: number) {
    const posted: { chunk: PcmChunk; transfer: Transferable[] }[] = []
    let registered: { name: string; ctor: new (options: { processorOptions: PcmOptions }) => Processor } | null = null
    vi.stubGlobal('sampleRate', rate)
    vi.stubGlobal(
      'AudioWorkletProcessor',
      class {
        readonly port = { postMessage: (chunk: PcmChunk, transfer: Transferable[]) => posted.push({ chunk, transfer }) }
      },
    )
    vi.stubGlobal('registerProcessor', (name: string, ctor: never) => (registered = { name, ctor }))
    vi.resetModules()
    await import('../../src/renderer/voice/pcm.worklet')
    expect(registered).not.toBeNull()
    const { name, ctor } = registered!
    const processor = new ctor({ processorOptions: { outRate: 16_000, chunkMs: 1000 / 16_000 } })
    /** Every sample posted so far, as Int16 values. */
    const samples = () =>
      posted.flatMap(({ chunk }) => {
        const view = new DataView(chunk.pcm)
        return Array.from({ length: chunk.pcm.byteLength / 2 }, (_, i) => view.getInt16(i * 2, true))
      })
    return { name, processor, posted, samples }
  }

  /** `n` frames repeating `pattern`. */
  const frames = (pattern: number[], n: number) => Float32Array.from({ length: n }, (_, i) => pattern[i % pattern.length]!)

  it('registers under its name, and an empty input keeps it alive without posting', async () => {
    const { name, processor, posted } = await load(48_000)
    expect(name).toBe(PCM_PROCESSOR)
    expect(processor.process([])).toBe(true)
    expect(processor.process([[]])).toBe(true)
    expect(posted).toEqual([])
  })

  it('mixes stereo down, downsamples and posts each chunk with its buffer transferred', async () => {
    const { processor, posted, samples } = await load(48_000)
    // Left at full scale for a window then silent, right silent: the mean is half scale, then nothing.
    const left = frames([1, 1, 1, 0, 0, 0], 128)
    const right = frames([0], 128)
    expect(processor.process([[left, right]])).toBe(true)
    // 128 frames at 48 kHz: 42 samples at 16 kHz, two left waiting.
    expect(samples()).toHaveLength(42)
    expect(new Set(samples())).toEqual(new Set([Math.round(0.5 * 0x7fff), 0]))
    expect(samples().slice(0, 4)).toEqual([16384, 0, 16384, 0])
    expect(posted.every(({ chunk, transfer }) => transfer.length === 1 && transfer[0] === chunk.pcm)).toBe(true)
  })

  it('grows its scratch buffer for a larger block, and reads only each block’s own length afterwards', async () => {
    const { processor, samples } = await load(48_000)
    // A stereo block three times the render quantum, then a normal one: (384 + 128) / 3 samples out, none lost.
    processor.process([[frames([0.25], 384), frames([0.75], 384)]])
    expect(samples()).toHaveLength(128)
    processor.process([[frames([-0.5], 128), frames([-0.5], 128)]])
    const all = samples()
    expect(all).toHaveLength(170)
    expect(all.slice(0, 128).every((s) => s === Math.round(0.5 * 0x7fff))).toBe(true)
    expect(all.slice(128).every((s) => s === Math.round(-0.5 * 0x8000))).toBe(true)
  })

  it('a mono input goes straight through', async () => {
    const { processor, samples } = await load(16_000)
    processor.process([[Float32Array.from([0.5, -0.5, 0])]])
    expect(samples()).toEqual([Math.round(0.5 * 0x7fff), Math.round(-0.5 * 0x8000), 0])
  })
})
