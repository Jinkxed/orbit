import { isRecord, isUuid } from '../../shared/guards'
import { isTicketId } from '../../shared/tickets'
import { isIssueUrl } from './parse'

export interface LinearIdentity {
  accountId: string
  account: string
  workspaceId: string
  workspace: string
}

export interface LinearIssue {
  id: string
  identifier: string
  title: string
  url: string | null
  stateName: string
  updatedAt: string | null
  team: string
  creator: string
  state: string
  stateType: string
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('Linear returned an incomplete response.')
  return value
}

function id(value: unknown): string {
  if (!isUuid(value)) throw new Error('Linear returned an invalid identity.')
  return value.toLowerCase()
}

function label(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error('Linear returned an invalid label.')
  }
  return value.slice(0, 300)
}

function issue(value: unknown): LinearIssue {
  const row = record(value)
  const state = record(row.state)
  const identifier = row.identifier
  if (!isTicketId(identifier)) throw new Error('Linear returned an invalid ticket identifier.')
  const url = typeof row.url === 'string' && isIssueUrl(row.url, identifier) ? row.url : null
  const updatedAt = typeof row.updatedAt === 'string' && Number.isFinite(Date.parse(row.updatedAt)) ? row.updatedAt : null
  return {
    id: id(row.id), identifier, title: label(row.title), url, updatedAt, stateName: label(state.name), team: id(record(row.team).id),
    creator: id(record(row.creator).id), state: id(state.id), stateType: label(state.type),
  }
}

const issueFields = 'id identifier title url updatedAt team { id } creator { id } state { id name type }'

export function linearClient(key: string, fetchImpl: typeof fetch = fetch) {
  // Return only validated fields and sanitized errors. GraphQL error text can echo request data.
  async function call(query: string, variables: Record<string, unknown>, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(15_000)
    const response = await fetchImpl('https://api.linear.app/graphql', {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }).catch(() => { throw new Error('Linear could not be reached or the request was interrupted.') })
    if (response.status === 401 || response.status === 403) throw new Error('Linear refused this connection or action.')
    if (!response.ok) throw new Error(`Linear answered with HTTP ${response.status}.`)
    const envelope = record(await response.json().catch(() => null))
    if (Array.isArray(envelope.errors) && envelope.errors.length) throw new Error('Linear refused or could not complete the operation.')
    return record(envelope.data)
  }

  function mutation(data: Record<string, unknown>, field: string) {
    const result = record(data[field])
    if (result.success !== true) throw new Error('Linear did not confirm the operation.')
    return result
  }

  async function completedStates(team: string, signal?: AbortSignal) {
    const data = await call(`query($team: String!) { team(id: $team) {
      id name states(first: 50, filter: { type: { eq: "completed" } }) { nodes { id name type team { id } } }
    } }`, { team }, signal)
    const actual = record(data.team)
    const nodes = record(actual.states).nodes
    if (id(actual.id) !== team || !Array.isArray(nodes) || nodes.length > 50) throw new Error('Linear returned a different team or invalid statuses.')
    const statuses = nodes.map((node) => {
      const state = record(node)
      if (state.type !== 'completed' || id(record(state.team).id) !== team) throw new Error('Linear returned a status from a different team or workflow.')
      return { id: id(state.id), name: label(state.name) }
    })
    return { team: label(actual.name), statuses }
  }

  return {
    async identity(signal?: AbortSignal): Promise<LinearIdentity> {
      const data = await call('query { viewer { id name } organization { id name } }', {}, signal)
      const viewer = record(data.viewer)
      const organization = record(data.organization)
      return { accountId: id(viewer.id), account: label(viewer.name), workspaceId: id(organization.id), workspace: label(organization.name) }
    },
    completedStates,
    async verifyDestination(team: string, completed: string, signal?: AbortSignal) {
      const destination = await completedStates(team, signal)
      if (!destination.statuses.some((status) => status.id === completed)) {
        throw new Error('The configured Linear status must be a completed status in the configured team.')
      }
      return destination.team
    },
    async read(issueId: string, signal?: AbortSignal) {
      return issue((await call(`query($id: String!) { issue(id: $id) { ${issueFields} } }`, { id: issueId }, signal)).issue)
    },
    async create(teamId: string, title: string, description: string, signal?: AbortSignal) {
      const data = await call(`mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${issueFields} } } }`,
        { input: { teamId, title, description } }, signal)
      return issue(mutation(data, 'issueCreate').issue)
    },
    async complete(issueId: string, stateId: string, signal?: AbortSignal) {
      const data = await call(`mutation($id: String!, $state: String!) { issueUpdate(id: $id, input: { stateId: $state }) { success issue { ${issueFields} } } }`,
        { id: issueId, state: stateId }, signal)
      return issue(mutation(data, 'issueUpdate').issue)
    },
    async comment(issueId: string, body: string, signal?: AbortSignal) {
      const data = await call('mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }',
        { input: { issueId, body } }, signal)
      id(record(mutation(data, 'commentCreate').comment).id)
    },
  }
}

export type LinearClient = ReturnType<typeof linearClient>
