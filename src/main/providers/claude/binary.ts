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

export function assertClaudeBin(path: string): void {
  if (!isExecutable(path)) throw new Error(`claude not found at ${path}. Install Claude Code or set ORBIT_CLAUDE_BIN.`)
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
 * The environment for a Claude CLI Orbit starts: `env` over Orbit's own, less the session ties Orbit may have inherited
 * (INHERITED_SESSION_VARS), so each CLI is its own session as it is when Orbit is opened from Finder.
 */
export function claudeChildEnv(env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env, ...env }
  for (const name of INHERITED_SESSION_VARS) delete out[name]
  return out
}
