import { codeReviewOperation, trackerWrite, verifiedOperation, type TrackerWrite } from './trackerWrite'
import { isDeepStrictEqual } from 'node:util'
import { realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isRecord } from '../../shared/guards'
import { ticketCompletion, TICKET_MODES, type TicketCompletion, type TicketMode } from '../../shared/ticketBehavior'
import { isTrackerDecision, LINEAR_ESTIMATE_GUIDANCE, ROUTINE_ACTIONS, TRACKER_ACTIONS, TRACKER_DEFAULTS, TRACKER_KINDS, trackerActions, type TrackerAction, type TrackerPolicy, type TrackerScope } from '../../shared/trackerPermissions'
import { SESSION_ID } from '../../shared/orbitLinks'
import { parseCardKey, sessionRefKey } from '../../shared/board'
import { isCliProvider, type CliProvider } from '../../shared/types'
import { stmt } from '../store/db'
import { directoryIdentity } from '../paths'
import { getRun, newestRunOf, parentOf } from '../store/runs'
import { getSetting } from '../store/settings'

// Resolving '..' lexically could cross a symlink into a different project.
function validProject(folder: string): boolean {
  return isAbsolute(folder) && !folder.split('/').includes('..') && normalize(folder) !== '/' &&
    folder.length <= 4096 && !folder.includes('\0')
}

function scopeKey(scope: TrackerScope): string {
  if (scope === null) return 'global'
  if ('folder' in scope) return 'folder:' + normalize(scope.folder).replace(/\/$/, '')
  return 'session:' + sessionRefKey(scope.provider, scope.nativeRef)
}

export function parseTrackerScope(raw: unknown): TrackerScope {
  if (raw === null) return null
  if (isRecord(raw)) {
    const { folder, provider, nativeRef } = raw
    if (typeof folder === 'string' && validProject(folder)) return { folder }
    if (isCliProvider(provider) && typeof nativeRef === 'string' && SESSION_ID.test(nativeRef)) {
      return { provider, nativeRef }
    }
  }
  throw new Error('Choose a project folder or a session.')
}

export function parseTrackerPolicy(scope: TrackerScope, raw: unknown): TrackerPolicy {
  if (!isRecord(raw) || !isRecord(raw.rules)) throw new Error('Invalid tracker permissions.')
  if (Object.keys(raw.rules).some(key => !Object.hasOwn(TRACKER_DEFAULTS, key))) throw new Error('Invalid tracker permission.')
  const rules: TrackerPolicy['rules'] = {}
  for (const action of trackerActions) {
    const value = raw.rules[action]
    if (value === undefined) continue
    if (!isTrackerDecision(value) || (scope && 'nativeRef' in scope && value === 'allow')) throw new Error('Invalid tracker permission.')
    rules[action] = value
  }
  if (raw.destination === undefined) return { rules }
  if (!scope || !('folder' in scope) || !isRecord(raw.destination)) throw new Error('Choose a project for this destination.')
  if ('linear' in raw.destination) throw new Error('Reopen How Orbit works to review this destination.')
  const { kind, name } = raw.destination
  const selected = TRACKER_KINDS.find((item) => item === kind)
  if (!selected || typeof name !== 'string' || !name.trim() || name.length > 160 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error('Enter a tracker and its destination.')
  }
  return { rules, destination: { kind: selected, name: name.trim() } }
}

interface ApprovalIdentity {
  directory: string
  previous?: TrackerAction[]
}

export function projectIdentity(folder: string): ApprovalIdentity | null {
  try {
    const directory = directoryIdentity(folder)
    return directory ? { directory } : null
  } catch {
    return null
  }
}

export function launchDirectory(db: DatabaseSync, runId: string): string | null | undefined {
  return stmt(db, 'SELECT directory FROM tracker_run_folders WHERE run_id = ?').get(runId)?.directory as string | null | undefined
}

interface StoredPolicy extends TrackerPolicy {
  identity?: ApprovalIdentity
  // An automatic Ask on upgrade must yield to a later global Deny.
  review?: TrackerAction[]
}

