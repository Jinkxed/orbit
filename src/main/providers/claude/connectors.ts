import { isRecord, isUuid, SERVICE_LABEL } from '../../../shared/guards'
import { SESSION_TOOLS_SERVER } from '../../sessionTools/launch'
import type { ConnectorHint } from '../types'

const BARE_TOOL = /^[A-Za-z_][A-Za-z0-9_-]{0,79}$/
const OPAQUE_ID = /^[0-9a-f]{16,}$/i

/** Project only server labels and status. Only mcp_status associates bare tool names with a specific server. */
export function connectorHints(servers: unknown, includeTools: boolean): readonly ConnectorHint[] | undefined {
  if (!Array.isArray(servers)) return undefined
  return servers.flatMap((server: unknown) => {
    if (!isRecord(server) || typeof server['name'] !== 'string' || typeof server['status'] !== 'string') return []
    const name = server['name'].replace(/^claude\.ai /, '').trim()
    if (!SERVICE_LABEL.test(name) || isUuid(name) || OPAQUE_ID.test(name) || name === SESSION_TOOLS_SERVER) return []

    const status = server['status']
    const hint: ConnectorHint = { name }
    if (status === 'connected' || status === 'disabled') hint.enabled = status === 'connected'
    if (status === 'needs-auth') hint.needsAuth = true
    if (includeTools && status === 'connected' && Array.isArray(server['tools'])) {
      const names = server['tools'].flatMap((tool: unknown) => {
        const name = isRecord(tool) ? tool['name'] : undefined
        if (typeof name !== 'string' || name.trim() !== name || !BARE_TOOL.test(name)) return []
        return name.startsWith('mcp__') || isUuid(name) || OPAQUE_ID.test(name) ? [] : [name]
      })
      if (names.length) hint.tools = [...new Set<string>(names)]
    }
    return [hint]
  })
}
