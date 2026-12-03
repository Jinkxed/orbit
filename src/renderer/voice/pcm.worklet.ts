import { PCM_PROCESSOR } from './pcm'
import type { PcmChunk, PcmOptions } from './pcm'

/**
 * The AudioWorklet that turns the mic into what on-device transcription reads: mono, downsampled to the rate the
 * node is given (STT_SAMPLE_RATE), signed 16-bit, posted in chunks of about 100 ms with each chunk's level for the
 * VAD. Built as its own asset (a `?worker&url` import), so it loads from 'self' under the page's CSP. The pure parts
 * are exported for tests, and the processor registers only inside a worklet scope.
 *
 * process() runs on the audio thread every 128 frames, so nothing there allocates: the scratch buffers are made up
 * front (and grow only if a block ever arrives larger than they were made for), and the one allocation left is each
 * chunk's ArrayBuffer, which is transferred to the page.
 */

/** The frames per process() call: the render quantum. */
const BLOCK = 128

/**
 * Downsamples a stream of blocks: each output sample is the mean of the input samples its window covers (a box
 * filter, enough against aliasing for speech), with the fractional position carried across blocks. `push` writes into
 * `out` and returns how many samples it wrote.
 */
export class Downsampler {
  private readonly ratio: number
  /** The samples carried from the last block, then the new block. */
  private buf: Float32Array
  private carry = 0
  private pos = 0
  /** What the last push wrote, from index 0. */
  out: Float32Array

  constructor(inRate: number, outRate: number, block = BLOCK) {
    this.ratio = inRate / outRate
    this.buf = new Float32Array(0)
    this.out = new Float32Array(0)
    this.fit(block)
  }

  push(input: Float32Array, length = input.length): number {
    if (this.carry + length > this.buf.length) this.fit(length)
    const buf = this.buf
    for (let i = 0; i < length; i++) buf[this.carry + i] = input[i]!
    const total = this.carry + length
    let n = 0
    let pos = this.pos
    while (pos + this.ratio <= total) {
      const from = Math.floor(pos)
      const to = Math.max(from + 1, Math.floor(pos + this.ratio))
      let sum = 0
      for (let i = from; i < to; i++) sum += buf[i]!
      this.out[n++] = sum / (to - from)
      pos += this.ratio
    }
    const keep = Math.floor(pos)
    buf.copyWithin(0, keep, total)
    this.carry = total - keep
    this.pos = pos - keep
    return n
  }

  /** Room for a block of `block` samples after the carry, which never reaches the ratio plus one. */
  private fit(block: number): void {
    const size = block + Math.ceil(this.ratio) + 1
    const buf = new Float32Array(size)
    buf.set(this.buf.subarray(0, this.carry))
    this.buf = buf
    this.out = new Float32Array(Math.ceil(size / this.ratio) + 1)
  }
}

/** Collects samples into chunks of `size`, each sent to `emit` as Int16 LE PCM with its RMS level. */
export class Chunker {
  private readonly buf: Float32Array
  private fill = 0

  constructor(
    size: number,
    private readonly emit: (chunk: PcmChunk) => void,
  ) {
    this.buf = new Float32Array(size)
  }

  push(samples: Float32Array, length = samples.length): void {
    for (let i = 0; i < length; i++) {
      this.buf[this.fill++] = samples[i]!
      if (this.fill === this.buf.length) {
        this.emit(toChunk(this.buf))
        this.fill = 0
      }
    }
  }
}

function toChunk(samples: Float32Array): PcmChunk {
  const pcm = new DataView(new ArrayBuffer(samples.length * 2))
  let sum = 0
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!))
    sum += s * s
    pcm.setInt16(i * 2, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true)
  }
  return { pcm: pcm.buffer, rms: Math.sqrt(sum / samples.length) }
}

/**
 * The mean of the input's channels (the mic may arrive as stereo), written into `into` (at least a channel long); a
 * single channel is returned as it is.
 */
export function mixDown(channels: Float32Array[], into: Float32Array): Float32Array {
  if (channels.length === 1) return channels[0]!
  const n = channels[0]!.length
  into.fill(0, 0, n)
  for (let c = 0; c < channels.length; c++) {
    const ch = channels[c]!
    for (let i = 0; i < n; i++) into[i]! += ch[i]! / channels.length
  }
  return into
}

// The worklet scope's globals, which the DOM types do not declare.
declare const sampleRate: number
declare const AudioWorkletProcessor: { new (): { readonly port: MessagePort } }
declare function registerProcessor(name: string, processor: new (options: { processorOptions: PcmOptions }) => object): void

if (typeof registerProcessor === 'function') {
  registerProcessor(
    PCM_PROCESSOR,
    class extends AudioWorkletProcessor {
      private readonly down: Downsampler
      private readonly chunker: Chunker
      private mono = new Float32Array(BLOCK)

      constructor(options: { processorOptions: PcmOptions }) {
        super()
        const { outRate, chunkMs } = options.processorOptions
        this.down = new Downsampler(sampleRate, outRate)
        this.chunker = new Chunker(Math.round((outRate * chunkMs) / 1000), (chunk) => this.port.postMessage(chunk, [chunk.pcm]))
      }

      process(inputs: Float32Array[][]): boolean {
        const channels = inputs[0]
        if (!channels || channels.length === 0) return true
        const length = channels[0]!.length
        if (length > this.mono.length) this.mono = new Float32Array(length)
        const n = this.down.push(mixDown(channels, this.mono), length)
        this.chunker.push(this.down.out, n)
        return true
      }
    },
  )
}