// Settings reads omit runId. A session with no verified launch passes null.
function policyRow(db: DatabaseSync, key: string, runId?: string | null, globalRules?: TrackerPolicy['rules']): { policy: TrackerPolicy; revision: string; identity?: ApprovalIdentity; review?: TrackerAction[]; restricted?: 'retired' | 'unverified' } {
  const row = stmt(db, 'SELECT body, revision FROM tracker_policies WHERE scope = ?').get(key) as { body: string; revision: string } | undefined
  if (!row) return { policy: { rules: {} }, revision: '' }
  const { identity, destination, rules, review } = JSON.parse(row.body) as StoredPolicy
  // Project only current fields. An old team or account grant must never authorize a provider connector.
  const policy: TrackerPolicy = { rules: {} }
  if (destination) policy.destination = { kind: destination.kind, name: destination.name }
  const retired = key.startsWith('folder:') && ((destination && 'linear' in destination) || (identity && 'account' in identity))
  for (const action of trackerActions) if (rules[action]) policy.rules[action] = rules[action]
  if (review && key.startsWith('folder:')) {
    const inherited = globalRules ?? policyRow(db, 'global').policy.rules
    for (const action of review) {
      if (inherited[action] === 'deny') delete policy.rules[action]
      else policy.rules[action] = 'ask'
    }
  }
  if (identity || retired) {
    const current = identity && projectIdentity(key.slice('folder:'.length))
    const launch = identity && runId && launchDirectory(db, runId)
    if (identity && (identity.directory !== current?.directory || (runId && launch !== undefined && launch !== identity.directory))) {
      for (const action of trackerActions) if (policy.rules[action] === 'allow') delete policy.rules[action]
      // A fresh session in a replacement folder can confirm a new destination.
      // A stale or invalidated launch cannot make that request.
      const staleLaunch = runId && (!launch || launch !== current?.directory)
      return { policy: { rules: policy.rules }, review, restricted: staleLaunch ? 'unverified' : undefined, revision: row.revision + ':unavailable' }
    }
    if (retired || (runId !== undefined && !launch)) {
      const inherited = globalRules ?? policyRow(db, 'global').policy.rules
      const pending: TrackerAction[] = []
      for (const action of trackerActions) {
        // Older runs retain only routine permissions they already had for this exact destination.
        if (!retired && runId && launch === undefined && identity?.previous?.includes(action)) continue
        if ((policy.rules[action] ?? inherited[action]) === 'allow') {
          // Leave inherited denials in the global policy when another action is saved.
          if (retired && TRACKER_DEFAULTS[action] === 'ask') pending.push(action)
          if (inherited[action] === 'deny' && TRACKER_DEFAULTS[action] === 'ask') delete policy.rules[action]
          else policy.rules[action] = TRACKER_DEFAULTS[action]
        }
      }
      return { policy, restricted: retired ? 'retired' : 'unverified', review: pending, revision: row.revision + (retired ? ':retired' : ':unverified'), identity: current ?? undefined }
    }
  }
  return { policy, revision: row.revision, identity, review }
}

export const trackerPolicy = (db: DatabaseSync, scope: TrackerScope): TrackerPolicy => policyRow(db, scopeKey(scope)).policy

// Older destinations entered in Settings may only have a path. Reconfirm the folder
// before extending automatic access to whatever is now at that path.
export function editableTrackerPolicy(db: DatabaseSync, scope: TrackerScope) {
  const { policy, identity, restricted } = policyRow(db, scopeKey(scope))
  if (!scope || !('folder' in scope)) return policy
  const directory = identity?.directory ?? projectIdentity(scope.folder)?.directory ?? null
  return { ...policy, directory, confirmDestination: !!policy.destination && (!identity || !!restricted) }
}

export function saveTrackerPolicy(db: DatabaseSync, scope: TrackerScope, policy: TrackerPolicy, identity?: ApprovalIdentity): TrackerPolicy {
  const inherited = identity ? trackerPolicy(db, null).rules : undefined
  const old = scope && 'folder' in scope ? policyRow(db, scopeKey(scope), undefined, inherited) : undefined
  const unchanged = old && isDeepStrictEqual(old.policy.destination, policy.destination)
  // A rename or unrelated approval does not settle a pending action, even while a global Deny hides it.
  const review = old?.review?.filter(action => policy.rules[action] === old.policy.rules[action])
  if (identity && old && inherited) {
    // A new destination must not activate grants left over from the old global editor.
    // Keep only explicit approvals for this destination.
    if (!unchanged && policy.destination) {
      const rules = { ...policy.rules }
      for (const action of trackerActions) {
        if (!rules[action] && inherited[action] === 'allow') rules[action] = TRACKER_DEFAULTS[action]
      }
      policy = { ...policy, rules }
    }
    const previous = ROUTINE_ACTIONS.filter(action =>
      (!old.identity || old.identity.previous?.includes(action)) &&
      (old.policy.rules[action] ?? inherited[action]) === 'allow' &&
      (policy.rules[action] ?? inherited[action]) === 'allow')
    identity = { ...identity, previous: unchanged ? previous : [] }
  }
  const body = JSON.stringify({ ...policy, identity, review: review?.length ? review : undefined })
  stmt(db, `INSERT INTO tracker_policies (scope, body, revision) VALUES (?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET body = excluded.body, revision = excluded.revision WHERE body <> excluded.body`).run(scopeKey(scope), body, randomUUID())
  return policy
}

