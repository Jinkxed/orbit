// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { CodexAdapter } from '../../../src/main/providers/codex/adapter'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { openDb } from '../../../src/main/store/db'
import { upsertExternalSession } from '../../../src/main/store/external'
import { createStepAndRun, getRun, listEventsForRun } from '../../../src/main/store/runs'
import { setSetting } from '../../../src/main/store/settings'
import { RunSupervisor } from '../../../src/main/supervisor'
import {
  CODEX_SIGNED_OUT, CodexLiveVoice, HELD_ELSEWHERE, NO_LIVE_VOICES, NOT_CODEX, NOT_ORBIT_RUN, NOT_STARTED,
} from '../../../src/main/voice/live'
import { LIVE_VOICE_END_INSTRUCTIONS, liveVoiceInstructions } from '../../../src/main/voice/style'
import type { Provider, RunStatus } from '../../../src/shared/types'
import { VOICE_LIVE_KEY, VOICE_STYLE_KEY, type VoiceEvent } from '../../../src/shared/voice'
import { deferred } from '../../deferred'
import { FakeAppServer, loadFixture, noSkills, Reject } from '../providers/fakeAppServer'

type Json = Record<string, unknown>

const VOICES = { v1: ['alloy', 'ash'], v2: ['marin', 'cedar'], v3: ['juniper', 'maple', 'spruce'], defaultV1: 'alloy', defaultV2: 'marin' }

let root: string
let db: DatabaseSync
let servers: FakeAppServer[]
let sent: VoiceEvent[]
let codex: CodexAdapter
let supervisor: RunSupervisor
let voice: CodexLiveVoice

const server = () => servers[0]!
const notify = (method: string, params: Json) => server().emitLine({ method, params })
const waitFor = (pred: () => boolean) => vi.waitFor(() => expect(pred()).toBe(true), { timeout: 3000 })

/** Answers thread/realtime/start the way Codex does: {} now, then started and the answer SDP as notifications. */
function answersOffers(s: FakeAppServer): void {
  s.handlers.set('thread/realtime/start', (p) => {
    setImmediate(() => {
      s.emitLine({ method: 'thread/realtime/started', params: { threadId: p['threadId'], realtimeSessionId: 'rs-1', version: 'v3' } })
      s.emitLine({ method: 'thread/realtime/sdp', params: { threadId: p['threadId'], sdp: `answer for ${(p['transport'] as Json)['sdp']}` } })
    })
    return {}
  })
}

type Runs = ConstructorParameters<typeof CodexLiveVoice>[0]['runs']

function setup(
  configure?: (s: FakeAppServer) => void,
  opts: { sdpTimeoutMs?: number; runs?: (supervisor: RunSupervisor) => Runs } = {},
): void {
  codex = new CodexAdapter({ injectSkills: noSkills,
    binPath: '/fake/codex',
    env: {},
    spawn: () => {
      const s = new FakeAppServer(loadFixture('simple'))
      s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'] } }))
      s.handlers.set('thread/realtime/listVoices', () => ({ voices: VOICES }))
      // Codex reports a requested stop as closed with reason requested, a moment after it answers the stop; Orbit
      // already ended the session by then.
      s.handlers.set('thread/realtime/stop', (p) => {
        setImmediate(() => s.emitLine({ method: 'thread/realtime/closed', params: { threadId: p['threadId'], reason: 'requested' } }))
        return {}
      })
      answersOffers(s)
      configure?.(s)
      servers.push(s)
      return s
    },
  })
  supervisor = new RunSupervisor(db, { claude: new FakeAdapter('claude'), codex, gemini: new FakeAdapter('gemini'), dot: new FakeAdapter('dot') }, () => {})
  const runs = opts.runs?.(supervisor) ?? supervisor
  voice = new CodexLiveVoice({ db, codex, runs, send: (e) => sent.push(e), ...(opts.sdpTimeoutMs ? { sdpTimeoutMs: opts.sdpTimeoutMs } : {}) })
}

