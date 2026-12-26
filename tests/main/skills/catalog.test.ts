// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { dbPath, scratchRoot } from '../../../src/main/paths'
import type { ClaudeAdapterOptions } from '../../../src/main/providers/claude/adapter'
import type { CodexAdapterOptions } from '../../../src/main/providers/codex/adapter'
import { FakeAdapter } from '../../../src/main/providers/fake'
import type { GeminiAdapterOptions } from '../../../src/main/providers/gemini/adapter'
import type { InjectSkills } from '../../../src/main/providers/types'
import { CommandCatalog, parseCommandTarget, skillInjector, type ResolvedTarget } from '../../../src/main/skills/catalog'
import { deferred } from '../../deferred'
import { oneDiscoveryPerAction } from '../../../src/main/skills/discover'
import { refreshInjection } from '../../../src/main/skills/inject'
import { resolveCommandTarget } from '../../../src/main/sessions'
import { openDb } from '../../../src/main/store/db'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { CODEX_COMMANDS, type CommandListing, type CommandTarget, type SlashCommand } from '../../../src/shared/commands'
import { SCRATCH } from '../../../src/shared/thread'
import { writeStaleSetting } from '../helpers'

// Every refresh of an injection folder (the only path to walking and cloning a skill tree) goes through this spy.
vi.mock('../../../src/main/skills/inject', async (original) => {
  const actual = await original<typeof import('../../../src/main/skills/inject')>()
  return { ...actual, refreshInjection: vi.fn(actual.refreshInjection) }
})
const refresh = vi.mocked(refreshInjection)
const { refreshInjection: actualRefresh } = await vi.importActual<typeof import('../../../src/main/skills/inject')>('../../../src/main/skills/inject')
/** Every refresh started (a background one too) has ended, so nothing writes into the folder a test removes. */
const refreshesEnded = () => Promise.allSettled(refresh.mock.results.map((r) => r.value))

let root: string
let home: string
let folder: string
let db: DatabaseSync
let adapters: { claude: FakeAdapter; codex: FakeAdapter; gemini: FakeAdapter; copilot: FakeAdapter; dot: FakeAdapter }
let resolved: ResolvedTarget
let resolve: ReturnType<typeof vi.fn<(target: CommandTarget) => Promise<ResolvedTarget>>>
let catalog: CommandCatalog