// Settings can remain open while an approval dialog saves a project policy.
export function saveEditedPolicy(db: DatabaseSync, scope: TrackerScope, raw: unknown, original: unknown) {
  const current = policyRow(db, scopeKey(scope))
  if (!isDeepStrictEqual(current.policy, parseTrackerPolicy(scope, original))) {
    throw new Error('Tracker permissions changed. Reopen How Orbit works and review your edits before saving.')
  }
  const next = parseTrackerPolicy(scope, raw)
  const changedDestination = !isDeepStrictEqual(current.policy.destination, next.destination)
  if (scope && 'folder' in scope && (changedDestination || (next.destination && (!current.identity || current.restricted)))) {
    if (changedDestination && trackerActions.some((action) => next.rules[action] === 'allow')) {
      throw new Error('Remove standing approvals before changing the tracker destination.')
    }
    const identity = projectIdentity(scope.folder) ?? undefined
    if (next.destination && (!identity || !isRecord(original) || original.directory !== identity.directory)) {
      throw new Error('The project folder changed. Reopen Settings and choose the folder again.')
    }
    const saved = saveTrackerPolicy(db, scope, next, next.destination ? identity : undefined)
    return { ...saved, directory: identity?.directory ?? null }
  }
  return saveTrackerPolicy(db, scope, next, current.identity)
}

// Keep tracker restrictions across a handoff without granting family access. Read the source
// alongside the provider refusal, including during dispatch before a native ref has been saved.
function trackerAncestry(db: DatabaseSync, key: string, runId?: string) {
  const card = parseCardKey(key)
  const session = card?.kind === 'session' ? card : null
  return stmt(db, `SELECT (SELECT coalesce(operation, '') FROM tracker_provider_refusals WHERE session_key = ?) AS refusal,
    coalesce((SELECT source_key FROM parent_session_starts WHERE run_id = ?),
      (SELECT s.source_key FROM runs r JOIN parent_session_starts s ON s.run_id = r.id
       WHERE r.provider = ? AND r.native_ref = ? LIMIT 1)) AS source`)
    .get(key, runId ?? null, session?.provider ?? null, session?.nativeRef ?? null) as { refusal: string | null; source: string | null }
}

/** Connector hints only need the inherited refusal, never the project's rules or account. */
function trackerRestrictions(db: DatabaseSync, session: TrackerScope, runId?: string, visit?: (key: string) => void) {
  const visited = new Set<string>()
  let key = session && 'nativeRef' in session ? sessionRefKey(session.provider, session.nativeRef) : null
  const initialKey = key
  if (!key && runId) {
    // A child's MCP server can ask for tools before the provider assigns its session ID.
    const launch = stmt(db, 'SELECT coalesce((SELECT source_key FROM parent_session_starts WHERE run_id = ?), ' +
      '(SELECT parent_ref FROM runs WHERE id = ?)) AS source').get(runId, runId)
    if (typeof launch?.source === 'string') key = launch.source
  }
  let refusal: string | null = null
  // Follow restrictions across provider and folder changes.
  while (key && !visited.has(key) && visited.size < 32) {
    visited.add(key)
    visit?.(key)
    const ancestry = trackerAncestry(db, key, key === initialKey ? runId : undefined)
    refusal ??= ancestry.refusal
    key = ancestry.source ?? parentOf(db, key)
  }
  return { refused: refusal !== null, refusedOperation: verifiedOperation(refusal), incomplete: !!key }
}

// Honor ordinary subfolder/.. paths, but never collapse a symlink into a different project.
function trackerFolder(folder: string | null): string | null {
  if (!folder?.split('/').includes('..')) return folder
  const normalized = normalize(folder).replace(/\/$/, '')
  try {
    return realpathSync.native(folder) === realpathSync.native(normalized) ? normalized : null
  } catch {
    return null
  }
}

