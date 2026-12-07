/**
 * The user's MCP servers as Codex has them (config.toml), and calls to their tools, on Codex's own sign-in: an
 * app-server's `mcpServerStatus/list` (the listing the lockdown already makes, tools kept) and `mcpServer/tool/call`
 * on an ephemeral read-only thread, so no turn runs and no model sees the result. Shapes from the generated protocol
 * types (codex-cli 0.173).
 */
import { isRecord } from '../../../shared/guards'
import { oneLine } from '../../../shared/text'
import { openAppServer, type Rpc, type SpawnAppServer, startEphemeralThread } from '../../providers/codex/appServer'
import { configuredMcpServers } from '../chatgptSites'
import { userMcpServerStatuses } from '../../providers/codex/lockdown'
import type { McpServerStatus } from '../../providers/codex/protocol/v2/McpServerStatus'
import { type CliServer, type CliSession, structuredResult } from './types'

/** How much of a tool's title (a collection's label) Orbit keeps. */
const TITLE_MAX = 80

/** A server as `mcpServerStatus/list` reports it: tools keyed by their bare names, MCP annotations as the server sent. */
export function codexServer(s: McpServerStatus): CliServer {
  const tools = Object.values(s.tools).flatMap((t) => {
    if (!t) return []
    const a = isRecord(t.annotations) ? t.annotations : null
    const title = oneLine(t.title ?? (typeof a?.['title'] === 'string' ? a['title'] : null), TITLE_MAX)
    return [{ name: t.name, title: title || null, destructive: typeof a?.['destructiveHint'] === 'boolean' ? a['destructiveHint'] : null }]
  })
  // A server whose tools were listed is usable whatever its thread runtime says (the listing runs outside a thread, where
  // that is mostly null); one with none yet is still starting, or down.
  const status: CliServer['status'] =
    s.runtimeStatus === 'disabled'
      ? 'unavailable'
      : s.authStatus === 'notLoggedIn' || s.runtimeStatus === 'authenticationRequired'
      ? 'needs-auth'
      : tools.length > 0
        ? 'connected'
        : s.runtimeStatus === 'starting' || s.runtimeStatus === 'notStarted'
          ? 'pending'
          : s.toolsError !== null || s.runtimeStatus === 'failed' || s.runtimeStatus === 'cancelled'
            ? 'unavailable'
            : 'connected'
  return { name: s.name, status, connector: false, serverName: s.serverInfo?.name ?? null, tools }
}

/**
 * Codex's user servers through `rpc`, and a tool call on one. Each server's calls run on a thread of their own
 * (startEphemeralThread), started on its first call, with the user's other servers off, so a call starts no server but
 * the one it calls. That one keeps the user's own setting: a server they turned off is never turned on (codexServer
 * reads it as unavailable, so no call reaches it).
 */
export function codexSites(rpc: Rpc, cwd: string): Pick<CliSession, 'servers' | 'call'> {
  // The user's server names, from config/read, which starts none of them: what a call's thread turns off.
  let names: Promise<string[]> | null = null
  const configured = () => (names ??= configuredMcpServers(rpc))
  const threads = new Map<string, Promise<string>>()
  return {
    async servers(only) {
      // A change needs one server: listed alone (mcpServerStatus/list starts every server it lists).
      if (only !== undefined) {
        const answer = (await rpc('mcpServerStatus/list', { serverName: only, detail: 'toolsAndAuthOnly' })) as { data?: McpServerStatus[] }
        return { list: (answer.data ?? []).filter((s) => s.name === only && s.pluginId === null).map(codexServer), partial: null }
      }
      return { list: (await userMcpServerStatuses(rpc)).map(codexServer), partial: null }
    },
    async call(server, tool, args) {
      // Cached before any wait, so two collections of one server read at once share one thread.
      let thread = threads.get(server)
      if (!thread) {
        thread = configured().then((names) => startEphemeralThread(rpc, cwd, Object.fromEntries(names.filter((name) => name !== server).map((name) => [name, false]))))
        threads.set(server, thread)
      }
      return structuredResult(await rpc('mcpServer/tool/call', { threadId: await thread, server, tool, arguments: args }), tool)
    },
  }
}

/** Codex for one read or change of site collections: its own app-server (openAppServer), stopped by close(). */
export async function codexSession(bin: string, signal: AbortSignal, spawn?: SpawnAppServer): Promise<CliSession> {
  const server = await openAppServer(bin, signal, 'Orbit only calls site tools', spawn)
  return { cannotCall: null, ...codexSites(server.rpc, server.cwd), close: server.close }
}
