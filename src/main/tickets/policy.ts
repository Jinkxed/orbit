import { isDeepStrictEqual } from 'node:util'
import { realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isRecord, isUuid } from '../../shared/guards'
import { isTrackerDecision, ROUTINE_ACTIONS, TRACKER_ACTIONS, TRACKER_DEFAULTS, TRACKER_KINDS, trackerActions, type TrackerAction, type TrackerPolicy, type TrackerScope } from '../../shared/trackerPermissions'
import { SESSION_ID } from '../../shared/orbitLinks'
import { parseCardKey, sessionRefKey } from '../../shared/board'
import { isCliProvider, type CliProvider } from '../../shared/types'
import { stmt } from '../store/db'
import { directoryIdentity } from '../paths'
import { getRun, newestRunOf, parentOf } from '../store/runs'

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
  const rules: TrackerPolicy['rules'] = {}
  for (const action of trackerActions) {
    const value = raw.rules[action]
    if (value === undefined) continue
    if (!isTrackerDecision(value) || (scope && 'nativeRef' in scope && value === 'allow')) throw new Error('Invalid tracker permission.')
    rules[action] = value
  }
  if (raw.destination === undefined) return { rules }
  if (!scope || !('folder' in scope) || !isRecord(raw.destination)) throw new Error('Choose a project for this destination.')
  const { kind, name, linear } = raw.destination
  const selected = TRACKER_KINDS.find((item) => item === kind)
  if (!selected || typeof name !== 'string' || !name.trim() || name.length > 160 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error('Enter a tracker and its destination.')
  }
  if (linear === undefined) return { rules, destination: { kind: selected, name: name.trim() } }
  if (selected !== 'Linear' || !isRecord(linear) || !isUuid(linear.team) || !isUuid(linear.completed)) {
    throw new Error('Enter the Linear team and completed status UUIDs.')
  }
  return { rules, destination: { kind: selected, name: name.trim(), linear: { team: linear.team.toLowerCase(), completed: linear.completed.toLowerCase() } } }
}

// A remembered grant is valid only for the same directory and, for native Linear, the same signed-in identity.
export function nativeAccount(db: DatabaseSync) {
  return stmt(db, 'SELECT id, workspace, account, workspace_id, account_id FROM tracker_linear_connection WHERE slot = 1').get() as
    { id: string; workspace: string; account: string; workspace_id: string; account_id: string } | undefined
}

interface ApprovalIdentity {
  directory: string
  account?: string
  previous?: TrackerAction[]
}

export function projectIdentity(folder: string, account?: ReturnType<typeof nativeAccount>): ApprovalIdentity | null {
  try {
    const directory = directoryIdentity(folder)
    return directory ? { directory, account: account && account.workspace_id + ':' + account.account_id } : null
  } catch {
    return null
  }
}

export function launchDirectory(db: DatabaseSync, runId: string): string | null | undefined {
  return stmt(db, 'SELECT directory FROM tracker_run_folders WHERE run_id = ?').get(runId)?.directory as string | null | undefined
}

// Settings reads omit runId. A session with no verified launch passes null.
function policyRow(db: DatabaseSync, key: string, runId?: string | null): { policy: TrackerPolicy; revision: string; identity?: ApprovalIdentity } {
  const row = stmt(db, 'SELECT body, revision FROM tracker_policies WHERE scope = ?').get(key) as { body: string; revision: string } | undefined
  if (!row) return { policy: { rules: {} }, revision: '' }
  const { identity, ...policy } = JSON.parse(row.body) as TrackerPolicy & { identity?: ApprovalIdentity }
  if (identity) {
    const current = projectIdentity(key.slice('folder:'.length), policy.destination?.linear ? nativeAccount(db) : undefined)
    const launch = runId && launchDirectory(db, runId)
    if (identity.directory !== current?.directory || (runId && launch !== undefined && launch !== identity.directory)) {
      for (const action of trackerActions) if (policy.rules[action] === 'allow') delete policy.rules[action]
      return { policy: { rules: policy.rules }, revision: row.revision + ':unavailable' }
    }
    if (identity.account !== current.account || (runId !== undefined && !launch)) {
      // Older runs retain only routine permissions they already had for this exact destination.
      const inherited = policyRow(db, 'global').policy.rules
      for (const action of trackerActions) {
        if (runId && launch === undefined && identity.account === current.account && identity.previous?.includes(action)) continue
        if ((policy.rules[action] ?? inherited[action]) === 'allow') policy.rules[action] = TRACKER_DEFAULTS[action]
      }
      return { policy, revision: row.revision + ':unverified', identity: current }
    }
  }
  return { policy, revision: row.revision, identity }
}

