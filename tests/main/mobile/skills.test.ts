// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, open, realpath, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { wakeFollowUps } from '../../../src/main/mobile/controls'
import { mobileHome } from '../../../src/main/mobile/home'
import { ClaudeAdapter } from '../../../src/main/providers/claude/adapter'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { GeminiAdapter } from '../../../src/main/providers/gemini/adapter'
import { refreshInjection } from '../../../src/main/skills/inject'
import { openDb } from '../../../src/main/store/db'
import { appendEvent, createRun, setRunStatus } from '../../../src/main/store/runs'
import { RunSupervisor } from '../../../src/main/supervisor'
import { choiceForModel, DEFAULT_MODEL } from '../../../src/shared/models'
import { useTempOrbitHome } from '../../processes'
import { FakeAcpAgent, loadAcpFixture } from '../providers/fakeAcpAgent'
import { FakeClaude, loadClaudeFixture } from '../providers/fakeClaude'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, open: vi.fn(fs.open), stat: vi.fn(fs.stat) }
})

useTempOrbitHome()

async function setup(provider: 'gemini' | 'claude', tools: boolean, status: 'idle' | 'running' = 'idle') {
  const home = join(await realpath(process.env.ORBIT_HOME!), randomUUID())
  const folder = join(home, 'project')
  const skill = async (name: string) => {
    const dir = join(home, '.codex/skills', name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\n---\nFixture skill`)
    return join(dir, 'SKILL.md')
  }
  await mkdir(join(folder, '.git'), { recursive: true })
  const alpha = await skill('alpha')
  const inject = vi.fn((project: string) => refreshInjection(provider, project, home, () => []))
  const acp = new FakeAcpAgent(loadAcpFixture('acp-steer'))
  const cl = new FakeClaude(loadClaudeFixture('two-turns'))
  const geminiSpawn = vi.fn(() => acp.spawn())
  const claudeSpawn = vi.fn(() => cl)
  const gemini = new GeminiAdapter({ binPath: '/fake/agy', env: { HOME: home }, injectSkills: inject, spawn: geminiSpawn })
  const claude = new ClaudeAdapter({ binPath: '/fake/claude', env: { HOME: home }, injectSkills: inject, spawn: claudeSpawn,
    pendingJobs: async () => [] })
  const db = openDb(':memory:')
  onTestFinished(async () => {
    gemini.dispose()
    await claude.dispose()
    db.close()
    if (provider === 'gemini') {
      const results = await Promise.allSettled(inject.mock.results.map(result => result.value))
      for (const result of results) if (result.status === 'fulfilled') {
        for (const { name } of result.value.skills) await chmod(join(result.value.dir, '.agents', 'skills', name), 0o700)
      }
    }
  })
  const model = DEFAULT_MODEL[provider].model
  const run = createRun(db, { instruction: 'Fixture', provider, folder, model, effort: null, nativeRef: randomUUID(),
    permissionProfile: 'auto', status })
  if (status === 'running') appendEvent(db, run.id, { type: 'turn.started', turnId: 'fixture-turn' })
  const wake = (id: string) => wakeFollowUps(db, [id])
  const supervisor = new RunSupervisor(db, { claude, gemini, codex: new FakeAdapter('codex'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') },
    wake, {}, { sessionTools: () => tools, onDeliveryIdle: wake })
  const homeRequest = mobileHome({ db, supervisor, home, claude, sources: [], folderChecks: macOSBlocks(),
    interactive: () => true, providerShown: candidate => candidate === provider,
    startingChoice: () => choiceForModel(model, false, undefined, provider) }, 'phone', () => true)
  const send = (value: object) => homeRequest('phone', value)
  const board = await send({ action: 'read' }) as unknown as {
    cards: { session: string }[]; projects: { id: string }[]; models: { id: string; effort: string }[]; revision: string
  }
  const session = board.cards[0]!.session
  const reads = (path: string) => vi.mocked(open).mock.calls.filter(([file]) => file === path).length
  const walks = () => vi.mocked(stat).mock.calls.filter(([path]) => path === join(folder, '.git')).length
  const refreshes = async () => new Set(await Promise.all(inject.mock.results.map(result => result.value))).size
  vi.mocked(open).mockClear()
  vi.mocked(stat).mockClear()
  return { db, run, folder, home, board, session, inject, acp, cl, geminiSpawn, claudeSpawn, skill, send, alpha, reads, walks, refreshes }
}

it.each([true, false])('shares one catalog, repository walk and injection for cold Gemini Start with session tools %s', async tools => {
  const h = await setup('gemini', tools)
  const { projects, models, revision } = h.board
  expect(await h.send({ action: 'start', project: projects[0]!.id, model: models[0]!.id, effort: models[0]!.effort,
    revision, id: randomUUID(), text: 'Fixture request' })).toMatchObject({ status: 'accepted' })
  expect(h.inject).toHaveBeenCalledTimes(2)
  expect(await h.refreshes()).toBe(1)
  expect(h.reads(h.alpha)).toBe(1)
  expect(h.walks()).toBe(1)
  expect(h.geminiSpawn).toHaveBeenCalledTimes(1)
  expect(h.acp.sent('session/prompt')).toHaveLength(1)
})

it('rediscovers Gemini skills after a refused start without starting another child', async () => {
  const h = await setup('gemini', false)
  const { projects, models, revision } = h.board
  const request = { action: 'start', project: projects[0]!.id, model: models[0]!.id, effort: models[0]!.effort,
    revision, text: 'Fixture request', pendingReceipt: true }
  const inject = h.inject.getMockImplementation()!
  h.inject.mockImplementationOnce(async project => {
    await inject(project)
    throw new Error('Fixture preparation stopped')
  })
  expect(await h.send({ ...request, id: randomUUID() })).toEqual({ status: 'failed' })
  expect(h.acp.sent('session/prompt')).toHaveLength(0)
  const added = await h.skill('added')
  expect(await h.send({ ...request, id: randomUUID() })).toMatchObject({ status: 'accepted' })
  expect(h.reads(h.alpha)).toBe(2)
  expect(h.reads(added)).toBe(1)
  expect(h.walks()).toBe(2)
  expect(h.geminiSpawn).toHaveBeenCalledTimes(1)
  expect(h.acp.sent('session/prompt')).toHaveLength(1)
})

it('reads current skills at queued release and shares them across Claude resume and send', async () => {
  const h = await setup('claude', false, 'running')
  const thread = await h.send({ action: 'read', session: h.session }) as unknown as { controls: { generation: string } }
  const id = randomUUID()
  expect(await h.send({ action: 'queue', session: h.session, generation: thread.controls.generation, text: 'Fixture follow up', id }))
    .toEqual({ status: 'queued' })
  expect(h.inject).not.toHaveBeenCalled()
  const latest = await h.skill('latest')
  setRunStatus(h.db, h.run.id, 'idle')
  appendEvent(h.db, h.run.id, { type: 'turn.completed' })
  wakeFollowUps(h.db, [h.run.id])
  const receipt = { action: 'receipt', session: h.session, id }
  await vi.waitFor(async () => expect(await h.send(receipt)).toEqual({ status: 'accepted' }))
  expect(h.inject).toHaveBeenCalledTimes(2)
  expect(await h.refreshes()).toBe(1)
  expect(h.claudeSpawn).toHaveBeenCalledTimes(1)
  expect(h.cl.userMessages).toHaveLength(1)
  expect(h.reads(h.alpha)).toBe(1)
  expect(h.reads(latest)).toBe(1)
  expect(h.walks()).toBe(1)
  await h.skill('after')
  const fresh = await refreshInjection('claude', h.folder, h.home, () => [])
  expect(fresh.skills.map(skill => skill.name).sort()).toEqual(['after', 'alpha', 'latest'])
  expect(h.walks()).toBe(2)
})
