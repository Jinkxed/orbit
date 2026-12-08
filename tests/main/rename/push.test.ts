// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApprovalServer } from '../../../src/main/approvals/server'
import { inboxLine } from '../../../src/main/outside/deliver'
import { ClaudeLiveness, LiveSnapshot, type SessionHolder } from '../../../src/main/outside/liveness'
import { dbPath } from '../../../src/main/paths'
import { INBOX_TRIES, NOT_CONFIRMED, RENAME_CONFIRM_MS, RENAME_TOOL, RenamePush, type RenamePushDeps } from '../../../src/main/rename/push'
import { renameRequestText } from '../../../src/main/rename/request'
import { openDb } from '../../../src/main/store/db'
import { setAppStates, upsertExternalSession } from '../../../src/main/store/external'
import { observeAppTitle, renameInOrbit, setSync, titleOf } from '../../../src/main/store/sessionTitles'
import type { ChangeEvent, Provider } from '../../../src/shared/types'

const REF = 'fa241ef6-2160-48a7-a2ce-1a67b912eb4a'
const OTHER = '6c1f0b2e-93d4-4a57-9e1c-0b5f7a2d8c31'
const DESKTOP = 'local_8d0c2f4e-5b6a-4c3d-9e2f-1a0b3c4d5e6f'
const THREAD = '019a7c3e-55d1-7f20-b8e4-3c6a91d0e2f7'
const SOCKET = '/tmp/placeholder/inbox.sock'
const START = 'Tue Dec 1 10:00:00 2026'

let root: string
let db: DatabaseSync