function run(nativeRef: string | null, opts: { provider?: Provider; status?: RunStatus } = {}) {
  return createStepAndRun(db, {
    goalId: null, instruction: 'Voice session', action: null, provider: opts.provider ?? 'codex', model: 'gpt-6.1-terra', effort: null,
    permissionProfile: 'auto', folder: root, nativeRef, status: opts.status ?? 'idle',
  })
}

const ref = (id: string) => ({ type: 'run' as const, id })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-voice-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  servers = []
  sent = []
})
afterEach(async () => {
  await voice?.dispose()
  codex?.dispose()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

describe('live voice availability', () => {
  it('is live for a started Codex run, a check only: nothing resumed and no turn sent', async () => {
    setup()
    const r = run('thread-a')
    expect(await voice.availability(ref(r.id))).toEqual({ engine: 'live', reason: null })
    expect(server().sent('thread/resume')).toEqual([])
    expect(server().sent('turn/start')).toEqual([])
  })

  it('is turn by turn with no reason for a Claude session, Orbit run or outside, since nothing fell back', async () => {
    setup()
    expect(await voice.availability(ref(run('claude-session', { provider: 'claude' }).id))).toEqual({ engine: 'turns', reason: null })
    const { id } = upsertExternalSession(db, {
      provider: 'claude', nativeRef: 'claude-outside', folder: '/tmp', title: 'Outside', firstMessage: 'Placeholder first', lastActivityAt: Date.now(), startedIn: 'claude',
    })
    expect(await voice.availability({ type: 'outside', id })).toEqual({ engine: 'turns', reason: null })
    expect(servers).toEqual([])
  })

  it('is turn by turn, with the reason, for an outside Codex session and a run that never started', async () => {
    setup()
    const { id } = upsertExternalSession(db, {
      provider: 'codex', nativeRef: 'codex-outside', folder: '/tmp', title: 'Outside', firstMessage: 'Placeholder first', lastActivityAt: Date.now(), startedIn: 'codex_app',
    })
    expect(await voice.availability({ type: 'outside', id })).toEqual({ engine: 'turns', reason: NOT_ORBIT_RUN })
    expect(await voice.availability(ref(run(null).id))).toEqual({ engine: 'turns', reason: NOT_STARTED })
    expect(NOT_CODEX).toBe('Live voice is for Codex sessions')
    expect(servers).toEqual([])
  })

  it('says live when the Codex app holds the thread, since it holds nothing; starting then rejects with why', async () => {
    setup((s) => s.handlers.set('thread/resume', (p) => new Reject(`thread ${String(p['threadId'])} already has an active writer`)))
    const r = run('thread-held')
    expect(await voice.availability(ref(r.id))).toEqual({ engine: 'live', reason: null })
    await expect(voice.start(ref(r.id), 'v=0 offer')).rejects.toThrow(HELD_ELSEWHERE)
    expect(HELD_ELSEWHERE).toBe('The Codex app has this session open')
    expect(server().sent('thread/realtime/start')).toEqual([])
    expect(sent).toEqual([])
  })

  it('is turn by turn when Codex offers no v3 voices', async () => {
    setup((s) => s.handlers.set('thread/realtime/listVoices', () => ({ voices: { ...VOICES, v3: [] } })))
    const r = run('thread-a')
    expect(await voice.availability(ref(r.id))).toEqual({ engine: 'turns', reason: NO_LIVE_VOICES })
    await expect(voice.start(ref(r.id), 'v=0 offer')).rejects.toThrow(NO_LIVE_VOICES)
  })

  it('is turn by turn when Codex is not signed in, offers no voices then, and start rejects with why', async () => {
    setup((s) => s.handlers.set('account/read', () => ({ account: null, requiresOpenaiAuth: true })))
    const r = run('thread-a')
    expect(await voice.availability(ref(r.id))).toEqual({ engine: 'turns', reason: CODEX_SIGNED_OUT })
    expect(CODEX_SIGNED_OUT).toBe('Codex is not signed in')
    expect(await voice.voices()).toBeNull()
    await expect(voice.start(ref(r.id), 'v=0 offer')).rejects.toThrow(CODEX_SIGNED_OUT)
    // Signed out stands for a while: the asks after the first spawn no app-server to hear it again.
    expect(servers).toHaveLength(1)
  })

  it('asks again once signed out has stood its while', async () => {
    setup((s) => s.handlers.set('account/read', () => ({ account: null, requiresOpenaiAuth: true })))
    const now = vi.spyOn(Date, 'now')
    now.mockReturnValue(1_000_000)
    expect(await voice.voices()).toBeNull()
    now.mockReturnValue(1_029_999)
    expect(await voice.voices()).toBeNull()
    expect(servers).toHaveLength(1)
    now.mockReturnValue(1_030_000)
    expect(await voice.voices()).toBeNull()
    expect(servers).toHaveLength(2)
    now.mockRestore()
  })
})

describe('live voice voices', () => {
  it('lists only the v3 voices', async () => {
    setup()
    expect(await voice.voices()).toEqual(['juniper', 'maple', 'spruce'])
  })

  it('lists them once per app-server: again after it died, never cached when listing failed', async () => {
    let fail = true
    setup((s) =>
      s.handlers.set('thread/realtime/listVoices', () => {
        if (fail) return new Reject('listVoices is warming up')
        return { voices: VOICES }
      }),
    )
    const listed = () => servers.reduce((n, s) => n + s.sent('thread/realtime/listVoices').length, 0)
    expect(await voice.voices()).toBeNull()
    fail = false
    expect(await voice.voices()).toEqual(['juniper', 'maple', 'spruce'])
    expect(await voice.voices()).toEqual(['juniper', 'maple', 'spruce'])
    await voice.availability(ref(run('thread-a').id))
    expect(listed()).toBe(2)
    server().die(1)
    await waitFor(() => codex.connectionGen === null)
    expect(await voice.voices()).toEqual(['juniper', 'maple', 'spruce'])
    expect(servers).toHaveLength(2)
    expect(listed()).toBe(3)
  })
})

describe('live voice sessions', () => {
  it('starts with the renderer offer and resolves with the answer SDP, on v3 audio over WebRTC with the stored voice and style', async () => {
    setup()
    setSetting(db, VOICE_LIVE_KEY, 'maple')
    setSetting(db, VOICE_STYLE_KEY, 'detailed')
    const r = run('thread-a')
    expect(await voice.start(ref(r.id), 'v=0 offer-a')).toEqual({ sdpAnswer: 'answer for v=0 offer-a' })
    const params = server().sent('thread/realtime/start')[0]!['params'] as Json
    expect(params).toEqual({
      threadId: 'thread-a',
      outputModality: 'audio',
      version: 'v3',
      voice: 'maple',
      transport: { type: 'webrtc', sdp: 'v=0 offer-a' },
      realtimeStartInstructions: liveVoiceInstructions('detailed'),
      // They stay in the thread, so ending voice says they no longer apply.
      realtimeEndInstructions: LIVE_VOICE_END_INSTRUCTIONS,
    })
    expect(params['realtimeStartInstructions']).toContain('before each step saying what you are about to do')
    // They go to the backing Codex model, whose answers the voice relays: the full answer stays on screen.
    expect(params['realtimeStartInstructions']).toContain('lists in full')
    expect(params['realtimeStartInstructions']).not.toMatch(/never read|on screen;/i)
    expect(server().sent('turn/start')).toEqual([])
    // Started is startLive resolving: no event says it.
    expect(sent).toEqual([])
  })

  it('falls back to the first v3 voice and the brief style when Settings hold a voice v3 does not offer', async () => {
    setup()
    setSetting(db, VOICE_LIVE_KEY, 'alloy')
    setSetting(db, VOICE_STYLE_KEY, 'chatty')
    await voice.start(ref(run('thread-a').id), 'v=0 offer')
    const params = server().sent('thread/realtime/start')[0]!['params'] as Json
    expect(params['voice']).toBe('juniper')
    expect(params['realtimeStartInstructions']).toBe(liveVoiceInstructions('brief'))
    expect(params['realtimeStartInstructions']).not.toContain('as it goes')
  })

  it('rejects when Codex sends no answer SDP before the deadline, and stops the realtime session', async () => {
    setup((s) => s.handlers.set('thread/realtime/start', () => ({})), { sdpTimeoutMs: 60 })
    const r = run('thread-a')
    await expect(voice.start(ref(r.id), 'v=0 offer')).rejects.toThrow('Codex did not answer the live voice offer within 0.06s')
    await waitFor(() => server().sent('thread/realtime/stop').length === 1)
    expect(sent).toEqual([])
  })

  it('rejects with Codex error when the error arrives before the SDP', async () => {
    const message = 'realtime voice `juniper` is not supported for v2'
    setup((s) =>
      s.handlers.set('thread/realtime/start', (p) => {
        setImmediate(() => s.emitLine({ method: 'thread/realtime/error', params: { threadId: p['threadId'], message } }))
        return {}
      }),
    )
    await expect(voice.start(ref(run('thread-a').id), 'v=0 offer')).rejects.toThrow(message)
    expect(sent).toEqual([])
  })

  it('refuses to start where live voice is not available, with the reason', async () => {
    setup()
    await expect(voice.start(ref(run('claude-session', { provider: 'claude' }).id), 'v=0 offer')).rejects.toThrow(NOT_CODEX)
  })

  it('starting live voice on a second session stops the first', async () => {
    setup()
    const a = run('thread-a')
    const b = run('thread-b')
    await voice.start(ref(a.id), 'v=0 offer-a')
    await voice.start(ref(b.id), 'v=0 offer-b')
    const order = server().received.filter((m) => String(m['method']).startsWith('thread/realtime/s'))
    expect(order.map((m) => [m['method'], (m['params'] as Json)['threadId']])).toEqual([
      ['thread/realtime/start', 'thread-a'],
      ['thread/realtime/stop', 'thread-a'],
      ['thread/realtime/start', 'thread-b'],
    ])
    expect(sent.filter((e) => e.kind === 'live.state')).toEqual([
      { kind: 'live.state', key: `run:${a.id}`, state: 'closed', message: 'Live voice moved to another session' },
    ])
    // The first session's late transcript no longer reaches the renderer.
    notify('thread/realtime/transcript/delta', { threadId: 'thread-a', role: 'user', delta: 'stale' })
    notify('thread/realtime/transcript/delta', { threadId: 'thread-b', role: 'user', delta: 'fresh' })
    await waitFor(() => sent.some((e) => e.kind === 'live.caption'))
    expect(sent.filter((e) => e.kind === 'live.caption')).toEqual([{ kind: 'live.caption', key: `run:${b.id}`, role: 'user', text: 'fresh' }])
  })

  it('a growing caption line goes out at most every 100 ms with its text by then, and its final text at once', async () => {
    setup()
    const r = run('thread-a')
    const key = `run:${r.id}`
    const captions = () => sent.filter((e) => e.kind === 'live.caption')
    await voice.start(ref(r.id), 'v=0 offer')
    const at = Date.now()
    notify('thread/realtime/transcript/delta', { threadId: 'thread-a', role: 'user', delta: 'List' })
    notify('thread/realtime/transcript/delta', { threadId: 'thread-a', role: 'user', delta: ' the files' })
    await waitFor(() => captions().length === 1)
    expect(Date.now() - at).toBeGreaterThanOrEqual(90)
    expect(captions()).toEqual([{ kind: 'live.caption', key, role: 'user', text: 'List the files' }])
    notify('thread/realtime/transcript/delta', { threadId: 'thread-a', role: 'user', delta: ' here' })
    notify('thread/realtime/transcript/done', { threadId: 'thread-a', role: 'user', text: 'List the files here.' })
    notify('thread/realtime/transcript/delta', { threadId: 'thread-a', role: 'assistant', delta: ' On it' })
    notify('thread/realtime/transcript/done', { threadId: 'thread-a', role: 'assistant', text: ' On it.' })
    await waitFor(() => captions().length === 3)
    // The captions still waiting found their lines finished, so nothing follows the final texts.
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(captions()).toEqual([
      { kind: 'live.caption', key, role: 'user', text: 'List the files' },
      { kind: 'live.caption', key, role: 'user', text: 'List the files here.' },
      { kind: 'live.caption', key, role: 'assistant', text: 'On it.' },
    ])
  })

  it('a caption still waiting when the session ends is never sent', async () => {
    setup()
    const r = run('thread-a')
    await voice.start(ref(r.id), 'v=0 offer')
    // Listeners hear an event in the order they subscribed, so once this one heard the delta, live voice had it.
    const heard: string[] = []
    codex.onRealtime((_runId, e) => heard.push(e.type))
    notify('thread/realtime/transcript/delta', { threadId: 'thread-a', role: 'assistant', delta: 'Reading the' })
    await waitFor(() => heard.includes('transcript.delta'))
    await voice.stop(ref(r.id))
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(sent).toEqual([{ kind: 'live.state', key: `run:${r.id}`, state: 'closed', message: null }])
  })

  it('stop ends the session once: closed with no message, and Codex closing it afterwards adds nothing', async () => {
    setup()
    const r = run('thread-a')
    await voice.start(ref(r.id), 'v=0 offer')
    await voice.stop(ref(r.id))
    await voice.stop(ref(r.id))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(server().sent('thread/realtime/stop')).toHaveLength(1)
    expect(sent).toEqual([{ kind: 'live.state', key: `run:${r.id}`, state: 'closed', message: null }])
  })

  it('Codex closing the session tells the renderer why', async () => {
    setup()
    const r = run('thread-a')
    await voice.start(ref(r.id), 'v=0 offer')
    notify('thread/realtime/closed', { threadId: 'thread-a', reason: 'peer connection dropped' })
    await waitFor(() => sent.length === 1)
    expect(sent[0]).toEqual({ kind: 'live.state', key: `run:${r.id}`, state: 'closed', message: 'peer connection dropped' })
  })

  it('the app-server dying ends live voice with an error', async () => {
    setup()
    const r = run('thread-a')
    await voice.start(ref(r.id), 'v=0 offer')
    server().die(1, ['realtime crashed'])
    await waitFor(() => sent.length === 1)
    expect(sent[0]).toMatchObject({ kind: 'live.state', key: `run:${r.id}`, state: 'error' })
    expect((sent[0] as { message: string }).message).toContain('codex app-server exited (code 1)')
  })

  it('a turn the voice hands to Codex runs on the run: its request reopens it, stored without the delegation, and it goes idle', async () => {
    setup()
    const r = run('thread-a', { status: 'interrupted' })
    await voice.start(ref(r.id), 'v=0 offer')
    const wrapped = '<realtime_delegation>\n  <input>List the files in this folder</input>\n  <transcript_delta>user: List the files in this folder</transcript_delta>\n</realtime_delegation>'
    notify('thread/realtime/transcript/done', { threadId: 'thread-a', role: 'assistant', text: 'On it.' })
    notify('turn/started', { threadId: 'thread-a', turn: { id: 'turn-d', items: [], status: 'inProgress', error: null } })
    await waitFor(() => listEventsForRun(db, r.id).some((e) => e.type === 'turn.started'))
    expect(getRun(db, r.id)!.status).toBe('interrupted')
    notify('item/started', { threadId: 'thread-a', turnId: 'turn-d', item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: wrapped, text_elements: [] }] } })
    await waitFor(() => getRun(db, r.id)!.status === 'running')
    notify('item/completed', { threadId: 'thread-a', turnId: 'turn-d', item: { type: 'agentMessage', id: 'a1', text: 'There are three files.', phase: null } })
    notify('turn/completed', { threadId: 'thread-a', turn: { id: 'turn-d', status: 'completed', error: null } })
    await waitFor(() => getRun(db, r.id)!.status === 'idle')
    const messages = listEventsForRun(db, r.id).filter((e) => e.type === 'message')
    expect(messages).toEqual([
      { type: 'message', role: 'user', text: 'List the files in this folder', final: true, itemId: 'u1' },
      { type: 'message', role: 'assistant', text: 'There are three files.', final: true, itemId: 'a1' },
    ])
    expect(getRun(db, r.id)!.hasOutput).toBe(true)
  })

  it('a stray turn with no request in it leaves an ended run ended, live voice on or not', async () => {
    setup()
    const r = run('thread-a', { status: 'interrupted' })
    await voice.start(ref(r.id), 'v=0 offer')
    notify('turn/started', { threadId: 'thread-a', turn: { id: 'turn-x', items: [], status: 'inProgress', error: null } })
    await waitFor(() => listEventsForRun(db, r.id).some((e) => e.type === 'turn.started'))
    expect(getRun(db, r.id)!.status).toBe('interrupted')
  })
})

