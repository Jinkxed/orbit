import { isRecord } from '../../shared/guards'
import { claudeServerName } from '../providers/claude/stream'
import { ClaudeTransportError, claudeToolName, openScratchClaude } from '../sites/mcp/claude'
import { AccessError, failureKind, readError } from './connector'

function managedEndpoint(server: Record<string, unknown>, endpoint: string): boolean {
  return server.scope === 'claudeai' && isRecord(server.config) && server.config.type === 'claudeai-proxy' &&
    server.config.url === endpoint && (server.transport === undefined || server.transport === 'claudeai-proxy')
}

function binding(metadata: unknown[], endpoint: string, required: ReadonlySet<string>) {
  const servers = metadata.filter(isRecord)
  const matches = servers.filter(server => server.status === 'connected' && managedEndpoint(server, endpoint))
  const [server] = matches
  if (matches.length !== 1 || !server || typeof server.name !== 'string' || !server.name.trim() ||
    !isRecord(server.config) || !Array.isArray(server.tools)) return
  const name = server.name
  const normalized = claudeServerName(name)
  const qualified = new Set([...required].map(tool => claudeToolName(name, tool)))
  for (const other of servers) {
    if (other === server || typeof other.name !== 'string') continue
    const otherName = other.name
    if (claudeServerName(otherName) === normalized) return
    // The namespace separator can appear inside a server or tool name.
    if (Array.isArray(other.tools) && other.tools.some(tool =>
      isRecord(tool) && typeof tool.name === 'string' && qualified.has(claudeToolName(otherName, tool.name)),
    )) return
  }
  const tools = server.tools.filter(isRecord)
  for (const name of required) {
    const matches = tools.filter(tool => tool.name === name)
    const annotations = matches[0]?.annotations
    if (matches.length !== 1 || !isRecord(annotations) || annotations.readOnly !== true ||
      (annotations.destructive !== undefined && annotations.destructive !== false)) return
  }
  const info = isRecord(server.serverInfo) ? server.serverInfo : {}
  const identity = [server.config.id, info.name, info.version]
  if (identity.some(value => value !== undefined && typeof value !== 'string')) return
  return { name, identity: JSON.stringify([name, ...identity]) }
}

/** Host-only access to named reads on one managed Claude.ai connector. The caller owns response projection. */
export async function openManagedClaude(
  bin: string, signal: AbortSignal, endpoint: string, tools: string[], beforePoll?: () => Promise<void>,
): Promise<{ call(tool: string, args: Record<string, unknown>): Promise<unknown>; verify(): Promise<void> }> {
  if (signal.aborted) throw new Error('denied')
  const required = new Set(tools)
  if (!endpoint || tools.some(tool => typeof tool !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(tool) || tool.startsWith('mcp__'))) {
    throw new Error('unavailable')
  }
  let session: Awaited<ReturnType<typeof openScratchClaude>> | undefined
  let initial: ReturnType<typeof binding>
  try {
    session = await openScratchClaude(bin, signal)
    if (!session.client.canCall) throw new Error('unavailable')
    const { metadata, partial } = await session.client.settledMetadata(server => isRecord(server) && managedEndpoint(server, endpoint), beforePoll)
    initial = partial ? undefined : binding(metadata, endpoint, required)
    if (signal.aborted || !initial) throw new Error('unavailable')
  } catch (error) {
    await session?.close().catch(() => {})
    const failure = readError(error instanceof Error ? error.message : '')
    throw new Error(signal.aborted || failure instanceof AccessError ? 'denied' : 'unavailable')
  }
  const { client, close } = session
  const { name, identity } = initial
  let closing: Promise<void> | undefined

  async function deny(): Promise<never> {
    closing ??= close().catch(() => {})
    await closing
    throw new Error('denied')
  }

  function failed(error: unknown, toolCall: boolean): Promise<never> {
    if (signal.aborted || closing) return deny()
    // An exited client will never answer Retry. End the activation so the guest
    // directs the user to reopen the tab and verify their saved account again.
    if (error instanceof ClaudeTransportError) throw new AccessError('unavailable', 'Connector stopped.')
    const kind = failureKind(error)
    if (kind === 'transient') throw new Error('transient')
    if (toolCall && kind === 'missing') throw new AccessError('denied', 'Item not found.', true)
    return deny()
  }

  async function verify(): Promise<void> {
    if (signal.aborted || closing) return deny()
    const metadata = await client.metadata().catch(error => failed(error, false))
    if (signal.aborted || closing || binding(metadata, endpoint, required)?.identity !== identity) return deny()
  }

  return {
    verify,
    async call(tool, args) {
      if (!required.has(tool)) return deny()
      await verify()
      if (signal.aborted || closing) return deny()
      const result = await client.call(name, tool, args).catch(error => failed(error, true))
      if (signal.aborted || closing) return deny()
      return result
    },
  }
}
