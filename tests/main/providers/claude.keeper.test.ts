// @vitest-environment node
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { attachKept, KeptChild, markReleased, releasedAs, sourceKeeperLaunch } from '../../../src/main/keeper/client'
import { keptClaudeArgs, startClaudeKeeper } from '../../../src/main/keeper/keeper'
import { buildClaudeArgs, isKeptClaudeChild, keptChildOf, keptChildRefusal, type KeptClaudeChild } from '../../../src/main/providers/claude/args'
import { CALL_LIMIT_S, sessionToolsServer } from '../../../src/main/sessionTools/launch'
import { KEEPER_FILES, KEEPER_PROTOCOL, keeperDir, keeperSocket, newKeeperGen, parseKeeperBuffer, type KeeperExit, type KeeperMeta } from '../../../src/main/keeper/protocol'
import { ClaudeAdapter, type ClaudeAdapterOptions, memoryKeeperState, RECENT_PID_MS, SKILLS_STALE, SKILLS_WAIT, type KeeperStateStore, type KeptState } from '../../../src/main/providers/claude/adapter'
import { ProcessAwayError, StoppedBeforeSendError, type NormalizedEvent, type RunConfig } from '../../../src/main/providers/types'
import { resolveClaudeBin } from '../../../src/main/providers/claude/binary'
import { fakeJobs } from '../../fakeJobs'
import { alive, killAll, shortOrbitHome, waitForPid, waitUntil } from '../../processes'
import { noSkills } from './fakeAppServer'
import { msg } from '../helpers'
import { fakeClaudeBin } from '../../fixtures/nodeLauncher'

/** The fake claude as the executable a keeper runs as its claude CLI. */
const FAKE_BIN = fakeClaudeBin()
/** The keeper run from its TypeScript source, as the keeper tests run it. */
const LAUNCH = sourceKeeperLaunch()
const TITLE = 'Fix login'

type Json = Record<string, unknown>

let home: string
let priorHome: string | undefined
/** Every process a test started, killed in afterEach if still alive. */
let pids: number[]
/** Kept children to let go of after each test, and the in-process keepers' exits still pending. */
let kept: KeptChild[]
let exits: Promise<number>[]

beforeEach(() => {
  priorHome = process.env['ORBIT_HOME']
  home = shortOrbitHome()
  process.env['ORBIT_HOME'] = home
  pids = []
  kept = []
  exits = []
})

afterEach(async () => {
  for (const c of kept) await c.detach()
  await killAll(pids)
  await Promise.race([Promise.all(exits), new Promise((r) => setTimeout(r, 3000))])
  if (priorHome === undefined) delete process.env['ORBIT_HOME']
  else process.env['ORBIT_HOME'] = priorHome
  rmSync(home, { recursive: true, force: true })
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** The generations of a run's keepers with a folder, oldest first. */
const gensOf = (runId: string): string[] => {
  try {
    return readdirSync(join(home, 'keepers', runId)).sort()
  } catch {
    return []
  }
}
/** The folder of the run's newest keeper. */
const dirOf = (runId: string): string => keeperDir(runId, gensOf(runId).at(-1)!)
const readMeta = (runId: string): KeeperMeta => JSON.parse(readFileSync(join(dirOf(runId), KEEPER_FILES.meta), 'utf8')) as KeeperMeta
const readExit = (runId: string): KeeperExit => JSON.parse(readFileSync(join(dirOf(runId), KEEPER_FILES.exit), 'utf8')) as KeeperExit
/** The numbers of the lines the newest keeper's buffer.jsonl holds unacked. */
const bufferNs = (runId: string): number[] => parseKeeperBuffer(readFileSync(join(dirOf(runId), KEEPER_FILES.buffer), 'utf8')).map((l) => l.n)

function connectTo(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    socket.once('connect', () => {
      socket.off('error', reject)
      resolve(socket)
    })
    socket.once('error', reject)
  })
}

/** Each run's own folder, by which the keeper seam finds the run a child is for. */
const runOfFolder = new Map<string, string>()

function newRun(): RunConfig {
  const runId = randomUUID()
  const folder = join(home, 'w', runId.slice(0, 8))
  mkdirSync(folder, { recursive: true })
  runOfFolder.set(folder, runId)
  return { runId, folder, model: 'claude-haiku-5-5', permissionProfile: 'auto', title: TITLE }
}

/** The session id a child was started with: its own, or the one it resumes. */
const sessionOf = (args: string[]): string => args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1]!
/** The typed launch spawnKept would have given the keeper for these args: the speed and effort they say, the rest a stand-in. */
const childOf = (args: string[]): KeptClaudeChild => ({
  model: args[args.indexOf('--model') + 1]!,
  ...(args.includes('--effort') ? { effort: args[args.indexOf('--effort') + 1]! } : {}),
  fast: (JSON.parse(args[args.indexOf('--settings') + 1]!) as { fastMode: boolean }).fastMode,
  permissionProfile: 'auto',
  ...(args.includes('--add-dir') ? { skillsDir: args[args.indexOf('--add-dir') + 1]! } : {}),
  resume: args.includes('--resume'),
})

interface Rig {
  /** A new adapter, as a newly launched Orbit has; its events are recorded under the same index. */
  make(opts?: Partial<ClaudeAdapterOptions>): ClaudeAdapter
  events: { runId: string; e: NormalizedEvent }[][]
  /** Every kept child the adapters spawned, with the args they were given. */
  spawned: { runId: string; child: KeptChild; args: string[] }[]
  notes: string[][]
  /** Background jobs the keepers' and the adapters' readers report. */
  jobs: { keeper: number; adapter: Map<string, number> }
  /** Each run's newest keeper exit (in-process keepers exit by calling deps.exit). */
  keeperExit(runId: string): Promise<number>
  /** The turn state store every adapter of the rig shares, as each Orbit launch shares the database. */
  store: KeeperStateStore
}

/**
 * Adapters whose `spawn` seam starts a keeper in this process (its child a real fake-claude process) and returns the
 * kept child, so notifications and the jobs readers are injected. Acks of line
 * `dropAcksFrom` and later never leave; a new keeper starts `connectDelayMs` late, its folder made at once with
 * `makeFolder`, as spawnKept makes it.
 */
function rig(opts: { dropAcksFrom?: number; connectDelayMs?: number; makeFolder?: boolean } = {}): Rig {
  const events: Rig['events'] = []
  const spawned: Rig['spawned'] = []
  const notes: string[][] = []
  const jobs: Rig['jobs'] = { keeper: 0, adapter: new Map() }
  const keeperExits = new Map<string, Promise<number>>()
  const store = memoryKeeperState()
  const spawn = (_bin: string, args: string[], cwd: string): KeptChild => {
    const runId = runOfFolder.get(cwd)!
    const gen = newKeeperGen()
    // As spawnKept makes it, before the keeper is up.
    if (opts.makeFolder) mkdirSync(keeperDir(runId, gen), { recursive: true, mode: 0o700 })
    const child = new KeptChild(runId, gen, async () => {
      let exit!: (code: number) => void
      const exited = new Promise<number>((r) => (exit = r))
      exits.push(exited)
      keeperExits.set(runId, exited)
      if (opts.connectDelayMs) await sleep(opts.connectDelayMs)
      await startClaudeKeeper(
        { runId, gen, sessionId: sessionOf(args), title: TITLE, bin: FAKE_BIN, child: childOf(args), cwd, jobsCheckMs: 60_000 },
        { notify: (title, body) => notes.push([title, body]), pendingJobs: async () => fakeJobs(jobs.keeper), firstClientMs: 60_000, exit, log: () => {} },
      )
      // The child record spawnKept writes, with the launch the adapter gave (the fake child runs in its place).
      writeFileSync(join(keeperDir(runId, gen), KEEPER_FILES.child), JSON.stringify(childOf(args)), { mode: 0o600 })
      pids.push(JSON.parse(readFileSync(join(keeperDir(runId, gen), KEEPER_FILES.meta), 'utf8')).childPid as number)
      return connectTo(keeperSocket(runId, gen))
    })
    if (opts.dropAcksFrom !== undefined) {
      // As if Orbit died before its acks left: they are flushed later, and never were.
      const ack = child.ack.bind(child)
      child.ack = (n) => (n < opts.dropAcksFrom! ? ack(n) : undefined)
    }
    kept.push(child)
    spawned.push({ runId, child, args })
    return child
  }
  const make = (extra: Partial<ClaudeAdapterOptions> = {}) => {
    const adapter = new ClaudeAdapter({
      injectSkills: noSkills,
      binPath: '/fake/claude',
      env: {},
      spawn,
      pendingJobs: async (ref) => fakeJobs(jobs.adapter.get(ref) ?? 0),
      keeperState: store,
      ...extra,
    })
    const list: Rig['events'][number] = []
    events.push(list)
    adapter.onEvent((runId, e) => list.push({ runId, e }))
    return adapter
  }
  return { make, events, spawned, notes, jobs, keeperExit: (runId) => keeperExits.get(runId)!, store }
}

const kinds = (list: { e: NormalizedEvent }[]) => list.map((x) => x.e.type).filter((t) => t !== 'heartbeat')
const messages = (list: { e: NormalizedEvent }[]) =>
  list.flatMap((x) => (x.e.type === 'message' ? [{ text: x.e.text, final: x.e.final }] : []))

/** The kept child an adapter drives for a run, to write the fake's own control lines to it. */
function keptOf(adapter: ClaudeAdapter, runId: string): KeptChild {
  const sessions = (adapter as unknown as { sessions: Map<string, { proc: { child: KeptChild } | null }> }).sessions
  return sessions.get(runId)!.proc!.child
}
const fakeLine = (m: Json) => `${JSON.stringify({ type: 'fake', ...m })}\n`
/** The skills folder oneSkill injects, the same for every run (as a folder's is). */
const ONE_SKILL_DIR = '/orbit-test/no-skills'
/** One skill injected: a child must load it (at launch, or by a reload), unlike noSkills' empty set. */
const oneSkill = async (): Promise<{ dir: string; skills: { name: string; dir: string }[] }> => ({ dir: ONE_SKILL_DIR, skills: [{ name: 'probe-alpha', dir: '/orbit-test/skills/probe-alpha' }] })
/** Every line written to a kept child's stdin from now on. */
function recordWrites(child: KeptChild): string[] {
  const written: string[] = []
  const write = child.stdin.write.bind(child.stdin)
  child.stdin.write = ((chunk: string, ...rest: never[]) => (written.push(String(chunk)), write(chunk, ...rest))) as typeof child.stdin.write
  return written
}