const realtimeCalls = () =>
  servers.flatMap((s) => s.received.filter((m) => String(m['method']).startsWith('thread/realtime/s')))
    .map((m) => [m['method'], (m['params'] as Json)['threadId']])

describe('live voice restarts and late closes', () => {
  it('starting again on the same session ends the old one with no renderer event, and the new one goes live', async () => {
    // Codex's close of the old session is left out here: the late close has its own tests below.
    setup((s) => s.handlers.set('thread/realtime/stop', () => ({})))
    const r = run('thread-a')
    await voice.start(ref(r.id), 'v=0 offer-1')
    // The renderer that is starting again subscribed already: a closed event for its key would read as its own close.
    expect(await voice.start(ref(r.id), 'v=0 offer-2')).toEqual({ sdpAnswer: 'answer for v=0 offer-2' })
    expect(realtimeCalls()).toEqual([
      ['thread/realtime/start', 'thread-a'],
      ['thread/realtime/stop', 'thread-a'],
      ['thread/realtime/start', 'thread-a'],
    ])
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(sent).toEqual([])
  })

  it("the stopped session's requested close arriving after the next one on the run went live is ignored", async () => {
    setup((s) => s.handlers.set('thread/realtime/stop', () => ({})))
    const r = run('thread-a')
    const key = `run:${r.id}`
    await voice.start(ref(r.id), 'v=0 offer-1')
    await voice.stop(ref(r.id))
    await voice.start(ref(r.id), 'v=0 offer-2')
    sent = []
    notify('thread/realtime/closed', { threadId: 'thread-a', reason: 'requested' })
    notify('thread/realtime/transcript/done', { threadId: 'thread-a', role: 'user', text: 'Still here.' })
    await waitFor(() => sent.length === 1)
    expect(sent).toEqual([{ kind: 'live.caption', key, role: 'user', text: 'Still here.' }])
    // The adapter still counts the session live, so its app-server dying ends it with the error.
    server().die(1)
    await waitFor(() => sent.length === 2)
    expect(sent[1]).toMatchObject({ kind: 'live.state', key, state: 'error' })
  })

  it("the stopped session's requested close arriving before the next one's answer leaves that start to succeed", async () => {
    let starts = 0
    setup((s) => {
      s.handlers.set('thread/realtime/stop', () => ({}))
      s.handlers.set('thread/realtime/start', (p) => {
        const n = ++starts
        setImmediate(() => {
          if (n === 2) s.emitLine({ method: 'thread/realtime/closed', params: { threadId: p['threadId'], reason: 'requested' } })
          s.emitLine({ method: 'thread/realtime/sdp', params: { threadId: p['threadId'], sdp: `answer ${n}` } })
        })
        return {}
      })
    })
    const r = run('thread-a')
    await voice.start(ref(r.id), 'v=0 offer-1')
    await voice.stop(ref(r.id))
    expect(await voice.start(ref(r.id), 'v=0 offer-2')).toEqual({ sdpAnswer: 'answer 2' })
  })

  it('a requested close Orbit never asked for ends the live session: only closes answering Orbit\'s own stops are ignored', async () => {
    setup((s) => s.handlers.set('thread/realtime/stop', () => ({})))
    const r = run('thread-a')
    const key = `run:${r.id}`
    await voice.start(ref(r.id), 'v=0 offer-1')
    await voice.stop(ref(r.id))
    await voice.start(ref(r.id), 'v=0 offer-2')
    sent = []
    // The first answers Orbit's stop of the earlier session; the second is Codex ending this one.
    notify('thread/realtime/closed', { threadId: 'thread-a', reason: 'requested' })
    notify('thread/realtime/closed', { threadId: 'thread-a', reason: 'requested' })
    await waitFor(() => sent.length === 1)
    expect(sent).toEqual([{ kind: 'live.state', key, state: 'closed', message: 'requested' }])
  })

  it('Codex closing the session before its answer rejects start with the reason and sends no stop', async () => {
    setup((s) =>
      s.handlers.set('thread/realtime/start', (p) => {
        setImmediate(() => s.emitLine({ method: 'thread/realtime/closed', params: { threadId: p['threadId'], reason: 'transport failed' } }))
        return {}
      }),
    )
    await expect(voice.start(ref(run('thread-a').id), 'v=0 offer')).rejects.toThrow('transport failed')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(server().sent('thread/realtime/stop')).toEqual([])
    expect(sent).toEqual([])
  })
})

