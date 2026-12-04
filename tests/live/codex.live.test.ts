import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { CodexAdapter } from '../../src/main/providers/codex/adapter'
import { skillInjector } from '../../src/main/skills/catalog'
import { openDb } from '../../src/main/store/db'
import { readCodexServerRecord, stopCodexServer } from '../../src/main/providers/codex/server'
import type { ThreadListResponse } from '../../src/main/providers/codex/protocol/v2/ThreadListResponse'
import type { NormalizedEvent } from '../../src/main/providers/types'

// Runs against the real bundled codex app-server, on its own socket in a short temp ORBIT_HOME (never Chad's Orbit
// server), stopped at the end. Never touches real projects: the run lives in a fresh temp folder and its thread is
// archived at the end.
describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('codex adapter (live)', () => {
  const adapter = new CodexAdapter({ injectSkills: skillInjector(openDb(':memory:'), 'codex') })
  const threads: string[] = []
  const home = `/tmp/ob-${randomBytes(4).toString('hex')}`
  const before = process.env['ORBIT_HOME']

  beforeAll(() => {
    process.env['ORBIT_HOME'] = home
  })

  afterAll(async () => {
    for (const threadId of threads) await adapter.call('thread/archive', { threadId })
    await adapter.dispose()
    // Closing the connection leaves the server running; this test started it, so it stops it.
    const server = readCodexServerRecord()
    await stopCodexServer()
    if (server) console.log(`stopped the codex app-server this test started (pid ${server.pid})`)
    rmSync(home, { recursive: true, force: true })
    if (before === undefined) delete process.env['ORBIT_HOME']
    else process.env['ORBIT_HOME'] = before
  })

  it('runs a turn on gpt-6.1-terra and lists the thread', async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-live-codex-')))
    const events: NormalizedEvent[] = []
    adapter.onEvent((runId, e) => {
      if (runId === 'live-1') events.push(e)
    })

    const { nativeRef } = await adapter.start(
      { runId: 'live-1', folder, model: 'gpt-6.1-terra', permissionProfile: 'auto' },
      { text: 'Reply with exactly: ORBIT-CODEX-OK', images: [] },
    )
    threads.push(nativeRef)
    await vi.waitFor(
      () => expect(events.some((e) => e.type === 'turn.completed' || e.type === 'run.failed')).toBe(true),
      { timeout: 110_000, interval: 250 },
    )

    const types = events.map((e) => e.type).filter((t) => t !== 'heartbeat')
    console.log('live codex events:', types.join(', '))
    expect(types).not.toContain('run.failed')
    expect(types[0]).toBe('run.started')
    const final = events.filter((e) => e.type === 'message' && e.final).at(-1)
    expect(final).toMatchObject({ type: 'message', role: 'assistant', text: 'ORBIT-CODEX-OK' })

    const list = await adapter.call<ThreadListResponse>('thread/list', { cwd: folder, limit: 10 })
    console.log('thread/list ids for temp folder:', list.data.map((t) => t.id).join(', '))
    expect(list.data.map((t) => t.id)).toContain(nativeRef)
  })

  it('runs at the effort it was given, and at a changed effort from the next turn', async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-live-codex-')))
    const events: NormalizedEvent[] = []
    adapter.onEvent((runId, e) => {
      if (runId === 'live-effort') events.push(e)
    })
    const done = (n: number) =>
      vi.waitFor(() => expect(events.filter((e) => e.type === 'turn.completed' || e.type === 'run.failed').length).toBe(n), { timeout: 110_000, interval: 250 })

    const { nativeRef } = await adapter.start(
      { runId: 'live-effort', folder, model: 'gpt-6.1-terra', effort: 'low', permissionProfile: 'auto' },
      { text: 'Reply with exactly: ORBIT-LOW', images: [] },
    )
    threads.push(nativeRef)
    // What the thread itself runs at, not what the reply says.
    const effort = async () => (await adapter.call<{ thread: { reasoningEffort: string | null } }>('thread/read', { threadId: nativeRef })).thread.reasoningEffort
    await done(1)
    expect(await effort()).toBe('low')
    await adapter.setEffort('live-effort', 'medium')
    expect(await effort()).toBe('medium')
    await adapter.send('live-effort', { text: 'Reply with exactly: ORBIT-MEDIUM', images: [] })
    await done(2)
    expect(await effort()).toBe('medium')

    const types = events.map((e) => e.type).filter((t) => t !== 'heartbeat')
    console.log('live codex effort events:', types.join(', '))
    expect(types).not.toContain('run.failed')
    const finals = events.flatMap((e) => (e.type === 'message' && e.final ? [e.text] : []))
    expect(finals).toEqual(['ORBIT-LOW', 'ORBIT-MEDIUM'])
  })
})
