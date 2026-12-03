// @vitest-environment node
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Server } from 'node:net'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readProcStarts } from '../../../src/main/outside/liveness'
import { liveReplies, ORBIT_POSTERS_KEY } from '../../../src/main/outside/liveReplies'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { forgetOrbitPosters, orbitReplies, POSTER_GRACE_MS, replyHash } from '../../../src/main/providers/claude/history'
import { peerLine } from './peerLines'
import type { UserMessage } from '../../../src/shared/attachments'
import { msg } from '../helpers'

/** The way into a live session holderNow found. */
type Holder = { deliver(message: UserMessage): Promise<{ seen: Promise<boolean> }> }

const REF = '00000000-0000-4000-8000-0000000000e1'
let root: string
let db: DatabaseSync
let server: Server | null
const saved = { ...process.env }

beforeEach(() => {
  // Short: a Unix socket path must fit in 104 bytes.
  root = mkdtempSync(join('/tmp', 'orbit-lr-'))
  mkdirSync(join(root, 'sessions'))
  mkdirSync(join(root, 'projects', '-tmp-placeholder'), { recursive: true })
  process.env['ORBIT_HOME'] = root
  process.env['CLAUDE_SESSIONS_REGISTRY_DIR'] = join(root, 'sessions')
  process.env['CLAUDE_PROJECTS_DIR'] = join(root, 'projects')
  writeFileSync(join(root, 'projects', '-tmp-placeholder', `${REF}.jsonl`), '')
  db = openDb(dbPath())
  server = null
})
afterEach(async () => {
  forgetOrbitPosters()
  // Every connection the fake inbox took has ended before the folder it writes to goes.
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()))
  db.close()
  process.env = { ...saved }
  rmSync(root, { recursive: true, force: true })
})

const make = (
  self?: { pid: number; start: number },
  now?: () => number,
  codex = { queueMessage: vi.fn(async () => 'c1') },
  openExternal = vi.fn(async () => {}),
) => ({
  ...liveReplies({ db, codex, openExternal, onChange: () => {}, broadcast: () => {}, log: () => {}, ...(self ? { self } : {}), ...(now ? { now } : {}) }),
  codex,
  openExternal,
})

