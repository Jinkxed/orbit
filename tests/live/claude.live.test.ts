import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { ClaudeAdapter } from '../../src/main/providers/claude/adapter'
import { skillInjector } from '../../src/main/skills/catalog'
import { openDb } from '../../src/main/store/db'
import type { NormalizedEvent, RunConfig } from '../../src/main/providers/types'
import { shortOrbitHome } from '../processes'
import { msg } from '../main/helpers'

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
})