describe('claude adapter through a keeper', () => {
  it('detaches mid-turn, the turn goes on, and the next Orbit receives the rest exactly once with its held text', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('tick 20'))
    // The echo is flushed once the first tick arrives; that tick's text is then held, not yet said.
    await waitUntil(() => expect(messages(r.events[0]!).map((m) => m.text)).toContain('echo: tick 20'))
    await a.dispose()
    const saidByA = messages(r.events[0]!).length
    // The turn keeps producing output with no client attached.
    await sleep(250)
    const childPid = readMeta(run.runId).childPid!
    expect(alive(childPid)).toBe(true)

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    const all = [...messages(r.events[0]!), ...messages(r.events[1]!)]
    expect(all).toEqual([
      { text: 'echo: tick 20', final: false },
      ...Array.from({ length: 19 }, (_, i) => ({ text: `tick ${i + 1}`, final: false })),
      { text: 'ticked 20', final: true },
    ])
    // The text A held when it let go is said by B, which restored it from the keeper.
    expect(saidByA).toBeLessThan(all.length - 1)
    expect([...kinds(r.events[0]!), ...kinds(r.events[1]!)].filter((t) => t === 'turn.completed')).toHaveLength(1)
    expect(r.spawned).toHaveLength(1)
    // Everything B handled is acked.
    await waitUntil(() => expect(bufferNs(run.runId)).toEqual([]))
  })

  it('a child taken back asks for its commands again, which the first Orbit had acked', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    await waitUntil(async () => expect(await a.commands(run.runId)).toEqual([{ name: 'fake-skill', description: 'A fake skill', scope: 'project' }]))
    await waitUntil(() => expect(bufferNs(run.runId)).toEqual([]))
    await a.dispose()

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    await waitUntil(async () => expect(await b.commands(run.runId)).toEqual([{ name: 'fake-skill', description: 'A fake skill', scope: 'project' }]))
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toEqual(['message', 'turn.completed']))
  })

  it('a child taken back reloads its skills on its first send, its loaded set unknown, then only when the set changes', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    await sleep(100)
    await a.dispose()

    const b = r.make({ injectSkills: oneSkill })
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    const written: string[] = []
    const stdin = keptOf(b, run.runId).stdin
    const write = stdin.write.bind(stdin)
    stdin.write = ((chunk: string, ...rest: never[]) => (written.push(String(chunk)), write(chunk, ...rest))) as typeof stdin.write
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    const reloads = () => written.filter((l) => l.includes('"reload_skills"')).length
    await b.send(run.runId, msg('next'))
    expect(reloads()).toBe(1)
    await waitUntil(() => expect(kinds(r.events[1]!).filter((k) => k === 'turn.completed')).toHaveLength(2))
    await b.send(run.runId, msg('again'))
    expect(reloads()).toBe(1)
    expect(r.spawned).toHaveLength(1)
  })

  it('a reload refused for a child taken back fails the send, saying the set was unknown and naming the CLI', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    await sleep(100)
    await a.dispose()

    const b = r.make({ cliVersion: async () => '9.9.9', injectSkills: oneSkill })
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'refuse-reloads' }))
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    await expect(b.send(run.runId, msg('next'))).rejects.toThrow(
      `Claude Code 9.9.9 could not reload the skills of ${run.folder} for a session taken back from its keeper: no reload`,
    )
  })

  it('a reload a child taken back never acknowledges fails the send, naming the CLI, sending nothing (D: reattached unacknowledged reload)', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    await sleep(100)
    await a.dispose()

    const b = r.make({ cliVersion: async () => '9.9.9', controlTimeoutMs: 500, injectSkills: oneSkill })
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'ignore-reloads' }))
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    const turns = kinds(r.events[1]!).filter((k) => k === 'turn.started').length
    await expect(b.send(run.runId, msg('next'))).rejects.toThrow(
      `Claude Code 9.9.9 could not reload the skills of ${run.folder} for a session taken back from its keeper: claude did not acknowledge reload_skills within 500ms`,
    )
    expect(kinds(r.events[1]!).filter((k) => k === 'turn.started')).toHaveLength(turns)
  })

  it('a child taken back that was launched with the skills folder reloads even when nothing is injected now: skills removed meanwhile go (M2)', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make({ injectSkills: oneSkill })
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    await sleep(100)
    await a.dispose()

    // The skill was removed while Orbit was closed: the child still holds it until it reloads.
    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    const written = recordWrites(keptOf(b, run.runId))
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    await b.send(run.runId, msg('next'))
    expect(written.filter((l) => l.includes('"reload_skills"'))).toHaveLength(1)
    await waitUntil(() => expect(kinds(r.events[1]!).filter((k) => k === 'turn.completed')).toHaveLength(2))
    await b.send(run.runId, msg('again'))
    expect(written.filter((l) => l.includes('"reload_skills"'))).toHaveLength(1)
    expect(r.spawned).toHaveLength(1)
  })

  it.each([
    ['refuses', 'refuse-reloads', {}],
    ['never answers', 'ignore-reloads', { controlTimeoutMs: 300 }],
  ] as const)('with nothing injected, a reload the child taken back %s does not fail the send: the run says once that removed skills may still be listed (N1)', async (_what, does, extra) => {
    const r = rig()
    const run = newRun()
    const a = r.make({ injectSkills: oneSkill })
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    await sleep(100)
    await a.dispose()

    const b = r.make(extra)
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    const written = recordWrites(keptOf(b, run.runId))
    keptOf(b, run.runId).stdin.write(fakeLine({ do: does }))
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    await b.send(run.runId, msg('next'))
    await waitUntil(() => expect(kinds(r.events[1]!).filter((k) => k === 'turn.completed')).toHaveLength(2))
    await b.send(run.runId, msg('again'))
    expect(written.filter((l) => l.includes('"next"') || l.includes('"again"'))).toHaveLength(2)
    expect(written.filter((l) => l.includes('"reload_skills"'))).toHaveLength(1)
    expect(r.events[1]!.filter((x) => x.e.type === 'notice').map((x) => x.e)).toEqual([{ type: 'notice', message: SKILLS_STALE }])
  })

  it('a child taken back whose kept config does not read is not reloaded while nothing is injected (N1)', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    await sleep(100)
    await a.dispose()
    writeFileSync(join(dirOf(run.runId), KEEPER_FILES.child), '{not json')

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    const written = recordWrites(keptOf(b, run.runId))
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'refuse-reloads' }))
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    await b.send(run.runId, msg('next'))
    expect(written.filter((l) => l.includes('"reload_skills"'))).toEqual([])
    expect(written.filter((l) => l.includes('"next"'))).toHaveLength(1)
    expect(r.events[1]!.filter((x) => x.e.type === 'notice')).toEqual([])
  })

  it('a child taken back that never had the skills folder needs no reload while no skill is injected: a CLI that refuses reloads still takes the send (K1)', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    await sleep(100)
    await a.dispose()
    // As an Orbit from before skills wrote it: no skills folder, so its child never loaded an injected skill.
    const childFile = join(dirOf(run.runId), KEEPER_FILES.child)
    const { skillsDir: _dropped, ...older } = JSON.parse(readFileSync(childFile, 'utf8')) as KeptClaudeChild
    writeFileSync(childFile, JSON.stringify(older))

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    const written = recordWrites(keptOf(b, run.runId))
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'refuse-reloads' }))
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    await b.send(run.runId, msg('next'))
    await b.send(run.runId, msg('again'))
    expect(written.filter((l) => l.includes('"reload_skills"'))).toEqual([])
    expect(written.filter((l) => l.includes('"next"') || l.includes('"again"'))).toHaveLength(2)
    expect(r.spawned).toHaveLength(1)
  })

  it('a child taken back that an older Orbit launched without the skills folder is relaunched with it on the next send, not reloaded (K1)', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    await sleep(100)
    await a.dispose()
    // As an Orbit from before skills wrote it: no skills folder, so its child was launched without --add-dir.
    const childFile = join(dirOf(run.runId), KEEPER_FILES.child)
    const { skillsDir: _dropped, ...older } = JSON.parse(readFileSync(childFile, 'utf8')) as KeptClaudeChild
    writeFileSync(childFile, JSON.stringify(older))

    const b = r.make({ injectSkills: oneSkill })
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    const written = recordWrites(keptOf(b, run.runId))
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'refuse-reloads' }))
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    await b.send(run.runId, msg('next'))
    expect(written.filter((l) => l.includes('"reload_skills"'))).toEqual([])
    expect(r.spawned).toHaveLength(2)
    expect(r.spawned[1]!.args).toEqual(expect.arrayContaining(['--add-dir', ONE_SKILL_DIR, '--resume', nativeRef]))
    // The new child loaded the set at launch: a send with the set unchanged reloads nothing.
    const relaunched = recordWrites(keptOf(b, run.runId))
    await b.send(run.runId, msg('again'))
    expect(relaunched.filter((l) => l.includes('"reload_skills"'))).toEqual([])
    expect(r.spawned).toHaveLength(2)
  })

  it('a send while that older child runs a turn goes into the turn without a reload, and the child is relaunched once the turn ends (K1)', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    await sleep(100)
    await a.dispose()
    const childFile = join(dirOf(run.runId), KEEPER_FILES.child)
    const { skillsDir: _dropped, ...older } = JSON.parse(readFileSync(childFile, 'utf8')) as KeptClaudeChild
    writeFileSync(childFile, JSON.stringify(older))

    const b = r.make({ injectSkills: oneSkill, staleGraceMs: 50 })
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    const written = recordWrites(keptOf(b, run.runId))
    const order: string[] = []
    const stdin = keptOf(b, run.runId).stdin
    const write = stdin.write.bind(stdin)
    stdin.write = ((chunk: string, ...rest: never[]) => (String(chunk).includes('"more"') && order.push('written'), write(chunk, ...rest))) as typeof stdin.write
    b.onEvent((_runId, e) => void (e.type === 'notice' && order.push('notice')))
    // Mid-turn: the message joins it, as any send does; the child is not stopped under it.
    await b.send(run.runId, msg('more'))
    expect(written.filter((l) => l.includes('"reload_skills"'))).toEqual([])
    expect(written.filter((l) => l.includes('"more"'))).toHaveLength(1)
    // Not silently: once the message is written, the run says the skills wait for the turn (M3, N4).
    expect(r.events[1]!.filter((x) => x.e.type === 'notice').map((x) => x.e)).toEqual([{ type: 'notice', message: SKILLS_WAIT.turn }])
    expect(order).toEqual(['written', 'notice'])
    expect(r.spawned).toHaveLength(1)
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    // Stopped once the turn is over, so the next send resumes the session in a child that loads the folder.
    await waitUntil(() => expect(b.hold(run.runId).live).toBe(false))
    await b.send(run.runId, msg('next'))
    expect(r.spawned).toHaveLength(2)
    expect(r.spawned[1]!.args).toEqual(expect.arrayContaining(['--add-dir', ONE_SKILL_DIR]))
  })

  it('a send to that older child while its background jobs run says the skills wait for them, each time, and it is relaunched once they end (M3)', async () => {
    const r = rig()
    r.jobs.keeper = 1
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hi'))
    r.jobs.adapter.set(nativeRef, 1)
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.completed'))
    await a.dispose()
    const childFile = join(dirOf(run.runId), KEEPER_FILES.child)
    const { skillsDir: _dropped, ...older } = JSON.parse(readFileSync(childFile, 'utf8')) as KeptClaudeChild
    writeFileSync(childFile, JSON.stringify(older))

    const b = r.make({ injectSkills: oneSkill, staleGraceMs: 50, jobsCheckMs: 50 })
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    const notices = () => r.events[1]!.filter((x) => x.e.type === 'notice')
    // A job runs: stopping the child would end it, so the message goes to the child as it is, and the run says so.
    await b.send(run.runId, msg('again'))
    expect(notices().map((x) => x.e)).toEqual([{ type: 'notice', message: SKILLS_WAIT.jobs }])
    await waitUntil(() => expect(kinds(r.events[1]!).filter((k) => k === 'turn.completed')).toHaveLength(1))
    await b.send(run.runId, msg('more'))
    expect(notices()).toHaveLength(2)
    await waitUntil(() => expect(kinds(r.events[1]!).filter((k) => k === 'turn.completed')).toHaveLength(2))
    expect(r.spawned).toHaveLength(1)
    // The job ends: the child is stopped, and the next send resumes the session in one that loads the folder.
    r.jobs.adapter.set(nativeRef, 0)
    await waitUntil(() => expect(b.hold(run.runId).live).toBe(false))
    await b.send(run.runId, msg('last'))
    expect(r.spawned).toHaveLength(2)
    expect(r.spawned[1]!.args).toEqual(expect.arrayContaining(['--add-dir', ONE_SKILL_DIR]))
    expect(notices()).toHaveLength(2)
  })

  it('a send to that older child when its record cannot be read says the skills wait for the quiet, and it is relaunched then (N4)', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    await sleep(100)
    await a.dispose()
    const childFile = join(dirOf(run.runId), KEEPER_FILES.child)
    const { skillsDir: _dropped, ...older } = JSON.parse(readFileSync(childFile, 'utf8')) as KeptClaudeChild
    writeFileSync(childFile, JSON.stringify(older))

    const b = r.make({ injectSkills: oneSkill, staleGraceMs: 50, pendingJobs: async () => { throw new Error('record unreadable') } })
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    await b.send(run.runId, msg('again'))
    expect(r.events[1]!.filter((x) => x.e.type === 'notice').map((x) => x.e)).toEqual([{ type: 'notice', message: SKILLS_WAIT.quiet }])
    expect(r.spawned).toHaveLength(1)
    await waitUntil(() => expect(b.hold(run.runId).live).toBe(false))
    await b.send(run.runId, msg('next'))
    expect(r.spawned[1]!.args).toEqual(expect.arrayContaining(['--add-dir', ONE_SKILL_DIR]))
  })

  it('completes a reattached turn with the text held before the detach when the result has none', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    await sleep(100)
    await a.dispose()

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: '' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toEqual(['message', 'turn.completed']))
    expect(messages(r.events[1]!)).toEqual([{ text: 'echo: hold', final: true }])
    expect(messages(r.events[0]!)).toEqual([])
  })

  it('lines handled but neither acked nor in any state the keeper kept before a crash replay without a duplicate event', async () => {
    const r = rig({ dropAcksFrom: 3 })
    r.jobs.keeper = 1 // keeps the idle child alive with no client
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('quiet'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started', 'message', 'turn.completed']))
    // Orbit dies: lines 3 to 5 (the turn's text, a status line that changes no turn state, and the result) were handled,
    // their events stored, but no ack or keeper state for them ever left. Line 1 answered the initialize request; line 2
    // began the turn.
    await waitUntil(() => expect((r.store.read(run.runId) as KeptState | null)?.handled[r.spawned[0]!.child.gen]).toBe(5))
    // The ack of line 2 leaves on a later event-loop turn than the stored state; detach resolves true only once the
    // keeper read every byte A sent (acks reach buffer.jsonl as they are read), so the buffer is final after it.
    expect(await r.spawned[0]!.child.detach()).toBe(true)
    expect(bufferNs(run.runId)).toEqual([3, 4, 5])

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    // Replayed to B once, which drops them as already stored and acks them.
    await waitUntil(() => expect(bufferNs(run.runId)).toEqual([]))
    expect(kinds(r.events[1]!)).toEqual([])
    expect(messages(r.events[0]!)).toEqual([{ text: 'echo: quiet', final: true }])
    // The run is idle in B too: the next message is a new turn of the kept child.
    await b.send(run.runId, msg('again'))
    await waitUntil(() => expect(kinds(r.events[1]!)).toEqual(['turn.started', 'message', 'turn.completed']))
    expect(messages(r.events[1]!)).toEqual([{ text: 'echo: again', final: true }])
  })

  it('a replayed request opens again only while the child still waits on it', async () => {
    const r = rig({ dropAcksFrom: 1 })
    r.jobs.keeper = 1 // keeps the idle child alive with no client
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('ask'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('request.opened'))
    // Answered in A, and the child has the answer; A dies before acking anything, so the request line replays.
    await a.answer(run.runId, 'req-1', { kind: 'approval', decision: 'accept' })
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.completed'))
    await r.spawned[0]!.child.detach()
    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    // The replayed lines come before the next turn's: once its request opened, req-1 would have opened first.
    await b.send(run.runId, msg('ask'))
    await waitUntil(() => expect(kinds(r.events[1]!)).toEqual(['turn.started', 'request.opened']))
    expect(r.events[1]![1]!.e).toMatchObject({ providerRequestId: 'req-2' })

    // Answered in B, but the answer never reaches the child (B's connection goes before the keeper takes it): after B
    // dies, C shows the request again.
    const kept = keptOf(b, run.runId)
    kept.answerIfOpen = () => Promise.reject(new Error('Lost connection before the keeper confirmed the answer'))
    await expect(b.answer(run.runId, 'req-2', { kind: 'approval', decision: 'accept' })).rejects.toThrow(/Lost connection/)
    await kept.detach()
    const c = r.make()
    expect(await c.reattach({ ...run, nativeRef })).toBe('attached')
    await waitUntil(() => expect(kinds(r.events[2]!)).toEqual(['request.opened']))
    expect(r.events[2]![0]!.e).toMatchObject({ providerRequestId: 'req-2' })
  })

  it("Orbit's own answer to a kept child's request goes through its keeper's guarded answer, never raw input", async () => {
    const r = rig()
    const run = newRun()
    const a = r.make({ pendingJobs: async () => [], jobsCheckMs: 20 })
    await a.start(run, msg('ask'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('request.opened'))
    const written = recordWrites(keptOf(a, run.runId))
    // Released to another process, the session's open request is declined by Orbit itself, so its turn can end.
    a.releaseWhenIdle(run.runId)
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.completed'))
    expect(r.events[0]!.filter((x) => x.e.type === 'request.closed')).toHaveLength(1)
    // The keeper drops an answer to a permission request on raw input: none went that way.
    expect(written.filter((l) => l.includes('control_response'))).toEqual([])
  })

  it('a request cancelled while detached closes after reattach', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('askcancel 300'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('request.opened'))
    await a.dispose()
    // The cancel comes while no client is attached.
    await waitUntil(() => expect(bufferNs(run.runId).length).toBeGreaterThan(0))
    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    await waitUntil(() => expect(kinds(r.events[1]!)).toEqual(['request.closed']))
    expect(r.events[1]![0]!.e).toMatchObject({ providerRequestId: 'req-1' })
  })

  it('an approval opened while detached notifies once and is answerable after reattach', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('ask 300'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.started'))
    await a.dispose()
    await waitUntil(() => expect(r.notes).toEqual([['Orbit', `${TITLE} needs you`]]))
    expect(kinds(r.events[0]!)).not.toContain('request.opened')

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    await waitUntil(() => expect(kinds(r.events[1]!)).toEqual(['request.opened']))
    const opened = r.events[1]![0]!.e as Extract<NormalizedEvent, { type: 'request.opened' }>
    expect(opened).toMatchObject({ providerRequestId: 'req-1', kind: 'approval' })
    await b.answer(run.runId, 'req-1', { kind: 'approval', decision: 'accept' })
    await waitUntil(() => expect(kinds(r.events[1]!)).toEqual(['request.opened', 'request.closed', 'message', 'turn.completed']))
    expect(messages(r.events[1]!)).toEqual([{ text: 'answered', final: true }])
    expect(r.notes).toHaveLength(1)
  })

  it('a keeper that finished while detached replays as a completed turn, released at the exit time', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('tick 3'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.started'))
    await a.dispose()
    // Idle with no client and no jobs: the keeper ends the child, which exits, and so does the keeper.
    await r.keeperExit(run.runId)
    const exit = readExit(run.runId)
    const { childPid } = readMeta(run.runId)

    const resultAt = parseKeeperBuffer(readFileSync(join(dirOf(run.runId), KEEPER_FILES.buffer), 'utf8')).find((l) => (JSON.parse(l.line) as Json)['type'] === 'result')!.at!

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('replayed')
    expect(kinds(r.events[1]!).slice(-2)).toEqual(['message', 'turn.completed'])
    // Its end is marked replayed (it happened before this launch, whenever Orbit stores it), at when its keeper got it.
    expect(r.events[1]!.findLast((x) => x.e.type === 'turn.completed')?.e).toEqual({ type: 'turn.completed', completedAt: new Date(resultAt).toISOString(), replayed: true })
    expect(messages(r.events[1]!).at(-1)).toEqual({ text: 'ticked 3', final: true })
    expect([...kinds(r.events[0]!), ...kinds(r.events[1]!)].filter((t) => t === 'turn.completed')).toHaveLength(1)
    expect(b.hold(run.runId)).toEqual({ live: false, goneAt: Date.parse(exit.at) })
    expect(b.ownPids(Date.parse(exit.at) + 1000).has(childPid!)).toBe(true)
    // Replayed once: the folder is gone (the run's own folder right after, removed asynchronously), so the next launch
    // has nothing to replay.
    await waitUntil(() => expect(existsSync(join(home, 'keepers', run.runId))).toBe(false))
    expect(await r.make().reattach({ ...run, nativeRef })).toBe('none')

    // The next message resumes in a new child.
    await b.send(run.runId, msg('again'))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.started'))
    expect(r.spawned).toHaveLength(2)
    expect(r.spawned[1]!.args.slice(-2)).toEqual(['--resume', nativeRef])
  })

  it('a reattached live child is among ownPids, and interrupt and stop reach it', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.started'))
    await sleep(100)
    await a.dispose()
    const { childPid } = readMeta(run.runId)

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    expect(b.ownPids().has(childPid!)).toBe(true)
    expect(b.hold(run.runId)).toEqual({ live: true, goneAt: null })

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await b.interrupt(run.runId)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
    // The interrupted turn's late result is dropped: handled (its turn state stored as no longer dropping), no event.
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result' }))
    await waitUntil(() => expect(r.store.read(run.runId)).toMatchObject({ busy: false, dropping: false }))
    expect(kinds(r.events[1]!)).toEqual([])

    await b.stop(run.runId)
    await waitUntil(() => expect(alive(childPid!)).toBe(false))
    await r.keeperExit(run.runId)
    expect(kinds(r.events[1]!)).not.toContain('run.failed')
    await waitUntil(() => expect(existsSync(join(home, 'keepers', run.runId))).toBe(false))
  })

  it('dispose stops an idle child and detaches a busy one, one with an open request, and one with jobs running', async () => {
    const r = rig()
    r.jobs.keeper = 1
    const a = r.make()
    const idle = newRun()
    const busy = newRun()
    const asking = newRun()
    const jobs = newRun()
    await a.start(idle, msg('hi'))
    const refs = new Map<string, string>()
    for (const [run, text] of [[busy, 'hold'], [asking, 'ask'], [jobs, 'hi']] as const) refs.set(run.runId, (await a.start(run, msg(text))).nativeRef)
    r.jobs.adapter.set(refs.get(jobs.runId)!, 1)
    const done = (runId: string) => r.events[0]!.filter((x) => x.runId === runId).map((x) => x.e.type)
    await waitUntil(() => {
      expect(done(idle.runId)).toContain('turn.completed')
      expect(done(busy.runId)).toContain('turn.started')
      expect(done(asking.runId)).toContain('request.opened')
      expect(done(jobs.runId)).toContain('turn.completed')
    })
    const pid = new Map([idle, busy, asking, jobs].map((run) => [run.runId, readMeta(run.runId).childPid!]))
    await a.dispose()

    await waitUntil(() => expect(alive(pid.get(idle.runId)!)).toBe(false))
    // The stopped child's keeper folder goes with it; the others stay for reattach.
    await waitUntil(() => expect(existsSync(join(home, 'keepers', idle.runId))).toBe(false))
    for (const run of [busy, asking, jobs]) expect(alive(pid.get(run.runId)!)).toBe(true)
    // Detached keepers take a new client.
    const b = r.make()
    for (const run of [busy, asking, jobs]) expect(await b.reattach({ ...run, nativeRef: refs.get(run.runId)! })).toBe('attached')
    expect(kinds(r.events[0]!)).not.toContain('run.failed')

    // The second adapter owns the surviving children now. Stop them through
    // those connections instead of leaving three live keepers for PID cleanup.
    await Promise.all([busy, asking, jobs].map(async ({ runId }) => {
      await b.stop(runId)
      await r.keeperExit(runId)
      expect(alive(pid.get(runId)!)).toBe(false)
    }))
  })

  it('a later send on a reattached idle run with jobs running uses the kept child, not a second --resume', async () => {
    const r = rig()
    r.jobs.keeper = 1
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hi'))
    r.jobs.adapter.set(nativeRef, 1)
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.completed'))
    await a.dispose()
    const { childPid } = readMeta(run.runId)

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    await b.send(run.runId, msg('again'))
    await waitUntil(() => expect(kinds(r.events[1]!)).toEqual(['turn.started', 'message', 'turn.completed']))
    expect(messages(r.events[1]!)).toEqual([{ text: 'echo: again', final: true }])
    expect(r.spawned).toHaveLength(1)
    expect(readMeta(run.runId).childPid).toBe(childPid)
  })

  it("marks the end of a turn a live keeper buffered while Orbit was closed as replayed, and not a turn's end that comes after", async () => {
    const r = rig()
    // A job keeps the child (and its keeper) alive after its turn ends with no client.
    r.jobs.keeper = 1
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('tick 3'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.started'))
    await a.dispose()
    // The turn ends while no Orbit is attached: its result waits in the keeper's buffer.
    const buffered = () => parseKeeperBuffer(readFileSync(join(dirOf(run.runId), KEEPER_FILES.buffer), 'utf8'))
    await waitUntil(() => expect(buffered().some((l) => (JSON.parse(l.line) as Json)['type'] === 'result')).toBe(true))
    const resultAt = buffered().find((l) => (JSON.parse(l.line) as Json)['type'] === 'result')!.at!

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    expect(r.events[1]!.findLast((x) => x.e.type === 'turn.completed')?.e).toEqual({ type: 'turn.completed', completedAt: new Date(resultAt).toISOString(), replayed: true })
    // Every event of a buffered line is marked, its work as well as its end: Orbit stores them all at this launch.
    const replayed = r.events[1]!.filter((x) => x.e.type !== 'heartbeat')
    expect(replayed.map((x) => x.e.type)).toContain('message')
    expect(replayed.every((x) => 'replayed' in x.e && x.e.replayed)).toBe(true)

    await b.send(run.runId, msg('again'))
    await waitUntil(() => expect(kinds(r.events[1]!).filter((t) => t === 'turn.completed')).toHaveLength(2))
    expect(r.events[1]!.findLast((x) => x.e.type === 'turn.completed')?.e).toEqual({ type: 'turn.completed' })
    expect(r.events[1]!.slice(replayed.length).some((x) => 'replayed' in x.e)).toBe(false)
  })

  it("fails a turn whose child died while Orbit was closed at the child's exit time, as replayed", async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.started'))
    await a.dispose()
    // The child dies mid-turn with no Orbit attached; its keeper records the exit and ends too.
    process.kill(readMeta(run.runId).childPid!, 'SIGKILL')
    await r.keeperExit(run.runId)
    const exit = readExit(run.runId)

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('replayed')
    const failed = r.events[1]!.findLast((x) => x.e.type === 'run.failed')?.e
    expect(failed).toMatchObject({ type: 'run.failed', completedAt: exit.at, replayed: true })
  })

  it('a reattached child keeps the speed it launched at: a speed change pending at the quit relaunches it once its turn ends', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    // Fast mode turned on mid-turn: the child runs on at standard speed until its turn ends, and Orbit quits first.
    a.setFast(run.runId, true)
    await a.dispose()

    // The run's config now asks for fast; its kept child launched without it.
    const b = r.make({ staleGraceMs: 50 })
    expect(await b.reattach({ ...run, fast: true, nativeRef })).toBe('attached')
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    const childPid = readMeta(run.runId).childPid!
    await waitUntil(() => expect(alive(childPid)).toBe(false))
    await b.send(run.runId, msg('again'))
    await waitUntil(() => expect(r.spawned).toHaveLength(2))
    expect(childOf(r.spawned[0]!.args).fast).toBe(false)
    expect(childOf(r.spawned[1]!.args).fast).toBe(true)
  })

  it('a reattached child keeps the effort it launched at: an effort change pending at the quit relaunches it once its turn ends', async () => {
    const r = rig()
    const run = { ...newRun(), effort: 'high' }
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    // The effort changed mid-turn: the child runs on at high until its turn ends, and Orbit quits first.
    a.setEffort(run.runId, 'low')
    await a.dispose()

    // The run's config now asks for low; its kept child launched at high.
    const b = r.make({ staleGraceMs: 50 })
    expect(await b.reattach({ ...run, effort: 'low', nativeRef })).toBe('attached')
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    const childPid = readMeta(run.runId).childPid!
    await waitUntil(() => expect(alive(childPid)).toBe(false))
    await b.send(run.runId, msg('again'))
    await waitUntil(() => expect(r.spawned).toHaveLength(2))
    const effortOf = (args: string[]) => args[args.indexOf('--effort') + 1]
    expect(effortOf(r.spawned[0]!.args)).toBe('high')
    expect(effortOf(r.spawned[1]!.args)).toBe('low')
  })

  it('a reattached child keeps the extra folders it launched with: a list that differs now relaunches it with the current one', async () => {
    const r = rig()
    const run = { ...newRun(), extraFolders: ['/work/a'] }
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    await a.dispose()

    // The run's list moved while Orbit was away; its kept child launched with /work/a.
    const b = r.make({ staleGraceMs: 50 })
    expect(await b.reattach({ ...run, extraFolders: ['/work/b'], nativeRef })).toBe('attached')
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    const childPid = readMeta(run.runId).childPid!
    await waitUntil(() => expect(alive(childPid)).toBe(false))
    await b.send(run.runId, msg('again'))
    await waitUntil(() => expect(r.spawned).toHaveLength(2))
    const dirsOf = (args: string[]) => args.flatMap((x, i) => (x === '--add-dir' ? [args[i + 1]!] : [])).filter((d) => d.startsWith('/work/'))
    expect(dirsOf(r.spawned[0]!.args)).toEqual(['/work/a'])
    expect(dirsOf(r.spawned[1]!.args)).toEqual(['/work/b'])
  })

  it('a reattached child keeps the model it launched on: a model switch pending at the quit relaunches it once its turn ends', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
    // The model switched mid-turn: the child runs on until its turn ends, and Orbit quits first.
    a.setModel(run.runId, 'claude-sonnet-5-5')
    await a.dispose()

    // The run's config now asks for Sonnet; its kept child launched on the run's first model.
    const b = r.make({ staleGraceMs: 50 })
    expect(await b.reattach({ ...run, model: 'claude-sonnet-5-5', nativeRef })).toBe('attached')
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    const childPid = readMeta(run.runId).childPid!
    await waitUntil(() => expect(alive(childPid)).toBe(false))
    await b.send(run.runId, msg('again'))
    await waitUntil(() => expect(r.spawned).toHaveLength(2))
    const modelOf = (args: string[]) => args[args.indexOf('--model') + 1]
    expect(modelOf(r.spawned[0]!.args)).toBe(run.model)
    expect(modelOf(r.spawned[1]!.args)).toBe('claude-sonnet-5-5')
  })

  it('reattach is none for a run with no keeper', async () => {
    const run = newRun()
    expect(await rig().make().reattach({ ...run, nativeRef: randomUUID() })).toBe('none')
  })

  it('a reattach aborted before its keeper answers takes nothing: no session, no events, and the keeper is free for the next', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('tick 20'))
    await waitUntil(() => expect(messages(r.events[0]!).map((m) => m.text)).toContain('echo: tick 20'))
    await a.dispose()

    const late = r.make()
    const abort = new AbortController()
    const attempt = late.reattach({ ...run, nativeRef }, abort.signal)
    abort.abort(new Error('reattach timed out'))
    expect(await attempt).toBe('none')
    await sleep(250)
    expect(r.events[1]).toEqual([])
    expect(late.hold(run.runId).live).toBe(false)
    expect(alive(readMeta(run.runId).childPid!)).toBe(true)

    // One client at a time: the aborted attempt let go of the keeper, so the next Orbit takes the run back.
    const next = r.make()
    expect(await next.reattach({ ...run, nativeRef })).toBe('attached')
    await waitUntil(() => expect(kinds(r.events[2]!)).toContain('turn.completed'))
  })
})

