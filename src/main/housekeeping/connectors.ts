import type { HousekeepingTask } from './types'

/**
 * The connector servers a Claude lookup may use, and the exact read tools allowed on each. Read-only is never
 * inferred from a tool name: each list was enumerated from the live tool list on 2026-11-25 (docs/feasibility.md,
 * Housekeeping). Any connected server outside these families is denied outright.
 */
export interface ConnectorFamily {
  name: string
  /** Matches the server name in tool-name form (`claude.ai Slack` -> `claude_ai_Slack`). */
  server: RegExp
  readTools: readonly string[]
}

export const CONNECTOR_FAMILIES: readonly ConnectorFamily[] = [
  {
    name: 'Slack',
    server: /slack/i,
    readTools: [
      // claude.ai Slack
      'slack_read_canvas',
      'slack_read_channel',
      'slack_read_thread',
      'slack_read_user_profile',
      'slack_search_channels',
      'slack_search_public',
      'slack_search_public_and_private',
      'slack_search_users',
      // local @modelcontextprotocol/server-slack
      'slack_get_channel_history',
      'slack_get_thread_replies',
      'slack_get_user_profile',
      'slack_get_users',
      'slack_list_channels',
    ],
  },
  {
    name: 'Linear',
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
  },
  // The claude.ai Gmail connector was not connected when the list was made, so it has no tools yet; Gmail reads
  // go through the Google Workspace server below.
  { name: 'Gmail', server: /gmail/i, readTools: [] },
  {
    name: 'Granola',
    server: /granola/i,
    readTools: [
      'get_meeting_attachment',
      'get_meeting_transcript',
      'get_meetings',
      'list_meeting_folders',
      'search_meetings',
      'search_transcripts',
    ],
  },
  {
    name: 'Google Drive',
    server: /google[_-]?drive/i,
    readTools: [
      'get_file_metadata',
      'get_file_permissions',
      'list_file_revisions',
      'list_recent_files',
      'read_file_content',
      'search_files',
    ],
  },
  {
    name: 'Google Workspace',
    server: /google[_-]?workspace/i,
    readTools: [
      'get_contact',
      'get_doc_content',
      'get_drive_file_content',
      'get_events',
      'get_gmail_message_content',
      'get_gmail_messages_content_batch',
      'get_gmail_thread_content',
      'get_gmail_threads_content_batch',
      'get_presentation',
      'get_spreadsheet_info',
      'get_task',
      'get_task_list',
      'list_calendars',
      'list_contacts',
      'list_docs_in_folder',
      'list_document_comments',
      'list_drive_items',
      'list_gmail_labels',
      'list_spreadsheets',
      'list_task_lists',
      'list_tasks',
      'read_sheet_values',
      'search_contacts',
      'search_docs',
      'search_drive_files',
      'search_gmail_messages',
      'search_messages',
    ],
  },
]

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

/** Narrows a call to some read tools of one family: every other server is denied whole, the family's other read tools by name. */
export interface ConnectorScope {
  family: ConnectorFamily['name']
  tools: readonly string[]
}

/**
 * The housekeeping tasks that load connectors (Claude only), each with its scope; null allows every family's read
 * tools. Every other task loads none.
 */
const CONNECTOR_TASKS: Partial<Record<HousekeepingTask, ConnectorScope | null>> = {
  lookup: null,
  tickets: { family: 'Linear', tools: ['get_issue', 'list_issues'] },
}

export const usesConnectors = (task: HousekeepingTask): boolean => task in CONNECTOR_TASKS
export const connectorScope = (task: HousekeepingTask): ConnectorScope | null => CONNECTOR_TASKS[task] ?? null

/** The --allowedTools and --disallowedTools entries for a connector call, given the connected servers. */
export function connectorPermissions(servers: string[], scope: ConnectorScope | null = null): ConnectorPermissions {
  const allowed: string[] = []
  const denied: string[] = []
  for (const server of servers) {
    const family = CONNECTOR_FAMILIES.find((f) => f.server.test(server))
    if (!family || (scope && family.name !== scope.family)) {
      denied.push(`mcp__${server}`)
      continue
    }
    for (const tool of family.readTools) {
      if (!scope || scope.tools.includes(tool)) allowed.push(`mcp__${server}__${tool}`)
      else denied.push(`mcp__${server}__${tool}`)
    }
    denied.push(...WRITE_VERBS.map((v) => `mcp__${server}__*${v}*`))
  }
  return { allowed, denied }
}