export const trackerPolicy = (db: DatabaseSync, scope: TrackerScope): TrackerPolicy => policyRow(db, scopeKey(scope)).policy

export function saveTrackerPolicy(db: DatabaseSync, scope: TrackerScope, policy: TrackerPolicy, identity?: ApprovalIdentity): TrackerPolicy {
  if (identity) {
    const old = policyRow(db, scopeKey(scope))
    const inherited = trackerPolicy(db, null).rules
    const previous = ROUTINE_ACTIONS.filter(action =>
      (!old.identity || old.identity.previous?.includes(action)) &&
      (old.policy.rules[action] ?? inherited[action]) === 'allow' &&
      (policy.rules[action] ?? inherited[action]) === 'allow')
    identity = { ...identity, previous: isDeepStrictEqual(old.policy.destination, policy.destination) ? previous : [] }
  }
  const body = JSON.stringify({ ...policy, identity })
  stmt(db, `INSERT INTO tracker_policies (scope, body, revision) VALUES (?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET body = excluded.body, revision = excluded.revision WHERE body <> excluded.body`).run(scopeKey(scope), body, randomUUID())
  return policy
}

// Settings can remain open while an approval dialog saves a project policy.
export function saveEditedPolicy(db: DatabaseSync, scope: TrackerScope, raw: unknown, original: unknown) {
  const current = policyRow(db, scopeKey(scope))
  if (!isDeepStrictEqual(current.policy, parseTrackerPolicy(scope, original))) {
    throw new Error('Tracker permissions changed. Reopen Tracker permissions and review your edits before saving.')
  }
  const next = parseTrackerPolicy(scope, raw)
  if (current.identity && !isDeepStrictEqual(current.policy.destination, next.destination)) {
    if (trackerActions.some((action) => next.rules[action] === 'allow')) {
      throw new Error('Remove standing approvals before changing the tracker destination.')
    }
    return saveTrackerPolicy(db, scope, next)
  }
  return saveTrackerPolicy(db, scope, next, current.identity)
}

// Keep tracker restrictions across a handoff without granting family access. Read the source
// alongside the provider refusal, including during dispatch before a native ref has been saved.
function trackerAncestry(db: DatabaseSync, key: string, runId?: string) {
  const card = parseCardKey(key)
  const session = card?.kind === 'session' ? card : null
  return stmt(db, `SELECT EXISTS(SELECT 1 FROM tracker_provider_refusals WHERE session_key = ?) AS refused,
    coalesce((SELECT source_key FROM parent_session_starts WHERE run_id = ?),
      (SELECT s.source_key FROM runs r JOIN parent_session_starts s ON s.run_id = r.id
       WHERE r.provider = ? AND r.native_ref = ? LIMIT 1)) AS source`)
    .get(key, runId ?? null, session?.provider ?? null, session?.nativeRef ?? null) as { refused: number; source: string | null }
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
  let refused = false
  // A side session cannot regain a restriction or provider refusal by changing provider or work folder.
  while (key && !visited.has(key) && visited.size < 32) {
    visited.add(key)
    visit?.(key)
    const ancestry = trackerAncestry(db, key, key === initialKey ? runId : undefined)
    refused ||= !!ancestry.refused
    key = ancestry.source ?? parentOf(db, key)
  }
  return { refused, incomplete: !!key }
}