/**
 * Starts `run` without waiting for its keeper to answer, as a start does: resolves with its session id once the adapter
 * said run.started, and with the start itself, which settles once the keeper answers.
 */
function startQueued(a: ClaudeAdapter, run: RunConfig): Promise<{ nativeRef: string; started: Promise<{ nativeRef: string }> }> {
  const said = new Promise<string>((resolve) => {
    const off = a.onEvent((runId, e) => {
      if (runId !== run.runId || e.type !== 'run.started') return
      off()
      resolve(e.nativeRef)
    })
  })
  const started = a.start(run, msg('hold'))
  return Promise.race([said, started.then((r) => r.nativeRef)]).then((nativeRef) => ({ nativeRef, started }))
}

describe('claude adapter: letting go and taking back at the edges', () => {
  it('a quit right after the start waits for the first message to reach the keeper', async () => {
    const r = rig({ connectDelayMs: 300 })
    const run = newRun()
    const a = r.make()
    const { nativeRef, started } = await startQueued(a, run)
    // The keeper is not up yet: dispose waits for it to take the initialize request and the message.
    await a.dispose()
    await started
    const probe = await attachKept(run.runId, gensOf(run.runId).at(-1)!)
    expect(probe.hello?.busy).toBe(true)
    await probe.detach()
    expect(releasedAs(run.runId, gensOf(run.runId).at(-1)!)).toBeNull()
    // A handled nothing, so B gets the whole turn so far, then its end.
    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    await waitUntil(() => expect(kinds(r.events[1]!)).toEqual(['turn.started']))
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toEqual(['turn.started', 'message', 'turn.completed']))
    expect(messages(r.events[1]!)).toEqual([{ text: 'done', final: true }])
  })

  it('a quit right after a send waits, up to its deadline, for a keeper slower than 2 s to answer: the turn runs, nothing is marked', async () => {
    // Past the old fixed 2 s wait: a keeper still in its launcher check then would have refused once Orbit was gone.
    const r = rig({ connectDelayMs: 2600 })
    const run = newRun()
    const a = r.make()
    const { started } = await startQueued(a, run)
    const at = Date.now()
    await a.dispose()
    await started
    expect(Date.now() - at).toBeGreaterThanOrEqual(2400)
    const gen = gensOf(run.runId).at(-1)!
    expect(releasedAs(run.runId, gen)).toBeNull()
    const probe = await attachKept(run.runId, gen)
    expect(probe.hello?.busy).toBe(true)
    await probe.detach()
  })

  it('a keeper that never answers by the quit deadline is marked undelivered, so the next launch settles its run as delivery uncertain', async () => {
    const store = memoryKeeperState()
    const run = newRun()
    let gen = ''
    const a = new ClaudeAdapter({
      injectSkills: noSkills,
      binPath: '/fake/claude',
      env: {},
      keeperState: store,
      pendingJobs: async () => [],
      spawn: () => {
        gen = newKeeperGen()
        mkdirSync(keeperDir(run.runId, gen), { recursive: true, mode: 0o700 })
        return new KeptChild(run.runId, gen, () => new Promise<Socket>(() => {}))
      },
    })
    // The start waits on the keeper as long as it runs, so it never settles here.
    const { nativeRef } = await startQueued(a, run)
    // The keeper never connects. Check the 250 ms quit margin without timing the test worker's scheduling.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      let disposed = false
      const quit = a.dispose(Date.now() + 800).then(() => (disposed = true))
      await vi.advanceTimersByTimeAsync(549)
      expect(disposed).toBe(false)
      expect(releasedAs(run.runId, gen)).toBeNull()
      await vi.advanceTimersByTimeAsync(1)
      expect(disposed).toBe(true)
      await quit
    } finally {
      vi.useRealTimers()
    }
    expect(releasedAs(run.runId, gen)).toBe('undelivered')
    const next = new ClaudeAdapter({ injectSkills: noSkills, binPath: '/fake/claude', env: {}, keeperState: store, pendingJobs: async () => [], spawn: () => { throw new Error('no spawn here') } })
    expect(await next.reattach({ ...run, nativeRef })).toBe('none')
    expect(existsSync(join(home, 'keepers', run.runId))).toBe(false)
  })

  it('a quit that cannot reach the keeper by its deadline marks the delivery uncertain, and reattach takes nothing back', async () => {
    const r = rig({ connectDelayMs: 3000, makeFolder: true })
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await startQueued(a, run)
    await a.dispose(Date.now() + 1500)
    expect(releasedAs(run.runId, gensOf(run.runId).at(-1)!)).toBe('undelivered')
    // The keeper comes up late; the connection Orbit gave up on is closed unused, so its child never gets the message.
    await waitUntil(() => expect(gensOf(run.runId).length === 1 && existsSync(join(dirOf(run.runId), KEEPER_FILES.meta))).toBe(true))
    const childPid = readMeta(run.runId).childPid!

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('none')
    expect(r.events[1]).toEqual([])
    await waitUntil(() => expect(alive(childPid)).toBe(false))
    expect(existsSync(join(home, 'keepers', run.runId))).toBe(false)
  })

  it('a first send still queued for the keeper is not stored as a turn running until the keeper takes it', async () => {
    const r = rig({ connectDelayMs: 500 })
    const run = newRun()
    const a = r.make()
    const { started } = await startQueued(a, run)
    expect(r.store.read(run.runId)).toMatchObject({ busy: false })
    await started
    await waitUntil(() => expect(r.store.read(run.runId)).toMatchObject({ busy: true }))
    await waitUntil(() => expect(kinds(r.events[0]!)).toEqual(['run.started', 'turn.started']))
  })

  it('a crash before the keeper took the first send replays as no turn at all (delivery uncertain), not a failure', async () => {
    const store = memoryKeeperState()
    const run = newRun()
    let gen = ''
    // Orbit crashes with the start still queued: its keeper never answers this Orbit.
    const crashed = new ClaudeAdapter({
      injectSkills: noSkills,
      binPath: '/fake/claude',
      env: {},
      keeperState: store,
      pendingJobs: async () => [],
      spawn: () => {
        gen = newKeeperGen()
        mkdirSync(keeperDir(run.runId, gen), { recursive: true, mode: 0o700 })
        return new KeptChild(run.runId, gen, () => new Promise<Socket>(() => {}))
      },
    })
    const { nativeRef } = await startQueued(crashed, run)
    // The keeper acted as detached with a child that never had a message, ended it, and exited, leaving no lines.
    const dir = keeperDir(run.runId, gen)
    writeFileSync(join(dir, KEEPER_FILES.meta), JSON.stringify({ keeperPid: 999_999_999, childPid: 999_999_998, runId: run.runId, sessionId: nativeRef, startedAt: new Date().toISOString(), protocol: 2 }))
    writeFileSync(join(dir, KEEPER_FILES.buffer), '')
    writeFileSync(join(dir, KEEPER_FILES.exit), JSON.stringify({ code: 0, signal: null, at: new Date().toISOString() }))

    const next = new ClaudeAdapter({ injectSkills: noSkills, binPath: '/fake/claude', env: {}, keeperState: store, pendingJobs: async () => [], spawn: () => { throw new Error('no spawn here') } })
    const events: NormalizedEvent[] = []
    next.onEvent((_runId, e) => events.push(e))
    expect(await next.reattach({ ...run, nativeRef })).toBe('replayed')
    // Nothing ended the turn and nothing holds it: the supervisor settles the run from its record (delivery uncertain).
    expect(events.map((e) => e.type)).not.toContain('run.failed')
    expect(next.hold(run.runId).live).toBe(false)
  })

  it('stop then resume runs the new child under a keeper of its own, and the old one removes only its own folder', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    await a.start(run, msg('hi'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.completed'))
    const nativeRef = (r.events[0]!.find((x) => x.e.type === 'run.started')!.e as { nativeRef: string }).nativeRef
    // As the supervisor continues a run: resume, then send, at once after the stop.
    await a.stop(run.runId)
    await a.resume({ ...run, nativeRef })
    await a.send(run.runId, msg('again'))
    await waitUntil(() => expect(kinds(r.events[0]!).filter((t) => t === 'turn.completed')).toHaveLength(2))
    expect(messages(r.events[0]!).at(-1)).toEqual({ text: 'echo: again', final: true })
    expect(r.spawned).toHaveLength(2)
    const [first, second] = r.spawned.map((x) => x.child.gen)
    expect(first).not.toBe(second)
    // The stopped keeper's folder goes; the live one's stays.
    await waitUntil(() => expect(gensOf(run.runId)).toEqual([second]))
    expect(kinds(r.events[0]!)).not.toContain('run.failed')
  })

  it('a live keeper another client holds is unreachable: held by Orbit, its child Orbit’s, and resume takes it back once free', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.started'))
    await a.dispose()
    const { childPid, keeperPid } = readMeta(run.runId)
    // Another Orbit (a second build) holds the keeper.
    const other = await attachKept(run.runId, gensOf(run.runId).at(-1)!)

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('none')
    const message = await b.unreachable(run.runId)
    expect(message).toContain(`still running in the background (keeper pid ${keeperPid})`)
    expect(message).toMatch(/another client/)
    expect(b.hold(run.runId).live).toBe(true)
    expect(b.ownPids().has(childPid!)).toBe(true)
    await expect(b.resume({ ...run, nativeRef })).rejects.toThrow(/still running in the background/)
    expect(r.spawned).toHaveLength(1)

    await other.detach()
    await b.resume({ ...run, nativeRef })
    expect(r.spawned).toHaveLength(1)
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toEqual(['message', 'turn.completed']))
    expect(await b.unreachable(run.runId)).toBeNull()
  })
})

