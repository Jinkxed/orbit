import { isRecord, isUuid, trimmedText } from '../../shared/guards'
import type { ConnectorProfile } from '../../shared/plugins/connector'
import type { Identity as Account } from './cards'
import { compileProfile } from './projection'
import { ReadDenied } from './profiles'
import { JsonRpcError } from '../providers/jsonrpc'
import { parseJsonObject } from '../jsonl'
import { resultText, ToolCallError } from '../sites/mcp/types'
import { openAppServer, type Rpc, startEphemeralThread } from '../providers/codex/appServer'
import type { ListMcpServerStatusResponse } from '../providers/codex/protocol/v2/ListMcpServerStatusResponse'
import { CODEX_APPS_SERVER, configuredMcpServers } from '../sites/chatgptSites'
/** A definitive loss of access invalidates previously loaded rows. Transient read errors leave them stale. */
export class AccessError extends Error {
  readonly kind: 'denied' | 'unavailable'

  constructor(kind: AccessError['kind'], message: string, readonly itemOnly = false) {
    super(message)
    this.kind = kind
  }
}

/** Only explicit, scoped failures can leave a connector session usable. */
export function failureKind(error: unknown): 'transient' | 'missing' | 'denied' {
  if (!(error instanceof ToolCallError)) return 'denied'
  const message = error.message.trim().replace(/^error (?:calling|executing) tool [\w.-]+:\s*/i, '').replace(/^error:\s*/i, '')
  if (/\b(?:denied|forbidden|unauthori[sz]ed|not authorized|not authenticated|not signed in|not allowed|no access|lacks? access|insufficient permissions?|not have permission|authentication required|blocked by policy|request refused)\b/i.test(message) ||
    /\b(?:HTTP|status(?: code)?)\s*[:=]?\s*(?:401|403)\b/i.test(message)) return 'denied'
  // A bare 404 might refer to the whole connector. Require an explicit missing record.
  const item = message.replace(/^(?:(?:HTTP(?: error)?|status(?: code)?)\s*[:=]?\s*)?404[\s:]+/i, '')
  if (/^(?:(?:item|record|entity|object|issue|project)(?: with (?:id|identifier) [^:\n]+)? (?:was )?not found|(?:item|record|entity|object|issue|project)_not_found)(?:[.!]?\s*$|:\s*[^\n]+$)/i.test(item)) return 'missing'
  if (/^(?:(?:HTTP(?: error)?|status(?: code)?|API error)\s*[:=]?\s*)?(?:408|429|500|502|503|504)(?=$|[\s:])/i.test(message) ||
    /^(?:(?:MCP error\s+)?-32602(?=$|[\s:])|invalid (?:tool )?(?:arguments|params|parameters|input)\b|input validation (?:error|failed)\b)/i.test(message) ||
    /^(?:rate[-_ ]limit(?:ed|[-_ ](?:exceeded|reached|error))?\b|too many requests\b|transport (?:error|closed)\b|network error\b|fetch failed\b|(?:connection|request) (?:closed|reset|refused|timed out)\b|(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EPIPE)\b)/i.test(message)) return 'transient'
  return 'denied'
}

/** Never send a raw connector error (which can contain private data) through to the window. */
export function readError(message: string): Error {
  // An issue key such as ENG-403 can appear even in a timeout.
  if (/(?<!-)\b401\b|\b(unauthori[sz]ed|not authenticated|not signed in|not connected)\b/i.test(message)) {
    return new AccessError('denied', 'Check your connector connection in Codex and sign in again.')
  }
  if (/(?<!-)\b403\b|\b(forbidden|denied|no access|not authorized|request refused|not allowed|blocked by policy|declined to run)\b/i.test(message)) {
    return new AccessError('denied', 'The connector denied access.')
  }
  if (/(?<!-)\b404\b|\bnot found\b/i.test(message)) {
    return new AccessError('denied', 'The connector denied access or could not find this item. Check your connector connection in Codex.', true)
  }
  return new Error('Could not read this page from the connector. Try again.')
}

export type Row = Record<string, unknown>

function providerError(message: string): Error {
  const kind = failureKind(new ToolCallError(message))
  if (kind === 'transient') return new Error('transient')
  return new AccessError('denied', 'The connector declined this read.', kind === 'missing')
}

