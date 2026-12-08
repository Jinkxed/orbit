// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CLAUDE_RUNNING_REFUSAL, claudeAppRunning, cliStep, importCoworkPlugins, moveCoworkTasks, readCoworkSetup } from '../../../src/main/cowork/setup'
import type { Ran } from '../../../src/main/shell'

const ORG = join('acct-1', 'org-1')

let root: string
let appData: string
let coworkOrg: string
let codeOrg: string
let claudeDir: string
let orbitHome: string
let env: NodeJS.ProcessEnv

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-cowork-setup-'))
  appData = join(root, 'Claude')
  coworkOrg = join(appData, 'local-agent-mode-sessions', ORG)
  codeOrg = join(appData, 'claude-code-sessions', ORG)
  claudeDir = join(root, 'dot-claude')
  orbitHome = join(root, 'orbit')
  env = {
    CLAUDE_COWORK_SESSIONS_DIR: join(appData, 'local-agent-mode-sessions'),
    CLAUDE_DESKTOP_SESSIONS_DIR: join(appData, 'claude-code-sessions'),
    CLAUDE_CONFIG_DIR: claudeDir,
  }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const write = (path: string, data: unknown): void => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data, null, 2))
}
const readJson = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>

const installed = (...ids: string[]) => ({ version: 2, plugins: Object.fromEntries(ids.map((id) => [id, [{ scope: 'user', version: '1.0.0' }]])) })

/** Cowork's plugins: one from GitHub, one uploaded (a local marketplace inside the Claude app's data). */
function seedCoworkPlugins(): string {
  const uploads = join(coworkOrg, 'cowork_plugins', 'marketplaces', 'local-desktop-app-uploads')
  write(join(uploads, '.claude-plugin', 'marketplace.json'), { name: 'local-desktop-app-uploads', plugins: [] })
  write(join(coworkOrg, 'cowork_plugins', 'installed_plugins.json'), installed('legal@knowledge-work-plugins', 'mine@local-desktop-app-uploads', 'productivity@knowledge-work-plugins'))
  write(join(coworkOrg, 'cowork_plugins', 'known_marketplaces.json'), {
    'knowledge-work-plugins': { source: { source: 'github', repo: 'anthropics/knowledge-work-plugins' }, installLocation: '/x' },
    'local-desktop-app-uploads': { source: { source: 'directory', path: uploads }, installLocation: uploads },
  })
  return uploads
}

/** A Cowork task as the app writes it, its SKILL.md written under the temp root. */
function coworkTask(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const filePath = join(root, 'Documents', 'Claude', 'Scheduled', id, 'SKILL.md')
  write(filePath, `---\nname: ${id}\ndescription: Does ${id}\n---\n\nDo the ${id} thing.\n`)
  return { id, cronExpression: '0 8 * * 1', enabled: true, filePath, createdAt: 1, lastRunAt: null, userSelectedFolders: [], migratedToRemote: false, ...over }
}

