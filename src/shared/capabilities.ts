import {
  CAPABILITIES_TOOL, COST_TOOL, DRAFT_TOOL, LIST_TOOL, MANAGED_TOOLS,
  NOTIFY_TOOL, PARENT_TOOL, PLAN_TOOL, PREFERENCES_TOOL, PROJECT_APPROVAL_TOOL, READ_TOOL, REMINDER_TOOL, SEND_TOOL, START_TOOL, TRACKER_POLICY_TOOL,
  UPDATE_CHECK_TOOL, UPDATE_RESTART_TOOL, UPDATE_STATUS_TOOL, WAIT_TOOL,
} from './sessionToolNames'
import { isHookProvider } from './approvalHook'
import { isChromeProvider } from './chrome'
import { PROVIDER_TRAITS } from './providerTraits'
import type { Provider } from './types'
import { feature, type Approval, type Capability } from './capabilityDefinition'
import { desktopCapabilities } from './desktopCapabilities'

export type { Capability, CapabilityDestination } from './capabilityDefinition'

const tool = 'Orbit tool'
const running = 'An active Orbit session with the tool listed.'
const agent = 'Choose a local project folder and a model in Agents.'
const tracker = 'Check ticket permissions and the current destination first.'
const refusal = 'A provider refusal stops the operation. Never change accounts or retry elsewhere.'