export function effectiveTrackerPolicy(db: DatabaseSync, path: string | null, session: TrackerScope, runId?: string) {
  const folder = trackerFolder(path)
  const ambiguous = path !== null && folder === null
  const savedMode = getSetting(db, 'tickets.mode')
  const savedCompletion = getSetting(db, 'tickets.completion')
  const mode = TICKET_MODES.find(value => value === savedMode)
  const completion = ticketCompletion(mode, savedCompletion)
  const global = policyRow(db, 'global')
  const project = folder && validProject(folder) ? policyRow(db, scopeKey({ folder }), runId ?? (session ? null : undefined), global.policy.rules) : null
  const automatic = mode === 'automatic'
  const unverified = automatic && project?.restricted === 'unverified'
  const needsConfirmation = automatic && !!project?.policy.destination && (!project.identity || project.restricted === 'retired')
  const destination = needsConfirmation ? undefined : project?.policy.destination
  // Automatic access belongs to the mode, never to a saved action. Apply it before session restrictions.
  const standingRules = { ...TRACKER_DEFAULTS }
  if (!automatic || (unverified && destination)) Object.assign(standingRules, global.policy.rules, project?.policy.rules)
  else if (destination) for (const action of trackerActions) standingRules[action] = 'allow'
  const sessionRestrictions = new Set<TrackerAction>()
  const revisions = [global.revision, project?.revision ?? '']
  const { refused, refusedOperation, incomplete } = trackerRestrictions(db, session, runId, key => {
    const local = policyRow(db, 'session:' + key)
    revisions.push(key, local.revision)
    for (const action of trackerActions) {
      const restriction = local.policy.rules[action]
      if (restriction) sessionRestrictions.add(action)
      if (restriction === 'deny' || (restriction === 'ask' && standingRules[action] === 'allow')) standingRules[action] = restriction
    }
  })
  const scopeBlocked = incomplete || ambiguous
  if (scopeBlocked) for (const action of trackerActions) standingRules[action] = 'deny'

  if (mode || completion) revisions.push(JSON.stringify([mode, completion]))
  const rules = { ...standingRules }
  const perWriteApproval: TrackerAction[] = mode === 'ask' ? trackerActions : completion === 'ask' ? ['close'] : []
  for (const action of perWriteApproval) if (rules[action] === 'allow') rules[action] = 'ask'
  if (completion === 'open') rules.close = 'deny'
  if (mode === 'off') for (const action of trackerActions) rules[action] = 'deny'
  // A first destination would activate these grants even if a session or preference temporarily masks them.
  const requiresSettings = !destination && (automatic
    ? scopeBlocked || sessionRestrictions.size === trackerActions.length
    : trackerActions.some(action =>
      (project?.policy.rules[action] ?? global.policy.rules[action]) === 'allow' &&
      (!ROUTINE_ACTIONS.some(routine => routine === action) || rules[action] !== 'allow')))
  return { destination, rules, standingRules, mode, completion, needsConfirmation, unverified, scopeBlocked, perWriteApproval, sessionRestrictions, requiresSettings, refused, refusedOperation, revision: JSON.stringify(revisions) }
}

const trackerNames = new Set(TRACKER_KINDS.filter(kind => kind !== 'Other').map(kind => kind.toLowerCase()))

const labelKey = (label: string) => label.trim().toLowerCase().replace(/[ _-]+/g, ' ')

