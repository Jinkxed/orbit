/** The name the PCM worklet registers its processor under. */
export const PCM_PROCESSOR = 'orbit-pcm'

/** What the worklet posts: one chunk of Int16 LE PCM and its RMS level (samples in [-1, 1]). */
export interface PcmChunk {
  pcm: ArrayBuffer
  rms: number
}

/** The worklet node's processorOptions. */
export interface PcmOptions {
  outRate: number
  chunkMs: number
}