function skill(base: string, name: string, description = `${name} skill`): void {
  const dir = join(base, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nbody`)
}
const rows = (list: CommandListing) => list.commands.map((c) => [c.name, c.source])
const listed = (commands: SlashCommand[]): CommandListing => ({ commands, heldElsewhere: false })

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-catalog-')))
  process.env['ORBIT_HOME'] = root
  home = join(root, 'home')
  folder = join(root, 'work')
  mkdirSync(home)
  mkdirSync(folder)
  db = openDb(dbPath())
  refresh.mockClear()
  adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }
  resolved = { provider: 'claude', folder, runId: 'run-1', heldElsewhere: false }
  resolve = vi.fn(async () => resolved)
  catalog = new CommandCatalog({ db, adapters, resolve, home })
  // One skill only Codex reads natively.
  skill(join(home, '.codex/skills'), 'probe-alpha')
})
afterEach(async () => {
  await refreshesEnded()
  db.close()
  delete process.env['ORBIT_HOME']
  // Antigravity's clones are read-only.
  execFileSync('chmod', ['-R', 'u+w', root])
  rmSync(root, { recursive: true, force: true })
})

describe('CommandCatalog', () => {
  it('reuses only a recent skill hint for the exact run, folder and provider without listing again', async () => {
    const time = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      const commands = vi.fn(async () => [{ name: 'probe-alpha', description: 'Test skill' }])
      adapters.claude.commands = commands
      expect(catalog.skillHint('run-1', 'claude', folder)).toBe(false)
      await catalog.list({ runId: 'run-1' })
      for (let i = 0; i < 10; i++) expect(catalog.skillHint('run-1', 'claude', folder)).toBe(true)
      expect(catalog.skillHint('run-2', 'claude', folder)).toBe(false)
      expect(catalog.skillHint('run-1', 'claude', home)).toBe(false)
      expect(catalog.skillHint('run-1', 'codex', folder)).toBe(false)
      time.mockReturnValue(61_000)
      expect(catalog.skillHint('run-1', 'claude', folder)).toBe(false)
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(commands).toHaveBeenCalledTimes(1)
    } finally {
      time.mockRestore()
    }
  })

  it('refreshes Codex plugins for the open menu and skips the marketplace when sending a command', async () => {
    resolved.provider = 'codex'
    const target = { runId: 'run-1' }
    const plugin = { name: 'linear-workflow:linear-check', description: 'Check Linear' }
    const commands = [...CODEX_COMMANDS]
    adapters.codex.commands = async () => commands
    const refreshPlugins = vi.fn(async () => { commands.push(plugin) })
    Object.assign(adapters.codex, { refreshPlugins })
    expect(await catalog.list(target)).toMatchObject({ canRefreshPlugins: true })
    expect(refreshPlugins).not.toHaveBeenCalled()
    expect((await catalog.list(target, true)).commands).toContainEqual(expect.objectContaining(plugin))
    expect(await catalog.call(target, '/' + plugin.name)).toEqual({ name: plugin.name, args: '' })
    expect(refreshPlugins).toHaveBeenCalledTimes(1)
  })

  it('withholds the refreshed menu if another app takes the session during plugin sync', async () => {
    resolved.provider = 'codex'
    const started = deferred()
    const finish = deferred()
    Object.assign(adapters.codex, {
      refreshPlugins: () => {
        started.resolve()
        return finish.promise
      },
    })
    const menu = catalog.list({ runId: 'run-1' }, true)
    await started.promise
    resolved.heldElsewhere = true
    finish.resolve()
    expect(await menu).toEqual({ commands: [], heldElsewhere: true })
  })

  it('labels a live list by where each skill lives', async () => {
    adapters.claude.commands = async () => [
      { name: 'probe-alpha', description: 'Alpha, as Claude reports it' },
      { name: 'compact', description: 'Compact the conversation' },
    ]
    expect(await catalog.list({ runId: 'run-1' })).toEqual(
      listed([
        { name: 'probe-alpha', description: 'Alpha, as Claude reports it', source: 'codex' },
        // A CLI's built-in runs only as a message's first word.
        { name: 'compact', description: 'Compact the conversation', source: 'builtin', firstWord: true },
      ]),
    )
  })

  it('saves built-ins from a live list and uses them without one', async () => {
    adapters.claude.commands = async () => [
      { name: 'probe-alpha', description: 'Alpha' },
      { name: 'compact', description: 'Compact the conversation' },
      { name: 'config', description: 'Open the config panel', terminal: true },
    ]
    expect(rows(await catalog.list({ runId: 'run-1' }))).toEqual([['probe-alpha', 'codex'], ['compact', 'builtin']])
    expect(JSON.parse(getSetting(db, 'commands.builtins.3.claude')!)).toEqual({
      commands: [{ name: 'compact', description: 'Compact the conversation' }],
      terminal: ['config'],
    })

    // No live process now: the discovered skill and the built-in Claude last reported.
    adapters.claude.commands = async () => null
    expect(rows(await catalog.list({ runId: 'run-1' }))).toEqual([['probe-alpha', 'codex'], ['compact', 'builtin']])

    // A list that marks no command terminal-only does not know which are (Claude before its first turn's init): the
    // saved ones stay hidden.
    adapters.claude.commands = async () => [{ name: 'config', description: 'Open the config panel' }]
    expect(await catalog.list({ runId: 'run-1' })).toEqual(listed([]))
    expect(JSON.parse(getSetting(db, 'commands.builtins.3.claude')!).terminal).toEqual(['config'])
  })

  it('the terminal-only set is the latest live report, not a growing union: one the CLI stops marking is offered again (K2)', async () => {
    adapters.claude.commands = async () => [
      { name: 'config', description: 'Open the config panel', terminal: true },
      { name: 'doctor', description: 'Check the install', terminal: true },
    ]
    expect(await catalog.list({ runId: 'run-1' })).toEqual(listed([]))
    expect(JSON.parse(getSetting(db, 'commands.builtins.3.claude')!).terminal).toEqual(['config', 'doctor'])

    // A later report marks only `doctor`: `config` works in Orbit now, offered live and saved as a built-in.
    adapters.claude.commands = async () => [
      { name: 'config', description: 'Open the config panel' },
      { name: 'doctor', description: 'Check the install', terminal: true },
    ]
    expect(rows(await catalog.list({ runId: 'run-1' }))).toEqual([['config', 'builtin']])
    expect(JSON.parse(getSetting(db, 'commands.builtins.3.claude')!)).toEqual({
      commands: [{ name: 'config', description: 'Open the config panel' }],
      terminal: ['doctor'],
    })
    // And with no live process, from what was saved.
    adapters.claude.commands = async () => null
    expect(rows(await catalog.list({ runId: 'run-1' }))).toEqual([['probe-alpha', 'codex'], ['config', 'builtin']])
  })

  it('a report that says no command is terminal-only clears the saved set; one that does not say yet keeps it (M6)', async () => {
    adapters.claude.commands = async () => [{ name: 'config', description: 'Open the config panel', terminal: true }]
    expect(await catalog.list({ runId: 'run-1' })).toEqual(listed([]))
    // Before its first turn's init the CLI has not said: the saved set stays.
    adapters.claude.commands = async () => [{ name: 'config', description: 'Open the config panel' }]
    expect(await catalog.list({ runId: 'run-1' })).toEqual(listed([]))
    // Its init listed none: `config` works in Orbit now, offered and kept as a built-in.
    adapters.claude.commands = async () => [{ name: 'config', description: 'Open the config panel', terminal: false }]
    expect(rows(await catalog.list({ runId: 'run-1' }))).toEqual([['config', 'builtin']])
    expect(JSON.parse(getSetting(db, 'commands.builtins.3.claude')!)).toEqual({ commands: [{ name: 'config', description: 'Open the config panel' }], terminal: [] })
  })

  it('every adapter is given its injection: none falls back to one that ignores the built-ins (M4, N6)', () => {
    // Required, not optional: a `?:` here makes these types differ and the typecheck fail.
    expectTypeOf<Pick<ClaudeAdapterOptions, 'injectSkills'>>().toEqualTypeOf<{ injectSkills: InjectSkills }>()
    expectTypeOf<Pick<CodexAdapterOptions, 'injectSkills'>>().toEqualTypeOf<{ injectSkills: InjectSkills }>()
    expectTypeOf<Pick<GeminiAdapterOptions, 'injectSkills'>>().toEqualTypeOf<{ injectSkills: InjectSkills }>()
  })

  it("on a fresh install, nothing saved yet, Claude's own built-ins still win over a foreign skill of the same name (M1)", async () => {
    skill(join(home, '.codex/skills'), 'compact')
    skill(join(home, '.agents/skills'), 'Security-Review')
    expect(getSetting(db, 'commands.builtins.3.claude')).toBeFalsy()
    expect((await skillInjector(db, 'claude', home)(folder)).skills.map((s) => s.name)).toEqual(['probe-alpha'])
    resolved = { provider: 'claude', folder, runId: null, heldElsewhere: false }
    expect(rows(await catalog.list({ provider: 'claude', folder }))).toEqual([['probe-alpha', 'codex']])
    // Antigravity's are only learned from its own lists: nothing seeded, so the skill is injected there.
    expect((await skillInjector(db, 'gemini', home)(folder)).skills.map((s) => s.name)).toContain('compact')
  })

  it("Claude's own commands are only a seed: once it reported its list, that list alone decides (N2)", async () => {
    skill(join(home, '.codex/skills'), 'verify')
    // Before any report, the seed keeps Claude's `verify`.
    expect((await skillInjector(db, 'claude', home)(folder)).skills.map((s) => s.name)).toEqual(['probe-alpha'])
    // A report saved without it: a foreign `verify` is injected and offered.
    setSetting(db, 'commands.builtins.3.claude', JSON.stringify({ commands: [{ name: 'compact', description: 'Compact the conversation' }], terminal: [] }))
    expect((await skillInjector(db, 'claude', home)(folder)).skills.map((s) => s.name)).toEqual(['probe-alpha', 'verify'])
    resolved = { provider: 'claude', folder, runId: null, heldElsewhere: false }
    expect(rows(await catalog.list({ provider: 'claude', folder }))).toEqual([['probe-alpha', 'codex'], ['verify', 'codex'], ['compact', 'builtin']])
  })

  it('a saved record with no command list is no report: the seed still keeps Claude\'s own (N2)', async () => {
    skill(join(home, '.codex/skills'), 'clear')
    setSetting(db, 'commands.builtins.3.claude', JSON.stringify({}))
    expect((await skillInjector(db, 'claude', home)(folder)).skills.map((s) => s.name)).toEqual(['probe-alpha'])
    resolved = { provider: 'claude', folder, runId: null, heldElsewhere: false }
    expect(rows(await catalog.list({ provider: 'claude', folder }))).toEqual([['probe-alpha', 'codex']])
  })

  it('with no live list, lists discovered skills plus cached built-ins', async () => {
    skill(join(home, '.claude/skills'), 'probe-beta')
    skill(join(folder, '.agents/skills'), 'probe-gamma')
    setSetting(db, 'commands.builtins.3.gemini', JSON.stringify({ commands: [{ name: 'status', description: 'Show status' }, { name: 'quit', description: 'Quit' }], terminal: ['quit'] }))
    resolved = { provider: 'gemini', folder, runId: null, heldElsewhere: false }
    // A session start's refresh cloned the skills only other providers read.
    await skillInjector(db, 'gemini', home)(folder)
    // Natives (the repo's), the skills only other providers read, the cached built-ins.
    expect(rows(await catalog.list({ provider: 'gemini', folder }))).toEqual([
      ['probe-gamma', 'repo'],
      ['probe-beta', 'claude'],
      ['probe-alpha', 'codex'],
      ['status', 'builtin'],
    ])
    expect(resolve).toHaveBeenCalledWith({ provider: 'gemini', folder })

    // A live list that fails reads as none, and says so.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    resolved = { provider: 'claude', folder, runId: 'run-1', heldElsewhere: false }
    adapters.claude.commands = async () => {
      throw new Error('CLI gone')
    }
    expect(rows(await catalog.list({ runId: 'run-1' }))).toEqual([['probe-beta', 'claude'], ['probe-alpha', 'codex'], ['probe-gamma', 'repo']])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('CLI gone'))
  })

  it("Codex without a session lists its server's skills for the folder, labeled, before the discovered ones", async () => {
    resolved = { provider: 'codex', folder, runId: null, heldElsewhere: false }
    const asked: string[] = []
    // As the Codex adapter lists them: the server's skills, then Orbit's Codex commands.
    adapters.codex.folderCommands = async (f) => {
      asked.push(f)
      return [{ name: 'plugin-skill', description: 'From a plugin' }, { name: 'probe-alpha', description: 'Alpha' }, ...CODEX_COMMANDS]
    }
    expect(rows(await catalog.list({ provider: 'codex', folder }))).toEqual([
      ['plugin-skill', 'builtin'],
      ['probe-alpha', 'codex'],
      ['goal', 'builtin'],
      ['compact', 'builtin'],
      ['review', 'builtin'],
    ])
    expect(asked).toEqual([folder])
  })

  it('a session another app holds lists nothing, and says it is held elsewhere (C8)', async () => {
    resolved = { provider: 'claude', folder, runId: 'run-1', heldElsewhere: true }
    const live = vi.fn(async () => [{ name: 'compact', description: 'Compact' }])
    adapters.claude.commands = live
    expect(await catalog.list({ session: { type: 'outside', id: 'o-1' } })).toEqual({ commands: [], heldElsewhere: true })
    expect(await catalog.call({ session: { type: 'outside', id: 'o-1' } }, '/compact')).toBeNull()
    expect(live).not.toHaveBeenCalled()
  })

  it('an empty list for a target not held elsewhere says so apart from one that is (C8)', async () => {
    rmSync(join(home, '.codex/skills'), { recursive: true })
    adapters.claude.commands = async () => []
    expect(await catalog.list({ runId: 'run-1' })).toEqual({ commands: [], heldElsewhere: false })
  })

  it("caches as built-ins only commands known to apply in every folder: Claude's own, user and synced ones (S6, R7)", async () => {
    // As Claude Code 2.1.319 reports them (live, 2026-12-03), scope read by the adapter: a repo's command or skill
    // ends " (project)", a user one " (user)", a synced one " (claude.ai sync)", a plugin's is named "plugin:name", an
    // MCP server's prompt "mcp__...". A plugin may be enabled for one project only, and an unknown scope says nothing.
    adapters.claude.commands = async () => [
      { name: 'deploy', description: 'Deploy this repo', scope: 'project' },
      { name: 'mine', description: 'A user command', scope: 'user' },
      { name: 'tool:run', description: '(tool) A plugin command', scope: 'plugin' },
      { name: 'mcp__srv__prompt', description: 'An MCP prompt', scope: 'mcp' },
      { name: 'synced', description: 'A synced skill (claude.ai sync)', scope: 'claude.ai sync' },
      { name: 'flow', description: 'A workflow (dynamic workflow)', scope: 'dynamic workflow' },
      { name: 'odd', description: 'Something new', scope: 'some future scope' },
      { name: 'compact', description: 'Compact the conversation' },
    ]
    expect(rows(await catalog.list({ runId: 'run-1' })).map(([n]) => n)).toEqual(['deploy', 'mine', 'tool:run', 'mcp__srv__prompt', 'synced', 'flow', 'odd', 'compact'])
    expect(JSON.parse(getSetting(db, 'commands.builtins.3.claude')!).commands.map((c: { name: string }) => c.name)).toEqual(['mine', 'synced', 'compact'])
    // Another folder with no process: only those are offered there as Built-in.
    const other = join(root, 'other')
    mkdirSync(other)
    resolved = { provider: 'claude', folder: other, runId: null, heldElsewhere: false }
    expect(rows(await catalog.list({ provider: 'claude', folder: other }))).toEqual([
      ['probe-alpha', 'codex'],
      ['mine', 'builtin'],
      ['synced', 'builtin'],
      ['compact', 'builtin'],
    ])
  })

  it('drops built-ins cached under the earlier rule, which may hold a plugin command (R7)', async () => {
    writeStaleSetting(db, 'commands.builtins.claude', JSON.stringify({ version: 2, commands: [{ name: 'tool:run', description: 'A plugin command' }], terminal: [] }))
    resolved = { provider: 'claude', folder, runId: null, heldElsewhere: false }
    expect(rows(await catalog.list({ provider: 'claude', folder }))).toEqual([['probe-alpha', 'codex']])
  })

  it('drops built-ins cached before the rule, which may hold a repo command (S6)', async () => {
    writeStaleSetting(db, 'commands.builtins.claude', JSON.stringify({ commands: [{ name: 'deploy', description: 'Deploy' }], terminal: ['config'] }))
    resolved = { provider: 'claude', folder, runId: null, heldElsewhere: false }
    expect(rows(await catalog.list({ provider: 'claude', folder }))).toEqual([['probe-alpha', 'codex']])
  })

  it("does not cache an Antigravity workspace's workflows or skills as built-ins (S6)", async () => {
    mkdirSync(join(folder, '.agents/workflows'), { recursive: true })
    writeFileSync(join(folder, '.agents/workflows/ship-it.md'), '# ship')
    mkdirSync(join(folder, '.agent/workflows'), { recursive: true })
    writeFileSync(join(folder, '.agent/workflows/old-flow.md'), '# old')
    skill(join(folder, '.agents/skills'), 'repo-skill')
    resolved = { provider: 'gemini', folder, runId: 'run-1', heldElsewhere: false }
    adapters.gemini.commands = async () => [
      { name: 'ship-it', description: 'Ship' },
      { name: 'old-flow', description: 'Old' },
      { name: 'repo-skill', description: 'Repo' },
      { name: 'plan', description: 'Plan' },
    ]
    await catalog.list({ runId: 'run-1' })
    expect(JSON.parse(getSetting(db, 'commands.builtins.3.gemini')!).commands).toEqual([{ name: 'plan', description: 'Plan' }])
  })

  it("a foreign skill named like a provider's built-in is neither offered nor injected there, and the built-in stays known (K4)", async () => {
    // Claude reported a built-in `review` earlier; Codex reads a skill of the same name (and Claude one named like Codex's /goal).
    setSetting(db, 'commands.builtins.3.claude', JSON.stringify({ commands: [{ name: 'review', description: 'Review a pull request' }], terminal: [] }))
    skill(join(home, '.codex/skills'), 'Review')
    skill(join(home, '.claude/skills'), 'goal')
    resolved = { provider: 'claude', folder, runId: null, heldElsewhere: false }
    expect(rows(await catalog.list({ provider: 'claude', folder }))).toEqual([['goal', 'claude'], ['probe-alpha', 'codex'], ['review', 'builtin']])
    expect((await skillInjector(db, 'claude', home)(folder)).skills.map((s) => s.name)).toEqual(['probe-alpha'])
    // Codex's own commands are its built-ins: Claude's `goal` is not injected there.
    expect((await skillInjector(db, 'codex', home)(folder)).skills.map((s) => s.name)).toEqual([])

    // A live Claude lists its built-in `review` (no injected skill beside it): labeled and kept as the built-in.
    resolved = { provider: 'claude', folder, runId: 'run-1', heldElsewhere: false }
    adapters.claude.commands = async () => [
      { name: 'review', description: 'Review a pull request' },
      { name: 'probe-alpha', description: 'Alpha' },
    ]
    expect(rows(await catalog.list({ runId: 'run-1' }))).toEqual([['review', 'builtin'], ['probe-alpha', 'codex']])
    expect(JSON.parse(getSetting(db, 'commands.builtins.3.claude')!).commands).toEqual([{ name: 'review', description: 'Review a pull request' }])
    expect((await skillInjector(db, 'claude', home)(folder)).skills.map((s) => s.name)).toEqual(['probe-alpha'])
  })

  it("Codex's built-ins are its own commands only, never cached from a list (S6)", async () => {
    resolved = { provider: 'codex', folder, runId: 'run-1', heldElsewhere: false }
    adapters.codex.commands = async () => [{ name: 'plugin-skill', description: 'From a plugin' }, ...CODEX_COMMANDS]
    await catalog.list({ runId: 'run-1' })
    expect(getSetting(db, 'commands.builtins.3.codex')).toBeNull()
    adapters.codex.commands = async () => null
    expect(rows(await catalog.list({ runId: 'run-1' }))).toEqual([['probe-alpha', 'codex'], ['goal', 'builtin'], ['compact', 'builtin'], ['review', 'builtin']])
  })

  it("Codex's folder list before a session is authoritative: a skill it leaves out (disabled) is not added from disk (C6)", async () => {
    skill(join(home, '.agents/skills'), 'disabled-one')
    resolved = { provider: 'codex', folder, runId: null, heldElsewhere: false }
    adapters.codex.folderCommands = async () => [{ name: 'probe-alpha', description: 'Alpha' }, ...CODEX_COMMANDS]
    expect(rows(await catalog.list({ provider: 'codex', folder })).map(([n]) => n)).toEqual(['probe-alpha', 'goal', 'compact', 'review'])
    // When it fails, the disk is the fallback.
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    adapters.codex.folderCommands = async () => {
      throw new Error('skills/list failed')
    }
    expect(rows(await catalog.list({ provider: 'codex', folder })).map(([n]) => n)).toEqual(['disabled-one', 'probe-alpha', 'goal', 'compact', 'review'])
  })

  it('call classifies against the same list', async () => {
    adapters.claude.commands = async () => [{ name: 'compact', description: 'Compact' }]
    expect(await catalog.call({ runId: 'run-1' }, '/compact')).toEqual({ name: 'compact', args: '' })
    expect(await catalog.call({ runId: 'run-1' }, '  /probe-alpha  look here ')).toBeNull()
    adapters.claude.commands = async () => [{ name: 'compact', description: 'Compact' }, { name: 'probe-alpha', description: 'Alpha' }]
    expect(await catalog.call({ runId: 'run-1' }, '  /probe-alpha  look here ')).toEqual({ name: 'probe-alpha', args: 'look here' })
    expect(await catalog.call({ runId: 'run-1' }, '/nope')).toBeNull()
    expect(await catalog.call({ runId: 'run-1' }, '/Users/example/notes.md is the file')).toBeNull()
    // Text that cannot be a command reads nothing: no slash first, or a first word that is a path.
    resolve.mockClear()
    expect(await catalog.call({ runId: 'run-1' }, 'compact it please')).toBeNull()
    expect(await catalog.call({ runId: 'run-1' }, '/Users/example/notes.md is the file')).toBeNull()
    expect(await catalog.call({ runId: 'run-1' }, '/tmp/x')).toBeNull()
    expect(await catalog.call({ runId: 'run-1' }, '/ compact')).toBeNull()
    expect(resolve).not.toHaveBeenCalled()
    expect(await catalog.call({ runId: 'run-1' }, '/compact')).toEqual({ name: 'compact', args: '' })
    expect(resolve).toHaveBeenCalledTimes(1)
  })
})

describe('the Antigravity menu before a session', () => {
  const target = (): CommandTarget => ({ provider: 'gemini', folder })
  const names = async () => rows(await catalog.list(target())).map(([n]) => n)
  /** A session start's refresh of the folder's clones, as the Gemini adapter runs it. */
  const sessionLoads = async () => (await skillInjector(db, 'gemini', home)(folder)).skills.map((s) => s.name)
  beforeEach(() => {
    resolved = { provider: 'gemini', folder, runId: null, heldElsewhere: false }
  })

  it('lists and classifies from the last refresh, without walking or copying a skill tree', async () => {
    skill(join(home, '.claude/skills'), 'probe-beta')
    expect(await sessionLoads()).toEqual(['probe-beta', 'probe-alpha'])
    refresh.mockClear()
    expect(await names()).toEqual(['probe-beta', 'probe-alpha'])
    expect(await catalog.call(target(), '/probe-beta hi')).toEqual({ name: 'probe-beta', args: 'hi' })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a skill added since is offered on the first open after the background refresh it starts; no open waits for it, a send does', async () => {
    await sessionLoads()
    refresh.mockClear()
    skill(join(home, '.claude/skills'), 'probe-new')
    // The refresh is held: a menu that waited on it would never open.
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    refresh.mockImplementationOnce(async (...args) => {
      await held
      return actualRefresh(...args)
    })
    expect(await names()).toEqual(['probe-alpha'])
    // Opens while it runs start no second one.
    expect(await names()).toEqual(['probe-alpha'])
    expect(refresh).toHaveBeenCalledTimes(1)
    // A message sent meanwhile runs its own refresh (the one its session start shares), after the menu's, and is judged
    // on it.
    const sent = oneDiscoveryPerAction(async () => {
      const call = await catalog.call(target(), '/probe-new go')
      await skillInjector(db, 'gemini', home)(folder)
      return call
    })
    release()
    expect(await sent).toEqual({ name: 'probe-new', args: 'go' })
    expect(refresh).toHaveBeenCalledTimes(3)
    expect(new Set(refresh.mock.results.slice(1).map((r) => r.value)).size).toBe(1)
    expect(await names()).toEqual(['probe-new', 'probe-alpha'])
    // Every skill has its verdict now: no further refresh.
    expect(refresh).toHaveBeenCalledTimes(3)
  })

  it('a refresh that fails is said, and the menu does not start another for a while; a send still tries', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // It fails before its first await: the folder is still not left marked as refreshing.
    refresh.mockImplementationOnce(() => {
      throw new Error('disk gone')
    })
    expect(await names()).toEqual([])
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk gone')))
    expect(await names()).toEqual([])
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(await catalog.call(target(), '/probe-alpha')).toEqual({ name: 'probe-alpha', args: '' })
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(await names()).toEqual(['probe-alpha'])
    // The send's refresh worked, so the menu refreshes again at once when a skill is added.
    skill(join(home, '.claude/skills'), 'probe-new')
    expect(await names()).toEqual(['probe-alpha'])
    expect(refresh).toHaveBeenCalledTimes(3)
    await refreshesEnded()
    expect(await names()).toEqual(['probe-new', 'probe-alpha'])
  })

  it('after a failed refresh, the menu tries again once a minute has passed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      refresh.mockImplementationOnce(async () => {
        throw new Error('disk gone')
      })
      expect(await names()).toEqual([])
      await refreshesEnded()
      vi.setSystemTime(Date.now() + 59_000)
      expect(await names()).toEqual([])
      expect(refresh).toHaveBeenCalledTimes(1)
      vi.setSystemTime(Date.now() + 2_000)
      expect(await names()).toEqual([])
      expect(refresh).toHaveBeenCalledTimes(2)
      await refreshesEnded()
      expect(await names()).toEqual(['probe-alpha'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a message naming a built-in or a skill on the menu waits on no refresh, stale or not', async () => {
    setSetting(db, 'commands.builtins.3.gemini', JSON.stringify({ commands: [{ name: 'status', description: 'Show status' }], terminal: [] }))
    // The menu's refresh is held for good: a message that waited on any refresh would never be classified.
    refresh.mockImplementationOnce(() => new Promise(() => {}))
    expect(await catalog.call(target(), '/status now')).toEqual({ name: 'status', args: 'now' })
    expect(refresh).toHaveBeenCalledTimes(1)
    refresh.mockClear()
  })

  it('a removed skill is gone from the next open, which starts one refresh to judge the rest again', async () => {
    skill(join(home, '.claude/skills'), 'probe-beta')
    await sessionLoads()
    refresh.mockClear()
    rmSync(join(home, '.claude/skills/probe-beta'), { recursive: true })
    expect(await names()).toEqual(['probe-alpha'])
    expect(refresh).toHaveBeenCalledTimes(1)
    await refreshesEnded()
    expect(await names()).toEqual(['probe-alpha'])
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('never offers a skill past the 200 cap, one that failed to clone, one over its own caps, or one whose SKILL.md is not inside it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    // 201 more skills only Codex reads: by name, probe-201 and probe-alpha are past the cap.
    for (let i = 1; i < 202; i++) skill(join(home, '.codex/skills'), `probe-${String(i).padStart(3, '0')}`)
    const unreadable = join(home, '.codex/skills/probe-002/z.md')
    writeFileSync(unreadable, 'z')
    chmodSync(unreadable, 0o000)
    let deep = join(home, '.codex/skills/probe-003')
    for (let d = 0; d < 18; d++) deep = join(deep, `d${d}`)
    mkdirSync(deep, { recursive: true })
    const outside = join(root, 'outside.md')
    writeFileSync(outside, '---\nname: probe-004\n---\nx')
    rmSync(join(home, '.codex/skills/probe-004/SKILL.md'))
    symlinkSync(outside, join(home, '.codex/skills/probe-004/SKILL.md'))

    // Nothing is known of them yet, so none is offered; the open starts the refresh that learns them.
    expect(await names()).toEqual([])
    await refreshesEnded()
    const offered = await names()
    expect(offered).toHaveLength(197)
    for (const out of ['probe-002', 'probe-003', 'probe-004', 'probe-201', 'probe-alpha']) expect(offered).not.toContain(out)
    expect(await catalog.call(target(), '/probe-002 hi')).toBeNull()
    expect(await catalog.call(target(), '/probe-201 hi')).toBeNull()
    expect(await catalog.call(target(), '/probe-001 hi')).toEqual({ name: 'probe-001', args: 'hi' })
    // Exactly what the next session start loads.
    expect(await sessionLoads()).toEqual(offered)
  }, 30_000)
})

describe("a new Scratch session's command target", () => {
  it('passes parsing as Scratch, with nothing made on disk', () => {
    expect(parseCommandTarget({ provider: 'claude', folder: SCRATCH })).toEqual({ provider: 'claude', folder: SCRATCH })
    expect(existsSync(scratchRoot())).toBe(false)
  })

  it('resolves to the scratch root, made if it is not there yet', async () => {
    expect(existsSync(scratchRoot())).toBe(false)
    expect(await resolveCommandTarget(db, { provider: 'claude', folder: SCRATCH })).toEqual({
      provider: 'claude',
      folder: join(root, 'scratch'),
      runId: null,
      heldElsewhere: false,
    })
    expect(existsSync(join(root, 'scratch'))).toBe(true)
    // Again, with the root there.
    expect((await resolveCommandTarget(db, { provider: 'codex', folder: SCRATCH })).folder).toBe(join(root, 'scratch'))
  })

  it('keeps an absolute folder as it is, and refuses an unknown provider or a relative folder', () => {
    expect(parseCommandTarget({ provider: 'gemini', folder })).toEqual({ provider: 'gemini', folder })
    expect(() => parseCommandTarget({ provider: 'gemma', folder: SCRATCH })).toThrow('Invalid command target')
    expect(() => parseCommandTarget({ provider: 'claude', folder: 'scratch-2026-12-04-a1b2c3' })).toThrow('Invalid command target')
    expect(existsSync(scratchRoot())).toBe(false)
  })
})

it('offers only live Copilot commands without reusing them or injecting skills', async () => {
  resolved = { ...resolved, provider: 'copilot' }
  const commands = vi.fn().mockResolvedValueOnce([{ name: 'compact', description: 'Summarize' }]).mockResolvedValue(null)
  adapters.copilot.commands = commands
  expect(rows(await catalog.list({ runId: 'run-1' }))).toEqual([['compact', 'copilot']])
  expect(rows(await catalog.list({ runId: 'run-1' }))).toEqual([])
  expect(commands.mock.calls).toEqual([['run-1'], ['run-1']])
  expect(refresh).not.toHaveBeenCalled()
})
