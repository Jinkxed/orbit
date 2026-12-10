import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { claudeChildEnv, claudeSessionEnv, resolveClaudeBin } from '../../src/main/providers/claude/binary'
import { claudeSession, type SpawnClaude } from '../../src/main/sites/mcp/claude'

/** The MCP server the artifact tools come as on a claude.ai sign-in, in Claude Code 2.1.340. */
const ARTIFACT_SERVER = 'claude-artifacts'

/** The real CLI's servers once `ARTIFACT_SERVER` settles, started with `env`. */
async function servers(env: NodeJS.ProcessEnv) {
  const spawnWith: SpawnClaude = (bin, args, cwd) => spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env })
  const session = await claudeSession(await resolveClaudeBin(), undefined, spawnWith)
  try {
    return await session.servers(ARTIFACT_SERVER)
  } finally {
    await session.close()
  }
}

// The artifact tools come with an undocumented variable (ARTIFACT_TOOLS_VAR); this fails when a Claude Code release
// stops honoring it or ships them another way, so Orbit's sessions would silently lose them. It starts the CLI as the
// Sites reader does (ClaudeMcp's arguments), not with a session's command line: it checks the variable, not the flags.
describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('artifact tools (live)', () => {
  it("a session's environment has the artifact tools connected, and Orbit's own reads' has none", async () => {
    const [on, off] = await Promise.all([servers(claudeSessionEnv()), servers(claudeChildEnv())])
    const artifacts = on.list.find((s) => s.name === ARTIFACT_SERVER)
    expect(artifacts?.status).toBe('connected')
    expect(artifacts?.tools.map((t) => t.name)).toContain('publish_files')
    // Settled with the connectors in, so a server that comes late would have been listed.
    expect(off.partial).toBeNull()
    expect(off.list.map((s) => s.name)).not.toContain(ARTIFACT_SERVER)
  })
})
