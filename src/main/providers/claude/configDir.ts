import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * The folder the Claude CLI keeps its settings and transcripts in: $CLAUDE_CONFIG_DIR, which the CLI honors, else
 * ~/.claude. An empty CLAUDE_CONFIG_DIR counts as unset. Every Claude path Orbit reads or writes starts here.
 */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude')
}