/** Another Orbit's child finishes its turn and exits, with nothing of it acked. */
function endElsewhere(other: KeptChild): void {
  other.stdin.write(fakeLine({ do: 'result', text: 'finished elsewhere' }))
  other.stdin.write(fakeLine({ do: 'exit', code: 0 }))
}

describe('claude adapter: a run held by another Orbit', () => {
  /** A run whose keeper another Orbit (a second build) holds, as a newly launched Orbit `b` finds it. */
  async function heldElsewhere(text = 'hold') {
    const r = rig()
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg(text))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain(text.startsWith('ask') ? 'request.opened' : 'turn.started'))
    await a.dispose()
    const meta = readMeta(run.runId)
    const other = await attachKept(run.runId, gensOf(run.runId).at(-1)!)
    kept.push(other)
    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('none')
    expect(await b.unreachable(run.runId)).toContain('still running in the background')
    return { r, run, nativeRef, meta, other, b }
  }

  // An interrupt or an answer on such a run is refused before it reaches the adapter: the supervisor's takeBack
  // (restart.test.ts, 'a send, interrupt or answer on a run another Orbit holds is refused').
  it('refuses a resume with a clear error naming the keeper, starting nothing and sending nothing to the child', async () => {
    const { r, run, nativeRef, meta, other, b } = await heldElsewhere('ask')
    const sent: string[] = []
    other.on('out', (_n: number, line: string) => sent.push(line))
    await expect(b.resume({ ...run, nativeRef })).rejects.toThrow(`This session is still running in the background in another Orbit (keeper pid ${meta.keeperPid}); try again once it lets go.`)
    await expect(b.resume({ ...run, nativeRef })).rejects.toBeInstanceOf(ProcessAwayError)
    await sleep(150)
    // The child got nothing: no answered result came back to the holder, and no second child started.
    expect(sent.filter((l) => l.includes('control_response') || l.includes('"result"'))).toEqual([])
    expect(r.events[1]).toEqual([])
    expect(r.spawned).toHaveLength(1)
    expect(alive(meta.childPid!)).toBe(true)

    // Once the other Orbit lets go, the same answer goes through.
    await other.detach()
    await b.resume({ ...run, nativeRef: readMeta(run.runId).sessionId })
    await waitUntil(() => expect(kinds(r.events[1]!)).toEqual(['request.opened']))
    await b.answer(run.runId, 'req-1', { kind: 'approval', decision: 'accept' })
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
  })

  it('a reattach that takes the run back resolves once its open requests are back, so an answer right after reaches the child', async () => {
    const { r, run, nativeRef, other, b } = await heldElsewhere('ask')
    await other.detach()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    await b.answer(run.runId, 'req-1', { kind: 'approval', decision: 'accept' })
    await waitUntil(() => expect(messages(r.events[1]!).at(-1)).toEqual({ text: 'answered', final: true }))
  })

  it('a keeper that ended while held elsewhere is no longer held, and resume handles its lines before a new child starts', async () => {
    const { r, run, nativeRef, meta, other, b } = await heldElsewhere()
    // The other Orbit's child finishes its turn and exits; that Orbit never acked the lines (it crashed, say).
    other.stdin.write(fakeLine({ do: 'result', text: 'finished elsewhere' }))
    other.stdin.write(fakeLine({ do: 'exit', code: 0 }))
    await r.keeperExit(run.runId)
    expect(await b.unreachable(run.runId)).toBeNull()
    expect(b.hold(run.runId).live).toBe(false)
    expect(b.ownPids(Date.now() + RECENT_PID_MS + 1000).has(meta.childPid!)).toBe(false)

    await b.resume({ ...run, nativeRef })
    expect(r.spawned).toHaveLength(2)
    await b.send(run.runId, msg('again'))
    await waitUntil(() => expect(messages(r.events[1]!).at(-1)).toEqual({ text: 'echo: again', final: true }))
    expect(messages(r.events[1]!)[0]).toEqual({ text: 'finished elsewhere', final: true })
    expect(kinds(r.events[1]!).slice(0, 2)).toEqual(['message', 'turn.completed'])
    // The ended generation's folder went with its replay: nothing of it is left to replay again.
    expect(gensOf(run.runId)).toEqual([r.spawned[1]!.child.gen])
  })

  it('a resume of a run whose keeper ended out of reach replays it even when only resume, not unreachable, sees it gone', async () => {
    const { r, run, nativeRef, other, b } = await heldElsewhere()
    other.stdin.write(fakeLine({ do: 'result', text: 'finished elsewhere' }))
    other.stdin.write(fakeLine({ do: 'exit', code: 0 }))
    await r.keeperExit(run.runId)
    await b.resume({ ...run, nativeRef })
    expect(messages(r.events[1]!)).toEqual([{ text: 'finished elsewhere', final: true }])
    expect(r.spawned).toHaveLength(2)
  })

  /**
   * Two generations of a run's keepers: the first ended while another Orbit held it, its last lines nobody acked; the
   * second started without them (by an Orbit that never saw the first) and outlived its Orbit.
   */
  async function olderGenLeft(finish: (other: KeptChild) => Promise<void> | void = endElsewhere) {
    const r = rig()
    r.jobs.keeper = 1
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hold'))
    // Every line the child wrote for `hold` handled before this Orbit goes: its echo (held text, stored with the line)
    // lands after turn.started, and under load an Orbit gone before it would leave the echo to the next Orbit.
    await waitUntil(() => expect(r.store.read(run.runId)).toMatchObject({ busy: true, heldText: 'echo: hold' }))
    await a.dispose()
    const first = gensOf(run.runId).at(-1)!
    const other = await attachKept(run.runId, first)
    await finish(other)
    await r.keeperExit(run.runId)
    // An Orbit that never saw the first generation (its folder out of sight) starts the second.
    const hidden = join(home, 'hidden-gen')
    renameSync(keeperDir(run.runId, first), hidden)
    const x = r.make()
    await x.resume({ ...run, nativeRef })
    r.jobs.adapter.set(nativeRef, 1)
    await x.send(run.runId, msg('again'))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
    await x.dispose()
    renameSync(hidden, keeperDir(run.runId, first))
    expect(gensOf(run.runId)).toHaveLength(2)
    return { r, run, nativeRef, first }
  }

  it('a reattach never discards an older generation with lines no Orbit handled: they are handled, and the newest is taken back', async () => {
    const { r, run, nativeRef } = await olderGenLeft()
    const c = r.make()
    expect(await c.reattach({ ...run, nativeRef })).toBe('attached')
    expect(messages(r.events[2]!)).toEqual([{ text: 'finished elsewhere', final: true }])
    // The newest generation's own cursor stands: its handled lines do not come again.
    await sleep(150)
    expect(messages(r.events[2]!)).toHaveLength(1)
    await waitUntil(() => expect(gensOf(run.runId)).toEqual([r.spawned[1]!.child.gen]))
  })

  it('an older generation is stored as history only: its turn start and end, its requests and its result never reach the run', async () => {
    const { r, run, nativeRef } = await olderGenLeft(async (other) => {
      // The other Orbit's child asks for an approval, then its turn ends; none of it reached an Orbit.
      const asked = new Promise<void>((resolve) => other.on('out', (_n: number, line: string) => line.includes('can_use_tool') && resolve()))
      other.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'ask' } })}\n`)
      await asked
      endElsewhere(other)
    })
    const c = r.make()
    expect(await c.reattach({ ...run, nativeRef })).toBe('attached')
    await sleep(150)
    expect(r.events[2]!.map((x) => x.e).filter((e) => e.type !== 'heartbeat')).toEqual([
      { type: 'message', role: 'assistant', text: 'finished elsewhere', final: true, historical: true, replayed: true },
    ])
  })

  it('an older generation line handled before a crash is not handled again by the next Orbit', async () => {
    const { r, run, nativeRef } = await olderGenLeft()
    // An Orbit that dies right after the first older line's events commit, before that generation's folder goes.
    const crashing: KeeperStateStore = {
      read: (runId) => r.store.read(runId),
      forget: (runId, gen) => r.store.forget(runId, gen),
      commit: (runId, handle) => {
        r.store.commit(runId, handle)
        throw new Error('crashed')
      },
    }
    const seen: NormalizedEvent[] = []
    const c = new ClaudeAdapter({ injectSkills: noSkills, binPath: '/fake/claude', env: {}, keeperState: crashing })
    c.onEvent((_runId, e) => seen.push(e))
    await expect(c.reattach({ ...run, nativeRef })).rejects.toThrow('crashed')
    expect(seen.filter((e) => e.type === 'message')).toHaveLength(1)
    expect(gensOf(run.runId)).toHaveLength(2)

    const d = r.make()
    expect(await d.reattach({ ...run, nativeRef })).toBe('attached')
    await sleep(150)
    expect(messages(r.events[2]!)).toEqual([])
    await waitUntil(() => expect(gensOf(run.runId)).toEqual([r.spawned[1]!.child.gen]))
  })

  it('a reattach drops an older generation Orbit stopped itself, without handling what it said after the stop', async () => {
    const { r, run, nativeRef, first } = await olderGenLeft()
    // As stopProc marks it.
    markReleased(run.runId, first, 'stopped')
    const c = r.make()
    expect(await c.reattach({ ...run, nativeRef })).toBe('attached')
    await sleep(150)
    expect(messages(r.events[2]!)).toEqual([])
    await waitUntil(() => expect(gensOf(run.runId)).toEqual([r.spawned[1]!.child.gen]))
  })

  it('a reattach never takes back nor replays a newest generation Orbit stopped itself: what it said after the stop is dropped', async () => {
    const r = rig()
    r.jobs.keeper = 1 // keeps the idle child alive with no client
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hi'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.completed'))
    const gen = r.spawned[0]!.child.gen
    // Orbit stopped the child (marked as stopProc marks it), and died before the child's exit reached it. The child
    // began a turn after the stop, then died mid-turn; none of it was handled.
    markReleased(run.runId, gen, 'stopped')
    await r.spawned[0]!.child.detach()
    const other = await attachKept(run.runId, gen)
    kept.push(other)
    other.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hold' } })}\n`)
    other.stdin.write(fakeLine({ do: 'exit', code: 1 }))
    await r.keeperExit(run.runId)
    expect(r.store.read(run.runId)).toMatchObject({ handled: { [gen]: expect.any(Number) } })

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('none')
    await sleep(100)
    expect(r.events[1]).toEqual([])
    expect(b.hold(run.runId).live).toBe(false)
    // Discarded with its handled-line cursor, so nothing of it replays later.
    await waitUntil(() => expect(existsSync(join(home, 'keepers', run.runId))).toBe(false))
    expect((r.store.read(run.runId) as KeptState).handled).toEqual({})
  })

  it('a newest generation Orbit stopped whose keeper still runs is never held elsewhere: a resume starts a new one beside it', async () => {
    const r = rig()
    r.jobs.keeper = 1 // keeps the stopped child, still exiting, alive with no client
    const run = newRun()
    const a = r.make()
    const { nativeRef } = await a.start(run, msg('hi'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.completed'))
    const gen = r.spawned[0]!.child.gen
    // Orbit stopped the child (marked as stopProc marks it) and quit before the child finished exiting.
    markReleased(run.runId, gen, 'stopped')
    await r.spawned[0]!.child.detach()
    const { childPid } = readMeta(run.runId)

    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('none')
    expect(await b.unreachable(run.runId)).toBeNull()
    expect(b.hold(run.runId).live).toBe(false)
    expect(b.ownPids(Date.now() + RECENT_PID_MS + 1000).has(childPid!)).toBe(false)
    await b.resume({ ...run, nativeRef })
    await b.send(run.runId, msg('again'))
    await waitUntil(() => expect(messages(r.events[1]!).at(-1)).toEqual({ text: 'echo: again', final: true }))
    expect(r.spawned).toHaveLength(2)
    expect(r.spawned[1]!.child.gen).not.toBe(gen)
  })

  it('stopping a kept child marks its keeper as stopped by Orbit', async () => {
    const r = rig()
    r.jobs.keeper = 1
    const run = newRun()
    const a = r.make()
    await a.start(run, msg('hi'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.completed'))
    const gen = r.spawned[0]!.child.gen
    await a.stop(run.runId)
    // Marked before the child is told to stop, so a crash right after leaves the mark.
    expect(releasedAs(run.runId, gen)).toBe('stopped')
  })
})

describe('claude adapter: a reattach that waits for its open requests', () => {
  /**
   * A stand-in keeper at a new generation of the run: it says hello, busy, with `open` requests its child waits on, then
   * sends only what the test sends, so their lines never come on their own.
   */
  async function waitingKeeper(runId: string, open: string[], keptThrough?: number) {
    const gen = newKeeperGen()
    mkdirSync(keeperDir(runId, gen), { recursive: true, mode: 0o700 })
    mkdirSync(join(home, 'run'), { recursive: true, mode: 0o700 })
    const clients: Socket[] = []
    const server: Server = createServer((socket) => {
      socket.on('error', () => {})
      clients.push(socket)
      socket.write(`${JSON.stringify({ t: 'hello', protocol: KEEPER_PROTOCOL, childPid: null, busy: true, exited: null, open, keptThrough })}\n`)
    })
    await new Promise<void>((r) => server.listen(keeperSocket(runId, gen), r))
    const close = () => {
      for (const c of clients) c.destroy()
      server.close()
    }
    return { clients, close, send: (m: Json) => clients.at(-1)!.write(`${JSON.stringify(m)}\n`) }
  }

  it('a turn start and end the keeper buffered carry when it received them; one with no time, and a live one, carry none', async () => {
    const run = newRun()
    const k = await waitingKeeper(run.runId, [], 4)
    const r = rig()
    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef: randomUUID() })).toBe('attached')
    const init = JSON.stringify({ type: 'system', subtype: 'init' })
    const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Done' })
    // A turn that ran 22:00 to 22:40 while Orbit was closed.
    const startedAt = Date.UTC(2026, 11, 2, 22)
    const endedAt = startedAt + 40 * 60_000
    k.send({ t: 'out', n: 1, line: init, at: startedAt })
    k.send({ t: 'out', n: 2, line: result, at: endedAt })
    // Buffered with no time (a keeper an earlier Orbit started), then live.
    k.send({ t: 'out', n: 3, line: init })
    k.send({ t: 'out', n: 4, line: result })
    k.send({ t: 'out', n: 5, line: init, at: Date.now() })
    k.send({ t: 'out', n: 6, line: result, at: Date.now() })
    await waitUntil(() => expect(kinds(r.events[0]!).filter((t) => t === 'turn.completed')).toHaveLength(3))

    expect(r.events[0]!.map((x) => x.e).filter((e) => e.type === 'turn.started' || e.type === 'turn.completed')).toEqual([
      { type: 'turn.started', startedAt: new Date(startedAt).toISOString(), replayed: true },
      { type: 'turn.completed', completedAt: new Date(endedAt).toISOString(), replayed: true },
      { type: 'turn.started', replayed: true },
      { type: 'turn.completed', replayed: true },
      { type: 'turn.started' },
      { type: 'turn.completed' },
    ])
    k.close()
  })

  it('an attempt aborted while it waits lets the keeper go at once and emits nothing more into the run', async () => {
    const run = newRun()
    const k = await waitingKeeper(run.runId, ['req-1'])
    const r = rig()
    const b = r.make()
    const abort = new AbortController()
    let result: string | null = null
    const attempt = b.reattach({ ...run, nativeRef: randomUUID() }, abort.signal).then((x) => (result = x))
    await waitUntil(() => expect(b.hold(run.runId).live).toBe(true))
    abort.abort(new Error('Reattach timed out'))
    // The abort ends the attempt within a second: a bound on the reattach itself, whose keeper is this process's own.
    const aborted = performance.now()
    await waitUntil(() => expect(result).toBe('none'))
    expect(performance.now() - aborted).toBeLessThan(1000)
    await attempt
    expect(b.hold(run.runId).live).toBe(false)
    // What the keeper sends now stays its own, for the next Orbit.
    k.send({ t: 'out', n: 1, line: JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } }) })
    await sleep(100)
    expect(kinds(r.events[0]!)).toEqual([])
    await waitUntil(() => expect(k.clients[0]!.readableEnded || k.clients[0]!.destroyed).toBe(true))
    k.close()
  })

  it('waits for the open requests clearly less than the reattach deadline', async () => {
    const run = newRun()
    const k = await waitingKeeper(run.runId, ['req-1'])
    const b = rig().make()
    // The wait is measured from the attempt's start on the clock, so the clock is faked with the timers.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      let result: string | null = null
      const attempt = b.reattach({ ...run, nativeRef: randomUUID() }).then((x) => (result = x))
      await waitUntil(() => expect(b.hold(run.runId).live).toBe(true), attempt)
      await vi.advanceTimersByTimeAsync(4_999)
      expect(result).toBeNull()
      // The supervisor gives a reattach 10 s; the request lines' wait ends at half that.
      await vi.advanceTimersByTimeAsync(1)
      expect(result).toBe('attached')
      await attempt
    } finally {
      vi.useRealTimers()
      k.close()
    }
  })

  it('a reattach given a deadline ends its wait for the open requests before that deadline, not a fixed time after its start', async () => {
    const run = newRun()
    const k = await waitingKeeper(run.runId, ['req-1'])
    const b = rig().make()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      let result: string | null = null
      const attempt = b.reattach({ ...run, nativeRef: randomUUID() }, undefined, Date.now() + 1000).then((x) => (result = x))
      await waitUntil(() => expect(b.hold(run.runId).live).toBe(true), attempt)
      expect(result).toBeNull()
      await vi.advanceTimersByTimeAsync(999)
      expect(result).toBe('attached')
      await attempt
    } finally {
      vi.useRealTimers()
      k.close()
    }
  })

  it('the wait for the open requests is the requestsBackMs option when no deadline is given', async () => {
    const run = newRun()
    const k = await waitingKeeper(run.runId, ['req-1'])
    const b = new ClaudeAdapter({ injectSkills: noSkills, binPath: '/fake/claude', env: {}, requestsBackMs: 100 })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      let result: string | null = null
      const attempt = b.reattach({ ...run, nativeRef: randomUUID() }).then((x) => (result = x))
      await waitUntil(() => expect(b.hold(run.runId).live).toBe(true), attempt)
      await vi.advanceTimersByTimeAsync(99)
      expect(result).toBeNull()
      await vi.advanceTimersByTimeAsync(1)
      expect(result).toBe('attached')
      await attempt
    } finally {
      vi.useRealTimers()
      k.close()
    }
  })
})