export function effectiveTrackerPolicy(db: DatabaseSync, folder: string | null, session: TrackerScope, runId?: string) {
  // A normal subfolder/.. must still honor the project's restrictions. Never trust a lexical
  // collapse across a symlink, or a path whose actual destination cannot be established.
  let ambiguous = false
  if (folder?.split('/').includes('..')) {
    const normalized = normalize(folder).replace(/\/$/, '')
    try {
      // Both spellings may share a symlinked ancestor, such as /tmp on macOS.
      ambiguous = realpathSync.native(folder) !== realpathSync.native(normalized)
    } catch {
      ambiguous = true
    }
    folder = ambiguous ? null : normalized
  }
  const global = policyRow(db, 'global')
  const project = folder && validProject(folder) ? policyRow(db, scopeKey({ folder }), runId ?? (session ? null : undefined)) : null
  const destination = project?.policy.destination
  const rules = { ...TRACKER_DEFAULTS, ...global.policy.rules, ...project?.policy.rules }
  const revisions = [global.revision, project?.revision ?? '']
  const { refused, incomplete } = trackerRestrictions(db, session, runId, key => {
    const local = policyRow(db, 'session:' + key)
    revisions.push(key, local.revision)
    for (const action of trackerActions) {
      const restriction = local.policy.rules[action]
      if (restriction === 'deny' || (restriction === 'ask' && rules[action] === 'allow')) rules[action] = restriction
    }
  })
  if (incomplete || ambiguous) for (const action of trackerActions) rules[action] = 'deny'
  return { destination, rules, refused, revision: JSON.stringify(revisions) }
}

const trackerNames = new Set(TRACKER_KINDS.filter(kind => kind !== 'Other').map(kind => kind.toLowerCase()))

const labelKey = (label: string) => label.trim().toLowerCase().replace(/[ _-]+/g, ' ')

/** Keep custom labels local to the same ancestry that supplied the restriction, even in Scratch. */
export function connectorRestriction(db: DatabaseSync, session: TrackerScope, runId: string, ...projects: (string | null)[]) {
  const keys: string[] = []
  const note = trackerBlock(db, session, runId, key => keys.push(key))
  if (!note) return
  const folders = new Set(projects)
  for (const key of keys) {
    const ref = parseCardKey(key)
    if (ref?.kind !== 'session') continue
    const row = stmt(db, 'SELECT folder FROM runs WHERE provider = ? AND native_ref = ? ORDER BY started_at DESC, rowid DESC LIMIT 1')
      .get(ref.provider, ref.nativeRef)
    if (typeof row?.folder === 'string') folders.add(row.folder)
  }
  const custom = new Set<string>()
  for (const folder of folders) {
    if (!folder) continue
    const destination = effectiveTrackerPolicy(db, folder, null).destination
    if (destination?.kind === 'Other') custom.add(labelKey(destination.name))
  }
  return { note, blocks(service: string, operation?: string) {
    const name = labelKey(service)
    const parts = name.split(/[^a-z0-9]+/)
    if (custom.has(name) || parts.includes('linear') || parts.includes('jira') || parts.includes('asana')) return true
    if (operation && /(?:^|[^a-z])(?:tickets?|issues?)(?:$|[^a-z])/i.test(operation)) return true
    if (name !== 'other' && !parts.some(part => trackerNames.has(part))) return false
    // Code hosting tools can also work on pull requests and code review.
    if (operation && /pull[_ -]?request|merge[_ -]?request|review[_ -]?comment/i.test(operation)) return false
    return !operation || /issue|ticket|comment|page/i.test(operation) || isTrackerWriteTool(operation, name)
  } }
}

/** A provider can identify a denied write by its tool name even when it withholds the arguments. */
export function isTrackerWriteTool(name: unknown, server?: unknown): boolean {
  if (typeof name !== 'string') return false
  const tool = name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()
  if (/^(?:mcp__orbit__|mcp_orbit_)?(?:create_linear_ticket|complete_linear_ticket|request_project_tracker_approval|session_cost)$/.test(tool)) return true
  const namespace = typeof server === 'string' ? server.toLowerCase() + '/' + tool : tool
  return /(?:^|[_/.-])(?:linear|jira|notion|github|gitlab)(?:[_/.-]|$)/.test(namespace) &&
    /(?:create|save|update|comment|close|complete|delete|transition|write|add)[_ -].*(?:ticket|issue|comment|page)|(?:issue|ticket|comment)[_ -].*(?:create|save|update|close|delete|write|add)/.test(tool)
}

export function recordTrackerRefusal(db: DatabaseSync, provider: CliProvider, nativeRef: string): void {
  stmt(db, 'INSERT OR IGNORE INTO tracker_provider_refusals (session_key) VALUES (?)').run(sessionRefKey(provider, nativeRef))
}

const stopAfterRefusal =
  'stop the tracker operation and report the provider decision. Project approval cannot clear a provider refusal. ' +
  'Do not ask for approval again or retry through another tool, identity or destination.'