describe('live voice starts that are superseded or fail', () => {
  it('a stop while start waits on the voice list sends no thread/realtime/start', async () => {
    setup()
    const listed = deferred<{ v1: string[]; v2: string[]; v3: string[]; defaultV1: string; defaultV2: string }>()
    vi.spyOn(codex, 'realtimeVoices').mockReturnValue(listed.promise as ReturnType<CodexAdapter['realtimeVoices']>)
    const r = run('thread-a')
    const started = voice.start(ref(r.id), 'v=0 offer')
    await voice.stop(ref(r.id))
    listed.resolve(VOICES)
    await expect(started).rejects.toThrow('Live voice was stopped before it started')
    expect(realtimeCalls()).toEqual([])
  })

  it('dispose while start waits on holding the thread sends no thread/realtime/start', async () => {
    const held = deferred()
    setup(undefined, { runs: (sup) => ({ holdForVoice: async (runId, nativeRef) => (await held.promise, sup.holdForVoice(runId, nativeRef)) }) })
    const started = voice.start(ref(run('thread-a').id), 'v=0 offer')
    await waitFor(() => servers.length === 1 && server().sent('thread/realtime/listVoices').length === 1)
    await voice.dispose()
    held.resolve()
    await expect(started).rejects.toThrow('Live voice was stopped before it started')
    expect(realtimeCalls()).toEqual([])
  })

  it('a second start while the first waits on holding its thread wins: only it reaches Codex', async () => {
    const heldA = deferred()
    let aId = ''
    setup(undefined, {
      runs: (sup) => ({
        holdForVoice: async (runId, nativeRef) => {
          if (runId === aId) await heldA.promise
          return sup.holdForVoice(runId, nativeRef)
        },
      }),
    })
    const a = run('thread-a')
    aId = a.id
    const b = run('thread-b')
    const first = voice.start(ref(a.id), 'v=0 offer-a')
    await waitFor(() => servers.length === 1 && server().sent('thread/realtime/listVoices').length === 1)
    const second = voice.start(ref(b.id), 'v=0 offer-b')
    heldA.resolve()
    await expect(first).rejects.toThrow('Live voice was stopped before it started')
    expect(await second).toEqual({ sdpAnswer: 'answer for v=0 offer-b' })
    expect(realtimeCalls()).toEqual([['thread/realtime/start', 'thread-b']])
  })

  it('a stop between thread/realtime/start and the answer rejects start, stops Codex, and a late answer is ignored', async () => {
    setup((s) => s.handlers.set('thread/realtime/start', () => ({})))
    const r = run('thread-a')
    const started = voice.start(ref(r.id), 'v=0 offer')
    await waitFor(() => server().sent('thread/realtime/start').length === 1)
    await voice.stop(ref(r.id))
    await expect(started).rejects.toThrow('Live voice was stopped before it started')
    expect(realtimeCalls()).toEqual([
      ['thread/realtime/start', 'thread-a'],
      ['thread/realtime/stop', 'thread-a'],
    ])
    notify('thread/realtime/sdp', { threadId: 'thread-a', sdp: 'late answer' })
    notify('thread/realtime/transcript/done', { threadId: 'thread-a', role: 'user', text: 'late' })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(sent).toEqual([])
  })

  it('thread/realtime/start itself failing rejects start with the message and leaves nothing live', async () => {
    let fail = true
    setup((s) => {
      const answer = s.handlers.get('thread/realtime/start')!
      s.handlers.set('thread/realtime/start', (p, id) => (fail ? new Reject('realtime is not enabled for this account') : answer(p, id)))
    })
    const a = run('thread-a')
    await expect(voice.start(ref(a.id), 'v=0 offer-a')).rejects.toThrow('realtime is not enabled for this account')
    const stops = server().sent('thread/realtime/stop').length
    fail = false
    // Nothing was left live, so the next start has nothing to end first.
    expect(await voice.start(ref(run('thread-b').id), 'v=0 offer-b')).toEqual({ sdpAnswer: 'answer for v=0 offer-b' })
    expect(server().sent('thread/realtime/stop')).toHaveLength(stops)
    expect(sent).toEqual([])
  })

  it("holds the thread on Orbit's app-server with the run's folder and model before going live", async () => {
    setup()
    await voice.start(ref(run('thread-a').id), 'v=0 offer')
    expect(server().sent('thread/resume')[0]!['params']).toMatchObject({ threadId: 'thread-a', cwd: root, model: 'gpt-6.1-terra' })
  })
})