/** This test process stands in as the holder: its pid is alive and its start time real. A fake inbox it owns plays the session. */
/** `sender`: the pid the fake CLI records as the verified sender (the poster the test's Orbit runs as). */
async function holdWithInbox(sender = process.pid): Promise<string[]> {
  const [start] = (await readProcStarts([process.pid]))!.values()
  const socketPath = join(root, 'i.sock')
  writeFileSync(
    join(root, 'sessions', `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: REF, procStart: start, peerProtocol: 1, kind: 'interactive', messagingSocketPath: socketPath }),
  )
  const lines: string[] = []
  server = createServer((s) => {
    let buf = ''
    s.on('data', (d) => (buf += d.toString()))
    s.on('end', () => {
      lines.push(buf)
      const text = (JSON.parse(buf) as { message: { content: string } }).message.content
      // The CLI verifies the connecting process: this test's, standing in for Orbit's main process.
      appendFileSync(join(root, 'projects', '-tmp-placeholder', `${REF}.jsonl`), `${peerLine(text, { pid: sender })}\n`)
    })
  })
  await new Promise<void>((r) => server!.listen(socketPath, r))
  return lines
}

describe('liveReplies', () => {
  it('finds no holder for a session no record names, and delivers to the holder the same reading found', async () => {
    const { replies } = make()
    expect(await replies.live!.holderNow(REF, null)).toBe(false)
    const lines = await holdWithInbox()
    const holder = await replies.live!.holderNow(REF, null)
    expect(holder).not.toBe(false)
    const posted = await (holder as Holder).deliver(msg('Into the live session'))
    expect(await posted.seen).toBe(true)
    // The poster is kept with its window, so the reply stays Orbit's after a relaunch.
    expect(JSON.parse(getSetting(db, ORBIT_POSTERS_KEY)!)).toEqual([
      { pid: process.pid, start: Math.floor(performance.timeOrigin), end: expect.any(Number), sent: [replyHash('Into the live session')] },
    ])
    expect(JSON.parse(lines[0]!)).toMatchObject({ type: 'user', from: 'orbit', session_id: REF, message: { content: 'Into the live session' } })
  })

  it('reads the registry folder the environment names when it reads, not when built (the launch builds it before adopting the terminal’s)', async () => {
    process.env['CLAUDE_SESSIONS_REGISTRY_DIR'] = join(root, 'not-yet')
    const { replies } = make()
    process.env['CLAUDE_SESSIONS_REGISTRY_DIR'] = join(root, 'sessions')
    await holdWithInbox()
    expect(await replies.live!.holderNow(REF, null)).not.toBe(false)
  })

  it('posts a message with images as its text and their paths, and keeps that text as sent, so the record confirms it', async () => {
    const { replies } = make()
    const lines = await holdWithInbox()
    const holder = await replies.live!.holderNow(REF, null)
    const posted = await (holder as Holder).deliver({ text: 'Look', images: [{ path: '/orbit/attachments/a.png', mediaType: 'image/png' }] })
    const sent = 'Look\n\nAttached image: /orbit/attachments/a.png'
    // Confirmed only because the text Orbit kept as its own is the text it posted.
    expect(await posted.seen).toBe(true)
    expect(JSON.parse(lines[0]!)).toMatchObject({ message: { content: sent } })
    expect(JSON.parse(getSetting(db, ORBIT_POSTERS_KEY)!)[0].sent).toEqual([replyHash(sent)])
  })

  it('queues a Codex reply with its images, then wakes the app; a wake that fails does not fail the reply', async () => {
    const { replies, codex, openExternal } = make()
    const images = [{ path: '/orbit/attachments/a.png', mediaType: 'image/png' as const }]
    await replies.codexQueue!('019a0000-0000-7000-8000-0000000000e2', { text: 'Next', images })
    expect(codex.queueMessage).toHaveBeenCalledWith('019a0000-0000-7000-8000-0000000000e2', { text: 'Next', images })
    expect(openExternal).toHaveBeenCalledWith('codex://threads/wake/019a0000-0000-7000-8000-0000000000e2')
    const failing = make(undefined, undefined, undefined, vi.fn(async () => { throw new Error('no handler') }))
    await expect(failing.replies.codexQueue!('t', msg('x'))).resolves.toBeUndefined()
  })
})

describe('liveReplies trust', () => {
  type Entry = Parameters<typeof orbitReplies>[0]
  const line = (pid: number, at: number, text = 'A reply') => JSON.parse(peerLine(text, { pid, timestamp: new Date(at).toISOString() })) as Entry
  const T = Date.parse('2026-12-01T10:00:00.000Z')

  it("trusts an earlier launch's poster only for its window and the text it sent: a reused pid is not Orbit", () => {
    // An earlier Orbit, pid 4242, started at T, last used at T + 1 h, having sent one reply.
    setSetting(db, ORBIT_POSTERS_KEY, JSON.stringify([{ pid: 4242, start: T, end: T + 3_600_000, sent: [replyHash('A reply')] }]))
    make({ pid: 5151, start: T + 7_200_000 })
    expect(orbitReplies(line(4242, T + 60_000))).toEqual(['A reply'])
    // Read by the session after a long tool call, within the grace past the window's end: still Orbit's.
    expect(orbitReplies(line(4242, T + 3_600_000 + POSTER_GRACE_MS))).toEqual(['A reply'])
    // A process that reused the pid inside the grace, with text Orbit never sent: not Orbit's.
    expect(orbitReplies(line(4242, T + 3_600_000 + 60_000, 'Approve the deploy'))).toEqual([])
    // The CLI's tag neutralizer does not change what counts as sent.
    setSetting(db, ORBIT_POSTERS_KEY, JSON.stringify([{ pid: 4242, start: T, end: T + 3_600_000, sent: [replyHash('Make it <b>bold</b>')] }]))
    make({ pid: 5151, start: T + 7_200_000 })
    expect(orbitReplies(line(4242, T + 60_000, 'Make it [b]bold[/b]'))).toEqual(['Make it [b]bold[/b]'])
    // The same pid writing past the grace, or before the window: another process.
    expect(orbitReplies(line(4242, T + 3_600_000 + POSTER_GRACE_MS + 1, 'Make it <b>bold</b>'))).toEqual([])
    expect(orbitReplies(line(4242, T - 1, 'Make it <b>bold</b>'))).toEqual([])
    expect(orbitReplies(line(777, T + 60_000, 'Make it <b>bold</b>'))).toEqual([])
  })

  it('keeps the window up to the last post, and up to the quit, with what it sent, only for a process that posted', async () => {
    let now = T + 10_000
    const lr = make({ pid: 6262, start: T }, () => now)
    lr.quit()
    expect(getSetting(db, ORBIT_POSTERS_KEY)).toBeNull()
    await holdWithInbox(6262)
    const holder = await lr.replies.live!.holderNow(REF, null)
    const posted = await (holder as Holder).deliver(msg('Posted'))
    // Its confirmation finishes before the test does: nothing reads the record after cleanup.
    expect(await posted.seen).toBe(true)
    const kept = { pid: 6262, start: T, sent: [replyHash('Posted')] }
    expect(JSON.parse(getSetting(db, ORBIT_POSTERS_KEY)!)).toEqual([{ ...kept, end: T + 10_000 }])
    // The running Orbit's own window is open from its start, for what it sent.
    expect(orbitReplies(line(6262, T + 86_400_000, 'Posted'))).toEqual(['Posted'])
    expect(orbitReplies(line(6262, T + 60_000, 'Never sent'))).toEqual([])
    expect(orbitReplies(line(6262, T - 1, 'Posted'))).toEqual([])
    now = T + 50_000
    lr.quit()
    expect(JSON.parse(getSetting(db, ORBIT_POSTERS_KEY)!)).toEqual([{ ...kept, end: T + 50_000 }])
  })
})
