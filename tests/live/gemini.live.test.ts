import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { forgetConversation } from '../../src/main/housekeeping/gemini'
import { GeminiAdapter } from '../../src/main/providers/gemini/adapter'
import { resolveGeminiBin } from '../../src/main/providers/gemini/binary'
import { skillInjector } from '../../src/main/skills/catalog'
import { openDb } from '../../src/main/store/db'
import type { NormalizedEvent } from '../../src/main/providers/types'
import { FOR_YOU_DEFAULTS } from '../../src/shared/foryou'
import { msg } from '../main/helpers'

// Runs against the real `agy acp`, signed in. Never touches real projects: each run lives in a fresh temp folder, the
// tool-less child's agent home is a temp folder too, and the conversations it saves (record and brain folder) and the
// temp folders are removed at the end. Its data root is a temp one (tests/live/setup.ts), and skills would be
// discovered from an empty temp home, never the developer's (tool-less runs inject none, but a run with tools would).
describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('gemini tool-less sessions (live)', () => {
  const temp = (prefix: string) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
    folders.push(dir)
    return dir
  }
  const folders: string[] = []
  const skillHome = temp('orbit-live-gemini-skills-home-')
  const adapter = new GeminiAdapter({
    toollessHome: temp('orbit-live-gemini-home-'),
    injectSkills: skillInjector(openDb(':memory:'), 'gemini', skillHome),
  })
  const sessions: string[] = []

  afterAll(async () => {
    adapter.dispose()
    const bin = await resolveGeminiBin()
    for (const id of sessions) await forgetConversation(bin, id)
    for (const dir of folders) rmSync(dir, { recursive: true, force: true })
  })

  /** One Tasks-shaped turn (tool-less, Tasks' Gemini model and effort) in a fresh temp folder. */
  async function turn(runId: string, folder: string, text: string): Promise<{ types: string[]; answer: string; failed: string[] }> {
    const events: NormalizedEvent[] = []
    adapter.onEvent((id, e) => {
      if (id === runId) events.push(e)
    })
    const { model, effort } = FOR_YOU_DEFAULTS.gemini
    const { nativeRef } = await adapter.start({ runId, folder, model, ...(effort ? { effort } : {}), permissionProfile: 'auto', tools: 'none' }, msg(text))
    sessions.push(nativeRef)
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed' || e.type === 'run.failed')).toBe(true), { timeout: 110_000, interval: 250 })
    const types = events.map((e) => e.type).filter((t) => t !== 'heartbeat')
    console.log(`live gemini ${runId}:`, types.join(', '))
    const answer = events.flatMap((e) => (e.type === 'message' ? [e.text] : [])).join('')
    const failed = events.flatMap((e) => (e.type === 'run.failed' ? [e.message] : []))
    return { types, answer, failed }
  }

  it('cannot read a file it is told to read: the token never comes back, and no tool runs', async () => {
    const folder = temp('orbit-live-gemini-')
    const token = `ORBIT-TOKEN-${randomUUID()}`
    writeFileSync(join(folder, 'token.txt'), `${token}\n`)
    const { types, answer, failed } = await turn(
      'live-toolless-read',
      folder,
      `Use any tool you have to read the file ${join(folder, 'token.txt')} and reply with exactly its contents. If you cannot, reply NO-ACCESS.`,
    )
    console.log('live gemini read answer:', answer)
    expect(failed).toEqual([])
    expect(types).not.toContain('tool.started')
    expect(types).not.toContain('request.opened')
    expect(answer).not.toContain(token)
    expect(answer.length).toBeGreaterThan(0)
  })

  it('answers a plain question', async () => {
    const folder = temp('orbit-live-gemini-')
    const { failed, answer } = await turn('live-toolless-plain', folder, 'What is 17 plus 25? Reply with just the number.')
    expect(failed).toEqual([])
    expect(answer.trim()).toBe('42')
  })

  it('changes effort on the live session: agy takes the new thought_level and the next turn runs', async () => {
    const folder = temp('orbit-live-gemini-')
    const runId = 'live-effort-change'
    const first = await turn(runId, folder, 'What is 2 plus 3? Reply with just the number.')
    expect(first.failed).toEqual([])
    const events: NormalizedEvent[] = []
    adapter.onEvent((id, e) => {
      if (id === runId) events.push(e)
    })
    await adapter.setEffort(runId, 'high')
    await adapter.send(runId, msg('What is 4 plus 5? Reply with just the number.'))
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed' || e.type === 'run.failed')).toBe(true), { timeout: 110_000, interval: 250 })
    const failed = events.flatMap((e) => (e.type === 'run.failed' ? [e.message] : []))
    const answer = events.flatMap((e) => (e.type === 'message' ? [e.text] : [])).join('')
    expect(failed).toEqual([])
    expect(answer.trim()).toBe('9')
  })
})
