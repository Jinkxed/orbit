/**
 * How a run Orbit drives reaches Orbit's session tools: an MCP server named `orbit` that every provider's CLI starts
 * for the run, a small relay (resources/hooks/orbit-session-tools.pl) that passes each MCP message to Orbit over a Unix
 * socket and prints Orbit's answer. The tools themselves run in Orbit's main process (server.ts), so they work under
 * any sandbox the CLI runs its shell in: the CLI starts its MCP servers itself, outside that sandbox.
 *
 * The relay names the run it serves on its command line, set by Orbit when it launches the run, so a session's tool
 * calls are always its own. The socket is owner-only, as the approval forwarder's is, and carries no secret: a command
 * in Codex's sandbox cannot connect to it (seatbelt refuses the connect; probed 2026-12-04), and any process that can
 * is this user's, outside every sandbox, and could run the CLIs itself.
 *
 * Electron-free: a run keeper builds a kept Claude child's command line with it (providers/claude/args.ts).
 */
import { join } from 'node:path'
import { isRunId } from '../keeper/protocol'
import { hooksDir, sessionToolsSocketPath } from '../paths'
import type { RunConfig } from '../providers/types'

/** The MCP server's name in every provider: its tools show as `orbit`'s (Claude: mcp__orbit__start_side_session). */
export const SESSION_TOOLS_SERVER = 'orbit'

/**
 * How long the relay waits for Orbit's answer to one message (passed as its WAIT): a start waits for its side session's
 * CLI. A client's own tool timeout should run past it (SESSION_TOOLS_CLIENT_TIMEOUT_S), so the relay's answer, which
 * says what to do next, is the one the agent reads.
 */
export const SESSION_TOOLS_WAIT_S = 300
/** A client's tool timeout for the tools: a little past the relay's wait, as the approval hooks' is past theirs. */
export const SESSION_TOOLS_CLIENT_TIMEOUT_S = SESSION_TOOLS_WAIT_S + 30

/** Where Orbit writes the relay at launch. */
export const sessionToolsRelayPath = (): string => join(hooksDir(), 'orbit-session-tools.pl')

/** A stdio MCP server as each provider's config names one. */
export interface McpStdioServer {
  command: string
  args: string[]
}

/** The `orbit` MCP server of run `runId`. Throws on a run id the relay would refuse. */
export function sessionToolsServer(runId: string): McpStdioServer {
  if (!isRunId(runId)) throw new Error(`Run id ${JSON.stringify(runId)} is not one the session tools take`)
  return { command: '/usr/bin/perl', args: [sessionToolsRelayPath(), sessionToolsSocketPath(), runId, String(SESSION_TOOLS_WAIT_S)] }
}

/** The `orbit` MCP server a run gets: its own when it asks for the session tools and has tools at all, else null. */
export const sessionToolsFor = (cfg: Pick<RunConfig, 'runId' | 'sessionTools' | 'tools'>): McpStdioServer | null =>
  cfg.sessionTools && cfg.tools !== 'none' ? sessionToolsServer(cfg.runId) : null
