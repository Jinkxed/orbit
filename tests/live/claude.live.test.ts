import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ClaudeAdapter } from '../../src/main/providers/claude/adapter'
import { skillInjector } from '../../src/main/skills/catalog'
import { openDb } from '../../src/main/store/db'
import type { NormalizedEvent, RunConfig } from '../../src/main/providers/types'
import { shortOrbitHome, waitUntil } from '../processes'
import { msg } from '../main/helpers'
import { expectHeadlines } from './thoughts'

// Runs against the real `claude` CLI on Haiku. Never touches real projects:
// each run lives in a fresh temp folder, and its keeper under a temp ORBIT_HOME (short, for the keeper sockets).
describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('claude adapter (live)', () => {
  process.env['ORBIT_HOME'] = shortOrbitHome()
  const adapter = new ClaudeAdapter({ injectSkills: skillInjector(openDb(':memory:'), 'claude') })
  const events = new Map<string, NormalizedEvent[]>()
  adapter.onEvent((runId, e) => {
    if (!events.has(runId)) events.set(runId, [])
    events.get(runId)!.push(e)
  })
  const of = (runId: string) => events.get(runId) ?? []
  const types = (runId: string) => of(runId).map((e) => e.type).filter((t) => t !== 'heartbeat')
  const count = (runId: string, type: NormalizedEvent['type']) => types(runId).filter((t) => t === type).length
  const waitFor = (pred: () => boolean) =>
    vi.waitFor(() => expect(pred()).toBe(true), { timeout: 110_000, interval: 250 })
  const config = (runId: string): RunConfig => ({
    runId,
    folder: realpathSync(mkdtempSync(join(tmpdir(), 'orbit-live-claude-'))),
    model: 'claude-haiku-5-5',
    permissionProfile: 'auto',
  })

  afterAll(async () => {
    await Promise.all([adapter.dispose(), prompting.dispose()])
  })

  // --permission-mode default (ORBIT_FORCE_PROMPTS) so the first Write asks.
  const prompting = new ClaudeAdapter({ injectSkills: skillInjector(openDb(':memory:'), 'claude'), env: { ...process.env, ORBIT_FORCE_PROMPTS: '1' } })
  const promptEvents: { runId: string; e: NormalizedEvent }[] = []
  prompting.onEvent((runId, e) => promptEvents.push({ runId, e }))

  const ptypes = (runId: string) => promptEvents.filter((x) => x.runId === runId).map((x) => x.e.type).filter((t) => t !== 'heartbeat')
  const opened = (runId: string) =>
    promptEvents.filter((x) => x.runId === runId && x.e.type === 'request.opened').map((x) => x.e) as {
      providerRequestId: string
      prompt: { input: Record<string, unknown> }
    }[]
  const turnsDone = (runId: string, n: number) =>
    ptypes(runId).filter((t) => t === 'turn.completed').length >= n || ptypes(runId).includes('run.failed')

  // `echo` never prompts under --permission-mode default (read-only), so `touch` stands in.
  it('acceptForSession on Bash covers the same command only', async () => {
    const id = 'live-session-bash'
    const run = (cmd: string) => `Run exactly this shell command with the Bash tool and nothing else: ${cmd}`
    await prompting.start(config(id), msg(run('touch one.txt')))
    await waitFor(() => opened(id).length === 1)
    expect(opened(id)[0]!.prompt.input['command']).toBe('touch one.txt')
    await prompting.answer(id, opened(id)[0]!.providerRequestId, { kind: 'approval', decision: 'acceptForSession' })
    await waitFor(() => turnsDone(id, 1))
    await prompting.send(id, msg(run('touch one.txt')))
    await waitFor(() => turnsDone(id, 2))
    expect(opened(id)).toHaveLength(1)
    await prompting.send(id, msg(run('touch two.txt')))
    await waitFor(() => opened(id).length === 2 || ptypes(id).includes('run.failed'))
    console.log('live session-bash events:', ptypes(id).join(', '))
    expect(opened(id)[1]!.prompt.input['command']).toBe('touch two.txt')
    await prompting.answer(id, opened(id)[1]!.providerRequestId, { kind: 'approval', decision: 'accept' })
    await waitFor(() => turnsDone(id, 3))
    expect(ptypes(id)).not.toContain('run.failed')
  })

  it('acceptForSession on Write covers the same path only', async () => {
    const id = 'live-session-write'
    const cfg = config(id)
    await prompting.start(cfg, msg(`Use the Write tool to create ${cfg.folder}/a.txt containing A1. Reply DONE.`))
    await waitFor(() => opened(id).length === 1)
    await prompting.answer(id, opened(id)[0]!.providerRequestId, { kind: 'approval', decision: 'acceptForSession' })
    await waitFor(() => turnsDone(id, 1))
    await prompting.send(id, msg(`Use the Write tool to overwrite ${cfg.folder}/a.txt with A2 (do not read it first). Reply DONE.`))
    await waitFor(() => turnsDone(id, 2))
    expect(opened(id)).toHaveLength(1)
    expect(readFileSync(join(cfg.folder, 'a.txt'), 'utf8')).toContain('A2')
    await prompting.send(id, msg(`Use the Write tool to create ${cfg.folder}/b.txt containing B. Reply DONE.`))
    await waitFor(() => opened(id).length === 2 || ptypes(id).includes('run.failed'))
    console.log('live session-write events:', ptypes(id).join(', '))
    expect(opened(id)[1]!.prompt.input['file_path']).toBe(join(cfg.folder, 'b.txt'))
    await prompting.answer(id, opened(id)[1]!.providerRequestId, { kind: 'approval', decision: 'decline' })
    await waitFor(() => turnsDone(id, 3))
  })

  it('holds two turns in one process and writes the transcript', async () => {
    const { nativeRef } = await adapter.start(config('live-plum'), msg('Remember PLUM. Reply OK.'))
    await waitFor(() => count('live-plum', 'turn.completed') === 1 || types('live-plum').includes('run.failed'))
    await adapter.send('live-plum', msg('What word?'))
    await waitFor(() => count('live-plum', 'turn.completed') === 2 || types('live-plum').includes('run.failed'))

    console.log('live claude events:', types('live-plum').join(', '))
    expect(types('live-plum')).not.toContain('run.failed')
    expect(types('live-plum')[0]).toBe('run.started')
    expect(count('live-plum', 'turn.started')).toBe(2)
    const final = of('live-plum').filter((e) => e.type === 'message' && e.final).at(-1)
    expect(final).toMatchObject({ type: 'message', role: 'assistant' })
    expect((final as { text: string }).text).toContain('PLUM')

    const projects = join(homedir(), '.claude', 'projects')
    const transcripts = readdirSync(projects)
      .map((dir) => join(projects, dir, `${nativeRef}.jsonl`))
      .filter((p) => existsSync(p))
    console.log('transcript:', transcripts.join(', '))
    expect(transcripts).toHaveLength(1)
  })

  it('interrupt stops the turn, drops its late events, and the next message runs', async () => {
    await adapter.start(config('live-int'), msg('Write a 600 word essay about orbits.'))
    await waitFor(() => types('live-int').includes('turn.started'))
    await adapter.interrupt('live-int')
    const afterInterrupt = types('live-int').length
    await new Promise((r) => setTimeout(r, 3000))
    expect(types('live-int').slice(afterInterrupt)).toEqual([])

    await adapter.send('live-int', msg('Reply with exactly: AFTER-INTERRUPT'))
    await waitFor(() => types('live-int').includes('turn.completed') || types('live-int').includes('run.failed'))
    console.log('live interrupt events:', types('live-int').join(', '))
    expect(types('live-int')).not.toContain('run.failed')
    const finals = of('live-int').filter((e) => e.type === 'message' && e.final)
    expect(finals).toHaveLength(1)
    expect((finals[0] as { text: string }).text).toContain('AFTER-INTERRUPT')
  })

  it('AskUserQuestion reaches Orbit as a question under the auto profile', async () => {
    await adapter.start(config('live-ask'), msg('Ask me one multiple-choice question using AskUserQuestion, then stop'))
    await waitFor(() => types('live-ask').includes('request.opened') || types('live-ask').includes('turn.completed'))
    const opened = of('live-ask').find((e) => e.type === 'request.opened')
    console.log('live AskUserQuestion under auto:', JSON.stringify(opened).slice(0, 300))
    expect(opened).toMatchObject({ kind: 'question' })
    const { providerRequestId, prompt } = opened as { providerRequestId: string; prompt: { input: { questions: { question: string; options: { label: string }[] }[] } } }
    const q = prompt.input.questions[0]!
    await adapter.answer('live-ask', providerRequestId, { kind: 'question', answers: { [q.question]: q.options[0]!.label } })
    await waitFor(() => types('live-ask').includes('turn.completed') || types('live-ask').includes('run.failed'))
    console.log('live ask events:', types('live-ask').join(', '))
    const final = of('live-ask').filter((e) => e.type === 'message' && e.final).at(-1) as { text: string }
    console.log('live ask final:', final.text.slice(0, 200))
    expect(types('live-ask')).not.toContain('run.failed')
  })

  // --thinking-display summarized (TOOL-395): Claude returns readable thinking, which the run reports as a headline.
  it('reports what it is thinking about as a thought headline', async () => {
    const id = 'live-thought'
    await adapter.start({ ...config(id), effort: 'high' }, msg(PUZZLE))
    await waitFor(() => types(id).includes('turn.completed') || types(id).includes('run.failed'))
    console.log('live thought events:', types(id).join(', '))
    expect(types(id)).not.toContain('run.failed')
    const thoughts = of(id).flatMap((e) => (e.type === 'thought' ? [e.text] : []))
    console.log('live claude thoughts:', thoughts)
    expectHeadlines(thoughts)
  })

  // An extra folder is a working directory (--add-dir): Claude reads there, and a change of the list takes a new child
  // at the next send (launchStale). A write outside every working directory is never approved here: a request Claude
  // raises for it is declined, so a file that is there was written without one.
  // The extra folders sit under ~/Library/Caches, outside the temp roots Claude may treat as scratch space.
  describe('extra folders', () => {
    const id = 'live-folders'
    let folder = ''
    let a = ''
    let b = ''
    let c = ''
    let nativeRef = ''
    const tokenA = `TOKEN-A-${randomUUID().slice(0, 8)}`
    const tokenB = `TOKEN-B-${randomUUID().slice(0, 8)}`
    const run = (extraFolders: string[]): RunConfig => ({ runId: id, folder, model: 'claude-haiku-5-5', permissionProfile: 'auto', extraFolders })
    const ended = () => types(id).filter((t) => t === 'turn.completed' || t === 'run.failed').length
    const answered = new Set<string>()
    /** Waits for the turn to end, declining any request it raises (a write outside every working directory). */
    const finishTurn = async (turns: number) => {
      await waitUntil(async () => {
        for (const e of of(id)) {
          if (e.type === 'request.opened' && !answered.has(e.providerRequestId)) {
            answered.add(e.providerRequestId)
            await adapter.answer(id, e.providerRequestId, { kind: 'approval', decision: 'decline' })
          }
        }
        expect(ended()).toBe(turns + 1)
      })
      expect(types(id)).not.toContain('run.failed')
    }
    const lastReply = () => (of(id).filter((e) => e.type === 'message' && e.final).at(-1) as { text: string } | undefined)?.text ?? ''
    /** A turn as the supervisor sends one: foldersChanged with the list, resume with the run's config, the message. */
    const ask = async (extraFolders: string[], text: string) => {
      const turns = ended()
      adapter.foldersChanged(id, extraFolders)
      await adapter.resume({ ...run(extraFolders), nativeRef })
      await adapter.send(id, msg(text))
      await finishTurn(turns)
    }

    beforeAll(() => {
      const cache = join(homedir(), 'Library', 'Caches')
      folder = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-live-claude-')))
      a = realpathSync(mkdtempSync(join(cache, 'orbit-live-claude-extra-')))
      b = realpathSync(mkdtempSync(join(cache, 'orbit-live-claude-extra-')))
      c = realpathSync(mkdtempSync(join(cache, 'orbit-live-claude-extra-')))
      writeFileSync(join(a, 'note.txt'), tokenA)
      writeFileSync(join(b, 'note.txt'), tokenB)
    })

    afterAll(() => {
      for (const d of [folder, a, b, c]) rmSync(d, { recursive: true, force: true })
    })

    /** The session started with folder a, its first turn a read there: started here when a test runs alone. */
    const startedWithA = async () => {
      if (nativeRef) return
      ;({ nativeRef } = await adapter.start(run([a]), msg(`Read ${join(a, 'note.txt')} with the Read tool and reply with its exact content only.`)))
      await finishTurn(0)
    }

    it('reads a file in an extra folder the session started with', async () => {
      await startedWithA()
      console.log('live claude folders first reply:', lastReply().slice(0, 120))
      expect(lastReply()).toContain(tokenA)
    })

    it('reads a file in a folder added mid-session', async () => {
      await startedWithA()
      await ask([a, b], `Read ${join(b, 'note.txt')} with the Read tool and reply with its exact content only.`)
      console.log('live claude folders added reply:', lastReply().slice(0, 120))
      expect(lastReply()).toContain(tokenB)
    })

    // The auto profile lets Claude write anywhere without asking (measured: a write into a folder removed from the list,
    // and into one never added, both land with no request), so the list is no write boundary there. Under the prompting
    // adapter (--permission-mode default) a read inside a working directory needs no approval and one outside asks:
    // that is the boundary --add-dir draws, and the one a removed folder loses.
    it('asks before reading in a folder once it is removed, and not while it is listed', async () => {
      const pid = 'live-folders-ask'
      const cfg: RunConfig = { runId: pid, folder, model: 'claude-haiku-5-5', permissionProfile: 'auto', extraFolders: [a] }
      const read = `Read ${join(a, 'note.txt')} with the Read tool and reply with its exact content only.`
      const reqs = () => opened(pid).length
      const { nativeRef: ref } = await prompting.start(cfg, msg(read))
      await waitUntil(() => expect(turnsDone(pid, 1)).toBe(true))
      expect(ptypes(pid)).not.toContain('run.failed')
      expect(reqs()).toBe(0)

      await prompting.resume({ ...cfg, extraFolders: [b], nativeRef: ref })
      await prompting.send(pid, msg(read))
      await waitUntil(() => expect(reqs() > 0 || turnsDone(pid, 2)).toBe(true))
      console.log('live claude folders removed read: requests', reqs(), 'events', ptypes(pid).join(', '))
      expect(reqs()).toBeGreaterThan(0)
      expect(opened(pid)[0]!.prompt.input['file_path']).toBe(join(a, 'note.txt'))
      await prompting.answer(pid, opened(pid)[0]!.providerRequestId, { kind: 'approval', decision: 'decline' })
      await waitUntil(() => expect(turnsDone(pid, 2)).toBe(true))
    })
  })
})

/** A question a model reasons about before it answers, so its thinking has something to say. */
const PUZZLE =
  'Find the smallest positive integer that leaves remainder 2 when divided by 3, remainder 3 when divided by 5, remainder 2 when divided by 7 and remainder 1 when divided by 11. Work it out, then reply with just the number.'
