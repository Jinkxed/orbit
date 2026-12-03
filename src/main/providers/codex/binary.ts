import { isExecutable } from '../common'

/** The Codex CLI bundled with the ChatGPT app. Never the Homebrew build. */
export const BUNDLED_CODEX_BIN = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'

export function codexBinPath(env: NodeJS.ProcessEnv = process.env): string {
  return env['ORBIT_CODEX_BIN'] || BUNDLED_CODEX_BIN
}

/** Throws an actionable error when the binary is missing or not executable. */
export function assertCodexBin(path: string): void {
  if (!isExecutable(path)) throw new Error(`codex not found at ${path}. Install the ChatGPT app or set ORBIT_CODEX_BIN.`)
}
