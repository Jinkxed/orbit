import { describe, expect, it } from 'vitest'
import { buildClaudeArgs } from '../../../src/main/providers/claude/args'
import { claudeChildEnv, INHERITED_SESSION_VARS } from '../../../src/main/providers/claude/binary'
import type { RunConfig } from '../../../src/main/providers/types'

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