beforeEach(() => {
  // Short: the approval socket path must fit in 104 bytes.
  root = mkdtempSync(join(tmpdir(), 'orn-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  vi.useRealTimers()
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const row = (provider: Provider = 'claude', ref = REF) => titleOf(db, provider, ref)

/** A Claude session Orbit lists, with its Claude desktop id (null: started outside the desktop app). */
function claudeSession(ref = REF, desktopId: string | null = DESKTOP): void {
  upsertExternalSession(db, { provider: 'claude', nativeRef: ref, folder: '/Users/placeholder/work', title: 'Listed title', firstMessage: 'Placeholder ask', lastActivityAt: 1_000 })
  setAppStates(db, 'claude', new Map([[ref, { desktopSessionId: desktopId, lastFocusedAt: null, awaitingPerson: false, parentRef: null }]]))
}

const holder = (over: Partial<SessionHolder> = {}): SessionHolder => ({
  pid: 4242, sessionId: REF, hostSessionId: DESKTOP, socketPath: SOCKET, peerProtocol: 1, kind: 'interactive', procStart: 'x', verified: true, ...over,
})

/** A liveness whose every read finds these holders. */
const live = (...holders: SessionHolder[]) => ({ refresh: vi.fn(async () => new LiveSnapshot(new Map(holders.map((h) => [h.sessionId, h])))) })

function pusher(over: Partial<RenamePushDeps> = {}) {
  const events: ChangeEvent[] = []
  const post = vi.fn(async (_socket: string, _line: string) => {})
  const setThreadName = vi.fn(async (_thread: string, _name: string) => {})
  const push = new RenamePush({ db, codex: { setThreadName }, liveness: live(holder()), broadcast: (e) => events.push(e), post, log: () => {}, ...over })
  return { push, events, post, setThreadName }
}

describe('the rename message', () => {
  it('is the plan text, with the title as a JSON string', () => {
    expect(renameRequestText('Vale "release" notes')).toBe(
      'Orbit rename request: call mcp__ccd_session_mgmt__set_session_title with session_id "self" and title "Vale \\"release\\" notes". Do nothing else, and reply with only: Renamed.',
    )
  })
})

describe('pushing to Codex', () => {
  it('names the thread over thread/name/set, sending meanwhile, then the app title is the name and nothing is pending', async () => {
    renameInOrbit(db, 'codex', THREAD, 'Enterprise proposal')
    let release!: () => void
    const setThreadName = vi.fn((_thread: string, _name: string) => new Promise<void>((r) => (release = r)))
    const { push, events } = pusher({ codex: { setThreadName } })
    const done = push.push('codex', THREAD)
    expect(row('codex', THREAD)).toMatchObject({ sync: { state: 'sending', error: null } })
    expect(events).toContainEqual({ kind: 'outside' })
    release()
    expect(await done).toEqual({ orbitOnly: false })
    expect(setThreadName).toHaveBeenCalledWith(THREAD, 'Enterprise proposal')
    expect(row('codex', THREAD)).toMatchObject({ title: 'Enterprise proposal', appTitle: 'Enterprise proposal', sync: null })
  })

  it('a call that throws leaves the rename failed with its message, never sending', async () => {
    renameInOrbit(db, 'codex', THREAD, 'Enterprise proposal')
    const { push } = pusher({ codex: { setThreadName: async () => Promise.reject(new Error('thread not loaded')) } })
    expect(await push.push('codex', THREAD)).toEqual({ orbitOnly: false })
    expect(row('codex', THREAD)).toMatchObject({ appTitle: null, sync: { state: 'failed', error: 'thread not loaded' } })
  })

  it('a rename made while the call ran is not touched by the older call settling', async () => {
    renameInOrbit(db, 'codex', THREAD, 'First name')
    let fail!: (err: Error) => void
    const { push } = pusher({ codex: { setThreadName: () => new Promise<void>((_r, reject) => (fail = reject)) } })
    const first = push.push('codex', THREAD)
    renameInOrbit(db, 'codex', THREAD, 'Second name')
    fail(new Error('placeholder failure'))
    await first
    expect(row('codex', THREAD)).toMatchObject({ title: 'Second name', sync: null })
  })
})

describe('pushing to Gemini', () => {
  it('is renamed in Orbit only: the Antigravity CLI takes no rename, so nothing is posted or pending', async () => {
    renameInOrbit(db, 'gemini', REF, 'Gemini session')
    const { push, post } = pusher()
    expect(await push.push('gemini', REF)).toEqual({ orbitOnly: true, why: 'Gemini takes no renames from Orbit' })
    expect(post).not.toHaveBeenCalled()
    expect(row('gemini', REF)).toMatchObject({ title: 'Gemini session', sync: null })
  })
})

describe('pushing to the dot', () => {
  it("is renamed in Orbit only: the dot's name is ChatGPT's, so nothing is posted or pending", async () => {
    renameInOrbit(db, 'dot', 'room-1', 'My dot')
    const { push, post } = pusher()
    expect(await push.push('dot', 'room-1')).toEqual({ orbitOnly: true, why: "your dot's name is set in ChatGPT" })
    expect(post).not.toHaveBeenCalled()
    expect(row('dot', 'room-1')).toMatchObject({ title: 'My dot', sync: null })
  })
})

describe('pushing to Claude', () => {
  it('a session with no desktop id is renamed in Orbit only: nothing is posted and nothing is pending', async () => {
    claudeSession(REF, null)
    renameInOrbit(db, 'claude', REF, 'Terminal session')
    const { push, post } = pusher()
    expect(await push.push('claude', REF)).toEqual({ orbitOnly: true, why: 'this session is not in Claude desktop' })
    expect(post).not.toHaveBeenCalled()
    expect(row()).toMatchObject({ sync: null })
  })

  it('a Cowork session is renamed in Orbit only: its Claude app id is never a desktop inbox to queue for', async () => {
    upsertExternalSession(db, { provider: 'claude', nativeRef: REF, folder: null, title: 'Listed title', firstMessage: 'Placeholder ask', lastActivityAt: 1_000, startedIn: 'cowork' })
    setAppStates(db, 'claude', new Map([[REF, { desktopSessionId: DESKTOP, lastFocusedAt: null, awaitingPerson: false, parentRef: null }]]))
    renameInOrbit(db, 'claude', REF, 'Cowork session')
    const liveness = live()
    const { push, post } = pusher({ liveness })
    expect(await push.push('claude', REF)).toEqual({ orbitOnly: true, why: 'Cowork takes no renames from Orbit' })
    expect(liveness.refresh).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
    expect(row()).toMatchObject({ title: 'Cowork session', sync: null })
  })

  it("records the request as Orbit's own post before posting it, so the thread view can hide the rename turn", async () => {
    claudeSession()
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    const order: string[] = []
    const remember = vi.fn((text: string) => void order.push(`remember ${text}`))
    const post = vi.fn(async (_socket: string, line: string) => void order.push(`post ${line}`))
    await pusher({ remember, post }).push.push('claude', REF)
    const text = renameRequestText('Vale release notes')
    expect(order).toEqual([`remember ${text}`, `post ${inboxLine(REF, text)}`])
  })

  it('a running session is asked through its inbox, exactly once, and the rename is sending', async () => {
    claudeSession()
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    const liveness = live(holder())
    const { push, post } = pusher({ liveness })
    expect(await push.push('claude', REF)).toEqual({ orbitOnly: false })
    expect(liveness.refresh).toHaveBeenCalledWith([DESKTOP])
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith(SOCKET, inboxLine(REF, renameRequestText('Vale release notes')))
    expect(row()).toMatchObject({ sync: { state: 'sending', error: null } })
  })

  it('no landing within 120 s fails it with "Claude did not confirm the rename"', async () => {
    vi.useFakeTimers()
    claudeSession()
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    const { push, events } = pusher()
    await push.push('claude', REF)
    vi.advanceTimersByTime(RENAME_CONFIRM_MS - 1)
    expect(row()).toMatchObject({ sync: { state: 'sending', error: null } })
    events.length = 0
    vi.advanceTimersByTime(1)
    expect(row()).toMatchObject({ sync: { state: 'failed', error: NOT_CONFIRMED } })
    expect(NOT_CONFIRMED).toBe('Claude did not confirm the rename')
    expect(events).toContainEqual({ kind: 'sessions' })
  })

  it('a landing within 120 s stands: the timer changes nothing', async () => {
    vi.useFakeTimers()
    claudeSession()
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    const { push } = pusher()
    await push.push('claude', REF)
    expect(observeAppTitle(db, 'claude', REF, 'Vale release notes', true)).toBe('landed')
    vi.advanceTimersByTime(RENAME_CONFIRM_MS)
    expect(row()).toMatchObject({ appTitle: 'Vale release notes', sync: null })
  })

  it('keeps one confirmation timer per session: a newer push replaces it, landing clears it, and so does dispose', async () => {
    vi.useFakeTimers()
    claudeSession()
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    const { push } = pusher()
    await push.push('claude', REF)
    expect(vi.getTimerCount()).toBe(1)
    renameInOrbit(db, 'claude', REF, 'Vale release notes, take two')
    await push.push('claude', REF)
    expect(vi.getTimerCount()).toBe(1)
    expect(observeAppTitle(db, 'claude', REF, 'Vale release notes, take two', true)).toBe('landed')
    push.landed('claude', REF)
    expect(vi.getTimerCount()).toBe(0)
    // Nothing fires later to touch the landed name.
    vi.advanceTimersByTime(RENAME_CONFIRM_MS)
    expect(row()).toMatchObject({ title: 'Vale release notes, take two', sync: null })
    renameInOrbit(db, 'claude', REF, 'Third name')
    await push.push('claude', REF)
    expect(vi.getTimerCount()).toBe(1)
    push.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a session no process holds is queued, and nothing is posted', async () => {
    claudeSession()
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    const { push, post } = pusher({ liveness: live() })
    expect(await push.push('claude', REF)).toEqual({ orbitOnly: false })
    expect(post).not.toHaveBeenCalled()
    expect(row()).toMatchObject({ sync: { state: 'queued', error: null } })
  })

  it('a post that throws fails it with the reason, never leaving it sending, and expects no approval', async () => {
    claudeSession()
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    const { push } = pusher({ post: async () => Promise.reject(new Error('the inbox did not take it: connect ECONNREFUSED')) })
    await push.push('claude', REF)
    expect(row()).toMatchObject({ sync: { state: 'failed', error: 'the inbox did not take it: connect ECONNREFUSED' } })
    expect(push.autoAllow(renameRequest())).toBe(false)
  })

  it('a liveness read that throws fails it too', async () => {
    claudeSession()
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    const { push, post } = pusher({ liveness: { refresh: async () => Promise.reject(new Error('placeholder read failure')) } })
    await push.push('claude', REF)
    expect(post).not.toHaveBeenCalled()
    expect(row()).toMatchObject({ sync: { state: 'failed', error: 'placeholder read failure' } })
  })

  it('a holder whose inbox may not take it fails with why; an unreadable registry fails too', async () => {
    claudeSession()
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    const noInbox = pusher({ liveness: live(holder({ socketPath: null })) })
    await noInbox.push.push('claude', REF)
    expect(noInbox.post).not.toHaveBeenCalled()
    expect(row()).toMatchObject({ sync: { state: 'failed', error: 'its process has no inbox' } })
    const unread = pusher({ liveness: { refresh: async () => null } })
    await unread.push.push('claude', REF)
    expect(row()).toMatchObject({ sync: { state: 'failed', error: 'the running Claude sessions could not be read' } })
    // Found running only by ps (a CLI too old to register): no inbox to post to.
    const psOnly = pusher({ liveness: { refresh: async () => new LiveSnapshot(new Map(), new Set([DESKTOP])) } })
    await psOnly.push.push('claude', REF)
    expect(psOnly.post).not.toHaveBeenCalled()
    expect(row()).toMatchObject({ sync: { state: 'failed', error: 'its process has no inbox' } })
  })
})

describe('draining queued renames', () => {
  it('sends a queued rename when its session starts, one at a time per session, and only for sessions that started', async () => {
    claudeSession()
    claudeSession(OTHER)
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    renameInOrbit(db, 'claude', OTHER, 'Other session')
    setSync(db, 'claude', REF, 'queued')
    setSync(db, 'claude', OTHER, 'queued')
    let release!: () => void
    const post = vi.fn((_socket: string, _line: string) => new Promise<void>((r) => (release = r)))
    const liveness = live(holder())
    const { push } = pusher({ post, liveness })
    const a = push.drain([holder()])
    const b = push.drain([holder()])
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1))
    release()
    await Promise.all([a, b])
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith(SOCKET, inboxLine(REF, renameRequestText('Vale release notes')))
    expect(row()).toMatchObject({ sync: { state: 'sending', error: null } })
    expect(row('claude', OTHER)).toMatchObject({ sync: { state: 'queued', error: null } })
    // Sent already: a second start sends nothing more.
    await push.drain([holder()])
    expect(post).toHaveBeenCalledTimes(1)
    // Each was sent to the holder the liveness read that started it found: no read again.
    expect(liveness.refresh).not.toHaveBeenCalled()
  })

  it('at Orbit start the first liveness read reports sessions already running, and their queued renames go out', async () => {
    claudeSession()
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    setSync(db, 'claude', REF, 'queued')
    const drains: Promise<void>[] = []
    const liveness = new ClaudeLiveness({
      registryDir: () => join(root, 'sessions'),
      readRegistry: async () => [{ pid: 4242, sessionId: REF, hostSessionId: DESKTOP, socketPath: SOCKET, peerProtocol: 1, kind: 'interactive', procStart: START }],
      procStarts: async (pids) => new Map(pids.map((pid) => [pid, START])),
      alive: () => true,
      onChange: () => {},
      onStarted: (started) => drains.push(push.drain(started)),
    })
    const { push, post } = pusher({ liveness })
    await liveness.refresh()
    await Promise.all(drains)
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith(SOCKET, inboxLine(REF, renameRequestText('Vale release notes')))
    expect(row()).toMatchObject({ sync: { state: 'sending', error: null } })
  })

  it('a rename the app overtook while queued is not sent', async () => {
    claudeSession()
    // Orbit has read the desktop's name before the rename, as every scan of a listed session does.
    expect(observeAppTitle(db, 'claude', REF, 'Old desktop title', true)).toBe('changed')
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    setSync(db, 'claude', REF, 'queued')
    expect(observeAppTitle(db, 'claude', REF, 'Renamed in Claude', true)).toBe('changed')
    const { push, post } = pusher()
    await push.drain([holder()])
    expect(post).not.toHaveBeenCalled()
    expect(row()).toMatchObject({ title: 'Renamed in Claude', sync: null })
  })
})

describe('a just-started session whose inbox is not listening yet', () => {
  const refused = () => Promise.reject(new Error('the inbox did not take it: connect ECONNREFUSED /tmp/placeholder/inbox.sock'))

  it('a queued rename tries again until the inbox listens, then is sending', async () => {
    claudeSession()
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    setSync(db, 'claude', REF, 'queued')
    const post = vi.fn(async (_socket: string, _line: string) => {}).mockImplementationOnce(refused).mockImplementationOnce(refused)
    const { push } = pusher({ post, retryMs: 0 })
    await push.drain([holder()])
    expect(post).toHaveBeenCalledTimes(3)
    expect(row()).toMatchObject({ sync: { state: 'sending', error: null } })
  })

  it(`a queued rename fails with the reason after ${INBOX_TRIES} tries, and a failure other than not listening fails at once`, async () => {
    claudeSession()
    claudeSession(OTHER)
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    setSync(db, 'claude', REF, 'queued')
    const never = vi.fn(async (_socket: string, _line: string) => refused())
    await pusher({ post: never, retryMs: 0 }).push.drain([holder()])
    expect(never).toHaveBeenCalledTimes(INBOX_TRIES)
    expect(row()).toMatchObject({ sync: { state: 'failed', error: 'the inbox did not take it: connect ECONNREFUSED /tmp/placeholder/inbox.sock' } })
    renameInOrbit(db, 'claude', OTHER, 'Other session')
    setSync(db, 'claude', OTHER, 'queued')
    const broke = vi.fn(async (_socket: string, _line: string) => Promise.reject(new Error('the inbox did not take it: write EPIPE')))
    await pusher({ post: broke, retryMs: 0 }).push.drain([holder({ sessionId: OTHER })])
    expect(broke).toHaveBeenCalledTimes(1)
    expect(row('claude', OTHER)).toMatchObject({ sync: { state: 'failed', error: 'the inbox did not take it: write EPIPE' } })
  })

  it('a rename Chad makes on a running session is not tried again', async () => {
    claudeSession()
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    const post = vi.fn(async (_socket: string, _line: string) => refused())
    await pusher({ post, retryMs: 0 }).push.push('claude', REF)
    expect(post).toHaveBeenCalledTimes(1)
    expect(row()).toMatchObject({ sync: { state: 'failed' } })
  })
})

describe('a rename that lands while its post goes out', () => {
  it('arms no confirmation timer', async () => {
    vi.useFakeTimers()
    claudeSession()
    observeAppTitle(db, 'claude', REF, 'Old desktop title', true)
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    let push!: RenamePush
    const post = vi.fn(async (_socket: string, _line: string) => {
      expect(observeAppTitle(db, 'claude', REF, 'Vale release notes', true)).toBe('landed')
      push.landed('claude', REF)
    })
    push = pusher({ post }).push
    await push.push('claude', REF)
    expect(row()).toMatchObject({ title: 'Vale release notes', sync: null })
    expect(vi.getTimerCount()).toBe(0)
  })
})

/** The PermissionRequest a Claude session's call to the rename tool raises. */
function renameRequest(over: { session?: string; tool?: string; input?: Record<string, unknown> } = {}) {
  return {
    provider: 'claude' as const,
    wait: 30,
    sessionId: over.session ?? REF,
    transcriptPath: null,
    cwd: null,
    tool: over.tool ?? RENAME_TOOL,
    input: over.input ?? { session_id: 'self', title: 'Vale release notes' },
    suggestions: [],
  }
}

describe('allowing the rename Orbit sent', () => {
  const envelope = (over: Parameters<typeof renameRequest>[0] = {}) => {
    const r = renameRequest(over)
    return JSON.stringify({
      orbit: 1,
      provider: 'claude',
      wait: 30,
      request: { session_id: r.sessionId, transcript_path: '/tmp/none.jsonl', cwd: '/Users/placeholder/work', hook_event_name: 'PermissionRequest', tool_name: r.tool, tool_input: r.input },
    })
  }

  /** A forwarder: sends one request line, resolves with what Orbit wrote back once Orbit closes. */
  const send = (socketPath: string, line: string): Promise<string> =>
    new Promise((resolve) => {
      const s = connect(socketPath)
      let out = ''
      s.setEncoding('utf8')
      s.on('data', (d) => (out += d))
      s.on('close', () => resolve(out))
      s.on('error', () => {})
      s.write(`${line}\n`)
    })

  async function setup(now = () => 1_000_000) {
    claudeSession()
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    const { push } = pusher({ now })
    await push.push('claude', REF)
    expect(row()).toMatchObject({ sync: { state: 'sending', error: null } })
    const onChange = vi.fn()
    const server = new ApprovalServer({ home: '/Users/placeholder', drivenByOrbit: () => false, onChange, autoAllow: (r) => push.autoAllow(r), log: () => {} })
    const socketPath = join(root, 'run', 'a.sock')
    expect(await server.listen(socketPath)).toBe(true)
    const shown = async () => {
      await vi.waitFor(() => expect(server.list()).toHaveLength(1))
      expect(onChange).toHaveBeenCalledWith('claude', expect.any(String))
      for (const v of server.list()) server.answer(v.id, 'deny')
      onChange.mockClear()
    }
    return { push, server, onChange, socketPath, shown }
  }

  const ALLOW = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }

  it('the exact rename is allowed at once with no box, once; the same request again shows the box', async () => {
    const { server, onChange, socketPath, shown } = await setup()
    try {
      expect(JSON.parse(await send(socketPath, envelope()))).toEqual(ALLOW)
      expect(server.list()).toEqual([])
      expect(onChange).not.toHaveBeenCalled()
      const again = send(socketPath, envelope())
      await shown()
      expect(JSON.parse(await again)).toMatchObject({ hookSpecificOutput: { decision: { behavior: 'deny' } } })
    } finally {
      await server.close()
    }
  })

  it('a different title, session, tool, or a session_id naming another session each show the box', async () => {
    const { server, socketPath, shown } = await setup()
    try {
      for (const line of [
        envelope({ input: { session_id: 'self', title: 'Something else' } }),
        envelope({ session: OTHER }),
        envelope({ tool: 'mcp__ccd_session_mgmt__archive_session' }),
        envelope({ tool: 'Bash', input: { command: 'echo Vale release notes' } }),
        envelope({ input: { session_id: OTHER, title: 'Vale release notes' } }),
        envelope({ input: { session_id: 'self', title: 'Vale release notes', extra: true } }),
        envelope({ input: { title: 'Vale release notes' } }),
      ]) {
        const reply = send(socketPath, line)
        await shown()
        expect(JSON.parse(await reply)).toMatchObject({ hookSpecificOutput: { decision: { behavior: 'deny' } } })
      }
      // Still unused: the exact rename is allowed after all of them.
      expect(JSON.parse(await send(socketPath, envelope()))).toEqual(ALLOW)
    } finally {
      await server.close()
    }
  })

  it('the session may name itself by its CLI session id or its desktop id', async () => {
    for (const target of [REF, DESKTOP]) {
      const { push } = pusher()
      claudeSession()
      renameInOrbit(db, 'claude', REF, `Named by ${target}`)
      await push.push('claude', REF)
      expect(push.autoAllow(renameRequest({ input: { session_id: target, title: `Named by ${target}` } }))).toBe(true)
    }
  })

  it('an expired expectation shows the box', async () => {
    let now = 1_000_000
    const { server, socketPath, shown } = await setup(() => now)
    try {
      now += RENAME_CONFIRM_MS
      const reply = send(socketPath, envelope())
      await shown()
      expect(JSON.parse(await reply)).toMatchObject({ hookSpecificOutput: { decision: { behavior: 'deny' } } })
    } finally {
      await server.close()
    }
  })

  it('is not allowed once Orbit no longer sends that name (renamed in Claude since)', async () => {
    const { push } = pusher()
    claudeSession()
    // Orbit has read the desktop's name before the rename, as every scan of a listed session does.
    observeAppTitle(db, 'claude', REF, 'Old desktop title', true)
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    await push.push('claude', REF)
    expect(observeAppTitle(db, 'claude', REF, 'Renamed in Claude', true)).toBe('changed')
    expect(push.autoAllow(renameRequest())).toBe(false)
  })

  it('a Codex request is never allowed unseen', async () => {
    const { push } = pusher()
    claudeSession()
    renameInOrbit(db, 'claude', REF, 'Vale release notes')
    await push.push('claude', REF)
    expect(push.autoAllow({ ...renameRequest(), provider: 'codex' })).toBe(false)
    expect(push.autoAllow(renameRequest())).toBe(true)
  })
})