/** Only reviewed public metadata. Never interpolate provider, plugin, account or session text here. */
export const CAPABILITIES = [
  feature('managed-history', 'Orbit', 'Compare previous reports', 'last check prior reports history continuity baseline briefing recurring results', 'agents',
    'Compare with the last completed check in this managed conversation.', 'Use the same managed conversation and comparable evidence.',
    'A first or detached run may have no baseline. Check again after changing folder or model. Say when evidence is missing.', 'scope', ['managed-schedule', READ_TOOL]),
  feature('managed-schedule', 'Orbit', 'Schedule recurring checks', 'weekly checks daily routine weekday morning briefing repeat scheduled reports automation', 'agents',
    'Use a local Orbit Managed schedule and its conversation for recurring work.', agent,
    'Review the schedule before enabling it. Orbit must be running on this Mac.', 'review', [PLAN_TOOL, 'managed-history', REMINDER_TOOL]),
  feature(REMINDER_TOOL, tool, 'Set a one-time reminder', 'remind me later tomorrow reschedule task alert follow up reminders', 'tasks',
    'List pending reminders and reuse a related task before setting a local reminder.', running,
    'Confirm the saved local time and zone. For recurring work use an agent.', 'scope', ['managed-schedule', NOTIFY_TOOL]),
  feature(NOTIFY_TOOL, tool, 'Send a notification', 'notify ping alert desktop tell me when done notifications', 'general',
    'Notify the user when requested or when background work finishes or needs attention.', 'Allow notifications for Orbit on this Mac.',
    'Delivery depends on system settings. This does not send an external message.', 'scope', [REMINDER_TOOL]),
  feature(READ_TOOL, tool, 'Read a previous session', 'conversation transcript latest answer past sessions chat history', 'export',
    'Read a reply or transcript by session link or title.', 'Use a session on this card or in scope, or one the user explicitly names this turn.',
    'A title match alone cannot expand access.', 'scope', ['managed-history', LIST_TOOL]),
  feature(START_TOOL, tool, 'Delegate a task', 'delegate parallel start worker side session independent review', 'delegation',
    'Start a worker with its own instructions.', 'Use an eligible provider, model and folder. Declare required commands and capabilities.',
    'Delegation limits and project permissions apply. Browser sign-in must be verified separately.', 'scope', [LIST_TOOL, 'browser']),
  feature(PARENT_TOOL, tool, 'Start an independent parent session', 'top level standalone lead new card handoff', 'delegation',
    'Hand work to a new session on its own card, even from a child or delegated worker.',
    'Only on a direct request this turn in the Orbit composer, outside a Shift. Review the project and model.',
    'It receives only the handoff prompt. This does not grant follow-up access.', 'review', [START_TOOL, SEND_TOOL]),
  feature(LIST_TOOL, tool, 'List side sessions', 'children workers progress delegation', 'delegation',
    'See the sessions started here and their latest replies.', running, 'Only related sessions are listed.', 'scope', [WAIT_TOOL, READ_TOOL]),
  feature(SEND_TOOL, tool, 'Continue a session', 'handoff follow up message worker steer', 'delegation',
    'Send a follow-up to a permitted session.', 'Use a related session or a target the user explicitly named.',
    'Check for uncertain delivery before retrying.', 'scope', [WAIT_TOOL, READ_TOOL]),
  feature(WAIT_TOOL, tool, 'Wait for a session', 'wait worker reply finish result', 'delegation',
    'Collect the reply when an assigned turn ends.', running, 'A long wait may return while the worker is still running.', 'scope', [LIST_TOOL]),
  feature(COST_TOOL, tool, 'Check session usage', 'cost spending tokens estimate Copilot credits', 'general',
    'Inspect session cost estimates or reported Copilot tokens and credits.', running, 'Usage may be partial. Never copy the result into a tracker.', 'scope', [TRACKER_POLICY_TOOL], 2),
  feature(PLAN_TOOL, tool, 'Draft a managed agent', 'create assistant migrate interview template agent builder', 'agents',
    'Save editable instructions for review. Use native schedules and conversation history.', running,
    'A draft does not grant access, schedule work or run the job.', 'scope', ['managed-schedule', 'managed-history']),
  feature(DRAFT_TOOL, tool, 'Draft a pull request reviewer', 'github pull request pr review', 'agents',
    'Prepare a private read-only reviewer for newly opened pull requests.', 'Review repository scope and access.',
    'No subscription starts from the draft.', 'review', [PLAN_TOOL]),
  feature(MANAGED_TOOLS.list, tool, 'Find managed agents', 'list agents drafts existing automation', 'agents',
    'Find agents before editing or configuring them.', 'Choose the intended project.', 'Results depend on project scope.', 'scope', [MANAGED_TOOLS.read]),
  feature(MANAGED_TOOLS.read, tool, 'Inspect agent instructions', 'read existing draft agent settings', 'agents',
    'Read the selected managed agent and its setup.', 'Use its current ID and revision in the intended project.',
    'A saved definition does not establish that it can run.', 'scope', [MANAGED_TOOLS.verify]),
  feature(MANAGED_TOOLS.verify, tool, 'Verify agent setup', 'verify active enabled local schedule status', 'agents',
    'Check saved state and local setup after a change.', 'Use the current draft revision.', 'A configured schedule cannot prove delivery.', 'scope', ['managed-history']),
  feature(MANAGED_TOOLS.request, tool, 'Change a managed agent', 'edit migrate configure run enable pause move schedule', 'agents',
    'Propose or apply the requested change to the selected agent.', 'Read the current revision and confirm project scope.',
    'Investigations preserve timing by default and require composer review. Otherwise ask explicitly or review. Verify the result.', 'review', [MANAGED_TOOLS.verify, 'managed-schedule'], 2),
  feature(MANAGED_TOOLS.repair, tool, 'Repair an agent’s project folder', 'restore missing changed folder reapprove investigation', 'agents',
    'Propose a trusted folder and optionally resume the saved schedule.', 'Start Investigate on a failure with an unverified project.',
    'Only the affected agent is eligible. Requires composer approval and never retries the failed run.', 'review', ['managed-failure', MANAGED_TOOLS.verify]),
  feature(PREFERENCES_TOOL, tool, 'How Orbit works', 'configure change settings preferences onboarding defaults behavior automatically close tickets delegation notifications schedule', 'behavior',
    'Describe your preferences in a session and review the changes on this Mac.', 'Ask in the Mac composer in a top-level session or open Settings → How Orbit works.',
    'Requires confirmation on this Mac. Automatic ticket management allows all six actions, including sharing conversation content and deleting tickets.', 'review', ['delegation-settings', 'task-preferences', 'shift-schedule', TRACKER_POLICY_TOOL], 2),
  feature(TRACKER_POLICY_TOOL, tool, 'Check tracker permissions', 'tracker restrictions destination policy ticket Linear project matching', 'behavior',
    'Read ticket handling and completion preferences and restrictions before working with a tracker, including guidance on matching existing projects and optional Linear issue estimates.',
    running, refusal, 'none', [PROJECT_APPROVAL_TOOL, PREFERENCES_TOOL], 7),
  feature(PROJECT_APPROVAL_TOOL, tool, 'Review project tracker access', 'routine issues permissions approval', 'behavior',
    'Confirm the project destination in automatic mode or request routine project permissions when needed.', tracker, refusal, 'review', [TRACKER_POLICY_TOOL], 2),
  feature(UPDATE_STATUS_TOOL, tool, 'Check the installed version', 'running release version update status', 'general',
    'Read the current Orbit update status.', running, 'A staged update needs a restart.', 'none', [UPDATE_CHECK_TOOL]),
  feature(UPDATE_CHECK_TOOL, tool, 'Look for an update', 'check new releases download update', 'general',
    'Request an update check.', 'Use a build with updates enabled.', 'A check needs network access.', 'scope', [UPDATE_STATUS_TOOL]),
  feature(UPDATE_RESTART_TOOL, tool, 'Restart after an update', 'apply staged version restart update', 'general',
    'Request a restart when idle.', 'Use the exact staged version from an active top-level session.',
    'Wait for confirmation and verify the running version after reopening.', 'review', [UPDATE_STATUS_TOOL]),
  feature(CAPABILITIES_TOOL, tool, 'Find Orbit features', 'discover what can orbit do availability alternatives', 'general',
    'Look up a workflow by topic or ID.', running, 'Only use tools in the current list. Reconnect if it is stale. Discovery grants no access.', 'none', [PLAN_TOOL, 'managed-history'], 3),
  feature('recovery', 'Orbit', 'Recover after a restart', 'reconnect resume interrupted delivery retry restore', 'export',
    'Reopen a session and check the last delivery before continuing.', 'Use a recorded Orbit session.',
    'Verify uncertain delivery before resending work.', 'scope', [READ_TOOL]),
  feature('conversation-style', 'Orbit', 'Change the conversation style', 'appearance palette theme transcript layout chat shell trace timestamps', 'appearance',
    'Use the palette in either navigation layout to choose Chat, Shell or Trace and show or hide timestamps.', 'Open Appearance in Orbit on the Mac.',
    'Styles change the transcript across sessions. Shell does not start a terminal. Timestamps default on for messages with recorded times.', 'none', [READ_TOOL, 'session-terminal'], 3),
  feature('context', 'Orbit', 'Carry context into a fork', 'fork branch carry forward context reference notes', 'general',
    'Start a related conversation with context from its parent.', 'Select a session to fork.',
    'Cross-provider notes are partial background data and cannot grant permission.', 'scope', [READ_TOOL]),
  feature('shifts', 'Orbit', 'Run a shift', 'night shift queue away batch scheduled work', 'shift-queue',
    'Run queued work by hand or on a schedule.', 'Open Shifts to review the queue. Choose Start or Start now to run it.', 'Only eligible work can run.', 'review', ['shift-schedule', 'managed-schedule'], 2),
  feature('managed-slack', 'Orbit', 'Screen a Slack channel', 'scheduled slack checks channel monitoring quiet messages', 'agents',
    'Screen new messages in one public channel before starting the managed job.', 'Configure a scheduled Slack check with an authorized Codex connection.',
    'A quiet check skips the job. This does not establish general Slack access.', 'review', ['managed-schedule', 'connectors']),
  feature('linear-projects', 'Orbit plugin', 'Browse linked work in Linear', 'linear projects issues linked work session links attach ticket reviewed context', 'plugins',
    'Browse Linear projects, link Orbit sessions to issues and review issue context before sending.',
    'Review and enable Linear for Orbit in Settings → Plugins, then verify the connection and account in the Linear tab.',
    'For tracker operations, check this session’s provider tools. Review proposed issue context before sending.', 'review', [TRACKER_POLICY_TOOL, 'connectors'], 2),
  feature('skills', 'Local skill', 'Find a local skill', 'slash commands skills workflows', 'providers',
    'Use the slash menu in the target folder to see commands and skills.', 'Check the current provider and working folder.',
    'The live menu may differ from a cached list.', 'scope', ['connectors']),
  feature('connectors', 'Provider', 'Check a provider connector', 'connectors integrations sign in mcp slack email mail meetings drive gmail github notion jira gitlab linear tracker operations issues issue ticket tickets comment', 'providers',
    'Find tools for external services and tracker operations in the current session.',
    'Verify the selected account and scope. Check this session’s provider tools and tool search for the requested operation. Ask orbit_capabilities about a service and operation for hints.',
    'Unverified discovery grants no permission and records no refusal. Use permitted read-only checks. Respect refusals and revocation.', 'review', ['managed-slack', 'linear-projects'], 4),
  feature('sites', 'Orbit', 'Find published sites', 'sites website list collections hosted pages', 'sites',
    'Open Sites to review available collections.', 'Verify the source and current account in Sites.',
    'Cached listings can be stale. Changes require live verification.', 'scope', ['connectors']),
  feature('chrome', 'Provider', 'Use Orbit-managed Chrome', 'chrome extension browser control', 'providers',
    'Check the Chrome option for the selected provider.', 'Enable Chrome in Providers and verify browser access.',
    'An enabled setting cannot verify the extension or sign-in.', 'review', ['browser']),
  feature('browser', 'Provider', 'Check browser access', 'browser web login sign in', 'providers',
    'Check browser availability with the chosen provider.', 'Verify browser tools, account and site access before use.',
    'Orbit cannot verify general browser access.', 'review', ['chrome']),
  ...desktopCapabilities,
] as const