describe('claude adapter default spawn', () => {
  it('starts the child under a detached keeper from /, its config on stdin and in no file, and stop ends both', async () => {
    // A stand-in for the claude binary: the fake, whatever arguments it is given.
    const bin = FAKE_BIN
    const adapter = new ClaudeAdapter({
      injectSkills: noSkills,
      binPath: bin,
      env: { CLAUDE_PROJECTS_DIR: join(home, 'projects') },
      keeperLaunch: LAUNCH,
      pendingJobs: async () => [],
    })
    const events: NormalizedEvent[] = []
    adapter.onEvent((_runId, e) => events.push(e))
    const run = newRun()
    await adapter.start(run, msg('hi'))
    await waitUntil(() => expect(events.map((e) => e.type).filter((t) => t !== 'heartbeat')).toEqual(['run.started', 'turn.started', 'message', 'turn.completed']))
    const meta = readMeta(run.runId)
    pids.push(meta.keeperPid, meta.childPid!)
    expect(adapter.ownPids().has(meta.childPid!)).toBe(true)

    // The config went on the keeper's stdin: never on the command line ps shows (the title may be the instruction's
    // text), nor in a file. Its folder is named there; the child record is 0600 in a 0700 folder.
    const { stdout: command } = await promisify(execFile)('ps', ['-ww', '-o', 'command=', '-p', String(meta.keeperPid)])
    expect(command).toContain(dirOf(run.runId))
    expect(command).not.toContain(TITLE)
    const childPath = join(dirOf(run.runId), KEEPER_FILES.child)
    expect(statSync(childPath).mode & 0o777).toBe(0o600)
    expect(statSync(dirOf(run.runId)).mode & 0o777).toBe(0o700)
    expect(JSON.parse(readFileSync(childPath, 'utf8'))).toEqual({ model: run.model, fast: false, permissionProfile: 'auto', skillsDir: '/orbit-test/no-skills', extraFolders: [], resume: false })
    for (const f of readdirSync(dirOf(run.runId)).filter((n) => statSync(join(dirOf(run.runId), n)).isFile())) {
      expect(readFileSync(join(dirOf(run.runId), f), 'utf8'), f).not.toContain(TITLE)
    }
    // The config reached the keeper: its child runs in the run's folder.
    const { stdout: childCwd } = await promisify(execFile)('lsof', ['-a', '-p', String(meta.childPid), '-d', 'cwd', '-Fn'])
    expect(childCwd.split('\n')).toContain(`n${realpathSync(run.folder)}`)
    const { stdout: cwd } = await promisify(execFile)('lsof', ['-a', '-p', String(meta.keeperPid), '-d', 'cwd', '-Fn'])
    expect(cwd.split('\n')).toContain('n/')

    await adapter.stop(run.runId)
    await waitUntil(() => expect(alive(meta.keeperPid)).toBe(false))
    expect(alive(meta.childPid!)).toBe(false)
    expect(existsSync(join(home, 'keepers', run.runId))).toBe(false)
  })

  it('a run the keeper would refuse fails at its start, with the reason, before any keeper starts', async () => {
    const adapter = (binPath = FAKE_BIN, injectSkills: ClaudeAdapterOptions['injectSkills'] = noSkills) => new ClaudeAdapter({ binPath, env: { CLAUDE_PROJECTS_DIR: join(home, 'projects') }, keeperLaunch: LAUNCH, pendingJobs: async () => [], injectSkills })
    for (const [run, binPath, reason] of [
      [{ ...newRun(), model: 'claude\nopus' }, FAKE_BIN, /Claude model "claude\\nopus" is not one argument/],
      [{ ...newRun(), model: '--dangerously-skip-permissions' }, FAKE_BIN, /starts with "-"/],
      [{ ...newRun(), forkFrom: '-sess-abc' }, FAKE_BIN, /Cannot fork Claude session "-sess-abc"/],
      [newRun(), 'claude', /by absolute path/],
      // A config a keeper would refuse for its size fails here, with the limit.
      [{ ...newRun(), model: 'm'.repeat(70_000) }, FAKE_BIN, /bytes, over the \d+ a keeper reads/],
    ] as const) {
      await expect(adapter(binPath).start(run, msg('hi'))).rejects.toThrow(reason)
      expect(existsSync(join(home, 'keepers', run.runId))).toBe(false)
    }
    // A skills folder that is not an absolute path is refused the same way.
    const run = newRun()
    await expect(adapter(FAKE_BIN, async () => ({ dir: 'relative/skills', skills: [] })).start(run, msg('hi'))).rejects.toThrow(/skills folder "relative\/skills"/)
    expect(existsSync(join(home, 'keepers', run.runId))).toBe(false)
    // ORBIT_CLAUDE_BIN is held to the same rule as it is looked up: an absolute executable, whatever its name.
    await expect(resolveClaudeBin({ ORBIT_CLAUDE_BIN: 'claude' })).rejects.toThrow(/by absolute path/)
    await expect(resolveClaudeBin({ ORBIT_CLAUDE_BIN: '/bin/sh' })).resolves.toBe('/bin/sh')
    await expect(resolveClaudeBin({ ORBIT_CLAUDE_BIN: FAKE_BIN })).resolves.toBe(FAKE_BIN)
  })

  it('forks a session whose id is not a UUID under a keeper, as a plain child does; a long title is cut, not refused', async () => {
    const adapter = new ClaudeAdapter({ injectSkills: noSkills, binPath: FAKE_BIN, env: { CLAUDE_PROJECTS_DIR: join(home, 'projects') }, keeperLaunch: LAUNCH, pendingJobs: async () => [] })
    const run = { ...newRun(), forkFrom: 'sess-abc', title: 'T'.repeat(100_000) }
    await adapter.start(run, msg('hi'))
    expect(JSON.parse(readFileSync(join(dirOf(run.runId), KEEPER_FILES.child), 'utf8'))).toMatchObject({ forkFrom: 'sess-abc', resume: false })
    await waitUntil(() => expect(existsSync(join(dirOf(run.runId), KEEPER_FILES.meta))).toBe(true))
    const meta = readMeta(run.runId)
    pids.push(meta.keeperPid, meta.childPid!)
    await adapter.stop(run.runId)
    // The keeper's last writes go into its folder under the temp home: the test ends only once it has exited, so the
    // cleanup never removes the home while the keeper still writes there (ENOTEMPTY).
    await waitUntil(() => expect(alive(meta.keeperPid)).toBe(false))
  })

  it('runs a run that ends with Orbit (Tasks) as a plain child, whatever its id, resumes it as one, and dispose stops it', async () => {
    const bin = FAKE_BIN
    const adapter = new ClaudeAdapter({ injectSkills: noSkills, binPath: bin, env: { CLAUDE_PROJECTS_DIR: join(home, 'projects') }, keeperLaunch: LAUNCH, pendingJobs: async () => [] })
    const events: NormalizedEvent[] = []
    adapter.onEvent((_runId, e) => events.push(e))
    // Tasks' run ids are not plain ids, which no keeper folder could take.
    const run: RunConfig = { ...newRun(), runId: `for-you:${randomUUID()}`, endsWithOrbit: true }
    const { nativeRef } = await adapter.start(run, msg('hi'))
    await waitUntil(() => expect(events.map((e) => e.type).filter((t) => t !== 'heartbeat')).toEqual(['run.started', 'turn.started', 'message', 'turn.completed']))
    const [pid] = adapter.ownPids()
    pids.push(pid!)
    expect(existsSync(join(home, 'keepers'))).toBe(false)
    await adapter.dispose()
    await waitUntil(() => expect(alive(pid!)).toBe(false))

    await adapter.resume({ ...run, nativeRef })
    const [again] = adapter.ownPids()
    pids.push(again!)
    expect(again).not.toBe(pid)
    expect(existsSync(join(home, 'keepers'))).toBe(false)
    await adapter.dispose()
    await waitUntil(() => expect(alive(again!)).toBe(false))
  })
})

