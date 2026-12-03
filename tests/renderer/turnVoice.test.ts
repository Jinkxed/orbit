import { describe, expect, it } from 'vitest'
import { TurnVoice } from '../../src/renderer/voice/turnVoice'
import { deferred, fakeDeps, fakeVoiceBridge } from './voiceFakes'

const LOUD = 0.2

/** Lets the bridge's promises settle. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

async function setup() {
  const voice = fakeVoiceBridge()
  const env = fakeDeps()
  const finals: string[] = []
  const turn = new TurnVoice(voice.bridge, env.deps, { onState: () => {}, onFinal: (text) => void finals.push(text) })
  await turn.start()
  /** Chad says something and pauses: one utterance, opened and closed. */
  const utter = async () => {
    env.talk(LOUD, 3)
    await settle()
    env.pause()
    await settle()
  }
  return { voice, env, turn, finals, utter }
}

describe('TurnVoice: final texts in speech order', () => {
  it('a later utterance that transcribes first waits for the earlier one', async () => {
    const { voice, finals, utter } = await setup()
    const first = deferred<string>()
    voice.bridge.sttFinish.mockImplementationOnce(() => first.promise)
    voice.finals.set('u2', 'second')
    await utter()
    await utter()
    expect(voice.bridge.sttFinish.mock.calls.map(([id]) => id)).toEqual(['u1', 'u2'])
    expect(finals).toEqual([])
    first.resolve('first')
    await settle()
    expect(finals).toEqual(['first', 'second'])
  })

  it('an earlier utterance that fails does not hold back later ones', async () => {
    const { voice, turn, finals, utter } = await setup()
    const first = deferred<string>()
    voice.bridge.sttFinish.mockImplementationOnce(() => first.promise)
    voice.finals.set('u2', 'second')
    await utter()
    await utter()
    expect(finals).toEqual([])
    first.reject(new Error('Dictation timed out waiting for the final text'))
    await settle()
    expect(finals).toEqual(['second'])
    expect(turn.state.error).toBe('Dictation timed out waiting for the final text')
    expect(turn.state.hearing).toBe(false)
  })

  it('an earlier utterance with no words does not hold back later ones', async () => {
    const { voice, finals, utter } = await setup()
    const first = deferred<string>()
    voice.bridge.sttFinish.mockImplementationOnce(() => first.promise)
    voice.finals.set('u2', 'second')
    await utter()
    await utter()
    first.resolve('   ')
    await settle()
    expect(finals).toEqual(['second'])
  })

  it('an earlier utterance whose sttStart fails after it ended does not hold back later ones', async () => {
    const { voice, env, finals, utter } = await setup()
    const open = deferred<string>()
    voice.bridge.sttStart.mockImplementationOnce(() => open.promise)
    voice.finals.set('u1', 'second')
    // Ends before its id arrives.
    env.talk(LOUD, 3)
    env.pause()
    await utter()
    expect(finals).toEqual([])
    open.reject(new Error('orbit-speech is missing'))
    await settle()
    expect(finals).toEqual(['second'])
  })
})

describe('TurnVoice: stopping mid-flight', () => {
  it('an id that arrives after stop is cancelled, for an open utterance and an ended one', async () => {
    const { voice, env, turn } = await setup()
    const openOne = deferred<string>()
    const endedOne = deferred<string>()
    voice.bridge.sttStart.mockImplementationOnce(() => endedOne.promise).mockImplementationOnce(() => openOne.promise)
    // One utterance ended while waiting on its id, the next still open.
    env.talk(LOUD, 3)
    env.pause()
    env.talk(LOUD, 3)
    turn.stop()
    endedOne.resolve('ended')
    openOne.resolve('open')
    await settle()
    expect(voice.bridge.sttCancel.mock.calls.map(([id]) => id).sort()).toEqual(['ended', 'open'])
    expect(voice.bridge.sttAudio).not.toHaveBeenCalled()
    expect(voice.bridge.sttFinish).not.toHaveBeenCalled()
  })

  it('stop while the final text is pending sends nothing afterwards', async () => {
    const { voice, turn, finals, utter } = await setup()
    const final = deferred<string>()
    voice.bridge.sttFinish.mockImplementationOnce(() => final.promise)
    await utter()
    expect(voice.bridge.sttFinish).toHaveBeenCalledWith('u1')
    turn.stop()
    final.resolve('never sent')
    await settle()
    expect(finals).toEqual([])
  })
})

