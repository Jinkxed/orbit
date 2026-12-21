import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ThreadView } from '../../src/renderer/thread/ThreadView'
import { VoiceDepsProvider } from '../../src/renderer/voice/deps'
import { useVoiceFollow, useVoiceFor, VoiceProvider } from '../../src/renderer/voice/VoiceProvider'
import { holdReply, sessionKey } from '../../src/shared/thread'
import type { SessionRef, SessionThread } from '../../src/shared/thread'
import { PROVIDER_TRAITS } from '../../src/shared/providerTraits'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'
import type { VoiceStart } from '../../src/renderer/views'
import { memorySettings, run } from './helpers'
import { fakeDeps, fakeVoiceBridge } from './voiceFakes'

const REF: SessionRef = { type: 'run', id: 'r1' }

function thread(items: NonNullable<SessionThread['thread']>['items'], working = false, ref: SessionRef = REF): SessionThread {
  return {
    ref,
    provider: 'claude',
    title: 'Tidy the release script',
    sync: null,
    renamable: true,
    folder: '~/work/harbor',
    extraFolders: [],
    status: { text: 'Finished', tone: 'tertiary' },
    working,
    stoppable: PROVIDER_TRAITS.claude.stoppable,
    shell: PROVIDER_TRAITS.claude.shell,
    thread: { items },
    run: ref.type === 'run' ? run({ id: ref.id, provider: 'claude' }) : null,
    pending: [],
    approvals: [],
    opensIn: null,
    resumeCommand: null,
    reply: { mode: 'continue', message: null },
    held: [],
    shells: [],
    statusKind: null,
    sessionLink: null,
    shellsKey: 'run:r1',
    queued: [],
    tasks: null,
  }
}

describe('voice in the thread view', () => {
  it('talks to the session: the spoken reply goes through sessions.reply and the next final answer is spoken', async () => {
    let current = thread([
      { kind: 'user', id: 'u1', text: 'Tidy the release script', at: null },
      { kind: 'assistant', id: 'a1', text: 'Done.', at: null },
    ])
    const listeners = new Set<(e: ChangeEvent) => void>()
    const emit = (e: ChangeEvent) => listeners.forEach((cb) => cb(e))
    const voice = fakeVoiceBridge()
    voice.bridge.availability.mockResolvedValue({ engine: 'turns', reason: null })
    voice.finals.set('u1', 'now bump the version')
    const env = fakeDeps()
    const bridge = {
      sessions: {
        previews: async () => [],
        thread: vi.fn(async () => current),
        watch: vi.fn(async () => {}),
        unwatch: vi.fn(async () => {}),
        reply: vi.fn(async (ref: SessionRef) => ref),
      },
      runs: { interrupt: vi.fn(async () => {}), markSeen: vi.fn(async () => {}), proposals: vi.fn(async () => []), answerProposal: vi.fn(async () => false) },
      settings: memorySettings({ 'voice.speak.voice': 'com.apple.voice.Ava' }),
      voice: voice.bridge,
      onChange: (cb: (e: ChangeEvent) => void) => {
        listeners.add(cb)
        return () => void listeners.delete(cb)
      },
    } as unknown as OrbitBridge
    render(
      <VoiceDepsProvider value={env.deps}>
        <ThreadView bridge={bridge} sessionRef={REF} onShow={() => {}} />
      </VoiceDepsProvider>,
    )
    const mic = await screen.findByRole('button', { name: /^(Start voice|End voice)$/ })
    await act(async () => fireEvent.click(mic))
    expect(voice.bridge.availability).toHaveBeenCalledWith(REF)
    // Talk only once the mic is open (Listening): speech before then reaches no mic and is dropped, which under load
    // left the recognizer waiting for words that never came.
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Listening$/))
    act(() => env.talk(0.2, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => env.pause())
    await waitFor(() => expect(bridge.sessions.reply).toHaveBeenCalledWith(REF, 'now bump the version', []))

    // The session works on it, then finishes with a new answer.
    const working = [...current.thread!.items, { kind: 'user' as const, id: 'u2', text: 'now bump the version', at: null }]
    current = thread(working, true)
    await act(async () => emit({ kind: 'thread', key: 'run:r1' } as ChangeEvent))
    expect(env.deps.speaker.speak).not.toHaveBeenCalled()
    current = thread([...working, { kind: 'assistant', id: 'a2', text: 'Bumped to 1.4.0.', at: null }])
    await act(async () => emit({ kind: 'thread', key: 'run:r1' } as ChangeEvent))
    await waitFor(() => expect(env.spoken[0]).toMatchObject({ text: 'Bumped to 1.4.0.', voiceURI: 'com.apple.voice.Ava' }))
  })
})