describe('claude adapter: a start whose keeper is held', () => {
  /** The keeper from source, held until its ORBIT_HOME has keeper.hold (tests/fixtures/keeperHold.mjs). */
  const HELD_LAUNCH = { command: LAUNCH.command, args: ['--import', join(__dirname, '../../fixtures/keeperHold.mjs'), ...LAUNCH.args] }
  const holdFile = () => join(home, 'keeper.hold')
  const release = () => writeFileSync(holdFile(), '')
  /** The pid of the held keeper started last, once it runs; `unless` settling first fails the wait. */
  const heldKeeper = async (unless: Promise<unknown>): Promise<number> => {
    const pid = await waitForPid(`${holdFile()}.pid`, unless)
    pids.push(pid)
    rmSync(`${holdFile()}.pid`)
    return pid
  }
  const make = () => {
    const adapter = new ClaudeAdapter({ injectSkills: noSkills, binPath: FAKE_BIN, env: { CLAUDE_PROJECTS_DIR: join(home, 'projects') }, keeperLaunch: HELD_LAUNCH, pendingJobs: async () => [] })
    const events: { runId: string; e: NormalizedEvent }[] = []
    adapter.onEvent((runId, e) => events.push({ runId, e }))
    return { adapter, events }
  }
  /** Notes the run's newest keeper and its child for cleanup, then stops the run. */
  const stopRun = async (adapter: ClaudeAdapter, runId: string) => {
    const meta = readMeta(runId)
    pids.push(meta.keeperPid, meta.childPid!)
    await adapter.stop(runId)
    await waitUntil(() => expect(alive(meta.keeperPid)).toBe(false))
  }
  const DONE = ['run.started', 'turn.started', 'message', 'turn.completed']

  it('waits for its keeper however long the exec is held, past any answer time, and the turn runs once it answers', async () => {
    const { adapter, events } = make()
    const run = newRun()
    let settled = false
    // Only Date is faked, the clock a keeper's answer once had a deadline on; the keeper and every wait run on the real one.
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const started = adapter.start(run, msg('hi'))
      void started.then(
        () => (settled = true),
        () => (settled = true),
      )
      await heldKeeper(started)
      // An hour on, the start still waits on the keeper, which still runs.
      vi.setSystemTime(Date.now() + 3_600_000)
      expect(settled).toBe(false)
      release()
      await started
      expect(kinds(events)).not.toContain('run.failed')
    } finally {
      vi.useRealTimers()
    }
    await waitUntil(() => expect(kinds(events)).toEqual(DONE))
    await stopRun(adapter, run.runId)
  })

  it('a Stop while its keeper is held ends the start: the keeper is stopped, the start is refused as never sent, and the next begins afresh', async () => {
    const { adapter, events } = make()
    const run = newRun()
    const stop = new AbortController()
    const refused = adapter.start(run, msg('hi'), stop.signal).then(
      () => null,
      (err: unknown) => err,
    )
    const keeperPid = await heldKeeper(refused)
    // The Stop aborts the start's signal first (the supervisor's outbox), then interrupts: no turn reached Claude.
    stop.abort()
    expect(await adapter.interrupt(run.runId)).toBeUndefined()
    expect(await refused).toBeInstanceOf(StoppedBeforeSendError)
    await waitUntil(() => expect(alive(keeperPid)).toBe(false))
    // Its folder goes with it, and the run has no session left to resume.
    await waitUntil(() => expect(existsSync(join(home, 'keepers', run.runId))).toBe(false))
    expect(kinds(events)).toEqual(['run.started'])
    expect(adapter.hold(run.runId).live).toBe(false)

    // A new start of the run is not refused as a second session: it begins afresh, under a keeper of its own.
    release()
    await adapter.start(run, msg('again'))
    await waitUntil(() => expect(kinds(events)).toEqual(['run.started', ...DONE]))
    await stopRun(adapter, run.runId)
  })

  it('a Stop while a send waits on a new keeper for the session stops that child alone: the send is refused, and the next send resumes the session', async () => {
    release()
    const { adapter, events } = make()
    const run = newRun()
    const { nativeRef } = await adapter.start(run, msg('hi'))
    await waitUntil(() => expect(kinds(events)).toEqual(DONE))
    await stopRun(adapter, run.runId)

    // The session resumes in a child whose keeper is held, and a message waits on it. The first keeper's pid goes too, so
    // the pid read is the held one's.
    for (const f of [holdFile(), `${holdFile()}.pid`]) rmSync(f)
    await adapter.resume({ ...run, nativeRef })
    const written = recordWrites(keptOf(adapter, run.runId))
    const stop = new AbortController()
    const refused = adapter.send(run.runId, msg('held'), stop.signal).then(
      () => null,
      (err: unknown) => err,
    )
    const keeperPid = await heldKeeper(refused)
    // The Stop comes once the message is written (one still being prepared is refused before it is): it aborts the send's
    // signal, then interrupts.
    await waitUntil(() => expect(written.join('')).toContain('held'), refused)
    stop.abort()
    expect(await adapter.interrupt(run.runId)).toEqual({ unfinished: false })
    expect(await refused).toBeInstanceOf(StoppedBeforeSendError)
    await waitUntil(() => expect(alive(keeperPid)).toBe(false))
    expect(kinds(events)).toEqual(DONE)

    // The session stays the run's: the next send resumes it in a new child, and its turn runs.
    release()
    await adapter.send(run.runId, msg('again'))
    await waitUntil(() => expect(kinds(events)).toEqual([...DONE, 'turn.started', 'message', 'turn.completed']))
    await stopRun(adapter, run.runId)
  })
})

