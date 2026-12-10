import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildClaudeArgs } from '../../../src/main/providers/claude/args'
import { ARTIFACT_TOOLS_VAR, claudeChildEnv, claudeSessionEnv, INHERITED_SESSION_VARS } from '../../../src/main/providers/claude/binary'
import type { RunConfig } from '../../../src/main/providers/types'
import { CALL_LIMIT_S, sessionToolsServer } from '../../../src/main/sessionTools/launch'
import { useTempOrbitHome } from '../../processes'

useTempOrbitHome()

const cfg = (over: Partial<RunConfig> = {}): RunConfig => ({
  runId: 'run-1',
  folder: '/tmp/orbit-test-folder',
  model: 'claude-opus-4-7',
  permissionProfile: 'auto',
  nativeRef: 'sess-1',
  ...over,
})

describe('buildClaudeArgs tools', () => {
  it.each([false, true])('tools none adds --tools "", safe mode, strict MCP and manual permissions (resume %s)', (resume) => {
    const args = buildClaudeArgs(cfg({ tools: 'none', permissionProfile: 'full' }), { resume }, {})
    const i = args.indexOf('--tools')
    expect(i).toBeGreaterThan(-1)
    expect(args[i + 1]).toBe('')
    expect(args).toContain('--safe-mode')
    expect(args).toContain('--strict-mcp-config')
    expect(args).not.toContain('--mcp-config')
    expect(args).not.toContain('--bare')
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('manual')
  })

  it('leaves the tools flag off by default', () => {
    expect(buildClaudeArgs(cfg(), { resume: false }, {})).not.toContain('--tools')
  })
})

describe('buildClaudeArgs chrome', () => {
  it.each([false, true])('--chrome when the run has Chrome, --no-chrome when it does not (resume %s)', (resume) => {
    const on = buildClaudeArgs(cfg({ chrome: true }), { resume }, {})
    expect(on).toContain('--chrome')
    expect(on).not.toContain('--no-chrome')
    const off = buildClaudeArgs(cfg({ chrome: false }), { resume }, {})
    expect(off).toContain('--no-chrome')
    expect(off).not.toContain('--chrome')
  })

  it("no flag when the run leaves Chrome to Claude Code's own default", () => {
    const args = buildClaudeArgs(cfg(), { resume: false }, {})
    expect(args).not.toContain('--chrome')
    expect(args).not.toContain('--no-chrome')
  })

  it.each([true, undefined])('a tool-less run always starts with --no-chrome (chrome %s)', (chrome) => {
    const args = buildClaudeArgs(cfg({ tools: 'none', ...(chrome === undefined ? {} : { chrome }) }), { resume: false }, {})
    expect(args).toContain('--no-chrome')
    expect(args).not.toContain('--chrome')
  })
})

describe('buildClaudeArgs thinking', () => {
  it.each([false, true])('a headless child returns its thinking summarized, so the thread can show its headline (resume %s)', (resume) => {
    const args = buildClaudeArgs(cfg(), { resume }, {})
    expect(args[args.indexOf('--thinking-display') + 1]).toBe('summarized')
  })
})

describe('buildClaudeArgs fork', () => {
  const ORIGINAL = 'aaaaaaaa-0000-4000-8000-000000000001'

  it('a new session forked from another resumes the original into a fork under the new session id', () => {
    const args = buildClaudeArgs(cfg({ forkFrom: ORIGINAL }), { resume: false }, {})
    expect(args.slice(-5)).toEqual(['--resume', ORIGINAL, '--fork-session', '--session-id', 'sess-1'])
    expect(args.filter((a) => a === '--session-id')).toHaveLength(1)
  })

  it('resuming a forked session later resumes the fork itself, never the original', () => {
    const args = buildClaudeArgs(cfg({ forkFrom: ORIGINAL }), { resume: true }, {})
    expect(args.slice(-2)).toEqual(['--resume', 'sess-1'])
    expect(args).not.toContain('--fork-session')
    expect(args).not.toContain(ORIGINAL)
  })

  it('refuses a fork source that is not a plain session id, and a fork of itself', () => {
    expect(() => buildClaudeArgs(cfg({ forkFrom: '../escape' }), { resume: false }, {})).toThrow(/fork/)
    expect(() => buildClaudeArgs(cfg({ forkFrom: 'sess-1' }), { resume: false }, {})).toThrow(/fork/)
    expect(() => buildClaudeArgs(cfg({ forkFrom: '-sess-0' }), { resume: false }, {})).toThrow(/fork/)
  })

  it('forks from any plain session id, UUID or not', () => {
    expect(buildClaudeArgs(cfg({ forkFrom: 'sess-0' }), { resume: false }, {}).slice(-5)).toEqual(['--resume', 'sess-0', '--fork-session', '--session-id', 'sess-1'])
  })
})

