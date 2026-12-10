import { describe, expect, it } from 'vitest'
import { ClaudeAdapter } from '../../../src/main/providers/claude/adapter'
import { ARTIFACT_TOOLS_VAR } from '../../../src/main/providers/claude/binary'
import type { RunConfig } from '../../../src/main/providers/types'

const SESSION = '0b8f7d2a-3c4e-4f1a-9b6d-5e2c1a7f8d90'
const SKILLS = '/orbit-test/skills/claude/ws'

const adapter = () =>
  new ClaudeAdapter({
    injectSkills: async () => ({ dir: SKILLS, skills: [] }),
    pendingJobs: async () => [],
    binPath: '/fake/claude',
    env: {},
  })

const cfg = (over: Partial<RunConfig> = {}): RunConfig & { nativeRef: string } => ({
  runId: 'run-1',
  folder: '/orbit-test/ws',
  model: 'claude-test',
  permissionProfile: 'auto',
  nativeRef: SESSION,
  ...over,
})

/** Each folder given with --add-dir, in order. */
const added = (args: string[]): string[] => args.flatMap((a, i) => (a === '--add-dir' ? [args[i + 1]!] : []))

// The TUI Orbit's terminal opens on a Claude session works in the same folders as Orbit's own child (TOOL-377).
describe("Claude's terminal launch", () => {
  it('resumes the session with the injection folder, then each extra folder, as --add-dir', async () => {
    const launch = await adapter().terminalLaunch(cfg({ extraFolders: ['/orbit-test/extra-a', '/orbit-test/extra-b'] }))
    expect(launch.file).toBe('/fake/claude')
    expect(added(launch.args)).toEqual([SKILLS, '/orbit-test/extra-a', '/orbit-test/extra-b'])
    expect(launch.args.slice(-2)).toEqual(['--resume', SESSION])
    expect(launch.args).not.toContain('-p')
  })

  it('turns the artifact tools on, except for a tool-less run', async () => {
    expect((await adapter().terminalLaunch(cfg())).env[ARTIFACT_TOOLS_VAR]).toBe('1')
    expect((await adapter().terminalLaunch(cfg({ tools: 'none' }))).env[ARTIFACT_TOOLS_VAR]).toBeUndefined()
  })

  it('with no extra folders adds only the injection folder', async () => {
    expect(added((await adapter().terminalLaunch(cfg())).args)).toEqual([SKILLS])
  })
})