describe('a kept child\'s session tools', () => {
  const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001'

  it.each([false, true])('a kept child carries the session tools and the keeper builds the same args, for the keeper\'s run (resume %s)', (resume) => {
    const run: RunConfig = { ...newRun(), nativeRef: SESSION, sessionTools: true }
    const child = keptChildOf(run, { resume })
    expect(child.sessionTools).toBe(true)
    expect(keptChildRefusal(SESSION, child)).toBeNull()
    const config = { runId: run.runId, gen: newKeeperGen(), sessionId: SESSION, title: TITLE, bin: FAKE_BIN, cwd: run.folder, jobsCheckMs: 60_000, child }
    const args = keptClaudeArgs(config)
    expect(args).toEqual(buildClaudeArgs(run, { resume }))
    expect(JSON.parse(args[args.indexOf('--mcp-config') + 1]!)).toEqual({ mcpServers: { orbit: { type: 'stdio', ...sessionToolsServer(run.runId, 'claude'), timeout: CALL_LIMIT_S.claude * 1000 } } })
    expect(keptChildOf({ ...run, sessionTools: undefined }, { resume })).not.toHaveProperty('sessionTools')
  })

  it('isKeptClaudeChild rejects session tools that are not true', () => {
    const child = keptChildOf({ ...newRun(), nativeRef: SESSION, sessionTools: true }, { resume: false })
    for (const sessionTools of [false, 'yes', 1, null]) {
      expect(isKeptClaudeChild({ ...child, sessionTools }), JSON.stringify(sessionTools)).toBe(false)
    }
  })
})