describe('buildClaudeArgs values', () => {
  it("refuses a model, effort or session id starting with '-': each is an argv value, never a flag", () => {
    for (const [over, reason] of [
      [{ model: '--dangerously-skip-permissions' }, /starts with "-"/],
      [{ effort: '-x' }, /starts with "-"/],
      [{ nativeRef: '-sess' }, /not a session id/],
    ] as const) {
      for (const resume of [false, true]) expect(() => buildClaudeArgs(cfg(over), { resume }, {}), JSON.stringify(over)).toThrow(reason)
    }
  })
})


describe('buildClaudeArgs skills folder', () => {
  const DIR = '/abs/skills/claude/k'

  it.each([false, true])('adds --add-dir for a run with a skills folder, before the session flags (resume %s)', (resume) => {
    const args = buildClaudeArgs(cfg(), { resume, skillsDir: DIR }, {})
    const i = args.indexOf('--add-dir')
    expect(args.slice(i, i + 2)).toEqual(['--add-dir', DIR])
    expect(args.filter((a) => a === '--add-dir')).toHaveLength(1)
    expect(i).toBeLessThan(args.indexOf(resume ? '--resume' : '--session-id'))
  })

  it('denies edits under the skills folder in the launch settings, so its skills change only at their own paths', () => {
    const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]!) as unknown
    for (const resume of [false, true]) {
      expect(settingsOf(buildClaudeArgs(cfg({ fast: true }), { resume, skillsDir: DIR }, {}))).toEqual({ fastMode: true, permissions: { deny: [`Edit(/${DIR}/**)`] } })
    }
    expect(settingsOf(buildClaudeArgs(cfg({ tools: 'none' }), { resume: false, skillsDir: DIR }, {}))).toEqual({ fastMode: false })
    expect(settingsOf(buildClaudeArgs(cfg(), { resume: false }, {}))).toEqual({ fastMode: false })
  })

  it('no --add-dir for a tool-less run, or a run with no skills folder', () => {
    expect(buildClaudeArgs(cfg({ tools: 'none' }), { resume: false, skillsDir: DIR }, {})).not.toContain('--add-dir')
    expect(buildClaudeArgs(cfg(), { resume: false }, {})).not.toContain('--add-dir')
  })

  it('refuses a skills folder that is relative or starts with -', () => {
    // A pattern character would change what the deny rule for the folder matches.
    const patterns = ['/abs/sk*lls', '/abs/[k]', '/abs/!k', '/abs/k?', '/abs/{k}', '/abs/k}', '/abs/a\\b']
    // Not as written: its deny rule would name another spelling than the paths Claude asks for.
    const unnormalized = ['/abs/../k', '/abs/./k', '/abs//k', '/abs/k/', '/']
    for (const skillsDir of ['skills/claude/k', '-x', '--dangerously-skip-permissions', '', '/abs/two\nlines', ...patterns, ...unnormalized]) {
      for (const resume of [false, true]) expect(() => buildClaudeArgs(cfg(), { resume, skillsDir }, {}), skillsDir).toThrow(/skills folder/)
    }
  })
})

describe('claudeChildEnv', () => {
  it("drops the session ties Orbit inherits from a Claude session that launched it, and keeps everything else", () => {
    const inherited = Object.fromEntries(INHERITED_SESSION_VARS.map((name) => [name, 'placeholder']))
    const env = claudeChildEnv({ ...inherited, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_HOST_SESSION_ID: 'local_placeholder', ORBIT_CLAUDE_BIN: '/fake/claude', HOME: '/home/placeholder' })
    for (const name of INHERITED_SESSION_VARS) expect(env[name]).toBeUndefined()
    expect(env['ORBIT_CLAUDE_BIN']).toBe('/fake/claude')
    expect(env['HOME']).toBe('/home/placeholder')
    expect(env['PATH']).toBe(process.env['PATH'])
  })

  it('names the ties a desktop child session carries', () => {
    expect(INHERITED_SESSION_VARS).toEqual(expect.arrayContaining(['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_MESSAGING_SOCKET']))
  })
})

describe('claudeSessionEnv', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('turns the artifact tools on for a session, whatever Orbit inherited, and drops the same session ties', () => {
    expect(ARTIFACT_TOOLS_VAR).toBe('CLAUDE_CODE_ARTIFACT')
    vi.stubEnv(ARTIFACT_TOOLS_VAR, undefined)
    vi.stubEnv('CLAUDECODE', '1')
    expect(claudeSessionEnv()[ARTIFACT_TOOLS_VAR]).toBe('1')
    expect(claudeSessionEnv({ [ARTIFACT_TOOLS_VAR]: '0' })[ARTIFACT_TOOLS_VAR]).toBe('1')
    expect(claudeSessionEnv()['CLAUDECODE']).toBeUndefined()
  })

  it("leaves them off for Orbit's own reads (claudeChildEnv), even when Orbit was started from a session", () => {
    vi.stubEnv(ARTIFACT_TOOLS_VAR, '1')
    expect(claudeChildEnv()[ARTIFACT_TOOLS_VAR]).toBeUndefined()
    expect(claudeChildEnv({ [ARTIFACT_TOOLS_VAR]: '1' })[ARTIFACT_TOOLS_VAR]).toBeUndefined()
  })
})

