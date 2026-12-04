import { isRecord } from '../../../shared/guards'
import type { JsonValue } from './protocol/serde_json/JsonValue'

/**
 * Codex reaches Chrome through the ChatGPT app's browser runtime: an MCP server the app writes into config.toml
 * (`node_repl`) whose BROWSER_USE_AVAILABLE_BACKENDS lists the browsers it may drive (`chrome,iab,mcpapps`). Turning the
 * Chrome plugin or `features.browser_use_external` off for a thread leaves Chrome reachable; dropping `chrome` from
 * that list takes it away, and a thread's `config` merges over the server's other settings (both probed live with
 * codex 0.173.0-alpha.4.1, 2026-12-04, TOOL-77). The runtime is found by that variable, not by the server's name.
 */
const BACKENDS_VAR = 'BROWSER_USE_AVAILABLE_BACKENDS'
const CHROME_BACKEND = 'chrome'

/**
 * The thread MCP servers that keep Chrome out of a thread, from the effective config (config/read): every server
 * whose browser backends list `chrome`, with that list less `chrome`. Empty when nothing gives the thread Chrome.
 */
export function chromeOffServers(effective: unknown): Record<string, JsonValue> {
  const servers = isRecord(effective) ? effective['mcp_servers'] : undefined
  if (!isRecord(servers)) return {}
  const off: Record<string, JsonValue> = {}
  for (const [name, server] of Object.entries(servers)) {
    const env = isRecord(server) ? server['env'] : undefined
    const backends = isRecord(env) ? env[BACKENDS_VAR] : undefined
    if (typeof backends !== 'string') continue
    const listed = backends.split(',').map((b) => b.trim())
    if (!listed.includes(CHROME_BACKEND)) continue
    off[name] = { env: { [BACKENDS_VAR]: listed.filter((b) => b !== CHROME_BACKEND && b !== '').join(',') } }
  }
  return off
}
