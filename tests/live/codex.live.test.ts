import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { CodexAdapter } from '../../src/main/providers/codex/adapter'
import type { ThreadListResponse } from '../../src/main/providers/codex/protocol/v2/ThreadListResponse'
import type { NormalizedEvent } from '../../src/main/providers/types'

// Runs against the real bundled codex app-server. Never touches real projects:
// the run lives in a fresh temp folder and its thread is archived at the end.
describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('codex adapter (live)', () => {
  const adapter = new CodexAdapter()
  const threads: string[] = []

  afterAll(async () => {
    for (const threadId of threads) await adapter.call('thread/archive', { threadId })
    adapter.dispose()
  })

  it('runs a turn on gpt-6.1-terra and lists the thread', async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-live-codex-')))
    const events: NormalizedEvent[] = []
    adapter.onEvent((runId, e) => {
      if (runId === 'live-1') events.push(e)
    })

    const { nativeRef } = await adapter.start(
      { runId: 'live-1', folder, model: 'gpt-6.1-terra', permissionProfile: 'auto' },
      'Reply with exactly: ORBIT-CODEX-OK',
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
})