describe('live voice stopAll (the window reloaded or closed)', () => {
  it('ends the live session with no renderer event and stops Codex; the next session still hears Codex', async () => {
    setup()
    const a = run('thread-a')
    await voice.start(ref(a.id), 'v=0 offer')
    await voice.stopAll()
    expect(realtimeCalls()).toEqual([
      ['thread/realtime/start', 'thread-a'],
      ['thread/realtime/stop', 'thread-a'],
    ])
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(sent).toEqual([])
    const b = run('thread-b')
    await voice.start(ref(b.id), 'v=0 offer-b')
    notify('thread/realtime/transcript/done', { threadId: 'thread-b', role: 'user', text: 'Hello again.' })
    await waitFor(() => sent.length === 1)
    expect(sent).toEqual([{ kind: 'live.caption', key: `run:${b.id}`, role: 'user', text: 'Hello again.' }])
  })

  it('supersedes a start still preparing: it rejects and never reaches Codex', async () => {
    const held = deferred()
    setup(undefined, { runs: (sup) => ({ holdForVoice: async (runId, nativeRef) => (await held.promise, sup.holdForVoice(runId, nativeRef)) }) })
    const started = voice.start(ref(run('thread-a').id), 'v=0 offer')
    await waitFor(() => servers.length === 1 && server().sent('thread/realtime/listVoices').length === 1)
    await voice.stopAll()
    held.resolve()
    await expect(started).rejects.toThrow('Live voice was stopped before it started')
    expect(realtimeCalls()).toEqual([])
  })
})