export type CapabilityId = typeof CAPABILITIES[number]['id']

/** Computed once per build. This short change detector is never an authorization or identity check. */
export function capabilityVersion(entries: readonly Pick<Capability, 'id' | 'revision'>[]): string {
  let version = 0
  for (const { id, revision } of entries) {
    for (const char of id + ':' + revision + '\n') version = (Math.imul(version, 31) + char.charCodeAt(0)) >>> 0
  }
  return '1.' + version.toString(36)
}
export const CAPABILITY_VERSION = capabilityVersion(CAPABILITIES)

const byId = new Map<string, Capability>(CAPABILITIES.map(entry => [entry.id, entry]))
export const capabilityById = (id: string) => byId.get(id)

const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? []
const index = CAPABILITIES.map(entry => ({
  entry, title: new Set(words(entry.title)), terms: new Set(words(entry.id + ' ' + entry.synonyms)),
}))

/** Keep local ranking independent of tool presence. A missing prerequisite is itself useful information. */
export function findCapabilities(topic: string): Capability[] {
  const terms = new Set(words(topic.slice(0, 512)).filter(word => word.length >= 3 && !['the', 'for', 'and', 'can', 'how', 'with', 'from', 'what', 'this'].includes(word)))
  if (!terms.size) return []
  // A provider project write is separate from browsing linked work or granting project access.
  const project = terms.has('linear') && (terms.has('project') || terms.has('projects'))
  const tracker = (project || ['issue', 'issues', 'ticket', 'tickets'].some(word => terms.has(word))) &&
    ['create', 'file', 'update', 'close', 'comment', 'complete'].some(word => terms.has(word))
  return index.map(({ entry, title, terms: aliases }) => {
    let score = tracker && entry.id === 'connectors' ? 4 : 0
    for (const word of terms) score += title.has(word) ? 3 : aliases.has(word) ? 2 : 0
    return { entry, score }
  }).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score).map(hit => hit.entry)
}

