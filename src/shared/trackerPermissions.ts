import type { CliProvider } from './types'

export const ROUTINE_ACTIONS = ['create', 'update', 'comment', 'close'] as const
export const LINEAR_ESTIMATE_GUIDANCE =
  'For routine Linear issue writes, omit the optional `estimate` field entirely on the first attempt, even if a template or workspace convention calls for it. ' +
  'Never guess estimates or send the field when team estimates are disabled or unknown.'

export const TRACKER_ACTIONS = {
  create: 'Create tickets',
  update: 'Update tickets',
  comment: 'Comment on tickets',
  close: 'Complete tickets',
  conversation: 'Share conversation content',
  delete: 'Delete tickets',
} as const

export type TrackerAction = keyof typeof TRACKER_ACTIONS
export const trackerActions = Object.keys(TRACKER_ACTIONS) as TrackerAction[]
export type TrackerDecision = 'allow' | 'ask' | 'deny'
export type TrackerRules = Partial<Record<TrackerAction, TrackerDecision>>
export const TRACKER_DEFAULTS: Record<TrackerAction, TrackerDecision> = {
  create: 'ask', update: 'ask', comment: 'ask', close: 'ask',
  conversation: 'deny', delete: 'deny',
}
export const TRACKER_KINDS = ['Linear', 'Jira', 'Notion', 'GitHub', 'GitLab', 'Other'] as const
export type TrackerDestination = { kind: typeof TRACKER_KINDS[number]; name: string }
export interface TrackerPolicy {
  rules: TrackerRules
  destination?: TrackerDestination
  /** Settings checks the selected folder again before saving. */
  directory?: string | null
  /** Read-only Settings hint for older destinations without a verified folder. */
  confirmDestination?: boolean
}

export const isTrackerDecision = (value: unknown): value is TrackerDecision =>
  value === 'allow' || value === 'ask' || value === 'deny'

export type TrackerScope = { folder: string } | { provider: CliProvider; nativeRef: string } | null

export interface TrackerBridge {
  policy(scope: TrackerScope): Promise<TrackerPolicy>
  savePolicy(scope: TrackerScope, policy: TrackerPolicy, original: TrackerPolicy): Promise<TrackerPolicy>
}