describe('buildClaudeArgs session tools', () => {
  const mcpOf = (args: string[]) => JSON.parse(args[args.indexOf('--mcp-config') + 1]!) as unknown

  it.each([false, true])('a run with the session tools gets the orbit MCP server for its own run, beside the user\'s own (resume %s)', (resume) => {
    const args = buildClaudeArgs(cfg({ sessionTools: true }), { resume }, {})
    expect(mcpOf(args)).toEqual({ mcpServers: { orbit: { type: 'stdio', ...sessionToolsServer('run-1', 'claude'), timeout: CALL_LIMIT_S.claude * 1000 } } })
    expect(args.filter((a) => a === '--mcp-config')).toHaveLength(1)
    expect(args).not.toContain('--strict-mcp-config')
  })

  it('a tool-less run, or one that does not ask for them, gets none', () => {
    expect(buildClaudeArgs(cfg({ tools: 'none', sessionTools: true }), { resume: false }, {})).not.toContain('--mcp-config')
    expect(buildClaudeArgs(cfg(), { resume: false }, {})).not.toContain('--mcp-config')
  })

  it('refuses a run id the relay would not take', () => {
    for (const runId of ['', 'a b', 'a/b', 'a_b']) {
      expect(() => buildClaudeArgs(cfg({ runId, sessionTools: true }), { resume: false }, {}), runId).toThrow(/not one the session tools take/)
    }
  })
})

describe('buildClaudeArgs for the TUI in Orbit’s terminal (interactive)', () => {
  it('resumes the session in the interactive CLI with the run’s settings and Orbit’s tools and skills, and no headless flags', () => {
    const args = buildClaudeArgs(cfg({ sessionTools: true, effort: 'high', fast: true, chrome: true }), { resume: true, interactive: true, skillsDir: '/tmp/skills' }, {})
    for (const headless of ['-p', '--input-format', '--output-format', '--verbose', '--thinking-display', '--permission-prompts', '--permission-prompt-tool']) expect(args).not.toContain(headless)
    expect(args.slice(0, 4)).toEqual(['--model', 'claude-opus-4-7', '--permission-mode', 'auto'])
    expect(args[args.indexOf('--effort') + 1]).toBe('high')
    expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toMatchObject({ fastMode: true })
    expect(args).toContain('--chrome')
    expect(args[args.indexOf('--add-dir') + 1]).toBe('/tmp/skills')
    expect(JSON.parse(args[args.indexOf('--mcp-config') + 1]!).mcpServers).toHaveProperty('orbit')
    expect(args.slice(-2)).toEqual(['--resume', 'sess-1'])
  })

  it('keeps a full-access run’s permission mode', () => {
    const args = buildClaudeArgs(cfg({ permissionProfile: 'full' }), { resume: true, interactive: true }, {})
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('bypassPermissions')
  })
})

describe('buildClaudeArgs extra folders', () => {
  const DIR = '/abs/skills/claude/k'
  const addDirs = (args: string[]) => args.flatMap((a, i) => (a === '--add-dir' ? [args[i + 1]!] : []))

  it.each([false, true])('adds the skills folder, then one --add-dir per extra folder, before the session flags (resume %s)', (resume) => {
    const args = buildClaudeArgs(cfg({ extraFolders: ['/work/a', '/work/b'] }), { resume, skillsDir: DIR }, {})
    expect(addDirs(args)).toEqual([DIR, '/work/a', '/work/b'])
    expect(args.lastIndexOf('--add-dir')).toBeLessThan(args.indexOf(resume ? '--resume' : '--session-id'))
  })

  it('adds extra folders alone when there is no skills folder', () => {
    expect(addDirs(buildClaudeArgs(cfg({ extraFolders: ['/work/a'] }), { resume: false }, {}))).toEqual(['/work/a'])
  })

  it('refuses an extra folder that starts with -, is relative, or is not one argument', () => {
    for (const f of ['-x', '--dangerously-skip-permissions', 'relative/dir', '', '/abs/two\nlines']) {
      expect(() => buildClaudeArgs(cfg({ extraFolders: [f] }), { resume: false }, {}), f).toThrow(/extra folder/)
    }
  })
})
