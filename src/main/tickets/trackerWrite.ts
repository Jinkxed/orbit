import { isRecord, isUuid } from '../../shared/guards'

// Only these categories can leave an adapter or be read back into provider context.
// Never persist a connector label, argument, account, error message or raw tool name.
const operations = ['ticket creation', 'ticket change', 'ticket deletion', 'project creation', 'project change',
  'project deletion', 'comment', 'tracker approval', 'cost disclosure'] as const
export type TrackerWrite = typeof operations[number]
export const verifiedOperation = (value: string | null) => operations.find(operation => operation === value)

const tracker = /(?:^|[ _/.-])(?:linear|jira|notion|github|gitlab|asana)(?:[ _/.-]|$)/
const linear = /(?:^|[ _/.-])linear(?:[ _/.-]|$)/

const orbitName = (name: string) => name.replace(/^(?:mcp__orbit__|mcp_orbit_|orbit\.)/i, '').toLowerCase()

// Older sessions can still name these removed tools in a denial or a worker requirement.
export function retiredTrackerTool(name: string): TrackerWrite | undefined {
  const bare = orbitName(name)
  if (bare === 'create_linear_ticket') return 'ticket creation'
  if (bare === 'complete_linear_ticket') return 'ticket change'
}

// A connector's configured server name can itself contain words like "PR review".
export function codeReviewOperation(name: string, server?: unknown): boolean {
  let operation = name.replace(/^mcp__.+?__/i, '')
  if (typeof server === 'string' && operation.toLowerCase().startsWith(server.toLowerCase() + '.')) {
    operation = operation.slice(server.length + 1)
  }
  return /pullrequest|mergerequest|reviewcomment|pendingreview|prcomment|prreview/i.test(operation.replace(/[_ ./-]/g, ''))
}

/** Classify a structured decision only. A failed call or a discovery hint is not a decision. */
export function trackerWrite(name: unknown, context: { server?: unknown; connector?: unknown; input?: unknown } = {}): TrackerWrite | undefined {
  if (typeof name !== 'string') return
  const tool = name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()
  const bare = orbitName(tool)
  if (bare === 'request_project_tracker_approval') return 'tracker approval'
  if (bare === 'session_cost') return 'cost disclosure'
  const retired = retiredTrackerTool(tool)
  if (retired) return retired

  const { server, connector, input } = context
  const namespace = [server, connector, tool].filter(v => typeof v === 'string').join('/').toLowerCase()
  const compact = tool.replace(/[_ .-]/g, '')
  // Declining a code review action must not disable unrelated tracker work.
  if (codeReviewOperation(name, server)) return
  // Claude can expose a managed issue tool under an opaque server UUID.
  const opaqueIssue = isUuid(tool.split('__')[1]) && /^mcp__[^_]+__(?:save|create|update|delete)_issue$/.test(tool)
  if (!tracker.test(namespace) && !opaqueIssue) return
  if ((opaqueIssue || linear.test(namespace)) && compact.endsWith('saveissue') && isRecord(input)) {
    return typeof input.id === 'string' && input.id ? 'ticket change' : 'ticket creation'
  }
  if (linear.test(namespace)) {
    if (compact.endsWith('createproject')) return 'project creation'
    if (compact.endsWith('deleteproject')) return 'project deletion'
    if (/(?:update|save|restore)project$|(?:create|update|delete)project(?:milestone|update)$/.test(compact)) return 'project change'
  }
  if (/(?:create|add)(?:issue|ticket|task)$/.test(compact)) return 'ticket creation'
  if (/delete(?:issue|ticket|task)$/.test(compact)) return 'ticket deletion'
  if (/(?:post|create|update|add|edit|resolve|unresolve|delete)(?:issue)?comment$/.test(compact)) return 'comment'
  if (/(?:save|update|close|complete|reopen|restore|transition|write)(?:issue|ticket|task)$/.test(compact)) return 'ticket change'
  // Preserve provider-specific operations such as jira.add_issue_comment and notion.update_page.
  if (/(?:create|save|update|comment|close|complete|delete|transition|write|add)[_ -].*(?:ticket|issue|comment|page)|(?:issue|ticket|comment)[_ -].*(?:create|save|update|close|delete|write|add)/.test(tool)) return 'ticket change'
}
