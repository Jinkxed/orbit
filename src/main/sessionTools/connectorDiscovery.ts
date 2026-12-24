import type { DatabaseSync } from 'node:sqlite'
import { isCliProvider, type CliProvider } from '../../shared/types'
import type { ConnectorHint } from '../providers/types'
import { stmt } from '../store/db'
import { connectorRestriction, REFUSAL } from '../tickets/policy'

// Only public service names can appear in a listing. An exact lookup can match a
// private server too, but neither its name nor any provider text goes into the reply.
const services = [
  'Asana', 'Dropbox', 'Figma', 'GitHub', 'GitLab', 'Gmail', 'Google Calendar', 'Google Drive',
  'Google Sheets', 'Jira', 'Linear', 'Microsoft Teams', 'Notion', 'Outlook', 'Slack', 'Zoom',
]
const key = (name: string) => name.trim().toLowerCase().replace(/[ _-]+/g, ' ')
const labels = new Map(services.map(name => [key(name), name]))
const pageSize = 5
const verify = 'Unverified means incomplete evidence, neither permission nor refusal. ' +
  'Use this session’s provider tools and tool search for the exact operation. Where allowed, use read-only checks for the account and scope. ' +
  'A successful read cannot prove write access. Respect known refusals and never retry a refused operation.'

export type ConnectorSource = (runId: string, provider: CliProvider) => Promise<readonly ConnectorHint[] | undefined>

/** Never probe other providers, launch an MCP server or persist a connector catalog. */
export async function discoverConnectors(
  db: DatabaseSync, runId: string, args: Record<string, unknown>, snapshot: ConnectorSource, signal?: AbortSignal,
): Promise<string> {
  const caller = () => stmt(db, 'SELECT provider, native_ref, folder FROM runs WHERE id = ?').get(runId)
  signal?.throwIfAborted()
  const run = caller()
  if (!run || !isCliProvider(run.provider)) throw new Error('No local Orbit session for discovery.')
  const provider = run.provider
  const requested = key(String(args.service))
  const list = args.service === '*'
  const page = typeof args.page === 'number' ? args.page : 1
  const session = typeof run.native_ref === 'string' ? { provider, nativeRef: run.native_ref } : null
  const folder = typeof run.folder === 'string' ? run.folder : null
  const operation = typeof args.operation === 'string' ? args.operation : undefined
  const blocked = (note: string) => JSON.stringify({ provider, access: note === REFUSAL ? 'denied' : 'unverified', matches: [], note })
  const before = list ? undefined : connectorRestriction(db, session, runId, folder)
  if (before?.blocks(requested, operation)) return blocked(before.note)
  const hints = await snapshot(runId, provider).catch(() => undefined)
  signal?.throwIfAborted()
  const current = caller()
  if (!current || current.provider !== provider || current.native_ref !== run.native_ref || current.folder !== run.folder) {
    throw new Error('Session changed during discovery.')
  }
  const restriction = connectorRestriction(db, session, runId, folder)
  if (!list && restriction?.blocks(requested, operation)) return blocked(restriction.note)
  const grouped = new Map<string, ConnectorHint | null>()
  for (const hint of hints ?? []) {
    const name = key(hint.name)
    if (list ? !labels.has(name) : name !== requested) continue
    // Ambiguous labels cannot establish a particular account's status.
    grouped.set(name, grouped.has(name) ? null : hint)
  }
  const names = list
    ? [...labels.keys()].filter(name => grouped.has(name) && !restriction?.blocks(name))
    : [requested]
  const start = (page - 1) * pageSize
  const matches = names.slice(start, start + pageSize).map(name => {
    const hint = grouped.get(name)
    const operationListed = typeof args.operation === 'string' && hint?.enabled !== false && hint?.callable !== false
      && hint?.tools?.includes(args.operation)
    return {
      service: labels.get(name) ?? 'Requested service',
      observed: grouped.has(name),
      evidence: hint === null ? 'ambiguous' : !hint ? 'none' : hint.tools ? 'tools' : 'service',
      enabled: hint?.enabled ?? null,
      needsAuth: hint?.needsAuth ?? null,
      anyToolCallable: hint?.callable ?? null,
      operation: operationListed ? 'listed' : 'unverified',
      access: hint?.needsAuth || hint?.enabled === false || hint?.callable === false ? 'setup' : 'unverified',
    }
  })
  return JSON.stringify({
    provider, matches,
    nextPage: start + pageSize < names.length ? page + 1 : undefined,
    trackerRestriction: restriction?.note,
    note: !list && matches[0]?.access === 'setup'
      ? 'This connector needs setup or has no callable tools. Check the provider’s configuration. Respect any refusal.'
      : verify,
  })
}
