import { randomUUID } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isRecord, isUuid } from '../../shared/guards'
import { isTrackerDecision, TRACKER_ACTIONS, TRACKER_DEFAULTS, TRACKER_KINDS, trackerActions, type TrackerPolicy, type TrackerScope } from '../../shared/trackerPermissions'
import { SESSION_ID } from '../../shared/orbitLinks'
import { sessionRefKey } from '../../shared/board'
import { isCliProvider, type CliProvider } from '../../shared/types'
import { stmt } from '../store/db'
import { getRun, newestRunOf, parentOf } from '../store/runs'

function scopeKey(scope: TrackerScope): string {
  if (scope === null) return 'global'
  if ('folder' in scope) return 'folder:' + normalize(scope.folder).replace(/\/$/, '')
  return 'session:' + sessionRefKey(scope.provider, scope.nativeRef)
}

export function parseTrackerScope(raw: unknown): TrackerScope {
  if (raw === null) return null
  if (isRecord(raw)) {
    const { folder, provider, nativeRef } = raw
    if (typeof folder === 'string' && folder.length <= 4096 && isAbsolute(folder) && !folder.includes('\0') && normalize(folder) !== '/') return { folder }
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

function policyRow(db: DatabaseSync, key: string): { policy: TrackerPolicy; revision: string } {
  const row = stmt(db, 'SELECT body, revision FROM tracker_policies WHERE scope = ?').get(key) as { body: string; revision: string } | undefined
  return row ? { policy: JSON.parse(row.body) as TrackerPolicy, revision: row.revision } : { policy: { rules: {} }, revision: '' }
}

export const trackerPolicy = (db: DatabaseSync, scope: TrackerScope): TrackerPolicy => policyRow(db, scopeKey(scope)).policy

export function saveTrackerPolicy(db: DatabaseSync, scope: TrackerScope, policy: TrackerPolicy): TrackerPolicy {
  const body = JSON.stringify(policy)
  stmt(db, `INSERT INTO tracker_policies (scope, body, revision) VALUES (?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET body = excluded.body, revision = excluded.revision WHERE body <> excluded.body`).run(scopeKey(scope), body, randomUUID())
  return policy
}

export function effectiveTrackerPolicy(db: DatabaseSync, folder: string | null, session: TrackerScope) {
  const global = policyRow(db, 'global')
  const project = folder ? policyRow(db, scopeKey({ folder })) : null
  const destination = project?.policy.destination
  const rules = { ...TRACKER_DEFAULTS, ...global.policy.rules, ...project?.policy.rules }
  const revisions = [global.revision, project?.revision ?? '']
  const visited = new Set<string>()
  let key = session && 'nativeRef' in session ? sessionRefKey(session.provider, session.nativeRef) : null
  let refused = false
  // A side session cannot regain a restriction or provider refusal by changing provider or work folder.
  while (key && !visited.has(key) && visited.size < 32) {
    visited.add(key)
    const local = policyRow(db, 'session:' + key)
    revisions.push(key, local.revision)
    for (const action of trackerActions) {
      const restriction = local.policy.rules[action]
      if (restriction === 'deny' || (restriction === 'ask' && rules[action] === 'allow')) rules[action] = restriction
    }
    refused ||= !!stmt(db, 'SELECT 1 FROM tracker_provider_refusals WHERE session_key = ?').get(key)
    key = parentOf(db, key)
  }
  if (key) for (const action of trackerActions) rules[action] = 'deny'
  return { destination, rules, refused, revision: JSON.stringify(revisions) }
}

/** A provider can identify a denied write by its tool name even when it withholds the arguments. */
export function isTrackerWriteTool(name: unknown, server?: unknown): boolean {
  if (typeof name !== 'string') return false
  const tool = name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()
  if (/^(?:mcp__orbit__|mcp_orbit_)?(?:create_linear_ticket|complete_linear_ticket|session_cost)$/.test(tool)) return true
  const namespace = typeof server === 'string' ? server.toLowerCase() + '/' + tool : tool
  return /(?:^|[_/.-])(?:linear|jira|notion|github|gitlab)(?:[_/.-]|$)/.test(namespace) &&
    /(?:create|save|update|comment|close|complete|delete|transition|write|add)[_ -].*(?:ticket|issue|comment|page)|(?:issue|ticket|comment)[_ -].*(?:create|save|update|close|delete|write|add)/.test(tool)
}

export function recordTrackerRefusal(db: DatabaseSync, provider: CliProvider, nativeRef: string): void {
  stmt(db, 'INSERT OR IGNORE INTO tracker_provider_refusals (session_key) VALUES (?)').run(sessionRefKey(provider, nativeRef))
}

const common =
  'These are Orbit user settings. Follow stricter session instructions, provider decisions and connector access restrictions. ' +
  'If a provider refuses a tracker operation or disclosure, report that refusal and end the operation. Do not switch tools, identities or destinations. ' +
  'Never copy session_cost output into a tracker. Orbit alone can post a standardized estimate as part of its authorized native Linear completion. '

export const REFUSAL = 'The provider declined a tracker action in this session. Stop the tracker operation and report the provider decision. Native tracker writes are blocked in this session.'

export const DEFAULT_TRACKER_GUIDANCE = common + 'No verified project tracker is configured here. Ask the user to name and authorize a destination and the action before writing. Do not infer sensitive sharing or deletion permission.'

export function trackerGuidance(policy: ReturnType<typeof effectiveTrackerPolicy>): string {
  const { rules, destination } = policy
  if (policy.refused) return REFUSAL
  const context = destination
    ? `The configured project tracker is ${destination.kind} at ${JSON.stringify(destination.name)}. Standing permission applies only there, for work the user asked for or the project workflow requires. `
    : 'No project tracker is configured here. Ask the user to name and authorize a destination before writing. '
  const groups = (['allow', 'ask', 'deny'] as const).flatMap((decision) => {
    const actions = trackerActions.filter((action) => (destination || rules[action] !== 'allow' ? rules[action] : 'ask') === decision).map((action) => TRACKER_ACTIONS[action])
    return actions.length ? [`${decision.toUpperCase()}: ${actions.join(', ')}.`] : []
  })
  return common + context + groups.join(' ') +
    (destination?.linear ? ' Use Orbit’s native Linear tools to create and complete tickets in this destination when available. Only Orbit may complete issues it created for this reporting workflow.' : '')
}

export function runTrackerGuidance(db: DatabaseSync, runId: string): string {
  const run = getRun(db, runId)
  return run && isCliProvider(run.provider) ? trackerGuidance(effectiveTrackerPolicy(db, run.folder, run.nativeRef ? { provider: run.provider, nativeRef: run.nativeRef } : null)) : DEFAULT_TRACKER_GUIDANCE
}

export function codexTrackerGuidance(db: DatabaseSync, nativeRef: string, runId?: string): string {
  const folder = (runId ? getRun(db, runId)?.folder : null) ?? newestRunOf(db, 'codex', nativeRef)?.folder ??
    (stmt(db, "SELECT folder FROM external_sessions WHERE provider = 'codex' AND native_ref = ?").get(nativeRef)?.folder as string | null | undefined)
  return trackerGuidance(effectiveTrackerPolicy(db, folder ?? null, { provider: 'codex', nativeRef }))
}