const common =
  'These are Orbit user settings. Follow stricter session instructions, provider decisions and connector access restrictions. ' +
  'If a provider refuses a tracker operation or disclosure, ' + stopAfterRefusal + ' ' +
  'Never copy session_cost output into a tracker. Orbit alone can post a standardized estimate as part of its authorized native Linear completion. '

export const REFUSAL = 'The provider declined a tracker action in this session or one of its parent sessions, so ' +
  stopAfterRefusal + ' Native tracker writes are blocked in this session.'

export const UNKNOWN_TRACKER_SCOPE = 'Cannot verify tracker permissions across this session’s ancestry. Stop the tracker operation.'

export function trackerBlock(db: DatabaseSync, session: TrackerScope, runId: string, visit?: (key: string) => void) {
  const { refused, incomplete } = trackerRestrictions(db, session, runId, visit)
  return refused ? REFUSAL : incomplete ? UNKNOWN_TRACKER_SCOPE : undefined
}

export const DEFAULT_TRACKER_GUIDANCE = common + 'No verified project tracker is configured here. Ask the user to name and authorize a destination and the action before writing. Do not infer sensitive sharing or deletion permission.'

// A destination label grants no native connection. The separate reporting workflow
// requires both a configured team/status and an account. No connector reads here.
export function hasLinearReporting(db: DatabaseSync, policy: ReturnType<typeof effectiveTrackerPolicy>): boolean {
  return !policy.refused && !!policy.destination?.linear && !!nativeAccount(db)
}

export function reportingBlock(db: DatabaseSync, policy: ReturnType<typeof effectiveTrackerPolicy> | undefined) {
  if (policy?.refused) return REFUSAL
  if (!policy || !hasLinearReporting(db, policy)) return 'Native reporting is unavailable for this project. No write was made.'
}

export function trackerGuidance(policy: ReturnType<typeof effectiveTrackerPolicy>, reporting?: boolean): string {
  const { rules, destination } = policy
  if (policy.refused) return REFUSAL
  const context = destination
    ? `The configured project tracker is ${destination.kind} at ${JSON.stringify(destination.name)}. Standing permission applies only there, for work the user asked for or the project workflow requires. Do not ask again for allowed actions. `
    : 'No project tracker is saved here. For a standing project workflow with a known destination, use request_project_tracker_approval when available to ask once in Orbit for the required routine actions. Otherwise require explicit destination and action approval. '
  const groups = (['allow', 'ask', 'deny'] as const).flatMap((decision) => {
    const actions = trackerActions.filter((action) => (destination || rules[action] !== 'allow' ? rules[action] : 'ask') === decision).map((action) => TRACKER_ACTIONS[action])
    return actions.length ? [`${decision.toUpperCase()}: ${actions.join(', ')}.`] : []
  })
  return common + context + groups.join(' ') +
    (reporting === undefined ? '' : destination?.linear && reporting
      ? ' Use the listed native Linear reporting tools only for this configured workflow. Only Orbit may complete tickets created for that workflow.'
      : ' Check this session’s provider connector before writing.')
}

export function runTrackerPolicy(db: DatabaseSync, runId: string) {
  const row = stmt(db, 'SELECT provider, folder, native_ref FROM runs WHERE id = ?').get(runId)
  if (!row || !isCliProvider(row.provider)) return
  const session = typeof row.native_ref === 'string' ? { provider: row.provider, nativeRef: row.native_ref } : null
  return effectiveTrackerPolicy(db, typeof row.folder === 'string' ? row.folder : null, session, runId)
}

export function runTrackerGuidance(db: DatabaseSync, runId: string): string {
  const policy = runTrackerPolicy(db, runId)
  return policy ? trackerGuidance(policy, hasLinearReporting(db, policy)) : DEFAULT_TRACKER_GUIDANCE
}

export function codexTrackerGuidance(db: DatabaseSync, nativeRef: string, runId?: string): string {
  const run = runId ? getRun(db, runId) : newestRunOf(db, 'codex', nativeRef)
  const folder = run?.folder ??
    (stmt(db, "SELECT folder FROM external_sessions WHERE provider = 'codex' AND native_ref = ?").get(nativeRef)?.folder as string | null | undefined)
  const policy = effectiveTrackerPolicy(db, folder ?? null, { provider: 'codex', nativeRef }, run?.id)
  // Keep per-turn policy and refusals current. Routing is in the server instructions and on-demand lookup.
  return trackerGuidance(policy)
}
