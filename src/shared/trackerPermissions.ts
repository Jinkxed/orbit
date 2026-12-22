import type { CliProvider } from './types'

export const ROUTINE_ACTIONS = ['create', 'update', 'comment', 'close'] as const
export const TRACKER_ACTIONS = {
  create: 'Create tickets',
  update: 'Update tickets',
  comment: 'Comment on tickets',
  close: 'Complete tickets',
  cost: 'Share estimated API cost',
  sides: 'Include side sessions in the estimate',
  conversation: 'Share conversation content',
  delete: 'Delete tickets',
} as const

export type TrackerAction = keyof typeof TRACKER_ACTIONS
export const trackerActions = Object.keys(TRACKER_ACTIONS) as TrackerAction[]
export type TrackerDecision = 'allow' | 'ask' | 'deny'
export type TrackerRules = Partial<Record<TrackerAction, TrackerDecision>>
export const TRACKER_DEFAULTS: Record<TrackerAction, TrackerDecision> = {
  create: 'ask', update: 'ask', comment: 'ask', close: 'ask',
  cost: 'deny', sides: 'deny', conversation: 'deny', delete: 'deny',
}
export const TRACKER_KINDS = ['Linear', 'Jira', 'Notion', 'GitHub', 'GitLab', 'Other'] as const
export type TrackerDestination = { kind: typeof TRACKER_KINDS[number]; name: string; linear?: { team: string; completed: string } }
export interface TrackerPolicy {
  rules: TrackerRules
  destination?: TrackerDestination
}

export const isTrackerDecision = (value: unknown): value is TrackerDecision =>
  value === 'allow' || value === 'ask' || value === 'deny'

export interface TrackerConnection {
  workspace: string
  account: string
}

export type TrackerScope = { folder: string } | { provider: CliProvider; nativeRef: string } | null

export interface LinearStatuses {
  team: string
  statuses: { id: string; name: string }[]
}

export interface TrackerBridge {
  policy(scope: TrackerScope): Promise<TrackerPolicy>
  savePolicy(scope: TrackerScope, policy: TrackerPolicy, original: TrackerPolicy): Promise<TrackerPolicy>
  connection(): Promise<TrackerConnection | null>
  connect(key: string): Promise<TrackerConnection>
  disconnect(): Promise<void>
  completedStates(team: string): Promise<LinearStatuses>
}
