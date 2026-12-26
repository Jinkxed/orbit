/**
 * How a run Orbit drives reaches Orbit's session tools: an MCP server named `orbit` that every provider's CLI starts
 * for the run, a small relay (resources/hooks/orbit-session-tools.pl, carried in the run's command line itself, so it
 * runs no file anyone could rewrite) that passes each MCP message to Orbit over a Unix socket and prints Orbit's
 * answer. The tools themselves run in Orbit's main process (server.ts), so they work under any sandbox the CLI runs its
 * shell in: the CLI starts its MCP servers itself, outside that sandbox.
 *
 * The relay names the run it serves on its command line, set by Orbit when it launches the run, so a session's tool
 * calls are always its own. The socket is owner-only, as the approval forwarder's is, and carries no secret: a command
 * in Codex's sandbox cannot connect to it (seatbelt refuses the connect; probed 2026-12-04), and any process that can
 * is this user's, outside every sandbox, and could run the CLIs itself.
 *
 * Electron-free: a run keeper builds a kept Claude child's command line with it (providers/claude/args.ts).
 */
import relay from '../../../resources/hooks/orbit-session-tools.pl?raw'
import { isRunId } from '../keeper/protocol'
import { sessionToolsSocketPath } from '../paths'
import type { RunConfig } from '../providers/types'
import type { CliProvider } from '../../shared/types'

/** The MCP server's name in every provider: its tools show as `orbit`'s (Claude: mcp__orbit__start_side_session). */
export const SESSION_TOOLS_SERVER = 'orbit'

/**
 * The longest one call to Orbit's tools may take in each provider's CLI, read from each CLI's own docs and binary
 * (2026-12-09: claude 2.1.340, codex 0.173, agy 1.5.27), so a wait on a side session can last as long as its
 * turn does wherever the CLI lets it:
 * - Claude Code: the server entry's `timeout` (ms), set to this. It also lifts the 30-minute cutoff of a call that
 *   answers nothing (code.claude.com/docs/en/mcp), which a wait would otherwise hit.
 * - Codex: the thread's `tool_timeout_sec` for the server, set to this (its default is 300 s; it has no maximum).
 * - agy: 180 s per tool call, settable only in the user's own mcp_config.json, never for a server passed over ACP
 *   (antigravity.google/docs/mcp), and progress notifications do not extend it. Orbit leaves the user's config alone, so
 *   from an Antigravity session a wait answers "still working" before then and the agent waits again.
 * A day is no limit a side session's turn meets in practice; it only bounds a call into an Orbit that stopped answering.
 */
export const CALL_LIMIT_S: Record<CliProvider, number> = { claude: 86_400, codex: 86_400, gemini: 180, copilot: 180 }

/**
 * How far ahead of the limit before it each layer answers: the relay ahead of its CLI (so the relay's answer, which says
 * what to do next, is the one the agent reads, never the CLI's bare timeout), and a wait ahead of the relay.
 */
const MARGIN_S = 30

/** How long the relay of a run on `provider` waits for Orbit's answer to one message (its WAIT argument). */
export const relayWaitS = (provider: CliProvider): number => CALL_LIMIT_S[provider] - MARGIN_S

/**
 * How long one wait on a side session lasts for a caller on `provider` before it answers that the side session is
 * still working (TurnWaits): the most its relay and CLI let one call take.
 */
export const waitBudgetMs = (provider: CliProvider): number => (relayWaitS(provider) - MARGIN_S) * 1000

/** A stdio MCP server as each provider's config names one. */
export interface McpStdioServer {
  command: string
  args: string[]
}

/**
 * The `orbit` MCP server of run `runId` on `provider`: macOS's perl runs the relay as this build bundles it, passed as
 * one argument (`-e`, no shell in between). Throws on a run id the relay would refuse.
 */
export function sessionToolsServer(runId: string, provider: CliProvider, chrome?: boolean): McpStdioServer {
  if (!isRunId(runId)) throw new Error(`Run id ${JSON.stringify(runId)} is not one the session tools take`)
  const args = ['-e', relay, sessionToolsSocketPath(), runId, String(relayWaitS(provider))]
  if (provider === 'codex') args.push(chrome ? 'codex-chrome' : 'codex')
  return { command: '/usr/bin/perl', args }
}

/** The `orbit` MCP server a run on `provider` gets: its own when it asks for the session tools and has tools at all, else null. */
export const sessionToolsFor = (cfg: Pick<RunConfig, 'runId' | 'sessionTools' | 'tools' | 'chrome'>, provider: CliProvider): McpStdioServer | null =>
  cfg.sessionTools && cfg.tools !== 'none' ? sessionToolsServer(cfg.runId, provider, cfg.chrome) : null
