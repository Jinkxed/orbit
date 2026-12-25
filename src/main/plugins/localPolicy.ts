import { createHash } from 'node:crypto'
import { profilePayload } from './profilePayload'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

// Only reviewed implementations can share a local approval. An unreviewed build
// falls back to exact source binding. Independent signatures always use the full source.
const reviewed = '82a4f290170b7529b661a4c4690e668469df38b497c6a52f7bcc93e51cb1399c'
export const localPolicy = digest(profilePayload) === reviewed ? 'orbit-connector-access-v1' : profilePayload

// Older local seals hashed the entire source and the manifest together. Recover the
// two exact historical inputs. These strings never execute or authorize a different
// manifest. Any drift in either reconstruction fails its independent digest check.
function previousPolicies() {
  const [validation, transport, projection, rules, references, cards, drafts, connections, mapping, managed, protocol] =
    JSON.parse(profilePayload) as string[]
  const kind = transport.slice(transport.indexOf('/** Only explicit,'), transport.indexOf('/** Never send a raw'))
  const oldKind = kind
    .replace(/  \/\/ A bare 404[^\n]+\n  const item = [^\n]+\n/, '')
    .replace('.test(item)', '.test(message)')
    .replaceAll('object|issue|project)', 'object)')
    .replace('export function', 'function')
    .replace('a connector session', 'a managed session')
  const oldManaged = managed
    .replace('import { AccessError, failureKind, readError }', "import { ToolCallError } from '../sites/mcp/types'\nimport { AccessError, readError }")
    .replace('/** Host-only access', oldKind + '/** Host-only access')
  const oldTransport = transport
    .replace(kind, '')
    .replace('import { resultText, ToolCallError }', 'import { resultText }')
    .replace("import { JsonRpcError } from '../providers/jsonrpc'\n", '')
    .replace(/function providerError[\s\S]+?\n}\n\n/, '')
    .replace('    if (error instanceof JsonRpcError) throw providerError(error.message)\n', '')
    .replace(/\n        : error instanceof JsonRpcError[^\n]+ : readError/, ' : readError')
    .replaceAll('providerError(', 'readError(')
    .replace(/  if \(\/\(\?<\!-\).*403[\s\S]+?not found\\b\/i.test\(message\)\) \{/,
      String.raw`  if (/(?<!-)\b(403|404)\b|\b(forbidden|not found|permission denied|access denied|no access)\b/i.test(message)) {`)
    .replace(/    const matches = status.data.filter[^\n]+\n.*\n.*const \[server\] = matches/,
      '    const server = status.data.find(s => s.name === CODEX_APPS_SERVER)')
    .replace(/export type CodexMapping = \{[^}]+}\n/, '')
    .replace('OpenSession | CodexMapping', 'OpenSession')
    .replace(/      \/\/ Choose a single complete catalog[^\n]+\n.*\n.*\n/, '')
    .replace('const client = { call: session.call', 'return { call: session.call')
    .replaceAll(', required) !== link', ', profile.tools) !== link')
    .replace('connection(session.tools, required)', 'connection(session.tools, profile.tools)')
    .replace(/      return mapping \? mapping.bind[^\n]+\n/, '')
    .replace("typeof provider === 'function' ? provider : codex", 'provider ?? codex')
  const oldConnections = connections
    .replace("import type { Connector } from './connector'\nimport { codexConnector } from './codexReads'",
      "import { createConnector, type Connector } from './connector'")
    .replace('host.connector ?? codexConnector', 'host.connector ?? createConnector')
  const oldMapping = mapping
    .replace("items.length > read.pageSize) {", "items.length > read.pageSize ||\n        typeof totalCount !== 'number' || !Number.isSafeInteger(totalCount) || totalCount < skip + items.length) {")
    .replace(/    const end = skip \+ items.length\n[\s\S]+?Missing provider page boundary'\)/, '    more = skip + items.length < totalCount')
    .replace(/export function managedTools[\s\S]+?\n}\n\n/, '')
    .replace('    const tools = managedTools(config)', `    const tools = new Set([provider.tool])
    for (const op of config.operations) for (const variant of op.variants) {
      if (variant.claude) tools.add(variant.claude.tool)
    }`)
  const previous = JSON.stringify([validation, oldTransport, projection, rules, references, cards, drafts, oldConnections, oldMapping, oldManaged, protocol])
  const beforeCache = previous
    .replace(/export function savedConnectionRevision[^}]+}\\n\\n/, '')
    .replace('savedConnectionRevision(db, source) !== revision', 'saved(db, source)?.revision !== revision')
  return [
    ...(digest(previous) === '4e7fb6f2ec1d4db53fd54e4336a0e4a807f6ce164d701b4f9d03a6d6ea6dee51' ? [previous] : []),
    ...(digest(beforeCache) === '4cdd276fe5add4e075423a117a16e70d53dac27e77561598fe6f1d7739a16085' ? [beforeCache] : []),
  ]
}

export const legacyPolicies = localPolicy === profilePayload ? [] : previousPolicies()
