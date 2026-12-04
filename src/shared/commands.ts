import type { SessionRef } from './thread'
import type { Provider } from './types'

/** Where a slash command comes from: a provider's own (claude, codex, gemini), the repo's, the CLI's built-ins, or Orbit's. */
export type CommandSource = 'claude' | 'codex' | 'gemini' | 'repo' | 'builtin' | 'orbit'

/** A command the composer offers, labeled with where it comes from. */
export interface SlashCommand {
  name: string
  description: string
  source: CommandSource
}

/**
 * A command as a CLI reports it, unlabeled; `terminal` true marks a built-in that only works in the CLI's own terminal,
 * false one the CLI said is not (absent: it has not said which are yet), and `scope` where the CLI says one not its own
 * comes from (Claude's ` (project)`, ` (user)`, a plugin's, an MCP prompt's): only one of EVERY_FOLDER_SCOPES (or none)
 * is kept as a built-in.
 */
export interface ReportedCommand {
  name: string
  description: string
  terminal?: boolean
  scope?: string
}

/**
 * The scopes of commands known to apply in every folder, the only scoped ones kept as built-ins: the user's (Claude's
 * ` (user)`) and the account's synced ones (` (claude.ai sync)`). Anything else is kept out: a project's command, an
 * MCP prompt (its server may be the project's), a plugin's (it may be enabled for one project only; it still shows
 * whenever a live process lists it) and any scope Orbit does not know.
 */
export const EVERY_FOLDER_SCOPES: ReadonlySet<string> = new Set(['user', 'claude.ai sync'])

/** A target's commands, and whether another app holds it live (then none, Orbit's own included, are offered). */
export interface CommandListing {
  commands: SlashCommand[]
  heldElsewhere: boolean
}

/** A message that calls a command: its name (no slash) and the rest of the text. */
export interface SlashCall {
  name: string
  args: string
}

export const SOURCE_LABEL: Record<CommandSource, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Antigravity',
  repo: 'Repo',
  builtin: 'Built-in',
  orbit: 'Orbit',
}

/** What a command list is asked for: a live run, a session, a goal's provider, or a provider in a folder with no session. */
export type CommandTarget =
  | { runId: string }
  | { session: SessionRef }
  | { goalId: string; provider: Provider }
  | { provider: Provider; folder: string }

/** Codex's commands, which its app server does not report. */
export const CODEX_COMMANDS: ReportedCommand[] = [
  { name: 'goal', description: 'Set a goal Codex works toward; /goal clear ends it' },
  { name: 'compact', description: 'Compact the conversation' },
  { name: 'review', description: 'Review uncommitted changes, or what you describe' },
]

/** Commands Orbit runs itself, on every provider. */
export const ORBIT_COMMANDS: { model: SlashCommand; clear: SlashCommand } = {
  model: { name: 'model', description: 'Pick the model', source: 'orbit' },
  clear: { name: 'clear', description: 'Start a fresh session in this card', source: 'orbit' },
}

/**
 * The command a message calls: its first word is `/name` of a listed command (exact, case-sensitive), after leading
 * whitespace. A path, an unknown word, or a slash later in the text stays plain text (null).
 */
export function commandCall(text: string, commands: readonly SlashCommand[]): SlashCall | null {
  const match = /^\s*\/(\S+)(?:\s+([\s\S]*))?$/.exec(text)
  if (!match) return null
  const name = match[1]!
  if (!commands.some((c) => c.name === name)) return null
  return { name, args: (match[2] ?? '').trim() }
}

/** The commands matching what was typed after the slash, case-insensitive: names that start with it, then names that contain it. */
export function filterCommands(query: string, commands: readonly SlashCommand[]): SlashCommand[] {
  const q = query.toLowerCase()
  if (!q) return [...commands]
  const starts: SlashCommand[] = []
  const contains: SlashCommand[] = []
  for (const c of commands) {
    const i = c.name.toLowerCase().indexOf(q)
    if (i === 0) starts.push(c)
    else if (i > 0) contains.push(c)
  }
  return [...starts, ...contains]
}