const OUTSIDE: SessionRef = { type: 'outside', id: 'o1' }
const MOVED: SessionRef = { type: 'run', id: 'r9' }
/** Another session in the same card, a family tab away. */
const SIBLING: SessionRef = { type: 'run', id: 'r2' }

/**
 * The thread views as App shows them: keyed by session under one VoiceProvider, following onShow, and Board leaving
 * them (the provider goes with them). `threads` is what each session reads as now; a session without an entry has not loaded yet.
 */
function moving(
  start: SessionRef = OUTSIDE,
  prepare: (voice: ReturnType<typeof fakeVoiceBridge>) => void = () => {},
  /** The words `start` was just started with by voice: the navigation's intent, as App passes it. */
  startedBy: VoiceStart | null = null,
  /** Render under React's StrictMode, as main.tsx does (effects run twice in development). */
  strict = false,
) {
  let go: (ref: SessionRef | null) => void = () => {}
  const threads = new Map<string, SessionThread>()
  const waiting = new Map<string, () => void>()
  const listeners = new Set<(e: ChangeEvent) => void>()
  const voice = fakeVoiceBridge()
  prepare(voice)
  const env = fakeDeps()
  const bridge = {
    sessions: {
      previews: async () => [],
      thread: vi.fn(async (ref: SessionRef) => {
        const key = sessionKey(ref)
        if (!threads.has(key)) await new Promise<void>((resolve) => waiting.set(key, resolve))
        return threads.get(key)!
      }),
      watch: vi.fn(async () => {}),
      unwatch: vi.fn(async () => {}),
      // A reply to the outside session goes out as a run, which the view moves to.
      reply: vi.fn(async (ref: SessionRef) => (ref.type === 'outside' ? MOVED : ref)),
      childDefaults: vi.fn(async (parent: SessionRef) => ({
        parent,
        provider: 'claude',
        model: 'claude-opus-5-5',
        folder: '/Users/me/work/harbor',
        forkBlocked: { claude: null, codex: null },
        live: false,
      })),
      folders: vi.fn(async () => ['/Users/me/work/harbor']),
      chooseFolder: vi.fn(async () => null),
      // A new child session started from the card is the run r5.
      start: vi.fn(async () => run({ id: 'r5', provider: 'claude' })),
    },
    runs: { interrupt: vi.fn(async () => {}), markSeen: vi.fn(async () => {}), proposals: vi.fn(async () => []), answerProposal: vi.fn(async () => false) },
    // Sessions started from a composer stay where Chad is unless started by voice.
    settings: memorySettings({ 'composer.openStarted': 'stay' }),
    voice: voice.bridge,
    onChange: (cb: (e: ChangeEvent) => void) => {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
  } as unknown as OrbitBridge

  function Views() {
    const [ref, setRef] = useState<SessionRef | null>(start)
    const [intent, setIntent] = useState<VoiceStart | null>(startedBy)
    // Any navigation clears an intent not yet used, as App's select does.
    const show = (next: SessionRef | null, voice: VoiceStart | null = null) => {
      setRef(next)
      setIntent(voice)
    }
    go = show
    if (!ref) return <p>Board</p>
    return (
      <VoiceProvider bridge={bridge} session={ref} startedBy={intent} onStartedBy={() => setIntent(null)}>
        <button onClick={() => show(null)}>Home</button>
        <ThreadView
          key={sessionKey(ref)}
          bridge={bridge}
          sessionRef={ref}
          onShow={(next) => show(next)}
          onStarted={(next, _title, voice) => show(next, voice ?? null)}
          parent={ref}
        />
      </VoiceProvider>
    )
  }

  const app = (
    <VoiceDepsProvider value={env.deps}>
      <Views />
    </VoiceDepsProvider>
  )
  render(strict ? <StrictMode>{app}</StrictMode> : app)
  return {
    voice,
    env,
    bridge,
    /** A session's thread changed to `next`; a session still loading gets it as its first read. */
    async show(ref: SessionRef, next: SessionThread) {
      const key = sessionKey(ref)
      threads.set(key, next)
      waiting.get(key)?.()
      waiting.delete(key)
      await act(async () => {
        for (const cb of [...listeners]) cb({ kind: 'thread', key } as ChangeEvent)
      })
    },
    async emit(e: ChangeEvent) {
      await act(async () => {
        for (const cb of [...listeners]) cb(e)
      })
    },
    /** The view moves to another session the way a family tab does: no reply behind it. */
    async go(ref: SessionRef) {
      await act(async () => go(ref))
    },
    /** Chad says `words` and pauses. */
    async say(words: string) {
      const before = voice.bridge.sttStart.mock.calls.length
      voice.finals.set(`u${before + 1}`, words)
      act(() => env.talk(0.2, 3))
      await waitFor(() => expect(voice.bridge.sttAudio.mock.calls.some(([id]) => id === `u${before + 1}`)).toBe(true))
      act(() => env.pause())
    },
  }
}

const outsideThread = thread(
  [
    { kind: 'user', id: 'u1', text: 'Tidy the release script', at: null },
    { kind: 'assistant', id: 'a1', text: 'Done.', at: null },
  ],
  false,
  OUTSIDE,
)

describe('voice across thread views', () => {
  it('a spoken reply that moves the view to a new run keeps voice on and speaks the run’s answer', async () => {
    const { voice, env, bridge, show, say } = moving()
    await show(OUTSIDE, outsideThread)
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: /^(Start voice|End voice)$/ })))
    expect(voice.bridge.availability).toHaveBeenCalledWith(OUTSIDE)
    await say('now bump the version')
    await waitFor(() => expect(bridge.sessions.reply).toHaveBeenCalledWith(OUTSIDE, 'now bump the version', []))

    // The view moved: the run's thread loads, first with the earlier history under its own ids, then working.
    const history = outsideThread.thread!.items.map((item) => ({ ...item, id: `r-${item.id}` }))
    await show(MOVED, thread(history, false, MOVED))
    expect(await screen.findByRole('button', { name: 'End voice' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(/^Turn by turn · Listening$/)
    const asked = [...history, { kind: 'user' as const, id: 'r-u2', text: 'now bump the version', at: null }]
    await show(MOVED, thread(asked, true, MOVED))
    expect(env.deps.speaker.speak).not.toHaveBeenCalled()
    await show(MOVED, thread([...asked, { kind: 'assistant', id: 'r-a2', text: 'Bumped to 1.4.0.', at: null }], false, MOVED))
    await waitFor(() => expect(env.spoken[0]?.text).toBe('Bumped to 1.4.0.'))
    // The mic stayed open the whole way.
    expect(env.deps.openMic).toHaveBeenCalledTimes(1)
    expect(env.micStop).not.toHaveBeenCalled()
  })

  it('words finished while the next thread view loads go to it', async () => {
    const { voice, bridge, show, say } = moving()
    await show(OUTSIDE, outsideThread)
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: /^(Start voice|End voice)$/ })))
    await say('now bump the version')
    await waitFor(() => expect(bridge.sessions.reply).toHaveBeenCalledTimes(1))
    // The run's thread has not loaded: no composer to take the words yet.
    await waitFor(() => expect(screen.queryByRole('button', { name: /voice/i })).not.toBeInTheDocument())
    await say('and tag it')
    await waitFor(() => expect(voice.bridge.sttFinish).toHaveBeenCalledTimes(2))
    expect(bridge.sessions.reply).toHaveBeenCalledTimes(1)
    // Once it loads, its composer takes them as it would any spoken reply.
    await show(MOVED, thread([], true, MOVED))
    await waitFor(() => expect(bridge.sessions.reply).toHaveBeenLastCalledWith(MOVED, 'and tag it', []))
    expect(bridge.sessions.reply).toHaveBeenCalledTimes(2)
  })

  it('live voice ends when the view moves to another session: main holds it for the one it started on', async () => {
    const { voice, emit, show } = moving()
    voice.bridge.availability.mockResolvedValueOnce({ engine: 'live', reason: null })
    await show(OUTSIDE, outsideThread)
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: /^(Start voice|End voice)$/ })))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Live voice · Listening'))
    await emit({ kind: 'thread', key: 'outside:o1', movedTo: MOVED } as ChangeEvent)
    expect(voice.bridge.stopLive).toHaveBeenCalledWith(OUTSIDE)
    await show(MOVED, thread([], false, MOVED))
    expect(await screen.findByRole('button', { name: 'Start voice' })).toBeInTheDocument()
  })

  it('New Child Session ends voice: its composer takes the mic to start the new session', async () => {
    const { env, show } = moving()
    await show(OUTSIDE, outsideThread)
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: /^(Start voice|End voice)$/ })))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Listening$/))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'New child session' })))
    await waitFor(() => expect(env.micStop).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('button', { name: 'Start voice' })).toBeInTheDocument()
  })

  it('back to the board ends voice', async () => {
    const { env, show } = moving()
    await show(OUTSIDE, outsideThread)
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: /^(Start voice|End voice)$/ })))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Listening$/))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Home' })))
    expect(env.micStop).toHaveBeenCalledTimes(1)
  })

  it('a reply to an outside session speaks the run’s answer when its first read already holds it', async () => {
    const { env, bridge, show, say } = moving()
    await show(OUTSIDE, outsideThread)
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: /^(Start voice|End voice)$/ })))
    await say('now bump the version')
    await waitFor(() => expect(bridge.sessions.reply).toHaveBeenCalledWith(OUTSIDE, 'now bump the version', []))
    // The run finished before its thread was first read: history, the reply, and its answer.
    const history = outsideThread.thread!.items.map((item) => ({ ...item, id: `r-${item.id}` }))
    await show(
      MOVED,
      thread(
        [
          ...history,
          { kind: 'user', id: 'r-u2', text: 'now bump the version', at: null },
          { kind: 'assistant', id: 'r-a2', text: 'Bumped to 1.4.0.', at: null },
        ],
        false,
        MOVED,
      ),
    )
    await waitFor(() => expect(env.spoken.map((s) => s.text)).toEqual(['Bumped to 1.4.0.']))
  })

  it('a reply held for an outside session that goes out later moves voice with it', async () => {
    const { env, emit, show } = moving()
    await show(OUTSIDE, outsideThread)
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: /^(Start voice|End voice)$/ })))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Listening$/))
    await emit({ kind: 'thread', key: 'outside:o1', movedTo: MOVED } as ChangeEvent)
    await show(MOVED, thread([], true, MOVED))
    expect(await screen.findByRole('button', { name: 'End voice' })).toBeInTheDocument()
    expect(env.micStop).not.toHaveBeenCalled()
  })

  it('replies held for an outside session go out joined: the answer to the joined message is spoken in the run it moved to', async () => {
    const { env, bridge, emit, show, say } = moving()
    // The outside session is busy: each reply is held there, and the view stays.
    vi.mocked(bridge.sessions.reply).mockImplementation(async (ref) => ref)
    await show(OUTSIDE, outsideThread)
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: /^(Start voice|End voice)$/ })))
    await say('run the tests')
    await waitFor(() => expect(bridge.sessions.reply).toHaveBeenCalledWith(OUTSIDE, 'run the tests', []))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Listening$/))
    await say('and update the docs')
    await waitFor(() => expect(bridge.sessions.reply).toHaveBeenCalledWith(OUTSIDE, 'and update the docs', []))
    // Main sends them as one message once the session may be replied to, and the view moves to the run it continues in.
    const sent = holdReply(holdReply(null, { text: 'run the tests', images: [] }), { text: 'and update the docs', images: [] }).text
    await emit({ kind: 'thread', key: 'outside:o1', movedTo: MOVED, sent })
    const history = outsideThread.thread!.items.map((item) => ({ ...item, id: `r-${item.id}` }))
    const asked = [...history, { kind: 'user' as const, id: 'r-u2', text: sent, at: null }]
    await show(MOVED, thread(asked, true, MOVED))
    await show(MOVED, thread([...asked, { kind: 'assistant', id: 'r-a2', text: 'Tests pass and the docs are updated.', at: null }], false, MOVED))
    await waitFor(() => expect(env.spoken.map((s) => s.text)).toEqual(['Tests pass and the docs are updated.']))
    expect(env.micStop).not.toHaveBeenCalled()
  })

  it('replies held for an outside session that go out joined into the same session: the answer to the joined message is spoken', async () => {
    const { env, bridge, emit, show, say } = moving()
    vi.mocked(bridge.sessions.reply).mockImplementation(async (ref) => ref)
    await show(OUTSIDE, outsideThread)
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: /^(Start voice|End voice)$/ })))
    await say('run the tests')
    await waitFor(() => expect(bridge.sessions.reply).toHaveBeenCalledWith(OUTSIDE, 'run the tests', []))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Listening$/))
    await say('and update the docs')
    await waitFor(() => expect(bridge.sessions.reply).toHaveBeenCalledWith(OUTSIDE, 'and update the docs', []))
    const sent = holdReply(holdReply(null, { text: 'run the tests', images: [] }), { text: 'and update the docs', images: [] }).text
    const asked = [...outsideThread.thread!.items, { kind: 'user' as const, id: 'u2', text: sent, at: null }]
    await emit({ kind: 'thread', key: 'outside:o1', movedTo: OUTSIDE, sent })
    await show(OUTSIDE, thread([...asked, { kind: 'assistant', id: 'a2', text: 'Tests pass and the docs are updated.', at: null }], false, OUTSIDE))
    await waitFor(() => expect(env.spoken.map((s) => s.text)).toEqual(['Tests pass and the docs are updated.']))
  })

  it('switching to another session without a reply ends turn-by-turn voice', async () => {
    const { env, show, go } = moving(REF)
    await show(REF, thread([{ kind: 'user', id: 'u1', text: 'Tidy it', at: null }, { kind: 'assistant', id: 'a1', text: 'Done.', at: null }]))
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: /^(Start voice|End voice)$/ })))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Listening$/))
    await go(SIBLING)
    await show(SIBLING, thread([], false, SIBLING))
    expect(await screen.findByRole('button', { name: 'Start voice' })).toBeInTheDocument()
    expect(env.micStop).toHaveBeenCalledTimes(1)
  })

  it('words from one session never go to the session switched to', async () => {
    const { voice, env, bridge, show, go } = moving(REF)
    voice.finals.set('u1', 'delete the branch')
    await show(REF, thread([{ kind: 'user', id: 'u1', text: 'Tidy it', at: null }, { kind: 'assistant', id: 'a1', text: 'Done.', at: null }]))
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: /^(Start voice|End voice)$/ })))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Listening$/))
    // Mid-utterance, switched away while the next thread loads: nothing is bound to take the words.
    act(() => env.talk(0.2, 3))
    await go(SIBLING)
    await act(async () => env.pause())
    await show(SIBLING, thread([], false, SIBLING))
    await act(async () => {})
    expect(bridge.sessions.reply).not.toHaveBeenCalled()
  })

  it('the answer awaited on one session is never read from the session switched to', async () => {
    const { env, bridge, show, go, say } = moving(REF)
    const asked = [
      { kind: 'user' as const, id: 'u1', text: 'Tidy it', at: null },
      { kind: 'assistant' as const, id: 'a1', text: 'Done.', at: null },
    ]
    await show(REF, thread(asked))
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: /^(Start voice|End voice)$/ })))
    await say('run the tests')
    await waitFor(() => expect(bridge.sessions.reply).toHaveBeenCalledWith(REF, 'run the tests', []))
    await go(SIBLING)
    await show(SIBLING, thread([{ kind: 'assistant', id: 's1', text: 'Sibling earlier.', at: null }], false, SIBLING))
    await show(
      SIBLING,
      thread(
        [
          { kind: 'assistant', id: 's1', text: 'Sibling earlier.', at: null },
          { kind: 'user', id: 's2', text: 'something else', at: null },
          { kind: 'assistant', id: 's3', text: 'Sibling answer.', at: null },
        ],
        false,
        SIBLING,
      ),
    )
    await act(async () => {})
    expect(env.deps.speaker.speak).not.toHaveBeenCalled()
  })
})

