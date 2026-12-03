import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { STT_SAMPLE_RATE, type VoiceEvent } from '../../src/shared/voice'
import { DeviceSpeech, speechBinaryPath } from '../../src/main/voice/speech'

/** The PCM samples of a WAV file: the bytes of its data chunk. */
function wavData(wav: Buffer): Buffer {
  let at = 12
  while (at + 8 <= wav.length) {
    const id = wav.toString('ascii', at, at + 4)
    const size = wav.readUInt32LE(at + 4)
    if (id === 'data') return wav.subarray(at + 8, at + 8 + size)
    at += 8 + size + (size % 2)
  }
  throw new Error('No data chunk in the WAV file')
}

// Builds the real orbit-speech helper and transcribes a clip spoken by `say`, streamed in 100 ms chunks.
describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('orbit-speech (live)', () => {
  const root = resolve(__dirname, '../..')
  const folder = mkdtempSync(join(tmpdir(), 'orbit-live-speech-'))

  beforeAll(() => execFileSync('node', [join(root, 'scripts/build-speech.mjs')], { stdio: 'inherit' }))
  afterAll(() => rmSync(folder, { recursive: true, force: true }))

  it('transcribes spoken audio with partials before the final text', async () => {
    const wav = join(folder, 'clip.wav')
    const sentence = 'Please open the settings panel and turn on dark mode for the orbit board'
    execFileSync('say', ['-o', wav, `--data-format=LEI16@${STT_SAMPLE_RATE}`, sentence])
    const pcm = wavData(readFileSync(wav))
    expect(pcm.length).toBeGreaterThan(STT_SAMPLE_RATE) // more than half a second of 16-bit audio

    const events: VoiceEvent[] = []
    let firstPartialAt = 0
    const started = performance.now()
    const speech = new DeviceSpeech({
      binary: speechBinaryPath(root),
      send: (e) => {
        if (!firstPartialAt && e.kind === 'stt.text') firstPartialAt = performance.now() - started
        events.push(e)
      },
    })
    try {
      const id = await speech.start()
      const chunk = (STT_SAMPLE_RATE / 10) * 2
      for (let at = 0; at < pcm.length; at += chunk) {
        speech.audio(id, pcm.subarray(at, at + chunk))
        await new Promise((r) => setTimeout(r, 100))
      }
      const text = await speech.finish(id)
      // What the renderer had seen when the final text came back: the partials only, since the final is finish's result.
      const mine = events.filter((e) => 'id' in e && e.id === id)
      const total = Math.round(performance.now() - started)
      console.log(`orbit-speech: "${text}" first partial ${Math.round(firstPartialAt)} ms, final ${total} ms`)

      const words = text.toLowerCase()
      for (const word of ['settings', 'panel', 'dark mode', 'orbit board']) expect(words).toContain(word)
      expect(mine.some((e) => e.kind === 'stt.error')).toBe(false)
      expect(mine.some((e) => e.kind === 'stt.text' && e.text.length > 0)).toBe(true)
    } finally {
      speech.cancelAll()
    }
  })

  it('finishes with empty text when no audio was sent', async () => {
    const speech = new DeviceSpeech({ binary: speechBinaryPath(root), send: () => {} })
    try {
      const id = await speech.start()
      await expect(speech.finish(id)).resolves.toBe('')
    } finally {
      speech.cancelAll()
    }
  })
})