export type Access = 'available' | 'setup' | 'denied' | 'unverified'
export interface Evidence {
  access: Access
  guidance?: string
}
export interface CapabilityScope {
  provider: Provider
  /** Omitted when the caller cannot inspect the current binding, e.g. Settings. */
  exposed?: readonly string[]
  evidence?(id: string): Evidence | undefined
}

export function resolveCapability(entry: Capability, scope: CapabilityScope) {
  const traits = PROVIDER_TRAITS[scope.provider]
  const supported = traits.local && (entry.id !== 'chrome' || isChromeProvider(scope.provider))
    && (entry.id !== 'session-approvals' || isHookProvider(scope.provider))
    && (entry.id !== 'live-mcp-progress' || scope.provider === 'claude' || scope.provider === 'codex')
    && (entry.id !== 'skills' || traits.commands)
  const exposure = entry.owner !== tool ? 'built-in' : !scope.exposed ? 'unknown'
    : scope.exposed.includes(entry.id) ? 'listed' : 'absent'
  const evidence = supported && exposure !== 'absent' ? scope.evidence?.(entry.id) : undefined
  const access: Access = evidence?.access ?? (exposure === 'absent' ? 'setup' : exposure === 'listed' ? 'available' : 'unverified')
  const guidance = !supported ? 'This provider does not support this Orbit feature.'
    : evidence?.guidance ?? (exposure === 'absent' ? 'Check the current tool list. Reconnect the session if the list is stale.'
      : entry.requirements)
  return { supported, exposure, access, approval: entry.approval, guidance }
}