/** Keep custom labels local to the same ancestry that supplied the restriction, even in Scratch. */
export function connectorRestriction(db: DatabaseSync, session: TrackerScope, runId: string, ...projects: (string | null)[]) {
  const keys: string[] = []
  const note = trackerBlock(db, session, runId, key => keys.push(key))
  if (!note) return
  let custom: Set<string> | undefined
  function customLabels() {
    if (custom) return custom
    custom = new Set<string>()
    const folders = new Set(projects)
    for (const key of keys) {
      const ref = parseCardKey(key)
      if (ref?.kind !== 'session') continue
      const row = stmt(db, 'SELECT folder FROM runs WHERE provider = ? AND native_ref = ? ORDER BY started_at DESC, rowid DESC LIMIT 1')
        .get(ref.provider, ref.nativeRef)
      if (typeof row?.folder === 'string') folders.add(row.folder)
    }
    for (const path of folders) {
      const folder = trackerFolder(path)
      if (!folder || !validProject(folder)) continue
      // Refusals still cover saved custom trackers awaiting destination confirmation.
      const destination = trackerPolicy(db, { folder }).destination
      if (destination?.kind === 'Other') custom.add(labelKey(destination.name))
    }
    return custom
  }
  return { note, blocks(service: string, operation?: string) {
    const name = labelKey(service)
    const parts = name.split(/[^a-z0-9]+/)
    if (parts.includes('linear') || parts.includes('jira') || parts.includes('asana')) return true
    if (operation && /(?:^|[^a-z])(?:tickets?|issues?)(?:$|[^a-z])/i.test(operation)) return true
    // Only look up custom destinations when the built-in rules haven't already blocked the operation.
    if (name === 'other' || parts.some(part => trackerNames.has(part))) {
      if (!operation) return true
      if (!codeReviewOperation(operation, service) && (/issue|ticket|comment|page/i.test(operation) || trackerWrite(operation, { server: name }))) return true
    }
    return customLabels().has(name)
  } }
}

export function recordTrackerRefusal(db: DatabaseSync, provider: CliProvider, nativeRef: string, operation?: TrackerWrite): void {
  stmt(db, 'INSERT OR IGNORE INTO tracker_provider_refusals (session_key, operation) VALUES (?, ?)').run(
    sessionRefKey(provider, nativeRef), operation ?? null)
}

const stopAfterRefusal =
  'stop the tracker operation and report the provider decision. Project approval cannot clear a provider refusal. ' +
  'Do not ask for approval again or retry through another tool, identity or destination.'

const common =
  'These are Orbit user settings. Follow stricter session instructions, provider decisions and connector access restrictions. ' +
  'If a provider refuses a tracker operation or disclosure, ' + stopAfterRefusal + ' ' +
  'Never copy session_cost output or post cost estimates to a tracker. ' + LINEAR_ESTIMATE_GUIDANCE + ' '

export const REFUSAL = 'The provider declined a tracker action in this session or one of its parent sessions, so ' +
  stopAfterRefusal

export const UNKNOWN_TRACKER_SCOPE = 'Cannot verify tracker permissions across this session’s ancestry. Stop the tracker operation.'

export function trackerBlock(db: DatabaseSync, session: TrackerScope, runId: string, visit?: (key: string) => void) {
  const { refused, incomplete } = trackerRestrictions(db, session, runId, visit)
  return refused ? REFUSAL : incomplete ? UNKNOWN_TRACKER_SCOPE : undefined
}

const linearProjectGuidance =
  'Before proposing or creating a Linear project, even to group tickets, verify the authorized workspace and team. If unclear, pause. Search only there, including completed projects. ' +
  'For every plausible match, even one, compare scope, exclusions, milestones and open and completed issues with the requested outcome. ' +
  'Explain the fit. Reuse a clear match. Pause if evidence is missing or ambiguous. ' +
  'Create only if none fits and project creation is authorized. Moving tickets requires update permission.'

export const DEFAULT_TRACKER_GUIDANCE = common + linearProjectGuidance +
  ' No verified project tracker is configured here. Ask the user to name and authorize a destination and the action before writing. Do not infer sensitive sharing or deletion permission.'

// Another app owns the queue and can consume it after a revocation. Never enqueue a grant.
export const QUEUED_TRACKER_GUIDANCE = common +
  'Queued turn. Before proposing a Linear project or making any tracker write or disclosure, read tracker_permissions at execution if listed. ' +
  'Without current Orbit policy, do not write or disclose. Do not propose a project. Report the missing check. ' +
  'Follow the current policy even if the queued message includes approval. If permitted, close only tickets associated with this work.'

const modeGuidance = {
  automatic: 'Manage tickets automatically for this work. Use allowed actions without asking again.',
  ask: 'Ask the user for explicit approval before each ticket write or disclosure. A standing project approval does not replace this confirmation.',
  requested: 'Propose or make ticket writes or disclosures only when the user explicitly requests the ticket action. Follow the tracker permissions for that action.',
  off: 'Routine ticket writes are off. Do not create, update, comment on, or complete tickets.',
} satisfies Record<TicketMode, string>

