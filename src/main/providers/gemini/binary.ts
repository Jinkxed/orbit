import { childPath, findOnPath, isExecutable } from '../common'

const NOT_INSTALLED = 'Antigravity CLI not installed: agy was not found on PATH. Install it or set ORBIT_GEMINI_BIN.'

/**
 * ORBIT_GEMINI_BIN, else the first `agy` on the PATH the CLI is started with (`env`'s over Orbit's own, as the
 * adapter starts it). Rejects with an actionable error when absent.
 */
export async function resolveGeminiBin(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const found = env['ORBIT_GEMINI_BIN'] || findOnPath('agy', childPath(env))
  if (!found) throw new Error(NOT_INSTALLED)
  assertGeminiBin(found)
  return found
}

export function assertGeminiBin(path: string): void {
  if (!isExecutable(path)) throw new Error(`Antigravity CLI not found at ${path}. Install it or set ORBIT_GEMINI_BIN.`)
}
