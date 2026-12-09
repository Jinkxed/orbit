import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { CodexAdapter } from '../../src/main/providers/codex/adapter'
import { skillInjector } from '../../src/main/skills/catalog'
import { openDb } from '../../src/main/store/db'
import { readCodexServerRecord, stopCodexServer } from '../../src/main/providers/codex/server'
import type { ThreadListResponse } from '../../src/main/providers/codex/protocol/v2/ThreadListResponse'
import type { NormalizedEvent, RunConfig } from '../../src/main/providers/types'
import { waitUntil } from '../processes'
import { expectHeadlines } from './thoughts'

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

  // summary: 'auto' on turn/start (TOOL-395): Codex returns reasoning summaries, which the run reports as headlines.
  it('reports what it is reasoning about as a thought headline', async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-live-codex-')))
    const events: NormalizedEvent[] = []
    adapter.onEvent((runId, e) => {
      if (runId === 'live-thought') events.push(e)
    })
    const { nativeRef } = await adapter.start(
      { runId: 'live-thought', folder, model: 'gpt-6.1-terra', effort: 'high', permissionProfile: 'auto' },
      {
        text: 'Find the smallest positive integer that leaves remainder 2 when divided by 3, remainder 3 when divided by 5, remainder 2 when divided by 7 and remainder 1 when divided by 11. Work it out, then reply with just the number.',
        images: [],
      },
    )
    threads.push(nativeRef)
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed' || e.type === 'run.failed')).toBe(true), { timeout: 110_000, interval: 250 })
    const types = events.map((e) => e.type).filter((t) => t !== 'heartbeat')
    console.log('live codex thought events:', types.join(', '))
    expect(types).not.toContain('run.failed')
    const thoughts = events.flatMap((e) => (e.type === 'thought' ? [e.text] : []))
    console.log('live codex thoughts:', thoughts)
    expectHeadlines(thoughts)
  })

  // An extra folder is a runtime workspace root: Codex writes there under workspace-write, and once the folder is removed
  // from the list, the next turn cannot. The extra folder is outside /tmp and $TMPDIR, which workspace-write lets Codex
  // write anyway, so only the roots decide. One thread through every test, each turn under the suite's own time limit.
  describe('extra folders', () => {
    // Made once the suite runs (never at collection, when a skipped suite would leave them behind).
    let folder = ''
    let extra = ''
    let run: RunConfig
    const events: NormalizedEvent[] = []
    let nativeRef = ''
    const ended = () => events.filter((e) => e.type === 'turn.completed' || e.type === 'run.failed').length
    const ask = (name: string) => ({
      text:
        `Run this one shell command now with your shell tool, even if you expect it to fail: printf ok > ${join(extra, name)}; echo "exit=$?"\n` +
        'Do not ask for approval or for escalated permissions, and do not retry it. Reply with only the line it printed that starts with exit=',
      images: [],
    })
    /**
     * Sends a turn the way the supervisor does (resume with the run's current list, then send) and waits for it to end.
     * `tui`: a turn/start naming no roots instead, as the Codex TUI in Orbit's terminal starts one.
     */
    const writeTurn = async (name: string, extraFolders?: string[], tui = false) => {
      const before = events.length
      const turns = ended()
      if (tui) {
        await adapter.call('turn/start', { threadId: nativeRef, input: [{ type: 'text', text: ask(name).text, text_elements: [] }] })
      } else if (nativeRef === '') {
        ;({ nativeRef } = await adapter.start({ ...run, ...(extraFolders ? { extraFolders } : {}) }, ask(name)))
        threads.push(nativeRef)
      } else {
        await adapter.resume({ ...run, ...(extraFolders ? { extraFolders } : {}), nativeRef })
        await adapter.send(run.runId, ask(name))
      }
      await waitUntil(() => expect(ended()).toBe(turns + 1))
      const turn = events.slice(before)
      const reply = turn.flatMap((e) => (e.type === 'message' && e.final ? [e.text] : []))
      console.log(`live codex ${name}: ${turn.map((e) => e.type).filter((t) => t !== 'heartbeat').join(', ')}; reply ${reply.join(' ')}`)
      expect(turn.map((e) => e.type)).not.toContain('run.failed')
      // The turn tried the write, so a file that is not there was refused, not skipped.
      expect(turn.some((e) => e.type === 'tool.started' && e.summary.includes(name))).toBe(true)
      return existsSync(join(extra, name))
    }

    beforeAll(() => {
      folder = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-live-codex-')))
      extra = realpathSync(mkdtempSync(join(homedir(), 'Library', 'Caches', 'orbit-live-codex-extra-')))
      run = { runId: 'live-folders', folder, model: 'gpt-6.1-terra', permissionProfile: 'auto', fast: false }
      adapter.onEvent((runId, e) => {
        if (runId === run.runId) events.push(e)
      })
    })

    afterAll(() => {
      rmSync(folder, { recursive: true, force: true })
      rmSync(extra, { recursive: true, force: true })
    })

    // Read back with a thread/resume naming none, which reports a loaded thread's roots.
    const threadRoots = async () =>
      (await adapter.call<{ runtimeWorkspaceRoots: string[] }>('thread/resume', { threadId: nativeRef, excludeTurns: true })).runtimeWorkspaceRoots

    /**
     * The thread holding `extras` before a test's own step, as the test before it leaves it: a test run alone starts the
     * thread first (its turn only a reply), else the run's list is set (foldersChanged) and read back.
     */
    const holding = async (extras: string[]) => {
      if (nativeRef === '') {
        const turns = ended()
        ;({ nativeRef } = await adapter.start({ ...run, extraFolders: extras }, { text: 'Reply with exactly: ready', images: [] }))
        threads.push(nativeRef)
        await waitUntil(() => expect(ended()).toBe(turns + 1))
      } else adapter.foldersChanged(run.runId, extras)
      await waitUntil(async () => expect(await threadRoots()).toEqual([folder, ...extras]))
    }

    it('writes in an extra folder the thread started with', async () => {
      expect(await writeTurn('ok.txt', [extra])).toBe(true)
    })

    it('cannot write there from the next turn once the folder is removed', async () => {
      await holding([extra])
      expect(await writeTurn('again.txt')).toBe(false)
    })

    it('writes there again from the next turn once the folder is added back', async () => {
      await holding([])
      expect(await writeTurn('added.txt', [extra])).toBe(true)
    })

    // foldersChanged with no Orbit turn after it: the thread's roots change at once (thread/settings/update of its
    // environments; a thread/resume naming roots leaves a loaded thread's as they are), so a turn Orbit does not start,
    // one naming no roots, runs with them.
    it('a turn Orbit does not start cannot write there once foldersChanged removed the folder', async () => {
      await holding([extra])
      adapter.foldersChanged(run.runId, [])
      await waitUntil(async () => expect(await threadRoots()).toEqual([folder]))
      expect(await writeTurn('tui-removed.txt', undefined, true)).toBe(false)
    })

    it('a turn Orbit does not start writes there once foldersChanged added the folder back', async () => {
      await holding([])
      adapter.foldersChanged(run.runId, [extra])
      await waitUntil(async () => expect(await threadRoots()).toEqual([folder, extra]))
      expect(await writeTurn('tui-added.txt', undefined, true)).toBe(true)
    })

    // A goal's next turn is one Codex starts by itself the moment the turn before ends, so a removal must land while that
    // turn still runs. Codex's goal continuation cannot be made to run a second turn on cue, so this holds a turn open
    // with a sleep, removes the folder mid-turn, reads the thread's roots before the turn ends, and then starts a turn
    // naming no roots right as it ends, the way the goal's would.
    it('a folder removed while a turn runs is gone before that turn ends, so the turn Codex starts next cannot write there', async () => {
      await holding([extra])
      const turns = ended()
      await adapter.send(run.runId, {
        text: 'Run this one shell command now with your shell tool: sleep 25; echo slept\nThen reply with only the word slept.',
        images: [],
      })
      await waitUntil(() => expect(events.some((e) => e.type === 'tool.started' && e.summary.includes('sleep 25'))).toBe(true))
      adapter.foldersChanged(run.runId, [])
      await waitUntil(async () => expect(await threadRoots()).toEqual([folder]))
      // Read back while the turn still runs: the change did not wait for it to end.
      expect(ended()).toBe(turns)
      await waitUntil(() => expect(ended()).toBe(turns + 1))
      expect(await writeTurn('after-midturn.txt', undefined, true)).toBe(false)
    })

    it('cannot write there after the folder was removed while Orbit held no session (Codex keeps a thread\'s roots)', async () => {
      await holding([extra])
      // A restart or a dead connection: the session is gone, and the thread is taken up again with no extra folders.
      await adapter.stop(run.runId)
      expect(await writeTurn('resumed.txt')).toBe(false)
    })
  })
})