const STARTED: SessionRef = { type: 'run', id: 'r5' }

describe('a session started by voice', () => {
  it('its thread view starts voice by itself and speaks the answer to what was said', async () => {
    const { voice, env, show } = moving(STARTED, () => {}, { said: 'draft the release notes' })
    await show(STARTED, thread([{ kind: 'user', id: 'u1', text: 'draft the release notes', at: null }], true, STARTED))
    await waitFor(() => expect(voice.bridge.availability).toHaveBeenCalledWith(STARTED))
    expect(await screen.findByRole('button', { name: 'End voice' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Turn by turn · Listening'))
    await show(
      STARTED,
      thread(
        [
          { kind: 'user', id: 'u1', text: 'draft the release notes', at: null },
          { kind: 'assistant', id: 'a1', text: 'Drafted them in NOTES.md.', at: null },
        ],
        false,
        STARTED,
      ),
    )
    await waitFor(() => expect(env.spoken.map((x) => x.text)).toEqual(['Drafted them in NOTES.md.']))
  })

  it('a Codex session started by voice goes live', async () => {
    const { voice, show } = moving(STARTED, (v) => v.bridge.availability.mockResolvedValueOnce({ engine: 'live', reason: null }), { said: 'list the files' })
    await show(STARTED, thread([{ kind: 'user', id: 'u1', text: 'list the files', at: null }], true, STARTED))
    await waitFor(() => expect(voice.bridge.startLive).toHaveBeenCalledWith(STARTED, expect.any(String)))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Live voice · Listening'))
  })

  it('under StrictMode (effects run twice in development) voice still ends up on', async () => {
    const { env, show } = moving(STARTED, () => {}, { said: 'draft the release notes' }, true)
    await show(STARTED, thread([{ kind: 'user', id: 'u1', text: 'draft the release notes', at: null }], false, STARTED))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Turn by turn · Listening'))
    expect(await screen.findByRole('button', { name: 'End voice' })).toBeInTheDocument()
    // One mic left open: any first start was torn down by the double run.
    expect(vi.mocked(env.deps.openMic).mock.calls.length - env.micStop.mock.calls.length).toBe(1)
  })

  it('a session switched to while its voice was still starting keeps voice off', async () => {
    let ready!: (a: { engine: 'turns'; reason: null }) => void
    const { env, show, go } = moving(
      STARTED,
      (v) => v.bridge.availability.mockImplementationOnce(() => new Promise((resolve) => (ready = resolve))),
      { said: 'draft the release notes' },
    )
    await show(STARTED, thread([], false, STARTED))
    await go(SIBLING)
    await show(SIBLING, thread([], false, SIBLING))
    await act(async () => ready({ engine: 'turns', reason: null }))
    await act(async () => {})
    expect(await screen.findByRole('button', { name: 'Start voice' })).toBeInTheDocument()
    expect(env.deps.openMic).not.toHaveBeenCalled()
  })

  it('a session opened without a voice start keeps voice off, and the intent is used once', async () => {
    const { voice, show, go } = moving(STARTED, () => {}, { said: 'draft the release notes' })
    await show(STARTED, thread([], false, STARTED))
    await waitFor(() => expect(voice.bridge.availability).toHaveBeenCalledTimes(1))
    // Another session opened by hand: no voice start rides along, so its voice stays off.
    await go(SIBLING)
    await show(SIBLING, thread([], false, SIBLING))
    expect(await screen.findByRole('button', { name: 'Start voice' })).toBeInTheDocument()
    expect(voice.bridge.availability).toHaveBeenCalledTimes(1)
  })

  it('New Child Session by voice: the child opens, though Settings keep new sessions in the background, and its voice carries on', async () => {
    const { voice, bridge, show, say } = moving(REF)
    await show(REF, thread([{ kind: 'assistant', id: 'a1', text: 'Done.', at: null }]))
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'New child session' })))
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: /^(Start voice|End voice)$/ })))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Voice · Listening'))
    await say('write the changelog')
    await waitFor(() => expect(bridge.sessions.start).toHaveBeenCalledWith(expect.objectContaining({ text: 'write the changelog' })))
    await show(STARTED, thread([{ kind: 'user', id: 'u1', text: 'write the changelog', at: null }], true, STARTED))
    await waitFor(() => expect(voice.bridge.availability).toHaveBeenCalledWith(STARTED))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Turn by turn · Listening'))
  })
})

