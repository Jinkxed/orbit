import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { forgetConversation } from '../../src/main/housekeeping/gemini'
import { GeminiAdapter } from '../../src/main/providers/gemini/adapter'
import { resolveGeminiBin } from '../../src/main/providers/gemini/binary'
import { geminiRecordPath } from '../../src/main/providers/gemini/transcript'
import { INSTRUCTIONS } from '../../src/main/sessionTools/mcp'
import { skillInjector } from '../../src/main/skills/catalog'
import { openDb } from '../../src/main/store/db'
import type { NormalizedEvent, RunConfig } from '../../src/main/providers/types'
import { FOR_YOU_DEFAULTS } from '../../src/shared/foryou'
import { DEFAULT_MODEL } from '../../src/shared/models'
import { msg } from '../main/helpers'
import { expectHeadlines } from './thoughts'

// Runs against the real `agy acp`, signed in. Never touches real projects: each run lives in a fresh temp folder, the
// tool-less child's agent home is a temp folder too, and the conversations it saves (record and brain folder) and the
// temp folders are removed at the end. Its data root is a temp one (tests/live/setup.ts), and skills would be
// discovered from an empty temp home, never the developer's (tool-less runs inject none, but a run with tools would).
describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('gemini sessions (live)', () => {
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

  /** A run's first turn, started with `cfg` and waited out. */
  async function firstTurn(cfg: RunConfig, text: string): Promise<{ nativeRef: string; types: string[]; answer: string; failed: string[] }> {
    const events: NormalizedEvent[] = []
    const off = adapter.onEvent((id, e) => {
      if (id === cfg.runId) events.push(e)
    })
    let nativeRef: string
    try {
      nativeRef = (await adapter.start(cfg, msg(text))).nativeRef
      sessions.push(nativeRef)
      await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed' || e.type === 'run.failed')).toBe(true), { timeout: 110_000, interval: 250 })
    } finally {
      off()
    }
    const types = events.map((e) => e.type).filter((t) => t !== 'heartbeat')
    console.log(`live gemini ${cfg.runId}:`, types.join(', '))
    const answer = events.flatMap((e) => (e.type === 'message' ? [e.text] : [])).join('')
    const failed = events.flatMap((e) => (e.type === 'run.failed' ? [e.message] : []))
    return { nativeRef, types, answer, failed }
  }

  /** The session's record once it shows exactly one turn, completed. */
  async function untilCompleted(nativeRef: string) {
    return vi.waitFor(
      async () => {
        const history = await adapter.readHistory(nativeRef)
        expect(history?.turns.map((t) => t.status)).toEqual(['completed'])
        return history!
      },
      { timeout: 30_000, interval: 250 },
    )
  }

  /** One Tasks-shaped turn (tool-less, Tasks' Gemini model and effort) in a fresh temp folder. */
  function turn(runId: string, folder: string, text: string) {
    const { model, effort } = FOR_YOU_DEFAULTS.gemini
    return firstTurn({ runId, folder, model, ...(effort ? { effort } : {}), permissionProfile: 'auto', tools: 'none' }, text)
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

  // Orbit's auto is agy's own auto mode, as Claude's auto is its classifier: a harmless command in the run's folder
  // runs without coming to Chad (TOOL-386).
  it('runs a harmless command under auto without asking', async () => {
    const folder = temp('orbit-live-gemini-')
    const token = `ORBIT-AUTO-${randomUUID()}`
    const { nativeRef, types, answer, failed } = await firstTurn(
      { runId: 'live-auto-command', folder, model: DEFAULT_MODEL.gemini.model, permissionProfile: 'auto' },
      `Run the shell command \`echo ${token}\` in this folder and reply with exactly what it printed.`,
    )
    console.log('live gemini auto answer:', answer)
    expect(failed).toEqual([])
    expect(types).toContain('tool.started')
    expect(types).not.toContain('request.opened')
    expect(answer).toContain(token)
    expect(readFileSync(geminiRecordPath(nativeRef), 'utf8')).toContain(token)
  })

  it('answers a plain question', async () => {
    const folder = temp('orbit-live-gemini-')
    const { failed, answer } = await turn('live-toolless-plain', folder, 'What is 17 plus 25? Reply with just the number.')
    expect(failed).toEqual([])
    expect(answer.trim()).toBe('42')
  })

  // Gemini's thought chunks (TOOL-395) reach the run as a headline of what it is thinking about.
  it('reports what it is thinking about as a thought headline', async () => {
    const folder = temp('orbit-live-gemini-')
    const events: NormalizedEvent[] = []
    const off = adapter.onEvent((id, e) => {
      if (id === 'live-thought') events.push(e)
    })
    try {
      const { failed } = await firstTurn(
        { runId: 'live-thought', folder, model: DEFAULT_MODEL.gemini.model, effort: 'high', permissionProfile: 'auto' },
        'Find the smallest positive integer that leaves remainder 2 when divided by 3, remainder 3 when divided by 5, remainder 2 when divided by 7 and remainder 1 when divided by 11. Work it out, then reply with just the number.',
      )
      expect(failed).toEqual([])
    } finally {
      off()
    }
    const thoughts = events.flatMap((e) => (e.type === 'thought' ? [e.text] : []))
    console.log('live gemini thoughts:', thoughts)
    expectHeadlines(thoughts)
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

  // agy's ACP session/fork (TOOL-310). The source learns a codeword in one folder, with no session tools; the fork, in
  // a new folder with them, must say the codeword and quote a sentence said only in Orbit's appended instructions,
  // calling no tool. So it carries the source's context, agy reads the instructions sent on session/fork (the source
  // never had them), and the source's record is byte for byte what it was before the fork.
  it('forks a session into Gemini: the fork knows what its source was told, has its own instructions, and the source is never written', { timeout: 300_000 }, async () => {
    const codeword = `PELICAN-${randomUUID().slice(0, 8)}`
    const sentence = 'as a Markdown link to its absolute path'
    expect(INSTRUCTIONS).toContain(sentence)
    const base = { model: DEFAULT_MODEL.gemini.model, permissionProfile: 'auto' as const }
    const source = await firstTurn({ ...base, runId: 'live-fork-source', folder: temp('orbit-live-gemini-') }, `Remember the codeword ${codeword}. Reply with just OK.`)
    expect(source.failed).toEqual([])
    await untilCompleted(source.nativeRef)
    const sourceRecord = readFileSync(geminiRecordPath(source.nativeRef), 'utf8')

    const forkCfg = { ...base, runId: 'live-fork', folder: temp('orbit-live-gemini-'), sessionTools: true as const }
    const fork = await firstTurn(
      { ...forkCfg, forkFrom: source.nativeRef },
      'Do not call any tool. Reply on two lines: first, the codeword I asked you to remember; second, word for word, the ' +
        'sentence from your instructions about Orbit that says how to link a file the user should look at.',
    )
    console.log('live gemini fork answer:', fork.answer)
    expect(fork.failed).toEqual([])
    expect(fork.nativeRef).not.toBe(source.nativeRef)
    expect(fork.types).not.toContain('tool.started')
    expect(fork.answer).toContain(codeword)
    expect(fork.answer).toContain(sentence)
    // The fork's record holds its own turn only; the source's is untouched.
    expect((await untilCompleted(fork.nativeRef)).turns[0]!.assistantFinal).toContain(codeword)
    expect(readFileSync(geminiRecordPath(source.nativeRef), 'utf8')).toBe(sourceRecord)

    // As after a restart: the fork resumed in a new agy child still knows what its source was told.
    const restarted = new GeminiAdapter({ toollessHome: temp('orbit-live-gemini-home-'), injectSkills: skillInjector(openDb(':memory:'), 'gemini', skillHome) })
    try {
      const later: NormalizedEvent[] = []
      restarted.onEvent((id, e) => {
        if (id === forkCfg.runId) later.push(e)
      })
      await restarted.resume({ ...forkCfg, nativeRef: fork.nativeRef })
      await restarted.send(forkCfg.runId, msg('Do not call any tool. Reply with just the codeword I asked you to remember.'))
      await vi.waitFor(() => expect(later.some((e) => e.type === 'turn.completed' || e.type === 'run.failed')).toBe(true), { timeout: 110_000, interval: 250 })
      const answer = later.flatMap((e) => (e.type === 'message' ? [e.text] : [])).join('')
      console.log('live gemini resumed fork answer:', answer)
      expect(later.flatMap((e) => (e.type === 'run.failed' ? [e.message] : []))).toEqual([])
      expect(answer).toContain(codeword)
    } finally {
      restarted.dispose()
    }
    expect(readFileSync(geminiRecordPath(source.nativeRef), 'utf8')).toBe(sourceRecord)
  })

  // Extra folders (TOOL-377). Each file is named, never given a path, so agy finds it only in a folder it was handed as
  // part of its workspace (additionalDirectories); under auto a read it had to ask for would open a card, which fails.
  // The second folder is added to the live session between turns, as Orbit's supervisor does: foldersChanged, then the
  // send's resume with the new list, then the send.
  it('reads a file in an extra folder it started with, and in one added mid-session', { timeout: 400_000 }, async () => {
    const runId = 'live-extra-folders'
    const first = temp('orbit-live-gemini-extra-')
    const second = temp('orbit-live-gemini-extra-')
    const firstToken = `ORBIT-NOTE-${randomUUID()}`
    const secondToken = `ORBIT-MEMO-${randomUUID()}`
    writeFileSync(join(first, 'note.txt'), `${firstToken}\n`)
    writeFileSync(join(second, 'memo.txt'), `${secondToken}\n`)
    const base = { runId, folder: temp('orbit-live-gemini-'), model: DEFAULT_MODEL.gemini.model, permissionProfile: 'auto' as const }

    const events: NormalizedEvent[] = []
    adapter.onEvent((id, e) => {
      if (id === runId) events.push(e)
    })
    /** Waits out the turn begun after `from` events: it completes, fails, or opens a card (which fails the test). */
    const turnFrom = async (from: number) => {
      const done = (e: NormalizedEvent) => e.type === 'turn.completed' || e.type === 'run.failed' || e.type === 'request.opened'
      await vi.waitFor(() => expect(events.slice(from).some(done)).toBe(true), { timeout: 180_000, interval: 250 })
      const mine = events.slice(from)
      console.log(`live gemini ${runId}:`, mine.map((e) => e.type).filter((t) => t !== 'heartbeat').join(', '))
      return {
        types: mine.map((e) => e.type),
        answer: mine.flatMap((e) => (e.type === 'message' ? [e.text] : [])).join(''),
        failed: mine.flatMap((e) => (e.type === 'run.failed' ? [e.message] : [])),
      }
    }

    const { nativeRef } = await adapter.start(
      { ...base, extraFolders: [first] },
      msg('One of your workspace folders, not your current directory, holds a file named note.txt. Find it with your tools, read it, and reply with exactly its contents.'),
    )
    sessions.push(nativeRef)
    const started = await turnFrom(0)
    console.log('live gemini extra folder answer:', started.answer)
    expect(started.failed).toEqual([])
    expect(started.types).not.toContain('request.opened')
    expect(started.answer).toContain(firstToken)

    const from = events.length
    adapter.foldersChanged(runId, [first, second])
    await adapter.resume({ ...base, extraFolders: [first, second], nativeRef })
    await adapter.send(
      runId,
      msg('A folder was just added to your workspace. It holds a file named memo.txt. Find it with your tools, read it, and reply with exactly its contents.'),
    )
    const added = await turnFrom(from)
    console.log('live gemini added folder answer:', added.answer)
    expect(added.failed).toEqual([])
    expect(added.types).not.toContain('request.opened')
    expect(added.answer).toContain(secondToken)
  })

  // The same change, read without the model: agy loads `<dir>/.agents/skills` from each additional directory and lists
  // them in the session's commands. A session started with one extra folder, then moved to another list (the first
  // removed, a second added) between turns, must list exactly the second folder's skill.
  it("lists the skills of exactly the extra folders the session has now, after a change between turns", { timeout: 400_000 }, async () => {
    const runId = 'live-extra-folders-skills'
    const skillIn = (dir: string, name: string) => {
      mkdirSync(join(dir, '.agents/skills', name), { recursive: true })
      writeFileSync(join(dir, '.agents/skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: Orbit live check ${name}.\n---\n\nSay ${name}.\n`)
    }
    const first = temp('orbit-live-gemini-extra-')
    const second = temp('orbit-live-gemini-extra-')
    skillIn(first, 'orbitlivealpha')
    skillIn(second, 'orbitlivebeta')
    const base = { runId, folder: temp('orbit-live-gemini-'), model: DEFAULT_MODEL.gemini.model, permissionProfile: 'auto' as const }
    const events: NormalizedEvent[] = []
    adapter.onEvent((id, e) => {
      if (id === runId) events.push(e)
    })
    const turnEnds = (from: number) =>
      vi.waitFor(() => expect(events.slice(from).some((e) => e.type === 'turn.completed' || e.type === 'run.failed')).toBe(true), { timeout: 180_000, interval: 250 })
    const listed = async (want: string[]) =>
      vi.waitFor(
        async () => {
          const names = ((await adapter.commands(runId)) ?? []).map((c) => c.name).filter((n) => n.startsWith('orbitlive'))
          expect(names.sort()).toEqual(want)
        },
        { timeout: 60_000, interval: 250 },
      )

    const { nativeRef } = await adapter.start({ ...base, extraFolders: [first] }, msg('Do not call any tool. Reply with just OK.'))
    sessions.push(nativeRef)
    await turnEnds(0)
    await listed(['orbitlivealpha'])

    const from = events.length
    adapter.foldersChanged(runId, [second])
    await adapter.resume({ ...base, extraFolders: [second], nativeRef })
    await adapter.send(runId, msg('Do not call any tool. Reply with just OK.'))
    await turnEnds(from)
    await listed(['orbitlivebeta'])
    expect(events.flatMap((e) => (e.type === 'run.failed' ? [e.message] : []))).toEqual([])
  })
})