export function result(answer: unknown): Row {
  if (isRecord(answer)) {
    if (answer.isError === true) throw providerError(resultText(answer.content))
    const data = answer.structuredContent ?? parseJsonObject<unknown>(resultText(answer.content))
    if (isRecord(data)) return data
  }
  throw new Error('The connector returned an unreadable page.')
}

type Call = (tool: string, args: Row, variant?: number) => Promise<Row>

// Even setup failures can contain private stderr. Translate transport errors before exposing them to the view.
async function transport<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof AccessError) throw error
    if (error instanceof JsonRpcError) throw providerError(error.message)
    throw readError(error instanceof Error ? error.message : '')
  }
}

export async function connectProvider(rpc: Rpc, cwd: string, signal: AbortSignal) {
  const names = await configuredMcpServers(rpc)
  const threadId = await startEphemeralThread(rpc, cwd, Object.fromEntries(names.map(name => [name, false])))
  async function catalog() {
    signal.throwIfAborted()
    const status = await rpc('mcpServerStatus/list', { threadId, serverName: CODEX_APPS_SERVER, detail: 'toolsAndAuthOnly' }) as ListMcpServerStatusResponse
    const matches = status.data.filter(s => s.name === CODEX_APPS_SERVER)
    if (matches.length > 1) throw new ReadDenied()
    const [server] = matches
    if (server?.authStatus === 'notLoggedIn' || server?.runtimeStatus === 'authenticationRequired') {
      throw new AccessError('unavailable', 'Sign in to ChatGPT in Codex to use the connector.')
    }
    if (server?.toolsError) throw providerError(server.toolsError)
    return server?.tools
  }
  const tools = await catalog()
  const call: Call = async (tool, args) => {
    signal.throwIfAborted()
    if (!tools?.[tool]) throw new AccessError('unavailable', 'Connect the connector in Codex to use this view.')
    const answer = await transport(signal, () => rpc('mcpServer/tool/call', { threadId, server: CODEX_APPS_SERVER, tool, arguments: args }))
    signal.throwIfAborted()
    return result(answer)
  }
  return { call, tools, catalog }
}

export type VerifiedSession = { call: Call; verify(): Promise<void>; identity?(): Promise<[Row, Row]> }
export type OpenSession = (signal: AbortSignal) => Promise<VerifiedSession>
export type CodexMapping = {
  tools: string[]
  bind(client: VerifiedSession, signal: AbortSignal): VerifiedSession
}

/** Check the full catalog at both ends of a read. Link IDs never leave this closure. */
function connection(tools: Awaited<ReturnType<typeof connectProvider>>['tools'], required: string[]) {
  let link: string | undefined
  for (const name of required) {
    const tool = tools?.[name]
    if (!tool) throw new AccessError('unavailable', 'unavailable')
    const meta = tool._meta
    const hints = tool.annotations
    if (tool.name !== name || !isRecord(hints) || hints.readOnlyHint !== true || hints.destructiveHint !== false ||
      !isRecord(meta) || !trimmedText(meta.connector_id) || !trimmedText(meta.link_id)) throw new ReadDenied()
    const current = JSON.stringify([meta.connector_id, meta.link_id])
    if (link && current !== link) throw new ReadDenied()
    link = current
  }
  return link
}

async function account(session: VerifiedSession, config: ConnectorProfile): Promise<Account> {
  const [workspace, user] = session.identity ? await session.identity() : await Promise.all([
    session.call(config.name + '.' + config.workspace, {}),
    session.call(config.name + '.' + config.user, { query: 'me' }),
  ])
  if ([workspace, user].some(row => !isUuid(row.id) || ('isActive' in row && row.isActive !== true))) throw new ReadDenied()
  const prefix = config.origin + '/'
  const slug = typeof workspace.url === 'string' && workspace.url.startsWith(prefix)
    ? workspace.url.slice(prefix.length).replace(/\/$/, '') : ''
  return { workspaceId: String(workspace.id).toLowerCase(), userId: String(user.id).toLowerCase(),
    workspaceSlug: /^[a-z0-9_-]+$/i.test(slug) ? slug : null }
}

export type Connector = {
  connect(): Promise<Account>
  verify(): Promise<void>
  read(input: unknown): Promise<unknown>
  contextReader(): (input: unknown) => Promise<unknown>
}

export class ContextReadError extends Error {
  constructor() {
    super('Check the request and repeat prerequisite reads with contextRead after beginContext, including earlier pages.')
  }
}

class MissingItem extends Error {}

/** Construct only for a consented activation. The host revokes its signal on close, disable or update.
 * Each candidate owns an ephemeral provider session. No guest-provided code or profile runs here. */