describe('a kept child\'s Chrome', () => {
  const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001'

  it.each([true, false])('a kept child carries the run\'s Chrome and the keeper builds the same args (chrome %s)', (chrome) => {
    const run: RunConfig = { ...newRun(), nativeRef: SESSION, chrome }
    const child = keptChildOf(run, { resume: true })
    expect(child.chrome).toBe(chrome)
    expect(keptChildRefusal(SESSION, child)).toBeNull()
    const config = { runId: run.runId, gen: newKeeperGen(), sessionId: SESSION, title: TITLE, bin: FAKE_BIN, cwd: run.folder, jobsCheckMs: 60_000, child }
    const args = keptClaudeArgs(config)
    expect(args).toEqual(buildClaudeArgs(run, { resume: true }))
    expect(args).toContain(chrome ? '--chrome' : '--no-chrome')
  })

  it('a run that leaves Chrome to Claude Code carries none, and isKeptClaudeChild rejects a Chrome that is not a boolean', () => {
    const child = keptChildOf({ ...newRun(), nativeRef: SESSION }, { resume: false })
    expect(child).not.toHaveProperty('chrome')
    for (const chrome of ['on', 1, null]) {
      expect(isKeptClaudeChild({ ...child, chrome }), JSON.stringify(chrome)).toBe(false)
    }
  })
})

describe('a kept child\'s skills folder', () => {
  const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001'
  const SKILLS = '/abs/skills/claude/k'

  it.each([false, true])('a kept child carries its skills folder and the keeper builds the same args (resume %s)', (resume) => {
    const run: RunConfig = { ...newRun(), nativeRef: SESSION }
    const child = keptChildOf(run, { resume, skillsDir: SKILLS })
    expect(child.skillsDir).toBe(SKILLS)
    expect(keptChildRefusal(SESSION, child)).toBeNull()
    const config = { runId: run.runId, gen: newKeeperGen(), sessionId: SESSION, title: TITLE, bin: FAKE_BIN, cwd: run.folder, jobsCheckMs: 60_000, child }
    const args = keptClaudeArgs(config)
    expect(args).toEqual(buildClaudeArgs(run, { resume, skillsDir: SKILLS }))
    expect(args.slice(args.indexOf('--add-dir'), args.indexOf('--add-dir') + 2)).toEqual(['--add-dir', SKILLS])
    expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toEqual({ fastMode: false, permissions: { deny: [`Edit(/${SKILLS}/**)`] } })
    // A run with no skills folder keeps none.
    expect(keptChildOf(run, { resume })).not.toHaveProperty('skillsDir')
  })

  it('isKeptClaudeChild rejects a non-string skills folder, and the keeper\'s rule refuses one that is not an absolute path', () => {
    const child = keptChildOf({ ...newRun(), nativeRef: SESSION }, { resume: false, skillsDir: SKILLS })
    expect(isKeptClaudeChild(child)).toBe(true)
    for (const skillsDir of [5, null, ['/abs'], { dir: '/abs' }]) {
      expect(isKeptClaudeChild({ ...child, skillsDir }), JSON.stringify(skillsDir)).toBe(false)
      expect(keptChildRefusal(SESSION, { ...child, skillsDir })).toMatch(/kept Claude child/)
    }
    for (const skillsDir of ['relative/skills', '-x', '--dangerously-skip-permissions', '', '/abs/sk*lls', '/abs/{k}', '/abs/a\\b', '/abs/../k', '/abs/k/']) {
      expect(isKeptClaudeChild({ ...child, skillsDir })).toBe(true)
      expect(keptChildRefusal(SESSION, { ...child, skillsDir }), skillsDir).toMatch(/skills folder/)
    }
  })
})

describe('a kept child\'s extra folders', () => {
  const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001'

  it('round-trips through the keeper, which builds the same args', () => {
    const run: RunConfig = { ...newRun(), nativeRef: SESSION, extraFolders: ['/work/a', '/work/b'] }
    const child = keptChildOf(run, { resume: true })
    expect(child.extraFolders).toEqual(['/work/a', '/work/b'])
    expect(keptChildRefusal(SESSION, child)).toBeNull()
    const config = { runId: run.runId, gen: newKeeperGen(), sessionId: SESSION, title: TITLE, bin: FAKE_BIN, cwd: run.folder, jobsCheckMs: 60_000, child }
    const args = keptClaudeArgs(config)
    expect(args).toEqual(buildClaudeArgs(run, { resume: true }))
    expect(args.filter((a) => a === '--add-dir')).toHaveLength(2)
    expect(args).toContain('/work/b')
  })

  it('a child record without the field is valid and carries no extra folder', () => {
    const { extraFolders: _dropped, ...older } = keptChildOf({ ...newRun(), nativeRef: SESSION, extraFolders: ['/work/a'] }, { resume: false })
    expect(isKeptClaudeChild(older)).toBe(true)
    const config = { runId: 'r', gen: newKeeperGen(), sessionId: SESSION, title: TITLE, bin: FAKE_BIN, cwd: '/tmp', jobsCheckMs: 60_000, child: older }
    expect(keptClaudeArgs(config)).not.toContain('--add-dir')
  })

  it('rejects a list that is not paths, and the keeper\'s rule refuses a folder that starts with -', () => {
    const child = keptChildOf({ ...newRun(), nativeRef: SESSION, extraFolders: ['/work/a'] }, { resume: false })
    for (const extraFolders of [5, '/work/a', [1], [null]]) expect(isKeptClaudeChild({ ...child, extraFolders }), JSON.stringify(extraFolders)).toBe(false)
    expect(keptChildRefusal(SESSION, { ...child, extraFolders: ['-x'] })).toMatch(/extra folder/)
  })
})

describe('a kept child\'s Remote Control', () => {
  /** What each remote_control request written to a kept child asked, from `written` (recordWrites). */
  const remoteAsks = (written: string[]): Json[] =>
    written
      .flatMap((chunk) => chunk.split('\n'))
      .filter((l) => l.includes('"remote_control"'))
      .map((l) => (JSON.parse(l) as { request: Json }).request)

  /** A run started with Remote Control on, turned on, its turn held, then let go by its Orbit (a quit). */
  async function connectedThenQuit(r: Rig, run: RunConfig): Promise<{ nativeRef: string }> {
    const a = r.make()
    a.setRemoteControl(true)
    const { nativeRef } = await a.start(run, msg('hold'))
    const remote = () => (a as unknown as { sessions: Map<string, { proc: { remote: { on: boolean | null } } | null }> }).sessions.get(run.runId)?.proc?.remote
    await waitUntil(() => expect(remote()?.on).toBe(true))
    // Busy, so the quit lets it go and it runs on, still connected.
    await a.dispose()
    return { nativeRef }
  }

  it('a child taken back with the setting now off is turned off, so no session stays reachable from the phone', async () => {
    const r = rig()
    const run = newRun()
    const { nativeRef } = await connectedThenQuit(r, run)
    // The new Orbit's setting is off, as it is until set.
    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    const written = recordWrites(keptOf(b, run.runId))
    await waitUntil(() => expect(remoteAsks(written)).toEqual([{ subtype: 'remote_control', enabled: false }]))
    expect(b.remoteControlStatus()).toEqual({ state: 'off' })
    expect(r.spawned).toHaveLength(1)
  })

  it('a child taken back whose initialize no longer says whether it has Remote Control is still turned off while off', async () => {
    const r = rig()
    const run = newRun()
    const a = r.make()
    a.setRemoteControl(true)
    const { nativeRef } = await a.start(run, msg('hold'))
    const remote = () => (a as unknown as { sessions: Map<string, { proc: { remote: { on: boolean | null } } | null }> }).sessions.get(run.runId)?.proc?.remote
    await waitUntil(() => expect(remote()?.on).toBe(true))
    // From now on its initialize leaves remote_control_available out; the quit waits for the keeper to take this.
    keptOf(a, run.runId).stdin.write(fakeLine({ do: 'no-remote' }))
    await a.dispose()
    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    const written = recordWrites(keptOf(b, run.runId))
    await waitUntil(() => expect(remoteAsks(written)).toEqual([{ subtype: 'remote_control', enabled: false }]))
    expect(b.remoteControlStatus()).toEqual({ state: 'off' })
    // Its availability is unknown, as the fake was told.
    const bRemote = (b as unknown as { sessions: Map<string, { proc: { remote: { available: boolean | null | undefined } } | null }> }).sessions.get(run.runId)?.proc?.remote
    expect(bRemote?.available).toBeNull()
  })

  /** A run turned on in a first Orbit, its child then told `fakes` before the quit; a second Orbit (off) takes it back. */
  async function takenBackOff(fakes: string[]) {
    const r = rig()
    const run = newRun()
    const a = r.make()
    a.setRemoteControl(true)
    const { nativeRef } = await a.start(run, msg('hold'))
    const aRemote = () => (a as unknown as { sessions: Map<string, { proc: { remote: { on: boolean | null } } | null }> }).sessions.get(run.runId)?.proc?.remote
    await waitUntil(() => expect(aRemote()?.on).toBe(true))
    for (const fake of fakes) keptOf(a, run.runId).stdin.write(fakeLine({ do: fake }))
    await a.dispose()
    const b = r.make()
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    const written = recordWrites(keptOf(b, run.runId))
    const remote = () => (b as unknown as { sessions: Map<string, { proc: { remote: { on: boolean | null; failure: unknown } } | null }> }).sessions.get(run.runId)?.proc?.remote
    return { b, written, remote }
  }

  it('a turn-off refused by a CLI that does not report Remote Control marks it off, no failure, and is not asked again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { b, written, remote } = await takenBackOff(['no-remote', 'refuse-remote'])
      await waitUntil(() => expect(remoteAsks(written)).toEqual([{ subtype: 'remote_control', enabled: false }]))
      await waitUntil(() => expect(remote()).toMatchObject({ on: false, failure: null }))
      expect(b.remoteControlStatus()).toEqual({ state: 'off' })
      // Off again: nothing to ask.
      b.setRemoteControl(false)
      expect(remoteAsks(written)).toHaveLength(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('a turn-off refused by a CLI that reports Remote Control is a failure: the status reads error while off', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { b, written } = await takenBackOff(['refuse-remote'])
      await waitUntil(() => expect(remoteAsks(written)).toEqual([{ subtype: 'remote_control', enabled: false }]))
      await waitUntil(() => expect(b.remoteControlStatus().state).toBe('error'))
      expect(b.remoteControlStatus()).toEqual({ state: 'error', reason: 'Claude Code could not turn Remote Control off: Unknown control request subtype: remote_control' })
    } finally {
      warn.mockRestore()
    }
  })

  it('a child taken back with the setting on is asked again, which keeps the session it has', async () => {
    const r = rig()
    const run = newRun()
    const { nativeRef } = await connectedThenQuit(r, run)
    const b = r.make()
    b.setRemoteControl(true)
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    const written = recordWrites(keptOf(b, run.runId))
    await waitUntil(() => expect(remoteAsks(written)).toEqual([{ subtype: 'remote_control', enabled: true, name: TITLE }]))
    expect(b.remoteControlStatus()).toEqual({ state: 'on' })
    // The turn it held goes on in the new Orbit.
    keptOf(b, run.runId).stdin.write(fakeLine({ do: 'result', text: 'done' }))
    await waitUntil(() => expect(kinds(r.events[1]!)).toContain('turn.completed'))
  })

  it("a bridge_state the keeper replays is an earlier connection's, and changes nothing: the reattach's own initialize decides", async () => {
    // No ack ever leaves, so every line the first Orbit handled replays to the next.
    const r = rig({ dropAcksFrom: 1 })
    const run = newRun()
    const a = r.make()
    a.setRemoteControl(true)
    const { nativeRef } = await a.start(run, msg('hold'))
    await waitUntil(() => expect(kinds(r.events[0]!)).toContain('turn.started'))
    // The connection was up while the first Orbit ran: the keeper holds the line, unacked, for the next.
    const bridge = { type: 'system', subtype: 'bridge_state', state: 'connected', session_id: 'fake-session' }
    keptOf(a, run.runId).stdin.write(fakeLine({ do: 'line', line: bridge }))
    const buffered = () => parseKeeperBuffer(readFileSync(join(dirOf(run.runId), KEEPER_FILES.buffer), 'utf8'))
    await waitUntil(() => expect(buffered().some((l) => l.line.includes('bridge_state'))).toBe(true))
    expect(await r.spawned[0]!.child.detach()).toBe(true)

    // Replayed live, it would mark the child on, and the setting (on) would ask nothing; it is asked again.
    const b = r.make()
    b.setRemoteControl(true)
    expect(await b.reattach({ ...run, nativeRef })).toBe('attached')
    const written = recordWrites(keptOf(b, run.runId))
    await waitUntil(() => expect(remoteAsks(written)).toEqual([{ subtype: 'remote_control', enabled: true, name: TITLE }]))
    expect(b.remoteControlStatus()).toEqual({ state: 'on' })
  })
})