describe('TurnVoice: Orbit’s own speech is never Chad’s words', () => {
  it('barge-in only stops the speech; a new utterance opens on fresh speech after a quiet gap, with no audio from before', async () => {
    const { voice, env, turn } = await setup()
    turn.speak('A long answer.', null)
    expect(turn.state.speaking).toBe(true)
    // Loud and held 400 ms over the speech: barge-in.
    env.talk(LOUD, 4)
    expect(env.deps.speaker.cancel).toHaveBeenCalledTimes(1)
    expect(turn.state.speaking).toBe(false)
    const cancelledAt = env.chunks.length
    // What follows straight on (the speech's tail, or Chad mid-word) opens nothing.
    env.talk(LOUD, 10)
    // A gap shorter than 300 ms does not count.
    env.talk(0, 2)
    env.talk(LOUD, 3)
    await settle()
    expect(voice.bridge.sttStart).not.toHaveBeenCalled()
    expect(turn.state.hearing).toBe(false)
    // 300 ms of quiet, then fresh speech: a new utterance.
    env.talk(0, 3)
    env.talk(LOUD, 2)
    await settle()
    expect(voice.bridge.sttStart).toHaveBeenCalledTimes(1)
    const sent = voice.bridge.sttAudio.mock.calls.map(([, pcm]) => pcm)
    expect(sent.length).toBeGreaterThan(0)
    const before = new Set(env.chunks.slice(0, cancelledAt).map((c) => c.pcm))
    expect(sent.some((pcm) => before.has(pcm))).toBe(false)
  })

  it('a reply spoken while Chad is mid-utterance waits until the utterance is done', async () => {
    const { voice, env, turn } = await setup()
    const final = deferred<string>()
    voice.bridge.sttFinish.mockImplementationOnce(() => final.promise)
    env.talk(LOUD, 3)
    await settle()
    turn.speak('Done.', 'com.apple.voice.Ava')
    expect(env.deps.speaker.speak).not.toHaveBeenCalled()
    expect(turn.state.speaking).toBe(false)
    env.pause()
    await settle()
    // Ended, still being transcribed.
    expect(env.deps.speaker.speak).not.toHaveBeenCalled()
    final.resolve('and the docs')
    await settle()
    expect(env.deps.speaker.speak).toHaveBeenCalledTimes(1)
    expect(env.spoken[0]).toMatchObject({ text: 'Done.', voiceURI: 'com.apple.voice.Ava' })
    expect(turn.state.speaking).toBe(true)
  })

  it('a reply waiting on an utterance is dropped when voice ends', async () => {
    const { env, turn } = await setup()
    env.talk(LOUD, 3)
    await settle()
    turn.speak('Done.', null)
    turn.stop()
    env.pause()
    await settle()
    expect(env.deps.speaker.speak).not.toHaveBeenCalled()
  })
})

describe('TurnVoice: a pause mid-thought does not send', () => {
  it('quiet just short of the end keeps the utterance open, so one thought goes out as one message', async () => {
    const { voice, env, finals } = await setup()
    voice.finals.set('u1', 'ship the release after the tests pass')
    env.talk(LOUD, 3)
    await settle()
    env.breathe()
    env.talk(LOUD, 3)
    env.breathe()
    await settle()
    expect(voice.bridge.sttStart).toHaveBeenCalledTimes(1)
    expect(voice.bridge.sttFinish).not.toHaveBeenCalled()
    env.pause()
    await settle()
    expect(finals).toEqual(['ship the release after the tests pass'])
  })
})

describe('TurnVoice: mute', () => {
  it('muting mid-utterance closes it and its words still go; muted, nothing is heard until unmuted', async () => {
    const { voice, env, turn, finals } = await setup()
    voice.finals.set('u1', 'that is all')
    env.talk(LOUD, 3)
    await settle()
    turn.setMuted(true)
    expect(voice.bridge.sttFinish).toHaveBeenCalledWith('u1')
    await settle()
    expect(finals).toEqual(['that is all'])
    env.talk(LOUD, 10)
    env.pause()
    await settle()
    expect(voice.bridge.sttStart).toHaveBeenCalledTimes(1)
    turn.setMuted(false)
    env.talk(0, 3)
    env.talk(LOUD, 3)
    await settle()
    expect(voice.bridge.sttStart).toHaveBeenCalledTimes(2)
  })

  it('muting keeps voice on: a reply is still spoken', async () => {
    const { env, turn } = await setup()
    turn.setMuted(true)
    turn.speak('Done.', null)
    expect(env.spoken.map((s) => s.text)).toEqual(['Done.'])
  })
})