describe('readCoworkSetup', () => {
  it('is found: false, not an error, without a Cowork folder', async () => {
    expect(await readCoworkSetup(orbitHome, env)).toEqual({ found: false, plugins: [], tasks: [], errors: [] })
  })

  it('is found for an org that holds only agent sessions, and not for an empty agent folder', async () => {
    mkdirSync(join(coworkOrg, 'agent'), { recursive: true })
    expect((await readCoworkSetup(orbitHome, env)).found).toBe(false)
    writeFileSync(join(coworkOrg, 'agent', 'local_a1b2c3d4-0000-4000-8000-000000000001.json'), '{}')
    expect((await readCoworkSetup(orbitHome, env)).found).toBe(true)
  })

  it('lists plugins and tasks, each marked by whether Claude Code has it', async () => {
    seedCoworkPlugins()
    write(join(claudeDir, 'plugins', 'installed_plugins.json'), installed('productivity@knowledge-work-plugins'))
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest'), coworkTask('triage', { enabled: false, displayName: 'Inbox triage' })] })
    write(join(codeOrg, 'scheduled-tasks.json'), { scheduledTasks: [{ id: 'triage', cronExpression: '0 9 * * *', enabled: true }] })
    const setup = await readCoworkSetup(orbitHome, env)
    expect(setup.found).toBe(true)
    expect(setup.plugins).toEqual([
      { id: 'legal@knowledge-work-plugins', inClaudeCode: false },
      { id: 'mine@local-desktop-app-uploads', inClaudeCode: false },
      { id: 'productivity@knowledge-work-plugins', inClaudeCode: true },
    ])
    expect(setup.tasks).toEqual([
      { id: 'digest', inClaudeCode: false },
      { id: 'triage', inClaudeCode: true },
    ])
  })

  it('marks a task by the Claude Code tasks of its own account and org only, and lists an id two orgs share once', async () => {
    const otherCowork = join(appData, 'local-agent-mode-sessions', 'acct-2', 'org-2')
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest')] })
    write(join(otherCowork, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest'), coworkTask('other')] })
    write(join(appData, 'claude-code-sessions', 'acct-2', 'org-2', 'scheduled-tasks.json'), { scheduledTasks: [{ id: 'other', cronExpression: '0 9 * * *', enabled: true }] })
    expect((await readCoworkSetup(orbitHome, env)).tasks).toEqual([
      { id: 'digest', inClaudeCode: false },
      { id: 'other', inClaudeCode: true },
    ])
  })

  it("reads each org's files apart: a malformed file is an error for its part, and every other org is still listed", async () => {
    const other = join(appData, 'local-agent-mode-sessions', 'acct-2', 'org-2')
    write(join(coworkOrg, 'cowork_plugins', 'installed_plugins.json'), '{ not json')
    write(join(coworkOrg, 'scheduled-tasks.json'), '[]')
    write(join(other, 'cowork_plugins', 'installed_plugins.json'), installed('legal@knowledge-work-plugins'))
    write(join(other, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest')] })
    const setup = await readCoworkSetup(orbitHome, env)
    expect(setup.found).toBe(true)
    expect(setup.plugins).toEqual([{ id: 'legal@knowledge-work-plugins', inClaudeCode: false }])
    expect(setup.tasks).toEqual([{ id: 'digest', inClaudeCode: false }])
    expect(setup.errors).toEqual([`${ORG}: Cowork's installed_plugins.json is not valid JSON`, `${ORG}: Cowork's scheduled-tasks.json has no list of scheduled tasks`])
  })

  it("lists no plugins, with an error, when Claude Code's installed_plugins.json cannot be read", async () => {
    seedCoworkPlugins()
    write(join(claudeDir, 'plugins', 'installed_plugins.json'), 'nope')
    const setup = await readCoworkSetup(orbitHome, env)
    expect(setup.plugins).toEqual([])
    expect(setup.errors).toEqual(["Claude Code's installed_plugins.json is not valid JSON"])
  })

  it('counts a plugin as in Claude Code only when Claude Code installed it for the user, not for one project', async () => {
    seedCoworkPlugins()
    write(join(claudeDir, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {
        'legal@knowledge-work-plugins': [{ scope: 'project', projectPath: '/some/project', version: '1.0.0' }],
        'productivity@knowledge-work-plugins': [{ scope: 'local', projectPath: '/a' }, { scope: 'user', version: '1.0.0' }],
      },
    })
    expect((await readCoworkSetup(orbitHome, env)).plugins).toEqual([
      { id: 'legal@knowledge-work-plugins', inClaudeCode: false },
      { id: 'mine@local-desktop-app-uploads', inClaudeCode: false },
      { id: 'productivity@knowledge-work-plugins', inClaudeCode: true },
    ])
  })

  it('reports a moved task whose Cowork copy is still on as not moved yet, so its move can be finished', async () => {
    const skill = join(claudeDir, 'scheduled-tasks', 'digest', 'SKILL.md')
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest'), coworkTask('theirs')] })
    write(join(codeOrg, 'scheduled-tasks.json'), {
      scheduledTasks: [
        { id: 'digest', cronExpression: '0 8 * * 1', enabled: true, filePath: skill },
        { id: 'theirs', cronExpression: '0 8 * * 1', enabled: true, filePath: join(claudeDir, 'scheduled-tasks', 'theirs', 'SKILL.md') },
      ],
    })
    recordMove('digest')
    expect((await readCoworkSetup(orbitHome, env)).tasks).toEqual([
      { id: 'digest', inClaudeCode: false },
      // Not moved by Orbit: Claude Code's own task of that id, so it is simply there.
      { id: 'theirs', inClaudeCode: true },
    ])
  })
})

/**
 * Records that Orbit moved task `id` of `org`, as moveCoworkTasks does in Orbit's data root: pending, as a move that
 * stopped before its Cowork copy was turned off leaves it.
 */
function recordMove(id: string, org = ORG): void {
  const path = join(orbitHome, 'cowork-moves.json')
  const doc = existsSync(path) ? (readJson(path) as { moves: unknown[] }) : { moves: [] }
  write(path, { moves: [...doc.moves, { id, org, at: 1, pending: true }] })
}

describe('importCoworkPlugins', () => {
  /** A fake claude: records each argument list and answers with `answer(args)`. */
  function fakeClaude(answer: (args: string[]) => Ran = () => ({ code: 0, output: '{"outcome":"installed","message":"ok"}\n' })) {
    const calls: string[][] = []
    return { calls, runClaude: async (args: string[]) => (calls.push(args), answer(args)) }
  }

  it('adds missing marketplaces, copying a local one into Orbit, then installs missing plugins', async () => {
    const uploads = seedCoworkPlugins()
    write(join(claudeDir, 'plugins', 'installed_plugins.json'), installed('productivity@knowledge-work-plugins'))
    const claude = fakeClaude()
    const results = await importCoworkPlugins({ env, orbitHome, runClaude: claude.runClaude })
    const copy = join(orbitHome, 'cowork-marketplaces', 'local-desktop-app-uploads')
    expect(claude.calls).toEqual([
      ['plugin', 'marketplace', 'add', '--json', '--', 'anthropics/knowledge-work-plugins'],
      ['plugin', 'marketplace', 'add', '--json', '--', copy],
      ['plugin', 'install', 'legal@knowledge-work-plugins', '-s', 'user', '--json'],
      ['plugin', 'install', 'mine@local-desktop-app-uploads', '-s', 'user', '--json'],
    ])
    expect(readFileSync(join(copy, '.claude-plugin', 'marketplace.json'), 'utf8')).toBe(readFileSync(join(uploads, '.claude-plugin', 'marketplace.json'), 'utf8'))
    expect(results.map((r) => [r.id, r.outcome])).toEqual([
      ['knowledge-work-plugins', 'done'],
      ['local-desktop-app-uploads', 'done'],
      ['legal@knowledge-work-plugins', 'done'],
      ['mine@local-desktop-app-uploads', 'done'],
      ['productivity@knowledge-work-plugins', 'already'],
    ])
  })

  it('skips marketplaces Claude Code knows, and fails the plugins of one that could not be added', async () => {
    seedCoworkPlugins()
    write(join(claudeDir, 'plugins', 'known_marketplaces.json'), { 'knowledge-work-plugins': { source: { source: 'github', repo: 'anthropics/knowledge-work-plugins' } } })
    const claude = fakeClaude((args) =>
      args[2] === 'add' ? { code: 1, output: 'noise\n{"outcome":"failed","message":"Marketplace file not found"}\n' } : { code: 0, output: '{"outcome":"installed"}' },
    )
    const results = await importCoworkPlugins({ env, orbitHome, runClaude: claude.runClaude })
    expect(claude.calls.filter((c) => c[1] === 'marketplace')).toHaveLength(1)
    expect(results).toContainEqual({ id: 'local-desktop-app-uploads', outcome: 'failed', message: 'Marketplace file not found' })
    expect(results).toContainEqual({ id: 'mine@local-desktop-app-uploads', outcome: 'failed', message: 'Its marketplace local-desktop-app-uploads could not be added: Marketplace file not found' })
    expect(claude.calls.some((c) => c.includes('mine@local-desktop-app-uploads'))).toBe(false)
    expect(results.filter((r) => r.outcome === 'done').map((r) => r.id)).toEqual(['legal@knowledge-work-plugins', 'productivity@knowledge-work-plugins'])
  })

  it('maps CLI results: exit 1 fails with its message, already outcomes are already, the last plain line when no JSON', () => {
    expect(cliStep('p', { code: 1, output: '{"outcome":"failed","message":"No such plugin"}' })).toEqual({ id: 'p', outcome: 'failed', message: 'No such plugin' })
    expect(cliStep('p', { code: 0, output: '{"outcome":"already_installed","message":"p is installed"}' })).toEqual({ id: 'p', outcome: 'already', message: 'p is installed' })
    expect(cliStep('p', { code: 2, output: 'warning\nerror: bad flag\n' })).toEqual({ id: 'p', outcome: 'failed', message: 'error: bad flag' })
    expect(cliStep('p', { code: 3, output: 'error: no network\n{"outcome":"failed"}\n' })).toEqual({ id: 'p', outcome: 'failed', message: 'error: no network' })
    expect(cliStep('p', { code: null, output: 'Installing p' }, true)).toEqual({ id: 'p', outcome: 'failed', message: 'Stopped' })
    expect(cliStep('p', { code: 0, output: '{"outcome":"refused","message":"Blocked by policy"}' }).outcome).toBe('failed')
  })

  it('never accepts a command a marketplace declares: the refused plugin fails naming it, for Chad to install in Claude Code', async () => {
    seedCoworkPlugins()
    write(join(claudeDir, 'plugins', 'known_marketplaces.json'), {
      'knowledge-work-plugins': { source: { source: 'github', repo: 'anthropics/knowledge-work-plugins' } },
      'local-desktop-app-uploads': { source: { source: 'directory', path: '/x' } },
    })
    // The CLI without a terminal and without -y: it refuses and reports the command it would have run.
    const refused = JSON.stringify({
      command: 'install',
      outcome: 'failed',
      plugin: 'legal@knowledge-work-plugins',
      message: 'This plugin runs a command to install. Pass -y to accept it.',
      shownCommand: { kind: 'command_source', pluginId: 'legal@knowledge-work-plugins', command: 'npx legal-setup --global', sha256: 'ab12' },
    })
    const claude = fakeClaude((args) => (args.includes('legal@knowledge-work-plugins') ? { code: 1, output: `${refused}\n` } : { code: 0, output: '{"outcome":"installed"}' }))
    const results = await importCoworkPlugins({ env, orbitHome, runClaude: claude.runClaude })
    expect(claude.calls.every((c) => !c.includes('-y') && !c.includes('--yes') && !c.includes('--accept-command'))).toBe(true)
    expect(results).toContainEqual({
      id: 'legal@knowledge-work-plugins',
      outcome: 'failed',
      message: 'Installing it runs npx legal-setup --global. To allow that, install it in Claude Code with /plugin install legal@knowledge-work-plugins',
    })
    expect(results).toContainEqual({ id: 'mine@local-desktop-app-uploads', outcome: 'done', message: 'Done' })
  })

  it('reports a claude a signal ended, not by Stop, with its output; Stopped only when the run was stopped', async () => {
    expect(cliStep('p', { code: null, output: 'Installing p\nSegmentation fault\n' })).toEqual({ id: 'p', outcome: 'failed', message: 'Segmentation fault' })
    expect(cliStep('p', { code: null, output: '' })).toEqual({ id: 'p', outcome: 'failed', message: 'claude ended without an exit code' })
    seedCoworkPlugins()
    write(join(claudeDir, 'plugins', 'known_marketplaces.json'), {
      'knowledge-work-plugins': { source: { source: 'github', repo: 'anthropics/knowledge-work-plugins' } },
      'local-desktop-app-uploads': { source: { source: 'directory', path: '/x' } },
    })
    const stop = new AbortController()
    const crashed = await importCoworkPlugins({ env, orbitHome, runClaude: async () => ({ code: null, output: 'Killed: 9\n' }), stop: stop.signal })
    expect(crashed.map((r) => r.message)).toEqual(['Killed: 9', 'Killed: 9', 'Killed: 9'])
    stop.abort()
    const stopped = await importCoworkPlugins({ env, orbitHome, runClaude: async () => ({ code: null, output: '' }), stop: stop.signal })
    expect(stopped.map((r) => r.message)).toEqual(['Stopped', 'Stopped', 'Stopped'])
  })

  it("puts '--' before every source, so one starting with '-' is never read as an option", async () => {
    write(join(coworkOrg, 'cowork_plugins', 'installed_plugins.json'), installed('a@dash'))
    write(join(coworkOrg, 'cowork_plugins', 'known_marketplaces.json'), { dash: { source: { source: 'github', repo: '--scope=project' } } })
    const claude = fakeClaude()
    await importCoworkPlugins({ env, orbitHome, runClaude: claude.runClaude })
    expect(claude.calls[0]).toEqual(['plugin', 'marketplace', 'add', '--json', '--', '--scope=project'])
  })

  it('adds git, URL, file and outside-the-app folder sources as they are, and refuses an unsafe name for a copied folder', async () => {
    const outside = join(root, 'my-marketplace')
    const uploads = join(coworkOrg, 'cowork_plugins', 'marketplaces', 'up')
    write(join(uploads, '.claude-plugin', 'marketplace.json'), { name: 'up', plugins: [] })
    write(join(coworkOrg, 'cowork_plugins', 'installed_plugins.json'), installed('a@git-m', 'b@url-m', 'c@file-m', 'd@dir-m', 'e@..'))
    write(join(coworkOrg, 'cowork_plugins', 'known_marketplaces.json'), {
      'git-m': { source: { source: 'git', url: 'https://example.com/m.git' } },
      'url-m': { source: { source: 'url', url: 'https://example.com/marketplace.json' } },
      'file-m': { source: { source: 'file', path: '/tmp/m/marketplace.json' } },
      'dir-m': { source: { source: 'directory', path: outside } },
      '..': { source: { source: 'directory', path: uploads } },
    })
    const claude = fakeClaude()
    const results = await importCoworkPlugins({ env, orbitHome, runClaude: claude.runClaude })
    expect(claude.calls.filter((c) => c[2] === 'add').map((c) => c.at(-1))).toEqual([
      'https://example.com/m.git',
      'https://example.com/marketplace.json',
      '/tmp/m/marketplace.json',
      outside,
    ])
    expect(results).toContainEqual({ id: '..', outcome: 'failed', message: 'Marketplace name ".." cannot be a folder name' })
    expect(results).toContainEqual({ id: 'e@..', outcome: 'failed', message: 'Its marketplace .. could not be added: Marketplace name ".." cannot be a folder name' })
    expect(existsSync(join(orbitHome, 'cowork-marketplaces'))).toBe(false)
  })

  it('installs a plugin Claude Code has only for one project, for the user', async () => {
    seedCoworkPlugins()
    write(join(claudeDir, 'plugins', 'known_marketplaces.json'), {
      'knowledge-work-plugins': { source: { source: 'github', repo: 'anthropics/knowledge-work-plugins' } },
      'local-desktop-app-uploads': { source: { source: 'directory', path: '/x' } },
    })
    write(join(claudeDir, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: { 'legal@knowledge-work-plugins': [{ scope: 'project', projectPath: '/p' }], 'mine@local-desktop-app-uploads': [{ scope: 'user' }], 'productivity@knowledge-work-plugins': [{ scope: 'user' }] },
    })
    const claude = fakeClaude()
    await importCoworkPlugins({ env, orbitHome, runClaude: claude.runClaude })
    expect(claude.calls).toEqual([['plugin', 'install', 'legal@knowledge-work-plugins', '-s', 'user', '--json']])
  })

  it("refreshes Orbit's copy of a local marketplace Claude Code knows, then updates it, so plugins uploaded later install", async () => {
    const uploads = seedCoworkPlugins()
    const copy = join(orbitHome, 'cowork-marketplaces', 'local-desktop-app-uploads')
    write(join(copy, '.claude-plugin', 'marketplace.json'), { name: 'local-desktop-app-uploads', plugins: [], stale: true })
    write(join(copy, 'removed-since.txt'), 'old')
    write(join(uploads, '.claude-plugin', 'marketplace.json'), { name: 'local-desktop-app-uploads', plugins: [{ name: 'mine' }] })
    write(join(claudeDir, 'plugins', 'known_marketplaces.json'), {
      'knowledge-work-plugins': { source: { source: 'github', repo: 'anthropics/knowledge-work-plugins' } },
      'local-desktop-app-uploads': { source: { source: 'directory', path: copy } },
    })
    write(join(claudeDir, 'plugins', 'installed_plugins.json'), installed('legal@knowledge-work-plugins', 'productivity@knowledge-work-plugins'))
    const claude = fakeClaude()
    const results = await importCoworkPlugins({ env, orbitHome, runClaude: claude.runClaude })
    expect(claude.calls).toEqual([
      ['plugin', 'marketplace', 'update', '--json', '--', 'local-desktop-app-uploads'],
      ['plugin', 'install', 'mine@local-desktop-app-uploads', '-s', 'user', '--json'],
    ])
    expect(readFileSync(join(copy, '.claude-plugin', 'marketplace.json'), 'utf8')).toBe(readFileSync(join(uploads, '.claude-plugin', 'marketplace.json'), 'utf8'))
    expect(existsSync(join(copy, 'removed-since.txt'))).toBe(false)
    expect(results.map((r) => [r.id, r.outcome])).toContainEqual(['mine@local-desktop-app-uploads', 'done'])
  })

  it("never refreshes or updates a local marketplace Orbit did not copy", async () => {
    seedCoworkPlugins()
    write(join(claudeDir, 'plugins', 'known_marketplaces.json'), {
      'knowledge-work-plugins': { source: { source: 'github', repo: 'anthropics/knowledge-work-plugins' } },
      'local-desktop-app-uploads': { source: { source: 'directory', path: join(root, 'their-own') } },
    })
    write(join(claudeDir, 'plugins', 'installed_plugins.json'), installed('legal@knowledge-work-plugins', 'productivity@knowledge-work-plugins'))
    const claude = fakeClaude()
    await importCoworkPlugins({ env, orbitHome, runClaude: claude.runClaude })
    expect(claude.calls).toEqual([['plugin', 'install', 'mine@local-desktop-app-uploads', '-s', 'user', '--json']])
    expect(existsSync(join(orbitHome, 'cowork-marketplaces'))).toBe(false)
  })

  /** Orbit's copy of the uploads marketplace, which Claude Code knows, with `mine` still to install. */
  function seedKnownCopy(): { uploads: string; copy: string; before: string } {
    const uploads = seedCoworkPlugins()
    const copy = join(orbitHome, 'cowork-marketplaces', 'local-desktop-app-uploads')
    write(join(copy, '.claude-plugin', 'marketplace.json'), { name: 'local-desktop-app-uploads', plugins: [{ name: 'mine' }] })
    write(join(claudeDir, 'plugins', 'known_marketplaces.json'), {
      'knowledge-work-plugins': { source: { source: 'github', repo: 'anthropics/knowledge-work-plugins' } },
      'local-desktop-app-uploads': { source: { source: 'directory', path: copy } },
    })
    write(join(claudeDir, 'plugins', 'installed_plugins.json'), installed('legal@knowledge-work-plugins', 'productivity@knowledge-work-plugins'))
    return { uploads, copy, before: readFileSync(join(copy, '.claude-plugin', 'marketplace.json'), 'utf8') }
  }

  it("keeps Orbit's copy, with no refresh and no error, when the Claude app's folder for it is gone", async () => {
    const { uploads, copy, before } = seedKnownCopy()
    rmSync(uploads, { recursive: true })
    const claude = fakeClaude()
    const results = await importCoworkPlugins({ env, orbitHome, runClaude: claude.runClaude })
    expect(readFileSync(join(copy, '.claude-plugin', 'marketplace.json'), 'utf8')).toBe(before)
    expect(claude.calls).toEqual([['plugin', 'install', 'mine@local-desktop-app-uploads', '-s', 'user', '--json']])
    expect(results.filter((r) => r.outcome === 'failed')).toEqual([])
  })

  it("puts back Orbit's copy a cut-short swap left aside, even when the Claude app's folder is gone since", async () => {
    const { uploads, copy, before } = seedKnownCopy()
    // Orbit quit between setting the old copy aside and moving the new one in; the app then removed its own folder.
    renameSync(copy, `${copy}~old`)
    rmSync(uploads, { recursive: true })
    const claude = fakeClaude()
    await importCoworkPlugins({ env, orbitHome, runClaude: claude.runClaude })
    expect(readFileSync(join(copy, '.claude-plugin', 'marketplace.json'), 'utf8')).toBe(before)
    expect(existsSync(`${copy}~old`)).toBe(false)
  })

  it("restores Orbit's copy whole when refreshing it fails partway, and fails only that marketplace", async () => {
    const { uploads, copy, before } = seedKnownCopy()
    const locked = join(uploads, 'plugins', 'locked')
    write(join(locked, 'plugin.json'), '{}')
    chmodSync(locked, 0o000)
    try {
      const claude = fakeClaude()
      const results = await importCoworkPlugins({ env, orbitHome, runClaude: claude.runClaude })
      expect(readFileSync(join(copy, '.claude-plugin', 'marketplace.json'), 'utf8')).toBe(before)
      expect(existsSync(join(copy, 'plugins'))).toBe(false)
      expect(results).toContainEqual(expect.objectContaining({ id: 'local-desktop-app-uploads', outcome: 'failed' }))
      expect(claude.calls.some((c) => c[2] === 'update')).toBe(false)
      // Nothing is left beside the copy: no staging or set-aside folder.
      expect(readdirSync(join(orbitHome, 'cowork-marketplaces'))).toEqual(['local-desktop-app-uploads'])
    } finally {
      chmodSync(locked, 0o755)
    }
  })

  it('reports an org whose plugin files cannot be read as failed, and still imports every other org', async () => {
    const other = join(appData, 'local-agent-mode-sessions', 'acct-2', 'org-2')
    write(join(coworkOrg, 'cowork_plugins', 'installed_plugins.json'), '{ not json')
    write(join(other, 'cowork_plugins', 'installed_plugins.json'), installed('legal@knowledge-work-plugins'))
    write(join(other, 'cowork_plugins', 'known_marketplaces.json'), { 'knowledge-work-plugins': { source: { source: 'github', repo: 'anthropics/knowledge-work-plugins' } } })
    const claude = fakeClaude()
    const results = await importCoworkPlugins({ env, orbitHome, runClaude: claude.runClaude })
    expect(claude.calls).toEqual([
      ['plugin', 'marketplace', 'add', '--json', '--', 'anthropics/knowledge-work-plugins'],
      ['plugin', 'install', 'legal@knowledge-work-plugins', '-s', 'user', '--json'],
    ])
    expect(results).toContainEqual({ id: ORG, outcome: 'failed', message: "Cowork's installed_plugins.json is not valid JSON" })
    expect(results).toContainEqual(expect.objectContaining({ id: 'legal@knowledge-work-plugins', outcome: 'done' }))
  })
})

describe('moveCoworkTasks', () => {
  const NOW = 1_800_000_000_000
  let scratchMade = 0
  beforeEach(() => {
    scratchMade = 0
  })
  const move = (running = false, scratch = join(root, 'scratch-1')) =>
    moveCoworkTasks({
      env,
      orbitHome,
      claudeRunning: async () => running,
      newScratchFolder: () => (scratchMade++, mkdirSync(scratch, { recursive: true }), scratch),
      now: () => NOW,
    })
  const skillAt = (id: string) => join(claudeDir, 'scheduled-tasks', id, 'SKILL.md')
  const enabledOf = (path: string) => (readJson(path)['scheduledTasks'] as { id: string; enabled: boolean }[]).map((t) => [t.id, t.enabled])
  /** Runs `body` with `dir` read-only (writes in it fail), restoring it after. */
  async function readOnly<T>(dir: string, body: () => Promise<T>): Promise<T> {
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o555)
    try {
      return await body()
    } finally {
      chmodSync(dir, 0o755)
    }
  }

  it('refuses while the Claude app runs, writing nothing', async () => {
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest')] })
    await expect(move(true)).rejects.toThrow(CLAUDE_RUNNING_REFUSAL)
    expect(existsSync(join(codeOrg, 'scheduled-tasks.json'))).toBe(false)
  })

  it('moves new tasks, keeping every other entry and field, and turns the Cowork copies off', async () => {
    const folder = join(root, 'project')
    mkdirSync(folder)
    const existing = { id: 'kept', displayName: 'Kept', cronExpression: '0 9 * * *', enabled: true, filePath: '/elsewhere/SKILL.md', unknownField: { nested: [1, 2] } }
    write(join(codeOrg, 'scheduled-tasks.json'), { scheduledTasks: [existing], recordedSkips: { kept: [{ at: 5 }] }, sundayAliasBoundaryStamped: true })
    const digest = coworkTask('digest', { userSelectedFolders: [join(root, 'missing'), folder] })
    const triage = coworkTask('triage', { enabled: false })
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [digest, triage], dayFieldsOrBoundaryStamped: true })

    const results = await move()
    expect(results.map((r) => [r.id, r.outcome])).toEqual([['digest', 'done'], ['triage', 'done']])

    const code = readJson(join(codeOrg, 'scheduled-tasks.json'))
    expect(code['recordedSkips']).toEqual({ kept: [{ at: 5 }] })
    expect(code['sundayAliasBoundaryStamped']).toBe(true)
    const skill = (id: string) => join(claudeDir, 'scheduled-tasks', id, 'SKILL.md')
    expect(code['scheduledTasks']).toEqual([
      existing,
      { id: 'digest', cronExpression: '0 8 * * 1', enabled: true, filePath: skill('digest'), createdAt: NOW, cwd: folder, permissionMode: 'auto' },
      { id: 'triage', cronExpression: '0 8 * * 1', enabled: false, filePath: skill('triage'), createdAt: NOW, cwd: join(root, 'scratch-1'), permissionMode: 'auto' },
    ])
    expect(readFileSync(skill('digest'), 'utf8')).toBe(readFileSync(digest['filePath'] as string, 'utf8'))

    const cowork = readJson(join(coworkOrg, 'scheduled-tasks.json'))
    expect(cowork['dayFieldsOrBoundaryStamped']).toBe(true)
    expect(cowork['scheduledTasks']).toEqual([{ ...digest, enabled: false }, { ...triage, enabled: false }])
  })

  it('skips tasks Claude Code already has, and moves nothing twice', async () => {
    write(join(codeOrg, 'scheduled-tasks.json'), { scheduledTasks: [{ id: 'digest', cronExpression: '0 1 * * *', enabled: true, filePath: '/theirs/SKILL.md' }] })
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest'), coworkTask('new-one')] })
    expect((await move()).map((r) => [r.id, r.outcome])).toEqual([['digest', 'already'], ['new-one', 'done']])
    // Claude Code's own `digest` is not ours, so its Cowork copy stays as it was.
    expect((readJson(join(coworkOrg, 'scheduled-tasks.json'))['scheduledTasks'] as { enabled: boolean }[]).map((t) => t.enabled)).toEqual([true, false])
    expect((await move()).map((r) => r.outcome)).toEqual(['already', 'already'])
    expect((readJson(join(codeOrg, 'scheduled-tasks.json'))['scheduledTasks'] as unknown[]).length).toBe(2)
  })

  it('finishes a move Orbit recorded that stopped before the Cowork copy was turned off', async () => {
    const digest = coworkTask('digest')
    write(join(codeOrg, 'scheduled-tasks.json'), { scheduledTasks: [{ id: 'digest', enabled: true, filePath: skillAt('digest') }] })
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [digest] })
    recordMove('digest')
    expect(await move()).toEqual([{ id: 'digest', outcome: 'done', message: 'Move finished: its Cowork copy is off' }])
    expect(readJson(join(coworkOrg, 'scheduled-tasks.json'))['scheduledTasks']).toEqual([{ ...digest, enabled: false }])
  })

  it('never turns off a Cowork task for a Claude Code task of its id that Orbit did not move, even at the same SKILL.md path', async () => {
    write(join(codeOrg, 'scheduled-tasks.json'), { scheduledTasks: [{ id: 'digest', cronExpression: '0 8 * * 1', enabled: true, filePath: skillAt('digest') }] })
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest')] })
    // A move recorded for another org is not this one's.
    recordMove('digest', join('acct-9', 'org-9'))
    expect((await move()).map((r) => [r.id, r.outcome])).toEqual([['digest', 'already']])
    expect(enabledOf(join(coworkOrg, 'scheduled-tasks.json'))).toEqual([['digest', true]])
  })

  it('records each task it moves in cowork-moves.json, by id and org', async () => {
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest')] })
    await move()
    expect(readJson(join(orbitHome, 'cowork-moves.json'))).toEqual({ moves: [{ id: 'digest', org: ORG, at: NOW }] })
  })

  it('never treats a finished move as unfinished: a user who later turned the Cowork copy back on keeps it', async () => {
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest')] })
    await move()
    // The user turns Claude Code's copy off and the Cowork copy back on.
    const code = readJson(join(codeOrg, 'scheduled-tasks.json')) as { scheduledTasks: Record<string, unknown>[] }
    write(join(codeOrg, 'scheduled-tasks.json'), { scheduledTasks: code.scheduledTasks.map((t) => ({ ...t, enabled: false })) })
    const cowork = readJson(join(coworkOrg, 'scheduled-tasks.json')) as { scheduledTasks: Record<string, unknown>[] }
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: cowork.scheduledTasks.map((t) => ({ ...t, enabled: true })) })
    expect((await readCoworkSetup(orbitHome, env)).tasks).toEqual([{ id: 'digest', inClaudeCode: true }])
    expect((await move()).map((r) => [r.id, r.outcome])).toEqual([['digest', 'already']])
    expect(enabledOf(join(coworkOrg, 'scheduled-tasks.json'))).toEqual([['digest', true]])
  })

  it('records a move as pending until its Cowork copy is off, and clears it once a retry turns it off', async () => {
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest')] })
    await readOnly(coworkOrg, () => move())
    expect(readJson(join(orbitHome, 'cowork-moves.json'))).toEqual({ moves: [{ id: 'digest', org: ORG, at: NOW, pending: true }] })
    await move()
    expect(readJson(join(orbitHome, 'cowork-moves.json'))).toEqual({ moves: [{ id: 'digest', org: ORG, at: NOW }] })
  })

  it('when only turning the Cowork copy off fails, says the task runs in both until the move is finished, and a retry finishes it', async () => {
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest')] })
    const results = await readOnly(coworkOrg, () => move())
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ id: 'digest', outcome: 'failed' })
    expect(results[0]!.message).toMatch(/^In Claude Code now, but its Cowork copy could not be turned off \(.+\), so it runs in both until the move is finished: move scheduled tasks again$/)
    expect(enabledOf(join(codeOrg, 'scheduled-tasks.json'))).toEqual([['digest', true]])
    expect(enabledOf(join(coworkOrg, 'scheduled-tasks.json'))).toEqual([['digest', true]])
    // Listed as not moved, so the Move button shows; the retry turns the Cowork copy off.
    expect((await readCoworkSetup(orbitHome, env)).tasks).toEqual([{ id: 'digest', inClaudeCode: false }])
    expect(await move()).toEqual([{ id: 'digest', outcome: 'done', message: 'Move finished: its Cowork copy is off' }])
    expect(enabledOf(join(coworkOrg, 'scheduled-tasks.json'))).toEqual([['digest', false]])
    expect((await readCoworkSetup(orbitHome, env)).tasks).toEqual([{ id: 'digest', inClaudeCode: true }])
  })

  it("reports tasks failed, not moved, when Claude Code's tasks file cannot be written, and removes the Scratch folder it made", async () => {
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest')] })
    const results = await readOnly(codeOrg, () => move())
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ id: 'digest', outcome: 'failed' })
    expect(results[0]!.message).not.toMatch(/Moved/)
    expect(scratchMade).toBe(1)
    expect(existsSync(join(root, 'scratch-1'))).toBe(false)
    expect(enabledOf(join(coworkOrg, 'scheduled-tasks.json'))).toEqual([['digest', true]])
    const moves = join(orbitHome, 'cowork-moves.json')
    expect(existsSync(moves) ? readJson(moves) : { moves: [] }).toEqual({ moves: [] })
  })

  it('makes no Scratch folder for a task whose SKILL.md cannot be written', async () => {
    write(join(claudeDir, 'scheduled-tasks'), 'a file where the folder goes')
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest')] })
    expect(await move()).toEqual([expect.objectContaining({ id: 'digest', outcome: 'failed' })])
    expect(scratchMade).toBe(0)
    expect(existsSync(join(root, 'scratch-1'))).toBe(false)
  })

  it('refuses a task id that is not a safe folder name, writing nothing for it', async () => {
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('ok'), { ...coworkTask('ok2'), id: '../escape' }] })
    expect(await move()).toEqual([expect.objectContaining({ id: 'ok', outcome: 'done' }), { id: '../escape', outcome: 'failed', message: 'Task id "../escape" cannot be a folder name' }])
    expect(existsSync(join(claudeDir, 'escape'))).toBe(false)
    expect(enabledOf(join(codeOrg, 'scheduled-tasks.json'))).toEqual([['ok', true]])
  })

  it('refuses a task when Claude Code has a different task file at its SKILL.md path', async () => {
    write(skillAt('digest'), "someone else's task")
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest')] })
    expect(await move()).toEqual([{ id: 'digest', outcome: 'failed', message: `Claude Code already has a different task file at ${skillAt('digest')}` }])
    expect(readFileSync(skillAt('digest'), 'utf8')).toBe("someone else's task")
    expect(enabledOf(join(coworkOrg, 'scheduled-tasks.json'))).toEqual([['digest', true]])
  })

  it("names the moved entry from its SKILL.md's front matter when Cowork gives no display name", async () => {
    const task = coworkTask('weekly-digest')
    write(task['filePath'] as string, '---\nname: Weekly podcast digest\ndescription: Sums up the week\n---\n\nDo it.\n')
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [task] })
    await move()
    expect((readJson(join(codeOrg, 'scheduled-tasks.json'))['scheduledTasks'] as Record<string, unknown>[])[0]).toMatchObject({ id: 'weekly-digest', displayName: 'Weekly podcast digest' })
  })

  it('fails one task whose SKILL.md is missing and still moves the rest', async () => {
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('gone', { filePath: join(root, 'nowhere', 'SKILL.md') }), coworkTask('ok')] })
    const results = await move()
    expect(results[0]).toMatchObject({ id: 'gone', outcome: 'failed' })
    expect(results[0]!.message).toContain('SKILL.md is missing')
    expect(results[1]).toMatchObject({ id: 'ok', outcome: 'done' })
    expect((readJson(join(coworkOrg, 'scheduled-tasks.json'))['scheduledTasks'] as { enabled: boolean }[]).map((t) => t.enabled)).toEqual([true, false])
  })

  it('fails an org whose files cannot be read, writing nothing for it, and still moves every other org', async () => {
    const cowork = (org: string) => join(appData, 'local-agent-mode-sessions', org)
    // Org 1: Claude Code's tasks file is not JSON. Org 2: a Cowork task has no id. Orgs 0 and 3 are fine.
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('digest')] })
    write(join(codeOrg, 'scheduled-tasks.json'), 'nope')
    write(join(cowork(join('acct-2', 'org-2')), 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('fine'), { cronExpression: '0 8 * * 1', enabled: true }] })
    write(join(cowork(join('acct-0', 'org-0')), 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('first')] })
    write(join(cowork(join('acct-3', 'org-3')), 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('last')] })
    const results = await move()
    expect(results).toHaveLength(4)
    expect(results).toContainEqual({ id: ORG, outcome: 'failed', message: "Claude Code's scheduled-tasks.json is not valid JSON" })
    expect(results).toContainEqual({ id: join('acct-2', 'org-2'), outcome: 'failed', message: "a task in Cowork's scheduled-tasks.json has no id" })
    expect(results).toContainEqual(expect.objectContaining({ id: 'first', outcome: 'done' }))
    expect(results).toContainEqual(expect.objectContaining({ id: 'last', outcome: 'done' }))
    expect(existsSync(join(claudeDir, 'scheduled-tasks', 'digest'))).toBe(false)
    expect(existsSync(join(claudeDir, 'scheduled-tasks', 'fine'))).toBe(false)
    expect(readFileSync(join(codeOrg, 'scheduled-tasks.json'), 'utf8')).toBe('nope')
    const codeIds = (org: string) => (readJson(join(appData, 'claude-code-sessions', org, 'scheduled-tasks.json'))['scheduledTasks'] as { id: string }[]).map((t) => t.id)
    expect(codeIds(join('acct-0', 'org-0'))).toEqual(['first'])
    expect(codeIds(join('acct-3', 'org-3'))).toEqual(['last'])
  })

  it('skips a task with no schedule, never writing it to Claude Code', async () => {
    write(join(coworkOrg, 'scheduled-tasks.json'), { scheduledTasks: [coworkTask('adhoc', { cronExpression: undefined }), coworkTask('weekly')] })
    const results = await move()
    expect(results).toEqual([
      { id: 'adhoc', outcome: 'failed', message: 'It has no schedule' },
      expect.objectContaining({ id: 'weekly', outcome: 'done' }),
    ])
    expect((readJson(join(codeOrg, 'scheduled-tasks.json'))['scheduledTasks'] as { id: string }[]).map((t) => t.id)).toEqual(['weekly'])
    expect(existsSync(join(claudeDir, 'scheduled-tasks', 'adhoc'))).toBe(false)
    // Its Cowork copy stays as it was.
    expect((readJson(join(coworkOrg, 'scheduled-tasks.json'))['scheduledTasks'] as { id: string; enabled: boolean }[]).map((t) => [t.id, t.enabled])).toEqual([
      ['adhoc', true],
      ['weekly', false],
    ])
  })
})

describe('claudeAppRunning', () => {
  const lines = (...l: string[]) => async () => `${l.join('\n')}\n`

  it("matches only the Claude app's own executable among ps's lines", async () => {
    const helper = '/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper'
    const codeApp = '/Users/me/Library/Application Support/Claude/claude-code/2.1.335/b86f1352acdc/claude.app/Contents/MacOS/claude'
    const elsewhere = '/Users/me/Documents/Claude/Claude.app.backup/Contents/MacOS/Claude-run'
    expect(await claudeAppRunning(lines('/sbin/launchd', helper, codeApp, elsewhere, '/Users/me/.local/bin/claude'))).toBe(false)
    expect(await claudeAppRunning(lines('/sbin/launchd', helper, '/Applications/Claude.app/Contents/MacOS/Claude'))).toBe(true)
    expect(await claudeAppRunning(lines('  /Users/me/Applications/Claude.app/Contents/MacOS/Claude  '))).toBe(true)
  })

  it('throws when ps cannot be read', async () => {
    await expect(claudeAppRunning(async () => null)).rejects.toThrow('Could not tell whether the Claude app is running')
  })
})
