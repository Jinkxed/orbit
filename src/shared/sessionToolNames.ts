/** Wire names shared by the registry and the local MCP server. Approval is independent. */
export const START_TOOL = 'start_side_session'
export const PARENT_TOOL = 'start_parent_session'
export const LIST_TOOL = 'list_side_sessions'
export const COST_TOOL = 'session_cost'
export const SEND_TOOL = 'send_to_session'
export const WAIT_TOOL = 'wait_for_session'
export const READ_TOOL = 'read_session'
export const PLAN_TOOL = 'draft_agent'
export const DRAFT_TOOL = 'draft_pr_reviewer'
export const NOTIFY_TOOL = 'notify'
export const REMINDER_TOOL = 'set_reminder'
export const CAPABILITIES_TOOL = 'orbit_capabilities'
export const UPDATE_STATUS_TOOL = 'orbit_update_status'
export const UPDATE_CHECK_TOOL = 'check_orbit_update'
export const UPDATE_RESTART_TOOL = 'request_orbit_restart'
export const PROJECT_APPROVAL_TOOL = 'request_project_tracker_approval'
export const TRACKER_POLICY_TOOL = 'tracker_permissions'
export const LINEAR_CREATE_TOOL = 'create_linear_ticket'
export const LINEAR_COMPLETE_TOOL = 'complete_linear_ticket'

export const MANAGED_TOOLS = {
  list: 'list_managed_agents',
  read: 'read_managed_agent',
  verify: 'verify_managed_agent',
  request: 'request_managed_agent_action',
} as const