const completionGuidance = {
  verified: 'When the ticket mode and permissions allow closure, close only tickets associated with this work. Before closing, verify the work is complete and, when the project requires shipping, verify it shipped. Leave partial work open. After closing, check the tracker to confirm the ticket status.',
  ask: 'When the ticket mode permits closure, ask the user to approve each close. A standing project approval does not replace this confirmation.',
  open: 'Leave tickets open. Do not mark them complete or move them to a completed status.',
} satisfies Record<TicketCompletion, string>

export function trackerGuidance(policy: ReturnType<typeof effectiveTrackerPolicy>): string {
  const { rules, destination, mode, completion } = policy
  if (policy.refused) return policy.refusedOperation ? REFUSAL + ' Recorded operation: ' + policy.refusedOperation + '.' : REFUSAL
  let context = destination
    ? `The configured project tracker is ${destination.kind} at ${JSON.stringify(destination.name)}. Standing permission applies only there, for work the user asked for or the project workflow requires. Do not ask again for allowed actions. `
    : policy.needsConfirmation ? 'Confirm the saved tracker for this folder in Settings → How Orbit works before writing. '
    : 'No project tracker is saved here. '
  if (policy.unverified) context += 'This launch could not be verified. Start a new session for automatic access. '
  if (!destination && !policy.needsConfirmation && !policy.unverified && mode !== 'off') {
    if (policy.requiresSettings) context += 'Set the project destination in Settings → How Orbit works. '
    else if (mode === 'automatic') {
      context += 'Ask once to confirm the project destination using request_project_tracker_approval without actions when available. Until then, require explicit destination and action approval. '
    } else if (mode === 'ask') context += 'Require explicit destination and action approval before each ticket write. '
    else {
      context += 'For a standing project workflow with a known destination, use request_project_tracker_approval when available to ask once in Orbit for the required routine actions. Otherwise require explicit destination and action approval. '
      if (completion === 'ask' || completion === 'open') context += 'Exclude completion from requests for standing project approval. '
    }
  }
  const restricted = trackerActions.filter(action => policy.sessionRestrictions.has(action) && rules[action] === 'ask')
  if (restricted.length) context += 'Session restrictions require one-time approval for ' +
    restricted.map(action => TRACKER_ACTIONS[action]).join(', ') + '. Do not request standing approval for these actions. '
  const groups = (['allow', 'ask', 'deny'] as const).flatMap((decision) => {
    const actions = trackerActions.filter((action) => (destination || rules[action] !== 'allow' ? rules[action] : 'ask') === decision).map((action) => TRACKER_ACTIONS[action])
    return actions.length ? [`${decision.toUpperCase()}: ${actions.join(', ')}.`] : []
  })
  const behavior = [mode && modeGuidance[mode], completion && completionGuidance[completion]].filter(Boolean)
  if (!policy.scopeBlocked && mode !== 'off' && (!destination || destination.kind === 'Linear')) {
    behavior.push(linearProjectGuidance)
  }
  if (destination?.kind === 'Linear' && mode !== 'off' && rules.create !== 'deny') {
    behavior.push('If a successful Linear creation lacks a URL, use an authorized lookup of the returned issue ID for its UUID, identifier, title and URL. Never invent a link.')
  }
  return common + context + [...groups, ...behavior, 'Check this session’s provider connector before writing. Unverified discovery alone is inconclusive. Use permitted read-only checks for account and scope. A read cannot authorize a write or clear a refusal.'].join(' ')
}

export function runTrackerGuidance(db: DatabaseSync, runId: string): string {
  const row = stmt(db, 'SELECT provider, folder, native_ref FROM runs WHERE id = ?').get(runId)
  if (!row || !isCliProvider(row.provider)) return DEFAULT_TRACKER_GUIDANCE
  const session = typeof row.native_ref === 'string' ? { provider: row.provider, nativeRef: row.native_ref } : null
  return trackerGuidance(effectiveTrackerPolicy(db, typeof row.folder === 'string' ? row.folder : null, session, runId))
}

export function codexTrackerGuidance(db: DatabaseSync, nativeRef: string, runId?: string): string {
  const run = runId ? getRun(db, runId) : newestRunOf(db, 'codex', nativeRef)
  const folder = run?.folder ??
    (stmt(db, "SELECT folder FROM external_sessions WHERE provider = 'codex' AND native_ref = ?").get(nativeRef)?.folder as string | null | undefined)
  const policy = effectiveTrackerPolicy(db, folder ?? null, { provider: 'codex', nativeRef }, run?.id)
  return trackerGuidance(policy)
}
