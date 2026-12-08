import type { HousekeepingTask } from './types'

/**
 * The one connector a Claude housekeeping call may use, Linear (for the ticket refresh): its server, matched in tool-name
 * form (`claude.ai Linear` -> `claude_ai_Linear`), and its read tools. Read-only is never inferred from a tool name: the
 * list was enumerated from the live tool list on 2026-11-25 (docs/feasibility.md, Housekeeping). Any other connected
 * server is denied outright.
 */
export const LINEAR = {
  server: /linear/i,
  readTools: [
    'get_attachment',
    'get_diff',
    'get_diff_threads',
    'get_document',
    'get_initiative',
    'get_issue',
    'get_issue_status',
    'get_milestone',
    'get_notifications',
    'get_project',
    'get_release',
    'get_release_note',
    'get_team',
    'get_template',
    'get_user',
    'get_workspace',
    'list_comments',
    'list_custom_views',
    'list_cycles',
    'list_diffs',
    'list_documents',
    'list_initiative_labels',
    'list_initiatives',
    'list_issue_labels',
    'list_issue_statuses',
    'list_issues',
    'list_milestones',
    'list_project_labels',
    'list_projects',
    'list_release_notes',
    'list_releases',
    'list_teams',
    'list_users',
    'search_documentation',
  ],
} as const

/** The Linear reads the ticket refresh may call; Linear's other read tools are denied by name. */
export const TICKET_READS: readonly string[] = ['get_issue', 'list_issues']

/** Denied on every allowed connector server, so an allow rule loaded from user settings cannot reopen a write. */
export const WRITE_VERBS = [
  'send',
  'create',
  'update',
  'delete',
  'post',
  'mark',
  'archive',
  'save',
  'schedule',
  'reply',
  'share',
  'trash',
  'modify',
  'draft',
  'manage',
  'merge',
  'resolve',
  'submit',
  'set',
  'copy',
  'insert',
  'import',
  'run',
  'add',
  'remove',
  'restore',
  'retire',
  'move',
  'upload',
  'sign_out',
  'request',
  'generate',
  'give',
  'apply',
  'format',
  'replace',
] as const

export interface ConnectorPermissions {
  allowed: string[]
  denied: string[]
}

/** Whether a housekeeping task loads connectors (Claude only): the ticket refresh alone. */
export const usesConnectors = (task: HousekeepingTask): boolean => task === 'tickets'

/**
 * The --allowedTools and --disallowedTools entries for the ticket refresh, given the connected servers: TICKET_READS on
 * each Linear server, Linear's other read tools and its write verbs denied by name, every other server denied whole.
 */
export function connectorPermissions(servers: string[]): ConnectorPermissions {
  const allowed: string[] = []
  const denied: string[] = []
  for (const server of servers) {
    if (!LINEAR.server.test(server)) {
      denied.push(`mcp__${server}`)
      continue
    }
    for (const tool of LINEAR.readTools) {
      if (TICKET_READS.includes(tool)) allowed.push(`mcp__${server}__${tool}`)
      else denied.push(`mcp__${server}__${tool}`)
    }
    denied.push(...WRITE_VERBS.map((v) => `mcp__${server}__*${v}*`))
  }
  return { allowed, denied }
}