describe('useVoiceFollow', () => {
  it('does not re-render its reader when the voice line changes', async () => {
    const voice = fakeVoiceBridge()
    voice.bridge.availability.mockResolvedValue({ engine: 'turns', reason: null })
    const env = fakeDeps()
    const bridge = { voice: voice.bridge, settings: memorySettings() }
    let renders = 0
    const follows = new Set<unknown>()
    // The reply path's view of voice: only `follow`.
    function ReplyPath() {
      follows.add(useVoiceFollow())
      renders++
      return null
    }
    function Mic() {
      const v = useVoiceFor({ bridge, session: REF, answer: null, onFinal: () => {} })
      return (
        <>
          <button onClick={() => void v.start()}>Voice</button>
          <p role="status">{v.line?.caption ?? v.line?.text}</p>
        </>
      )
    }
    render(
      <VoiceDepsProvider value={env.deps}>
        <VoiceProvider bridge={bridge} session={REF}>
          <ReplyPath />
          <Mic />
        </VoiceProvider>
      </VoiceDepsProvider>,
    )
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Voice' })))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Listening$/))
    act(() => env.talk(0.2, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => voice.emit({ kind: 'stt.text', id: 'u1', text: 'ship the' }))
    act(() => voice.emit({ kind: 'stt.text', id: 'u1', text: 'ship the release' }))
    expect(screen.getByRole('status')).toHaveTextContent('ship the release')
    expect(renders).toBe(1)
    expect(follows.size).toBe(1)
  })
})
