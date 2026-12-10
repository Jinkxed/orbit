import { isAbsolute } from 'node:path'
import { childPath, findOnPath, isExecutable } from '../common'

/**
 * The `claude` last found, and the PATH it was found on, shared by the adapter and the housekeeper: looked up again
 * when that PATH changed or the binary is no longer there (a reinstalled CLI may have moved).
 */
let lastFound: { path: string; bin: string } | null = null

/**
 * ORBIT_CLAUDE_BIN, else the first `claude` on the PATH the CLI is started with (`env`'s over Orbit's own, as
 * claudeChildEnv makes it). Rejects with an actionable error when absent.
 */
export async function resolveClaudeBin(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const override = env['ORBIT_CLAUDE_BIN']
  if (override) {
    assertClaudeBin(override)
    return override
  }
  const path = childPath(env)
  if (lastFound?.path === path && isExecutable(lastFound.bin)) return lastFound.bin
  const bin = findOnPath('claude', path)
  if (!bin) throw new Error('claude not found on PATH. Install Claude Code or set ORBIT_CLAUDE_BIN.')
  lastFound = { path, bin }
  return bin
}

/**
 * The claude Orbit runs, or null when Claude Code is not installed (no `claude` on the PATH): for a feature that is only
 * absent without it. An ORBIT_CLAUDE_BIN that is no claude still rejects, with why.
 */
export async function installedClaudeBin(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  try {
    return await resolveClaudeBin(env)
  } catch (err) {
    if (env['ORBIT_CLAUDE_BIN']) throw err
    return null
  }
}

/**
 * Why `path` may not be the claude CLI Orbit runs, or null when it is an absolute path to an executable, whatever its
 * name (a wrapper set as ORBIT_CLAUDE_BIN too). One rule for every claude Orbit starts: the adapter checks it before it
 * spawns (so an ORBIT_CLAUDE_BIN that breaks it fails at once, with this reason) and a run keeper checks it again before
 * it runs one (keeper.ts).
 */
export function claudeBinRefusal(path: string): string | null {
  if (!isAbsolute(path)) return `Orbit runs the claude CLI by absolute path, not ${JSON.stringify(path)}. Set ORBIT_CLAUDE_BIN to one.`
  return isExecutable(path) ? null : `claude not found at ${path}. Install Claude Code or set ORBIT_CLAUDE_BIN.`
}

export function assertClaudeBin(path: string): void {
  const refused = claudeBinRefusal(path)
  if (refused) throw new Error(refused)
}

/**
 * What a Claude Code process passes its children to tie them to its own session: its session and desktop session ids,
 * its entry point, its inbox socket and token, and the marks of a child session. Orbit launched from inside a Claude
 * session (a dev run started by Claude desktop) inherits them, and a CLI started with them records itself as that
 * desktop session's child: Claude desktop lists it as its own and shows it working, its transcript claims the desktop
 * entry point, and its registry record reads as a desktop holder.
 */
export const INHERITED_SESSION_VARS = [
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ATTENDED',
] as const

/**
 * Turns on Claude Code's artifact tools, which create, publish and edit claude.ai artifacts and their data on the CLI's
 * own sign-in (in Claude Code 2.1.340, the built-in `claude-artifacts` MCP server on a claude.ai sign-in, and tools
 * named Artifact, ArtifactData and ArtifactComments on an API key). Claude desktop sets it for its Code sessions;
 * without it a CLI has none of them. Not a documented setting: tests/live/artifactTools.live.test.ts checks the tools
 * still come with it.
 */
export const ARTIFACT_TOOLS_VAR = 'CLAUDE_CODE_ARTIFACT'

/**
 * The environment for a Claude CLI Orbit starts: `env` over Orbit's own, less the session ties Orbit may have inherited
 * (INHERITED_SESSION_VARS), so each CLI is its own session as it is when Orbit is opened from Finder, and less
 * ARTIFACT_TOOLS_VAR, which only a session gets (claudeSessionEnv), even when Orbit was started from one.
 */
export function claudeChildEnv(env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env, ...env }
  for (const name of [...INHERITED_SESSION_VARS, ARTIFACT_TOOLS_VAR]) delete out[name]
  return out
}

/**
 * The environment for a Claude session Orbit runs, or hands to its terminal or a `!` command: claudeChildEnv with the
 * artifact tools on (ARTIFACT_TOOLS_VAR), as in a Claude desktop Code session, whatever Orbit inherited. Orbit's own
 * reads (usage, models, version, housekeeping, Sites) keep claudeChildEnv, so they start no artifacts server and a
 * housekeeping run reaches only the tools it allows.
 */
export function claudeSessionEnv(env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...claudeChildEnv(env), [ARTIFACT_TOOLS_VAR]: '1' }
}