export function createConnector(binary: () => Promise<string | null>, signal: AbortSignal, config: ConnectorProfile, checkAccess?: () => void, provider?: OpenSession | CodexMapping): Connector {
  const profile = compileProfile(config)
  const revoked = new AbortController()
  const stop = AbortSignal.any([signal, revoked.signal])
  let opening: ReturnType<typeof open> | undefined

  function allowed() {
    stop.throwIfAborted()
    checkAccess?.()
  }

  async function codex(stop: AbortSignal): Promise<VerifiedSession> {
    const bin = await binary()
    allowed()
    if (!bin) throw new AccessError('unavailable', 'unavailable')
    const server = await openAppServer(bin, stop, 'Orbit only reads the connector')
    const close = () => { void server.close().catch(() => {}) }
    if (stop.aborted) {
      close()
      throw new ReadDenied()
    }
    stop.addEventListener('abort', close, { once: true })
    try {
      allowed()
      const session = await connectProvider(server.rpc, server.cwd, stop)
      allowed()
      // Choose a single complete catalog before any call. Never try another mapping after a refusal.
      const mapping = typeof provider === 'object' && !profile.tools.some(name => session.tools?.[name]) ? provider : undefined
      const required = mapping?.tools ?? profile.tools
      const link = connection(session.tools, required)
      const client = { call: session.call, async verify() {
        if (connection(await session.catalog(), required) !== link) throw new ReadDenied()
      } }
      return mapping ? mapping.bind(client, stop) : client
    } catch (error) {
      stop.removeEventListener('abort', close)
      if (!stop.aborted) close()
      throw error
    }
  }

  async function open() {
    const attempt = new AbortController()
    try {
      const session = await (typeof provider === 'function' ? provider : codex)(AbortSignal.any([stop, attempt.signal]))
      allowed()
      const expected = await account(session, config)
      return { session, expected }
    } catch (error) {
      attempt.abort()
      throw error
    }
  }

  stop.addEventListener('abort', profile.clear, { once: true })

  async function guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      allowed()
      const result = await run()
      allowed()
      return result
    } catch (error) {
      if (stop.aborted) throw new ReadDenied()
      if (error instanceof ContextReadError) throw error
      if (error instanceof MissingItem) throw new Error('missing')
      const failure = error instanceof AccessError ? error
        : error instanceof JsonRpcError ? providerError(error.message) : readError(error instanceof Error ? error.message : '')
      if (error instanceof ReadDenied || (error instanceof Error && error.message === 'denied') || failure instanceof AccessError) {
        revoked.abort()
        throw new Error(failure instanceof AccessError ? failure.kind : 'denied')
      }
      throw new Error('transient')
    }
  }

  async function check() {
    if (!opening) throw new ReadDenied()
    const { session, expected } = await opening
    allowed()
    await session.verify()
    allowed()
    const actual = await account(session, config)
    if (actual.workspaceId !== expected.workspaceId ||
      actual.userId !== expected.userId || actual.workspaceSlug !== expected.workspaceSlug) throw new ReadDenied()
    allowed()
    return { session, expected }
  }

  function reader(rules: ReturnType<typeof compileProfile>) {
    return (input: unknown) => guard(async () => {
      let request
      try {
        request = rules.request(input)
      } catch (error) {
        if (rules !== profile && error instanceof ReadDenied) throw new ContextReadError()
        throw error
      }
      const { operation, args } = request
      const { session, expected } = await check()
      allowed()
      // The verified account already contains the only approved workspace and self fields.
      if (operation === config.user || operation === config.workspace) return rules.projectResponse(request, {}, expected)
      const data = await session.call(`${config.name}.${operation}`, args, request.index).catch(error => {
        if (error instanceof AccessError && error.itemOnly) {
          return null
        }
        throw error
      })
      // An inaccessible item is local only if the account and link remain valid.
      await check()
      if (!data) throw new MissingItem()
      return rules.projectResponse(request, data, expected)
    })
  }

  return {
    connect: () => guard(async () => {
      if (opening) return { ...(await check()).expected }
      opening = open().catch(error => {
        opening = undefined
        throw error
      })
      return { ...(await opening).expected }
    }),
    verify: () => guard(async () => { await check() }),
    read: reader(profile),
    // Share the verified connection, but start with the same empty selector and cursor state as Send.
    contextReader: () => reader(compileProfile(config)),
  }
}
