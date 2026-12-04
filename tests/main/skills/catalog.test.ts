// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import type { ClaudeAdapterOptions } from '../../../src/main/providers/claude/adapter'
import type { CodexAdapterOptions } from '../../../src/main/providers/codex/adapter'
import { FakeAdapter } from '../../../src/main/providers/fake'
import type { GeminiAdapterOptions } from '../../../src/main/providers/gemini/adapter'
import type { InjectSkills } from '../../../src/main/providers/types'
import { CommandCatalog, skillInjector, type ResolvedTarget } from '../../../src/main/skills/catalog'
import { openDb } from '../../../src/main/store/db'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { CODEX_COMMANDS, type CommandListing, type CommandTarget, type SlashCommand } from '../../../src/shared/commands'

let root: string
let home: string
let folder: string
let db: DatabaseSync
let adapters: { claude: FakeAdapter; codex: FakeAdapter; gemini: FakeAdapter }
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
  adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini') }
  resolved = { provider: 'claude', folder, runId: 'run-1', heldElsewhere: false }
  resolve = vi.fn(async () => resolved)
  catalog = new CommandCatalog({ db, adapters, resolve, home })
  // One skill only Codex reads natively.
  skill(join(home, '.codex/skills'), 'probe-alpha')
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  // Antigravity's clones are read-only.
  execFileSync('chmod', ['-R', 'u+w', root])
  rmSync(root, { recursive: true, force: true })
})

describe('CommandCatalog', () => {
  it('labels a live list by where each skill lives', async () => {
    adapters.claude.commands = async () => [
      { name: 'probe-alpha', description: 'Alpha, as Claude reports it' },
      { name: 'compact', description: 'Compact the conversation' },
    ]
    expect(await catalog.list({ runId: 'run-1' })).toEqual(
      listed([
        { name: 'probe-alpha', description: 'Alpha, as Claude reports it', source: 'codex' },
        { name: 'compact', description: 'Compact the conversation', source: 'builtin' },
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
    setSetting(db, 'commands.builtins.claude', JSON.stringify({ version: 2, commands: [{ name: 'tool:run', description: 'A plugin command' }], terminal: [] }))
    resolved = { provider: 'claude', folder, runId: null, heldElsewhere: false }
    expect(rows(await catalog.list({ provider: 'claude', folder }))).toEqual([['probe-alpha', 'codex']])
  })

  it('drops built-ins cached before the rule, which may hold a repo command (S6)', async () => {
    setSetting(db, 'commands.builtins.claude', JSON.stringify({ commands: [{ name: 'deploy', description: 'Deploy' }], terminal: ['config'] }))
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

  it('before an Antigravity session exists, lists only the skills its clone folder takes, and checks a message against them (R11)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    // 202 skills only Codex reads: Antigravity clones 200 at most, in discovery order.
    for (let i = 1; i < 202; i++) skill(join(home, '.codex/skills'), `probe-${String(i).padStart(3, '0')}`)
    resolved = { provider: 'gemini', folder, runId: null, heldElsewhere: false }
    const names = rows(await catalog.list({ provider: 'gemini', folder })).map(([n]) => n)
    expect(names).toHaveLength(200)
    expect(names).not.toContain('probe-201')
    expect(await catalog.call({ provider: 'gemini', folder }, '/probe-201 hi')).toBeNull()
    expect(await catalog.call({ provider: 'gemini', folder }, '/probe-001 hi')).toEqual({ name: 'probe-001', args: 'hi' })
  }, 30_000)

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
    expect(await catalog.call({ runId: 'run-1' }, '/Users/chad/notes.md is the file')).toBeNull()
    // Text that cannot be a command reads nothing: no slash first, or a first word that is a path.
    resolve.mockClear()
    expect(await catalog.call({ runId: 'run-1' }, 'compact it please')).toBeNull()
    expect(await catalog.call({ runId: 'run-1' }, '/Users/chad/notes.md is the file')).toBeNull()
    expect(await catalog.call({ runId: 'run-1' }, '/tmp/x')).toBeNull()
    expect(await catalog.call({ runId: 'run-1' }, '/ compact')).toBeNull()
    expect(resolve).not.toHaveBeenCalled()
    expect(await catalog.call({ runId: 'run-1' }, '/compact')).toEqual({ name: 'compact', args: '' })
    expect(resolve).toHaveBeenCalledTimes(1)
  })
})
