import { childPath, findOnPath, isExecutable } from '../common'

/** Use the same CLI and native profile as the terminal. Never fetch an SDK or a credential. */
export async function resolveCopilotBin(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const bin = env['ORBIT_COPILOT_BIN'] || findOnPath('copilot', childPath(env))
  if (!bin || !isExecutable(bin)) throw new Error('GitHub Copilot CLI not found. Install it in Settings or set ORBIT_COPILOT_BIN.')
  return bin
}
